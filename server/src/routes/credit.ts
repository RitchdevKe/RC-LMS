import { queuedReview, startPageReviews } from '../domain/pageReviewQueue.js';
import { reviewDocument, readPdfStatement } from '../domain/documentReview.js';
import { explainCredit } from '../domain/creditExplanation.js';
import { COLLATERAL_SELECT, computeFsvCents, defaultHaircutFor, effectiveFsvCents, hasUnreleasedCollateral, validCollateralDate } from '../domain/collateral.js';
import { facilityStatement, matchFacilityStatement } from '../domain/drawdownSettlement.js';
import { ADVANCE_REMAINING_CENTS_SQL, ADVANCE_REMITTANCE_EVIDENCE_SQL } from '../domain/payrollEngine.js';
import { findOutboundEvidence, matchOutboundEvidence } from '../domain/outboundEvidence.js';
import { approvalAccess } from '../middleware/approvalAccess.js';
import { recordFacilityWriteOff } from './recordFacilityWriteOff.js';
import { Router } from 'express';
import { getConfigNumber } from '../domain/salaryAdvance.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canSettleStk, resolveDarajaConfig } from '../domain/mpesaStk.js';
import { allowsDemoData, getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { hasCapability } from '../domain/rbac.js';
import { addCalendarDaysISO, kesToCents, nowNairobiISO, todayNairobiISO } from '../domain/money.js';
import { postJournal } from '../domain/ledgerEngine.js';
import { accrueCommissionForDisbursement } from '../domain/affiliateEngine.js';
import {
  AlternativeDataInputs,
  evaluateCreditScorecardV1,
  isScorecardApplicable,
  SCORECARD_EXEMPT_REASON,
} from '../domain/creditScoringEngine.js';
import { parseStatementCsv } from '../domain/statementParser.js';

const MAX_RISK_DOC_BYTES = 12 * 1024 * 1024; // 12 MB

const DOC_CATEGORY_TO_PILLAR: Record<string, 'CAT1_STATEMENTS' | 'CAT2_FINANCIALS' | 'CAT3_COMPANY' | 'CAT4_CRB' | 'COLLATERAL'> = {
  BANK_STATEMENT: 'CAT1_STATEMENTS',
  MPESA_STATEMENT: 'CAT1_STATEMENTS',
  MANAGEMENT_ACCOUNTS: 'CAT2_FINANCIALS',
  AUDITED_FINANCIALS: 'CAT2_FINANCIALS',
  MRR_CONTRACTS: 'CAT2_FINANCIALS',
  COMPANY_CR12: 'CAT3_COMPANY',
  CERT_INCORPORATION: 'CAT3_COMPANY',
  KRA_PIN_TCC: 'CAT3_COMPANY',
  ISP_CAK_LICENCE: 'CAT3_COMPANY',
  CRB_REPORT: 'CAT4_CRB',
  COLLATERAL_DOC: 'COLLATERAL',
  OTHER: 'COLLATERAL',
};

function getRiskUploadsDir(): string {
  const isTest = process.env.NODE_ENV === 'test' || process.argv.some((a) => a.includes('test'));
  const dir = isTest
    ? path.join(os.tmpdir(), 'ritch-capital-risk-docs-test')
    : path.resolve(process.cwd(), 'data', 'uploads', 'risk-docs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const creditRouter = Router();
creditRouter.use(requireAuth);

function logCreditAudit(
  db: ReturnType<typeof getDb>,
  req: any,
  opts: {
    correlationId: string;
    smeId?: string | null;
    action: string;
    entityType: string;
    entityId: string;
    before?: unknown;
    after?: unknown;
    reason: string;
  }
): void {
  db.prepare(
    `INSERT INTO audit_events (
      id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    opts.correlationId,
    req.auth!.userId,
    req.auth!.role,
    req.auth!.portal,
    opts.smeId || null,
    opts.action,
    opts.entityType,
    opts.entityId,
    opts.before !== undefined ? JSON.stringify(opts.before) : null,
    opts.after !== undefined ? JSON.stringify(opts.after) : null,
    opts.reason,
    nowNairobiISO()
  );
}

creditRouter.get(
  '/products',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('credit:products', 'credit:applications', 'credit:decisions'),
  (req, res) => {
    const db = getDb();
    const isAdmin = req.auth!.portal === 'ADMIN';
    const products = db
      .prepare(
        `SELECT p.*,
           (SELECT COUNT(*) FROM facilities f WHERE f.product_family = p.family AND f.status IN ('ACTIVE','OVERDUE','RESTRUCTURED')) AS active_facility_count,
           (SELECT COALESCE(SUM(f.outstanding_principal_cents), 0) FROM facilities f WHERE f.product_family = p.family AND f.status IN ('ACTIVE','OVERDUE','RESTRUCTURED')) AS active_exposure_cents
         FROM products p
         ORDER BY p.family`
      )
      .all();

    if (!isAdmin) {
      // Catalogue users need the current product version, not other borrowers' exposure.
      const catalogue = db.prepare(`SELECT p.* FROM products p
        WHERE p.id = (SELECT v.id FROM products v WHERE v.family=p.family ORDER BY v.version DESC,v.id LIMIT 1)
        ORDER BY p.family`).all();
      res.json({ products: catalogue });
      return;
    }

    const pricingHistory = db
      .prepare(
        `SELECT * FROM audit_events WHERE action = 'PRODUCT_PRICING_VERSIONED' ORDER BY created_at DESC LIMIT 20`
      )
      .all();
    const smes = db
      .prepare(`SELECT id, legal_name, registration_number, kra_pin, county, primary_contact_name FROM smes ORDER BY legal_name ASC`)
      .all();
    const individuals = db
      .prepare(`SELECT id, full_name, national_id, phone, business_activity FROM individual_customers ORDER BY full_name ASC`)
      .all();
    res.json({ products, pricingHistory, smes, individuals });
  }
);

creditRouter.patch(
  '/products/:id/pricing',
  requirePortal('ADMIN'),
  requireSubmodule('credit:products'),
  requireCapability('canEdit'),
  (req, res) => {
    const prodId = String(req.params.id);
    const { feeBps, accessFeeBps, maintenanceFeeBps, interestRateBps, minAmountKes, maxAmountKes, status, reason } = req.body as {
      feeBps?: number;
      accessFeeBps?: number;
      maintenanceFeeBps?: number;
      interestRateBps?: number;
      minAmountKes?: number;
      maxAmountKes?: number;
      status?: 'ACTIVE' | 'PAUSED';
      reason?: string;
    };
    const bpsFields = [
      ['feeBps', feeBps],
      ['accessFeeBps', accessFeeBps],
      ['maintenanceFeeBps', maintenanceFeeBps],
      ['interestRateBps', interestRateBps],
    ] as const;
    for (const [label, val] of bpsFields) {
      if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 10000)) {
        res.status(400).json({ error: `${label} must be between 0 and 10000 bps` });
        return;
      }
    }
    if (minAmountKes !== undefined && (typeof minAmountKes !== 'number' || !Number.isFinite(minAmountKes) || minAmountKes <= 0)) {
      res.status(400).json({ error: 'minAmountKes must be a positive number' });
      return;
    }
    if (maxAmountKes !== undefined && (typeof maxAmountKes !== 'number' || !Number.isFinite(maxAmountKes) || maxAmountKes <= 0)) {
      res.status(400).json({ error: 'maxAmountKes must be a positive number' });
      return;
    }
    if (status !== undefined && !['ACTIVE', 'PAUSED'].includes(status)) {
      res.status(400).json({ error: "status must be 'ACTIVE' or 'PAUSED'" });
      return;
    }
    const db = getDb();
    const prod = db.prepare(`SELECT * FROM products WHERE id = ?`).get(prodId) as
      | {
          id: string;
          code: string;
          family: string;
          version: number;
          fee_bps: number;
          access_fee_bps: number;
          maintenance_fee_bps: number;
          interest_rate_bps: number;
          min_amount_cents: number;
          max_amount_cents: number;
          status: string;
        }
      | undefined;
    if (!prod) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }
    const now = nowNairobiISO();
    const nextMin = minAmountKes !== undefined ? kesToCents(minAmountKes) : prod.min_amount_cents;
    const nextMax = maxAmountKes !== undefined ? kesToCents(maxAmountKes) : prod.max_amount_cents;
    if (nextMin > nextMax) {
      res.status(400).json({ error: 'Minimum amount cannot exceed maximum amount' });
      return;
    }
    const nextStatus = status || prod.status;

  db.prepare(
    `UPDATE products
     SET fee_bps = COALESCE(?, fee_bps),
         access_fee_bps = COALESCE(?, access_fee_bps),
         maintenance_fee_bps = COALESCE(?, maintenance_fee_bps),
         interest_rate_bps = COALESCE(?, interest_rate_bps),
         interest_period = 'MONTHLY',
         min_amount_cents = ?,
         max_amount_cents = ?,
         status = ?,
         version = version + 1
     WHERE id = ?`
  ).run(
    feeBps ?? null,
    accessFeeBps ?? null,
    maintenanceFeeBps ?? null,
    interestRateBps ?? null,
    nextMin,
    nextMax,
    nextStatus,
    prodId
  );

  // Keep Salary Advance engine processing fee config synchronized
  if (prod.family === 'SALARY_ADVANCE' && feeBps !== undefined) {
    db.prepare(
      `UPDATE config_register SET value = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE key = 'SA_PROCESSING_FEE_BPS'`
    ).run(String(feeBps), req.auth!.userId, now);
  }

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'PRODUCT_PRICING_VERSIONED', 'PRODUCT', ?, ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    prod.code,
    req.auth!.userId,
    req.auth!.role,
    prodId,
    JSON.stringify({
      version: prod.version,
      feeBps: prod.fee_bps,
      accessFeeBps: prod.access_fee_bps ?? 0,
      maintenanceFeeBps: prod.maintenance_fee_bps ?? 0,
      interestRateMonthlyBps: prod.interest_rate_bps,
      status: prod.status,
    }),
    JSON.stringify({
      version: prod.version + 1,
      feeBps: feeBps ?? prod.fee_bps,
      accessFeeBps: accessFeeBps ?? (prod.access_fee_bps ?? 0),
      maintenanceFeeBps: maintenanceFeeBps ?? (prod.maintenance_fee_bps ?? 0),
      interestRateMonthlyBps: interestRateBps ?? prod.interest_rate_bps,
      status: nextStatus,
    }),
    reason?.trim() || 'Prospective monthly product pricing update',
    now
  );
  res.json({ product: db.prepare(`SELECT * FROM products WHERE id = ?`).get(prodId) });
  }
);

creditRouter.get(
  '/applications',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('credit:applications', 'credit:affordability', 'credit:decisions'),
  (req, res) => {
    const db = getDb();
    if (req.auth!.portal === 'CLIENT') {
      const apps = db
        .prepare(`SELECT * FROM credit_applications WHERE borrower_type = 'INDIVIDUAL' AND borrower_id = ? ORDER BY created_at DESC`)
        .all(req.auth!.individualId || '');
      res.json({ applications: apps });
      return;
    }
    if (req.auth!.portal === 'SME') {
      const apps = db
        .prepare(`SELECT * FROM credit_applications WHERE borrower_type = 'SME' AND borrower_id = ? ORDER BY created_at DESC`)
        .all(req.auth!.smeId || '');
      res.json({ applications: apps });
      return;
    }
    const apps = db
      .prepare(
        `SELECT ca.*, src.product_id AS submission_product_id, src.product_version AS submission_product_version,
           src.interest_rate_bps AS submission_interest_bps, src.interest_period AS submission_interest_period,
           src.fee_bps AS submission_fee_bps, src.access_fee_bps AS submission_access_bps,
           src.maintenance_fee_bps AS submission_maintenance_bps, src.documents_json AS submission_documents,
           src.checks_json AS submission_checks,
           (SELECT COALESCE(SUM(f.outstanding_principal_cents), 0)
              FROM facilities f
             WHERE f.obligor_type = ca.borrower_type AND f.obligor_id = ca.borrower_id AND f.status IN ('ACTIVE','OVERDUE','RESTRUCTURED')) AS existing_exposure_cents,
           CASE
             WHEN ca.borrower_type = 'SME' THEN (SELECT s.kyb_status FROM smes s WHERE s.id = ca.borrower_id)
             ELSE (SELECT ic.kyc_status FROM individual_customers ic WHERE ic.id = ca.borrower_id)
           END AS kyb_kyc_status,
           CASE
             WHEN ca.borrower_type = 'SME' THEN (SELECT s.sector FROM smes s WHERE s.id = ca.borrower_id)
             ELSE (SELECT ic.business_activity FROM individual_customers ic WHERE ic.id = ca.borrower_id)
           END AS borrower_sector,
           CASE
             WHEN ca.borrower_type = 'SME' THEN (SELECT s.is_isp_telecom FROM smes s WHERE s.id = ca.borrower_id)
             ELSE 0
           END AS is_isp_telecom
         FROM credit_applications ca
         LEFT JOIN application_submission_sources src ON src.application_id=ca.id
         ORDER BY ca.created_at DESC`
      )
      .all();
    const smes = db.prepare(`SELECT id, legal_name, trading_name, sector, is_isp_telecom, kyb_status FROM smes ORDER BY legal_name ASC`).all();
    const individuals = db
      .prepare(`SELECT id, full_name, business_activity, kyc_status FROM individual_customers ORDER BY full_name ASC`)
      .all();
    res.json({ applications: apps, smes, individuals });
  }
);

creditRouter.post(
  '/applications',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('credit:applications'),
  requireCapability('canAdd'),
  (req, res) => {
    const b = req.body as {
      productFamily: 'SALARY_ADVANCE' | 'PAYROLL_FINANCING' | 'WORKING_CAPITAL' | 'DIGITAL_INFRASTRUCTURE';
      productSubtype?: string;
      structure?: 'TERM' | 'REVOLVING' | 'ADVANCE';
      borrowerType?: 'INDIVIDUAL' | 'SME';
      borrowerId?: string;
      requestedAmountKes: number;
      tenorDays?: number;
      purpose: string;
      drrKes?: number;
      mrrKes?: number;
      arrKes?: number;
      monthlyRevenueKes?: number;
      monthlyExpenseKes?: number;
      collateralSummary?: string;
      technicalNotes?: string;
    };

    const validFamilies = ['SALARY_ADVANCE', 'PAYROLL_FINANCING', 'WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'];
    if (!b.productFamily || !validFamilies.includes(b.productFamily) || !b.purpose?.trim()) {
      res.status(400).json({ error: 'Valid productFamily, requestedAmountKes, and purpose are required' });
      return;
    }
    if (typeof b.requestedAmountKes !== 'number' || !Number.isFinite(b.requestedAmountKes) || b.requestedAmountKes <= 0) {
      res.status(400).json({ error: 'requestedAmountKes must be a positive number' });
      return;
    }
    if (b.structure !== undefined && !['TERM', 'REVOLVING', 'ADVANCE'].includes(b.structure)) {
      res.status(400).json({ error: 'structure must be TERM, REVOLVING, or ADVANCE' });
      return;
    }
    if (b.tenorDays !== undefined && (typeof b.tenorDays !== 'number' || !Number.isFinite(b.tenorDays) || b.tenorDays < 1 || b.tenorDays > 3650)) {
      res.status(400).json({ error: 'tenorDays must be between 1 and 3650 days' });
      return;
    }
    for (const [label, val] of [
      ['drrKes', b.drrKes],
      ['mrrKes', b.mrrKes],
      ['arrKes', b.arrKes],
      ['monthlyRevenueKes', b.monthlyRevenueKes],
      ['monthlyExpenseKes', b.monthlyExpenseKes],
    ] as const) {
      if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
        res.status(400).json({ error: `${label} must be a non-negative number` });
        return;
      }
    }

    const db = getDb();
    const product = db
      .prepare(`SELECT name, status, min_amount_cents, max_amount_cents FROM products WHERE family = ? ORDER BY version DESC, id LIMIT 1`)
      .get(b.productFamily) as { name: string; status: string; min_amount_cents: number; max_amount_cents: number } | undefined;
    if (!product) {
      res.status(400).json({ error: 'No configured product matches this application' });
      return;
    }
    if (product.status === 'PAUSED') {
      res.status(400).json({ error: `${product.name} is currently PAUSED and cannot accept new applications.` });
      return;
    }
    const reqCents = kesToCents(b.requestedAmountKes);
    if (product && reqCents > product.max_amount_cents) {
      res.status(400).json({
        error: `Requested amount exceeds maximum product limit of KES ${Math.round(product.max_amount_cents / 100).toLocaleString()}.`,
      });
      return;
    }

    let borrowerType: 'INDIVIDUAL' | 'SME' = b.borrowerType === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'SME';
    let borrowerId = b.borrowerId || '';
    let borrowerName = '';

    if (req.auth!.portal === 'CLIENT') {
      borrowerType = 'INDIVIDUAL';
      borrowerId = req.auth!.individualId || '';
      const ind = db.prepare(`SELECT full_name FROM individual_customers WHERE id = ?`).get(borrowerId) as { full_name: string } | undefined;
      if (!ind) {
        res.status(404).json({ error: 'Individual customer profile not found' });
        return;
      }
      borrowerName = ind.full_name;
    } else if (req.auth!.portal === 'SME') {
      borrowerType = 'SME';
      borrowerId = req.auth!.smeId || '';
      const sme = db.prepare(`SELECT trading_name FROM smes WHERE id = ?`).get(borrowerId) as { trading_name: string } | undefined;
      if (!sme) {
        res.status(404).json({ error: 'SME profile not found' });
        return;
      }
      borrowerName = sme.trading_name;
    } else {
      if (borrowerType === 'INDIVIDUAL') {
        const ind = db.prepare(`SELECT full_name FROM individual_customers WHERE id = ?`).get(borrowerId) as { full_name: string } | undefined;
        if (!ind) {
          res.status(404).json({ error: 'Individual customer not found' });
          return;
        }
        borrowerName = ind.full_name;
      } else {
        const sme = db.prepare(`SELECT trading_name FROM smes WHERE id = ?`).get(borrowerId) as { trading_name: string } | undefined;
        if (!sme) {
          res.status(404).json({ error: 'SME not found' });
          return;
        }
        borrowerName = sme.trading_name;
      }
    }

    const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM credit_applications`).get() as { cnt: number }).cnt;
    const id = newId('app');
    const appNo = `APP-2026-${String(cnt + 104).padStart(4, '0')}`;
    const now = nowNairobiISO();

    const arrCents = kesToCents(b.arrKes || (b.mrrKes ? b.mrrKes * 12 : 0));
    const netMargin = (b.monthlyRevenueKes || 0) - (b.monthlyExpenseKes || 0);
    const scoreable = isScorecardApplicable(b.productFamily);
    const affordabilityStatus = !scoreable
      ? 'FULLY_SECURED'
      : arrCents > 0 && reqCents > Math.round(arrCents * 0.7)
      ? 'REVIEW_70PCT_ARR_CAP'
      : netMargin < 0
      ? 'FAIL'
      : 'PASS';
    const assignedOfficer = req.auth!.portal === 'ADMIN' ? req.auth!.userId : 'usr_credit_1';

    db.prepare(
      `INSERT INTO credit_applications (
        id, application_no, product_family, product_subtype, structure, borrower_type, borrower_id, borrower_name,
        requested_amount_cents, tenor_days, purpose, drr_cents, mrr_cents, arr_cents,
        monthly_revenue_cents, monthly_expense_cents, collateral_summary, technical_notes,
        risk_score, risk_grade, affordability_status, assigned_officer, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?)`
    ).run(
      id,
      appNo,
      b.productFamily,
      b.productSubtype || 'STANDARD',
      b.structure || 'TERM',
      borrowerType,
      borrowerId,
      borrowerName,
      reqCents,
      b.tenorDays || 180,
      b.purpose.trim(),
      kesToCents(b.drrKes || 0),
      kesToCents(b.mrrKes || 0),
      arrCents,
      kesToCents(b.monthlyRevenueKes || 0),
      kesToCents(b.monthlyExpenseKes || 0),
      b.collateralSummary || null,
      b.technicalNotes || null,
      scoreable ? (affordabilityStatus === 'PASS' ? 80 : 64) : null,
      scoreable ? (affordabilityStatus === 'PASS' ? 'B+' : 'C+') : 'EXEMPT',
      affordabilityStatus,
      assignedOfficer,
      now
    );

    logCreditAudit(db, req, {
      correlationId: appNo,
      smeId: borrowerType === 'SME' ? borrowerId : null,
      action: 'CREDIT_APPLICATION_SUBMITTED',
      entityType: 'CREDIT_APPLICATION',
      entityId: id,
      after: { applicationNo: appNo, productFamily: b.productFamily, borrowerType, borrowerId, requestedAmountCents: reqCents },
      reason: `Application ${appNo} submitted for ${borrowerName}`,
    });

    res.status(201).json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(id) });
  }
);

