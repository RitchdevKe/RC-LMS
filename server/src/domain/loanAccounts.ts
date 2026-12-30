import {postJournal} from './ledgerEngine.js';
import {todayNairobiISO} from './money.js';
import type {DatabaseSync} from 'node:sqlite';
import {allocateReceipt,planCredits,recordInstalmentReceipt,type ReceiptSplit} from './instalments.js';
import {applyDrawdownPayment} from './drawdownSettlement.js';
import {receiptAllocation,applyFacilityPayment,applyInvoicePayment} from './invoiceSettlement.js';

export function installLoanAccounts(db:DatabaseSync){
  db.exec(`
    INSERT OR IGNORE INTO ledger_accounts(code,name,account_type,normal_balance) VALUES ('2210','Loan customer prepayments','LIABILITY','CREDIT');
    CREATE TABLE IF NOT EXISTS loan_accounts(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      account_no TEXT GENERATED ALWAYS AS ('8'||printf('%07d',seq)) STORED UNIQUE,
      facility_id TEXT UNIQUE REFERENCES facilities(id) ON DELETE CASCADE,
      advance_id TEXT UNIQUE REFERENCES salary_advances(id) ON DELETE CASCADE,
      CHECK ((facility_id IS NULL) <> (advance_id IS NULL))
    );
    INSERT INTO loan_accounts(facility_id) SELECT id FROM facilities f
      WHERE NOT EXISTS (SELECT 1 FROM loan_accounts WHERE facility_id=f.id) ORDER BY created_at,id;
    -- Historical numbers are retained for lookup only. The first issued number
    -- is permanent across payroll months, including after an employee clears the balance.
    CREATE INDEX IF NOT EXISTS salary_account_batches ON salary_advances(sme_id,employee_id,requested_at,id);
    CREATE VIEW IF NOT EXISTS salary_account_owners AS
      SELECT a.sme_id,a.employee_id,min(l.account_no) account_no
      FROM loan_accounts l JOIN salary_advances a ON a.id=l.advance_id
      GROUP BY a.sme_id,a.employee_id;
    CREATE VIEW IF NOT EXISTS salary_loan_accounts AS
      SELECT a.id advance_id,o.account_no,a.sme_id,a.employee_id
      FROM salary_advances a JOIN salary_account_owners o USING(sme_id,employee_id);
    CREATE VIEW IF NOT EXISTS salary_account_references AS
      SELECT l.account_no reference,s.account_no,s.sme_id,s.employee_id
      FROM loan_accounts l JOIN salary_loan_accounts s ON s.advance_id=l.advance_id;
    INSERT INTO loan_accounts(advance_id)
      SELECT id FROM (SELECT a.id,a.requested_at,row_number() OVER (
        PARTITION BY a.sme_id,a.employee_id ORDER BY a.requested_at,a.id) first_batch
        FROM salary_advances a LEFT JOIN salary_account_owners o USING(sme_id,employee_id)
        WHERE o.account_no IS NULL) WHERE first_batch=1 ORDER BY requested_at,id;
    CREATE TRIGGER IF NOT EXISTS facility_loan_account AFTER INSERT ON facilities
      BEGIN INSERT INTO loan_accounts(facility_id) VALUES(new.id); END;
    DROP TRIGGER IF EXISTS advance_loan_account;
    CREATE TRIGGER IF NOT EXISTS employee_salary_account AFTER INSERT ON salary_advances
      WHEN NOT EXISTS (SELECT 1 FROM salary_account_owners o
        WHERE o.sme_id=new.sme_id AND o.employee_id=new.employee_id)
      BEGIN INSERT INTO loan_accounts(advance_id) VALUES(new.id); END;
    -- One stable pair per employer. Separate namespaces from 8-series subaccounts and facility numbers.
    CREATE TABLE IF NOT EXISTS employer_loan_accounts(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      sme_id TEXT UNIQUE NOT NULL REFERENCES smes(id) ON DELETE CASCADE,
      salary_account TEXT GENERATED ALWAYS AS ('7'||printf('%07d',seq)) STORED UNIQUE,
      payroll_account TEXT GENERATED ALWAYS AS ('6'||printf('%07d',seq)) STORED UNIQUE
    );
    INSERT INTO employer_loan_accounts(sme_id)
      SELECT s.id FROM smes s WHERE (s.salary_advance_enabled=1 OR s.payroll_financing_enabled=1
        OR EXISTS(SELECT 1 FROM salary_advances WHERE sme_id=s.id)
        OR EXISTS(SELECT 1 FROM facilities WHERE product_family='PAYROLL_FINANCING' AND obligor_type='SME' AND obligor_id=s.id))
        AND NOT EXISTS(SELECT 1 FROM employer_loan_accounts e WHERE e.sme_id=s.id) ORDER BY s.id;
    CREATE TRIGGER IF NOT EXISTS employer_accounts_create AFTER INSERT ON smes
      WHEN new.salary_advance_enabled=1 OR new.payroll_financing_enabled=1
      BEGIN INSERT OR IGNORE INTO employer_loan_accounts(sme_id) VALUES(new.id); END;
    CREATE TRIGGER IF NOT EXISTS employer_accounts_activate AFTER UPDATE OF salary_advance_enabled,payroll_financing_enabled ON smes
      WHEN (new.salary_advance_enabled=1 OR new.payroll_financing_enabled=1) AND NOT EXISTS(SELECT 1 FROM employer_loan_accounts WHERE sme_id=new.id)
      BEGIN INSERT INTO employer_loan_accounts(sme_id) VALUES(new.id); END;
    CREATE TRIGGER IF NOT EXISTS employer_accounts_salary AFTER INSERT ON salary_advances
      WHEN NOT EXISTS(SELECT 1 FROM employer_loan_accounts WHERE sme_id=new.sme_id)
      BEGIN INSERT INTO employer_loan_accounts(sme_id) VALUES(new.sme_id); END;
    CREATE TRIGGER IF NOT EXISTS employer_accounts_payroll AFTER INSERT ON facilities
      WHEN new.obligor_type='SME' AND new.product_family='PAYROLL_FINANCING'
        AND NOT EXISTS(SELECT 1 FROM employer_loan_accounts WHERE sme_id=new.obligor_id)
      BEGIN INSERT INTO employer_loan_accounts(sme_id) VALUES(new.obligor_id); END;
    CREATE VIEW IF NOT EXISTS facility_payment_accounts AS
      SELECT l.facility_id,CASE WHEN f.product_family='PAYROLL_FINANCING' THEN e.payroll_account ELSE l.account_no END account_no
      FROM loan_accounts l JOIN facilities f ON f.id=l.facility_id
      LEFT JOIN employer_loan_accounts e ON f.obligor_type='SME' AND e.sme_id=f.obligor_id;
    CREATE VIEW IF NOT EXISTS salary_payment_accounts AS
      SELECT a.id advance_id,e.salary_account account_no FROM salary_advances a JOIN employer_loan_accounts e ON e.sme_id=a.sme_id;
    CREATE VIEW IF NOT EXISTS invoice_payment_accounts AS
      SELECT i.id,CASE WHEN i.product_family='SALARY_ADVANCE' THEN e.salary_account
        WHEN i.product_family='PAYROLL_FINANCING' THEN e.payroll_account
        WHEN i.product_family='WORKING_CAPITAL' THEN f.account_no ELSE i.invoice_no END account_no
      FROM invoices i LEFT JOIN employer_loan_accounts e ON i.obligor_type='SME' AND e.sme_id=i.obligor_id
      LEFT JOIN facility_payment_accounts f ON f.facility_id=i.facility_id;
    CREATE TABLE IF NOT EXISTS loan_payment_splits(
      id INTEGER PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES payment_receipts(id),
      invoice_id TEXT REFERENCES invoices(id), period TEXT NOT NULL,
      principal_cents INTEGER NOT NULL CHECK(principal_cents>=0),
      charges_cents INTEGER NOT NULL CHECK(charges_cents>=0),
      prepaid_cents INTEGER NOT NULL DEFAULT 0 CHECK(prepaid_cents>=0 AND prepaid_cents<=principal_cents+charges_cents)
    );
    CREATE INDEX IF NOT EXISTS loan_split_receipt ON loan_payment_splits(receipt_id);
    CREATE TABLE IF NOT EXISTS loan_customer_credits(
      receipt_id TEXT PRIMARY KEY REFERENCES payment_receipts(id),period TEXT NOT NULL,
      original_cents INTEGER NOT NULL CHECK(original_cents>0),available_cents INTEGER NOT NULL CHECK(available_cents BETWEEN 0 AND original_cents)
    );
    CREATE TABLE IF NOT EXISTS loan_credit_uses(
      receipt_id TEXT NOT NULL REFERENCES loan_customer_credits(receipt_id),invoice_id TEXT NOT NULL REFERENCES invoices(id),
      journal_id TEXT NOT NULL UNIQUE REFERENCES journals(id),amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
      PRIMARY KEY(receipt_id,invoice_id)
    );
    CREATE TABLE IF NOT EXISTS loan_drawdown_splits(
      receipt_id TEXT NOT NULL REFERENCES payment_receipts(id), drawdown_id TEXT NOT NULL REFERENCES facility_drawdowns(id),
      amount_cents INTEGER NOT NULL CHECK(amount_cents>0),PRIMARY KEY(receipt_id,drawdown_id)
    );
  `);
}

