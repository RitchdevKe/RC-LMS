import type { RequestHandler } from 'express';
import { getDb } from '../db/index.js';
import { requireCapability, requireSubmodule } from './auth.js';

const sources = {
  cheque: "SELECT recorded_by AS maker FROM payment_receipts WHERE id=? AND channel='CHEQUE' AND clearing_status='PENDING_CLEARING'",
  credit: `SELECT (SELECT actor_user_id FROM audit_events WHERE entity_type='CREDIT_APPLICATION'
    AND entity_id=a.id AND action IN ('CREDIT_APPLICATION_SUBMITTED','APPLICATION_SUBMITTED')
    ORDER BY created_at, id LIMIT 1) AS maker FROM credit_applications a
    WHERE a.id=? AND a.status IN ('SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED')`,
  referral: `SELECT (SELECT actor_user_id FROM audit_events WHERE entity_type='REFERRAL'
    AND entity_id=r.id AND action='AFFILIATE_REFERRAL_LOGGED' ORDER BY created_at,id LIMIT 1) AS maker
    FROM affiliate_referrals r WHERE id=? AND attribution_status='PENDING'`,
  commission: `SELECT COALESCE((SELECT posted_by FROM journals WHERE source_module='AFFILIATE' AND source_event_id=c.id LIMIT 1),
    (SELECT actor_user_id FROM audit_events WHERE action='COMMISSION_ACCRUED' AND entity_id=c.id LIMIT 1)) AS maker
    FROM commission_accruals c WHERE id=? AND status='ACCRUED'`,
  kyc: "SELECT uploaded_by AS maker FROM documents WHERE id=? AND status='PENDING'",
  risk: `SELECT COALESCE((SELECT actor_user_id FROM audit_events WHERE action='RISK_DOCUMENT_UPLOADED' AND correlation_id=d.id LIMIT 1),
    uploaded_by) AS maker FROM credit_score_documents d WHERE id=? AND review_status='PENDING_REVIEW'`,
};

export function approvalAccess(kind: keyof typeof sources, capability: 'canEdit' | 'canApprove' | null, ...tabs: string[]): RequestHandler {
  return (req, res, next) => {
    if (req.body?.approvalInbox !== true) {
      return requireSubmodule(...tabs)(req, res, () => capability ? requireCapability(capability)(req, res, next) : next());
    }
    return requireSubmodule('operations:approvals')(req, res, () => requireCapability('canApprove')(req, res, () => {
      if ((kind === 'commission' && !['APPROVED','HELD'].includes(req.body.status))
        || (kind === 'referral' && !['APPROVED','REJECTED'].includes(req.body.attributionStatus))
        || (kind === 'risk' && !['VERIFIED','FLAGGED_INTEGRITY'].includes(req.body.reviewStatus))
        || (kind === 'kyc' && !['VERIFIED','REJECTED'].includes(req.body.status))) {
        res.status(400).json({ error: 'Decision is unavailable in the approval inbox.' });
        return;
      }
      const source = getDb().prepare(sources[kind]).get(String(req.params.docId ?? req.params.id));
      if (!source) {
        res.status(409).json({ error: 'This record is no longer pending. Refresh the inbox.' });
        return;
      }
      if (!source.maker) {
        res.status(409).json({ error: 'Source maker is unavailable. Verify the originating record before approval.' });
        return;
      }
      if (source.maker === req.auth!.userId || source.maker === req.auth!.fullName) {
        res.status(403).json({ error: 'An independent checker must decide this record.' });
        return;
      }
      next();
    }));
  };
}