/**
 * Borrower-initiated withdrawal of a pending application prior to conditional offer / approval
 */
creditRouter.patch('/applications/:id/withdraw', requirePortal('CLIENT', 'SME'), (req, res) => {
  const appId = String(req.params.id);
  const { reason } = (req.body || {}) as { reason?: string };
  const db = getDb();

  const app = db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(appId) as
    | {
        id: string;
        application_no: string;
        borrower_type: string;
        borrower_id: string;
        status: string;
      }
    | undefined;

  if (!app) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }

  const isOwner =
    req.auth!.portal === 'CLIENT'
      ? app.borrower_type === 'INDIVIDUAL' && app.borrower_id === req.auth!.individualId
      : app.borrower_type === 'SME' && app.borrower_id === req.auth!.smeId;

  if (!isOwner) {
    res.status(403).json({ error: 'You can only withdraw your own financing applications.' });
    return;
  }

  if (!['DRAFT', 'SUBMITTED', 'UNDERWRITING'].includes(app.status)) {
    res.status(400).json({ error: 'Only pending applications prior to approval can be withdrawn.' });
    return;
  }

  const now = nowNairobiISO();
  const rationale = `Withdrawn by borrower: ${reason?.trim() || 'Cancelled from Client Portal'}`;

  db.prepare(
    `UPDATE credit_applications
     SET status = 'DECLINED', decision_rationale = ?, decided_by = ?, decided_at = ?
     WHERE id = ?`
  ).run(rationale, req.auth!.fullName, now, app.id);

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, 'APPLICATION_WITHDRAWN', 'CREDIT_APPLICATION', ?, ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    app.application_no,
    req.auth!.userId,
    req.auth!.role,
    req.auth!.portal,
    app.id,
    JSON.stringify({ status: app.status }),
    JSON.stringify({ status: 'DECLINED', decision_rationale: rationale }),
    rationale,
    now
  );

  res.json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(app.id) });
});

/**
 * Update financial analysis, ISP DRR/MRR/ARR metrics, collateral/technical notes & recompute risk score
 */
creditRouter.patch(
  '/applications/:id/assessment',
  requirePortal('ADMIN'),
  requireSubmodule('credit:applications', 'credit:affordability'),
  requireCapability('canEdit'),
  (req, res) => {
    const appId = String(req.params.id);
    const b = req.body as {
      drrKes?: number;
      mrrKes?: number;
      arrKes?: number;
      monthlyRevenueKes?: number;
      monthlyExpenseKes?: number;
      collateralSummary?: string;
      technicalNotes?: string;
      status?: 'SUBMITTED' | 'UNDERWRITING';
    };
    if (b.status !== undefined && !['SUBMITTED', 'UNDERWRITING'].includes(b.status)) {
      res.status(400).json({ error: "Assessment status can only transition between 'SUBMITTED' and 'UNDERWRITING'. Use /decide for approvals or declines." });
      return;
    }
    for (const [label, val] of [
      ['drrKes', b.drrKes],
      ['mrrKes', b.mrrKes],
      ['arrKes', b.arrKes],
      ['monthlyRevenueKes', b.monthlyRevenueKes],
      ['monthlyExpenseKes', b.monthlyExpenseKes],
    ] as const) {
      if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
        res.status(400).json({ error: `${label} must be a non-negative number` });
        return;
      }
    }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(appId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Credit application not found' });
      return;
    }
    if (!['SUBMITTED', 'UNDERWRITING'].includes(existing.status)) {
      res.status(400).json({ error: `Cannot update assessment once application is ${existing.status}.` });
      return;
    }

  const drrCents = b.drrKes !== undefined ? kesToCents(b.drrKes) : Number(existing.drr_cents || 0);
  const mrrCents = b.mrrKes !== undefined ? kesToCents(b.mrrKes) : Number(existing.mrr_cents || 0);
  const arrCents =
    b.arrKes !== undefined
      ? kesToCents(b.arrKes)
      : b.mrrKes !== undefined
      ? kesToCents(b.mrrKes * 12)
      : Number(existing.arr_cents || 0);
  const revCents =
    b.monthlyRevenueKes !== undefined ? kesToCents(b.monthlyRevenueKes) : Number(existing.monthly_revenue_cents || 0);
  const expCents =
    b.monthlyExpenseKes !== undefined ? kesToCents(b.monthlyExpenseKes) : Number(existing.monthly_expense_cents || 0);
  const collateralSummary = b.collateralSummary !== undefined ? b.collateralSummary : existing.collateral_summary;
  const technicalNotes = b.technicalNotes !== undefined ? b.technicalNotes : existing.technical_notes;

  const reqCents = Number(existing.requested_amount_cents || 0);
  const netCashFlow = revCents - expCents;
  const months = Math.max(1, Math.round((Number(existing.tenor_days) || 180) / 30));
  const estMonthlyService = Math.round((reqCents * 1.15) / months);
  const dscr = estMonthlyService > 0 && netCashFlow > 0 ? netCashFlow / estMonthlyService : 0;

  let affordabilityStatus = 'PASS';
  if (arrCents > 0 && reqCents > Math.round(arrCents * 0.7)) {
    affordabilityStatus = 'REVIEW_70PCT_ARR_CAP';
  } else if (revCents > 0 && netCashFlow <= 0) {
    affordabilityStatus = 'FAIL';
  } else if (revCents > 0 && dscr < 1.15) {
    affordabilityStatus = 'TIGHT_DSCR';
  }

  // Deterministic explainable scorecard (0-100)
  let score = 52;
  if (dscr >= 1.5) score += 20;
  else if (dscr >= 1.15) score += 13;
  else if (netCashFlow > 0) score += 6;

  if (arrCents > 0) {
    const arrRatio = reqCents / arrCents;
    if (arrRatio <= 0.5) score += 16;
    else if (arrRatio <= 0.7) score += 11;
    else score -= 8;
  } else {
    score += 8;
  }

  if (collateralSummary && collateralSummary.trim().length > 5) score += 8;
  if (technicalNotes && technicalNotes.trim().length > 5) score += 4;
  score = Math.max(35, Math.min(96, score));

  const riskGrade =
    score >= 86 ? 'A' : score >= 80 ? 'A-' : score >= 74 ? 'B+' : score >= 68 ? 'B' : score >= 60 ? 'C+' : 'C';

  const nextStatus = b.status ?? existing.status;

  const hasFinancialOrNoteChanges =
    b.drrKes !== undefined ||
    b.mrrKes !== undefined ||
    b.arrKes !== undefined ||
    b.monthlyRevenueKes !== undefined ||
    b.monthlyExpenseKes !== undefined ||
    b.collateralSummary !== undefined ||
    b.technicalNotes !== undefined;

  if (!hasFinancialOrNoteChanges) {
    db.prepare(`UPDATE credit_applications SET status = ? WHERE id = ?`).run(nextStatus, appId);
    logCreditAudit(db, req, {
      correlationId: existing.application_no,
      smeId: existing.borrower_type === 'SME' ? existing.borrower_id : null,
      action: 'CREDIT_ASSESSMENT_UPDATED',
      entityType: 'CREDIT_APPLICATION',
      entityId: appId,
      before: { status: existing.status },
      after: { status: nextStatus },
      reason: `Application status set to ${nextStatus}`,
    });
    res.json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(appId) });
    return;
  }

  const scoreable = isScorecardApplicable(existing.product_family);
  db.prepare(
    `UPDATE credit_applications
     SET drr_cents = ?, mrr_cents = ?, arr_cents = ?, monthly_revenue_cents = ?, monthly_expense_cents = ?,
         collateral_summary = ?, technical_notes = ?, risk_score = ?, risk_grade = ?, affordability_status = ?, status = ?
     WHERE id = ?`
  ).run(
    drrCents,
    mrrCents,
    arrCents,
    revCents,
    expCents,
    collateralSummary || null,
    technicalNotes || null,
    scoreable ? score : null,
    scoreable ? riskGrade : 'EXEMPT',
    scoreable ? affordabilityStatus : 'FULLY_SECURED',
    nextStatus,
    appId
  );

  logCreditAudit(db, req, {
    correlationId: existing.application_no,
    smeId: existing.borrower_type === 'SME' ? existing.borrower_id : null,
    action: 'CREDIT_ASSESSMENT_UPDATED',
    entityType: 'CREDIT_APPLICATION',
    entityId: appId,
    before: { status: existing.status, riskScore: existing.risk_score, affordabilityStatus: existing.affordability_status },
    after: { status: nextStatus, riskScore: scoreable ? score : null, affordabilityStatus: scoreable ? affordabilityStatus : 'FULLY_SECURED' },
    reason: 'Underwriting assessment & financial metrics updated',
  });

  res.json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(appId) });
});

/**
 * Helper: Build deterministic Policy v1.0 Alternative-Data baseline inputs from application & entity records
 */
function buildDefaultInputsForApp(db: ReturnType<typeof getDb>, app: any): AlternativeDataInputs {
  const sme =
    app.borrower_type === 'SME'
      ? (db.prepare(`SELECT * FROM smes WHERE id = ?`).get(app.borrower_id) as any)
      : null;
  const existingExpCents = (
    db
      .prepare(
        `SELECT COALESCE(SUM(outstanding_principal_cents), 0) AS total FROM facilities WHERE obligor_type = ? AND obligor_id = ? AND status IN ('ACTIVE','OVERDUE','RESTRUCTURED')`
      )
      .get(app.borrower_type, app.borrower_id) as { total: number }
  ).total;
  const crbCheck = db
    .prepare(
      `SELECT * FROM verification_checks WHERE subject_type = ? AND subject_id = ? AND provider = 'CRB_METROPOLE' ORDER BY checked_at DESC LIMIT 1`
    )
    .get(app.borrower_type, app.borrower_id) as any;

  const reqKes = Math.round(Number(app.requested_amount_cents || 0) / 100);
  const tenorDays = Number(app.tenor_days || 180);
  const months = Math.max(1, Math.round(tenorDays / 30));
  const revKes = Math.round(Number(app.monthly_revenue_cents || 0) / 100) || Math.round(reqKes * 0.45);
  const expKes = Math.round(Number(app.monthly_expense_cents || 0) / 100) || Math.round(revKes * 0.72);
  const mrrKes = Math.round(Number(app.mrr_cents || 0) / 100) || (sme?.is_isp_telecom ? Math.round(revKes * 0.82) : 0);
  const recurringEvidenced = mrrKes > 0;
  const existingMonthlyDebtKes = Math.round((existingExpCents / 100) * 0.08);
  const proposedMonthlyInstKes = Math.round((reqKes * 1.15) / months);

  // Realistic 6-window monthly verified operating receipts (1st-5th ... 26th-month-end)
  const wShares = sme?.is_isp_telecom
    ? [0.28, 0.19, 0.13, 0.11, 0.12, 0.17] // ISP billing spikes 1st-5th & month-end
    : [0.16, 0.15, 0.18, 0.14, 0.15, 0.22];
  const wMeta: Array<{ id: 1 | 2 | 3 | 4 | 5 | 6; label: string; days: number; txMult: number }> = [
    { id: 1, label: '1st–5th', days: 5, txMult: 1.35 },
    { id: 2, label: '6th–10th', days: 5, txMult: 1.05 },
    { id: 3, label: '11th–15th', days: 5, txMult: 0.9 },
    { id: 4, label: '16th–20th', days: 5, txMult: 0.85 },
    { id: 5, label: '21st–25th', days: 5, txMult: 0.9 },
    { id: 6, label: '26th–Month-End', days: 5.4, txMult: 1.15 },
  ];
  const paymentWindows = wMeta.map((wm, idx) => {
    const receipts = Math.round(revKes * wShares[idx]);
    const txCount = Math.max(4, Math.round((receipts / 28000) * wm.txMult));
    return {
      windowId: wm.id,
      label: wm.label,
      calendarDays: wm.days,
      verifiedReceiptsKes: receipts,
      txCount,
      medianTicketKes: Math.round((receipts / txCount) * 0.85),
    };
  });

  const kybVerified = sme ? sme.kyb_status === 'VERIFIED' : true;
  return {
    statementCoverageMonths: 12,
    statementIntegrityConcern: false,
    reconciledWithinTolerance: true,
    excludedTransfersKes: Math.round(revKes * 0.14),
    excludedFinancingKes: 0,

    verifiedOperatingInflowsPct: 91.5,
    repeatableReceiptsPct: recurringEvidenced ? 74.0 : 52.0,
    credibleBusinessCycleEvidence: true,
    recentRevenueTrendPct: 6.4,
    monthlyReceiptCvPct: 18.2,
    peakWindowRepeatPct: 78,
    shortfallMonthsCount: 0,
    topCustomerSharePct: sme?.is_isp_telecom ? 24.5 : 31.0,
    liquidityBufferDays: 22,
    debtPaymentConduct: existingExpCents > 0 ? 'CURRENT_TIMELY' : 'NO_HISTORY_OR_MINOR_CURED',

    ttmOperatingReceiptsKes: Math.round(revKes * 12),
    recurringRevenueEvidenced: recurringEvidenced,
    mrrVerifiedKes: recurringEvidenced ? mrrKes : null,
    monthlyOperatingRevenueKes: revKes,
    monthlyOperatingExpenseKes: expKes,
    existingMonthlyDebtServiceKes: existingMonthlyDebtKes,
    proposedMonthlyInstalmentKes: proposedMonthlyInstKes,
    expenseCvPct: 19.5,
    materialUnexplainedExpenseSpikes: false,
    positiveCashFlowMonths6m: 5,
    expenseVerifiedPct: 92.0,

    keyPersonContinuityScore: sme ? 4 : 3,
    managementDelegationScore: sme ? 3 : 2,
    financialControlsScore: kybVerified ? 3 : 2,
    supplierResilienceScore: 2,
    registrationComplianceScore: kybVerified ? 3 : 1,
    legalEligibilityBreach: false,

    crbHistoryBand: crbCheck?.result_status === 'MATCHED' ? 'CLEAN_24M' : 'CLEAN_LIMITED_OR_MINOR',
    crbCurrentArrearsBand: 'NONE',
    crbDirectorsBand: 'CLEAN',
    crbObligationsConsistent: true,
    crbNoRecentUnresolved24m: true,
    crbUnderActiveDispute: false,

    verifiedYearsOperating: sme?.registration_number?.includes('2019')
      ? 7.2
      : sme?.registration_number?.includes('2020')
      ? 6.1
      : 4.8,

    paymentWindows,

    confidenceComponents: {
      coverageAndRecency: 24,
      sourceProvenance: 18,
      reconciliation: 19,
      transactionClassification: 13,
      crossSourceConsistency: 9,
      identityDocumentConsistency: kybVerified ? 9 : 6,
    },

    requestedAmountKes: reqKes,
    tenorDays,
    isIspTelecom: !!sme?.is_isp_telecom,
  };
}

