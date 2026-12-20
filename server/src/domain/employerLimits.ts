import type { DatabaseSync } from 'node:sqlite';
import { todayNairobiISO } from './money.js';

export type LimitKind='PAYROLL'|'AGGREGATE'|'EMPLOYEE';
export type LimitRow={amount_cents:number;expires_on:string;review_on:string;id:string};

export function approvedLimit(db:DatabaseSync,sme:string,kind:LimitKind,target:string) {
  return db.prepare(`SELECT id,amount_cents,expires_on,review_on FROM employer_limit_requests
    WHERE sme_id=? AND kind=? AND target_id=? AND status='APPROVED' ORDER BY rowid DESC LIMIT 1`)
    .get(sme,kind,target) as LimitRow|undefined;
}

export function advanceUsage(db:DatabaseSync,sme:string,employee?:string){
  return Number(db.prepare(`SELECT COALESCE(SUM(MAX(0,requested_amount_cents-COALESCE((SELECT SUM(i.paid_amount_cents) FROM invoices i
      WHERE i.salary_advance_id=salary_advances.id AND i.status<>'VOID'),0))),0) used FROM salary_advances
    WHERE sme_id=? AND (? IS NULL OR employee_id=?) AND status IN ('REQUESTED','APPROVED','DISBURSED','EMPLOYER_OVERDUE')`)
    .get(sme,employee??null,employee??null)!.used);
}

export function available(limit:LimitRow|undefined,used:number,today=todayNairobiISO()){
  if(!limit)return Infinity;
  return limit.expires_on<today ? 0 : Math.max(0,limit.amount_cents-used);
}

// Unpaid lines are committed but not yet posted to outstanding principal.
// Exclude the batch itself when checking its release or a partial retry.
export function payrollCapacity(db:DatabaseSync,id:string,excludeBatch?:string){
  const row=db.prepare(`SELECT f.approved_limit_cents cap,f.outstanding_principal_cents used,f.status,
    (SELECT COALESCE(sum(l.net_salary_cents),0) FROM payroll_batches b JOIN payroll_lines l ON l.batch_id=b.id
     WHERE b.facility_id=f.id AND b.id<>? AND b.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')
       AND l.payout_status<>'PAID') reserved,
    (SELECT r.expires_on FROM employer_limit_requests r WHERE r.facility_id=f.id AND r.status='APPROVED'
     ORDER BY r.rowid DESC LIMIT 1) expires
    FROM facilities f WHERE f.id=? AND f.product_family='PAYROLL_FINANCING' AND f.obligor_type='SME'`)
    .get(excludeBatch??'',id) as {cap:number;used:number;reserved:number;status:string;expires:string|null}|undefined;
  if(!row)throw new Error('Payroll financing facility not found.');
  const expired=!!row.expires && row.expires<todayNairobiISO();
  return {...row,expired,available:expired||row.status!=='ACTIVE'?0:Math.max(0,row.cap-row.used-row.reserved)};
}

export function withPayrollCapacity<T extends Record<string,unknown>>(db:DatabaseSync,f:T){
  if(f.product_family!=='PAYROLL_FINANCING'||f.obligor_type!=='SME')return f;
  const c=payrollCapacity(db,String(f.id));
  return {...f,available_limit_cents:c.available,reserved_cents:c.reserved,limit_expires_on:c.expires};
}
