import { todayNairobiISO } from './money.js';
/**
 * Kenya Statutory Payroll Deduction Calculator (2025/2026 KRA PAYE, NSSF, SHIF & Housing Levy)
 * Used strictly for Internal MKASH Staff Payroll (isolated from External SME Payroll).
 */

export interface KenyaPayrollBreakdown {
  grossCents: number;
  nssfCents: number;
  shifCents: number;
  ahlCents: number;
  taxableIncomeCents: number;
  grossTaxCents: number;
  personalReliefCents: number;
  payeCents: number;
  totalStatutoryCents: number;
  netSalaryCents: number;
  employerNssfCents: number;
  employerAhlCents: number;
}

export function calculateKenyaPayroll(grossCents: number, period = todayNairobiISO().slice(0, 7)): KenyaPayrollBreakdown {
  const gross = Math.max(0, Math.round(grossCents));
  if (gross === 0) {
    return {
      grossCents: 0,
      nssfCents: 0,
      shifCents: 0,
      ahlCents: 0,
      taxableIncomeCents: 0,
      grossTaxCents: 0,
      personalReliefCents: 0,
      payeCents: 0,
      totalStatutoryCents: 0,
      netSalaryCents: 0,
      employerNssfCents: 0,
      employerAhlCents: 0,
    };
  }

  // NSSF Year 2, Year 3 and Year 4 contribution ceilings.
  const nssfCapCents = (period < '2025-02' ? 36000 : period < '2026-02' ? 72000 : 108000) * 100;
  const nssfCents = Math.round(Math.min(gross, nssfCapCents) * 0.06);

  // 2. SHIF (2.75% of gross, minimum KES 300)
  const shifCents = Math.max(300 * 100, Math.round(gross * 0.0275));

  // 3. Affordable Housing Levy (1.50% employee + 1.50% employer)
  const ahlCents = Math.round(gross * 0.015);

  // 4. Taxable Income (NSSF, SHIF & AHL are allowable deductions under Kenya Tax Laws Amendment Act)
  const taxableIncomeCents = Math.max(0, gross - nssfCents - shifCents - ahlCents);
  const taxableKes = taxableIncomeCents / 100;

  // 5. Progressive KRA Monthly PAYE Tax Bands
  let taxKes = 0;
  let rem = taxableKes;
  const bands: Array<[number, number]> = [
    [24000, 0.1],
    [8333, 0.25],
    [467667, 0.3],
    [300000, 0.325],
    [Infinity, 0.35],
  ];
  for (const [width, rate] of bands) {
    if (rem <= 0) break;
    const chunk = Math.min(rem, width);
    taxKes += chunk * rate;
    rem -= chunk;
  }

  const grossTaxCents = Math.round(taxKes * 100);
  const personalReliefCents = 2400 * 100; // KES 2,400 monthly personal relief
  const payeCents = Math.max(0, grossTaxCents - personalReliefCents);

  const totalStatutoryCents = nssfCents + shifCents + ahlCents + payeCents;
  const netSalaryCents = Math.max(0, gross - totalStatutoryCents);

  return {
    grossCents: gross,
    nssfCents,
    shifCents,
    ahlCents,
    taxableIncomeCents,
    grossTaxCents,
    personalReliefCents,
    payeCents,
    totalStatutoryCents,
    netSalaryCents,
    employerNssfCents: nssfCents,
    employerAhlCents: ahlCents,
  };
}
