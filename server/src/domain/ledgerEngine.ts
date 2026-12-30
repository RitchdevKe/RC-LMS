import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../db/index.js';
import { nowNairobiISO, todayNairobiISO } from './money.js';

export interface JournalLineInput {
  accountCode: string;
  debitCents?: number;
  creditCents?: number;
  subledgerRef?: string;
  memo?: string;
}

export const CHART_OF_ACCOUNTS = [
  { code: '1010', name: 'Bank Settlement Account (KCB)', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1020', name: 'M-Pesa B2C / PayBill Float', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1021', name: 'Airtel Money payroll float', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1030', name: 'Cheques Pending Clearing', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1210', name: 'Salary Advance Receivable (Employer Obligor)', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1220', name: 'Payroll Financing Receivable (SME)', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1230', name: 'Working Capital Receivable (SME)', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1240', name: 'Digital Infrastructure Receivable (SME)', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1250', name: 'Individual Borrower Receivable', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1260', name: 'Internal Staff Salary Advances Receivable', accountType: 'ASSET', normalBalance: 'DEBIT' },
  { code: '1290', name: 'Allowance for Credit Losses (IFRS 9 / CBK)', accountType: 'ASSET', normalBalance: 'CREDIT' },
  { code: '2110', name: 'Affiliate Commissions Payable', accountType: 'LIABILITY', normalBalance: 'CREDIT' },
  { code: '2120', name: 'Affiliate Retainers Payable', accountType: 'LIABILITY', normalBalance: 'CREDIT' },
  { code: '2140', name: 'Internal Net Salaries Payable', accountType: 'LIABILITY', normalBalance: 'CREDIT' },
  { code: '2130', name: 'Internal Payroll Statutory Deductions Payable (PAYE/NSSF/SHIF)', accountType: 'LIABILITY', normalBalance: 'CREDIT' },
  { code: '2210', name: 'Loan customer prepayments', accountType: 'LIABILITY', normalBalance: 'CREDIT' },
  { code: '2200', name: 'Unallocated / Suspense Receipts', accountType: 'LIABILITY', normalBalance: 'CREDIT' },
  { code: '3010', name: 'Capital & Funding Pool', accountType: 'EQUITY', normalBalance: 'CREDIT' },
  { code: '4010', name: 'Salary Advance Processing Fee Income', accountType: 'INCOME', normalBalance: 'CREDIT' },
  { code: '4020', name: 'Facility Interest & Service Fee Income', accountType: 'INCOME', normalBalance: 'CREDIT' },
  { code: '4030', name: 'Loan & Payroll Processing Fee Income', accountType: 'INCOME', normalBalance: 'CREDIT' },
  { code: '4040', name: 'Loan Access Fee Income', accountType: 'INCOME', normalBalance: 'CREDIT' },
  { code: '4050', name: 'Loan Maintenance Fee Income', accountType: 'INCOME', normalBalance: 'CREDIT' },
  { code: '5010', name: 'Affiliate Commission Expense', accountType: 'EXPENSE', normalBalance: 'DEBIT' },
  { code: '5020', name: 'Internal Staff Salaries & Wages Expense', accountType: 'EXPENSE', normalBalance: 'DEBIT' },
  { code: '5050', name: 'M-Pesa B2C Test Expense', accountType: 'EXPENSE', normalBalance: 'DEBIT' },
  { code: '5030', name: 'Impairment & Credit Loss Provision Expense', accountType: 'EXPENSE', normalBalance: 'DEBIT' },
] as const;

export function ensureChartOfAccounts(db: DatabaseSync): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO ledger_accounts (code, name, account_type, normal_balance) VALUES (?, ?, ?, ?)`
  );
  for (const acc of CHART_OF_ACCOUNTS) {
    stmt.run(acc.code, acc.name, acc.accountType, acc.normalBalance);
  }
}

export function postJournal(
  db: DatabaseSync,
  params: {
    sourceModule: string;
    sourceEventId: string;
    description: string;
    postedBy: string;
    postingDate?: string;
    lines: JournalLineInput[];
  }
): string {
  const postingDate = params.postingDate || todayNairobiISO();
  const date = new Date(postingDate + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(postingDate) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== postingDate) {
    throw new Error(`Invalid postingDate '${postingDate}'. Expected YYYY-MM-DD format.`);
  }

  const activeLines: Array<JournalLineInput & { debitCents: number; creditCents: number }> = [];
  for (const l of params.lines) {
    const d = l.debitCents ?? 0;
    const c = l.creditCents ?? 0;
    if (!Number.isInteger(d) || d < 0 || !Number.isInteger(c) || c < 0) {
      throw new Error(`Invalid negative or non-integer journal amount on account ${l.accountCode}.`);
    }
    if (d > 0 && c > 0) {
      throw new Error(`Journal line for account ${l.accountCode} cannot specify both debit and credit.`);
    }
    if (d === 0 && c === 0) continue;
    activeLines.push({ ...l, debitCents: d, creditCents: c });
  }

  if (activeLines.length < 2) {
    throw new Error('Double-entry journal requires at least 2 active non-zero lines.');
  }

  const totalDebit = activeLines.reduce((s, l) => s + l.debitCents, 0);
  const totalCredit = activeLines.reduce((s, l) => s + l.creditCents, 0);
  if (totalDebit <= 0 || totalDebit !== totalCredit) {
    throw new Error(
      `Unbalanced journal entry: debit=${totalDebit} cents, credit=${totalCredit} cents`
    );
  }

  const distinctCodes = Array.from(new Set(activeLines.map((l) => l.accountCode)));
  const placeholders = distinctCodes.map(() => '?').join(', ');
  const foundAccounts = db
    .prepare(`SELECT code FROM ledger_accounts WHERE code IN (${placeholders})`)
    .all(...distinctCodes) as Array<{ code: string }>;
  const foundSet = new Set(foundAccounts.map((a) => a.code));
  const missingCode = distinctCodes.find((code) => !foundSet.has(code));
  if (missingCode) {
    throw new Error(`GL account code '${missingCode}' does not exist in Chart of Accounts.`);
  }

  const journalId = newId('jrn');
  // Archived journals can leave gaps. Never renumber or collide with retained entries.
  const last = db.prepare(`SELECT COALESCE(MAX(CAST(substr(journal_no,5) AS INTEGER)),0) AS seq
    FROM journals WHERE journal_no GLOB 'JRN-[0-9]*' AND substr(journal_no,5) NOT GLOB '*[^0-9]*'`).get()!;
  const journalNo = 'JRN-' + String(Number(last.seq) + 1).padStart(6,'0');
  const now = nowNairobiISO();
  const periodKey = postingDate.slice(0, 7);

  // Enforce Accounting Period Close lock (reject postings into CLOSED periods)
  const closedPeriod = db
    .prepare(`SELECT period_key, status FROM accounting_periods WHERE period_key = ? AND status = 'CLOSED'`)
    .get(periodKey) as { period_key: string; status: string } | undefined;
  if (closedPeriod) {
    throw new Error(
      `Accounting period ${periodKey} is CLOSED and locked. Reopen the period with an audit reason before posting backdated entries.`
    );
  }

  db.prepare(
    `INSERT INTO journals (id, journal_no, source_module, source_event_id, description, posting_date, posted_by, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'POSTED', ?)`
  ).run(
    journalId,
    journalNo,
    params.sourceModule,
    params.sourceEventId,
    params.description,
    postingDate,
    params.postedBy,
    now
  );

  const lineStmt = db.prepare(
    `INSERT INTO journal_lines (id, journal_id, account_code, debit_cents, credit_cents, subledger_ref, memo)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );

  for (const line of params.lines) {
    const debit = line.debitCents || 0;
    const credit = line.creditCents || 0;
    if (debit === 0 && credit === 0) continue;
    lineStmt.run(
      newId('jln'),
      journalId,
      line.accountCode,
      debit,
      credit,
      line.subledgerRef || null,
      line.memo || null
    );
  }

  return journalId;
}