/**
 * GET /api/credit/applications/:id/scorecard
 * Returns latest versioned Policy v1.0 scorecard (or freshly computed deterministic baseline),
 * version history, human overrides, and live AI PD governance gate progress.
 */
creditRouter.get(
  '/applications/:id/scorecard',
  requirePortal('ADMIN'),
  requireSubmodule('credit:affordability', 'credit:applications', 'credit:decisions'),
  (req, res) => {
  const appId = String(req.params.id);
  const db = getDb();
  const app = db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(appId) as any;
  if (!app) {
    res.status(404).json({ error: 'Credit application not found' });
    return;
  }

  if (!isScorecardApplicable(app.product_family)) {
    res.json({
      eligible: false,
      exemptReason: SCORECARD_EXEMPT_REASON,
      application: app,
      currentVersion: 0,
      inputs: null,
      scorecard: null,
      versions: [],
      overrides: [],
      aiGovernanceGate: null,
    });
    return;
  }

  const versions = db
    .prepare(
      `SELECT id, version, policy_version, feature_version, policy_score, assessed_points, assessed_max,
              is_provisional, score_band, data_confidence_score, data_confidence_band, decision_status, assessed_by, created_at
       FROM credit_score_assessments WHERE application_id = ? ORDER BY version DESC`
    )
    .all(appId) as any[];

  const latestRow = db
    .prepare(`SELECT * FROM credit_score_assessments WHERE application_id = ? ORDER BY version DESC LIMIT 1`)
    .get(appId) as any;

  let inputs: AlternativeDataInputs;
  let scorecard;
  let currentVersion = 0;

  if (latestRow) {
    inputs = JSON.parse(latestRow.inputs_json);
    scorecard = JSON.parse(latestRow.output_json);
    currentVersion = latestRow.version;
  } else {
    inputs = buildDefaultInputsForApp(db, app);
    scorecard = evaluateCreditScorecardV1(inputs);
  }

  const overrides = db
    .prepare(`SELECT * FROM credit_score_overrides WHERE application_id = ? ORDER BY created_at DESC`)
    .all(appId);

  const documents = db
    .prepare(
      `SELECT id, application_id, doc_category, policy_pillar, title, file_name, mime_type,
              file_size_bytes, sha256_hash, coverage_months, source_provenance, review_status,
              review_notes, extracted_summary_json, uploaded_by, reviewed_by, created_at, reviewed_at,
              CASE WHEN stored_path IS NOT NULL THEN 1 ELSE 0 END AS has_file
       FROM credit_score_documents
       WHERE application_id = ?
       ORDER BY created_at DESC`
    )
    .all(appId)
    .map((d: any) => ({
      ...d,
      extracted_summary: d.extracted_summary_json ? JSON.parse(d.extracted_summary_json) : null,
    }));

  const kycDocuments = db
    .prepare(
      `SELECT id, doc_type, title, file_name, status, verified_by, expiry_date, created_at
       FROM documents
       WHERE subject_type = ? AND subject_id = ?
       ORDER BY created_at DESC`
    )
    .all(app.borrower_type, app.borrower_id);

  // Live portfolio maturity metrics for AI PD Release Gate (Target: >=1,000 matured 12m outcomes & >=100 defaults)
  const maturedOutcomes = (
    db.prepare(`SELECT COUNT(*) AS cnt FROM facilities WHERE status IN ('SETTLED','WRITTEN_OFF')`).get() as { cnt: number }
  ).cnt;
  const defaultEvents = (
    db.prepare(`SELECT COUNT(*) AS cnt FROM facilities WHERE days_past_due >= 90 OR status = 'WRITTEN_OFF'`).get() as { cnt: number }
  ).cnt;

  res.json({
    eligible: true,
    application: app,
    currentVersion,
    inputs,
    scorecard,
    versions,
    overrides,
    documents,
    kycDocuments,
    aiGovernanceGate: {
      maturedOutcomes,
      requiredOutcomes: 1000,
      defaultEvents,
      requiredDefaults: 100,
      pdModelApproved: false,
      stage: 'SHADOW_PILOT',
    },
  });
});

/**
 * POST /api/credit/applications/:id/scorecard
 * Evaluates deterministic Policy v1.0 scorecard, persists an IMMUTABLE new versioned snapshot,
 * and syncs summary metrics back to credit_applications.
 */
creditRouter.post(
  '/applications/:id/scorecard',
  requirePortal('ADMIN'),
  requireSubmodule('credit:affordability'),
  requireCapability('canEdit'),
  async (req, res) => {
    const appId = String(req.params.id);
    const db = getDb();
    const app = db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(appId) as any;
    if (!app) {
      res.status(404).json({ error: 'Credit application not found' });
      return;
    }
    if (!isScorecardApplicable(app.product_family)) {
      res.status(400).json({ error: SCORECARD_EXEMPT_REASON });
      return;
    }

    const inputs = req.body.inputs as AlternativeDataInputs;
    if (!inputs || typeof inputs !== 'object') {
      res.status(400).json({ error: 'AlternativeDataInputs payload is required' });
      return;
    }
    for (const [label, val] of [
      ['monthlyOperatingRevenueKes', inputs.monthlyOperatingRevenueKes],
      ['monthlyOperatingExpenseKes', inputs.monthlyOperatingExpenseKes],
      ['existingMonthlyDebtServiceKes', inputs.existingMonthlyDebtServiceKes],
      ['proposedMonthlyInstalmentKes', inputs.proposedMonthlyInstalmentKes],
      ['statementCoverageMonths', inputs.statementCoverageMonths],
    ] as const) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        res.status(400).json({ error: `${label} must be a non-negative finite number` });
        return;
      }
    }
    inputs.requestedAmountKes = Math.round(Number(app.requested_amount_cents || 0) / 100);
    inputs.tenorDays = Number(app.tenor_days || 180);

  const policy = evaluateCreditScorecardV1(inputs);
  const creditMemo = await explainCredit(policy, 'officer');
  const output = { ...policy, creditMemo };
  const prev = db
    .prepare(`SELECT COALESCE(MAX(version), 0) AS max_ver FROM credit_score_assessments WHERE application_id = ?`)
    .get(appId) as { max_ver: number };
  const nextVersion = Number(prev?.max_ver || 0) + 1;
  const id = newId('sca');
  const now = nowNairobiISO();

  return runInTx(db, () => {
    db.prepare(
      `INSERT INTO credit_score_assessments (
        id, application_id, version, policy_version, feature_version,
        policy_score, assessed_points, assessed_max, is_provisional, score_band,
        data_confidence_score, data_confidence_band, ai_pd_12m, decision_status,
        inputs_json, output_json, assessed_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
    ).run(
      id,
      appId,
      nextVersion,
      output.policy_version,
      output.feature_version,
      output.policy_score,
      output.assessed_points,
      output.assessed_max,
      output.is_provisional ? 1 : 0,
      output.score_band,
      output.data_confidence.score,
      output.data_confidence.band,
      output.decision_status,
      JSON.stringify(inputs),
      JSON.stringify(output),
      req.auth!.fullName,
      now
    );

    const affStatus = output.financial_metrics.arr_cap_breached
      ? 'REVIEW_70PCT_ARR_CAP'
      : output.is_provisional
      ? 'PROVISIONAL'
      : output.financial_metrics.dscr_proforma !== null && output.financial_metrics.dscr_proforma < 1.0
      ? 'FAIL'
      : 'PASS';

    db.prepare(
      `UPDATE credit_applications
       SET risk_score = ?, risk_grade = ?, affordability_status = ?,
           monthly_revenue_cents = ?, monthly_expense_cents = ?,
           mrr_cents = ?, drr_cents = ?, arr_cents = ?
       WHERE id = ?`
    ).run(
      output.assessed_points,
      output.risk_grade,
      affStatus,
      kesToCents(inputs.monthlyOperatingRevenueKes),
      kesToCents(inputs.monthlyOperatingExpenseKes),
      kesToCents(output.financial_metrics.mrr_verified_kes || 0),
      kesToCents(output.financial_metrics.drr_verified_kes || 0),
      kesToCents(output.financial_metrics.arr_verified_kes || 0),
      appId
    );

    logCreditAudit(db, req, {
      correlationId: app.application_no,
      smeId: app.borrower_type === 'SME' ? app.borrower_id : null,
      action: 'SCORECARD_EVALUATED',
      entityType: 'CREDIT_APPLICATION',
      entityId: appId,
      after: { version: nextVersion, assessedPoints: output.assessed_points, riskGrade: output.risk_grade, decisionStatus: output.decision_status, isProvisional: output.is_provisional },
      reason: `Policy scorecard v${nextVersion} persisted (${output.decision_status})`,
    });

    res.status(201).json({
      version: nextVersion,
      scorecard: output,
      inputs,
    });
  });
});

/**
 * POST /api/credit/applications/:id/scorecard/override
 * Records an immutable human reviewer override (Section 8.3) without mutating raw model/source values.
 */
creditRouter.post(
  '/applications/:id/scorecard/override',
  requirePortal('ADMIN'),
  requireSubmodule('credit:affordability'),
  requireCapability('canEdit'),
  (req, res) => {
  const appId = String(req.params.id);
  const { factorCode, originalValue, correctedValue, reasonCode, rationale, assessmentVersion } = req.body as {
    factorCode: string;
    originalValue: string;
    correctedValue: string;
    reasonCode: string;
    rationale: string;
    assessmentVersion?: number;
  };
  if (!factorCode || !correctedValue || !reasonCode || !rationale?.trim()) {
    res.status(400).json({ error: 'factorCode, correctedValue, reasonCode, and rationale are required' });
    return;
  }
  const db = getDb();
  const app = db.prepare(`SELECT product_family FROM credit_applications WHERE id = ?`).get(appId) as
    | { product_family: string }
    | undefined;
  if (!app) {
    res.status(404).json({ error: 'Credit application not found' });
    return;
  }
  if (!isScorecardApplicable(app.product_family)) {
    res.status(400).json({ error: SCORECARD_EXEMPT_REASON });
    return;
  }
  const id = newId('ovr');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO credit_score_overrides (
      id, application_id, assessment_version, factor_code, original_value, corrected_value,
      reason_code, rationale, reviewer_id, reviewer_name, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    appId,
    assessmentVersion || 1,
    factorCode,
    originalValue || 'N/A',
    correctedValue,
    reasonCode,
    rationale.trim(),
    req.auth!.userId,
    req.auth!.fullName,
    now
  );
  res.status(201).json({ override: db.prepare(`SELECT * FROM credit_score_overrides WHERE id = ?`).get(id) });
  }
);

/**
 * GET /api/credit/applications/:id/documents
 * Lists uploaded Risk Scoring review documents + linked borrower KYC documents
 */
creditRouter.get(
  '/applications/:id/documents',
  requirePortal('ADMIN'),
  requireSubmodule('credit:affordability', 'credit:applications', 'credit:decisions'),
  (req, res) => {
  const appId = String(req.params.id);
  const db = getDb();
  const app = db.prepare(`SELECT id, borrower_type, borrower_id FROM credit_applications WHERE id = ?`).get(appId) as any;
  if (!app) {
    res.status(404).json({ error: 'Credit application not found' });
    return;
  }
  const documents = db
    .prepare(
      `SELECT id, application_id, doc_category, policy_pillar, title, file_name, mime_type,
              file_size_bytes, sha256_hash, coverage_months, source_provenance, review_status,
              review_notes, extracted_summary_json, uploaded_by, reviewed_by, created_at, reviewed_at,
              CASE WHEN stored_path IS NOT NULL THEN 1 ELSE 0 END AS has_file
       FROM credit_score_documents
       WHERE application_id = ?
       ORDER BY created_at DESC`
    )
    .all(appId)
    .map((d: any) => ({
      ...d,
      extracted_summary: d.extracted_summary_json ? JSON.parse(d.extracted_summary_json) : null,
    }));
  const kycDocuments = db
    .prepare(`SELECT * FROM documents WHERE subject_type = ? AND subject_id = ? ORDER BY created_at DESC`)
    .all(app.borrower_type, app.borrower_id);
  res.json({ documents, kycDocuments });
});

/**
 * POST /api/credit/applications/:id/documents
 * Uploads company docs, Bank/M-Pesa statements, CRB reports, financials for Risk Scoring review.
 * Computes SHA-256 fingerprint, saves binary file, and auto-extracts 6-window cash-flow metrics for CSV statements!
 */
creditRouter.post(
  '/applications/:id/documents',
  requirePortal('ADMIN'),
  requireSubmodule('credit:affordability', 'credit:applications'),
  requireCapability('canEdit'),
  async (req, res) => {
  const appId = String(req.params.id);
  const db = getDb();
  const app = db.prepare(`SELECT id, product_family FROM credit_applications WHERE id = ?`).get(appId) as
    | { id: string; product_family: string }
    | undefined;
  if (!app) {
    res.status(404).json({ error: 'Credit application not found' });
    return;
  }
  if (!isScorecardApplicable(app.product_family)) {
    res.status(400).json({ error: SCORECARD_EXEMPT_REASON });
    return;
  }

  const {
    docCategory,
    title,
    fileName,
    mimeType,
    contentBase64,
    coverageMonths,
    sourceProvenance,
    notes,
  } = req.body as {
    docCategory: string;
    title: string;
    fileName: string;
    mimeType?: string;
    contentBase64: string;
    coverageMonths?: number;
    sourceProvenance?: string;
    notes?: string;
  };

  if (!docCategory || !DOC_CATEGORY_TO_PILLAR[docCategory]) {
    res.status(400).json({ error: 'Valid docCategory is required.' });
    return;
  }
  if (!title?.trim() || !fileName?.trim() || !contentBase64) {
    res.status(400).json({ error: 'title, fileName, and file contentBase64 are required.' });
    return;
  }

  // Strip optional data URL prefix ("data:application/pdf;base64,...")
  const rawBase64 = contentBase64.includes(',') ? contentBase64.split(',').pop() || '' : contentBase64;
  const buf = Buffer.from(rawBase64, 'base64');
  if (buf.length === 0) {
    res.status(400).json({ error: 'Uploaded file is empty.' });
    return;
  }
  if (buf.length > MAX_RISK_DOC_BYTES) {
    res.status(400).json({ error: 'File exceeds maximum allowed size of 12 MB.' });
    return;
  }

  const safeOriginal = path.basename(fileName.trim()).replace(/[^a-zA-Z0-9._-]/g, '_');
  const id = newId('rdoc');
  const uploadsDir = getRiskUploadsDir();
  const storedPath = path.join(uploadsDir, `${id}_${safeOriginal}`);


  const sha256Hash = crypto.createHash('sha256').update(buf).digest('hex');
  const resolvedMime =
    mimeType?.trim() ||
    (safeOriginal.toLowerCase().endsWith('.pdf')
      ? 'application/pdf'
      : safeOriginal.toLowerCase().endsWith('.csv')
      ? 'text/csv'
      : 'application/octet-stream');

  // Auto-parse CSV Bank / M-Pesa statements into Policy v1.0 cash-flow & 6-window timing analytics!
  let extractedSummary = null;
  const isCsv = safeOriginal.toLowerCase().endsWith('.csv') || resolvedMime.includes('csv') || resolvedMime === 'text/plain';
  if (isCsv && ['BANK_STATEMENT', 'MPESA_STATEMENT'].includes(docCategory)) {
    extractedSummary = parseStatementCsv(buf.toString('utf8'));
  }

  if (!extractedSummary && ['BANK_STATEMENT','MPESA_STATEMENT'].includes(docCategory)) {
    extractedSummary = await readPdfStatement(buf);
  }
  const isPdf = buf.subarray(0,5).toString() === '%PDF-';
  const documentReview = isPdf ? queuedReview : await reviewDocument(buf, resolvedMime, safeOriginal);
  const summary = { ...extractedSummary, documentReview };
  fs.writeFileSync(storedPath, buf);
  const effectiveCoverage =
    Number(coverageMonths || 0) > 0
      ? Number(coverageMonths)
      : extractedSummary?.monthsCovered || 0;
  const pillar = DOC_CATEGORY_TO_PILLAR[docCategory];
  const now = nowNairobiISO();

  db.prepare(
    `INSERT INTO credit_score_documents (
      id, application_id, doc_category, policy_pillar, title, file_name, stored_path, mime_type,
      file_size_bytes, sha256_hash, coverage_months, source_provenance, review_status, review_notes,
      extracted_summary_json, uploaded_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', ?, ?, ?, ?)`
  ).run(
    id,
    appId,
    docCategory,
    pillar,
    title.trim(),
    fileName.trim(),
    storedPath,
    resolvedMime,
    buf.length,
    sha256Hash,
    effectiveCoverage,
    sourceProvenance || 'OFFICIAL_DIGITAL_EXPORT',
    notes?.trim() || null,
    JSON.stringify(summary),
    req.auth!.fullName,
    now
  );

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'RISK_DOCUMENT_UPLOADED', 'CREDIT_APPLICATION', ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    id,
    req.auth!.userId,
    req.auth!.role,
    appId,
    JSON.stringify({ docCategory, fileName: fileName.trim(), bytes: buf.length, sha256: sha256Hash.slice(0, 16) }),
    `Uploaded ${docCategory} for risk analysis review`,
    now
  );

  const createdRow = db
    .prepare(
      `SELECT id, application_id, doc_category, policy_pillar, title, file_name, mime_type,
              file_size_bytes, sha256_hash, coverage_months, source_provenance, review_status,
              review_notes, extracted_summary_json, uploaded_by, reviewed_by, created_at, reviewed_at,
              CASE WHEN stored_path IS NOT NULL THEN 1 ELSE 0 END AS has_file
       FROM credit_score_documents WHERE id = ?`
    )
    .get(id) as any;

  if (isPdf) startPageReviews(db);
  res.status(201).json({
    document: {
      ...createdRow,
      extracted_summary: summary,
    },
    extractedMetrics: extractedSummary,
  });
});

