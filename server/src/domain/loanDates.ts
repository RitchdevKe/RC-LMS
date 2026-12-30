import type { DatabaseSync } from 'node:sqlite';
import { dueMonth } from './borrowerProducts.js';
import { addCalendarDaysISO, todayNairobiISO } from './money.js';

type Tenor = { tenor_days: number; tenor_months?: number | null };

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
  return app.tenor_months ? dueMonth(start, app.tenor_months) : addCalendarDaysISO(start, app.tenor_days || 180);
}

/** First instalment: a month in, or at maturity when the loan is shorter than that. */
export function firstDueOf(start: string, app: Tenor): string {
  const due = app.tenor_months ? dueMonth(start, 1) : addCalendarDaysISO(start, 30), maturity = maturityOf(start, app);
  return due < maturity ? due : maturity;
}
