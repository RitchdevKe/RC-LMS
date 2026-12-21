import type { DatabaseSync } from 'node:sqlite';
import {validateKenyanPhone,nowNairobiISO} from './money.js';
import {newId,runInTx} from '../db/index.js';
import type {AuthContext} from '../middleware/auth.js';

// Never write to the salary advance, USSD or sign-in phone when routing pay.
export const payrollEmployees=`(SELECT e.*,p.id AS preference_id,
  COALESCE(p.channel,e.payout_channel) salary_channel, COALESCE(p.account,e.payout_account) salary_account,
  CASE WHEN p.id IS NULL THEN e.bank_name ELSE p.bank_name END salary_bank
  FROM sme_employees e LEFT JOIN employee_payroll_destinations p ON p.rowid=(
    SELECT x.rowid FROM employee_payroll_destinations x WHERE x.sme_id=e.sme_id AND x.employee_id=e.id
    ORDER BY x.rowid DESC LIMIT 1))`;

export function salaryDestination(e:Record<string,any>){
  return {channel:e.salary_channel,account:e.salary_account,bank:e.salary_bank||'',revision:e.preference_id||''};
}
export function forPayroll(e:Record<string,any>){
  return {...e,payout_channel:e.salary_channel,payout_account:e.salary_account,bank_name:e.salary_bank};
}
export class DestinationError extends Error{
  constructor(message:string,public status=400){super(message)}
}
const clean=(s:unknown)=>typeof s==='string'?s.trim():'';
export function changeDestination(db:DatabaseSync,actor:AuthContext,sme:string,id:string,input:Record<string,unknown>){
  const channel=clean(input.channel);
  const bank=channel==='BANK'?clean(input.bank):null;
  const raw=clean(input.account);
  const account=channel==='BANK'?raw:validateKenyanPhone(raw);
  if(!['BANK','MPESA','AIRTEL'].includes(channel))throw new DestinationError('Choose M-Pesa, Airtel Money or bank transfer.');
  if(channel==='BANK'&&(!bank||bank.length>100||!/^\p{L}[^\r\n]*$/u.test(bank)||!/^\d{4,34}$/.test(raw)))
    throw new DestinationError('Enter the bank name and the account number as 4 to 34 digits. Keep leading zeros.');
  if(!account)throw new DestinationError('Enter a valid Kenyan mobile wallet number.');
  if(input.confirmed!==true)throw new DestinationError('Confirm the account belongs to this employee.');
  const batchId=clean(input.batchId);
  if(input.batchId!==undefined&&!batchId)throw new DestinationError('Choose a valid prepared batch.');
  if(actor.portal==='ADMIN'&&!batchId)throw new DestinationError('Select your prepared payroll batch.',403);
  return runInTx(db,()=>{
    const e=db.prepare('SELECT * FROM '+payrollEmployees+' WHERE sme_id=? AND id=? AND status=\'ACTIVE\'').get(sme,id);
    if(!e)throw new DestinationError('Active employee not found for this employer.',404);
    const prev=salaryDestination(e);
    if(prev.revision!==input.revision||prev.account!==input.previousAccount||prev.channel!==input.previousChannel||prev.bank!==input.previousBank)
      throw new DestinationError('Payment details changed. Reload the employee before saving.',409);
    const batch=batchId?db.prepare(`SELECT b.id,b.batch_no,b.version,b.status,b.prepared_by,l.id line,l.payout_channel,l.payout_account,
      l.payout_bank_name,l.payout_status,l.net_payout_cents FROM payroll_batches b JOIN payroll_lines l ON l.batch_id=b.id
      WHERE b.id=? AND b.sme_id=? AND l.employee_id=?`).get(batchId,sme,id):undefined;
    if(batchId&&(!batch||batch.prepared_by!==actor.userId))throw new DestinationError('Only the original batch preparer can amend a payout.',403);
    if(batch&&(batch.status!=='PREPARED'||batch.payout_status!=='PENDING'||batch.version!==input.version))
      throw new DestinationError('Batch already locked or revised. Reload before proceeding.',409);
    if(batch&&channel!=='BANK'&&Number(batch.net_payout_cents)%100)
      throw new DestinationError('The wallet payout must be in whole shillings. Review the batch amounts first.');
    const changed=channel!==prev.channel||account!==prev.account||bank!==(prev.bank||null);
    const updateLine=batch&&(channel!==batch.payout_channel||account!==batch.payout_account||bank!==batch.payout_bank_name);
    if(batch&&!updateLine||!batch&&!changed)throw new DestinationError('These payment details are already in use.');
    const now=nowNairobiISO(),ref=changed?newId('dest'):prev.revision;
    const audit=(action:string,type:string,target:string,before:object,after:object)=>{
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,before_json,after_json,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(newId('aud'),batch?.batch_no||ref,actor.userId,actor.role,actor.portal,sme,action,type,target,JSON.stringify(before),JSON.stringify(after),now);
    };
    const next={employeeId:id,channel,bank,ending:account.slice(-4),destinationId:ref};
    if(changed){
      db.prepare(`INSERT INTO employee_payroll_destinations(id,sme_id,employee_id,channel,account,bank_name,changed_by,changed_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(ref,sme,id,channel,account,bank,actor.userId,now);
      audit('PAYROLL_DESTINATION_CHANGED','EMPLOYEE',id,{channel:prev.channel,bank:prev.bank,ending:prev.account.slice(-4),destinationId:prev.revision},next);
    }
    if(batch){
      db.prepare('UPDATE payroll_lines SET payout_channel=?,payout_account=?,payout_bank_name=? WHERE id=?').run(channel,account,bank,batch.line);
      db.prepare("UPDATE payroll_batches SET version=version+1 WHERE id=? AND status='PREPARED'").run(batch.id);
      audit('PAYROLL_BATCH_DESTINATION_REVISED','PAYROLL_BATCH',batchId,
        {version:batch.version,line:batch.line,channel:batch.payout_channel,bank:batch.payout_bank_name,ending:String(batch.payout_account).slice(-4)},
        {...next,version:Number(batch.version)+1,line:batch.line});
    }
    return {message:batch?'Batch updated. Review the revised payout before approval.':'Payment details saved for future batches. Existing batches are unchanged.'};
  });
}