/**
 * GET /api/credit/applications/:id/documents/:docId/file
 * Streams uploaded document binary for in-browser preview or download
 */
creditRouter.get('/applications/:id/documents/:docId/page-review',requirePortal('ADMIN'),
  requireSubmodule('credit:affordability','credit:applications','credit:decisions'),(req,res) => {
    const row = getDb().prepare("SELECT json_extract(extracted_summary_json,'$.documentReview') AS review FROM credit_score_documents WHERE application_id=? AND id=?").get(String(req.params.id),String(req.params.docId));
    if (!row) { res.sendStatus(404); return; }
    res.json({review:JSON.parse(String(row.review))});
});

creditRouter.get(
  '/applications/:id/documents/:docId/file',
  requirePortal('ADMIN'),
  requireSubmodule('credit:affordability', 'credit:applications', 'credit:decisions'),
  (req, res) => {
  const appId = String(req.params.id);
  const docId = String(req.params.docId);
  const db = getDb();
  const doc = db
    .prepare(`SELECT * FROM credit_score_documents WHERE id = ? AND application_id = ?`)
    .get(docId, appId) as
    | { file_name: string; stored_path: string | null; mime_type: string; title: string; doc_category: string; sha256_hash: string }
    | undefined;

  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }
  const disp = req.query.download === '1' ? 'attachment' : 'inline';
  if (doc.stored_path && fs.existsSync(doc.stored_path)) {
    res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `${disp}; filename="${doc.file_name.replace(/"/g, '')}"`);
    res.sendFile(doc.stored_path);
    return;
  }
  // Seeded reference metadata without local binary
  res.status(404).json({ error: 'This seeded placeholder has no attached binary file. Upload a new document to preview or download.' });
});

/**
 * PATCH /api/credit/applications/:id/documents/:docId/review
 * Verify, flag integrity concern, or reject an uploaded underwriting document
 */
creditRouter.patch(
  '/applications/:id/documents/:docId/review',
  requirePortal('ADMIN'),
  approvalAccess('risk', 'canEdit', 'credit:affordability', 'credit:applications'),
  (req, res) => {
  const appId = String(req.params.id);
  const docId = String(req.params.docId);
  const { reviewStatus, reviewNotes } = req.body as {
    reviewStatus: 'PENDING_REVIEW' | 'VERIFIED' | 'FLAGGED_INTEGRITY' | 'REJECTED';
    reviewNotes?: string;
  };
  if (!['PENDING_REVIEW', 'VERIFIED', 'FLAGGED_INTEGRITY', 'REJECTED'].includes(reviewStatus)) {
    res.status(400).json({ error: 'Invalid reviewStatus' });
    return;
  }
  const db = getDb();
  const doc = db
    .prepare(`SELECT id, file_name FROM credit_score_documents WHERE id = ? AND application_id = ?`)
    .get(docId, appId) as { id: string; file_name: string } | undefined;
  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }
  const now = nowNairobiISO();
  db.prepare(
    `UPDATE credit_score_documents
     SET review_status = ?, review_notes = COALESCE(?, review_notes), reviewed_by = ?, reviewed_at = ?
     WHERE id = ?`
  ).run(reviewStatus, reviewNotes?.trim() || null, req.auth!.fullName, now, docId);

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'RISK_DOCUMENT_REVIEWED', 'CREDIT_APPLICATION', ?, ?, ?)`
  ).run(
    newId('aud'),
    docId,
    req.auth!.userId,
    req.auth!.role,
    appId,
    `${doc.file_name} marked ${reviewStatus}${reviewNotes ? `: ${reviewNotes}` : ''}`,
    now
  );

  const updated = db
    .prepare(
      `SELECT id, application_id, doc_category, policy_pillar, title, file_name, mime_type,
              file_size_bytes, sha256_hash, coverage_months, source_provenance, review_status,
              review_notes, extracted_summary_json, uploaded_by, reviewed_by, created_at, reviewed_at,
              CASE WHEN stored_path IS NOT NULL THEN 1 ELSE 0 END AS has_file
       FROM credit_score_documents WHERE id = ?`
    )
    .get(docId) as any;

  res.json({
    document: {
      ...updated,
      extracted_summary: updated.extracted_summary_json ? JSON.parse(updated.extracted_summary_json) : null,
    },
  });
});

/**
 * DELETE /api/credit/applications/:id/documents/:docId
 */
creditRouter.delete(
  '/applications/:id/documents/:docId',
  requirePortal('ADMIN'),
  requireSubmodule('credit:affordability', 'credit:applications'),
  requireCapability('canDelete'),
  (req, res) => {
    const appId = String(req.params.id);
    const docId = String(req.params.docId);
    const db = getDb();
    const doc = db
      .prepare(`SELECT id, file_name, stored_path FROM credit_score_documents WHERE id = ? AND application_id = ?`)
      .get(docId, appId) as { id: string; file_name: string; stored_path: string | null } | undefined;
    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    db.prepare(`DELETE FROM credit_score_documents WHERE id = ?`).run(docId);
    if (doc.stored_path && fs.existsSync(doc.stored_path)) {
      try {
        fs.unlinkSync(doc.stored_path);
      } catch {
        // ignore disk cleanup errors
      }
    }
    logCreditAudit(db, req, {
      correlationId: docId,
      action: 'RISK_DOCUMENT_DELETED',
      entityType: 'CREDIT_APPLICATION',
      entityId: appId,
      before: { docId, fileName: doc.file_name },
      reason: `Risk document "${doc.file_name}" deleted`,
    });
    res.json({ deleted: true, id: docId });
  }
);

/**
 * Credit Decision & Facility Creation + Disbursement (Admin Credit Officer / Manager)
 * Enforces decision rationale and creates balanced double-entry accounting + affiliate commission accrual!
 */
creditRouter.post(
  '/applications/:id/decide',
  requirePortal('ADMIN'),
  approvalAccess('credit', 'canApprove', 'credit:decisions'),
  (req, res) => {
    const { decision, rationale, disburseImmediately, conditions } = req.body as {
      decision: 'APPROVE' | 'CONDITIONALLY_APPROVE' | 'DECLINE' | 'RETURN_TO_UNDERWRITING';
      rationale: string;
      disburseImmediately?: boolean;
      conditions?: string[];
    };
    const validDecisions = ['APPROVE', 'CONDITIONALLY_APPROVE', 'DECLINE', 'RETURN_TO_UNDERWRITING'];
    if (!decision || !validDecisions.includes(decision)) {
      res.status(400).json({ error: `Invalid decision. Must be one of: ${validDecisions.join(', ')}.` });
      return;
    }
    if (!rationale || !rationale.trim()) {
      res.status(400).json({ error: 'Mandatory decision rationale is required for audit trail.' });
      return;
    }
    const cleanConditions = Array.isArray(conditions) ? conditions.map((c) => String(c).trim()).filter(Boolean) : [];
    const fullRationale =
      cleanConditions.length > 0
        ? `${rationale.trim()} | Conditions Precedent: ${cleanConditions.join('; ')}`
        : rationale.trim();

    const db = getDb();
    const app = db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(String(req.params.id)) as
      | {
          id: string;
          application_no: string;
          product_family: string;
          product_subtype: string | null;
          structure: string;
          borrower_type: 'INDIVIDUAL' | 'SME';
          borrower_id: string;
          borrower_name: string;
          requested_amount_cents: number;
          tenor_days: number;
          status: string;
        }
      | undefined;

    if (!app) {
      res.status(404).json({ error: 'Credit application not found' });
      return;
    }
    if (!['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(app.status)) {
      res.status(400).json({ error: `Application ${app.application_no} is already ${app.status} and cannot be re-decided.` });
      return;
    }

    const now = nowNairobiISO();
    const today = todayNairobiISO();

    if (decision === 'APPROVE') {
      const prodStatusRow = db
        .prepare(`SELECT name, status FROM products WHERE family = ? ORDER BY version DESC LIMIT 1`)
        .get(app.product_family) as { name: string; status: string } | undefined;
      if (prodStatusRow?.status === 'PAUSED') {
        res.status(400).json({ error: `${prodStatusRow.name} is currently PAUSED and cannot originate new facilities.` });
        return;
      }
    }

    const immediateInboxPayment = req.body.approvalInbox === true && decision === 'APPROVE'
      && disburseImmediately !== false && app.product_family !== 'PAYROLL_FINANCING';
    const evidence = immediateInboxPayment
      ? findOutboundEvidence(db, String(req.body.statementRef || ''), 'BANK_TRANSFER', app.requested_amount_cents, app.borrower_name)
      : null;
    if (immediateInboxPayment && !evidence) {
      res.status(400).json({ error: 'An unmatched outbound bank statement with this reference, borrower and amount is required.' });
      return;
    }
    return runInTx(db, () => {
      if (decision === 'RETURN_TO_UNDERWRITING') {
        db.prepare(
          `UPDATE credit_applications SET status = 'UNDERWRITING', decision_rationale = ?, decided_by = ?, decided_at = ? WHERE id = ?`
        ).run(fullRationale, req.auth!.userId, now, app.id);
        logCreditAudit(db, req, {
          correlationId: app.application_no,
          smeId: app.borrower_type === 'SME' ? app.borrower_id : null,
          action: 'CREDIT_DECISION_LOGGED',
          entityType: 'CREDIT_APPLICATION',
          entityId: app.id,
          before: { status: app.status },
          after: { status: 'UNDERWRITING', decision },
          reason: fullRationale,
        });
        res.json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(app.id), facility: null });
        return;
      }

      if (decision === 'DECLINE') {
        db.prepare(
          `UPDATE credit_applications SET status = 'DECLINED', decision_rationale = ?, decided_by = ?, decided_at = ? WHERE id = ?`
        ).run(fullRationale, req.auth!.userId, now, app.id);
        logCreditAudit(db, req, {
          correlationId: app.application_no,
          smeId: app.borrower_type === 'SME' ? app.borrower_id : null,
          action: 'CREDIT_DECISION_LOGGED',
          entityType: 'CREDIT_APPLICATION',
          entityId: app.id,
          before: { status: app.status },
          after: { status: 'DECLINED', decision },
          reason: fullRationale,
        });
        res.json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(app.id), facility: null });
        return;
      }

      if (decision === 'CONDITIONALLY_APPROVE') {
        db.prepare(
          `UPDATE credit_applications SET status = 'CONDITIONALLY_APPROVED', decision_rationale = ?, decided_by = ?, decided_at = ? WHERE id = ?`
        ).run(fullRationale, req.auth!.userId, now, app.id);
        logCreditAudit(db, req, {
          correlationId: app.application_no,
          smeId: app.borrower_type === 'SME' ? app.borrower_id : null,
          action: 'CREDIT_DECISION_LOGGED',
          entityType: 'CREDIT_APPLICATION',
          entityId: app.id,
          before: { status: app.status },
          after: { status: 'CONDITIONALLY_APPROVED', decision, conditions: cleanConditions },
          reason: fullRationale,
        });
        res.json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(app.id), facility: null });
        return;
      }

      // APPROVE -> Create Master Facility (and optionally disburse)
      const fCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM facilities`).get() as { cnt: number }).cnt;
      const facId = newId('fac');
      const prefix =
        app.product_family === 'PAYROLL_FINANCING'
          ? 'PF'
          : app.product_family === 'WORKING_CAPITAL'
          ? 'WC'
          : app.product_family === 'DIGITAL_INFRASTRUCTURE'
          ? 'DI'
          : 'SA';
      let seqOffset = fCnt + 10;
      let facNo = `RC-${prefix}-2026-${String(seqOffset).padStart(3, '0')}`;
      while (db.prepare(`SELECT 1 FROM facilities WHERE facility_no = ?`).get(facNo)) {
        seqOffset += 1;
        facNo = `RC-${prefix}-2026-${String(seqOffset).padStart(3, '0')}`;
      }
    const shouldDisburse = disburseImmediately !== false && app.product_family !== 'PAYROLL_FINANCING';
    const disbursed = shouldDisburse ? app.requested_amount_cents : 0;
    const maturityDate = addCalendarDaysISO(today, app.tenor_days || 180);
    const nextDue = addCalendarDaysISO(today, 30);

    const prodCfg = db
      .prepare(`SELECT interest_rate_bps, fee_bps, access_fee_bps, maintenance_fee_bps, version FROM products WHERE family = ? LIMIT 1`)
      .get(app.product_family) as
      | { interest_rate_bps: number; fee_bps: number; access_fee_bps: number; maintenance_fee_bps: number; version: number }
      | undefined;

    const facRateBps = prodCfg?.interest_rate_bps ?? (app.product_family === 'PAYROLL_FINANCING' ? 350 : app.product_family === 'SALARY_ADVANCE' ? 0 : 300);
    const facFeeBps = prodCfg?.fee_bps ?? (app.product_family === 'SALARY_ADVANCE' ? 1000 : 200);
    const facAccessFeeBps = prodCfg?.access_fee_bps ?? 0;
    const facMaintFeeBps = prodCfg?.maintenance_fee_bps ?? 0;
    const prodVersion = prodCfg?.version ?? 1;

    db.prepare(
      `INSERT INTO facilities (
        id, facility_no, application_id, product_family, product_subtype, structure,
        obligor_type, obligor_id, obligor_name, approved_limit_cents, disbursed_principal_cents,
        outstanding_principal_cents, accrued_interest_fees_cents, interest_rate_bps, interest_period, fee_bps, access_fee_bps, maintenance_fee_bps,
        repayment_mode, auto_debit_allowed, next_due_date, maturity_date, days_past_due, status, product_version, agreement_ref, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'MONTHLY', ?, ?, ?, ?, ?, ?, ?, 0, 'ACTIVE', ?, ?, ?)`
    ).run(
      facId,
      facNo,
      app.id,
      app.product_family,
      app.product_subtype,
      app.structure,
      app.borrower_type,
      app.borrower_id,
      app.borrower_name,
      app.requested_amount_cents,
      disbursed,
      disbursed,
      facRateBps,
      facFeeBps,
      facAccessFeeBps,
      facMaintFeeBps,
      app.product_family === 'PAYROLL_FINANCING' ? 'MANUAL_BANK_MPESA_CHEQUE' : 'BANK_OR_MPESA',
      app.product_family === 'PAYROLL_FINANCING' ? 0 : 1,
      nextDue,
      maturityDate,
      prodVersion,
      `AGR-${facNo}`,
      now
    );

    db.prepare(
      `UPDATE credit_applications SET status = ?, decision_rationale = ?, decided_by = ?, decided_at = ? WHERE id = ?`
    ).run(shouldDisburse ? 'DISBURSED' : 'APPROVED', fullRationale, req.auth!.userId, now, app.id);

    if (shouldDisburse && disbursed > 0) {
      const recAcct =
        app.borrower_type === 'INDIVIDUAL'
          ? '1250'
          : app.product_family === 'DIGITAL_INFRASTRUCTURE'
          ? '1240'
          : '1230';
      const commissionJournal = postJournal(db, {
        sourceModule: 'CREDIT_DISBURSEMENT',
        sourceEventId: facId,
        description: `Disbursement of ${facNo} to ${app.borrower_name}`,
        postedBy: req.auth!.userId,
        lines: [
          { accountCode: recAcct, debitCents: disbursed, subledgerRef: `FAC:${facId}`, memo: 'Facility principal disbursed' },
          { accountCode: '1010', creditCents: disbursed, subledgerRef: facNo, memo: 'Bank transfer disbursement' },
        ],
      });

      const instructionId = newId('pay');
      // Record outbound disbursement instruction in Payments > Outbound
      db.prepare(
        `INSERT INTO payment_instructions (
          id, idempotency_key, direction, channel, source_type, source_id,
          counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at
        ) VALUES (?, ?, 'OUTBOUND', 'BANK_TRANSFER', 'FACILITY_DISBURSEMENT', ?, ?, ?, ?, ?, 'SUCCESS', ?, ?, ?)`
      ).run(
        instructionId,
        `fac_disb_${facId}`,
        facId,
        app.borrower_name,
        facNo,
        disbursed,
        evidence?.statement_ref || `RTGS-${facNo}`,
        req.auth!.userId,
        now,
        now
      );

      if (evidence) matchOutboundEvidence(db, evidence.id, instructionId, req.auth!.userId);

      // Policy: Affiliate commission engine automatically filters strictly to Year-1 Payroll Overdraft & Salary Advances
      if (app.borrower_type === 'SME') {
        accrueCommissionForDisbursement(db, {
        source: { source_type: 'FACILITY_JOURNAL', source_id: commissionJournal, source_ref: String(db.prepare('SELECT journal_no FROM journals WHERE id=?').get(commissionJournal)!.journal_no) },
          smeId: app.borrower_id,
          facilityId: facId,
          productFamily: app.product_family,
          disbursedPrincipalCents: disbursed,
          disbursementDateISO: today,
          actorUserId: req.auth!.userId,
        });
      }
    }

    logCreditAudit(db, req, {
      correlationId: app.application_no,
      smeId: app.borrower_type === 'SME' ? app.borrower_id : null,
      action: 'CREDIT_DECISION_LOGGED',
      entityType: 'CREDIT_APPLICATION',
      entityId: app.id,
      before: { status: app.status },
      after: { status: shouldDisburse ? 'DISBURSED' : 'APPROVED', decision, facilityId: facId, facilityNo: facNo, disbursedCents: disbursed },
      reason: fullRationale,
    });

    res.json({
      application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(app.id),
      facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facId),
    });
    });
  }
);