export function getTrialBalance(db: DatabaseSync, asOfDate?: string) {
  const cutoff = asOfDate && /^\d{4}-\d{2}-\d{2}$/.test(asOfDate) ? asOfDate : null;
  const rows = db
    .prepare(
      `SELECT la.code, la.name, la.account_type, la.normal_balance,
              COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN jl.debit_cents ELSE 0 END), 0) AS total_debit_cents,
              COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN jl.credit_cents ELSE 0 END), 0) AS total_credit_cents
       FROM ledger_accounts la
       LEFT JOIN journal_lines jl ON jl.account_code = la.code
       LEFT JOIN journals j ON j.id = jl.journal_id AND (? IS NULL OR j.posting_date <= ?)
       GROUP BY la.code, la.name, la.account_type, la.normal_balance
       ORDER BY la.code ASC`
    )
    .all(cutoff, cutoff) as Array<{
    code: string;
    name: string;
    account_type: string;
    normal_balance: string;
    total_debit_cents: number;
    total_credit_cents: number;
  }>;

  const totalDebits = rows.reduce((s, r) => s + r.total_debit_cents, 0);
  const totalCredits = rows.reduce((s, r) => s + r.total_credit_cents, 0);

  return {
    asOfDate: cutoff,
    accounts: rows.map((r) => ({
      ...r,
      net_balance_cents:
        r.normal_balance === 'DEBIT'
          ? r.total_debit_cents - r.total_credit_cents
          : r.total_credit_cents - r.total_debit_cents,
    })),
    totalDebitsCents: totalDebits,
    totalCreditsCents: totalCredits,
    isBalanced: totalDebits === totalCredits,
  };
}

