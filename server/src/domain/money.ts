/**
 * Decimal-safe monetary arithmetic (stored as integer cents of KES)
 * and Africa/Nairobi (UTC+3) date utilities.
 * Rule 9.1: Do not use binary floating-point for financial calculations.
 */

export function kesToCents(kes: number | string): number {
  if (typeof kes === 'number') {
    if (!Number.isFinite(kes)) throw new Error('Invalid monetary amount');
    return Math.round(kes * 100);
  }
  const cleaned = kes.trim().replace(/,/g, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) {
    throw new Error(`Invalid monetary string: ${kes}`);
  }
  const neg = cleaned.startsWith('-');
  const abs = neg ? cleaned.slice(1) : cleaned;
  const [whole, frac = ''] = abs.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return neg ? -cents : cents;
}

export function centsToKes(cents: number): number {
  return cents / 100;
}

export function formatKes(cents: number): string {
  const kes = cents / 100;
  return `KES ${kes.toLocaleString('en-KE', {
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function percentOfCents(amountCents: number, bps: number): number {
  // bps = basis points (100 bps = 1.00%, 500 bps = 5.00%, 25 bps = 0.25%)
  return Math.round((amountCents * bps) / 10000);
}

export function oneThirdCapCents(
  netSalaryCents: number,
  rounding: 'WHOLE_SHILLING_FLOOR' | 'CENT_FLOOR' = 'WHOLE_SHILLING_FLOOR'
): number {
  if (netSalaryCents <= 0) return 0;
  if (rounding === 'WHOLE_SHILLING_FLOOR') {
    const wholeShillings = Math.floor(netSalaryCents / 100);
    return Math.floor(wholeShillings / 3) * 100;
  }
  return Math.floor(netSalaryCents / 3);
}

export function getNairobiDateParts(input: Date = new Date()): {
  year: number;
  month: number;
  day: number;
  isoDate: string;
  isoTimestamp: string;
} {
  // Africa/Nairobi is UTC+3 year-round (no DST)
  const nairobiMs = input.getTime() + 3 * 60 * 60 * 1000;
  const d = new Date(nairobiMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const isoDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    year,
    month,
    day,
    isoDate,
    isoTimestamp: `${isoDate}T${hh}:${mm}:${ss}+03:00`,
  };
}

export function nowNairobiISO(): string {
  return getNairobiDateParts(new Date()).isoTimestamp;
}

export function todayNairobiISO(): string {
  return getNairobiDateParts(new Date()).isoDate;
}

export function parseISODateUTC(isoDate: string): Date {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function formatISODateUTC(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function addCalendarDaysISO(isoDate: string, days: number): string {
  const d = parseISODateUTC(isoDate);
  d.setUTCDate(d.getUTCDate() + days);
  return formatISODateUTC(d);
}

export function twentyFourthOfFollowingMonthISO(isoDate: string): string {
  const [y, m] = isoDate.split('-').map(Number);
  const nextMonth = m === 12 ? 1 : m + 1;
  const nextYear = m === 12 ? y + 1 : y;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-24`;
}

export function dayBeforeISO(isoDate: string): string {
  return addCalendarDaysISO(isoDate, -1);
}

export function earliestISODate(...dates: (string | null | undefined)[]): string {
  const valid = dates.filter((d): d is string => Boolean(d));
  if (valid.length === 0) throw new Error('No valid dates provided');
  return valid.sort()[0];
}

export function daysBetweenISO(earlierISO: string, laterISO: string): number {
  const a = parseISODateUTC(earlierISO).getTime();
  const b = parseISODateUTC(laterISO).getTime();
  return Math.round((b - a) / (24 * 60 * 60 * 1000));
}

export function validateKenyanPhone(phone: string): string | null {
  const cleaned = phone.replace(/[\s\-()]/g, '');
  if (/^\+2547\d{8}$/.test(cleaned) || /^\+2541\d{8}$/.test(cleaned)) return cleaned;
  if (/^254[71]\d{8}$/.test(cleaned)) return `+${cleaned}`;
  if (/^0[71]\d{8}$/.test(cleaned)) return `+254${cleaned.slice(1)}`;
  return null;
}
