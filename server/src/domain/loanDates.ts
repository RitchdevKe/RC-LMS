import type { DatabaseSync } from 'node:sqlite';
import { dueMonth } from './borrowerProducts.js';
import { addCalendarDaysISO, todayNairobiISO } from './money.js';

type Tenor = { tenor_days: number; tenor_months?: number | null; repayment_day?: number | null };

/** The agreed day in the month nearest to `target`, always after `after`. Short months use their last day. */
export function nearestDay(target: string, day: number, after: string): string {
  const options = [-1, 0, 1, 2].map((n) => onDay(target, n, day)).filter((d) => d > after);
  const gap = (d: string) => Math.abs(Date.parse(d) - Date.parse(target));
  return options.reduce((best, d) => (gap(d) < gap(best) ? d : best));
}
/** The given day of the month, `months` after the month of `date`. */
export const onDay = (date: string, months: number, day: number) => dueMonth(`${date.slice(0, 8)}${String(day).padStart(2, '0')}`, months);

/** Due date of a monthly instalment: the agreed repayment day, or the day of the month the loan started. */
export const monthlyDue = (start: string, i: number, day?: number | null) => (day ? onDay(nearestDay(dueMonth(start, 1), day, start), i - 1, day) : dueMonth(start, i));

export const REPAYMENT_DAY_RULE = 'Choose a repayment date from the 1st to the 31st.';
export const validRepaymentDay = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 31;

/** Why a loan or payout date cannot be used, or null. Past dates are fine; future dates and typing slips are not. */
export function pastDateError(value: unknown, label = 'loan date'): string | null {
  const today = todayNairobiISO();
  const day = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  if (!day || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value || value > today)
    return `Enter a valid ${label} no later than today.`;
  return Number(today.slice(0, 4)) - Number(value.slice(0, 4)) > 10 ? `The ${label} is more than 10 years ago. Check the year.` : null;
}

/** Money cannot be posted into a month Accounting has closed. */
export function closedPeriodError(db: DatabaseSync, date: string): string | null {
  const period = date.slice(0, 7);
  return db.prepare("SELECT 1 FROM accounting_periods WHERE period_key=? AND status='CLOSED'").get(period)
    ? `Accounting for ${period} is closed. Ask Accounting to reopen that month before using a date in it.` : null;
}

/** A payment cannot be dated before the loan it repays. Loans booked before start dates were kept have none to check. */
export function beforeLoanError(fac: { facility_no: string; start_date?: string | null }, date: string): string | null {
  return fac.start_date && date < fac.start_date ? `${fac.facility_no} started on ${fac.start_date}. The payment date cannot be earlier.` : null;
}

/** Months run to the same day of the month; days are counted exactly. */
export function maturityOf(start: string, app: Tenor): string {
  return app.tenor_months ? monthlyDue(start, app.tenor_months, app.repayment_day) : addCalendarDaysISO(start, app.tenor_days || 180);
}

/** First instalment: a month in, or at maturity when the loan is shorter than that. */
export function firstDueOf(start: string, app: Tenor): string {
  const due = app.tenor_months ? monthlyDue(start, 1, app.repayment_day) : addCalendarDaysISO(start, 30), maturity = maturityOf(start, app);
  return due < maturity ? due : maturity;
}
