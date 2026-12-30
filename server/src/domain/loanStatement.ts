import type {DatabaseSync} from 'node:sqlite';
import {companyDetails} from './loanAccounts.js';
import {interestCharges,loanPlan} from './instalments.js';
import {todayNairobiISO} from './money.js';
import {feesTaken} from './loanFees.js';
type Kind='ADVANCE'|'CHARGE'|'PAYMENT';
type Entry={kind:Kind;date:string;ref:string;detail:string;debit:number;credit:number;balance:number};
const CHANNELS:Record<string,string>={BANK_TRANSFER:'Bank transfer',MPESA:'M-Pesa',CHEQUE:'Cheque'};
export function statement(db:DatabaseSync,id:string,advance=false){
 const account=db.prepare('SELECT * FROM '+(advance?'salary_loan_accounts WHERE advance_id':'facility_payment_accounts WHERE facility_id')+'=?').get(id);
 const loan=db.prepare(advance?
  'SELECT a.*,s.legal_name FROM salary_advances a JOIN smes s ON s.id=a.sme_id WHERE a.id=?':
  'SELECT * FROM facilities WHERE id=?').get(id) as any;
 if(!loan||!account)return;
 const entries:Entry[]=[];
 const add=(date:string,ref:string,detail:string,debit=0,credit=0)=>{
   if(debit||credit)entries.push({kind:credit?'PAYMENT':detail.startsWith('Interest ')?'CHARGE':'ADVANCE',date:date.slice(0,10),ref,detail,debit,credit,balance:0});
 };
 let creditHeld=0;
 const plan=advance?null:loanPlan(db,id);
 const bills=db.prepare('SELECT * FROM invoices WHERE '+(advance?'salary_advance_id':'facility_id')+"=? AND status NOT IN ('DRAFT','VOID') ORDER BY due_date,id").all(id) as any[];
 if(advance){
   const issued=['DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_EMPLOYER_REMITTANCE','SETTLED_BY_PAYROLL_NETTING'].includes(loan.status);
   if(issued)add(loan.requested_at,loan.provider_ref||loan.advance_no,'Salary advance · net payout and withheld fee',loan.requested_amount_cents);
   const rows=db.prepare(`SELECT p.*,r.statement_ref,r.value_date FROM advance_payment_allocations p JOIN reconciliation_entries r ON r.id=p.statement_id WHERE p.advance_id=? ORDER BY p.posted_at`).all(id) as any[];
   for(const r of rows)add(r.value_date,r.statement_ref,'Employer remittance',0,r.amount_cents);
   for(const r of db.prepare(`SELECT j.posting_date,l.subledger_ref,l.debit_cents FROM journals j JOIN journal_lines l ON j.id=l.journal_id
     JOIN audit_events e ON e.id=j.source_event_id JOIN invoices i ON i.id=e.entity_id
     WHERE i.salary_advance_id=? AND j.source_module='INVOICE_SETTLEMENT' AND j.status='POSTED'
       AND l.account_code IN ('1010','1020') AND l.debit_cents>0`).all(id) as any[])
     add(r.posting_date,r.subledger_ref,'Invoice collection',0,r.debit_cents);
   const paid=entries.reduce((n,e)=>n+e.credit,0);
   if(issued&&loan.status.startsWith('SETTLED_')&&loan.settled_at&&paid<loan.requested_amount_cents)
     add(loan.settled_at,loan.settlement_ref||loan.settled_via_batch_id,loan.settled_via_batch_id?'Payroll deduction':'Employer settlement',0,loan.requested_amount_cents-paid);
 }else{
   const draws=db.prepare('SELECT * FROM facility_drawdowns WHERE facility_id=? ORDER BY disbursement_date,drawdown_no').all(id) as any[];
   const first=loan.disbursed_principal_cents-draws.reduce((n,r)=>n+r.principal_cents,0);
   if(first>0)add(loan.start_date||loan.created_at,loan.facility_no,'Initial principal',first);
   for(const d of draws)add(d.disbursement_date,d.drawdown_no,'Drawdown',d.principal_cents);
   for(const i of bills)add(i.issue_date,i.invoice_no,'Interest and charges',Math.max(0,i.total_amount_cents-i.principal_due_cents));
   if(plan)for(const c of interestCharges(db,id,plan,bills.reduce((n,i)=>n+Math.max(0,i.total_amount_cents-i.principal_due_cents),0)))
     add(c.date,loan.facility_no,c.detail,c.cents);
   for(const r of db.prepare(`SELECT r.*,c.available_cents,c.original_cents,c.period FROM payment_receipts r LEFT JOIN loan_customer_credits c ON c.receipt_id=r.id
      WHERE r.facility_id=? AND r.clearing_status='CLEARED' ORDER BY r.value_date,r.created_at`).all(id) as any[]){
     const parts=db.prepare(`SELECT s.*,i.invoice_no FROM loan_payment_splits s JOIN invoices i ON i.id=s.invoice_id WHERE s.receipt_id=?`).all(r.id) as any[];
     const explanation=parts.map(p=>p.invoice_no+(p.prepaid_cents?' (prepaid)':'')).join(', ');
     add(r.value_date,r.external_ref,(CHANNELS[r.channel]||r.channel)+' · '+r.receipt_no+(explanation?' · '+explanation:''),0,r.amount_cents-(r.original_cents||0));
     if(r.original_cents)add(r.value_date,r.external_ref,'Prepaid for '+r.period,0,r.original_cents);
     creditHeld+=r.available_cents||0;
   }
 }
 entries.sort((a,b)=>a.date.localeCompare(b.date)||b.debit-a.debit);
 let running=0;
 for(const e of entries){running+=e.debit-e.credit;e.balance=running}
 const principal=advance?(loan.status==='DISBURSED'||loan.status==='EMPLOYER_OVERDUE'?loan.requested_amount_cents-bills.reduce((n,i)=>n+i.paid_amount_cents,0):0):loan.outstanding_principal_cents;
 const uses=db.prepare(`SELECT u.amount_cents,i.invoice_no,j.posting_date,p.external_ref FROM loan_credit_uses u JOIN invoices i ON i.id=u.invoice_id
    JOIN journals j ON j.id=u.journal_id JOIN payment_receipts p ON p.id=u.receipt_id WHERE p.facility_id=? ORDER BY j.created_at`).all(id);
 const contact=(advance?db.prepare('SELECT phone,NULL email FROM sme_employees WHERE id=?').get(loan.employee_id)
   :loan.obligor_type==='SME'?db.prepare('SELECT primary_contact_phone phone,primary_contact_email email FROM smes WHERE id=?').get(loan.obligor_id)
   :db.prepare('SELECT phone,email FROM individual_customers WHERE id=?').get(loan.obligor_id)) as any;
 const nextDue=plan?.nextDueDate||bills.filter(b=>b.total_amount_cents>b.paid_amount_cents).map(b=>b.due_date)[0]||(advance?null:loan.next_due_date||loan.maturity_date);
 const fees=advance?0:feesTaken(db,id);
 return {account:account.account_no,loan:loan.advance_no||loan.facility_no,owner:advance?loan.employee_name:loan.obligor_name,employer:advance?loan.legal_name:undefined,
   phone:contact?.phone||undefined,email:contact?.email||undefined,limit:advance?undefined:loan.approved_limit_cents,nextDue:nextDue||undefined,
   family:advance?'SALARY_ADVANCE':loan.product_family,asOf:todayNairobiISO(),status:loan.status,entries,creditHeld,principal,uses,company:companyDetails(db),plan,
   fee:advance?loan.processing_fee_cents:fees||undefined,net:advance?loan.net_payout_cents:fees?loan.disbursed_principal_cents-fees:undefined};
}
