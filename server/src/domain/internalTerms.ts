import type { DatabaseSync } from 'node:sqlite';
import { salaryLimitCents, manualSalaryLimit } from './salaryBands.js';
import { salaryAdvanceFeeBps } from './advanceFee.js';
import { approvedLimit, available, advanceUsage } from './employerLimits.js';
import { todayNairobiISO } from './money.js';

/** Resolve the internal payroll owner by registration, never by a company name or shared email. */
export function internalTerms(db:DatabaseSync,staffId:string,net:number,used:number){
  const owner=db.prepare(`SELECT sme_id FROM staff_registrations WHERE staff_id=?`).get(staffId);
  const sme=owner?String(owner.sme_id):null;
  const feeBps=salaryAdvanceFeeBps(db,sme);
  const employee=sme && db.prepare(`SELECT e.id FROM sme_employees e JOIN internal_staff i ON i.id=?
    AND e.national_id=i.national_id AND i.national_id<>''
    WHERE e.sme_id=? AND e.status='ACTIVE'`).get(staffId,sme);
  const target=employee?String(employee.id):null;
  const limit=sme && target?approvedLimit(db,sme,'EMPLOYEE',target):undefined;
  const committed=sme && target?advanceUsage(db,sme,target):used;
  const pool=sme?approvedLimit(db,sme,'AGGREGATE',sme):undefined;
  const poolFree=pool&&sme?available(pool,advanceUsage(db,sme)):Infinity;
  const manual=limit && limit.expires_on>=todayNairobiISO()?Number(limit.amount_cents):0;
  const cap=salaryLimitCents(net,manual);
  const missingManual=manualSalaryLimit(net)&&!manual;
  const feeReady=Number.isSafeInteger(feeBps)&&feeBps>0&&feeBps<10000;
  const free=feeReady?Math.max(0,Math.min(cap-committed,available(limit,committed),poolFree)):0;
  return {sme,feeBps,cap,free,missingManual,feeReady};
}