// Facilities & Assets
creditRouter.get(
  '/facilities',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule(
    'loans:register',
    'loans:salary-advance',
    'loans:payroll-financing',
    'loans:working-capital',
    'loans:digital-infra',
    'payroll:batches',
    'payroll:maturity'
  ),
  (req, res) => {
    const db = getDb();
    if (req.auth!.portal === 'CLIENT') {
      const facilities = db
        .prepare(`SELECT * FROM facilities WHERE obligor_type = 'INDIVIDUAL' AND obligor_id = ? ORDER BY created_at DESC`)
        .all(req.auth!.individualId || '');
      const receipts = db
        .prepare(`SELECT * FROM payment_receipts WHERE obligor_type = 'INDIVIDUAL' AND obligor_id = ? ORDER BY created_at DESC`)
        .all(req.auth!.individualId || '');
      const drawdowns = db.prepare(
        "SELECT d.* FROM facility_drawdowns d JOIN facilities f ON f.id=d.facility_id WHERE f.obligor_type='INDIVIDUAL' AND f.obligor_id=? ORDER BY d.disbursement_date, d.drawdown_no"
      ).all(req.auth!.individualId || '');
      const gateway = resolveDarajaConfig(db);
      const stkAvailable = allowsDemoData(db) || (gateway.baseUrl === 'https://api.safaricom.co.ke' && canSettleStk(gateway, 'FACILITY_REPAYMENT'));
      res.json({ facilities, receipts, drawdowns, stkAvailable });
      return;
    }
    if (req.auth!.portal === 'SME') {
      const smeId = req.auth!.smeId || '';
      const facilities = db
        .prepare(`SELECT * FROM facilities WHERE obligor_type = 'SME' AND obligor_id = ? ORDER BY created_at DESC`)
        .all(smeId);
      const drawdowns = db
        .prepare(
          `SELECT d.*
           FROM facility_drawdowns d
           JOIN facilities f ON f.id = d.facility_id
           WHERE f.obligor_type = 'SME' AND f.obligor_id = ?
           ORDER BY d.disbursement_date DESC`
        )
        .all(smeId);
      res.json({ facilities, drawdowns });
      return;
    }
    const facilities = db.prepare(`SELECT * FROM facilities ORDER BY created_at DESC`).all();
    const drawdowns = db
      .prepare(
        `SELECT d.*, f.facility_no, f.obligor_name, f.product_family
         FROM facility_drawdowns d
         LEFT JOIN facilities f ON f.id = d.facility_id
         ORDER BY d.disbursement_date DESC`
      )
      .all();
    const salaryAdvances = db
      .prepare(
        `SELECT a.*, ${ADVANCE_REMITTANCE_EVIDENCE_SQL},
                ${ADVANCE_REMAINING_CENTS_SQL} AS remaining_recovery_cents, s.trading_name AS sme_name, roster.period_label AS roster_period,
                roster.id AS roster_id, batch.batch_no AS settlement_batch_no
         FROM salary_advances a
         JOIN smes s ON s.id = a.sme_id
         LEFT JOIN net_salary_snapshots snap ON snap.id = a.snapshot_id
           AND snap.sme_id = a.sme_id AND snap.employee_id = a.employee_id
         LEFT JOIN employee_roster_periods roster ON roster.id = snap.roster_period_id
           AND roster.sme_id = a.sme_id AND roster.period_label = snap.period_label
         LEFT JOIN payroll_batches batch ON batch.id = a.settled_via_batch_id AND batch.sme_id = a.sme_id
         ORDER BY a.requested_at DESC`
      )
      .all();
    const assets = db
      .prepare(
        `${COLLATERAL_SELECT} ORDER BY a.created_at DESC`
      )
      .all();
    res.json({ facilities, drawdowns, salaryAdvances, assets: assets.map((asset: any) => ({ ...asset, fsv_cents: effectiveFsvCents(asset) })), salaryAdvanceWindow: {
      startDay: getConfigNumber(db, 'SA_WINDOW_START_DAY', 15),
      endDay: getConfigNumber(db, 'SA_WINDOW_END_DAY', 20),
    } });
  }
);

