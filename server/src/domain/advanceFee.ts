import type { DatabaseSync } from 'node:sqlite';
import { getConfigNumber } from './salaryAdvance.js';

/** rate_overrides rule for a company's own salary advance fee, held as a percentage. */
export const COMPANY_FEE_RULE = 'SA_PROCESSING_FEE_PCT';
/** Prefix used for a company fee inside a Rates & Rules change, so it follows the same approval. */
export const COMPANY_FEE_PREFIX = 'COMPANY_SA_FEE:';

export const COMPANY_PF_RULE = 'PF_MONTHLY_RATE_PCT';
export const COMPANY_PF_PREFIX = 'COMPANY_PF_RATE:';

export function payrollRateBps(db: DatabaseSync, smeId: string, fallback: number) {
  const rate = companyFeePct(db, smeId, COMPANY_PF_RULE);
  return rate === null ? fallback : Math.round(Number(rate) * 100);
}

export function companyFeePct(db: DatabaseSync, smeId: string, rule = COMPANY_FEE_RULE): string | null {
  const row = db.prepare(`SELECT override_value FROM rate_overrides WHERE entity_type='SME' AND entity_id=? AND rule_key=? ORDER BY updated_at DESC LIMIT 1`)
    .get(smeId, rule) as { override_value: string } | undefined;
  return row ? row.override_value : null;
}

/** Fee charged on new advances for this company: its own rate if it has one, otherwise the standard rate. */
export function salaryAdvanceFeeBps(db: DatabaseSync, smeId: string | null | undefined): number {
  const own = smeId ? companyFeePct(db, smeId) : null;
  return own === null ? getConfigNumber(db, 'SA_PROCESSING_FEE_BPS', 1000) : Math.round(Number(own) * 100);
}

/** Company fee entered as a percentage; empty means "use the standard rate". */
export function companyFeeError(value: string): string | null {
  if (value === '') return null;
  return /^\d{1,2}(\.\d{1,2})?$/.test(value) && Number(value) <= 50 ? null : 'A company rate must be between 0% and 50%, with up to two decimals.';
}