export function companyDetails(db:DatabaseSync){
  const cfg=new Map(db.prepare("SELECT key,value FROM config_register WHERE key LIKE 'PROFILE_%' OR key='CONST_MPESA_SHORTCODE'").all().map(r=>[String(r.key),String(r.value||'')]));
  const profile=(key:string)=>cfg.get('PROFILE_'+key)||'';
  const logo=profile('LOGO_DATA_URL');
  return {companyName:profile('COMPANY_NAME'),address:profile('ADDRESS'),phone:profile('PHONE'),email:profile('EMAIL'),
    kraPin:profile('KRA_PIN'),cbkLicense:profile('CBK_LICENSE'),settlementBank:profile('SETTLEMENT_BANK'),
    paybill:process.env.DARAJA_SHORTCODE||cfg.get('CONST_MPESA_SHORTCODE'),logoDataUrl:/^(\/images\/|data:image\/(png|jpeg|webp);base64,)/i.test(logo)?logo:'/images/mkash-logo.png'};
}

export const facilityAccounts='(SELECT f.*,la.account_no FROM facilities f JOIN facility_payment_accounts la ON la.facility_id=f.id)';
export function monthAfter(period:string){
  const [year,month]=period.split('-').map(Number);
  return new Date(Date.UTC(year,month,1)).toISOString().slice(0,7);
}

