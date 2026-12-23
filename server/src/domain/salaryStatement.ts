import type { DatabaseSync } from 'node:sqlite';
import { ADVANCE_REMAINING_CENTS_SQL } from './payrollEngine.js';
import { companyDetails } from './loanAccounts.js';
import { todayNairobiISO } from './money.js';

/** Paid-out salary advances by employee. Null means there are none for this selection. */
export function salaryStatement(db: DatabaseSync, smeId: string | null, employeeId: string | null) {
  const rows=db.prepare(`SELECT s.legal_name company,a.sme_id,a.employee_id,a.employee_name,a.advance_no,
    l.account_no,e.salary_account,substr(a.requested_at,1,10) requested,a.requested_amount_cents gross,a.processing_fee_cents fee,
    a.net_payout_cents net,${ADVANCE_REMAINING_CENTS_SQL} balance,
    COALESCE(pb.batch_no,a.settlement_ref) recovery,a.provider_ref
    FROM salary_advances a JOIN smes s ON s.id=a.sme_id
    JOIN salary_loan_accounts l ON l.advance_id=a.id JOIN employer_loan_accounts e ON e.sme_id=a.sme_id
    LEFT JOIN payroll_batches pb ON pb.id=a.settled_via_batch_id AND pb.sme_id=a.sme_id
    WHERE a.status IN ('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_EMPLOYER_REMITTANCE','SETTLED_BY_PAYROLL_NETTING')
      AND (? IS NULL OR a.sme_id=?) AND (? IS NULL OR a.employee_id=?)
    ORDER BY s.legal_name,a.sme_id,a.employee_id,a.requested_at,a.advance_no`)
    .all(smeId,smeId,employeeId,employeeId) as any[];
  if(!rows.length)return null;
  const totals=()=>({gross:0,fee:0,net:0,recovered:0,balance:0});
  const total=totals();
  const staff=new Map<string,{company:string;name:string;totals:ReturnType<typeof totals>;batches:any[]}>();
  for(const r of rows){
    const key=JSON.stringify([r.sme_id,r.employee_id]);
    if(!staff.has(key))staff.set(key,{company:r.company,name:r.employee_name,totals:totals(),batches:[]});
    const employee=staff.get(key)!;
    const recovered=r.gross-r.balance;
    for(const t of [total,employee.totals]){
      t.gross+=r.gross;t.fee+=r.fee;t.net+=r.net;t.recovered+=recovered;t.balance+=r.balance;
    }
    employee.batches.push({...r,recovered,accumulated:employee.totals.gross});
  }
  return {issuer:companyDetails(db),asOf:todayNairobiISO(),employees:[...staff.values()],total,count:rows.length};
}
