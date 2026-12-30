import type { DatabaseSync } from 'node:sqlite';
import { monthlyDue, nearestDay, onDay } from './loanDates.js';
import { receiptAllocation, receivableAccountFor } from './invoiceSettlement.js';
import { addCalendarDaysISO, nowNairobiISO, todayNairobiISO } from './money.js';

/**
 * Monthly instalments on company term loans. Interest is fixed: the same share of the original loan every month.
 * Payments cover the oldest instalment first, its interest and then its principal, so a short payment stays visible as a shortfall.
 */
export type InstalmentStatus = 'PAID' | 'PART_PAID' | 'OVERDUE' | 'DUE_SOON' | 'UPCOMING';
export type Instalment = { instalmentNo: number; startDate: string; dueDate: string; openingBalanceCents: number; principalCents: number; /** Everything charged in the month: the interest, plus maintenanceCents of it that is the month's share of the maintenance fee. */
  interestCents: number; maintenanceCents: number; totalDueCents: number; closingBalanceCents: number; paidInterestCents: number; paidPrincipalCents: number; paidCents: number; shortfallCents: number;
  interestDays: number; daysLate: number; status: InstalmentStatus };
type Row = Record<string, any>;
type Terms = { start: string; end: string; principal: number; rateBps: number; months: boolean; carried?: number; /** Maintenance fee for the whole loan, charged once and spread over the instalments. */ maintenance?: number; day?: number | null;
  /** Dates kept after the repayment date was changed, with the days of interest each instalment carries (30 is a full month). */
  set?: Array<{ date: string; days: number }> };

