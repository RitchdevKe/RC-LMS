import type { DatabaseSync } from 'node:sqlite';

export function defaultHaircutFor(category: string, legalStatus: string): number {
  if (legalStatus === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT') return 100;
  switch (category) {
    case 'EMPLOYER_UNDERTAKING':
      return 0;
    case 'CORPORATE_GUARANTEE':
      return 10;
    case 'DATA_CENTRE_RACK':
    case 'REAL_PROPERTY':
      return 20;
    case 'CROSS_CONNECT':
    case 'NETWORK_EQUIPMENT':
      return 25;
    case 'ISP_LICENCE':
    case 'ASN_NUMBER':
      return 100;
    default:
      return 25;
  }
}

export function computeFsvCents(valuationCents: number, haircutPct: number, legalStatus: string): number {
  if (legalStatus === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT') return 0;
  const clamped = Math.max(0, Math.min(100, Number(haircutPct || 0)));
  return Math.round((Number(valuationCents || 0) * (100 - clamped)) / 100);
}

export function effectiveFsvCents(asset: any): number {
  if (asset.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT') return 0;
  if (Number(asset.fsv_cents) > 0) return Number(asset.fsv_cents);
  return computeFsvCents(Number(asset.valuation_cents || 0), Number(asset.haircut_pct ?? 25), asset.pledgeable_legal_status);
}

export function validCollateralDate(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export const COLLATERAL_SELECT = `SELECT a.*, s.trading_name AS sme_name,
       f.facility_no, f.status AS facility_status, f.product_family AS facility_product_family,
       f.outstanding_principal_cents + f.accrued_interest_fees_cents AS facility_outstanding_cents,
       (SELECT e.actor_user_id FROM audit_events e
        WHERE e.entity_type='ASSET_COLLATERAL' AND e.entity_id=a.id AND e.sme_id=a.sme_id
          AND e.action='COLLATERAL_REGISTERED' ORDER BY e.created_at, e.rowid LIMIT 1) AS registered_by_user_id
       FROM assets_collateral a JOIN smes s ON s.id=a.sme_id
       LEFT JOIN facilities f ON f.id=a.facility_id AND f.obligor_type='SME' AND f.obligor_id=a.sme_id`;

export function hasUnreleasedCollateral(db: DatabaseSync, category: string, identifier: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM assets_collateral WHERE asset_category=?
    AND trim(identifier_or_serial)=? COLLATE NOCASE AND status<>'RELEASED' LIMIT 1`).get(category, identifier.trim()));
}