type Row=Record<string,any>;
type Part={invoice:Row|null;period:string;amount:number;principal:number;charges:number;prepaid:number};
export function planPayment(db:DatabaseSync,fac:Row,cents:number,date:string,onlyInvoice?:string){
 if(!Number.isSafeInteger(cents)||cents<=0||!['ACTIVE','OVERDUE','RESTRUCTURED'].includes(fac.status))return null;
 const period=date.slice(0,7);
 const bills=db.prepare(`SELECT * FROM invoices WHERE facility_id=? AND status IN ('ISSUED','PARTIALLY_PAID','OVERDUE')
  AND total_amount_cents>paid_amount_cents ORDER BY due_date,issue_date,created_at,id`).all(fac.id).filter(i=>!onlyInvoice||i.id===onlyInvoice) as Row[];
 const parts:Part[]=[];
 let left=cents,principal=0,charges=0;
 // Invoice principal is already part of the facility principal. Never add it to the payoff cap.
 for(const bill of bills){
   if(!left)break;
   if(bill.obligor_id!==fac.obligor_id||bill.obligor_type!==fac.obligor_type)return null;
   const amount=Math.min(left,bill.total_amount_cents-bill.paid_amount_cents);
   const p=Math.min(amount,Math.max(0,bill.principal_due_cents-bill.paid_amount_cents));
   const month=bill.due_date.slice(0,7);
   parts.push({invoice:bill,amount,principal:p,charges:amount-p,period:month,prepaid:month>period?amount:0});
   left-=amount;principal+=p;charges+=amount-p;
 }
 const split=left&&!bills.length&&!onlyInvoice?allocateReceipt(db,fac,null,left,date):null;
 if(split?.plan){
   parts.push({invoice:null,amount:left,principal:split.principalCents,charges:split.interestCents,period,prepaid:0});
   principal+=split.principalCents;charges+=split.interestCents;left=0;
 }
 if(left&&fac.product_family!=='WORKING_CAPITAL'){
   parts.push({invoice:null,amount:left,principal:left,charges:0,period,prepaid:0});
   principal+=left;left=0;
 }
 const onAccount=onlyInvoice?0:Number(db.prepare(`SELECT COALESCE(SUM(c.available_cents),0) n FROM loan_customer_credits c JOIN payment_receipts r ON r.id=c.receipt_id WHERE r.facility_id=?`).get(fac.id)!.n);
 if(principal+left+onAccount>fac.outstanding_principal_cents)return null;
 const lastMonth=parts.reduce((m,p)=>p.period>m?p.period:m,period);
 const creditPeriod=monthAfter(lastMonth); // Next unbilled monthly cycle.
 const draws=db.prepare('SELECT * FROM facility_drawdowns WHERE facility_id=? AND outstanding_cents>0 ORDER BY disbursement_date,drawdown_no,id').all(fac.id) as Row[];
 if(draws.reduce((n,d)=>n+d.outstanding_cents,0)>fac.outstanding_principal_cents)return null;
 let applied=principal;
 const drawdowns:{id:string;amount:number}[]=[];
 for(const d of draws){
   if(!applied)break;
   const amount=Math.min(applied,d.outstanding_cents);
   drawdowns.push({id:d.id,amount});applied-=amount;
 }
 const invoice=!left&&parts.length===1?parts[0].invoice:null;
 const drawdownId=drawdowns.length===1&&!applied?drawdowns[0].id:null;
 return {split:split?.plan?split as ReceiptSplit:null,date,principal,charges,held:left,creditPeriod,parts,drawdowns,invoice,drawdownId};
}
export function postPlan(db:DatabaseSync,fac:Row,receiptId:string,plan:NonNullable<ReturnType<typeof planPayment>>,usingCredit=false){
 const credits:ReturnType<typeof receiptAllocation>['credits']=[];
 if(plan.held){
   db.prepare('INSERT INTO loan_customer_credits VALUES(?,?,?,?)').run(receiptId,plan.creditPeriod,plan.held,plan.held);
   credits.push({accountCode:'2210',creditCents:plan.held,subledgerRef:'FAC:'+fac.id,memo:'Customer prepayment for '+plan.creditPeriod});
 }
 const current={...fac};
 for(const p of plan.parts){
   const a=!p.invoice&&p.charges?{principalCents:p.principal,accruedReduction:0,credits:planCredits(fac,p.principal,p.charges,plan.split?.maintenanceCents)}:receiptAllocation(current,p.invoice,p.amount);
   if(a.principalCents!==p.principal)throw Error('Invoice allocation changed.');
   current.accrued_interest_fees_cents-=a.accruedReduction;
   credits.push(...a.credits);
   // Finish the drawdown before testing if a fully paid payroll batch can close.
   db.prepare('INSERT INTO loan_payment_splits(receipt_id,invoice_id,period,principal_cents,charges_cents,prepaid_cents) VALUES(?,?,?,?,?,?)')
     .run(receiptId,p.invoice?.id??null,p.period,p.principal,p.charges,usingCredit?p.amount:p.prepaid);
 }
 for(const draw of plan.drawdowns){
   applyDrawdownPayment(db,fac.id,draw.id,draw.amount);
   db.prepare('INSERT INTO loan_drawdown_splits(receipt_id,drawdown_id,amount_cents) VALUES(?,?,?) ON CONFLICT(receipt_id,drawdown_id) DO UPDATE SET amount_cents=amount_cents+excluded.amount_cents').run(receiptId,draw.id,draw.amount);
 }
 for(const p of plan.parts)if(p.invoice)applyInvoicePayment(db,p.invoice,p.amount);
 applyFacilityPayment(db,fac,{principalCents:plan.principal,accruedReduction:fac.accrued_interest_fees_cents-current.accrued_interest_fees_cents,credits});
 if(plan.split)recordInstalmentReceipt(db,fac.id,receiptId,plan.split,plan.principal+plan.charges,plan.date);
 return credits;
}