creditRouter.post(
  '/facilities/:id/drawdown',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:working-capital', 'loans:digital-infra'),
  requireCapability('canPay'),
  (req, res) => {
    const facId = String(req.params.id);
    const { amountKes, requestId, statementRef } = req.body as { amountKes: number; requestId?: string; statementRef?: string };
    if (typeof amountKes !== 'number' || !Number.isFinite(amountKes) || amountKes <= 0) {
      res.status(400).json({ error: 'Positive finite amountKes is required' });
      return;
    }
    const db = getDb();
    const amtCents = kesToCents(amountKes);

    if (!Number.isSafeInteger(amtCents) || amtCents <= 0 || amtCents / 100 !== amountKes) {
      res.status(400).json({ error: 'Enter a positive amount with at most two decimal places' });
      return;
    }
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
      res.status(400).json({ error: 'Invalid drawdown request identifier' });
      return;
    }
    const paymentKey = requestId && `fac_req:${req.auth!.userId}:${facId}:${requestId}`;
    return runInTx(db, () => {
      const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facId) as
        | {
            id: string;
            facility_no: string;
            product_family: string;
            structure: string;
            status: string;
            obligor_type: string;
            obligor_id: string;
            obligor_name: string;
            approved_limit_cents: number;
            outstanding_principal_cents: number;
          }
        | undefined;
      if (!fac) {
        res.status(404).json({ error: 'Facility not found' });
        return;
      }
      if (paymentKey) {
        const prior = db.prepare('SELECT source_id, amount_cents, provider_ref FROM payment_instructions WHERE idempotency_key = ?').get(paymentKey) as { source_id: string; amount_cents: number; provider_ref: string } | undefined;
        if (prior) {
          if (prior.amount_cents !== amtCents || prior.provider_ref.toUpperCase() !== statementRef?.trim().toUpperCase()) {
            res.status(409).json({ error: 'This request already posted a different amount. Reopen the drawdown form.' });
          } else {
            res.json({ facility: fac, drawdownId: prior.source_id });
          }
          return;
        }
      }
      if (fac.status !== 'ACTIVE') {
        res.status(400).json({ error: `Cannot post drawdown on facility with status ${fac.status}.` });
        return;
      }
      if (fac.structure !== 'REVOLVING') {
        res.status(400).json({ error: 'Additional drawdowns are only permitted on REVOLVING facilities.' });
        return;
      }
      if (fac.product_family === 'PAYROLL_FINANCING') {
        res.status(400).json({ error: 'Payroll Financing drawdowns must originate from an approved Payroll Batch.' });
        return;
      }
      if (fac.outstanding_principal_cents + amtCents > fac.approved_limit_cents) {
        res.status(400).json({ error: 'Drawdown exceeds approved revolving facility limit.' });
        return;
      }

      const today = todayNairobiISO();
      const statement = typeof statementRef === 'string' && facilityStatement(db,fac.id,'OUTBOUND','BANK_TRANSFER',statementRef,amtCents,today);
      if (!statement) return void res.status(409).json({error:'Import one unmatched outbound bank statement for today with this reference, borrower and amount in Main Payments.'});
      const instructionId = newId('pay');
      db.prepare(
        `UPDATE facilities SET disbursed_principal_cents = disbursed_principal_cents + ?, outstanding_principal_cents = outstanding_principal_cents + ? WHERE id = ?`
      ).run(amtCents, amtCents, fac.id);

      let drwSeq = (db.prepare(`SELECT COUNT(*) AS cnt FROM facility_drawdowns`).get() as { cnt: number }).cnt + 1;
      let drwNo = `DRW-${String(drwSeq).padStart(5, '0')}`;
      while (db.prepare(`SELECT 1 FROM facility_drawdowns WHERE drawdown_no = ?`).get(drwNo)) {
        drwSeq += 1;
        drwNo = `DRW-${String(drwSeq).padStart(5, '0')}`;
      }
      const drwId = newId('drw');
      const now = nowNairobiISO();

      const due = addCalendarDaysISO(today, 30);
      db.prepare(
        `INSERT INTO facility_drawdowns (id, drawdown_no, facility_id, sme_id, principal_cents, outstanding_cents, disbursement_date, effective_due_date, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
      ).run(drwId, drwNo, fac.id, fac.obligor_type === 'SME' ? fac.obligor_id : null, amtCents, amtCents, today, due);

      db.prepare(
        `INSERT INTO payment_instructions (
          id, idempotency_key, direction, channel, source_type, source_id,
          counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at
        ) VALUES (?, ?, 'OUTBOUND', 'BANK_TRANSFER', 'FACILITY_DRAWDOWN', ?, ?, ?, ?, ?, 'SUCCESS', ?, ?, ?)`
      ).run(
        instructionId,
        paymentKey || `fac_drw_${drwId}`,
        drwId,
        fac.obligor_name,
        fac.facility_no,
        amtCents,
        String(statement.statement_ref),
        req.auth!.userId,
        now,
        now
      );

      matchFacilityStatement(db,String(statement.id),'PAYMENT_INSTRUCTION',instructionId,drwNo,req.auth!.userId);
      const recAcct =
        fac.product_family === 'DIGITAL_INFRASTRUCTURE'
          ? '1240'
          : fac.obligor_type === 'INDIVIDUAL'
          ? '1250'
          : '1230';
      postJournal(db, {
        sourceModule: 'FACILITY_DRAWDOWN',
        sourceEventId: drwId,
        description: `Revolving drawdown ${drwNo} on ${fac.facility_no} (${fac.obligor_name})`,
        postedBy: req.auth!.userId,
        lines: [
          { accountCode: recAcct, debitCents: amtCents, subledgerRef: `FAC:${fac.id}`, memo: 'Revolving drawdown' },
          { accountCode: '1010', creditCents: amtCents, subledgerRef: drwNo, memo: 'Bank transfer' },
        ],
      });

      logCreditAudit(db, req, {
        correlationId: drwNo,
        smeId: fac.obligor_type === 'SME' ? fac.obligor_id : null,
        action: 'FACILITY_DRAWDOWN_POSTED',
        entityType: 'FACILITY',
        entityId: fac.id,
        before: { outstandingPrincipalCents: fac.outstanding_principal_cents },
        after: { drawdownId: drwId, drawdownNo: drwNo, drawdownCents: amtCents, outstandingPrincipalCents: fac.outstanding_principal_cents + amtCents },
        reason: `Revolving drawdown ${drwNo} disbursed`,
      });

      res.status(201).json({ drawdownId: drwId, facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(fac.id) });
    });
  }
);

creditRouter.post(
  '/facilities/:id/restructure',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:payroll-financing', 'loans:working-capital', 'loans:digital-infra'),
  requireCapability('canApprove'),
  (req, res) => {
    const facId = String(req.params.id);
    const { newMaturityDate, newInterestRateBps, reason } = req.body as {
      newMaturityDate: string;
      newInterestRateBps?: number;
      reason: string;
    };
    const maturity = new Date(newMaturityDate + 'T00:00:00Z');
    if (typeof newMaturityDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(newMaturityDate) || !Number.isFinite(maturity.getTime()) || maturity.toISOString().slice(0, 10) !== newMaturityDate || typeof reason !== 'string' || !reason.trim()) {
      res.status(400).json({ error: 'Valid YYYY-MM-DD newMaturityDate and non-empty reason are required' });
      return;
    }
    if (
      newInterestRateBps !== undefined &&
      (typeof newInterestRateBps !== 'number' || !Number.isInteger(newInterestRateBps) || newInterestRateBps < 0 || newInterestRateBps > 10000)
    ) {
      res.status(400).json({ error: 'newInterestRateBps must be between 0 and 10000' });
      return;
    }
    const db = getDb();
    return runInTx(db, () => {
      const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facId) as
        | { id: string; facility_no: string; obligor_type: string; obligor_id: string; maturity_date: string; interest_rate_bps: number; status: string }
        | undefined;
      if (!fac) {
        res.status(404).json({ error: 'Facility not found' });
        return;
      }
      if (fac.status === 'SETTLED' || fac.status === 'WRITTEN_OFF') {
        res.status(400).json({ error: `Cannot restructure a ${fac.status} facility.` });
        return;
      }
      db.prepare(
        `UPDATE facilities SET maturity_date = ?, next_due_date = ?, interest_rate_bps = COALESCE(?, interest_rate_bps), status = 'RESTRUCTURED', days_past_due = 0 WHERE id = ?`
      ).run(newMaturityDate.trim(), newMaturityDate.trim(), newInterestRateBps ?? null, facId);

      logCreditAudit(db, req, {
        correlationId: fac.facility_no,
        smeId: fac.obligor_type === 'SME' ? fac.obligor_id : null,
        action: 'FACILITY_RESTRUCTURED',
        entityType: 'FACILITY',
        entityId: facId,
        before: { maturityDate: fac.maturity_date, rateBps: fac.interest_rate_bps, status: fac.status },
        after: { maturityDate: newMaturityDate.trim(), rateBps: newInterestRateBps ?? fac.interest_rate_bps, status: 'RESTRUCTURED' },
        reason: reason.trim(),
      });

      res.json({ facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facId) });
    });
  }
);

creditRouter.get(
  '/facilities/:id/statement',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('loans:register', 'loans:payroll-financing', 'loans:working-capital', 'loans:digital-infra'),
  (req, res) => {
    const facId = String(req.params.id);
    const db = getDb();
    const facility = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facId) as
      | { id: string; obligor_type: string; obligor_id: string }
      | undefined;
    if (!facility) {
      res.status(404).json({ error: 'Facility not found' });
      return;
    }
    if (req.auth!.portal === 'SME' && (facility.obligor_type !== 'SME' || facility.obligor_id !== req.auth!.smeId)) {
      res.status(403).json({ error: 'Tenant isolation violation' });
      return;
    }
    if (req.auth!.portal === 'CLIENT' && (facility.obligor_type !== 'INDIVIDUAL' || facility.obligor_id !== req.auth!.individualId)) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    const drawdowns = db.prepare(`SELECT d.*, j.journal_no,
      (SELECT group_concat(e.statement_ref, ', ') FROM payment_instructions pi JOIN reconciliation_entries e
       ON e.matched_entity_type='PAYMENT_INSTRUCTION' AND e.matched_entity_id=pi.id AND e.direction='OUTBOUND' AND e.match_status='MATCHED'
       WHERE pi.source_type='FACILITY_DRAWDOWN' AND pi.source_id=d.id) AS outbound_statement_refs
      FROM facility_drawdowns d
      LEFT JOIN journals j ON j.source_module='FACILITY_DRAWDOWN' AND j.source_event_id=d.id
      WHERE d.facility_id=? ORDER BY d.disbursement_date, d.drawdown_no`).all(facId);
    const receipts = db.prepare(`SELECT r.*, d.drawdown_no, j.journal_no,
      (SELECT group_concat(e.statement_ref, ', ') FROM reconciliation_entries e
       WHERE e.matched_entity_type='PAYMENT_RECEIPT' AND e.matched_entity_id=r.id
         AND e.direction='INBOUND' AND e.match_status='MATCHED') AS inbound_statement_refs
      FROM payment_receipts r
      LEFT JOIN facility_drawdowns d ON d.id=r.drawdown_id AND d.facility_id=r.facility_id
      LEFT JOIN journals j ON j.source_module='PAYMENTS' AND j.source_event_id=r.id
      WHERE r.facility_id=? ORDER BY r.created_at DESC, r.receipt_no DESC`).all(facId);
    const collateral = db.prepare(`SELECT a.id, a.sme_id, a.facility_id, a.title, a.identifier_or_serial, a.pledgeable_legal_status, a.status
      FROM assets_collateral a JOIN facilities f ON f.id=a.facility_id AND f.obligor_type='SME' AND f.obligor_id=a.sme_id
      WHERE f.id=? ORDER BY a.created_at DESC, a.id`).all(facId);
    res.json({ facility, drawdowns, receipts, collateral });
  }
);

creditRouter.get(
  '/facilities/:id/schedule',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('loans:register', 'loans:payroll-financing', 'loans:working-capital', 'loans:digital-infra'),
  (req, res) => {
  const facId = String(req.params.id);
  const db = getDb();
  const facility = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facId) as
    | {
        id: string;
        facility_no: string;
        product_family: string;
        structure: string;
        obligor_type: string;
        obligor_id: string;
        obligor_name: string;
        approved_limit_cents: number;
        disbursed_principal_cents: number;
        outstanding_principal_cents: number;
        accrued_interest_fees_cents: number;
        interest_rate_bps: number;
        fee_bps: number;
        next_due_date: string | null;
        maturity_date: string | null;
        days_past_due: number;
        status: string;
      }
    | undefined;

  if (!facility) {
    res.status(404).json({ error: 'Facility not found' });
    return;
  }

  if (req.auth!.portal === 'CLIENT') {
    if (facility.obligor_type !== 'INDIVIDUAL' || facility.obligor_id !== req.auth!.individualId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
  } else if (req.auth!.portal === 'SME') {
    if (facility.obligor_type !== 'SME' || facility.obligor_id !== req.auth!.smeId) {
      res.status(403).json({ error: 'Tenant isolation violation' });
      return;
    }
  } else if (req.auth!.portal !== 'ADMIN') {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  const receipts = db
    .prepare(`SELECT * FROM payment_receipts WHERE facility_id = ? ORDER BY value_date ASC, created_at ASC`)
    .all(facId);

  const today = todayNairobiISO();
  const outstandingCents = Number(facility.outstanding_principal_cents || 0);
  const rawDisbursed = Number(facility.disbursed_principal_cents || 0);
  const disbursedCents =
    rawDisbursed > 0
      ? rawDisbursed
      : outstandingCents > 0
        ? Number(facility.approved_limit_cents || outstandingCents)
        : 0;
  const accruedCents = Number(facility.accrued_interest_fees_cents || 0);
  const repaidPrincipalCents = Math.max(0, disbursedCents - outstandingCents);
  const rateBps = Number(facility.interest_rate_bps || 300);

  const addMonthsISO = (iso: string, monthsDelta: number): string => {
    const [yStr, mStr, dStr] = iso.slice(0, 10).split('-');
    const y = Number(yStr) || 2026;
    const m = Number(mStr) || 1;
    const d = Number(dStr) || 1;
    const targetMonthDate = new Date(Date.UTC(y, m - 1 + monthsDelta, 1));
    const maxDay = new Date(Date.UTC(targetMonthDate.getUTCFullYear(), targetMonthDate.getUTCMonth() + 1, 0)).getUTCDate();
    const clampedDay = Math.min(d, maxDay);
    return new Date(Date.UTC(targetMonthDate.getUTCFullYear(), targetMonthDate.getUTCMonth(), clampedDay))
      .toISOString()
      .slice(0, 10);
  };

  const monthDiffInclusive = (startIso: string, endIso: string): number => {
    const [sy, sm] = startIso.slice(0, 10).split('-').map(Number);
    const [ey, em] = endIso.slice(0, 10).split('-').map(Number);
    const diff = (ey - sy) * 12 + (em - sm) + 1;
    return Math.max(1, Math.min(120, diff));
  };

  const nextDueBase = facility.next_due_date || addCalendarDaysISO(today, 30);
  const maturityBase = facility.maturity_date || addMonthsISO(nextDueBase, 5);
  const remainingMonths =
    facility.status === 'SETTLED' || outstandingCents === 0 ? 0 : monthDiffInclusive(nextDueBase, maturityBase);

  const paidMonths =
    repaidPrincipalCents > 0
      ? Math.max(
          1,
          Math.min(12, Math.round((repaidPrincipalCents / Math.max(1, disbursedCents)) * Math.max(6, remainingMonths + 2)))
        )
      : 0;

  const instalments: Array<{
    instalmentNo: number;
    dueDate: string;
    openingBalanceCents: number;
    principalCents: number;
    interestCents: number;
    totalDueCents: number;
    closingBalanceCents: number;
    paidCents: number;
    status: 'PAID' | 'OVERDUE' | 'DUE_SOON' | 'UPCOMING';
  }> = [];

  let runningOpening = disbursedCents;
  let remainingRepaidToAssign = repaidPrincipalCents;
  for (let i = 0; i < paidMonths; i++) {
    const isLastPaid = i === paidMonths - 1;
    const principalCents = isLastPaid ? remainingRepaidToAssign : Math.round(repaidPrincipalCents / paidMonths);
    remainingRepaidToAssign = Math.max(0, remainingRepaidToAssign - principalCents);
    const interestCents = Math.round(runningOpening * (rateBps / 10000));
    const totalDueCents = principalCents + interestCents;
    const closingBalanceCents = Math.max(0, runningOpening - principalCents);
    const dueDate = addCalendarDaysISO(nextDueBase, -30 * (paidMonths - i));
    instalments.push({
      instalmentNo: i + 1,
      dueDate,
      openingBalanceCents: runningOpening,
      principalCents,
      interestCents,
      totalDueCents,
      closingBalanceCents,
      paidCents: totalDueCents,
      status: 'PAID',
    });
    runningOpening = closingBalanceCents;
  }

  let remainingOutstandingToAssign = outstandingCents;
  runningOpening = outstandingCents;
  const dueSoonCutoff = addCalendarDaysISO(today, 7);
  for (let j = 0; j < remainingMonths; j++) {
    const isLastUnpaid = j === remainingMonths - 1;
    const principalCents = isLastUnpaid
      ? remainingOutstandingToAssign
      : Math.round(outstandingCents / remainingMonths);
    remainingOutstandingToAssign = Math.max(0, remainingOutstandingToAssign - principalCents);
    const monthlyInterest = Math.round(runningOpening * (rateBps / 10000));
    const interestCents = j === 0 && accruedCents > 0 ? Math.max(accruedCents, monthlyInterest) : monthlyInterest;
    const totalDueCents = principalCents + interestCents;
    const closingBalanceCents = Math.max(0, runningOpening - principalCents);
    const dueDate = addMonthsISO(nextDueBase, j);
    const status: 'OVERDUE' | 'DUE_SOON' | 'UPCOMING' =
      dueDate < today ? 'OVERDUE' : dueDate <= dueSoonCutoff ? 'DUE_SOON' : 'UPCOMING';
    instalments.push({
      instalmentNo: paidMonths + j + 1,
      dueDate,
      openingBalanceCents: runningOpening,
      principalCents,
      interestCents,
      totalDueCents,
      closingBalanceCents,
      paidCents: 0,
      status,
    });
    runningOpening = closingBalanceCents;
  }

  const remainingScheduledInterestCents = instalments
    .filter((row) => row.status !== 'PAID')
    .reduce((sum, row) => sum + row.interestCents, 0);

  const firstUnpaid = instalments.find((row) => row.status !== 'PAID');
  const nextMonthlyInstalmentCents = firstUnpaid ? firstUnpaid.totalDueCents : 0;
  const dailyTargetCents = nextMonthlyInstalmentCents > 0 ? Math.ceil(nextMonthlyInstalmentCents / 30) : 0;
  const estimatedMpesaFeeCents =
    dailyTargetCents <= 0
      ? 0
      : dailyTargetCents <= 50000
      ? 1500
      : dailyTargetCents <= 250000
      ? 3500
      : dailyTargetCents <= 1000000
      ? 7500
      : dailyTargetCents <= 3500000
      ? 10500
      : 11000;

  const repaymentProgressPct =
    disbursedCents > 0 ? Math.min(100, Math.round((repaidPrincipalCents / disbursedCents) * 100)) : 100;

  res.json({
    facility,
    summary: {
      totalInstalments: instalments.length,
      paidInstalments: paidMonths,
      remainingInstalments: remainingMonths,
      disbursedPrincipalCents: disbursedCents,
      repaidPrincipalCents,
      outstandingPrincipalCents: outstandingCents,
      accruedInterestFeesCents: accruedCents,
      repaymentProgressPct,
    },
    payoffQuote: {
      asOfDate: today,
      outstandingPrincipalCents: outstandingCents,
      accruedInterestFeesCents: accruedCents,
      earlySettlementTotalCents: outstandingCents + accruedCents,
      remainingScheduledInterestCents,
      estimatedInterestSavingsCents: Math.max(0, remainingScheduledInterestCents - accruedCents),
    },
    dailySplit: {
      nextMonthlyInstalmentCents,
      dailyTargetCents,
      estimatedMpesaFeeCents,
    },
    instalments,
    receipts,
  });
});

creditRouter.post(
  '/facilities/:id/write-off',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:working-capital', 'loans:digital-infra', 'collections:legal'),
  requireCapability('canApprove'),
  recordFacilityWriteOff
);

const VALID_LEGAL_STATUSES = [
  'PLEDGEABLE_PERFECTED',
  'LEGAL_REVIEW_PENDING',
  'NON_ASSIGNABLE_CONTRACTUAL_RIGHT',
] as const;

const MOVABLE_MPSR_CATEGORIES = [
  'DATA_CENTRE_RACK',
  'NETWORK_EQUIPMENT',
  'CROSS_CONNECT',
  'CORPORATE_GUARANTEE',
];

function validateCollateralPerfection(
  category: string,
  legalStatus: string,
  mpsrRegNo?: string | null
): string | null {
  if (!VALID_LEGAL_STATUSES.includes(legalStatus as any)) {
    return 'Invalid pledgeableLegalStatus.';
  }
  if (['ISP_LICENCE', 'ASN_NUMBER'].includes(category) && legalStatus !== 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT') {
    return `${category} must remain a non-assignable contractual right.`;
  }
  if (
    legalStatus === 'PLEDGEABLE_PERFECTED' &&
    MOVABLE_MPSR_CATEGORIES.includes(category) &&
    !String(mpsrRegNo || '').trim()
  ) {
    return `eCitizen MPSR registration number is required before marking ${category} as PLEDGEABLE_PERFECTED.`;
  }
  return null;
}

creditRouter.get(
  '/assets',
  requirePortal('ADMIN', 'SME'),
  requireSubmodule('assets:registry', 'assets:coverage', 'assets:compliance', 'credit:decisions', 'credit:applications'),
  (req, res) => {
  const db = getDb();
  const today = todayNairobiISO();
  const in60Days = new Date(Date.now() + 60 * 86400_000).toISOString().slice(0, 10);

  if (req.auth!.portal === 'SME') {
    const assets = db
      .prepare(`${COLLATERAL_SELECT} WHERE a.sme_id=? ORDER BY a.created_at DESC`)
      .all(req.auth!.smeId || '').map(a => ({ ...a, fsv_cents: effectiveFsvCents(a) }));
    res.json({ assets });
    return;
  }

  const rawAssets = db
    .prepare(
      `${COLLATERAL_SELECT}
       ORDER BY CASE a.status WHEN 'ACTIVE' THEN 0 WHEN 'ENFORCEMENT' THEN 1 ELSE 2 END, a.created_at DESC`
    )
    .all() as any[];

  const allEvents = db.prepare(`SELECT * FROM collateral_events ORDER BY created_at DESC`).all() as any[];
  const eventsByAsset = new Map<string, any[]>();
  for (const ev of allEvents) {
    const arr = eventsByAsset.get(ev.asset_id) || [];
    arr.push(ev);
    eventsByAsset.set(ev.asset_id, arr);
  }

  const allColDocs = db
    .prepare(`SELECT d.*, file.sha256, length(file.content) AS file_bytes FROM documents d LEFT JOIN collateral_document_files file ON file.document_id=d.id WHERE d.subject_type = 'COLLATERAL' ORDER BY d.created_at DESC`)
    .all() as any[];
  const docsByAsset = new Map<string, any[]>();
  for (const d of allColDocs) {
    const arr = docsByAsset.get(d.subject_id) || [];
    arr.push(d);
    docsByAsset.set(d.subject_id, arr);
  }

  const needsInsurance = (cat: string) =>
    ['DATA_CENTRE_RACK', 'NETWORK_EQUIPMENT', 'REAL_PROPERTY', 'CROSS_CONNECT'].includes(cat);

  const assets = rawAssets.map((a) => {
    const fsvCents = effectiveFsvCents(a);

    let insuranceState: 'VALID' | 'EXPIRING_SOON' | 'EXPIRED' | 'MISSING' | 'N/A' = 'N/A';
    if (needsInsurance(a.asset_category) && a.status === 'ACTIVE') {
      if (!String(a.insurance_policy || '').trim() || !a.insurance_expiry_date || !validCollateralDate(a.insurance_expiry_date)) insuranceState = 'MISSING';
      else if (a.insurance_expiry_date && a.insurance_expiry_date < today) insuranceState = 'EXPIRED';
      else if (a.insurance_expiry_date && a.insurance_expiry_date <= in60Days) insuranceState = 'EXPIRING_SOON';
      else insuranceState = 'VALID';
    }

    let expiryState: 'VALID' | 'EXPIRING_SOON' | 'EXPIRED' | 'NONE' = 'NONE';
    if (a.expiry_date) {
      if (a.expiry_date < today) expiryState = 'EXPIRED';
      else if (a.expiry_date <= in60Days) expiryState = 'EXPIRING_SOON';
      else expiryState = 'VALID';
    }

    const mpsrRequired =
      a.status === 'ACTIVE' &&
      a.pledgeable_legal_status !== 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT' &&
      ['DATA_CENTRE_RACK', 'NETWORK_EQUIPMENT', 'CROSS_CONNECT', 'CORPORATE_GUARANTEE'].includes(a.asset_category);

    return {
      ...a,
      fsv_cents: fsvCents,
      insurance_state: insuranceState,
      expiry_state: expiryState,
      mpsr_missing: mpsrRequired && !a.mpsr_reg_no,
      events: eventsByAsset.get(a.id) || [],
      documents: docsByAsset.get(a.id) || [],
    };
  });

  // Facility Coverage & LTV Matrix
  const allFacilities = db
    .prepare(
      `SELECT id, facility_no, obligor_type, obligor_id, obligor_name, product_family,
              approved_limit_cents, outstanding_principal_cents, status, days_past_due
       FROM facilities
       WHERE status IN ('ACTIVE','OVERDUE','RESTRUCTURED')
       ORDER BY outstanding_principal_cents DESC`
    )
    .all() as any[];

  const facilityCoverage = allFacilities.map((f) => {
    const linked = assets.filter((a) => f.obligor_type === 'SME' && a.sme_id === f.obligor_id && a.facility_id === f.id && a.status === 'ACTIVE');
    const perfected = linked.filter((a) => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED');
    const pending = linked.filter((a) => a.pledgeable_legal_status === 'LEGAL_REVIEW_PENDING');
    const nonAssignable = linked.filter((a) => a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT');

    const perfectedOmvCents = perfected.reduce((s, a) => s + Number(a.valuation_cents || 0), 0);
    const perfectedFsvCents = perfected.reduce((s, a) => s + Number(a.fsv_cents || 0), 0);
    const pendingFsvCents = pending.reduce((s, a) => s + Number(a.fsv_cents || 0), 0);
    const exposure = Number(f.outstanding_principal_cents || 0);

    const ltvPct = perfectedFsvCents > 0 ? Math.round((exposure / perfectedFsvCents) * 1000) / 10 : null;
    const coverageRatio = exposure > 0 ? Math.round((perfectedFsvCents / exposure) * 100) / 100 : null;
    const shortfallCents = Math.max(0, exposure - perfectedFsvCents);
    const coverageStatus =
      exposure === 0
        ? 'SETTLED'
        : perfectedFsvCents === 0
          ? 'UNSECURED'
          : perfectedFsvCents >= exposure
            ? 'ADEQUATE'
            : 'UNDER_SECURED';

    return {
      ...f,
      linkedAssetIds: linked.map((asset) => asset.id),
      linkedAssetCount: linked.length,
      perfectedCount: perfected.length,
      pendingPerfectionCount: pending.length,
      nonAssignableCount: nonAssignable.length,
      perfectedOmvCents,
      perfectedFsvCents,
      pendingFsvCents,
      ltvPct,
      coverageRatio,
      shortfallCents,
      coverageStatus,
    };
  });

  const activeAssets = assets.filter((a) => a.status === 'ACTIVE');
  const perfectedActive = activeAssets.filter((a) => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED');
  const totalAppraisedOmvCents = activeAssets.reduce((s, a) => s + Number(a.valuation_cents || 0), 0);
  const perfectedOmvCents = perfectedActive.reduce((s, a) => s + Number(a.valuation_cents || 0), 0);
  const perfectedFsvCents = perfectedActive.reduce((s, a) => s + Number(a.fsv_cents || 0), 0);
  const totalExposureCents = facilityCoverage.reduce((s, f) => s + Number(f.outstanding_principal_cents || 0), 0);

  const linkedPerfectedFsvCents = facilityCoverage.reduce((sum, f) => sum + f.perfectedFsvCents, 0);
  const summary = {
    totalAssets: assets.length,
    activeAssets: activeAssets.length,
    releasedAssets: assets.filter((a) => a.status === 'RELEASED').length,
    totalAppraisedOmvCents,
    perfectedOmvCents,
    perfectedFsvCents,
    pendingPerfectionCount: activeAssets.filter((a) => a.pledgeable_legal_status === 'LEGAL_REVIEW_PENDING').length,
    nonAssignableCount: activeAssets.filter((a) => a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT').length,
    mpsrPerfectedCount: activeAssets.filter((a) => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED' && Boolean(String(a.mpsr_reg_no || '').trim())).length,
    missingMpsrCount: activeAssets.filter((a) => a.mpsr_missing).length,
    insuranceAlertCount: activeAssets.filter((a) => ['MISSING', 'EXPIRED', 'EXPIRING_SOON'].includes(a.insurance_state)).length,
    expiringSoonCount: activeAssets.filter((a) => ['EXPIRED', 'EXPIRING_SOON'].includes(a.expiry_state)).length,
    pendingInspectionCount: activeAssets.filter((a) => a.inspection_status !== 'VERIFIED').length,
    verifiedInspectionCount: activeAssets.filter((a) => a.inspection_status === 'VERIFIED').length,
    deficientInspectionCount: activeAssets.filter((a) => a.inspection_status === 'DEFICIENT').length,
    totalExposureCents,
    netSecurityBufferCents: linkedPerfectedFsvCents - totalExposureCents,
    portfolioLtvPct: linkedPerfectedFsvCents > 0 ? Math.round((totalExposureCents / linkedPerfectedFsvCents) * 1000) / 10 : null,
    underSecuredFacilitiesCount: facilityCoverage.filter((f) => f.coverageStatus === 'UNDER_SECURED' || f.coverageStatus === 'UNSECURED').length,
  };

  const smes = db.prepare(`SELECT id, trading_name FROM smes ORDER BY trading_name`).all();

    res.json({
      assets,
      facilityCoverage,
      summary,
      smes,
      facilities: allFacilities,
    });
  }
);

creditRouter.post(
  '/assets',
  requirePortal('ADMIN'),
  requireSubmodule('assets:registry', 'assets:coverage'),
  requireCapability('canAdd'),
  (req, res) => {
    const b = req.body as {
      smeId: string;
      facilityId?: string;
      assetCategory: string;
      title: string;
      identifierOrSerial: string;
      counterpartyOrIssuer?: string;
      valuationKes: number;
      haircutPct?: number;
      pledgeableLegalStatus?: string;
      mpsrRegNo?: string;
      expiryDate?: string;
      insurancePolicy?: string;
      insuranceExpiryDate?: string;
      location?: string;
      notes?: string;
    };
    if (!b.smeId || !b.title?.trim() || !b.identifierOrSerial?.trim()) {
      res.status(400).json({ error: 'smeId, title, and identifierOrSerial are required' });
      return;
    }
    if (typeof b.valuationKes !== 'number' || !(b.valuationKes > 0) || !Number.isSafeInteger(kesToCents(b.valuationKes)) || b.valuationKes !== kesToCents(b.valuationKes) / 100) {
      res.status(400).json({ error: 'Enter a positive appraised valuation in whole cents' });
      return;
    }
    if (b.haircutPct !== undefined && (typeof b.haircutPct !== 'number' || !Number.isFinite(b.haircutPct) || b.haircutPct < 0 || b.haircutPct > 100)) {
      res.status(400).json({ error: 'haircutPct must be between 0 and 100' });
      return;
    }
    const db = getDb();
    const smeRow = db.prepare(`SELECT id FROM smes WHERE id = ?`).get(b.smeId);
    if (!smeRow) {
      res.status(404).json({ error: 'SME obligor not found' });
      return;
    }
    if (b.facilityId) {
      const fac = db.prepare(`SELECT id, obligor_type, obligor_id FROM facilities WHERE id = ?`).get(b.facilityId) as
        | { id: string; obligor_type: string; obligor_id: string }
        | undefined;
      if (!fac) {
        res.status(404).json({ error: 'Linked facility not found' });
        return;
      }
      if (fac.obligor_type !== 'SME' || fac.obligor_id !== b.smeId) {
        res.status(400).json({ error: 'Linked facility does not belong to the selected SME obligor' });
        return;
      }
    }
    const category = b.assetCategory || 'NETWORK_EQUIPMENT';
    if (!['DATA_CENTRE_RACK', 'CROSS_CONNECT', 'ASN_NUMBER', 'ISP_LICENCE', 'NETWORK_EQUIPMENT', 'CORPORATE_GUARANTEE', 'EMPLOYER_UNDERTAKING', 'REAL_PROPERTY'].includes(category)) {
      return void res.status(400).json({ error: 'Select a valid collateral category.' });
    }
    for (const value of [b.expiryDate, b.insuranceExpiryDate]) {
      if (!value) continue;
      const parsed = new Date(value + 'T00:00:00Z');
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
        return void res.status(400).json({ error: 'Enter a valid calendar date for collateral and insurance expiry.' });
      }
    }
    const legalStatus =
      b.pledgeableLegalStatus ||
      (['ISP_LICENCE', 'ASN_NUMBER'].includes(category) ? 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT' : 'LEGAL_REVIEW_PENDING');
    const legalErr = validateCollateralPerfection(category, legalStatus, b.mpsrRegNo);
    if (legalErr) {
      res.status(400).json({ error: legalErr });
      return;
    }
    const id = newId('ast');
    const now = nowNairobiISO();
    const haircut = b.haircutPct !== undefined ? Number(b.haircutPct) : defaultHaircutFor(category, legalStatus);
    const valCents = kesToCents(b.valuationKes || 0);
    const fsvCents = computeFsvCents(valCents, haircut, legalStatus);

    const asset = runInTx(db, () => {
      if (hasUnreleasedCollateral(db, category, b.identifierOrSerial)) return null;
      db.prepare(
        `INSERT INTO assets_collateral (
          id, sme_id, facility_id, asset_category, title, identifier_or_serial, counterparty_or_issuer,
          valuation_cents, haircut_pct, fsv_cents, pledgeable_legal_status, mpsr_reg_no, expiry_date,
          insurance_policy, insurance_expiry_date, inspection_status, location, notes, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, 'ACTIVE', ?)`
      ).run(
        id,
        b.smeId,
        b.facilityId || null,
        category,
        b.title.trim(),
        b.identifierOrSerial.trim(),
        b.counterpartyOrIssuer?.trim() || null,
        valCents,
        haircut,
        fsvCents,
        legalStatus,
        b.mpsrRegNo?.trim() || null,
        b.expiryDate || null,
        b.insurancePolicy?.trim() || null,
        b.insuranceExpiryDate || null,
        b.location?.trim() || null,
        b.notes?.trim() || null,
        now
      );

      db.prepare(
        `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
         VALUES (?, ?, 'REGISTERED', NULL, ?, ?, ?, ?)`
      ).run(
        newId('cevt'),
        id,
        `OMV KES ${Number(b.valuationKes || 0).toLocaleString()} · FSV KES ${Math.round(fsvCents / 100).toLocaleString()} · ${legalStatus}`,
        b.notes?.trim() || `Registered ${category} collateral (${b.identifierOrSerial}).`,
        req.auth!.fullName,
        now
      );

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', ?, 'COLLATERAL_REGISTERED', 'ASSET_COLLATERAL', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        id,
        req.auth!.userId,
        req.auth!.role,
        b.smeId,
        id,
        JSON.stringify({ smeId: b.smeId, facilityId: b.facilityId || null, title: b.title.trim(), identifierOrSerial: b.identifierOrSerial.trim(), category, valCents, fsvCents, haircutPct: haircut, legalStatus, mpsrRegNo: b.mpsrRegNo }),
        'Collateral asset registered',
        now
      );
      return db.prepare(`${COLLATERAL_SELECT} WHERE a.id=?`).get(id);
    });

    if (!asset) return void res.status(409).json({ error: 'This collateral identifier already belongs to an unreleased security.' });
    res.status(201).json({ asset });
  }
);

creditRouter.patch(
  '/assets/:id',
  requirePortal('ADMIN'),
  requireSubmodule('assets:registry', 'assets:compliance', 'assets:coverage'),
  requireCapability('canEdit'),
  (req, res) => {
    const assetId = String(req.params.id);
    const b = req.body as {
      facilityId?: string | null;
      pledgeableLegalStatus?: 'PLEDGEABLE_PERFECTED' | 'LEGAL_REVIEW_PENDING' | 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT';
      mpsrRegNo?: string;
      counterpartyOrIssuer?: string;
      expiryDate?: string;
      insurancePolicy?: string;
      insuranceExpiryDate?: string;
      location?: string;
      notes?: string;
      haircutPct?: number;
      status?: 'ACTIVE' | 'ENFORCEMENT';
    };
    if (b.haircutPct !== undefined && (typeof b.haircutPct !== 'number' || !Number.isFinite(b.haircutPct) || b.haircutPct < 0 || b.haircutPct > 100)) {
      res.status(400).json({ error: 'haircutPct must be between 0 and 100' });
      return;
    }
    if (b.status !== undefined && !['ACTIVE', 'ENFORCEMENT'].includes(b.status)) {
      res.status(400).json({ error: "status must be 'ACTIVE' or 'ENFORCEMENT'" });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Collateral asset not found' });
      return;
    }
    if (existing.status === 'RELEASED') {
      res.status(400).json({ error: 'Released collateral assets cannot be modified.' });
      return;
    }

    const now = nowNairobiISO();
    if (!validCollateralDate(b.expiryDate) || !validCollateralDate(b.insuranceExpiryDate)) {
      res.status(400).json({ error: 'Enter a valid calendar expiry date.' });
      return;
    }
    const nextFacilityId = b.facilityId !== undefined ? b.facilityId || null : existing.facility_id;
    if (existing.facility_id && nextFacilityId !== existing.facility_id) {
      const prior = db.prepare('SELECT outstanding_principal_cents, accrued_interest_fees_cents FROM facilities WHERE id=?').get(existing.facility_id);
      if (Number(prior?.outstanding_principal_cents || 0) > 0 || Number(prior?.accrued_interest_fees_cents || 0) > 0) {
        res.status(409).json({ error: 'Use the controlled release workflow before removing security from an outstanding facility.' });
        return;
      }
    }
    if (nextFacilityId) {
      const fac = db.prepare(`SELECT id, obligor_type, obligor_id FROM facilities WHERE id = ?`).get(nextFacilityId) as
        | { id: string; obligor_type: string; obligor_id: string }
        | undefined;
      if (!fac) {
        res.status(404).json({ error: 'Linked facility not found' });
        return;
      }
      if (fac.obligor_type !== 'SME' || fac.obligor_id !== existing.sme_id) {
        res.status(400).json({ error: 'Linked facility does not belong to this asset obligor' });
        return;
      }
    }
    const nextLegalStatus = b.pledgeableLegalStatus || existing.pledgeable_legal_status;
    if (existing.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED' && nextLegalStatus !== existing.pledgeable_legal_status && !b.notes?.trim()) {
      res.status(400).json({ error: 'Document the reason for the change in perfected security.' });
      return;
    }
    const nextMpsr = b.mpsrRegNo !== undefined ? b.mpsrRegNo.trim() || null : existing.mpsr_reg_no;
    const legalErr = validateCollateralPerfection(existing.asset_category, nextLegalStatus, nextMpsr);
    if (legalErr) {
      res.status(400).json({ error: legalErr });
      return;
    }
    const nextHaircut =
      b.haircutPct !== undefined
        ? Number(b.haircutPct)
        : nextLegalStatus === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
          ? 100
          : existing.haircut_pct === 100 && nextLegalStatus !== 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
            ? defaultHaircutFor(existing.asset_category, nextLegalStatus)
            : Number(existing.haircut_pct ?? 25);
    const nextFsv = computeFsvCents(Number(existing.valuation_cents || 0), nextHaircut, nextLegalStatus);
    const nextIssuer = b.counterpartyOrIssuer !== undefined ? b.counterpartyOrIssuer.trim() || null : existing.counterparty_or_issuer;
    const nextExpiry = b.expiryDate !== undefined ? b.expiryDate || null : existing.expiry_date;
    const nextInsPolicy = b.insurancePolicy !== undefined ? b.insurancePolicy.trim() || null : existing.insurance_policy;
    const nextInsExpiry = b.insuranceExpiryDate !== undefined ? b.insuranceExpiryDate || null : existing.insurance_expiry_date;
    if ((b.insurancePolicy !== undefined || b.insuranceExpiryDate !== undefined) && Boolean(nextInsPolicy) !== Boolean(nextInsExpiry)) {
      res.status(400).json({ error: 'Record both policy number and insurance expiry, or clear both to record missing cover.' });
      return;
    }
    const nextLocation = b.location !== undefined ? b.location.trim() || null : existing.location;
    const nextNotes = b.notes !== undefined ? b.notes.trim() || null : existing.notes;
    const nextStatus = b.status || existing.status;

    runInTx(db, () => {
      db.prepare(
        `UPDATE assets_collateral
         SET facility_id = ?, pledgeable_legal_status = ?, haircut_pct = ?, fsv_cents = ?,
             mpsr_reg_no = ?, counterparty_or_issuer = ?, expiry_date = ?,
             insurance_policy = ?, insurance_expiry_date = ?, location = ?, notes = ?, status = ?
         WHERE id = ?`
      ).run(
        nextFacilityId,
        nextLegalStatus,
        nextHaircut,
        nextFsv,
        nextMpsr,
        nextIssuer,
        nextExpiry,
        nextInsPolicy,
        nextInsExpiry,
        nextLocation,
        nextNotes,
        nextStatus,
        assetId
      );

      // Record granular collateral event
      if (nextLegalStatus !== existing.pledgeable_legal_status || nextMpsr !== existing.mpsr_reg_no) {
        db.prepare(
          `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
           VALUES (?, ?, 'LEGAL_PERFECTION', ?, ?, ?, ?, ?)`
        ).run(
          newId('cevt'),
          assetId,
          `${existing.pledgeable_legal_status}${existing.mpsr_reg_no ? ` (${existing.mpsr_reg_no})` : ''}`,
          `${nextLegalStatus}${nextMpsr ? ` (${nextMpsr})` : ''}`,
          nextNotes || 'Updated legal perfection / MPSR registration details.',
          req.auth!.fullName,
          now
        );
      }
      if (nextInsPolicy !== existing.insurance_policy || nextInsExpiry !== existing.insurance_expiry_date || nextExpiry !== existing.expiry_date) {
        db.prepare(
          `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
           VALUES (?, ?, 'INSURANCE_UPDATE', ?, ?, ?, ?, ?)`
        ).run(
          newId('cevt'),
          assetId,
          `${existing.insurance_policy || 'None'} (Exp: ${existing.insurance_expiry_date || 'N/A'})`,
          `${nextInsPolicy || 'None'} (Exp: ${nextInsExpiry || 'N/A'})`,
          nextNotes || 'Updated insurance cover / renewal expiry.',
          req.auth!.fullName,
          now
        );
      }
      if (nextFacilityId !== existing.facility_id) {
        db.prepare(
          `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
           VALUES (?, ?, 'FACILITY_LINK', ?, ?, ?, ?, ?)`
        ).run(
          newId('cevt'),
          assetId,
          existing.facility_id || 'Unlinked',
          nextFacilityId || 'Unlinked',
          nextNotes || 'Updated linked credit facility security assignment.',
          req.auth!.fullName,
          now
        );
      }

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', ?, 'COLLATERAL_UPDATED', 'ASSET_COLLATERAL', ?, ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        assetId,
        req.auth!.userId,
        req.auth!.role,
        existing.sme_id,
        assetId,
        JSON.stringify({ legalStatus: existing.pledgeable_legal_status, mpsr: existing.mpsr_reg_no, facilityId: existing.facility_id, insurancePolicy: existing.insurance_policy, insuranceExpiry: existing.insurance_expiry_date, expiry: existing.expiry_date }),
        JSON.stringify({ legalStatus: nextLegalStatus, mpsr: nextMpsr, facilityId: nextFacilityId, fsvCents: nextFsv, insurancePolicy: nextInsPolicy, insuranceExpiry: nextInsExpiry, expiry: nextExpiry }),
        nextNotes || 'Collateral updated',
        now
      );
    });

    res.json({ asset: db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) });
  }
);

creditRouter.post(
  '/assets/:id/revalue',
  requirePortal('ADMIN'),
  requireSubmodule('assets:registry', 'assets:coverage'),
  requireCapability('canEdit'),
  (req, res) => {
    const assetId = String(req.params.id);
    const { valuationKes, haircutPct, valuerName, notes } = req.body as {
      valuationKes: number;
      haircutPct?: number;
      valuerName?: string;
      notes?: string;
    };
    if (typeof valuationKes !== 'number' || !(valuationKes > 0) || !Number.isSafeInteger(kesToCents(valuationKes)) || valuationKes !== kesToCents(valuationKes) / 100) {
      res.status(400).json({ error: 'Positive finite valuationKes is required' });
      return;
    }
    if (haircutPct !== undefined && (typeof haircutPct !== 'number' || !Number.isFinite(haircutPct) || haircutPct < 0 || haircutPct > 100)) {
      res.status(400).json({ error: 'haircutPct must be between 0 and 100' });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Collateral asset not found' });
      return;
    }
    if (existing.status === 'RELEASED') {
      res.status(400).json({ error: 'Released collateral assets cannot be revalued.' });
      return;
    }

    const now = nowNairobiISO();
    if (!valuerName?.trim()) return void res.status(400).json({ error: 'Enter the valuer who supplied this appraisal.' });
    const nextVal = kesToCents(valuationKes);
    const nextHaircut = haircutPct !== undefined ? Number(haircutPct) : Number(existing.haircut_pct ?? 25);
    const nextFsv = computeFsvCents(nextVal, nextHaircut, existing.pledgeable_legal_status);

    runInTx(db, () => {
      db.prepare(`UPDATE assets_collateral SET valuation_cents = ?, haircut_pct = ?, fsv_cents = ? WHERE id = ?`).run(
        nextVal,
        nextHaircut,
        nextFsv,
        assetId
      );

      const detail = `${valuerName ? `Valuer: ${valuerName} · ` : ''}${notes?.trim() || 'Independent collateral revaluation logged.'}`;
      db.prepare(
        `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
         VALUES (?, ?, 'REVALUATION', ?, ?, ?, ?, ?)`
      ).run(
        newId('cevt'),
        assetId,
        `OMV KES ${Math.round(Number(existing.valuation_cents) / 100).toLocaleString()} (FSV KES ${Math.round(Number(existing.fsv_cents || 0) / 100).toLocaleString()})`,
        `OMV KES ${Math.round(nextVal / 100).toLocaleString()} (FSV KES ${Math.round(nextFsv / 100).toLocaleString()}, ${nextHaircut}% haircut)`,
        detail,
        req.auth!.fullName,
        now
      );

      logCreditAudit(db, req, {
        correlationId: assetId,
        smeId: existing.sme_id,
        action: 'COLLATERAL_REVALUED',
        entityType: 'ASSET_COLLATERAL',
        entityId: assetId,
        before: { valuationCents: existing.valuation_cents, fsvCents: existing.fsv_cents, haircutPct: existing.haircut_pct },
        after: { valuationCents: nextVal, fsvCents: nextFsv, haircutPct: nextHaircut },
        reason: detail,
      });
    });

    res.json({ asset: db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) });
  }
);

creditRouter.post(
  '/assets/:id/inspect',
  requirePortal('ADMIN'),
  requireSubmodule('assets:registry', 'assets:compliance'),
  requireCapability('canEdit'),
  (req, res) => {
    const assetId = String(req.params.id);
    const { inspectionStatus, location, notes } = req.body as {
      inspectionStatus: 'VERIFIED' | 'DEFICIENT';
      location?: string;
      notes: string;
    };
    if (!['VERIFIED', 'DEFICIENT'].includes(inspectionStatus)) {
      res.status(400).json({ error: "inspectionStatus must be 'VERIFIED' or 'DEFICIENT'" });
      return;
    }
    if (!notes?.trim()) {
      res.status(400).json({ error: 'Inspection notes are required' });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Collateral asset not found' });
      return;
    }
    if (existing.status === 'RELEASED') {
      res.status(400).json({ error: 'Released collateral assets cannot be inspected.' });
      return;
    }
    const now = nowNairobiISO();
    const today = todayNairobiISO();
    const nextStatus = inspectionStatus || 'VERIFIED';

    runInTx(db, () => {
      db.prepare(
        `UPDATE assets_collateral SET inspection_status = ?, last_inspected_at = ?, location = COALESCE(?, location) WHERE id = ?`
      ).run(nextStatus, today, location?.trim() || null, assetId);

      db.prepare(
        `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
         VALUES (?, ?, 'INSPECTION', ?, ?, ?, ?, ?)`
      ).run(newId('cevt'), assetId, existing.inspection_status, nextStatus, notes.trim(), req.auth!.fullName, now);

      logCreditAudit(db, req, {
        correlationId: assetId,
        smeId: existing.sme_id,
        action: 'COLLATERAL_INSPECTED',
        entityType: 'ASSET_COLLATERAL',
        entityId: assetId,
        before: { inspectionStatus: existing.inspection_status, location: existing.location, inspectedAt: existing.last_inspected_at },
        after: { inspectionStatus: nextStatus, location: location?.trim() || existing.location, inspectedAt: today },
        reason: notes.trim(),
      });
    });

    res.json({ asset: db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) });
  }
);

creditRouter.post(
  '/assets/:id/release',
  requirePortal('ADMIN'),
  requireSubmodule('assets:registry', 'assets:compliance'),
  requireCapability('canEdit'),
  (req, res) => {
    const assetId = String(req.params.id);
    const { reason, forceOverride } = (req.body || {}) as { reason?: string; forceOverride?: boolean };
    if (!reason?.trim() || (forceOverride !== undefined && typeof forceOverride !== 'boolean')) return void res.status(400).json({ error: 'A discharge reason and valid override selection are required.' });
    if (forceOverride && !hasCapability(req.auth!.access, 'canApprove')) {
      res.status(403).json({ error: "Role capability denied: 'canApprove' permission is required for Committee Override release." });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Collateral asset not found' });
      return;
    }
    if (existing.status === 'RELEASED') {
      res.status(400).json({ error: 'Collateral asset has already been released.' });
      return;
    }

    let outstandingCents = 0;
    if (existing.facility_id) {
      const fac = db.prepare(`SELECT facility_no, outstanding_principal_cents, accrued_interest_fees_cents FROM facilities WHERE id = ?`).get(existing.facility_id) as
        | { facility_no: string; outstanding_principal_cents: number; accrued_interest_fees_cents: number }
        | undefined;
      if (!fac) return void res.status(409).json({ error: 'The linked facility could not be verified.' });
      outstandingCents = Number(fac.outstanding_principal_cents) + Number(fac.accrued_interest_fees_cents || 0);
      if (outstandingCents > 0 && !forceOverride) {
        res.status(400).json({
          error: `Cannot release collateral while linked facility ${fac.facility_no} still has KES ${(outstandingCents / 100).toLocaleString()} outstanding. Enable Credit Committee Override to discharge early.`,
        });
        return;
      }
    }

    const now = nowNairobiISO();
    const dischargeReason = reason.trim();
    runInTx(db, () => {
      db.prepare(`UPDATE assets_collateral SET status = 'RELEASED', released_at = ? WHERE id = ?`).run(now, assetId);

      db.prepare(
        `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
         VALUES (?, ?, 'RELEASED', ?, 'RELEASED', ?, ?, ?)`
      ).run(newId('cevt'), assetId, existing.status, dischargeReason, req.auth!.fullName, now);

      logCreditAudit(db, req, {
        correlationId: assetId, smeId: existing.sme_id, action: 'COLLATERAL_RELEASED', entityType: 'ASSET_COLLATERAL', entityId: assetId,
        before: { status: existing.status, facilityId: existing.facility_id, outstandingCents },
        after: { status: 'RELEASED', forceOverride: forceOverride === true, releasedAt: now }, reason: dischargeReason,
      });
    });

    res.json({ asset: db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) });
  }
);

creditRouter.get(
  '/assets/:id/documents/:docId/file',
  requirePortal('ADMIN'),
  requireSubmodule('assets:registry', 'assets:compliance', 'kyc:documents', 'operations:approvals'),
  (req, res) => {
    const doc = getDb().prepare(`SELECT f.content, f.sha256, d.file_name FROM collateral_document_files f
      JOIN documents d ON d.id=f.document_id WHERE d.subject_type='COLLATERAL' AND d.subject_id=? AND d.id=?`)
      .get(String(req.params.id), String(req.params.docId)) as { content: Uint8Array; sha256: string; file_name: string } | undefined;
    if (!doc) {
      res.status(404).json({ error: 'No stored evidence file for this document and asset.' });
      return;
    }
    res.set('Cache-Control','no-store');
    res.json({ fileName: doc.file_name, fileBase64: Buffer.from(doc.content).toString('base64'), sha256: doc.sha256 });
  }
);

creditRouter.post(
  '/assets/:id/documents',
  requirePortal('ADMIN'),
  requireSubmodule('assets:registry', 'assets:compliance'),
  requireCapability('canEdit'),
  (req, res) => {
    const assetId = String(req.params.id);
    const { docType, title, fileName, expiryDate, fileBase64 } = req.body as {
      fileBase64?: string;
      docType: string;
      title: string;
      fileName: string;
      expiryDate?: string;
    };
    if (!validCollateralDate(expiryDate)) {
      res.status(400).json({ error: 'Enter a valid document expiry date.' });
      return;
    }
    let bytes: Buffer | null = null;
    if (fileBase64 !== undefined) {
      if (typeof fileBase64 !== 'string' || !fileBase64.length || fileBase64.length > 4 * Math.ceil(MAX_RISK_DOC_BYTES / 3)) {
        res.status(400).json({ error: 'Select a non-empty file up to 12 MB.' });
        return;
      }
      bytes = Buffer.from(fileBase64, 'base64');
      if (bytes.length === 0 || bytes.length > MAX_RISK_DOC_BYTES || bytes.toString('base64') !== fileBase64) {
        res.status(400).json({ error: 'Invalid evidence file encoding.' });
        return;
      }
    }
    if (!title?.trim() || !fileName?.trim()) {
      res.status(400).json({ error: 'title and fileName are required' });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT id, sme_id, status FROM assets_collateral WHERE id = ?`).get(assetId) as { id: string; sme_id: string; status: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Collateral asset not found' });
      return;
    }
    const now = nowNairobiISO();
    if (existing.status === 'RELEASED') {
      res.status(409).json({ error: 'Released collateral records cannot be amended.' });
      return;
    }
    const docId = newId('doc');
    const sha256 = bytes ? crypto.createHash('sha256').update(bytes).digest('hex') : null;
    runInTx(db, () => {
      db.prepare(
        `INSERT INTO documents (id, subject_type, subject_id, doc_type, title, file_name, status, verified_by, expiry_date, version, uploaded_by, created_at)
         VALUES (?, 'COLLATERAL', ?, ?, ?, ?, 'PENDING', NULL, ?, 1, ?, ?)`
      ).run(docId, assetId, docType || 'VALUATION_REPORT', title.trim(), fileName.trim(), expiryDate || null, req.auth!.userId, now);
      if (bytes) db.prepare('INSERT INTO collateral_document_files (document_id, sha256, content) VALUES (?, ?, ?)').run(docId, sha256, bytes);

      db.prepare(
        `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
         VALUES (?, ?, 'DOCUMENT_ADDED', NULL, ?, ?, ?, ?)`
      ).run(newId('cevt'), assetId, `${docType || 'VALUATION_REPORT'}: ${fileName.trim()}`, `Attached "${title.trim()}" to collateral dossier.`, req.auth!.fullName, now);

      logCreditAudit(db, req, {
        correlationId: docId,
        smeId: existing.sme_id,
        action: 'COLLATERAL_DOCUMENT_ADDED',
        entityType: 'ASSET_COLLATERAL',
        entityId: assetId,
        after: { docId, docType: docType || 'VALUATION_REPORT', fileName: fileName.trim(), sha256, byteLength: bytes?.length || 0 },
        reason: `Attached "${title.trim()}" to collateral dossier.`,
      });
    });

    res.status(201).json({ document: db.prepare(`SELECT * FROM documents WHERE id = ?`).get(docId) });
  }
);
