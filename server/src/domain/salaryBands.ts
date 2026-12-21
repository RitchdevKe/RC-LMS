/** Shared by the API and browser. Salary boundaries are evaluated in integer cents. */
export const NET_PAY_BANDS = [
  [15_000, 3_000],
  [20_000, 5_000],
  [30_000, 7_000],
  [40_000, 10_000],
  [50_000, 12_000],
  [70_000, 20_000],
  [100_000, 25_000],
] as const;
export const MIN_NET_KES = 10_000;
export const MAX_BANDED_KES = NET_PAY_BANDS[NET_PAY_BANDS.length-1][0];

export function manualSalaryLimit(netCents:number) {
  return Number.isSafeInteger(netCents) && netCents > MAX_BANDED_KES * 100;
}

/** Zero means there is no automatic entitlement. Manual limits must come from an approval. */
export function salaryLimitCents(netCents:number, manualCents=0) {
  if (!Number.isSafeInteger(netCents) || netCents < MIN_NET_KES * 100) return 0;
  if (manualSalaryLimit(netCents)) return Number.isSafeInteger(manualCents) && manualCents>0 ? manualCents : 0;
  return NET_PAY_BANDS.find(([upper])=>netCents<=upper*100)![1]*100;
}

export const ADVANCE_STEP_CENTS = 100_000;
export function advanceAmounts(minCents:number,maxCents:number) {
  const first = Math.max(1,Math.ceil(minCents/ADVANCE_STEP_CENTS));
  const last = Math.floor(maxCents/ADVANCE_STEP_CENTS);
  if(!Number.isSafeInteger(last) || last<first || last>10_000) return [];
  return Array.from({length:last-first+1},(_,i)=>(first+i)*ADVANCE_STEP_CENTS);
}
