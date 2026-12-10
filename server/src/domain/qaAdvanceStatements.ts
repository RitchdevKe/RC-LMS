import type { DatabaseSync } from 'node:sqlite';

export function qaAdvanceStatements(db: DatabaseSync, userId: string | null, cutoff: string | null = null, employerId: string | null = null) {
  const rows = db.prepare(`SELECT a.id AS advance_no, a.owner_user_id, a.employee_id, a.sme_id, a.snapshot_id,
      s.roster_period_id, s.period_label, r.approved_by AS roster_confirmed_by, r.confirmed_at AS roster_confirmed_at,
      a.created_at, l.posting, l.account, l.debit_cents, l.credit_cents
    FROM qa_staff_advances a
    JOIN users u ON u.id=a.owner_user_id AND u.portal='EMPLOYEE' AND u.employee_id=a.employee_id
    JOIN net_salary_snapshots s ON s.id=a.snapshot_id AND s.employee_id=a.employee_id AND s.sme_id=a.sme_id
    JOIN employee_roster_periods r ON r.id=s.roster_period_id AND r.sme_id=s.sme_id AND r.status='CONFIRMED'
    JOIN qa_staff_journal_lines l ON l.advance_id=a.id
    WHERE (? IS NULL OR a.owner_user_id=?) AND (? IS NULL OR substr(a.created_at,1,10)<=?)
      AND (? IS NULL OR a.sme_id=?)
    ORDER BY a.created_at DESC,a.id,l.posting,l.account`).all(userId,userId,cutoff,cutoff,employerId,employerId);
  type Line = { journal_ref: string; account: string; debit_cents: number; credit_cents: number };
  const statements = new Map<string, {ledger: string; advance_no: string; status: string; lines: Line[]; [key:string]:unknown}>();
  for (const {posting,account,debit_cents,credit_cents,...source} of rows) {
    const key = String(source.advance_no);
    const statement = statements.get(key) ?? {...source, ledger:'QA_SIMULATION', advance_no:key, status:'', lines:[] as Line[]};
    statement.lines.push({journal_ref:key+'-'+posting, account:String(account), debit_cents:Number(debit_cents), credit_cents:Number(credit_cents)});
    statements.set(key,statement);
  }
  return [...statements.values()].map(statement => {
    const outstanding = statement.lines.filter(line=>line.account==='QA_ADVANCE_RECEIVABLE')
      .reduce((balance,line)=>balance+line.debit_cents-line.credit_cents,0);
    const repaid = statement.lines.some(line=>line.account==='QA_ADVANCE_RECEIVABLE' && line.credit_cents>0);
    return {...statement,outstanding_cents:outstanding,status:repaid && outstanding===0 ? 'SETTLED' : 'OUTSTANDING'};
  });
}
