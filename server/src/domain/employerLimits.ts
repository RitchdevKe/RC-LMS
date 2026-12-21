import { payrollRateBps } from './advanceFee.js';
import type { DatabaseSync } from 'node:sqlite';
import { todayNairobiISO } from './money.js';

export type LimitKind='PAYROLL'|'AGGREGATE'|'EMPLOYEE';
export type LimitRow={amount_cents:number;expires_on:string;review_on:string;id:string};

// Only count active employees on the latest confirmed roster. A salary
// reduction takes effect immediately, an increase needs roster confirmation.
export function confirmedNetPayroll(db:DatabaseSync,smeId:string){
  const rows=db.prepare(`WITH latest AS (
      SELECT id,period_label FROM employee_roster_periods
      WHERE sme_id=? AND status='CONFIRMED' AND period_label GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
        AND substr(period_label,6) BETWEEN '01' AND '12'
      ORDER BY period_label DESC,confirmed_at DESC,rowid DESC LIMIT 1
    )
    SELECT e.id employeeId,ns.id snapshotId,MIN(ns.net_salary_cents,e.net_salary_cents) cents
    FROM sme_employees e JOIN net_salary_snapshots ns ON ns.rowid=(
      SELECT s.rowid FROM net_salary_snapshots s JOIN latest r ON r.id=s.roster_period_id AND r.period_label=s.period_label
      WHERE s.employee_id=e.id AND s.sme_id=e.sme_id ORDER BY s.created_at DESC,s.rowid DESC LIMIT 1
    )
    WHERE e.sme_id=? AND e.status='ACTIVE' AND ns.employee_status='ACTIVE' AND e.net_salary_cents>0 AND ns.net_salary_cents>0
    ORDER BY e.id`).all(smeId,smeId) as Array<{employeeId:string;snapshotId:string;cents:number}>;
  return {cents:rows.reduce((n,r)=>n+r.cents,0),rows};
}

export function approvedLimit(db:DatabaseSync,sme:string,kind:LimitKind,target:string) {
  return db.prepare(`SELECT id,amount_cents,expires_on,review_on FROM employer_limit_requests
    WHERE sme_id=? AND kind=? AND target_id=? AND status='APPROVED' ORDER BY rowid DESC LIMIT 1`)
    .get(sme,kind,target) as LimitRow|undefined;
}

export function advanceUsage(db:DatabaseSync,sme:string,employee?:string){
  // Both channels reserve the same employee headroom, including uncollected internal advances.
  const internal=Number(db.prepare(`SELECT COALESCE(SUM(a.requested_amount_cents),0) used
    FROM internal_salary_advances a JOIN internal_staff i ON i.id=a.staff_id
    JOIN staff_registrations r ON r.staff_id=i.id
    WHERE r.sme_id=? AND a.status IN ('PENDING','APPROVED','DISBURSED') AND (? IS NULL OR EXISTS(
      SELECT 1 FROM sme_employees e WHERE e.id=? AND e.sme_id=r.sme_id AND i.national_id<>'' AND e.national_id=i.national_id))`)
    .get(sme,employee??null,employee??null)!.used);
  return internal+Number(db.prepare(`SELECT COALESCE(SUM(MAX(0,requested_amount_cents-COALESCE((SELECT SUM(i.paid_amount_cents) FROM invoices i
      WHERE i.salary_advance_id=salary_advances.id AND i.status<>'VOID'),0))),0) used FROM salary_advances
    WHERE sme_id=? AND (? IS NULL OR employee_id=?) AND status IN ('REQUESTED','APPROVED','DISBURSED','EMPLOYER_OVERDUE')`)
    .get(sme,employee??null,employee??null)!.used);
}

export function available(limit:LimitRow|undefined,used:number,today=todayNairobiISO()){
  if(!limit)return Infinity;
  return limit.expires_on<today ? 0 : Math.max(0,limit.amount_cents-used);
}

