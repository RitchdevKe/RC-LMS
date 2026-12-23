import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { emailEnabled,validMailbox } from './loginMfa.js';
import { nowNairobiISO } from './money.js';

export function installPaymentNotices(db:DatabaseSync){
 db.exec(`CREATE TABLE IF NOT EXISTS paybill_notices(
   payment_id TEXT NOT NULL REFERENCES mpesa_c2b_transactions(id),
   account_no TEXT NOT NULL REFERENCES loan_accounts(account_no),
   mailbox_hash TEXT NOT NULL, message TEXT NOT NULL, subject TEXT NOT NULL,
   status TEXT NOT NULL CHECK(status IN ('QUEUED','SENT','REVIEW')),
   created_at TEXT NOT NULL, next_attempt INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
   provider_id TEXT, reason TEXT, sent_at TEXT, PRIMARY KEY(payment_id,account_no)
 );
 CREATE INDEX IF NOT EXISTS notice_due ON paybill_notices(status,next_attempt);`);
}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function mailbox(db:DatabaseSync,account:string){
 const info=db.prepare(`SELECT CASE WHEN f.obligor_type='INDIVIDUAL' THEN i.email ELSE s.primary_contact_email END email
   FROM loan_accounts l LEFT JOIN facilities f ON f.id=l.facility_id
   LEFT JOIN salary_advances a ON a.id=l.advance_id
   LEFT JOIN smes s ON s.id=coalesce(a.sme_id,CASE WHEN f.obligor_type='SME' THEN f.obligor_id END)
   LEFT JOIN individual_customers i ON i.id=f.obligor_id AND f.obligor_type='INDIVIDUAL'
   WHERE l.account_no=?`).get(account);
 const email=String(info?.email||'').trim();
 return validMailbox(email)?email:'';
}
const kes=(cents:number)=>'KES '+(cents/100).toLocaleString('en-KE',{minimumFractionDigits:2,maximumFractionDigits:2});

// Persist the amounts in the posting transaction. Never take an address from a callback.
export function queueNotice(db:DatabaseSync,payment:string,id:string,amount:number,advanceBalance?:number){
 const advance=advanceBalance!==undefined;
 // Acknowledgements are once per receipt, even when a pending notice was already sent.
 if(db.prepare('SELECT 1 FROM paybill_notices WHERE payment_id=?').get(payment))return;
 const row=db.prepare('SELECT account_no FROM '+(advance?'salary_loan_accounts WHERE advance_id':'loan_accounts WHERE facility_id')+'=?').get(id);
 const p=db.prepare("SELECT trans_id,source_channel FROM mpesa_c2b_transactions WHERE id=? AND allocation_status='ALLOCATED'").get(payment);
 if(!row||!p||p.source_channel==='SANDBOX_SIMULATED')return;
 const account=String(row.account_no),email=mailbox(db,account);
 const publicNumber=db.prepare('SELECT account_no FROM '+(advance?'salary_payment_accounts WHERE advance_id':'facility_payment_accounts WHERE facility_id')+'=?').get(id)?.account_no;
 if(!publicNumber)return;
 let due=advanceBalance??0,held=0,prepaid=0;
 if(!advance){
   const f=db.prepare('SELECT outstanding_principal_cents principal,accrued_interest_fees_cents charges FROM facilities WHERE id=?').get(id)!;
   const bills=db.prepare(`SELECT coalesce(sum(total_amount_cents-paid_amount_cents-max(0,principal_due_cents-paid_amount_cents)),0) charges
     FROM invoices WHERE facility_id=? AND status IN ('ISSUED','PARTIALLY_PAID','OVERDUE')`).get(id)!;
   due=Number(f.principal)+Math.max(0,Number(f.charges),Number(bills.charges));
   held=Number(db.prepare('SELECT coalesce(sum(c.available_cents),0) held FROM loan_customer_credits c JOIN payment_receipts r ON r.id=c.receipt_id WHERE r.facility_id=?').get(id)!.held);
   prepaid=Number(db.prepare('SELECT coalesce(sum(prepaid_cents),0) n FROM loan_payment_splits WHERE receipt_id=(SELECT receipt_id FROM mpesa_c2b_transactions WHERE id=?)').get(payment)!.n);
 }
 const cleared=due===0&&!held;
 const subject=cleared?'MKASH payment received · Balance cleared':'MKASH payment received · Balance update';
 const message=advance?[
   'Thank you. We received and applied your total M-Pesa payment of '+kes(amount)+' to your company’s salary advances.',
   'Employer salary advance account '+publicNumber,'M-Pesa reference '+p.trans_id,'Recorded '+nowNairobiISO(),
   cleared?'Your company’s salary advance balance is fully cleared.':'Outstanding salary advance balance for your company '+kes(due)+'.',
   'For help, call MKASH on 0722 592 592.'
 ].join('\n\n'):['Thank you. We applied your M-Pesa payment of '+kes(amount)+' to loan account '+publicNumber+'.',
   'M-Pesa reference '+p.trans_id,'Recorded '+nowNairobiISO(),
   cleared?'This account balance is fully cleared. No balance remains on this loan.':'Outstanding balance '+kes(due)+(held?' before applying customer credit.':'.'),
   prepaid?'Applied to future instalments from this payment '+kes(prepaid)+'.':'',
   held?'Credit held for the next eligible invoice '+kes(held)+'. Please check your statement before paying again.':'',
   'This update covers this account only. For help, call MKASH on 0722 592 592.'].filter(Boolean).join('\n\n');
 db.prepare(`INSERT OR IGNORE INTO paybill_notices(payment_id,account_no,mailbox_hash,message,subject,status,created_at,reason)
   VALUES(?,?,?,?,?,?,?,?)`).run(payment,account,hash(email),message,subject,email?'QUEUED':'REVIEW',nowNairobiISO(),email?null:'Missing registered email');
}

