import type { DatabaseSync } from 'node:sqlite';
import type { AlternativeDataInputs } from './creditScoringEngine.js';

export type CrbFindings = Required<Pick<AlternativeDataInputs, 'crbHistoryBand' | 'crbCurrentArrearsBand' | 'crbDirectorsBand' | 'crbObligationsConsistent' | 'crbNoRecentUnresolved24m' | 'crbUnderActiveDispute'>>;
const options = {
  crbHistoryBand: ['CLEAN_24M', 'CLEAN_LIMITED_OR_MINOR', 'THIN_OR_CURED_30_59', 'RESOLVED_60_89_OR_REPEATED', 'CURRENT_90_PLUS_DEFAULT'],
  crbCurrentArrearsBand: ['NONE', 'MINOR_1_29_OR_RECENT_CURED', 'ACTIVE_30_PLUS_OR_DEFAULT'],
  crbDirectorsBand: ['CLEAN', 'THIN_OR_OLD_RESOLVED', 'ACTIVE_ADVERSE'],
};

export function validCrbFindings(value: unknown): value is CrbFindings {
  if (!value || typeof value !== 'object') return false;
  const fields = value as Record<string, unknown>;
  return Object.entries(options).every(([key, values]) => values.includes(String(fields[key])) && typeof fields[key] === 'string')
    && ['crbObligationsConsistent', 'crbNoRecentUnresolved24m', 'crbUnderActiveDispute'].every(key => typeof fields[key] === 'boolean');
}

export function latestCrbEvidence(db: DatabaseSync, subjectType: string, subjectId: string) {
  const row = db.prepare(`SELECT id, reference_no, checked_by, result_status, findings_json
    FROM verification_checks WHERE provider = 'CRB_METROPOLE' AND subject_type = ? AND subject_id = ?
    ORDER BY checked_at DESC, rowid DESC LIMIT 1`).get(subjectType, subjectId);
  if (!row || row.result_status !== 'MATCHED' || !row.reference_no || !row.checked_by || typeof row.findings_json !== 'string') return null;
  const findings: unknown = JSON.parse(row.findings_json);
  return validCrbFindings(findings) ? { id: String(row.id), reference: String(row.reference_no), findings } : null;
}
