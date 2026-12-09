import type { PaymentWindowInput } from './creditScoringEngine.js';

export interface ParsedStatementSummary {
  rowCount: number;
  monthsCovered: number;
  monthLabels: string[];
  totalCreditsKes: number;
  totalDebitsKes: number;
  excludedTransfersKes: number;
  avgMonthlyRevenueKes: number;
  avgMonthlyExpenseKes: number;
  positiveCashFlowMonths6m: number;
  monthlyReceiptCvPct: number | null;
  recentRevenueTrendPct: number | null;
  reconciledWithinTolerance: boolean;
  reconciliation: BalanceCheck;
  cashMetrics: {
    fromMonth: string; toMonth: string; months: number; calendarDays: number;
    recurringRows: number[]; expenseRows: number[]; receiptRows: number[];
    drrKes: number | null; mrrKes: number | null; arrKes: number | null;
    grossMonthlyBurnKes: number | null; netMonthlyBurnKes: number | null;
    unclassifiedCreditsKes: number; unclassifiedDebitsKes: number;
  };
  paymentWindows: PaymentWindowInput[];
}

type BalanceCheck = {
  status: 'RECONCILED' | 'MISMATCH' | 'INSUFFICIENT_DATA';
  checkedRows: number;
  row?: number;
  differenceCents?: number;
};
type BalanceRow = { date: string; row: number; opening: number | null; closing: number | null; net: number; anchor: boolean };

function cents(raw: string | undefined): number | null {
  const value = raw?.trim().replace(/^KES\s*/i, '');
  if (!value || !/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) return null;
  const result = Math.round(Number(value.replace(/,/g, '')) * 100);
  return Number.isSafeInteger(result) ? result : null;
}