// A confirmed employer receipt may be held for review, particularly when payroll is prepared.
// Resolve the mailbox from the employer, never from the caller. The internal key is for lookup only.
export function queueHeldSalaryNotice(db:DatabaseSync,payment:string){
 const row=db.prepare(`SELECT p.trans_id,p.amount_cents,e.salary_account,l.account_no
   FROM mpesa_c2b_transactions p JOIN employer_loan_accounts e ON e.salary_account=p.bill_ref_number
   JOIN salary_advances a ON a.sme_id=e.sme_id JOIN salary_loan_accounts l ON l.advance_id=a.id
   WHERE p.id=? AND p.allocation_status='SUSPENSE' AND p.source_channel IN ('C2B_CALLBACK','PULL_API')
     AND NOT EXISTS (SELECT 1 FROM paybill_notices n WHERE n.payment_id=p.id)
   ORDER BY a.requested_at,a.advance_no,a.id LIMIT 1`).get(payment);
 if(!row)return;
 const email=mailbox(db,String(row.account_no));
 const message=[
   'Thank you. MKASH received your total M-Pesa payment of '+kes(Number(row.amount_cents))+'.',
   'Employer salary advance account '+row.salary_account,'M-Pesa reference '+row.trans_id,
   'Allocation is pending review. Your outstanding balance has not yet been reduced. Please do not pay this receipt again.',
   'For help, call MKASH on 0722 592 592.'
 ].join('\n\n');
 db.prepare(`INSERT OR IGNORE INTO paybill_notices(payment_id,account_no,mailbox_hash,message,subject,status,created_at,reason)
   VALUES(?,?,?,?,?,?,?,?)`).run(payment,row.account_no,hash(email),message,'MKASH payment received · Allocation pending',
     email?'QUEUED':'REVIEW',nowNairobiISO(),email?null:'Missing registered email');
}

export async function deliverPaymentNotices(db:DatabaseSync,now=Date.now()){
 if(!emailEnabled())return;
 const rows=db.prepare("SELECT * FROM paybill_notices WHERE status='QUEUED' AND next_attempt<=? ORDER BY created_at LIMIT 10").all(now);
 for(const row of rows){
   const keys=[row.payment_id,row.account_no];
   const email=mailbox(db,String(row.account_no));
   const update=(status:string,reason:string|null,provider:string|null=null)=>{
     db.prepare('UPDATE paybill_notices SET status=?,reason=?,provider_id=?,sent_at=? WHERE payment_id=? AND account_no=?').run(status,reason,provider,provider?nowNairobiISO():null,...keys);
   };
   if(!email||hash(email)!==row.mailbox_hash){update('REVIEW','Registered email changed');continue;}
   if(Number(row.attempts)>=8){update('REVIEW','Delivery needs review');continue;}
   const claimed=db.prepare(`UPDATE paybill_notices SET attempts=attempts+1,next_attempt=?
     WHERE payment_id=? AND account_no=? AND status='QUEUED' AND next_attempt<=?`)
     .run(now+Math.min(3600000,120000*2**Number(row.attempts)),...keys,now);
   if(!claimed.changes)continue;
   try{
     const res=await fetch('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
       headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.RESEND_API_KEY,'Idempotency-Key':'payment-'+keys.join('-')},
       body:JSON.stringify({from:'MKASH <signin@noreply.mkash.co.ke>',to:[email],subject:row.subject,text:row.message})});
     const id=res.ok&&(await res.json() as {id?:string}).id;
     if(id)update('SENT',null,id);
     else if(!res.ok&&[400,422].includes(res.status))update('REVIEW','Provider rejected notice');
   }catch{ /* Retry using the same provider idempotency key. */ }
   await new Promise(resolve=>setTimeout(resolve,600));
 }
}
