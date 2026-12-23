import type { DatabaseSync } from 'node:sqlite';
import {newId} from '../db/index.js';
import {nowNairobiISO} from './money.js';

type Candidate={id:string;amountCents:number;remaining:number};
export type Revision={
  batch:string;version:number;line:string;before:number;after:number;payout:number;
  released:string[];delta:number;
};

// Compute the exact proposal again inside the decision transaction. A changed
// version, locked batch or payment evidence makes the original request stale.
export function revisionPlan(db:DatabaseSync,sme:string,items:Candidate[]):Revision[]{
 const byLine=new Map<string,Revision>();
 for(const item of items){
  const rows=db.prepare(`SELECT b.batch_no,b.version,b.status,b.locked_at,b.approved_by_sme,b.disbursement_date,
    l.id,l.sa_deduction_cents,l.net_payout_cents,l.net_salary_cents,l.payout_channel,l.payout_status,l.provider_ref,
    l.employee_id=a.employee_id same_employee,
    (SELECT sum(max(0,x.requested_amount_cents-coalesce((SELECT sum(paid_amount_cents) FROM invoices
        WHERE salary_advance_id=x.id AND status<>'VOID'),0))) FROM salary_advances x
       WHERE x.employee_id=l.employee_id AND x.sme_id=b.sme_id AND x.settlement_ref IS NULL
       AND x.status IN ('DISBURSED','EMPLOYER_OVERDUE')) current_deduction,
    EXISTS(SELECT 1 FROM payment_instructions p WHERE p.source_type='PAYROLL_LINE' AND p.source_id=l.id) instructed,
    EXISTS(SELECT 1 FROM reconciliation_entries r WHERE r.direction='OUTBOUND' AND trim(r.notes)=b.batch_no) has_evidence
    FROM payroll_batches b JOIN payroll_lines l ON l.batch_id=b.id
    JOIN json_each(l.linked_advance_ids) k JOIN salary_advances a ON a.id=k.value
    WHERE a.id=? AND b.sme_id=? AND a.sme_id=b.sme_id AND b.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')`).all(item.id,sme);
  if(!rows.length)continue;
  const r=rows[0];
  if(rows.length!==1||r.status!=='PREPARED'||r.locked_at||r.approved_by_sme||r.disbursement_date||r.provider_ref||
     r.payout_status!=='PENDING'||r.current_deduction!==r.sa_deduction_cents||!r.same_employee||r.instructed||r.has_evidence||
     Number(r.net_salary_cents)!==Number(r.net_payout_cents)+Number(r.sa_deduction_cents))
     throw Error('Payroll is locked, inconsistent or already has payout evidence. Keep this receipt in review.');
  const line=String(r.id),before=Number(r.sa_deduction_cents);
  const change=byLine.get(line)??{line,batch:String(r.batch_no),version:Number(r.version),before,after:before,
    payout:Number(r.net_payout_cents),released:[] as string[],delta:0};
  change.delta+=item.amountCents;
  change.after-=item.amountCents;
  change.payout+=item.amountCents;
  if(!item.remaining)change.released.push(item.id);
  if(change.after<0)throw Error('Payroll deduction is smaller than the proposed change.');
  byLine.set(line,change);
 }
 return [...byLine.values()];
}

export function revisePreparedPayroll(db:DatabaseSync,changes:Revision[],sme:string,ref:string,actor:string,role:string){
 const batches=new Map<string,number>();
 for(const c of changes){
   const l=db.prepare('SELECT linked_advance_ids,payout_channel FROM payroll_lines WHERE id=?').get(c.line)!;
   const remaining=(JSON.parse(String(l.linked_advance_ids)) as string[]).filter(id=>!c.released.includes(id));
   if(l.payout_channel!=='BANK'&&c.payout%100)throw Error('This payment would leave a fractional mobile payout. Review the batch.');
   const changed=db.prepare(`UPDATE payroll_lines SET linked_advance_ids=?,sa_deduction_cents=?,net_payout_cents=?
     WHERE id=? AND payout_status='PENDING' AND sa_deduction_cents=? AND net_salary_cents=?`)
     .run(JSON.stringify(remaining),c.after,c.payout,c.line,c.before,c.payout+c.after);
   if(changed.changes!==1)throw Error('Payroll line changed. Review the batch again.');
   batches.set(c.batch,(batches.get(c.batch)||0)+c.delta);
 }
 for(const [batch,amount] of batches){
   const lines=changes.filter(c=>c.batch===batch);
   const row=db.prepare(`UPDATE payroll_batches SET version=version+1,total_sa_deduction_cents=total_sa_deduction_cents-?,
     total_payout_cents=total_payout_cents+? WHERE batch_no=? AND sme_id=? AND version=? AND status='PREPARED'
     AND approved_by_sme IS NULL AND locked_at IS NULL AND total_sa_deduction_cents>=?
     AND total_net_salary_cents=total_sa_deduction_cents+total_payout_cents RETURNING id,version`)
     .get(amount,amount,batch,sme,lines[0].version,amount);
   if(!row)throw Error('The payroll batch changed. Review it again.');
   db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
     VALUES(?,?,?,?,'ADMIN',?,'PAYROLL_DEDUCTION_REVISED','PAYROLL_BATCH',?,?,?,?)`).run(newId('aud'),ref,actor,role,sme,row.id,
     JSON.stringify({batch,version:row.version,lines}),'Approved paybill repayment reduces pending payroll deductions. Employer review required.',nowNairobiISO());
 }
}