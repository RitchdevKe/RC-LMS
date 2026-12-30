import type { InstalmentRow, PlanTotals } from '../InstalmentPlan';
import { formatKes } from '../../types';
import { ordinal } from '../common/TenorField';

/** One description of a loan statement, drawn the same way on screen and in the PDF. */
export type Tone = 'good' | 'bad' | 'plain';
export type Line = { date: string; text: string; ref: string; debit: string; credit: string; balance: string };
export type Month = { name: string; lines: Line[]; closing: string };

const PRODUCTS: Record<string, string> = { SALARY_ADVANCE: 'Salary Advance', PAYROLL_FINANCING: 'Payroll Credit', WORKING_CAPITAL: 'Working Capital', DIGITAL_INFRASTRUCTURE: 'Digital Infrastructure', INDIVIDUAL_LOAN: 'Individual Loan' };
const day = (iso?: string) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
const month = (iso: string) => new Date(iso.slice(0, 7) + '-01T00:00:00Z').toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const plain = (cents: number) => formatKes(cents).slice(4);
const signed = (cents: number) => (cents < 0 ? `(${plain(-cents)})` : plain(cents));

export function statementCompany(c: Record<string,string>) {
  return {
      name: (c.companyName || 'MKASH') as string, logo: c.logoDataUrl as string,
      lines: [c.address, c.email && 'Email: ' + c.email, c.phone && 'Tel: ' + c.phone].filter(Boolean) as string[],
      legal: [c.cbkLicense && 'CBK licence ' + c.cbkLicense, c.kraPin && 'KRA PIN ' + c.kraPin].filter(Boolean).join(' · '),
      contact: [c.phone, c.email].filter(Boolean).join(' · '),
    };
}