function reconcile(rows: BalanceRow[]): BalanceCheck {
  const missing: BalanceCheck = { status: 'INSUFFICIENT_DATA', checkedRows: 0 };
  if (!rows.length) return missing;
  function check(ordered: BalanceRow[]): BalanceCheck {
    let prior = ordered[0].opening;
    let checkedRows = 0;
    let lastDate = '';
    for (const item of ordered) {
      if (item.date < lastDate || item.closing === null) return missing;
      lastDate = item.date;
      if (item.anchor && checkedRows === 0 && prior === null) prior = item.closing;
      if (prior === null) return missing;
      const difference = item.closing - prior - item.net;
      if ((item.opening !== null && item.opening !== prior) || difference !== 0) {
        return { status: 'MISMATCH', checkedRows, row: item.row, differenceCents: difference || item.opening! - prior };
      }
      if (!item.anchor) checkedRows++;
      prior = item.closing;
    }
    return checkedRows ? { status: 'RECONCILED', checkedRows } : missing;
  }
  const forward = check(rows);
  if (forward.status === 'RECONCILED') return forward;
  const reverse = check([...rows].reverse());
  return reverse.status === 'RECONCILED' || forward.status === 'INSUFFICIENT_DATA' ? reverse : forward;
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

function parseMoney(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[^0-9.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

function parseDateParts(raw: string | undefined): { ym: string; day: number } | null {
  if (!raw) return null;
  const s = raw.trim();
  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    const y = m[1];
    const mo = m[2].padStart(2, '0');
    const d = Number(m[3]);
    if (Number(mo) >= 1 && Number(mo) <= 12 && d >= 1 && d <= new Date(Date.UTC(Number(y), Number(mo), 0)).getUTCDate()) return { ym: `${y}-${mo}`, day: d };
  }
  // DD/MM/YYYY or DD-MM-YYYY
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (m) {
    const d = Number(m[1]);
    const mo = m[2].padStart(2, '0');
    const y = m[3];
    if (Number(mo) >= 1 && Number(mo) <= 12 && d >= 1 && d <= new Date(Date.UTC(Number(y), Number(mo), 0)).getUTCDate()) return { ym: `${y}-${mo}`, day: d };
  }
  return null;
}

function windowIdForDay(day: number): 1 | 2 | 3 | 4 | 5 | 6 {
  if (day <= 5) return 1;
  if (day <= 10) return 2;
  if (day <= 15) return 3;
  if (day <= 20) return 4;
  if (day <= 25) return 5;
  return 6;
}

/**
 * Parses Kenyan Bank / M-Pesa CSV statements into Policy v1.0 cash-flow & six-window payment-timing analytics.
 * Flexibly matches headers such as Date/Completion Time, Details/Description, Paid In/Credit, Withdrawn/Debit, Balance.
 */
export function parseStatementCsv(csvText: string): ParsedStatementSummary | null {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return null;

  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const findCol = (patterns: RegExp[]) => headers.findIndex((h) => patterns.some((p) => p.test(h)));

  const dateIdx = findCol([/date/, /time/, /timestamp/, /value.?date/]);
  const descIdx = findCol([/desc/, /detail/, /narrat/, /particular/, /memo/, /type/]);
  const creditIdx = findCol([/credit/, /paid.?in/, /inflow/, /deposit/, /^receipts?(?: amount)?$/]);
  const debitIdx = findCol([/debit/, /withdrawn/, /outflow/, /expense/, /paid.?out/]);
  const openingIdx = findCol([/^opening balance$/, /^balance before$/]);
  const balanceIdx = findCol([/^balance$/, /^running balance$/, /^closing balance$/, /^balance after$/]);
  const balanceRows: BalanceRow[] = [];
  let incomplete = false;
  const amountIdx = findCol([/^amount$/, /^value$/]);

  if (dateIdx < 0 || (creditIdx < 0 && debitIdx < 0 && amountIdx < 0)) {
    return null;
  }

  const monthMap = new Map<string, { credits: number; debits: number }>();
  const windowDefs: Record<1 | 2 | 3 | 4 | 5 | 6, { label: string; days: number; sum: number; tx: number }> = {
    1: { label: '1st–5th', days: 5, sum: 0, tx: 0 },
    2: { label: '6th–10th', days: 5, sum: 0, tx: 0 },
    3: { label: '11th–15th', days: 5, sum: 0, tx: 0 },
    4: { label: '16th–20th', days: 5, sum: 0, tx: 0 },
    5: { label: '21st–25th', days: 5, sum: 0, tx: 0 },
    6: { label: '26th–Month-End', days: 5.4, sum: 0, tx: 0 },
  };

  let recurringCents = 0, operatingCreditCents = 0, expenseCents = 0;
  let unknownCreditCents = 0, unknownDebitCents = 0;
  const recurringRows: number[] = [], expenseRows: number[] = [], receiptRows: number[] = [];
  let rowCount = 0;
  let totalCreditsKes = 0;
  let totalDebitsKes = 0;
  let excludedTransfersKes = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const dp = parseDateParts(cols[dateIdx]);
    if (!dp) { incomplete = true; continue; }

    const desc = (descIdx >= 0 ? cols[descIdx] || '' : '').toLowerCase();
    let credit = creditIdx >= 0 ? parseMoney(cols[creditIdx]) : 0;
    let debit = debitIdx >= 0 ? parseMoney(cols[debitIdx]) : 0;

    if (creditIdx < 0 && debitIdx < 0 && amountIdx >= 0) {
      const raw = (cols[amountIdx] || '').replace(/[^0-9.-]/g, '');
      const signed = Number(raw);
      if (Number.isFinite(signed)) {
        if (signed >= 0) credit = signed;
        else debit = Math.abs(signed);
      }
    }

    const movement = (idx: number) => idx < 0 || !cols[idx]?.trim() ? 0 : cents(cols[idx]);
    const cr = movement(creditIdx), dr = movement(debitIdx), amount = movement(amountIdx);
    const net = creditIdx < 0 && debitIdx < 0 ? amount : cr === null || dr === null ? null : Math.abs(cr) - Math.abs(dr);
    const anchor = /^(opening balance|balance brought forward|balance b\/?f)$/i.test(desc.trim()) && net === 0;
    if (net === null) incomplete = true;
    balanceRows.push({ date: dp.ym + '-' + String(dp.day).padStart(2, '0'), row: i + 1, opening: cents(cols[openingIdx]),
      closing: cents(cols[balanceIdx]), net: net ?? 0, anchor });
    if (credit === 0 && debit === 0) continue;
    rowCount++;

    // Deduplicate obvious inter-account sweeps / self-transfers per Policy Section 4
    const isInternalTransfer = /self.?transfer|inter.?account|sweep|own.?account|float.?topup/.test(desc);
    // Cash metrics use only explicitly labelled operating flows. Keep unknowns visible.
    if (!isInternalTransfer && !/\b(loan|financing|capital injection|dividend|asset purchase|capex|reversal|refund)\b/.test(desc)) {
      const recurring = /\b(subscriptions?|recurring|monthly retainers?|monthly service fees?)\b/.test(desc);
      if (credit > 0 && (recurring || /\b(sale|sales|customer|invoice|paybill|till payment)\b/.test(desc))) {
        operatingCreditCents += Math.round(credit * 100);
        receiptRows.push(i + 1);
        if (recurring) { recurringCents += Math.round(credit * 100); recurringRows.push(i + 1); }
      } else unknownCreditCents += Math.round(credit * 100);
      if (debit > 0 && /\b(rent|salary|salaries|payroll|wages|suppliers?|utilities|electricity|hosting|bandwidth|operating expense|bank charges)\b/.test(desc)) {
        expenseCents += Math.round(debit * 100);
        expenseRows.push(i + 1);
      } else unknownDebitCents += Math.round(debit * 100);
    }
    if (isInternalTransfer && credit > 0) {
      excludedTransfersKes += credit;
      continue;
    }

    totalCreditsKes += credit;
    totalDebitsKes += debit;

    const mEntry = monthMap.get(dp.ym) || { credits: 0, debits: 0 };
    mEntry.credits += credit;
    mEntry.debits += debit;
    monthMap.set(dp.ym, mEntry);

    if (credit > 0) {
      const wid = windowIdForDay(dp.day);
      windowDefs[wid].sum += credit;
      windowDefs[wid].tx += 1;
    }
  }

  if (rowCount === 0 || monthMap.size === 0) return null;

  const monthLabels = Array.from(monthMap.keys()).sort();
  const monthsCovered = monthLabels.length;
  const monthlyCredits = monthLabels.map((m) => monthMap.get(m)!.credits);
  const monthlyDebits = monthLabels.map((m) => monthMap.get(m)!.debits);

  const avgMonthlyRevenueKes = Math.round(totalCreditsKes / monthsCovered);
  const avgMonthlyExpenseKes = Math.round(totalDebitsKes / monthsCovered);

  const last6 = monthLabels.slice(-6);
  const positiveCashFlowMonths6m = last6.filter((m) => {
    const entry = monthMap.get(m)!;
    return entry.credits > entry.debits;
  }).length;

  let monthlyReceiptCvPct: number | null = null;
  if (monthsCovered >= 6) {
    const mean = monthlyCredits.reduce((s, v) => s + v, 0) / monthlyCredits.length;
    if (mean > 0) {
      const variance = monthlyCredits.reduce((s, v) => s + (v - mean) ** 2, 0) / monthlyCredits.length;
      monthlyReceiptCvPct = Math.round((Math.sqrt(variance) / mean) * 1000) / 10;
    }
  }

  let recentRevenueTrendPct: number | null = null;
  if (monthsCovered >= 6) {
    const recent3 = monthlyCredits.slice(-3).reduce((s, v) => s + v, 0);
    const prior3 = monthlyCredits.slice(-6, -3).reduce((s, v) => s + v, 0);
    if (prior3 > 0) {
      recentRevenueTrendPct = Math.round(((recent3 / prior3) - 1) * 1000) / 10;
    }
  }

  // Average monthly receipts per window for the 6-window payment timing view
  const paymentWindows: PaymentWindowInput[] = ([1, 2, 3, 4, 5, 6] as const).map((wid) => ({
    windowId: wid,
    label: windowDefs[wid].label,
    calendarDays: windowDefs[wid].days,
    verifiedReceiptsKes: Math.round(windowDefs[wid].sum / monthsCovered),
    txCount: Math.max(0, Math.round(windowDefs[wid].tx / monthsCovered)),
  }));

  const dates = balanceRows.map(row => row.date.slice(0, 7)).sort();
  const fromMonth = dates[0], toMonth = dates[dates.length - 1];
  const [firstYear, firstMonth] = fromMonth.split('-').map(Number);
  const [lastYear, lastMonth] = toMonth.split('-').map(Number);
  const months = (lastYear - firstYear) * 12 + lastMonth - firstMonth + 1;
  const calendarDays = (Date.UTC(lastYear, lastMonth, 1) - Date.UTC(firstYear, firstMonth - 1, 1)) / 86400000;
  const per = (cents: number, periods: number) => Math.round(cents / periods) / 100;
  const cashMetrics = { fromMonth, toMonth, months, calendarDays, recurringRows, expenseRows, receiptRows,
    drrKes: recurringRows.length ? per(recurringCents, calendarDays) : null,
    mrrKes: recurringRows.length ? per(recurringCents, months) : null,
    arrKes: recurringRows.length ? per(recurringCents * 12, months) : null,
    grossMonthlyBurnKes: expenseRows.length || !unknownDebitCents ? per(expenseCents, months) : null,
    netMonthlyBurnKes: unknownCreditCents || unknownDebitCents ? null : per(expenseCents - operatingCreditCents, months),
    unclassifiedCreditsKes: unknownCreditCents / 100, unclassifiedDebitsKes: unknownDebitCents / 100,
  };
  const reconciliation: BalanceCheck = incomplete ? { status: 'INSUFFICIENT_DATA', checkedRows: 0 } : reconcile(balanceRows);
  return {
    rowCount,
    monthsCovered,
    monthLabels,
    totalCreditsKes: Math.round(totalCreditsKes),
    totalDebitsKes: Math.round(totalDebitsKes),
    excludedTransfersKes: Math.round(excludedTransfersKes),
    avgMonthlyRevenueKes,
    avgMonthlyExpenseKes,
    positiveCashFlowMonths6m,
    monthlyReceiptCvPct,
    recentRevenueTrendPct,
    cashMetrics,
    reconciliation,
    reconciledWithinTolerance: reconciliation.status === 'RECONCILED',
    paymentWindows,
  };
}