// Approved requests reserve their unused principal once. Employee lines inside
// a request reduce its remaining room without reserving the parent limit twice.
export function payrollCapacity(db:DatabaseSync,id:string,excludeBatch?:string){
  const facility = db.prepare(`SELECT f.obligor_id, f.status, CASE WHEN i.kind='LOAN' AND EXISTS(SELECT 1 FROM credit_applications a WHERE a.id=i.application_id AND a.status='DISBURSED') THEN f.disbursed_principal_cents ELSE f.approved_limit_cents END cap,
      f.disbursed_principal_cents funded, f.outstanding_principal_cents used,
      COALESCE(i.kind,'LIMIT') kind,i.limit_facility_id parent
    FROM facilities f LEFT JOIN payroll_application_intents i ON i.application_id=f.application_id
    WHERE f.id=? AND f.product_family='PAYROLL_FINANCING' AND f.obligor_type='SME'`)
    .get(id) as {obligor_id:string;status:string;cap:number;funded:number;used:number;kind:string;parent:string|null}|undefined;
  if(!facility)throw new Error('Payroll financing facility not found.');
  const parentId=facility.parent ?? id;
  const parent=db.prepare(`SELECT f.approved_limit_cents cap, f.outstanding_principal_cents used, f.status,
      (SELECT r.expires_on FROM employer_limit_requests r WHERE r.facility_id=f.id AND r.status='APPROVED'
        ORDER BY r.rowid DESC LIMIT 1) expires
    FROM facilities f WHERE f.id=? AND f.obligor_id=? AND f.obligor_type='SME' AND f.product_family='PAYROLL_FINANCING'`)
    .get(parentId,facility.obligor_id) as {cap:number;used:number;status:string;expires:string|null}|undefined;
  if(!parent)throw new Error('No matching employer payroll limit.');
  const expired=!!parent.expires && parent.expires<todayNairobiISO();
  const reservations=db.prepare(`SELECT COALESCE(SUM(COALESCE(ROUND(b.total_net_salary_cents*10000.0/(10000-t.fee_bps))-t.funded_cents,
        (SELECT SUM(l.net_salary_cents) FROM payroll_lines l WHERE l.batch_id=b.id AND l.payout_status<>'PAID'))),0) cents
    FROM payroll_batches b LEFT JOIN payroll_batch_terms t ON t.batch_id=b.id
    WHERE b.facility_id=? AND b.id<>? AND b.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')`);
  const children=db.prepare(`SELECT COALESCE(SUM(f.outstanding_principal_cents),0) used,
      COALESCE(SUM(CASE WHEN f.status='ACTIVE' AND f.id<>? AND NOT EXISTS(SELECT 1 FROM credit_applications a WHERE a.id=i.application_id AND a.status='DISBURSED') THEN MAX(0, f.approved_limit_cents-f.disbursed_principal_cents) ELSE 0 END),0) reserved
    FROM payroll_application_intents i JOIN facilities f ON f.application_id=i.application_id
    WHERE i.limit_facility_id=? AND i.kind='LOAN' AND f.obligor_id=?`).get(id,parentId,facility.obligor_id) as {used:number;reserved:number};
  const parentUsed=parent.used+children.used;
  const parentReserved=Number(reservations.get(parentId,excludeBatch??'')!.cents)+children.reserved;
  const active=!expired && parent.status==='ACTIVE' && facility.status==='ACTIVE';
  const free=Math.max(0,parent.cap-parentUsed-parentReserved);
  const common={kind:facility.kind,parent:facility.parent,status:facility.status,cap:facility.cap,expires:parent.expires,expired};
  if(facility.kind==='LOAN'){
    const reserved=Number(reservations.get(id,excludeBatch??'')!.cents);
    const room=facility.cap-facility.funded;
    return {...common,used:facility.used,reserved,available:active?Math.max(0,Math.min(room,free)-reserved):0};
  }
  return {...common,used:parentUsed,reserved:parentReserved,available:active?free:0};
}

export function withPayrollCapacity<T extends Record<string,unknown>>(db:DatabaseSync,f:T){
  if(f.product_family!=='PAYROLL_FINANCING'||f.obligor_type!=='SME')return f;
  const c=payrollCapacity(db,String(f.id));
  return {...f,batch_rate_bps:payrollRateBps(db,String(f.obligor_id),Number(f.interest_rate_bps)),payroll_kind:c.kind,payroll_limit_id:c.parent,used_limit_cents:c.used,available_limit_cents:c.available,reserved_cents:c.reserved,limit_expires_on:c.expires};
}