export function statementModel(s: any) {
  const c = s.company;
  const add = (kind: string, side: 'debit' | 'credit') => s.entries.filter((e: any) => e.kind === kind).reduce((n: number, e: any) => n + e[side], 0) as number;
  const advanced = add('ADVANCE', 'debit'), charges = add('CHARGE', 'debit'), paid = add('PAYMENT', 'credit');
  const billed = advanced + charges, balance = billed - paid;
  const settled = /^SETTLED/.test(s.status), late = /OVERDUE/.test(s.status) || s.plan?.arrearsCents > 0, writtenOff = s.status === 'WRITTEN_OFF';
  const status: { text: string; tone: Tone } = writtenOff ? { text: 'WRITTEN OFF', tone: 'bad' }
    : !s.entries.length ? { text: String(s.status).replaceAll('_', ' '), tone: 'plain' }
    : settled || balance <= 0 ? { text: 'PAID', tone: 'good' }
    : late ? { text: 'OVERDUE', tone: 'bad' } : { text: paid ? 'PART PAID' : 'UNPAID', tone: 'plain' };

  const months: Month[] = [];
  for (const e of s.entries) {
    const name = month(e.date);
    if (months.at(-1)?.name !== name) months.push({ name, lines: [], closing: '' });
    const m = months.at(-1)!;
    m.lines.push({ date: day(e.date), text: e.detail, ref: e.ref || '—', debit: e.debit ? plain(e.debit) : '', credit: e.credit ? `(${plain(e.credit)})` : '', balance: signed(e.balance) });
    // A month with one entry already shows its closing balance on that line.
    m.closing = m.lines.length > 1 ? signed(e.balance) : '';
  }

  // Rounded down, so 99.6% never reads as fully paid.
  const share = (part: number, whole: number) => (whole > 0 ? Math.max(0, Math.min(100, Math.floor((part / whole) * 100))) : 0);
  const used = share(s.principal, s.limit || 0);
  const question = s.family==="SALARY_ADVANCE"?"Employee subaccount for tracking only. Payments go to the employer account.":`Quote loan account ${s.account} for any question.`;
  const dueNow = s.plan && balance > 0 ? s.plan.expectedNowCents : balance;
  const how = writtenOff ? { lead: 'Contact us about this account.', text: question }
    : balance < 0 ? { lead: `Your account is ${formatKes(-balance)} in credit.`, text: question }
    : balance === 0 ? { lead: 'Nothing is due on this account.', text: question }
    : s.family === 'SALARY_ADVANCE' ? { lead: `${formatKes(balance)} is recovered from salary by the employer.`, text: question }
    : s.family === 'WORKING_CAPITAL' && c.paybill ? { lead: `M-Pesa Paybill ${c.paybill}, account ${s.account}`, text: `Pay ${formatKes(dueNow)} using these exact details so the payment reaches this loan.` }
    : { lead: `Quote loan account ${s.account} with every payment.`, text: [s.plan ? `Amount due ${formatKes(dueNow)}.` : `Balance due ${formatKes(balance)}.`, c.settlementBank].filter(Boolean).join(' ') };

  return {
    company: statementCompany(c),
    product: PRODUCTS[s.family] || String(s.family), account: String(s.account), asOf: day(s.asOf), status,
    reference: `STM-${s.account}-${String(s.asOf).replaceAll('-', '')}`,
    owner: s.owner as string, ownerLines: [s.employer, s.email, s.phone].filter(Boolean) as string[],
    details: ([['Issued', day(s.asOf)], [s.family==='SALARY_ADVANCE'?'Employee subaccount':'Loan account', s.account], ['Loan number', s.loan],
      ['Net payout', s.net != null ? `${formatKes(s.net)} after ${formatKes(s.fee || 0)} fee` : ''],
      ['Monthly instalment', s.plan && balance > 0 ? formatKes(s.plan.monthlyInstalmentCents) : ''], ['Overdue now', s.plan?.arrearsCents ? formatKes(s.plan.arrearsCents) : ''],
      ['Repayment date', s.plan?.repaymentDay && balance > 0 ? `${ordinal(s.plan.repaymentDay)} of each month` : ''], ['Paid in advance', s.plan?.advanceCents ? formatKes(s.plan.advanceCents) : ''],
      ['Payment due', balance > 0 ? day(s.nextDue) : ''], ['Customer credit', s.creditHeld ? formatKes(s.creditHeld) : ''], ['Currency', 'KES']] as Array<[string, string]>).filter(([, v]) => v),
    tiles: [['Amount advanced', formatKes(advanced)], s.family === 'SALARY_ADVANCE' && s.fee != null && !charges ? ['Fee included', formatKes(s.fee)] : ['Interest and charges', formatKes(charges)], ['Paid to date', formatKes(paid)],
      [balance < 0 ? 'In credit' : 'Balance due', formatKes(Math.abs(balance))]] as Array<[string, string]>,
    bars: [
      { title: 'Repayment progress', right: `${formatKes(paid)} of ${formatKes(billed)}`, pct: share(paid, billed), left: `${share(paid, billed)}% repaid`, note: balance > 0 ? `${formatKes(balance)} outstanding` : billed ? 'Fully paid' : 'Nothing advanced yet', good: true },
      ...(s.limit && s.principal > 0 ? [{ title: 'Credit limit used', right: `${formatKes(s.principal)} of ${formatKes(s.limit)}`, pct: used, left: `${used}% used`, note: `${formatKes(Math.max(0, s.limit - s.principal))} below the limit`, good: false }] : []),
    ],
    months,
    totals: [['Total advanced and charged', plain(billed)], ['Total payments received', paid ? `(${plain(paid)})` : '0']] as Array<[string, string]>,
    result: [balance < 0 ? 'In credit' : 'Balance due', formatKes(Math.abs(balance))] as [string, string],
    owing: balance > 0,
    plan: (s.plan && s.status !== 'WRITTEN_OFF' ? s.plan : undefined) as (PlanTotals & { rows: InstalmentRow[] }) | undefined,
    uses: (s.uses || []).map((u: any) => `${day(u.posting_date)}: ${formatKes(u.amount_cents)} of customer credit from ${u.external_ref} was used for invoice ${u.invoice_no}.`) as string[],
    how,
    file: `Loan Statement - ${s.owner} - ${s.account} - ${month(s.asOf)}`.replace(/[\\/:*?"<>|]/g, ''),
  };
}
export type StatementModel = ReturnType<typeof statementModel> & { combined?: boolean };

const CODE128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 ' +
  '212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 ' +
  '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 ' +
  '214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112').split(' ');

/** A real, scannable Code 128 barcode: [start, width] of each dark bar, and the full width. */
export function barcode(text: string): { bars: Array<[number, number]>; width: number } {
  const codes = [...text].map((ch) => ch.charCodeAt(0) - 32);
  const check = codes.reduce((n, v, i) => n + v * (i + 1), 104) % 103;
  const bars: Array<[number, number]> = [];
  let x = 0;
  for (const code of [104, ...codes, check, 106]) [...CODE128[code]].forEach((w, i) => { if (i % 2 === 0) bars.push([x, Number(w)]); x += Number(w); });
  return { bars, width: x };
}
