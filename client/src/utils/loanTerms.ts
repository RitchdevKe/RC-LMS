/** Company loans have a maximum but no minimum. The server applies the same rule (NO_MINIMUM in domain/products.ts). */
export const hasMinimum = (family?: string) => family !== 'WORKING_CAPITAL' && family !== 'DIGITAL_INFRASTRUCTURE';

const kes = (cents: number) => 'KES ' + (Number(cents || 0) / 100).toLocaleString('en-KE');
export const amountRange = (p: { family: string; min_amount_cents: number; max_amount_cents: number }) =>
  hasMinimum(p.family) ? `${kes(p.min_amount_cents)} to ${kes(p.max_amount_cents)}` : `Any amount up to ${kes(p.max_amount_cents)}`;

export const tenorLabel = (days: number, months?: number | null) => {
  const n = months || days;
  return `${n} ${months ? 'month' : 'day'}${n === 1 ? '' : 's'}`;
};