export function getFinancialStatements(db: DatabaseSync, asOfDate?: string) {
  const tb = getTrialBalance(db, asOfDate);

  const incomeAccounts = tb.accounts.filter((a) => a.account_type === 'INCOME');
  const expenseAccounts = tb.accounts.filter((a) => a.account_type === 'EXPENSE');
  const totalIncomeCents = incomeAccounts.reduce((s, a) => s + (a.total_credit_cents - a.total_debit_cents), 0);
  const totalExpenseCents = expenseAccounts.reduce((s, a) => s + (a.total_debit_cents - a.total_credit_cents), 0);
  const netIncomeCents = totalIncomeCents - totalExpenseCents;

  const assetAccounts = tb.accounts.filter((a) => a.account_type === 'ASSET').map((a) => ({
    ...a,
    carrying_balance_cents: a.total_debit_cents - a.total_credit_cents,
  }));
  const liabilityAccounts = tb.accounts.filter((a) => a.account_type === 'LIABILITY').map((a) => ({
    ...a,
    carrying_balance_cents: a.total_credit_cents - a.total_debit_cents,
  }));
  const equityAccounts = tb.accounts.filter((a) => a.account_type === 'EQUITY').map((a) => ({
    ...a,
    carrying_balance_cents: a.total_credit_cents - a.total_debit_cents,
  }));

  const totalAssetsCents = assetAccounts.reduce((s, a) => s + a.carrying_balance_cents, 0);
  const totalLiabilitiesCents = liabilityAccounts.reduce((s, a) => s + a.carrying_balance_cents, 0);
  const totalEquityCents = equityAccounts.reduce((s, a) => s + a.carrying_balance_cents, 0);
  const totalLiabilitiesAndEquityCents = totalLiabilitiesCents + totalEquityCents + netIncomeCents;

  return {
    asOfDate: tb.asOfDate,
    incomeStatement: {
      incomeAccounts,
      expenseAccounts,
      totalIncomeCents,
      totalExpenseCents,
      netIncomeCents,
    },
    balanceSheet: {
      assetAccounts,
      liabilityAccounts,
      equityAccounts,
      totalAssetsCents,
      totalLiabilitiesCents,
      totalEquityCents,
      currentPeriodEarningsCents: netIncomeCents,
      totalLiabilitiesAndEquityCents,
      isBalanced: totalAssetsCents === totalLiabilitiesAndEquityCents,
    },
  };
}