export function issueCredit(db:DatabaseSync,id:string,actor:string){
 const bill=db.prepare("SELECT * FROM invoices WHERE id=? AND status='ISSUED' AND product_family='WORKING_CAPITAL'").get(id) as Row|undefined;
 if(!bill?.facility_id)return;
 const fac=db.prepare("SELECT * FROM facilities WHERE id=? AND product_family='WORKING_CAPITAL' AND obligor_id=? AND obligor_type=?").get(bill.facility_id,bill.obligor_id,bill.obligor_type) as Row|undefined;
 if(!fac||['SETTLED','WRITTEN_OFF'].includes(fac.status))return;
 const credits=db.prepare(`SELECT c.* FROM loan_customer_credits c JOIN payment_receipts p ON p.id=c.receipt_id
   WHERE p.facility_id=? AND c.available_cents>0 AND c.period<=? AND p.clearing_status='CLEARED' ORDER BY c.period,p.created_at,p.id`)
   .all(fac.id,String(bill.due_date).slice(0,7)) as Row[];
 for(const credit of credits){
   const due=bill.total_amount_cents-bill.paid_amount_cents;
   if(!due)break;
   const n=Math.min(credit.available_cents,due);
   const plan=planPayment(db,fac,n,todayNairobiISO(),id);
   if(!plan||plan.parts.length!==1||plan.invoice?.id!==id)break;
   const applied=postPlan(db,fac,credit.receipt_id,plan,true);
   const journal=postJournal(db,{sourceModule:'LOAN_CREDIT',sourceEventId:credit.receipt_id+'|'+id,postedBy:actor,
      description:'Prepayment applied to '+bill.invoice_no,lines:[
        {accountCode:'2210',debitCents:n,subledgerRef:'FAC:'+fac.id,memo:'Customer credit applied'},...applied]});
   db.prepare('UPDATE loan_customer_credits SET available_cents=available_cents-? WHERE receipt_id=?').run(n,credit.receipt_id);
   db.prepare('INSERT INTO loan_credit_uses(receipt_id,invoice_id,journal_id,amount_cents) VALUES(?,?,?,?)').run(credit.receipt_id,id,journal,n);
   Object.assign(fac,db.prepare('SELECT * FROM facilities WHERE id=?').get(fac.id));
   bill.paid_amount_cents+=n;
 }
}
