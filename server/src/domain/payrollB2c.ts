import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {allowsDemoData,isIsolatedDatabase,runInTx} from '../db/index.js';
import {reserveB2c,resolveB2cConfig} from './mpesaDaraja.js';
import {normalizeKenyanMsisdn} from './mpesaStk.js';
import {payrollReleaseBlocked} from './approvalControls.js';
import {payrollCapacity} from './employerLimits.js';
import {grossPayroll} from './payrollBilling.js';
import {checkLineDeductions,getPayrollBatchDetails} from './payrollEngine.js';
import {todayNairobiISO} from './money.js';

export function reservePayroll(db:DatabaseSync,id:string,actor:{userId:string;role:string},review:{version:number;amount:number;attempts:string[]}) {
  return runInTx(db,()=>{
    const {batch:b,lines}=getPayrollBatchDetails(db,id);
    if(!b || !b.approved_by_sme || !b.locked_at || !['SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED'].includes(String(b.status)))
      throw Error('The employer must approve and lock the payroll first.');
    const blocked=payrollReleaseBlocked(db,b,actor.userId);
    if(blocked)throw Error(blocked);
    const unpaid=lines.filter(l=>l.payout_status!=='PAID');
    const pending=unpaid.reduce((n,l)=>n+Number(l.net_payout_cents),0);
    if(!unpaid.length || review.version!==b.version || review.amount!==pending ||
       JSON.stringify(unpaid.map(l=>l.b2c_attempt||null))!==JSON.stringify(review.attempts))
      throw Error('The batch or payout attempts changed. Refresh and review the remaining payouts.');
    if(!isIsolatedDatabase(db)&&!allowsDemoData(db)){
      const cfg=resolveB2cConfig(db);
      if(cfg.env!=='production'||!cfg.isB2cLiveConfigured||cfg.b2cShortcode!=='4201785')
        throw Error('Verify the production M-Pesa B2C configuration for 4201785 before releasing.');
    }
    const fac=db.prepare(`SELECT f.id FROM facilities f WHERE f.id=? AND f.obligor_id=? AND f.status='ACTIVE'
      AND f.product_family='PAYROLL_FINANCING'`).get(b.facility_id,b.sme_id);
    if(!fac||b.fee_bps==null)throw Error('Check payroll financing approval and fees.');
    const capacity=payrollCapacity(db,String(b.facility_id),id);
    const required=grossPayroll(Number(b.total_net_salary_cents),Number(b.fee_bps))-Number(b.funded_cents);
    if(capacity.expired||required<=0||required>capacity.available)throw Error('Insufficient payroll headroom or expired limit.');
    if(db.prepare("SELECT 1 FROM accounting_periods WHERE period_key=? AND status='CLOSED'").get(todayNairobiISO().slice(0,7)))
      throw Error('The current accounting period is closed.');
    if(db.prepare(`SELECT 1 FROM manual_repayments p JOIN json_each(p.summary_json,'$.revisions') c
        WHERE p.borrower_id=? AND p.status='PENDING' AND json_extract(c.value,'$.batch')=?`).get(b.sme_id,b.batch_no))
      throw Error('Resolve the pending salary advance payment before disbursement.');
    const seen=new Set<string>();
    const sends=unpaid.map(l=>{
      const phone=normalizeKenyanMsisdn(String(l.payout_account));
      const cents=Number(l.net_payout_cents);
      if(!phone || seen.has(phone)||l.payout_channel!=='MPESA'||cents<1000||cents%100)
        throw Error('Each unpaid line must have a distinct M-Pesa number and whole-shilling payout of at least KES 10.');
      seen.add(phone);
      if(!db.prepare(`SELECT 1 FROM net_salary_snapshots n JOIN sme_employees e ON e.id=n.employee_id AND e.sme_id=n.sme_id
        WHERE e.status='ACTIVE' AND n.id=? AND e.id=? AND e.sme_id=? AND n.period_label=? AND n.net_salary_cents>=?`)
        .get(l.salary_snapshot_id,l.employee_id,b.sme_id,b.period_label,l.net_salary_cents))
        throw Error('Check the active employee and confirmed roster for each payout.');
      checkLineDeductions(db,String(b.sme_id),l as unknown as Parameters<typeof checkLineDeductions>[2]);
      if(db.prepare(`SELECT 1 FROM payment_instructions WHERE source_id=? AND source_type='PAYROLL_LINE' AND status<>'FAILED'`).get(l.id)
        || db.prepare(`SELECT 1 FROM reconciliation_entries WHERE direction='OUTBOUND' AND channel='MPESA'
            AND trim(notes)=? AND trim(counterparty)=?`).get(b.batch_no,l.payout_account))
        throw Error('An existing or uncertain payout must be reconciled first. No repeat payment sent.');
      db.prepare("UPDATE payroll_lines SET payout_status='PENDING',failure_reason=NULL WHERE id=?").run(l.id);
      return reserveB2c(db,{requestId:randomUUID(),phone,amountKes:cents/100,recipientName:String(l.employee_name),
        commandId:'BusinessPayment',remarks:'Payroll '+b.batch_no,occasion:'Payroll',sourceType:'PAYROLL_LINE',
        sourceId:String(l.id),actorUserId:actor.userId,actorRole:actor.role});
    });
    db.prepare("UPDATE payroll_batches SET approved_by_siscom=?,status=CASE WHEN status='SME_APPROVED' THEN 'RELEASE_PENDING' ELSE status END WHERE id=?").run(actor.userId,id);
    return sends;
  });
}
