import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { newId } from '../db/index.js';
import { payrollRateBps } from './advanceFee.js';

export function savePayrollTerms(db:DatabaseSync,batch:string,sme:string,facility:{interest_rate_bps:number;fee_bps:number}) {
  const rate=payrollRateBps(db,sme,facility.interest_rate_bps);
  db.prepare('INSERT INTO payroll_batch_terms(batch_id,rate_bps,fee_bps) VALUES(?,?,?)').run(batch,rate,facility.fee_bps);
}

// Positive integer cents. Round the lender's percentage once, on the gross principal.
export function grossPayroll(net:number,bps:number){
  if(!Number.isSafeInteger(net)||net<0||!Number.isInteger(bps)||bps<0||bps>=10000)
    throw new Error('Invalid payroll or processing fee.');
  return Math.round(net*10000/(10000-bps));
}
export const payrollCeiling=(net:number,bps:number)=>Math.ceil(grossPayroll(net,bps)/10000)*10000;
export const payrollNet=(gross:number,bps:number)=>gross-Math.round(gross*bps/10000);

// Retry against the cumulative principal so rounding is independent of release order.
export function billPayroll(db:DatabaseSync,batchId:string,date:string,due:string,actor:string,now:string,feeDelta:number) {
  const t=db.prepare(`SELECT t.*,b.facility_id,b.batch_no,b.sme_id,f.obligor_name,d.principal_cents
    FROM payroll_batch_terms t JOIN payroll_batches b ON b.id=t.batch_id
    JOIN facilities f ON f.id=b.facility_id JOIN facility_drawdowns d ON d.payroll_batch_id=b.id
    WHERE t.batch_id=?`).get(batchId) as any;
  if(!t)return;
  const principal=t.principal_cents;
  const interest=Math.round(principal*t.rate_bps/10000);
  const total=principal+interest;
  const lines=[{description:'Payroll principal including withheld processing fee',amountCents:principal},
      {description:'30-day interest',amountCents:interest}]
    .filter(l=>l.amountCents).map(l=>({...l,quantity:1,unitPriceCents:l.amountCents}));
  if(t.loan_invoice_id){
    const update=db.prepare(`UPDATE invoices SET principal_due_cents=?,interest_due_cents=?,total_amount_cents=?,
      line_items_json=?,status=CASE WHEN paid_amount_cents>0 THEN 'PARTIALLY_PAID' ELSE status END
      WHERE id=? AND status NOT IN ('VOID','DRAFT') AND total_amount_cents<=?`)
      .run(principal,interest,total,JSON.stringify(lines),t.loan_invoice_id,total);
    if(!update.changes)throw new Error('Payroll invoice changed. Reconcile before retrying.');
  } else {
    t.loan_invoice_id=newId('inv');
    db.prepare(`INSERT INTO invoices(id,invoice_no,facility_id,obligor_type,obligor_id,obligor_name,product_family,
      billing_period,issue_date,due_date,principal_due_cents,interest_due_cents,total_amount_cents,
      notes,share_token,line_items_json,created_by,created_at)
      VALUES(?,?,?,'SME',?,?,'PAYROLL_FINANCING',?,?,?,?,?,?,?,?,?,?,?)`)
      .run(t.loan_invoice_id,t.batch_no+'-30D',t.facility_id,t.sme_id,t.obligor_name,date.slice(0,7),date,
        due,principal,interest,total,t.batch_no+' · Principal plus '+t.rate_bps/100+'% interest after 30 days. Processing fee withheld.',
        randomBytes(24).toString('hex'),JSON.stringify(lines),actor,now);
  }
  db.prepare('UPDATE facilities SET accrued_interest_fees_cents=accrued_interest_fees_cents+? WHERE id=?')
    .run(interest-t.interest_cents,t.facility_id);
  db.prepare('UPDATE payroll_batch_terms SET funded_cents=?,interest_cents=?,fee_cents=fee_cents+?,loan_invoice_id=? WHERE batch_id=?')
    .run(principal,interest,feeDelta,t.loan_invoice_id,batchId);
}

export const payrollBills=`SELECT t.*,i.invoice_no loan_no,i.total_amount_cents-i.paid_amount_cents loan_due
  FROM payroll_batch_terms t LEFT JOIN invoices i ON t.loan_invoice_id=i.id`;
export function payrollInvoice(db:DatabaseSync,facilityId:string,drawdownId?:string){
  if(!drawdownId)return;
  return db.prepare(`SELECT i.* FROM facility_drawdowns d JOIN payroll_batch_terms t ON t.batch_id=d.payroll_batch_id
    JOIN invoices i ON i.id=t.loan_invoice_id WHERE d.facility_id=? AND d.id=?`).get(facilityId,drawdownId);
}