export function installInstalments(db: DatabaseSync) {
  db.exec(`
    -- Written when a loan is restructured: instalments start again from that day on what was still owed.
    CREATE TABLE IF NOT EXISTS instalment_plans(
      facility_id TEXT PRIMARY KEY REFERENCES facilities(id) ON DELETE CASCADE, start_date TEXT NOT NULL,
      principal_cents INTEGER NOT NULL CHECK(principal_cents>0), carried_interest_cents INTEGER NOT NULL DEFAULT 0 CHECK(carried_interest_cents>=0),
      cash_before_cents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, carried_maintenance_cents INTEGER NOT NULL DEFAULT 0
    );
    -- Written when the repayment date is changed on a running loan: every instalment's date from then on.
    CREATE TABLE IF NOT EXISTS instalment_dates(facility_id TEXT PRIMARY KEY REFERENCES facilities(id) ON DELETE CASCADE, dates_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS loan_defaults(
      id INTEGER PRIMARY KEY, facility_id TEXT NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
      arrears_cents INTEGER NOT NULL, reason TEXT NOT NULL, marked_by TEXT NOT NULL, marked_at TEXT NOT NULL,
      cleared_by TEXT, cleared_at TEXT, clear_reason TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS loan_default_open ON loan_defaults(facility_id) WHERE cleared_at IS NULL;
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('instalment_plans') WHERE name='carried_maintenance_cents'").get())
    db.exec('ALTER TABLE instalment_plans ADD COLUMN carried_maintenance_cents INTEGER NOT NULL DEFAULT 0');
}

/**
 * The agreed instalments, before any payment. Each is rounded up to a whole shilling, and the extra comes off the last one.
 * The last never charges more than agreed: any cents left on it are dropped from its charges.
 */
export function agreedInstalments(t: Terms) {
  const step = (i: number) => (t.months ? monthlyDue(t.start, i, t.day) : addCalendarDaysISO(t.start, i * 30));
  const dates: string[] = [];
  if (t.set) dates.push(...t.set.map((s) => s.date));
  else {
    for (let i = 1; i <= 600 && step(i) < t.end; i++) dates.push(step(i));
    dates.push(t.end);
  }
  const full = (t.principal * t.rateBps) / 10000, count = dates.length, fee = t.maintenance ?? 0;
  let balance = t.principal;
  return dates.map((dueDate, i) => {
    const startDate = i ? dates[i - 1] : t.start, last = i === dates.length - 1;
    // A final part-month is charged by the day; every other month carries the full fixed interest.
    const days = t.set ? t.set[i].days : !last || dueDate === step(i + 1) ? 30 : Math.min(30, Math.max(0, Math.round((Date.parse(dueDate) - Date.parse(startDate)) / 86400000)));
    const share = Math.floor(fee / count), interest = Math.round((full * days) / 30) + (i ? 0 : t.carried ?? 0);
    let maintenanceCents = last ? fee - share * (count - 1) : share, interestCents = interest + maintenanceCents;
    if (last) interestCents -= Math.min(interestCents, (balance + interestCents) % 100);
    maintenanceCents = Math.min(maintenanceCents, interestCents);
    const whole = Math.ceil((t.principal + interestCents * count) / (count * 100)) * 100;
    const principalCents = last ? balance : Math.min(balance, whole - interestCents), openingBalanceCents = balance;
    balance -= principalCents;
    return { instalmentNo: i + 1, startDate, dueDate, openingBalanceCents, principalCents, interestCents, maintenanceCents, totalDueCents: principalCents + interestCents, closingBalanceCents: balance, interestDays: days };
  });
}

const cashIn = (db: DatabaseSync, id: string) => Number(db.prepare(`SELECT COALESCE(SUM(r.amount_cents-COALESCE(c.available_cents,0)),0) n FROM payment_receipts r
  LEFT JOIN loan_customer_credits c ON c.receipt_id=r.id WHERE r.facility_id=? AND r.clearing_status='CLEARED'`).get(id)!.n);

export function loanPlan(db: DatabaseSync, facilityId: string, asOf = todayNairobiISO()) {
  const f = db.prepare('SELECT * FROM facilities WHERE id=?').get(facilityId) as Row | undefined;
  if (!f || !['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(f.product_family) || f.obligor_type !== 'SME' || f.structure !== 'TERM'
    || !f.start_date || !f.maturity_date || f.disbursed_principal_cents <= 0 || db.prepare('SELECT 1 FROM facility_drawdowns WHERE facility_id=?').get(f.id)) return null;
  const fresh = db.prepare('SELECT * FROM instalment_plans WHERE facility_id=?').get(f.id) as Row | undefined;
  if (f.status === 'RESTRUCTURED' && !fresh) return null;
  const app = db.prepare('SELECT tenor_months FROM credit_applications WHERE id=?').get(f.application_id);
  const principal = Number(fresh?.principal_cents ?? f.disbursed_principal_cents), start = String(fresh?.start_date ?? f.start_date);
  const kept = db.prepare('SELECT dates_json FROM instalment_dates WHERE facility_id=?').get(f.id);
  const monthly = !!fresh || !!app?.tenor_months;
  const agreed = agreedInstalments({ start, end: String(f.maturity_date), principal, rateBps: Number(f.interest_rate_bps), months: monthly, day: f.repayment_day, set: kept && JSON.parse(String(kept.dates_json)), carried: Number(fresh?.carried_interest_cents ?? 0),
    maintenance: fresh ? Number(fresh.carried_maintenance_cents) : Math.round((principal * Number(f.maintenance_fee_bps ?? 0)) / 10000) });

  const outstanding = Number(f.outstanding_principal_cents), settled = f.status === 'SETTLED' || outstanding <= 0;
  let principalPool = Math.max(0, principal - outstanding);
  let interestPool = Math.max(0, cashIn(db, f.id) - Number(fresh?.cash_before_cents ?? 0) - principalPool);
  const interestPaid = interestPool, soon = addCalendarDaysISO(asOf, 7);
  const rows: Instalment[] = agreed.map((a) => {
    const paidInterestCents = Math.min(interestPool, a.interestCents), paidPrincipalCents = Math.min(principalPool, a.principalCents);
    interestPool -= paidInterestCents;
    principalPool -= paidPrincipalCents;
    const paidCents = paidInterestCents + paidPrincipalCents;
    // A loan cleared early owes no interest for the months that were never used.
    const shortfallCents = settled ? 0 : a.totalDueCents - paidCents, late = shortfallCents > 0 && a.dueDate < asOf;
    return { ...a, paidInterestCents, paidPrincipalCents, paidCents, shortfallCents,
      daysLate: late ? Math.floor((Date.parse(asOf) - Date.parse(a.dueDate)) / 86400000) : 0,
      status: !shortfallCents ? 'PAID' : late ? 'OVERDUE' : paidCents ? 'PART_PAID' : a.dueDate <= soon ? 'DUE_SOON' : 'UPCOMING' };
  });
  const owedInterest = (r: Instalment) => (settled ? 0 : r.interestCents - r.paidInterestCents);
  const sum = (list: Instalment[], of: (r: Instalment) => number) => list.reduce((n, r) => n + of(r), 0);
  const late = rows.filter((r) => r.daysLate > 0), next = rows.find((r) => r.shortfallCents > 0);
  const owedMaintenance = (r: Instalment) => (settled ? 0 : r.maintenanceCents - paidMaintenance(r));
  const started = (r: Instalment) => r.instalmentNo === 1 || r.startDate < asOf;
  // Interest is owed for months already started. The maintenance fee is charged once per loan, so what is left of it falls due on early payoff.
  const accrued = sum(rows, (r) => (started(r) ? owedInterest(r) : owedMaintenance(r)));
  // Clearing the loan early is a whole-shilling amount too, never more than what is owed.
  const interestToDate = accrued - Math.min(accrued, (outstanding + accrued) % 100);
  const between = (from: number, to: number) => sum(late.filter((r) => r.daysLate >= from && r.daysLate <= to), (r) => r.shortfallCents);
  const arrearsCents = sum(late, (r) => r.shortfallCents), daysLate = late[0]?.daysLate ?? 0;
  const mark = db.prepare('SELECT d.*, u.full_name marked_by_name FROM loan_defaults d LEFT JOIN users u ON u.id=d.marked_by WHERE d.facility_id=? AND d.cleared_at IS NULL').get(f.id) as Row | undefined;
  return {
    asOf, monthly, repaymentDay: f.repayment_day ? Number(f.repayment_day) : null,
    // Paid towards instalments that are not due yet, so carried forward to them.
    advanceCents: settled ? 0 : sum(rows.filter((r) => r.dueDate > asOf), (r) => r.paidCents),
    rateBps: Number(f.interest_rate_bps), startDate: start, principalCents: principal, outstandingPrincipalCents: outstanding, interestPaidCents: interestPaid,
    monthlyInterestCents: Math.round((principal * Number(f.interest_rate_bps)) / 10000), monthlyInstalmentCents: (rows.length > 2 || fresh ? rows[1] ?? rows[0] : rows[0]).totalDueCents,
    maintenanceCents: sum(rows, (r) => r.maintenanceCents), maintenanceLeftCents: sum(rows, owedMaintenance),
    totalExpectedCents: sum(rows, (r) => r.totalDueCents), totalPaidCents: sum(rows, (r) => r.paidCents), remainingCents: sum(rows, (r) => r.shortfallCents),
    nextDueDate: next?.dueDate ?? null, nextDueCents: next?.shortfallCents ?? 0, arrearsCents, daysLate, oldestDueDate: late[0]?.dueDate ?? null,
    // What is due by now, or the next instalment when nothing is.
    expectedNowCents: sum(rows.filter((r) => r.dueDate <= asOf), (r) => r.shortfallCents) || (next?.shortfallCents ?? 0),
    interestToDateCents: interestToDate, payoffCents: settled ? 0 : outstanding + interestToDate,
    ageing: { d1to30: between(1, 30), d31to60: between(31, 60), d61to89: between(61, 89), over90: between(90, 1e9) },
    inDefault: arrearsCents > 0 && (daysLate >= 90 || !!mark),
    defaultMark: mark && arrearsCents > 0 ? { reason: String(mark.reason), markedAt: String(mark.marked_at), markedBy: String(mark.marked_by_name ?? '') } : null,
    rows,
  };
}
export type LoanPlan = NonNullable<ReturnType<typeof loanPlan>>;

/** Within a month, money covers the interest before the maintenance fee. */
const paidMaintenance = (r: Instalment) => Math.max(0, r.paidInterestCents - (r.interestCents - r.maintenanceCents));

/** How a receipt splits between interest and principal. An open invoice or held credit keeps the invoice rules. */
export function allocateReceipt(db: DatabaseSync, fac: any, invoice: any, cents: number, date = todayNairobiISO()) {
  const plan = invoice || db.prepare("SELECT 1 FROM invoices WHERE facility_id=? AND status IN ('ISSUED','PARTIALLY_PAID','OVERDUE') AND total_amount_cents>paid_amount_cents").get(fac.id)
    || db.prepare('SELECT 1 FROM loan_customer_credits c JOIN payment_receipts r ON r.id=c.receipt_id WHERE r.facility_id=? AND c.available_cents>0').get(fac.id)
    ? null : loanPlan(db, fac.id, date);
  if (!plan) return { ...receiptAllocation(fac, invoice, cents), interestCents: 0, maintenanceCents: 0, plan: null };
  let interestCents = 0, maintenanceCents = 0, principalCents = 0;
  if (cents >= plan.payoffCents) {
    interestCents = plan.interestToDateCents;
    maintenanceCents = Math.min(interestCents, plan.maintenanceLeftCents);
    principalCents = cents - interestCents; // Above the outstanding principal when the payment is too large, which callers refuse.
  } else {
    let left = cents;
    for (const r of plan.rows) {
      const i = Math.min(left, r.interestCents - r.paidInterestCents), p = Math.min(left - i, r.principalCents - r.paidPrincipalCents);
      maintenanceCents += paidMaintenance({ ...r, paidInterestCents: r.paidInterestCents + i }) - paidMaintenance(r);
      interestCents += i; principalCents += p; left -= i + p;
      if (!left) break;
    }
  }
  return { principalCents, accruedReduction: 0, interestCents, maintenanceCents, plan, credits: planCredits(fac, principalCents, interestCents, maintenanceCents) };
}
export type ReceiptSplit = ReturnType<typeof allocateReceipt>;

/** interestCents is everything charged; maintenanceCents is the part of it that is maintenance fee. */
export function planCredits(fac: any, principalCents: number, interestCents: number, maintenanceCents = 0) {
  return [
    ...(principalCents ? [{ accountCode: receivableAccountFor(fac), creditCents: principalCents, subledgerRef: 'FAC:' + fac.id, memo: 'Facility principal repayment' }] : []),
    ...(interestCents > maintenanceCents ? [{ accountCode: '4020', creditCents: interestCents - maintenanceCents, subledgerRef: 'FAC:' + fac.id, memo: 'Monthly loan interest' }] : []),
    ...(maintenanceCents ? [{ accountCode: '4050', creditCents: maintenanceCents, subledgerRef: 'FAC:' + fac.id, memo: 'Loan maintenance fee' }] : []),
  ];
}

/** Keeps the split on the receipt, notes an underpayment, and moves the loan on to its next unpaid instalment. Runs after the balance has changed. */
export function recordInstalmentReceipt(db: DatabaseSync, facilityId: string, receiptId: string, split: ReceiptSplit, cents: number, date: string) {
  if (!split.plan) return;
  if (!db.prepare('SELECT 1 FROM loan_payment_splits WHERE receipt_id=?').get(receiptId))
    db.prepare('INSERT INTO loan_payment_splits(receipt_id,invoice_id,period,principal_cents,charges_cents) VALUES(?,NULL,?,?,?)').run(receiptId, date.slice(0, 7), split.principalCents, split.interestCents);
  const short = split.plan.expectedNowCents - cents;
  if (short > 0) db.prepare("UPDATE payment_receipts SET proof_notes=trim(COALESCE(proof_notes,'')||' '||?) WHERE id=?").run(`Underpayment: KES ${(short / 100).toFixed(2)} short of KES ${(split.plan.expectedNowCents / 100).toFixed(2)} due.`, receiptId);
  if (short < 0 && cents < split.plan.payoffCents) db.prepare("UPDATE payment_receipts SET proof_notes=trim(COALESCE(proof_notes,'')||' '||?) WHERE id=?").run(`Overpayment: KES ${(-short / 100).toFixed(2)} carried forward to the next instalment.`, receiptId);
  const now = loanPlan(db, facilityId);
  if (now?.nextDueDate) db.prepare('UPDATE facilities SET next_due_date=? WHERE id=?').run(now.nextDueDate, facilityId);
  if (now && !now.arrearsCents) db.prepare("UPDATE loan_defaults SET cleared_at=?, cleared_by='SYSTEM', clear_reason='Arrears paid' WHERE facility_id=? AND cleared_at IS NULL").run(nowNairobiISO(), facilityId);
}

/** Call before the new end date and rate are saved: unpaid interest to date moves into the first new instalment, and unpaid maintenance fee is spread over the new ones. */
export function restartPlan(db: DatabaseSync, facilityId: string) {
  const plan = loanPlan(db, facilityId);
  if (!plan || plan.outstandingPrincipalCents <= 0) return false;
  db.prepare('DELETE FROM instalment_dates WHERE facility_id=?').run(facilityId);
  db.prepare(`INSERT INTO instalment_plans(facility_id,start_date,principal_cents,carried_interest_cents,cash_before_cents,created_at,carried_maintenance_cents) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(facility_id) DO UPDATE SET start_date=excluded.start_date,principal_cents=excluded.principal_cents,
      carried_interest_cents=excluded.carried_interest_cents,cash_before_cents=excluded.cash_before_cents,created_at=excluded.created_at,carried_maintenance_cents=excluded.carried_maintenance_cents`)
    .run(facilityId, todayNairobiISO(), plan.outstandingPrincipalCents, Math.max(0, plan.interestToDateCents - plan.maintenanceLeftCents), cashIn(db, facilityId), nowNairobiISO(), plan.maintenanceLeftCents);
  return true;
}

/** Moves instalments to another day of the month. Those already due keep their dates unless `all` is set. Returns why it cannot, or null. */
export function moveRepaymentDay(db: DatabaseSync, facilityId: string, day: number, all: boolean): string | null {
  const plan = loanPlan(db, facilityId);
  if (!plan || plan.outstandingPrincipalCents <= 0) return 'This loan has no open monthly instalments.';
  if (!plan.monthly) return 'This loan runs in days, so it has no monthly repayment date. Restructure it to change its dates.';
  const today = todayNairobiISO();
  const from = all ? 0 : plan.rows.findIndex((r) => r.dueDate > today);
  if (from < 0) return 'Every instalment is already due, so there is no later date to move.';
  const first = all ? monthlyDue(plan.startDate, 1, day) : nearestDay(plan.rows[from].dueDate, day, today);
  const dates = plan.rows.map((r, i) => ({ date: i < from ? r.dueDate : onDay(first, i - from, day), days: r.interestDays }));
  db.prepare('INSERT INTO instalment_dates(facility_id,dates_json) VALUES(?,?) ON CONFLICT(facility_id) DO UPDATE SET dates_json=excluded.dates_json').run(facilityId, JSON.stringify(dates));
  db.prepare('UPDATE facilities SET repayment_day=?, maturity_date=? WHERE id=?').run(day, dates.at(-1)!.date, facilityId);
  const now = loanPlan(db, facilityId)!;
  db.prepare('UPDATE facilities SET next_due_date=? WHERE id=?').run(now.nextDueDate, facilityId);
  return null;
}

/** Interest lines for the loan statement. Interest already on an invoice is not listed twice. */
export function interestCharges(db: DatabaseSync, facilityId: string, plan: LoanPlan, billedCents: number) {
  const out: Array<{ date: string; detail: string; cents: number }> = [];
  const fresh = db.prepare('SELECT * FROM instalment_plans WHERE facility_id=?').get(facilityId) as Row | undefined;
  const last = String(db.prepare("SELECT MAX(value_date) d FROM payment_receipts WHERE facility_id=? AND clearing_status='CLEARED'").get(facilityId)!.d ?? plan.asOf);
  const settled = plan.outstandingPrincipalCents <= 0;
  let billed = billedCents;
  const push = (date: string, detail: string, cents: number) => {
    const used = Math.min(billed, cents);
    billed -= used;
    if (cents > used) out.push({ date, detail, cents: cents - used });
  };
  if (fresh) {
    const fac = db.prepare('SELECT disbursed_principal_cents n FROM facilities WHERE id=?').get(facilityId)!;
    push(String(fresh.start_date), 'Interest up to restructure', Math.max(0, Number(fresh.cash_before_cents) - (Number(fac.n) - Number(fresh.principal_cents))) + Number(fresh.carried_interest_cents));
  }
  for (const r of plan.rows) {
    const due = !settled && r.dueDate <= plan.asOf, carried = r.instalmentNo === 1 ? Number(fresh?.carried_interest_cents ?? 0) : 0;
    const cents = Math.max(0, (due ? r.interestCents : r.paidInterestCents) - carried);
    if (cents) push(due || r.dueDate < last ? r.dueDate : last, `Interest ${r.maintenanceCents ? 'and maintenance fee ' : ''}· instalment ${r.instalmentNo} of ${plan.rows.length}`, cents);
  }
  return out;
}
