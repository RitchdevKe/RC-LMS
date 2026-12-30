import type { DatabaseSync } from 'node:sqlite';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from '../domain/uploadLimit.js';
import { compressUpload } from '../domain/compressUpload.js';
import { payrollBills,payrollCeiling } from '../domain/payrollBilling.js';
import { payrollRateBps } from '../domain/advanceFee.js';
import { applicationTerms, companyLoanTerms, isCompanyLoan, LOAN_TERMS, readLoanTerms } from '../domain/loanTerms.js';
import { OPEN_LOAN_DEMAND } from '../domain/loanDemand.js';
import { isSubmoduleAllowed } from '../domain/rbac.js';
import { applicationProduct, createError, deleteBlocker, familyProduct, FAMILY_RULES, makeStandard, NO_MINIMUM, productLoanCount, termsError, type ProductChanges } from '../domain/products.js';
import {salaryStatement} from '../domain/salaryStatement.js';
import {statement as loanStatement} from '../domain/loanStatement.js';
import {companyDetails,facilityAccounts} from '../domain/loanAccounts.js';
import { dueMonth, productError } from '../domain/borrowerProducts.js';
import { loanPlan, moveRepaymentDay, restartPlan } from '../domain/instalments.js';
import { feesNotTaken, feesTaken, hasPayoutFees, payoutFeeCredits, payoutFees } from '../domain/loanFees.js';
import { closedPeriodError, firstDueOf, maturityOf, pastDateError, REPAYMENT_DAY_RULE, validRepaymentDay } from '../domain/loanDates.js';
import { confirmedNetPayroll, payrollCapacity, withPayrollCapacity } from '../domain/employerLimits.js';
import { companyClient, clientOwner, ownsClientRecord } from '../domain/clientOwner.js';
import { queuedReview, startPageReviews } from '../domain/pageReviewQueue.js';
import { approvalControl, gateDecision } from '../domain/approvalControls.js';
import { safeUploadName } from '../domain/uploadNames.js';
import { reviewDocument, readPdfStatement } from '../domain/documentReview.js';
import { explainCredit } from '../domain/creditExplanation.js';
import { COLLATERAL_SELECT, computeFsvCents, defaultHaircutFor, effectiveFsvCents, hasUnreleasedCollateral, validCollateralDate } from '../domain/collateral.js';
import { facilityStatement, matchFacilityStatement } from '../domain/drawdownSettlement.js';
import { ADVANCE_REMAINING_CENTS_SQL, ADVANCE_REMITTANCE_EVIDENCE_SQL } from '../domain/payrollEngine.js';
import { autoPayoutRef, bankLineForPayout, findOutboundEvidence, matchOutboundEvidence, selfImportedEvidence } from '../domain/outboundEvidence.js';
import { approvalAccess } from '../middleware/approvalAccess.js';
import { recordFacilityWriteOff } from './recordFacilityWriteOff.js';
import { Router, type Request, type Response } from 'express';
import { getConfigNumber } from '../domain/salaryAdvance.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canSettleStk, resolveDarajaConfig } from '../domain/mpesaStk.js';
import { resolveC2bConfig } from '../domain/mpesaDaraja.js';
import { completeDrawdownRequest } from './facilityRequests.js';
import { allowsDemoData, getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { hasCapability } from '../domain/rbac.js';
import { addCalendarDaysISO, formatKes, kesToCents, nowNairobiISO, todayNairobiISO } from '../domain/money.js';
import { postJournal } from '../domain/ledgerEngine.js';
import { accrueCommissionForDisbursement } from '../domain/affiliateEngine.js';
import {
  AlternativeDataInputs,
  evaluateCreditScorecardV1,
  isScorecardApplicable,
  SCORECARD_EXEMPT_REASON,
} from '../domain/creditScoringEngine.js';
import { parseStatementCsv } from '../domain/statementParser.js';

const MAX_RISK_DOC_BYTES = MAX_UPLOAD_BYTES;
// Risk documents: the stored type comes from the file name, never from the uploader, and only
// PDFs and images are ever shown inline. Anything else downloads, so an uploaded page cannot run.
const RISK_DOC_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf', '.csv': 'text/csv', '.txt': 'text/plain', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const INLINE_RISK_DOC_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg']);
// Underwriting evidence and scores can change only while the application is still open.
const OPEN_APPLICATION_STATUSES = ['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'];
const closedApplication = (status: string) => !OPEN_APPLICATION_STATUSES.includes(status);
const optionalText = (v: unknown, max: number) => v === undefined || v === null || (typeof v === 'string' && v.length <= max);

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
           (SELECT COUNT(*) FROM facilities f WHERE f.product_id = p.id AND f.status IN ('ACTIVE','OVERDUE','RESTRUCTURED')) AS active_facility_count,
           (SELECT COALESCE(SUM(f.outstanding_principal_cents), 0) FROM facilities f WHERE f.product_id = p.id AND f.status IN ('ACTIVE','OVERDUE','RESTRUCTURED')) AS active_exposure_cents
         FROM products p
         ORDER BY p.family, p.is_default DESC, p.name`
      )
      .all()
      .map((p) => (isAdmin ? { ...p, loan_count: productLoanCount(db, p), delete_blocker: deleteBlocker(db, p) } : p));

    if (!isAdmin) {
      // Portals offer every active product Main registers, standard first, without other borrowers' exposure.
      // Payroll and salary advance terms always follow the standard product.
      const catalogue = db.prepare(`SELECT p.* FROM products p
        WHERE p.id = (SELECT v.id FROM products v WHERE v.family=p.family ORDER BY v.is_default DESC,v.version DESC,v.id LIMIT 1)
          OR (p.family IN ('WORKING_CAPITAL','INDIVIDUAL_LOAN') AND p.status='ACTIVE')
        ORDER BY p.family,p.is_default DESC,p.name`).all();
      const a=req.auth!;
      const allowed=catalogue.filter(p=>{
        if(a.portal==='CLIENT'&&!companyClient(a))return p.family==='INDIVIDUAL_LOAN';
        if(a.portal==='CLIENT')return p.family==='WORKING_CAPITAL'&&!productError(db,'SME',a.smeId||'',String(p.family));
        const s=db.prepare('SELECT payroll_financing_enabled,salary_advance_enabled FROM smes WHERE id=?').get(a.smeId||'');
        return (p.family==='PAYROLL_FINANCING'&&s?.payroll_financing_enabled)||(p.family==='SALARY_ADVANCE'&&s?.salary_advance_enabled);
      });
      res.json({ products: a.portal==='CLIENT'&&companyClient(a) ? allowed.map(p=>({...p,...companyLoanTerms(db,a.smeId||'',p)})) : allowed });
      return;
    }

    const pricingHistory = db
      .prepare(
        `SELECT * FROM audit_events WHERE action IN ('PRODUCT_PRICING_VERSIONED','PRODUCT_REGISTERED','PRODUCT_DELETED') ORDER BY created_at DESC LIMIT 20`
      )
      .all();
    const pricingRequests = db
      .prepare(
        `SELECT r.*, COALESCE(p.code, json_extract(r.changes_json,'$.code')) AS product_code,
           COALESCE(p.name, json_extract(r.changes_json,'$.name')) AS product_name FROM product_pricing_requests r
         LEFT JOIN products p ON p.id = r.product_id
         WHERE r.status = 'PENDING' OR r.created_at >= datetime('now', '-90 days')
         ORDER BY CASE r.status WHEN 'PENDING' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 50`
      )
      .all();
    const smes = db
      .prepare(`SELECT id, legal_name, registration_number, kra_pin, county, primary_contact_name FROM smes ORDER BY legal_name ASC`)
      .all();
    const individuals = db
      .prepare(`SELECT id, full_name, '****' || substr(national_id, -4) AS national_id, business_activity FROM individual_customers ORDER BY full_name ASC`)
      .all();
    res.json({ products, pricingHistory, pricingRequests, smes, individuals });
  }
);

function requestProductChange(req: Request, res: Response, product: { id: string; code: string; version: number }, changes: ProductChanges, before?: unknown) {
  const db = getDb();
  const reason = req.body?.reason;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500)
    return void res.status(400).json({ error: 'Give a reason of up to 500 characters for this change.' });
  // Four eyes: the change is recorded as a request; it takes effect only when it is approved.
  if (db.prepare("SELECT 1 FROM product_pricing_requests WHERE product_id = ? AND status = 'PENDING'").get(product.id))
    return void res.status(409).json({ error: 'This product already has a change waiting for approval.' });
  const requestId = newId('ppr');
  db.prepare(
    `INSERT INTO product_pricing_requests (id, product_id, product_version, changes_json, reason, status, requested_by, requested_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
  ).run(requestId, product.id, product.version, JSON.stringify(changes), reason.trim(), req.auth!.userId, req.auth!.fullName, nowNairobiISO());
  logCreditAudit(db, req, {
    correlationId: product.code,
    action: 'PRODUCT_PRICING_REQUESTED',
    entityType: 'PRODUCT',
    entityId: product.id,
    before,
    after: { requestId, ...changes },
    reason: reason.trim(),
  });
  res.status(202).json({ request: db.prepare('SELECT * FROM product_pricing_requests WHERE id = ?').get(requestId) });
}

const productTerms = (b: ProductChanges): ProductChanges => ({
  feeBps: b.feeBps, accessFeeBps: b.accessFeeBps, maintenanceFeeBps: b.maintenanceFeeBps, interestRateBps: b.interestRateBps,
  minAmountKes: b.minAmountKes, maxAmountKes: b.maxAmountKes, status: b.status,
  name: typeof b.name === 'string' ? b.name.trim() : b.name, structure: b.structure, isDefault: b.isDefault,
});

creditRouter.post(
  '/products',
  requirePortal('ADMIN'),
  requireSubmodule('credit:products'),
  requireCapability('canAdd'),
  (req, res) => {
    const b = (req.body || {}) as ProductChanges;
    const db = getDb();
    const changes: ProductChanges = { ...productTerms(b), action: 'CREATE', family: b.family,
      code: typeof b.code === 'string' ? b.code.trim().toUpperCase() : undefined };
    const issue = createError(db, changes);
    if (issue) return void res.status(400).json({ error: issue });
    if (db.prepare("SELECT 1 FROM product_pricing_requests WHERE status='PENDING' AND json_extract(changes_json,'$.code')=?").get(changes.code!))
      return void res.status(409).json({ error: `Product code ${changes.code} is already waiting for approval.` });
    requestProductChange(req, res, { id: newId('prd'), code: changes.code!, version: 0 }, changes);
  }
);

creditRouter.delete(
  '/products/:id',
  requirePortal('ADMIN'),
  requireSubmodule('credit:products'),
  requireCapability('canDelete'),
  (req, res) => {
    const db = getDb();
    const prod = db.prepare('SELECT * FROM products WHERE id = ?').get(String(req.params.id)) as Record<string, any> | undefined;
    if (!prod) return void res.status(404).json({ error: 'Product not found' });
    const blocker = deleteBlocker(db, prod);
    if (blocker) return void res.status(409).json({ error: blocker });
    requestProductChange(req, res, prod as { id: string; code: string; version: number }, { action: 'DELETE', code: prod.code, name: prod.name });
  }
);

creditRouter.patch(
  '/products/:id/pricing',
  requirePortal('ADMIN'),
  requireSubmodule('credit:products'),
  requireCapability('canEdit'),
  (req, res) => {
    const db = getDb();
    const prod = db.prepare('SELECT * FROM products WHERE id = ?').get(String(req.params.id)) as Record<string, any> | undefined;
    if (!prod) return void res.status(404).json({ error: 'Product not found' });
    const changes = productTerms((req.body || {}) as ProductChanges);
    const issue = termsError(prod.family, changes, prod);
    if (issue) return void res.status(400).json({ error: issue });
    if (changes.isDefault === false && prod.is_default)
      return void res.status(400).json({ error: 'Make another product of this loan type the standard one instead.' });
    requestProductChange(req, res, prod as { id: string; code: string; version: number }, changes,
      { version: prod.version, feeBps: prod.fee_bps, interestRateMonthlyBps: prod.interest_rate_bps, status: prod.status, name: prod.name });
  }
);

creditRouter.post(
  '/products/pricing-requests/:requestId/decide',
  requirePortal('ADMIN'),
  requireSubmodule('credit:products'),
  requireCapability('canApprove'),
  (req, res) => {
    const { decision, note } = req.body as { decision?: string; note?: string };
    if (!['APPROVE', 'REJECT'].includes(String(decision)) || !optionalText(note, 500)) {
      res.status(400).json({ error: "decision must be 'APPROVE' or 'REJECT'; note up to 500 characters" });
      return;
    }
    const db = getDb();
    return runInTx(db, () => {
      const request = db.prepare(`SELECT * FROM product_pricing_requests WHERE id = ?`).get(String(req.params.requestId)) as
        | { id: string; product_id: string; product_version: number; changes_json: string; reason: string; status: string; requested_by: string }
        | undefined;
      if (!request || request.status !== 'PENDING') {
        res.status(404).json({ error: 'No pending pricing request with this id.' });
        return;
      }
      const prodId = request.product_id;
      const prod = db.prepare(`SELECT * FROM products WHERE id = ?`).get(prodId) as
        | { id: string; code: string; family: string; version: number; fee_bps: number; access_fee_bps: number; maintenance_fee_bps: number;
            interest_rate_bps: number; min_amount_cents: number; max_amount_cents: number; status: string; name: string }
        | undefined;
      const now = nowNairobiISO();
      const close = (status: 'APPROVED' | 'REJECTED' | 'WITHDRAWN', why: string | null) =>
        db.prepare(`UPDATE product_pricing_requests SET status = ?, decided_by = ?, decided_by_name = ?, decision_note = ?, decided_at = ? WHERE id = ?`)
          .run(status, req.auth!.userId, req.auth!.fullName, why, now, request.id);
      const changes = JSON.parse(request.changes_json) as ProductChanges;
      // Rejecting is always possible; approving rechecks what may have changed since the request.
      const stale = changes.action === 'CREATE' ? createError(db, changes)
        : !prod || prod.version !== request.product_version ? 'The product changed after this request was made. Ask for a fresh request.'
        : changes.action === 'DELETE' ? deleteBlocker(db, prod) : null;
      if (stale && (decision === 'APPROVE' || (!prod && changes.action !== 'CREATE'))) {
        close('WITHDRAWN', stale);
        res.status(409).json({ error: stale });
        return;
      }
      const gate = gateDecision(db, 'PRODUCT_PRICING', request.id, req.auth!, request.requested_by, decision as 'APPROVE' | 'REJECT', request.changes_json);
      if ('respond' in gate) {
        res.status(gate.respond.status).json(gate.respond.body);
        return;
      }
      gate.proceed();
      if (decision === 'REJECT') {
        close('REJECTED', note?.trim() || null);
        logCreditAudit(db, req, { correlationId: prod?.code ?? changes.code!, action: 'PRODUCT_PRICING_REJECTED', entityType: 'PRODUCT', entityId: prodId,
          after: { requestId: request.id }, reason: note?.trim() || 'Product change rejected' });
        res.json({ request: db.prepare(`SELECT * FROM product_pricing_requests WHERE id = ?`).get(request.id) });
        return;
      }
      const approvedBy = `${request.reason.trim()} (requested by ${request.requested_by}, approved by ${req.auth!.userId})`;
      const finished = () => db.prepare('SELECT * FROM product_pricing_requests WHERE id = ?').get(request.id);
      if (changes.action === 'CREATE') {
        const family = changes.family!;
        db.prepare(`INSERT INTO products (id, code, family, name, version, audience, structure, min_amount_cents, max_amount_cents,
          fee_bps, access_fee_bps, maintenance_fee_bps, interest_rate_bps, interest_period, rules_json, status)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'MONTHLY', ?, ?)`)
          .run(prodId, changes.code!, family, changes.name!, FAMILY_RULES[family].audience, changes.structure!,
            kesToCents(changes.minAmountKes ?? 1), kesToCents(changes.maxAmountKes!), changes.feeBps ?? 0, changes.accessFeeBps ?? 0,
            changes.maintenanceFeeBps ?? 0, changes.interestRateBps!, JSON.stringify(FAMILY_RULES[family].rules), changes.status ?? 'ACTIVE');
        if (changes.isDefault) makeStandard(db, prodId, family);
        if (family === 'SALARY_ADVANCE') db.prepare("UPDATE config_register SET value = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE key = 'SA_PROCESSING_FEE_BPS'")
          .run(String(changes.feeBps ?? 0), req.auth!.userId, now);
        close('APPROVED', note?.trim() || null);
        logCreditAudit(db, req, { correlationId: changes.code!, action: 'PRODUCT_REGISTERED', entityType: 'PRODUCT', entityId: prodId, after: changes, reason: approvedBy });
        return void res.json({ product: db.prepare('SELECT * FROM products WHERE id = ?').get(prodId), request: finished() });
      }
      if (!prod) return void res.status(404).json({ error: 'Product not found' });
      if (changes.action === 'DELETE') {
        db.prepare('DELETE FROM products WHERE id = ?').run(prodId);
        close('APPROVED', note?.trim() || null);
        logCreditAudit(db, req, { correlationId: prod.code, action: 'PRODUCT_DELETED', entityType: 'PRODUCT', entityId: prodId, before: prod, reason: approvedBy });
        return void res.json({ product: null, request: finished() });
      }
      const { feeBps, accessFeeBps, maintenanceFeeBps, interestRateBps, minAmountKes, maxAmountKes, status } = changes;
      const reason = request.reason;
      const nextMin = minAmountKes !== undefined ? kesToCents(minAmountKes) : prod.min_amount_cents;
      const nextMax = maxAmountKes !== undefined ? kesToCents(maxAmountKes) : prod.max_amount_cents;
      const nextStatus = status || prod.status;
      close('APPROVED', note?.trim() || null);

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
         name = COALESCE(?, name),
         structure = COALESCE(?, structure),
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
    changes.name ?? null,
    changes.structure ?? null,
    prodId
  );
  if (changes.isDefault) makeStandard(db, prodId, prod.family);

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
      ...(changes.name ? { name: prod.name } : {}),
    }),
    JSON.stringify({
      version: prod.version + 1,
      ...(changes.name ? { name: changes.name } : {}),
      ...(changes.structure ? { structure: changes.structure } : {}),
      ...(changes.isDefault ? { standard: true } : {}),
      feeBps: feeBps ?? prod.fee_bps,
      accessFeeBps: accessFeeBps ?? (prod.access_fee_bps ?? 0),
      maintenanceFeeBps: maintenanceFeeBps ?? (prod.maintenance_fee_bps ?? 0),
      interestRateMonthlyBps: interestRateBps ?? prod.interest_rate_bps,
      status: nextStatus,
    }),
    `${reason.trim()} (requested by ${request.requested_by}, approved by ${req.auth!.userId})`,
    now
  );
  res.json({ product: db.prepare(`SELECT * FROM products WHERE id = ?`).get(prodId), request: db.prepare(`SELECT * FROM product_pricing_requests WHERE id = ?`).get(request.id) });
    });
  }
);

creditRouter.get(
  '/applications',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('credit:applications', 'credit:affordability', 'credit:decisions'),
  (req, res) => {
    const db = getDb();
    if (req.auth!.portal === 'CLIENT') {
      const owner = clientOwner(req.auth!);
      const apps = db
        .prepare(`SELECT ca.*,(SELECT interest_rate_bps FROM application_submission_sources WHERE application_id=ca.id) submission_interest_bps FROM credit_applications ca WHERE borrower_type = ? AND borrower_id = ? ORDER BY created_at DESC`)
        .all(owner.type, owner.id).map(withTerms(db));
      res.json({ applications: apps });
      return;
    }
    if (req.auth!.portal === 'SME') {
      const apps = db
        .prepare(`SELECT * FROM credit_applications WHERE borrower_type = 'SME' AND borrower_id = ? ORDER BY created_at DESC`)
        .all(req.auth!.smeId || '').map(withTerms(db));
      res.json({ applications: apps });
      return;
    }
    const apps = db
      .prepare(
        `SELECT ca.*, CASE WHEN ca.product_family='PAYROLL_FINANCING' THEN COALESCE(pi.kind,'LIMIT') END payroll_kind,
           pl.facility_no AS payroll_limit_no, src.product_id AS submission_product_id, src.product_version AS submission_product_version,
           (SELECT name FROM products WHERE id = ca.product_id) AS product_name,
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
         LEFT JOIN payroll_application_intents pi ON pi.application_id=ca.id
         LEFT JOIN facilities pl ON pl.id=pi.limit_facility_id
         LEFT JOIN application_submission_sources src ON src.application_id=ca.id
         ORDER BY ca.created_at DESC`
      )
      .all().map(withTerms(db));
    const smes = db.prepare(`SELECT id, legal_name, trading_name, sector, is_isp_telecom, kyb_status,working_capital_enabled,payroll_financing_enabled,salary_advance_enabled FROM smes ORDER BY legal_name ASC`).all();
    const individuals = db
      .prepare(`SELECT id, full_name, business_activity, kyc_status FROM individual_customers ORDER BY full_name ASC`)
      .all();
    const limits=db.prepare(`SELECT f.id,f.facility_no,f.obligor_id,f.fee_bps,f.interest_rate_bps FROM facilities f
      WHERE f.product_family='PAYROLL_FINANCING' AND f.status='ACTIVE' AND f.obligor_type='SME'
        AND NOT EXISTS (SELECT 1 FROM payroll_application_intents i WHERE i.application_id=f.application_id AND i.kind='LOAN')`).all();
    const loanProducts=db.prepare("SELECT * FROM products WHERE family IN ('WORKING_CAPITAL','DIGITAL_INFRASTRUCTURE')").all();
    for(const s of smes) Object.assign(s,{
      loanTerms:Object.fromEntries(loanProducts.map(p=>[p.id,companyLoanTerms(db,String(s.id),p)])),
      payrollLimits:limits.filter(f=>f.obligor_id===s.id).map(f=>({...f,batch_rate_bps:payrollRateBps(db,String(s.id),Number(f.interest_rate_bps)),available:payrollCapacity(db,String(f.id)).available})),
      confirmedPayrollCents:s.payroll_financing_enabled?confirmedNetPayroll(db,String(s.id)).cents:0,
    });
    res.json({ applications: apps, smes, individuals });
  }
);

/** Company loans carry the interest and fees that apply to them. */
const withTerms = (db: ReturnType<typeof getDb>) => (app: Record<string, any>) => (isCompanyLoan(app as any) ? { ...app, terms: applicationTerms(db, app) } : app);

const SME_CREDIT_ROLES = new Set(['PRIMARY_OWNER', 'DIRECTOR', 'FINANCE_MANAGER']);
const CLIENT_CREDIT_ROLES = new Set(['INDIVIDUAL_BORROWER', 'PRIMARY_OWNER', 'CLIENT_ADMIN', 'DIRECTOR', 'FINANCE_MANAGER']);

creditRouter.post(
  '/applications',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('credit:applications'),
  requireCapability('canAdd'),
  (req, res) => {
    if (req.auth!.portal === 'SME' && !SME_CREDIT_ROLES.has(req.auth!.role))
      return void res.status(403).json({ error: 'Only the Primary Owner, a Director or the Finance Manager can apply for company credit.' });
    if (req.auth!.portal === 'CLIENT' && !CLIENT_CREDIT_ROLES.has(req.auth!.role))
      return void res.status(403).json({ error: 'Only the account owner, a client admin or the Finance Manager can apply for credit.' });
    const b = req.body as {
      productFamily: 'INDIVIDUAL_LOAN' | 'SALARY_ADVANCE' | 'PAYROLL_FINANCING' | 'WORKING_CAPITAL' | 'DIGITAL_INFRASTRUCTURE';
      productId?: string;
      productSubtype?: string;
      payrollPurpose?: 'LIMIT'|'LOAN';
      payrollLimitId?: string;
      structure?: 'TERM' | 'REVOLVING' | 'ADVANCE';
      borrowerType?: 'INDIVIDUAL' | 'SME';
      borrowerId?: string;
      requestedAmountKes: number;
      tenorDays?: number;
      tenorMonths?: number;
      purpose: string;
      drrKes?: number;
      mrrKes?: number;
      arrKes?: number;
      monthlyRevenueKes?: number;
      monthlyExpenseKes?: number;
      collateralSummary?: string;
      technicalNotes?: string;
    };

    const validFamilies = ['INDIVIDUAL_LOAN', 'SALARY_ADVANCE', 'PAYROLL_FINANCING', 'WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'];
    if (!b.productFamily || !validFamilies.includes(b.productFamily) || typeof b.purpose !== 'string' || !b.purpose.trim() || b.purpose.length > 1000) {
      res.status(400).json({ error: 'Valid productFamily, requestedAmountKes, and purpose are required' });
      return;
    }
    if (typeof b.requestedAmountKes !== 'number' || !Number.isFinite(b.requestedAmountKes) || b.requestedAmountKes <= 0) {
      res.status(400).json({ error: 'requestedAmountKes must be a positive number' });
      return;
    }
    if (!optionalText(b.productSubtype, 60) || !optionalText(b.collateralSummary, 4000) || !optionalText(b.technicalNotes, 4000) ||
        (b.borrowerId !== undefined && typeof b.borrowerId !== 'string')) {
      res.status(400).json({ error: 'productSubtype, collateralSummary, technicalNotes or borrowerId is not valid text' });
      return;
    }
    if (b.structure !== undefined && !['TERM', 'REVOLVING', 'ADVANCE'].includes(b.structure)) {
      res.status(400).json({ error: 'structure must be TERM, REVOLVING, or ADVANCE' });
      return;
    }
    if (b.tenorDays !== undefined && (typeof b.tenorDays !== 'number' || !Number.isInteger(b.tenorDays) || b.tenorDays < 1 || b.tenorDays > 3650)) {
      res.status(400).json({ error: 'tenorDays must be between 1 and 3650 days' });
      return;
    }
    const months = b.tenorMonths;
    const repaymentDay = req.body.repaymentDay as unknown;
    if (repaymentDay != null && !validRepaymentDay(repaymentDay)) return void res.status(400).json({ error: REPAYMENT_DAY_RULE });
    const asked = readLoanTerms(req.body);
    if (typeof asked === 'string') return void res.status(400).json({ error: asked });
    if (Object.keys(asked).length && req.auth!.portal !== 'ADMIN') return void res.status(403).json({ error: 'MKASH sets the interest and fees.' });
    if (months !== undefined) {
      if (typeof months !== 'number' || !Number.isInteger(months) || months < 1 || months > 120)
        return void res.status(400).json({ error: 'Choose a term of 1 to 120 months.' });
      if (b.productFamily === 'PAYROLL_FINANCING') return void res.status(400).json({ error: 'Payroll financing terms are set in days.' });
      b.tenorDays = months * 30;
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
    if (b.productId !== undefined && typeof b.productId !== 'string') return void res.status(400).json({ error: 'productId is not valid' });
    // Without a choice, the application is for the standard product of the loan type.
    const chosen = b.productId
      ? db.prepare('SELECT * FROM products WHERE id = ? AND family = ?').get(b.productId, b.productFamily) : familyProduct(db, b.productFamily);
    const product = chosen as { fee_bps:number; id: string; structure: string; version:number; name: string; status: string; min_amount_cents: number; max_amount_cents: number } | undefined;
    if (!product) {
      res.status(400).json({ error: 'No configured product matches this application' });
      return;
    }
    if(req.body.expectedVersion!=null&&req.body.expectedVersion!==product.version)
      return void res.status(409).json({error:'Pricing changed. Refresh the form to see the updated terms.'});
    if (product.status === 'PAUSED') {
      res.status(400).json({ error: `${product.name} is currently PAUSED and cannot accept new applications.` });
      return;
    }
    if (b.productId && !product.structure.split('_OR_').includes(b.structure || 'TERM'))
      return void res.status(400).json({ error: `${product.name} does not offer that repayment structure.` });
    const reqCents = kesToCents(b.requestedAmountKes);
    if (b.productFamily==='PAYROLL_FINANCING' && (!Number.isSafeInteger(reqCents) || reqCents<1 || reqCents/100!==b.requestedAmountKes))
      return void res.status(400).json({error:'Enter a positive loan amount with at most two decimal places.'});
    if (!Number.isSafeInteger(reqCents) || reqCents / 100 !== b.requestedAmountKes)
      return void res.status(400).json({ error: 'Enter an amount with at most two decimal places.' });
    // Product minimum sets the size of the line, not a minimum payroll draw. Company loans have no minimum.
    if (b.productFamily!=='PAYROLL_FINANCING' && !NO_MINIMUM.has(b.productFamily) && reqCents < product.min_amount_cents) {
      res.status(400).json({
        error: `Requested amount is below the minimum product limit of KES ${Math.round(product.min_amount_cents / 100).toLocaleString()}.`,
      });
      return;
    }
    if (product && reqCents > product.max_amount_cents) {
      res.status(400).json({
        error: `Requested amount exceeds maximum product limit of KES ${Math.round(product.max_amount_cents / 100).toLocaleString()}.`,
      });
      return;
    }

    if(req.auth!.portal==='ADMIN'&&!['INDIVIDUAL','SME','EMPLOYER','BOTH'].includes(String(b.borrowerType)))
      return void res.status(400).json({error:'Choose a borrower type.'});
    let borrowerType: 'INDIVIDUAL' | 'SME' = b.borrowerType === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'SME';
    let borrowerId = b.borrowerId || '';
    let borrowerName = '';

    if (req.auth!.portal === 'CLIENT' && !companyClient(req.auth!)) {
      borrowerType = 'INDIVIDUAL';
      borrowerId = req.auth!.individualId || '';
      const ind = db.prepare(`SELECT full_name FROM individual_customers WHERE id = ?`).get(borrowerId) as { full_name: string } | undefined;
      if (!ind) {
        res.status(404).json({ error: 'Individual customer profile not found' });
        return;
      }
      borrowerName = ind.full_name;
    } else if (req.auth!.portal === 'SME' || companyClient(req.auth!)) {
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

    if(req.auth!.portal==='ADMIN'&&borrowerType==='SME'&&req.body.expectedVersion!=null){
      const company=db.prepare('SELECT * FROM smes WHERE id=?').get(borrowerId)!;
      const current=!company.working_capital_enabled?'EMPLOYER':company.payroll_financing_enabled||company.salary_advance_enabled?'BOTH':'SME';
      if(b.borrowerType!==current)return void res.status(409).json({error:'Borrower type changed. Refresh the application.'});
    }
    if (Object.keys(asked).length && !isCompanyLoan({ product_family: b.productFamily, borrower_type: borrowerType }))
      return void res.status(400).json({ error: 'Only SME loans can have their own interest and fees.' });
    const issue=productError(db,borrowerType,borrowerId,b.productFamily);
    if(issue)return void res.status(400).json({error:issue});
    if(b.productFamily==='INDIVIDUAL_LOAN'&&(![30,60,90].includes(b.tenorDays??0)||b.structure!=='TERM'))
      return void res.status(400).json({error:'Select an individual term loan of 1, 2 or 3 months.'});
    if(b.productFamily==='PAYROLL_FINANCING'&&db.prepare("SELECT 1 FROM employer_limit_requests WHERE sme_id=? AND kind='PAYROLL' AND target_id='NEW' AND status='PENDING'").get(borrowerId))
      return void res.status(409).json({error:'Review the pending first payroll limit before applying.'});
    const payrollKind=b.productFamily==='PAYROLL_FINANCING' ? b.payrollPurpose ?? 'LIMIT' : null;
    if (payrollKind && !['LIMIT','LOAN'].includes(payrollKind) || b.payrollLimitId && payrollKind!=='LOAN')
      return void res.status(400).json({error:'Choose a payroll limit or a loan request.'});
    const payroll=payrollKind?confirmedNetPayroll(db,borrowerId):null;
    if (payroll) {
      if (!payroll.cents) return void res.status(409).json({error:'Confirm an active employee payroll before requesting a payroll loan.'});
      if(payrollKind==='LIMIT'){
        if(reqCents<1||reqCents>payrollCeiling(payroll.cents,product.fee_bps))return void res.status(400).json({error:'The limit exceeds confirmed payroll including the processing fee.'});
      }else{
      if (typeof b.payrollLimitId!=='string' || !db.prepare(`SELECT 1 FROM facilities f WHERE f.id=? AND f.obligor_id=? AND f.obligor_type='SME'
          AND f.status='ACTIVE' AND f.product_family='PAYROLL_FINANCING'
          AND NOT EXISTS (SELECT 1 FROM payroll_application_intents i WHERE i.application_id=f.application_id AND i.kind='LOAN')`).get(b.payrollLimitId,borrowerId))
        return void res.status(400).json({error:'Choose an active payroll limit belonging to this employer.'});
      const bps=Number(db.prepare('SELECT fee_bps FROM facilities WHERE id=?').get(b.payrollLimitId)!.fee_bps);
      if (b.tenorDays!==30 || reqCents>payrollCeiling(payroll.cents,bps))
        return void res.status(400).json({error:'Use a 30-day request up to confirmed net payroll plus the withheld fee. Check the quote and rounding.'});
      if (payrollCapacity(db,b.payrollLimitId).available<reqCents)
        return void res.status(409).json({error:'Payroll request exceeds the available limit.'});
      }
    }
    if (req.auth!.portal !== 'ADMIN') {
      // A double tap or a resend on a slow connection must not create a second application.
      const repeat = db.prepare(`SELECT application_no, created_at FROM credit_applications WHERE borrower_type=? AND borrower_id=? AND product_id=?
        AND requested_amount_cents=? AND tenor_days=? AND tenor_months IS ? AND structure=? AND purpose=? AND status='SUBMITTED' ORDER BY rowid DESC LIMIT 1`)
        .get(borrowerType, borrowerId, product.id, reqCents, b.tenorDays || 180, months ?? null, b.structure || 'TERM', b.purpose.trim());
      if (repeat && Date.now() - Date.parse(String(repeat.created_at)) < 120_000)
        return void res.status(409).json({ error: `This application was already received as ${repeat.application_no}.` });
    }
    let seq = (db.prepare(`SELECT COUNT(*) AS cnt FROM credit_applications`).get() as { cnt: number }).cnt + 104;
    const number = () => `APP-${todayNairobiISO().slice(0, 4)}-${String(seq).padStart(4, '0')}`;
    while (db.prepare('SELECT 1 FROM credit_applications WHERE application_no=?').get(number())) seq += 1;
    const id = newId('app');
    const appNo = number();
    const now = nowNairobiISO();

    const arrCents = kesToCents(b.arrKes || (b.mrrKes ? b.mrrKes * 12 : 0));
    const netMargin = (b.monthlyRevenueKes || 0) - (b.monthlyExpenseKes || 0);
    const scoreable = isScorecardApplicable(b.productFamily);
    // Figures entered at submission are unverified, so they flag obvious problems but never grade the
    // applicant: the score and grade come from underwriting (assessment or scorecard).
    void netMargin;
    const affordabilityStatus = b.productFamily==='INDIVIDUAL_LOAN'?'PENDING':!scoreable
      ? 'FULLY_SECURED'
      : arrCents > 0 && reqCents > Math.round(arrCents * 0.7)
      ? 'REVIEW_70PCT_ARR_CAP'
      : 'PENDING';
    const assignedOfficer =
      req.auth!.portal === 'ADMIN'
        ? req.auth!.userId
        : ((db.prepare(`SELECT id FROM users WHERE portal='ADMIN' AND status='ACTIVE' AND role='CREDIT_MANAGER' ORDER BY created_at, id LIMIT 1`).get() as { id: string } | undefined)?.id ?? null);

    return runInTx(db, () => {
    db.prepare(
      `INSERT INTO credit_applications (
        id, application_no, product_family, product_subtype, structure, borrower_type, borrower_id, borrower_name,
        requested_amount_cents, tenor_days, purpose, drr_cents, mrr_cents, arr_cents,
        monthly_revenue_cents, monthly_expense_cents, collateral_summary, technical_notes,
        risk_score, risk_grade, affordability_status, assigned_officer, status, created_at, product_id, tenor_months, repayment_day,
        interest_rate_bps, fee_bps, access_fee_bps, maintenance_fee_bps
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?, ?, ?, ?, ?, ?, ?)`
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
      null,
      scoreable || b.productFamily==='INDIVIDUAL_LOAN' ? null : 'EXEMPT',
      affordabilityStatus,
      assignedOfficer,
      now,
      product.id,
      months ?? null,
      takesRepaymentDay({ product_family: b.productFamily, structure: b.structure || 'TERM', borrower_type: borrowerType, tenor_months: months }) ? repaymentDay as number ?? null : null,
      ...LOAN_TERMS.map((t) => asked[t.column] ?? null)
    );

    if (payrollKind) db.prepare('INSERT INTO payroll_application_intents(application_id,kind,limit_facility_id) VALUES(?,?,?)')
      .run(id,payrollKind,b.payrollLimitId||null);
    logCreditAudit(db, req, {
      correlationId: appNo,
      smeId: borrowerType === 'SME' ? borrowerId : null,
      action: 'CREDIT_APPLICATION_SUBMITTED',
      entityType: 'CREDIT_APPLICATION',
      entityId: id,
      after: { applicationNo: appNo, productFamily: b.productFamily, borrowerType, borrowerId, requestedAmountCents: reqCents, payrollKind, payrollLimitId:b.payrollLimitId, confirmedPayrollCents:payroll?.cents, salarySnapshots:payroll?.rows.map(r=>r.snapshotId), ...(Object.keys(asked).length ? { agreedTerms: asked } : {}) },
      reason: `Application ${appNo} submitted for ${borrowerName}`,
    });

    res.status(201).json({ application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(id) });
    });
  }
);

/**
 * Borrower-initiated withdrawal of a pending application prior to conditional offer / approval
 */
creditRouter.patch('/applications/:id/withdraw', requirePortal('CLIENT', 'SME'), requireCapability('canEdit'), (req, res) => {
  if (req.auth!.portal === 'SME' && !SME_CREDIT_ROLES.has(req.auth!.role))
    return void res.status(403).json({ error: 'Only the Primary Owner, a Director or the Finance Manager can withdraw a company application.' });
  if (req.auth!.portal === 'CLIENT' && !CLIENT_CREDIT_ROLES.has(req.auth!.role))
    return void res.status(403).json({ error: 'Only the account owner, a client admin or the Finance Manager can withdraw an application.' });
  const appId = String(req.params.id);
  const { reason } = (req.body || {}) as { reason?: string };
  if (!optionalText(reason, 500)) {
    res.status(400).json({ error: 'reason must be text of up to 500 characters' });
    return;
  }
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
      ? ownsClientRecord(req.auth!, app.borrower_type, app.borrower_id)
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
    if (!optionalText(b.collateralSummary, 4000) || !optionalText(b.technicalNotes, 4000)) {
      res.status(400).json({ error: 'collateralSummary and technicalNotes must be text of up to 4,000 characters' });
      return;
    }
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

  // Evidence on file: only verified statements count towards coverage, and bureau fields stay unknown
  // until a bureau check exists. Without evidence the draft is provisional, never a strong score.
  const verifiedCoverage = Number(
    (db.prepare(
      `SELECT COALESCE(MAX(coverage_months), 0) AS m FROM credit_score_documents
       WHERE application_id = ? AND review_status = 'VERIFIED' AND doc_category IN ('BANK_STATEMENT','MPESA_STATEMENT')`
    ).get(app.id) as { m: number } | undefined)?.m || 0
  );
  const hasStatements = verifiedCoverage > 0;
  const hasCrb = !!crbCheck;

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
    statementCoverageMonths: verifiedCoverage,
    statementIntegrityConcern: false,
    reconciledWithinTolerance: hasStatements,
    excludedTransfersKes: Math.round(revKes * 0.14),
    excludedFinancingKes: 0,

    verifiedOperatingInflowsPct: hasStatements ? 91.5 : 0,
    repeatableReceiptsPct: recurringEvidenced ? 74.0 : 52.0,
    credibleBusinessCycleEvidence: true,
    recentRevenueTrendPct: 6.4,
    monthlyReceiptCvPct: 18.2,
    peakWindowRepeatPct: 78,
    shortfallMonthsCount: 0,
    topCustomerSharePct: sme?.is_isp_telecom ? 24.5 : 31.0,
    liquidityBufferDays: 22,
    debtPaymentConduct: !hasCrb ? null : existingExpCents > 0 ? 'CURRENT_TIMELY' : 'NO_HISTORY_OR_MINOR_CURED',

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
    expenseVerifiedPct: hasStatements ? 92.0 : 0,

    keyPersonContinuityScore: sme ? 4 : 3,
    managementDelegationScore: sme ? 3 : 2,
    financialControlsScore: kybVerified ? 3 : 2,
    supplierResilienceScore: 2,
    registrationComplianceScore: kybVerified ? 3 : 1,
    legalEligibilityBreach: false,

    crbHistoryBand: !hasCrb ? null : crbCheck.result_status === 'MATCHED' ? 'CLEAN_24M' : 'CLEAN_LIMITED_OR_MINOR',
    crbCurrentArrearsBand: hasCrb ? 'NONE' : null,
    crbDirectorsBand: hasCrb ? 'CLEAN' : null,
    crbObligationsConsistent: hasCrb,
    crbNoRecentUnresolved24m: hasCrb,
    crbUnderActiveDispute: false,

    verifiedYearsOperating: sme?.registration_number?.includes('2019')
      ? 7.2
      : sme?.registration_number?.includes('2020')
      ? 6.1
      : 4.8,

    paymentWindows,

    confidenceComponents: {
      coverageAndRecency: hasStatements ? 24 : 0,
      sourceProvenance: hasStatements ? 18 : 0,
      reconciliation: hasStatements ? 19 : 0,
      transactionClassification: hasStatements ? 13 : 0,
      crossSourceConsistency: hasStatements ? 9 : 0,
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
    if (closedApplication(app.status)) {
      res.status(409).json({ error: `Application is ${app.status}; its scorecard can no longer change.` });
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
  const short = (v: unknown) => typeof v === 'string' && !!v.trim() && v.length <= 200;
  if (!short(factorCode) || !short(correctedValue) || !short(reasonCode) || typeof rationale !== 'string' || !rationale.trim() ||
      rationale.length > 2000 || !optionalText(originalValue, 200) ||
      (assessmentVersion !== undefined && (!Number.isInteger(assessmentVersion) || assessmentVersion < 1))) {
    res.status(400).json({ error: 'factorCode, correctedValue, reasonCode, and rationale are required' });
    return;
  }
  const db = getDb();
  const app = db.prepare(`SELECT product_family, status, application_no, borrower_type, borrower_id FROM credit_applications WHERE id = ?`).get(appId) as
    | { product_family: string; status: string; application_no: string; borrower_type: string; borrower_id: string }
    | undefined;
  if (!app) {
    res.status(404).json({ error: 'Credit application not found' });
    return;
  }
  if (!isScorecardApplicable(app.product_family)) {
    res.status(400).json({ error: SCORECARD_EXEMPT_REASON });
    return;
  }
  if (closedApplication(app.status)) {
    res.status(409).json({ error: `Application is ${app.status}; overrides can no longer be recorded.` });
    return;
  }
  if (assessmentVersion !== undefined &&
      !db.prepare('SELECT 1 FROM credit_score_assessments WHERE application_id = ? AND version = ?').get(appId, assessmentVersion)) {
    res.status(404).json({ error: 'Scorecard version not found for this application' });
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
  logCreditAudit(db, req, {
    correlationId: app.application_no,
    smeId: app.borrower_type === 'SME' ? app.borrower_id : null,
    action: 'SCORECARD_OVERRIDE_RECORDED',
    entityType: 'CREDIT_APPLICATION',
    entityId: appId,
    after: { overrideId: id, factorCode, originalValue: originalValue || 'N/A', correctedValue, reasonCode, assessmentVersion: assessmentVersion || 1 },
    reason: rationale.trim(),
  });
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
  const app = db.prepare(`SELECT id, product_family, status FROM credit_applications WHERE id = ?`).get(appId) as
    | { id: string; product_family: string; status: string }
    | undefined;
  if (!app) {
    res.status(404).json({ error: 'Credit application not found' });
    return;
  }
  if (!isScorecardApplicable(app.product_family)) {
    res.status(400).json({ error: SCORECARD_EXEMPT_REASON });
    return;
  }
  if (closedApplication(app.status)) {
    res.status(409).json({ error: `Application is ${app.status}; its evidence can no longer change.` });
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
  if (typeof title !== 'string' || !title.trim() || title.length > 200 || typeof fileName !== 'string' || !fileName.trim() ||
      typeof contentBase64 !== 'string' || !contentBase64 || !optionalText(notes, 2000) || !optionalText(sourceProvenance, 60) ||
      !optionalText(mimeType, 120)) {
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
    res.status(400).json({ error: `Choose a file of up to ${MAX_UPLOAD_MB} MB.` });
    return;
  }

  const safeOriginal = safeUploadName(fileName);
  const id = newId('rdoc');
  const uploadsDir = getRiskUploadsDir();
  const storedPath = path.join(uploadsDir, `${id}_${safeOriginal}`);

  const resolvedMime = RISK_DOC_TYPES[path.extname(safeOriginal).toLowerCase()];
  if (!resolvedMime) {
    res.status(400).json({ error: 'Upload a PDF, CSV, TXT, image, Excel or Word file.' });
    return;
  }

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
  const { bytes: stored, compressedFrom } = await compressUpload(buf);
  const sha256Hash = crypto.createHash('sha256').update(stored).digest('hex');
  const summary = { ...extractedSummary, documentReview };
  fs.writeFileSync(storedPath, stored);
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
    safeOriginal,
    storedPath,
    resolvedMime,
    stored.length,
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
    JSON.stringify({ docCategory, fileName: safeOriginal, bytes: stored.length, sha256: sha256Hash.slice(0, 16), compressedFrom }),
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
  if (doc.stored_path && fs.existsSync(doc.stored_path)) {
    const type = RISK_DOC_TYPES[path.extname(doc.file_name).toLowerCase()] || 'application/octet-stream';
    const inline = req.query.download !== '1' && INLINE_RISK_DOC_TYPES.has(type);
    res.set({
      'Content-Type': inline ? type : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${doc.file_name.replace(/[^A-Za-z0-9._\- ()]/g, '_')}"`,
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      'Cache-Control': 'private, no-store',
    });
    res.sendFile(doc.stored_path, { headers: { 'Content-Type': inline ? type : 'application/octet-stream' } });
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
  if (!optionalText(reviewNotes, 2000)) {
    res.status(400).json({ error: 'reviewNotes must be text of up to 2,000 characters' });
    return;
  }
  const doc = db
    .prepare(`SELECT d.id, d.file_name, a.status AS app_status FROM credit_score_documents d JOIN credit_applications a ON a.id = d.application_id WHERE d.id = ? AND d.application_id = ?`)
    .get(docId, appId) as { id: string; file_name: string; app_status: string } | undefined;
  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }
  if (closedApplication(doc.app_status)) {
    res.status(409).json({ error: `Application is ${doc.app_status}; its evidence can no longer change.` });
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
      .prepare(`SELECT d.id, d.file_name, d.stored_path, d.review_status, a.status AS app_status FROM credit_score_documents d JOIN credit_applications a ON a.id = d.application_id WHERE d.id = ? AND d.application_id = ?`)
      .get(docId, appId) as { id: string; file_name: string; stored_path: string | null; review_status: string; app_status: string } | undefined;
    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    if (closedApplication(doc.app_status) || doc.review_status === 'VERIFIED') {
      res.status(409).json({ error: 'Verified evidence and evidence on a decided application are kept. Reject it instead.' });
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
    const loanDate = req.body.loanDate as unknown;
    const agreed = readLoanTerms(req.body);
    if (typeof agreed === 'string') return void res.status(400).json({ error: agreed });
    const agreedDay = req.body.repaymentDay as unknown;
    if (agreedDay != null && !validRepaymentDay(agreedDay)) return void res.status(400).json({ error: REPAYMENT_DAY_RULE });
    const validDecisions = ['APPROVE', 'CONDITIONALLY_APPROVE', 'DECLINE', 'RETURN_TO_UNDERWRITING'];
    if (!decision || !validDecisions.includes(decision)) {
      res.status(400).json({ error: `Invalid decision. Must be one of: ${validDecisions.join(', ')}.` });
      return;
    }
    if (typeof rationale !== 'string' || !rationale.trim() || rationale.length > 4000) {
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
          product_id: string | null;
          product_subtype: string | null;
          structure: string;
          borrower_type: 'INDIVIDUAL' | 'SME';
          borrower_id: string;
          borrower_name: string;
          requested_amount_cents: number;
          tenor_days: number;
          tenor_months: number | null;
          repayment_day: number | null;
          status: string;
          assigned_officer: string | null;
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
    // Four eyes on every approval path (Committee and the approval inbox): whoever submitted or
    // originated the application cannot approve it.
    if (decision === 'APPROVE' || decision === 'CONDITIONALLY_APPROVE') {
      const maker =
        (db.prepare(
          `SELECT actor_user_id FROM audit_events WHERE entity_type='CREDIT_APPLICATION' AND entity_id=?
             AND action IN ('CREDIT_APPLICATION_SUBMITTED','APPLICATION_SUBMITTED') ORDER BY created_at, id LIMIT 1`
        ).get(app.id) as { actor_user_id: string } | undefined)?.actor_user_id ?? app.assigned_officer;
      if (maker && maker === req.auth!.userId && !approvalControl(db, 'CREDIT_DECISION').allowInitiator) {
        res.status(403).json({ error: 'An independent checker must approve this application.' });
        return;
      }
    }

    const now = nowNairobiISO();
    const today = todayNairobiISO();

    if (decision === 'APPROVE') {
      const parent = db.prepare("SELECT i.limit_facility_id,f.fee_bps FROM payroll_application_intents i JOIN facilities f ON f.id=i.limit_facility_id WHERE i.application_id=? AND i.kind='LOAN'").get(app.id);
      if (parent && payrollCeiling(confirmedNetPayroll(db,app.borrower_id).cents,Number(parent.fee_bps))<app.requested_amount_cents)
        return void res.status(409).json({error:'The loan exceeds the current confirmed net payroll. Review the roster and request amount.'});
      if (parent?.limit_facility_id && payrollCapacity(db,String(parent.limit_facility_id)).available < app.requested_amount_cents)
        return void res.status(409).json({error:'The payroll limit can no longer cover this request. Review available funding.'});
      if(app.product_family==='PAYROLL_FINANCING'&&!parent){
        const cfg=applicationProduct(db,app) as any;
        if(cfg&&app.requested_amount_cents>payrollCeiling(confirmedNetPayroll(db,app.borrower_id).cents,Number(cfg.fee_bps)))
          return void res.status(409).json({error:'The payroll limit exceeds confirmed net salaries plus processing fee.'});
      }
      const prodStatusRow = applicationProduct(db, app) as { name: string; status: string } | undefined;
      if (prodStatusRow?.status === 'PAUSED') {
        res.status(400).json({ error: `${prodStatusRow.name} is currently PAUSED and cannot originate new facilities.` });
        return;
      }
    }

    const individual=app.product_family==='INDIVIDUAL_LOAN';
    const source=individual?db.prepare('SELECT * FROM application_submission_sources WHERE application_id=?').get(app.id):undefined;
    if(['APPROVE','CONDITIONALLY_APPROVE'].includes(decision)){
      const issue=productError(db,app.borrower_type,app.borrower_id,app.product_family);
      if(issue)return void res.status(409).json({error:issue});
      if(individual&&(!source||![30,60,90].includes(app.tenor_days)||app.structure!=='TERM'))
        return void res.status(409).json({error:'Individual loan terms or rate evidence missing.'});
      if(individual&&decision==='APPROVE'&&disburseImmediately!==true)
        return void res.status(400).json({error:'An individual loan is paid out when it is approved. Use conditional approval if you are not ready to pay.'});
    }
    // Company loans: what the approver confirmed, else the application's terms, else the company's own rates.
    const companyLoan = app.borrower_type === 'SME' && app.product_family !== 'PAYROLL_FINANCING';
    const terms = companyLoan && decision === 'APPROVE' ? { ...applicationTerms(db, app), ...agreed } : null;
    const fees = payoutFees(app.requested_amount_cents, terms && hasPayoutFees({ obligor_type: app.borrower_type, product_family: app.product_family }) ? terms : {});
    const withheld=source?Math.round(app.requested_amount_cents*Number(source.interest_rate_bps)*(app.tenor_days/30)/10000):0;
    const netPayout=app.requested_amount_cents-withheld-fees.total;
    if(decision==='APPROVE'&&netPayout<=0)return void res.status(400).json({error:'Net payout must be positive.'});

    // A payout is booked under the app's own reference. A bank line is optional, but one that is named must be real.
    const immediatePayment = decision === 'APPROVE' && disburseImmediately !== false && app.product_family !== 'PAYROLL_FINANCING';
    const namedLine = String(req.body.statementRef || '').trim();
    const evidence = immediatePayment && namedLine
      ? findOutboundEvidence(db, namedLine, 'BANK_TRANSFER', netPayout, app.borrower_name, undefined, req.auth!.userId)
      : null;
    if (immediatePayment && namedLine && !evidence) {
      res.status(400).json({ error: selfImportedEvidence(db, namedLine, req.auth!.userId) || 'No unmatched outbound bank line has that reference for this borrower and amount. Leave the reference empty to use an automatic one.' });
      return;
    }
    // A company loan starts on the date staff give, or on the day the bank line shows the money left.
    if (decision === 'APPROVE' && Object.keys(agreed).length && !companyLoan)
      return void res.status(400).json({ error: 'Only SME loans can have their own interest and fees.' });
    // The repayment date given at approval replaces the one on the application.
    if (decision === 'APPROVE' && agreedDay !== undefined && takesRepaymentDay(app)) app.repayment_day = agreedDay as number | null;
    let start = today;
    if (decision === 'APPROVE' && loanDate) {
      if (!companyLoan) return void res.status(400).json({ error: 'Only SME loans can be backdated.' });
      const issue = pastDateError(loanDate);
      if (issue) return void res.status(400).json({ error: issue });
      if (evidence && evidence.value_date !== loanDate)
        return void res.status(400).json({ error: `The bank statement shows this payout on ${evidence.value_date}. Use that as the loan date.` });
      start = String(loanDate);
    } else if (evidence && companyLoan) start = evidence.value_date;
    if (immediatePayment) {
      const closed = pastDateError(start) || closedPeriodError(db, start);
      if (closed) return void res.status(400).json({ error: closed });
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
      const prefix = individual?'IL':
        app.product_family === 'PAYROLL_FINANCING'
          ? 'PF'
          : app.product_family === 'WORKING_CAPITAL'
          ? 'WC'
          : app.product_family === 'DIGITAL_INFRASTRUCTURE'
          ? 'DI'
          : 'SA';
      let seqOffset = fCnt + 10;
      const facYear = today.slice(0, 4);
      let facNo = `RC-${prefix}-${facYear}-${String(seqOffset).padStart(3, '0')}`;
      while (db.prepare(`SELECT 1 FROM facilities WHERE facility_no = ?`).get(facNo)) {
        seqOffset += 1;
        facNo = `RC-${prefix}-${facYear}-${String(seqOffset).padStart(3, '0')}`;
      }
    const shouldDisburse = disburseImmediately !== false && app.product_family !== 'PAYROLL_FINANCING';
    const disbursed = shouldDisburse ? app.requested_amount_cents : 0;
    const payoutRef = shouldDisburse ? evidence?.statement_ref ?? autoPayoutRef(facNo) : null;
    const maturityDate = app.product_family==='PAYROLL_FINANCING'?null:individual?dueMonth(today,app.tenor_days/30):maturityOf(start, app);
    const nextDue = app.product_family==='PAYROLL_FINANCING'?null:individual?maturityDate:firstDueOf(start, app);

    const prodCfg = applicationProduct(db, app) as
      | { interest_rate_bps: number; fee_bps: number; access_fee_bps: number; maintenance_fee_bps: number; version: number }
      | undefined;

    const baseRateBps = source ?Number(source.interest_rate_bps):prodCfg?.interest_rate_bps ?? (app.product_family === 'PAYROLL_FINANCING' ? 350 : app.product_family === 'SALARY_ADVANCE' ? 0 : 300);
    const payrollLine=db.prepare("SELECT f.fee_bps,f.interest_rate_bps FROM payroll_application_intents i JOIN facilities f ON f.id=i.limit_facility_id WHERE i.application_id=? AND i.kind='LOAN'").get(app.id);
    const facRateBps = app.product_family==='PAYROLL_FINANCING' ? payrollRateBps(db,app.borrower_id,Number(payrollLine?.interest_rate_bps??baseRateBps)) : terms ? terms.interest_rate_bps : baseRateBps;
    const facFeeBps = terms ? terms.fee_bps : payrollLine ? Number(payrollLine.fee_bps) : prodCfg?.fee_bps ?? (app.product_family === 'SALARY_ADVANCE' ? 1000 : 200);
    const facAccessFeeBps = terms?.access_fee_bps ?? prodCfg?.access_fee_bps ?? 0;
    const facMaintFeeBps = terms?.maintenance_fee_bps ?? prodCfg?.maintenance_fee_bps ?? 0;
    const prodVersion = source?Number(source.product_version):prodCfg?.version ?? 1;

    db.prepare(
      `INSERT INTO facilities (
        id, facility_no, application_id, product_family, product_subtype, structure,
        obligor_type, obligor_id, obligor_name, approved_limit_cents, disbursed_principal_cents,
        outstanding_principal_cents, accrued_interest_fees_cents, interest_rate_bps, interest_period, fee_bps, access_fee_bps, maintenance_fee_bps,
        repayment_mode, auto_debit_allowed, next_due_date, maturity_date, days_past_due, status, product_version, agreement_ref, created_at, start_date, repayment_day
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'MONTHLY', ?, ?, ?, ?, ?, ?, ?, 0, 'ACTIVE', ?, ?, ?, ?, ?)`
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
      now,
      start,
      app.repayment_day
    );
    // Terms agreed on this loan become the company's rates in Settings, for its next loans.
    const settled = terms ? companyLoanTerms(db, app.borrower_id, prodCfg) : null;
    for (const t of LOAN_TERMS) {
      if (!terms || !settled || terms[t.column] === settled[t.column]) continue;
      db.prepare("DELETE FROM rate_overrides WHERE entity_type='SME' AND entity_id=? AND rule_key=?").run(app.borrower_id, t.rule);
      db.prepare(`INSERT INTO rate_overrides (id, entity_type, entity_id, entity_name, rule_key, override_value, notes, updated_by, updated_at)
        VALUES (?, 'SME', ?, ?, ?, ?, ?, ?, ?)`).run(newId('ovr'), app.borrower_id, app.borrower_name, t.rule, String(terms[t.column] / 100), `Agreed on loan ${facNo}`, req.auth!.userId, now);
      logCreditAudit(db, req, { correlationId: 'RATES_RULES', smeId: app.borrower_id, action: 'COMPANY_LOAN_TERMS_SET', entityType: 'SME', entityId: app.borrower_id,
        before: { [t.column]: settled[t.column] }, after: { [t.column]: terms[t.column] }, reason: `Agreed on loan ${facNo}` });
    }
    if (agreedDay !== undefined) db.prepare('UPDATE credit_applications SET repayment_day=? WHERE id=?').run(app.repayment_day, app.id);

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
        postingDate: start,
        lines: [
          { accountCode: recAcct, debitCents: disbursed, subledgerRef: `FAC:${facId}`, memo: 'Facility principal disbursed' },
          { accountCode: '1010', creditCents: netPayout, subledgerRef: facNo, memo: 'Bank transfer disbursement' },
          ...(withheld?[{accountCode:'4020',creditCents:withheld,subledgerRef:'FAC:'+facId,memo:'Interest deducted upfront'}]:[]),
          ...payoutFeeCredits(facId, fees),
        ],
      });

      const instructionId = newId('pay');
      const bankLine = evidence?.id ?? bankLineForPayout(db, netPayout, app.borrower_name, start, req.auth!.userId);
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
        netPayout,
        payoutRef,
        req.auth!.userId,
        now,
        now
      );

      if (bankLine) matchOutboundEvidence(db, bankLine, instructionId, req.auth!.userId);

      // Policy: Affiliate commission engine automatically filters strictly to Year-1 Payroll Overdraft & Salary Advances
      if (app.borrower_type === 'SME') {
        accrueCommissionForDisbursement(db, {
        source: { source_type: 'FACILITY_JOURNAL', source_id: commissionJournal, source_ref: String(db.prepare('SELECT journal_no FROM journals WHERE id=?').get(commissionJournal)!.journal_no) },
          smeId: app.borrower_id,
          facilityId: facId,
          productFamily: app.product_family,
          disbursedPrincipalCents: disbursed,
          disbursementDateISO: start,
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
      after: { status: shouldDisburse ? 'DISBURSED' : 'APPROVED', decision, facilityId: facId, facilityNo: facNo, disbursedCents: disbursed, ...(terms ? { terms, productRateBps: baseRateBps } : {}), ...(payoutRef ? { payoutRef, automaticRef: !evidence, netPayoutCents: netPayout, ...(fees.total ? { processingFeeCents: fees.processing, accessFeeCents: fees.access } : {}) } : {}), loanDate: start, ...(start < today ? { backdated: true } : {}) },
      reason: fullRationale,
    });

    res.json({
      application: db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(app.id),
      facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facId),
      payoutRef,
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
      const owner = clientOwner(req.auth!);
      const facilities = db
        .prepare(`SELECT * FROM ${facilityAccounts} WHERE obligor_type = ? AND obligor_id = ? ORDER BY created_at DESC`)
        .all(owner.type, owner.id).map(f=>withInstalments(db,withPayrollCapacity(db,f),true));
      const receipts = db
        .prepare(`SELECT * FROM payment_receipts WHERE obligor_type = ? AND obligor_id = ? ORDER BY created_at DESC`)
        .all(owner.type, owner.id);
      const drawdowns = db.prepare(
        "SELECT d.* FROM facility_drawdowns d JOIN facilities f ON f.id=d.facility_id WHERE f.obligor_type=? AND f.obligor_id=? ORDER BY d.disbursement_date, d.drawdown_no"
      ).all(owner.type, owner.id);
      const gateway = resolveDarajaConfig(db);
      const stkAvailable = allowsDemoData(db) || (gateway.baseUrl === 'https://api.safaricom.co.ke' && canSettleStk(gateway, 'FACILITY_REPAYMENT'));
      // Only offer the Paybill while payments to it reach MKASH on their own.
      const c2b = resolveC2bConfig(db);
      const paybillOn = allowsDemoData(db) || (c2b.env === 'production' && c2b.isC2bLiveConfigured && Boolean(c2b.webhookSecret) &&
        Boolean(db.prepare("SELECT 1 FROM audit_events WHERE action='MPESA_C2B_URLS_REGISTERED' AND entity_id=? AND json_extract(after_json,'$.mode')='LIVE_DARAJA'").get(c2b.shortcode)));
      const company = companyDetails(db);
      res.json({ facilities, receipts, drawdowns, stkAvailable, payTo: { paybill: paybillOn ? company.paybill || null : null, bank: company.settlementBank || null } });
      return;
    }
    if (req.auth!.portal === 'SME') {
      const smeId = req.auth!.smeId || '';
      const facilities = db
        .prepare(`SELECT * FROM ${facilityAccounts} WHERE obligor_type = 'SME' AND obligor_id = ? ORDER BY created_at DESC`)
        .all(smeId).map(f=>withInstalments(db,withPayrollCapacity(db,f),true));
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
    const facilities = db.prepare(`SELECT * FROM ${facilityAccounts} ORDER BY created_at DESC`).all().map(f=>withInstalments(db,withPayrollCapacity(db,f)));
    const drawdowns = db
      .prepare(
        `SELECT d.*, f.facility_no, f.obligor_name, f.product_family,t.loan_due,t.interest_cents,t.loan_invoice_id
         FROM facility_drawdowns d LEFT JOIN (${payrollBills}) t ON t.batch_id=d.payroll_batch_id
         LEFT JOIN facilities f ON f.id = d.facility_id
         ORDER BY d.disbursement_date DESC`
      )
      .all();
    const salaryAdvances = db
      .prepare(
        `SELECT a.*, ${ADVANCE_REMITTANCE_EVIDENCE_SQL},
                (SELECT pb.batch_no FROM payroll_lines pl JOIN payroll_batches pb ON pb.id=pl.batch_id
                 JOIN json_each(pl.linked_advance_ids) ids ON ids.value=a.id WHERE pb.sme_id=a.sme_id AND
                 pb.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED') LIMIT 1) AS reserved_batch,
                (SELECT account_no FROM salary_loan_accounts WHERE advance_id=a.id) AS account_no, ${ADVANCE_REMAINING_CENTS_SQL} AS remaining_recovery_cents, s.trading_name AS sme_name, roster.period_label AS roster_period,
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
    const payrollDemand = isSubmoduleAllowed(req.auth!.access,'loans:payroll-financing')
      ? db.prepare(`SELECT * FROM ${OPEN_LOAN_DEMAND} WHERE product_family='PAYROLL_FINANCING'
          AND status IN ('APPROVED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')
          ORDER BY created_at,reference`).all() : [];
    res.json({ facilities, drawdowns, salaryAdvances, payrollDemand, assets: assets.map((asset: any) => ({ ...asset, fsv_cents: effectiveFsvCents(asset) })), salaryAdvanceWindow: {
      startDay: getConfigNumber(db, 'SA_WINDOW_START_DAY', 15),
      endDay: getConfigNumber(db, 'SA_WINDOW_END_DAY', 20),
    } });
  }
);

creditRouter.get('/salary-statements', requirePortal('ADMIN'), requireSubmodule('loans:salary-advance'), requireCapability('canView'), (req,res)=>{
  const {smeId,employeeId}=req.query;
  if ([smeId,employeeId].some(v=>v!==undefined && (typeof v!=='string'||!v.trim())) || (employeeId&&!smeId))
    return void res.status(400).json({error:'Select an employer and employee.'});
  const report=salaryStatement(getDb(),smeId as string??null,employeeId as string??null);
  if(!report)return void res.status(404).json({error:'No disbursed salary advances for this selection.'});
  res.set('Cache-Control','no-store').json(report);
});

creditRouter.post(
  '/facilities/:id/drawdown',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:working-capital', 'loans:digital-infra'),
  requireCapability('canPay'),
  (req, res) => {
    const facId = String(req.params.id);
    const { amountKes, requestId, statementRef, drawdownDate } = req.body as { amountKes: number; requestId?: string; statementRef?: string; drawdownDate?: unknown };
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
    const drawn = drawdownDate ? String(drawdownDate) : todayNairobiISO();
    const dateIssue = pastDateError(drawn, 'drawdown date') || closedPeriodError(db, drawn);
    if (dateIssue) return void res.status(400).json({ error: dateIssue });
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
            maturity_date: string | null;
            start_date: string | null;
          }
        | undefined;
      if (!fac) {
        res.status(404).json({ error: 'Facility not found' });
        return;
      }
      if (paymentKey) {
        const prior = db.prepare('SELECT p.source_id, d.principal_cents amount_cents, p.provider_ref FROM payment_instructions p JOIN facility_drawdowns d ON d.id=p.source_id WHERE p.idempotency_key = ?').get(paymentKey) as { source_id: string; amount_cents: number; provider_ref: string } | undefined;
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
      if (fac.start_date && drawn < fac.start_date)
        return void res.status(400).json({ error: `${fac.facility_no} started on ${fac.start_date}. The drawdown date cannot be earlier.` });
      if (fac.maturity_date && fac.maturity_date < drawn) {
        res.status(400).json({ error: 'This facility has matured. Renew or restructure it before drawing again.' });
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

      // Each payout on a company credit line carries its processing and access fees, taken from the money sent.
      const fees = payoutFees(amtCents, hasPayoutFees(fac) ? fac : {}), sentCents = amtCents - fees.total;
      if (sentCents <= 0) return void res.status(400).json({ error: 'The fees are more than this drawdown.' });
      const statement = typeof statementRef === 'string' && facilityStatement(db,fac.id,'OUTBOUND','BANK_TRANSFER',statementRef,sentCents,drawn,undefined,req.auth!.userId);
      if (!statement) return void res.status(409).json({error:`Import one unmatched outbound bank statement dated ${drawn} with this reference, borrower and amount in Main Payments.`+(fees.total?` The amount sent should be ${formatKes(sentCents)}, after ${formatKes(fees.total)} in fees.`:'')});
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

      const month = addCalendarDaysISO(drawn, 30);
      const due = fac.maturity_date && fac.maturity_date < month ? fac.maturity_date : month;
      db.prepare(
        `INSERT INTO facility_drawdowns (id, drawdown_no, facility_id, sme_id, principal_cents, outstanding_cents, disbursement_date, effective_due_date, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
      ).run(drwId, drwNo, fac.id, fac.obligor_type === 'SME' ? fac.obligor_id : null, amtCents, amtCents, drawn, due);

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
        sentCents,
        String(statement.statement_ref),
        req.auth!.userId,
        now,
        now
      );

      matchFacilityStatement(db,String(statement.id),'PAYMENT_INSTRUCTION',instructionId,drwNo,req.auth!.userId);
      completeDrawdownRequest(db, fac.id, amtCents, req.auth!.userId);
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
        postingDate: drawn,
        lines: [
          { accountCode: recAcct, debitCents: amtCents, subledgerRef: `FAC:${fac.id}`, memo: 'Revolving drawdown' },
          { accountCode: '1010', creditCents: sentCents, subledgerRef: drwNo, memo: 'Bank transfer' },
          ...payoutFeeCredits(fac.id, fees),
        ],
      });

      logCreditAudit(db, req, {
        correlationId: drwNo,
        smeId: fac.obligor_type === 'SME' ? fac.obligor_id : null,
        action: 'FACILITY_DRAWDOWN_POSTED',
        entityType: 'FACILITY',
        entityId: fac.id,
        before: { outstandingPrincipalCents: fac.outstanding_principal_cents },
        after: { drawdownId: drwId, drawdownNo: drwNo, drawdownDate: drawn, drawdownCents: amtCents, ...(fees.total ? { feesCents: fees.total } : {}), outstandingPrincipalCents: fac.outstanding_principal_cents + amtCents },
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
    if (newMaturityDate <= todayNairobiISO() || reason.length > 1000) {
      res.status(400).json({ error: 'newMaturityDate must be after today and the reason at most 1,000 characters' });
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
        | { id: string; facility_no: string; obligor_type: string; obligor_id: string; maturity_date: string; interest_rate_bps: number; status: string; days_past_due: number }
        | undefined;
      if (!fac) {
        res.status(404).json({ error: 'Facility not found' });
        return;
      }
      if (fac.status === 'SETTLED' || fac.status === 'WRITTEN_OFF') {
        res.status(400).json({ error: `Cannot restructure a ${fac.status} facility.` });
        return;
      }
      const restarted = restartPlan(db, facId);
      db.prepare(
        `UPDATE facilities SET maturity_date = ?, next_due_date = ?, interest_rate_bps = COALESCE(?, interest_rate_bps), status = 'RESTRUCTURED', days_past_due = 0 WHERE id = ?`
      ).run(newMaturityDate.trim(), newMaturityDate.trim(), newInterestRateBps ?? null, facId);
      if (restarted) db.prepare('UPDATE facilities SET next_due_date = ? WHERE id = ?').run(loanPlan(db, facId)?.nextDueDate ?? newMaturityDate, facId);

      logCreditAudit(db, req, {
        correlationId: fac.facility_no,
        smeId: fac.obligor_type === 'SME' ? fac.obligor_id : null,
        action: 'FACILITY_RESTRUCTURED',
        entityType: 'FACILITY',
        entityId: facId,
        before: { maturityDate: fac.maturity_date, rateBps: fac.interest_rate_bps, status: fac.status, daysPastDue: fac.days_past_due },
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
    if (req.auth!.portal === 'CLIENT' && (!ownsClientRecord(req.auth!, facility.obligor_type, facility.obligor_id))) {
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
    res.json({ facility, drawdowns, receipts, collateral,statement:loanStatement(db,facId) });
  }
);

/** Adds live instalment figures to a loan in a list. Borrowers also see the interest owed to date. */
function withInstalments(db: DatabaseSync, f: any, borrower = false) {
  const plan = ['SETTLED', 'WRITTEN_OFF'].includes(f.status) ? null : loanPlan(db, f.id);
  if (!plan) return f;
  const { rows: _rows, ...totals } = plan;
  return { ...f, days_past_due: plan.daysLate, next_due_date: plan.nextDueDate ?? f.next_due_date, instalment: totals, ...(borrower ? { accrued_interest_fees_cents: plan.interestToDateCents } : {}) };
}

const splitFee = (cents: number) => (cents <= 0 ? 0 : cents <= 50000 ? 1500 : cents <= 250000 ? 3500 : cents <= 1000000 ? 7500 : cents <= 3500000 ? 10500 : 11000);
const takesRepaymentDay = (app: { product_family: string; structure: string; borrower_type: string; tenor_months?: number | null }) =>
  ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(app.product_family) && app.structure === 'TERM' && app.borrower_type === 'SME' && !!app.tenor_months;
const RATE_RULE = 'Enter a monthly interest rate from 0% to 100%, with at most two decimal places.';
const validRate = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10000;

/** Changes the day of the month instalments fall due on a running loan. */
creditRouter.post(
  '/facilities/:id/repayment-day',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:working-capital', 'loans:digital-infra'),
  requireCapability('canApprove'),
  (req, res) => {
    const { repaymentDay, all, reason } = (req.body || {}) as { repaymentDay?: unknown; all?: unknown; reason?: unknown };
    if (!validRepaymentDay(repaymentDay)) return void res.status(400).json({ error: REPAYMENT_DAY_RULE });
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) return void res.status(400).json({ error: 'Give a reason of up to 500 characters.' });
    const db = getDb(), id = String(req.params.id);
    return runInTx(db, () => {
      const fac = db.prepare('SELECT facility_no, obligor_id, status, repayment_day, maturity_date FROM facilities WHERE id=?').get(id);
      if (!fac || !['ACTIVE', 'OVERDUE', 'RESTRUCTURED'].includes(String(fac.status))) return void res.status(404).json({ error: 'This loan has no open monthly instalments.' });
      if (all === true && db.prepare("SELECT 1 FROM payment_receipts WHERE facility_id=? AND clearing_status<>'RETURNED'").get(id))
        return void res.status(409).json({ error: 'A payment is already recorded on this loan, so only instalments that are not due yet can move.' });
      const error = moveRepaymentDay(db, id, repaymentDay, all === true);
      if (error) return void res.status(409).json({ error });
      const plan = loanPlan(db, id)!;
      logCreditAudit(db, req, { correlationId: String(fac.facility_no), smeId: String(fac.obligor_id), action: 'FACILITY_REPAYMENT_DATE_CHANGED', entityType: 'FACILITY', entityId: id,
        before: { repaymentDay: fac.repayment_day, maturityDate: fac.maturity_date }, after: { repaymentDay, all: all === true, maturityDate: plan.rows.at(-1)!.dueDate }, reason: reason.trim() });
      res.json({ plan });
    });
  }
);

/** Changes the repayment date on an application that has not been decided. */
creditRouter.post(
  '/applications/:id/repayment-day',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('credit:applications'),
  requireCapability('canAdd'),
  (req, res) => {
    const day = req.body?.repaymentDay as unknown;
    if (day !== null && !validRepaymentDay(day)) return void res.status(400).json({ error: REPAYMENT_DAY_RULE });
    const a = req.auth!, db = getDb(), id = String(req.params.id);
    if ((a.portal === 'SME' && !SME_CREDIT_ROLES.has(a.role)) || (a.portal === 'CLIENT' && !CLIENT_CREDIT_ROLES.has(a.role)))
      return void res.status(403).json({ error: 'Your role cannot change a credit application.' });
    const app = db.prepare('SELECT * FROM credit_applications WHERE id=?').get(id) as any;
    if (!app || (a.portal === 'SME' && (app.borrower_type !== 'SME' || app.borrower_id !== a.smeId)) || (a.portal === 'CLIENT' && !ownsClientRecord(a, app.borrower_type, app.borrower_id)))
      return void res.status(404).json({ error: 'Credit application not found' });
    if (!takesRepaymentDay(app)) return void res.status(409).json({ error: 'Only SME term loans set in months have a monthly repayment date.' });
    if (!['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(app.status)) return void res.status(409).json({ error: 'This application is already decided. Change the date on the loan instead.' });
    return runInTx(db, () => {
      db.prepare('UPDATE credit_applications SET repayment_day=? WHERE id=?').run(day, id);
      logCreditAudit(db, req, { correlationId: app.application_no, smeId: app.borrower_id, action: 'APPLICATION_REPAYMENT_DATE_CHANGED', entityType: 'CREDIT_APPLICATION', entityId: id,
        before: { repaymentDay: app.repayment_day }, after: { repaymentDay: day }, reason: 'Repayment date changed' });
      res.json({ repaymentDay: day });
    });
  }
);

/** Corrects the agreed monthly rate before the first payment. After that, restructure the loan instead. */
creditRouter.post(
  '/facilities/:id/rate',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:working-capital', 'loans:digital-infra'),
  requireCapability('canApprove'),
  (req, res) => {
    const { interestRateBps, reason } = (req.body || {}) as { interestRateBps?: unknown; reason?: unknown };
    if (!validRate(interestRateBps)) return void res.status(400).json({ error: RATE_RULE });
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) return void res.status(400).json({ error: 'Give a reason of up to 500 characters.' });
    const db = getDb(), id = String(req.params.id);
    return runInTx(db, () => {
      const plan = loanPlan(db, id);
      const fac = db.prepare('SELECT facility_no, obligor_id, status FROM facilities WHERE id=?').get(id);
      if (!fac || !plan) return void res.status(404).json({ error: 'This loan has no monthly instalments to change.' });
      if (['SETTLED', 'WRITTEN_OFF'].includes(String(fac.status)) || db.prepare("SELECT 1 FROM payment_receipts WHERE facility_id=? AND clearing_status<>'RETURNED'").get(id))
        return void res.status(409).json({ error: 'A payment is already recorded on this loan. Use Restructure to change its rate from today.' });
      db.prepare('UPDATE facilities SET interest_rate_bps=? WHERE id=?').run(interestRateBps, id);
      logCreditAudit(db, req, { correlationId: String(fac.facility_no), smeId: String(fac.obligor_id), action: 'FACILITY_RATE_CHANGED', entityType: 'FACILITY', entityId: id,
        before: { rateBps: plan.rateBps }, after: { rateBps: interestRateBps }, reason: reason.trim() });
      res.json({ plan: loanPlan(db, id) });
    });
  }
);

/** Corrects a loan recorded as paid out in full when its processing and access fees were in fact taken from the transfer. */
creditRouter.post(
  '/facilities/:id/payout-fees',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:working-capital', 'loans:digital-infra'),
  requireCapability('canApprove'),
  (req, res) => {
    const { reason, expectedCents } = (req.body || {}) as { reason?: unknown; expectedCents?: unknown };
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) return void res.status(400).json({ error: 'Give a reason of up to 500 characters.' });
    const db = getDb(), id = String(req.params.id);
    return runInTx(db, () => {
      const fac = db.prepare('SELECT * FROM facilities WHERE id=?').get(id) as any;
      const fees = fac && feesNotTaken(db, fac);
      if (!fees) return void res.status(409).json({ error: 'This loan has no payout fees left to record.' });
      if (expectedCents !== fees.total) return void res.status(409).json({ error: `The fees are now ${formatKes(fees.total)}. Refresh and check them again.` });
      const date = String(db.prepare("SELECT posting_date d FROM journals WHERE source_module='CREDIT_DISBURSEMENT' AND source_event_id=?").get(id)!.d);
      const closed = closedPeriodError(db, date);
      if (closed) return void res.status(400).json({ error: closed });
      const sent = db.prepare("SELECT id, amount_cents FROM payment_instructions WHERE source_type='FACILITY_DISBURSEMENT' AND source_id=?").get(id);
      const net = Number(fac.disbursed_principal_cents) - fees.total;
      if (sent && db.prepare("SELECT 1 FROM reconciliation_entries WHERE matched_entity_type='PAYMENT_INSTRUCTION' AND matched_entity_id=? AND match_status='MATCHED'").get(sent.id))
        return void res.status(409).json({ error: 'A bank line for the full amount is already matched to this payout, so the fees were not taken from it.' });
      if (sent) db.prepare('UPDATE payment_instructions SET amount_cents=?, updated_at=? WHERE id=?').run(net, nowNairobiISO(), sent.id);
      postJournal(db, {
        sourceModule: 'LOAN_FEES', sourceEventId: id, description: `Fees deducted from the payout of ${fac.facility_no} to ${fac.obligor_name}`, postedBy: req.auth!.userId, postingDate: date,
        lines: [{ accountCode: '1010', debitCents: fees.total, subledgerRef: fac.facility_no, memo: 'Payout corrected to the amount sent' }, ...payoutFeeCredits(id, fees)],
      });
      logCreditAudit(db, req, { correlationId: String(fac.facility_no), smeId: String(fac.obligor_id), action: 'LOAN_PAYOUT_FEES_RECORDED', entityType: 'FACILITY', entityId: id,
        before: { sentCents: Number(sent?.amount_cents ?? fac.disbursed_principal_cents) }, after: { sentCents: net, processingFeeCents: fees.processing, accessFeeCents: fees.access }, reason: reason.trim() });
      res.json({ sentCents: net });
    });
  }
);

/** Records that a borrower with missed instalments is in default, or takes that back. It clears itself once the arrears are paid. */
creditRouter.post(
  '/facilities/:id/default',
  requirePortal('ADMIN'),
  requireSubmodule('loans:register', 'loans:working-capital', 'loans:digital-infra', 'collections:arrears', 'collections:legal'),
  requireCapability('canApprove'),
  (req, res) => {
    const { clear, reason } = (req.body || {}) as { clear?: unknown; reason?: unknown };
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) return void res.status(400).json({ error: 'Give a reason of up to 500 characters.' });
    const db = getDb(), id = String(req.params.id), now = nowNairobiISO();
    return runInTx(db, () => {
      const plan = loanPlan(db, id);
      const fac = db.prepare('SELECT facility_no, obligor_id, status FROM facilities WHERE id=?').get(id);
      if (!fac || !plan || !['ACTIVE', 'OVERDUE', 'RESTRUCTURED'].includes(String(fac.status))) return void res.status(404).json({ error: 'This loan has no open instalments.' });
      const open = db.prepare('SELECT id FROM loan_defaults WHERE facility_id=? AND cleared_at IS NULL').get(id);
      if (clear === true) {
        if (!open) return void res.status(409).json({ error: 'This loan is not marked as in default.' });
        db.prepare('UPDATE loan_defaults SET cleared_at=?, cleared_by=?, clear_reason=? WHERE id=?').run(now, req.auth!.userId, reason.trim(), Number(open.id));
      } else {
        if (open) return void res.status(409).json({ error: 'This loan is already marked as in default.' });
        if (!plan.arrearsCents) return void res.status(409).json({ error: 'Nothing is overdue on this loan, so it cannot be marked as in default.' });
        db.prepare('INSERT INTO loan_defaults(facility_id,arrears_cents,reason,marked_by,marked_at) VALUES(?,?,?,?,?)').run(id, plan.arrearsCents, reason.trim(), req.auth!.userId, now);
      }
      logCreditAudit(db, req, { correlationId: String(fac.facility_no), smeId: String(fac.obligor_id), action: clear === true ? 'LOAN_DEFAULT_CLEARED' : 'LOAN_DEFAULT_RECORDED', entityType: 'FACILITY', entityId: id,
        after: { arrearsCents: plan.arrearsCents, daysLate: plan.daysLate }, reason: reason.trim() });
      res.json({ plan: loanPlan(db, id) });
    });
  }
);

creditRouter.get(
  '/facilities/:id/schedule',
  requirePortal('ADMIN', 'CLIENT', 'SME'),
  requireSubmodule('loans:register', 'loans:payroll-financing', 'loans:working-capital', 'loans:digital-infra', 'collections:arrears', 'collections:legal'),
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
    if (!ownsClientRecord(req.auth!, facility.obligor_type, facility.obligor_id)) {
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
  const plan = loanPlan(db, facId);
  if (plan) {
    const { rows, ...totals } = plan;
    const paidRows = rows.filter((r) => r.status === 'PAID').length;
    const scheduledInterest = rows.reduce((n, r) => n + (r.shortfallCents ? r.interestCents - r.paidInterestCents : 0), 0);
    const dailyTargetCents = Math.ceil(plan.nextDueCents / 30);
    return void res.json({
      facility,
      plan: { ...totals, payoutFees: { takenCents: feesTaken(db, facId), notTaken: req.auth!.portal === 'ADMIN' ? feesNotTaken(db, facility) : null } },
      summary: {
        totalInstalments: rows.length, paidInstalments: paidRows, remainingInstalments: rows.length - paidRows,
        disbursedPrincipalCents: Number(facility.disbursed_principal_cents), repaidPrincipalCents: Number(facility.disbursed_principal_cents) - plan.outstandingPrincipalCents,
        outstandingPrincipalCents: plan.outstandingPrincipalCents, accruedInterestFeesCents: plan.interestToDateCents,
        repaymentProgressPct: Math.min(100, Math.floor((1 - plan.outstandingPrincipalCents / Number(facility.disbursed_principal_cents)) * 100)),
      },
      payoffQuote: {
        asOfDate: today, outstandingPrincipalCents: plan.outstandingPrincipalCents, accruedInterestFeesCents: plan.interestToDateCents, customerCreditCents: 0,
        earlySettlementTotalCents: plan.payoffCents, remainingScheduledInterestCents: scheduledInterest,
        estimatedInterestSavingsCents: Math.max(0, scheduledInterest - plan.interestToDateCents),
      },
      dailySplit: { nextMonthlyInstalmentCents: plan.nextDueCents, dailyTargetCents, estimatedMpesaFeeCents: splitFee(dailyTargetCents) },
      instalments: rows,
      receipts,
    });
  }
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
  const rateBps = Number(facility.interest_rate_bps ?? 0);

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

  const firstDue = facility.next_due_date || addCalendarDaysISO(today, 30);
  const maturityBase = facility.maturity_date || addMonthsISO(firstDue, 5);
  // Principal already repaid covers the earliest instalments, so a paid month is never shown as overdue.
  const planned = monthDiffInclusive(firstDue, maturityBase);
  const covered = facility.structure === 'TERM' && disbursedCents > 0
    ? Math.min(planned - 1, Math.floor((repaidPrincipalCents * planned) / disbursedCents)) : 0;
  const nextDueBase = addMonthsISO(firstDue, covered);
  const remainingMonths =
    facility.status === 'SETTLED' || outstandingCents === 0 ? 0 : monthDiffInclusive(nextDueBase, maturityBase);

  // Paid rows are the borrower's actual cleared receipts (value date and amount), never estimates.
  const clearedReceipts = (receipts as Array<{ value_date: string; amount_cents: number; clearing_status: string }>)
    .filter((r) => r.clearing_status === 'CLEARED');
  const held=Number(db.prepare(`SELECT COALESCE(SUM(c.available_cents),0) n FROM loan_customer_credits c JOIN payment_receipts r ON r.id=c.receipt_id
    WHERE r.facility_id=?`).get(facId)!.n);
  const applied=clearedReceipts.map(r=>{
    const split=db.prepare('SELECT SUM(principal_cents) principal,SUM(charges_cents) charges FROM loan_payment_splits WHERE receipt_id=?').get((r as any).id)!;
    const reserved=db.prepare('SELECT available_cents FROM loan_customer_credits WHERE receipt_id=?').get((r as any).id);
    return {...r,principal:Number(split.principal??(reserved?0:r.amount_cents)),charges:Number(split.charges||0)};
  }).filter(r=>r.principal+r.charges>0);
  const paidMonths = applied.length;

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
  applied.forEach((receipt, i) => {
    const paid = receipt.principal+receipt.charges;
    const closingBalanceCents = Math.max(0, runningOpening - receipt.principal);
    instalments.push({
      instalmentNo: i + 1,
      dueDate: String(receipt.value_date).slice(0, 10),
      openingBalanceCents: runningOpening,
      principalCents: receipt.principal,
      interestCents: receipt.charges,
      totalDueCents: paid,
      closingBalanceCents,
      paidCents: paid,
      status: 'PAID',
    });
    runningOpening = closingBalanceCents;
  });

  let remainingOutstandingToAssign = outstandingCents;
  runningOpening = outstandingCents;
  const dueSoonCutoff = addCalendarDaysISO(today, 7);
  for (let j = 0; j < remainingMonths; j++) {
    const isLastUnpaid = j === remainingMonths - 1;
    const principalCents = isLastUnpaid
      ? remainingOutstandingToAssign
      : Math.round(outstandingCents / remainingMonths);
    remainingOutstandingToAssign = Math.max(0, remainingOutstandingToAssign - principalCents);
    const monthlyInterest = facility.product_family==='INDIVIDUAL_LOAN'?0:Math.round(runningOpening * (rateBps / 10000));
    const interestCents = j === 0 && accruedCents > 0 ? Math.max(accruedCents, monthlyInterest) : monthlyInterest;
    const totalDueCents = principalCents + interestCents;
    const closingBalanceCents = Math.max(0, runningOpening - principalCents);
    // Count from the first due date so a short month does not move the later ones, and never run past the end date.
    const planDate = addMonthsISO(firstDue, covered + j);
    const dueDate = facility.maturity_date && planDate > facility.maturity_date ? facility.maturity_date : planDate;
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
  const nextMonthlyInstalmentCents = firstUnpaid ? Math.max(0,firstUnpaid.totalDueCents-held) : 0;
  const dailyTargetCents = nextMonthlyInstalmentCents > 0 ? Math.ceil(nextMonthlyInstalmentCents / 30) : 0;
  const estimatedMpesaFeeCents = splitFee(dailyTargetCents);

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
      customerCreditCents: held,
      earlySettlementTotalCents: Math.max(0,outstandingCents + accruedCents-held),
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

/** Movable security counts as perfected only once a verified MPSR certificate is on file for it. */
function mpsrCertificateMissing(db: ReturnType<typeof getDb>, assetId: string, category: string): boolean {
  return MOVABLE_MPSR_CATEGORIES.includes(category) && !db.prepare(
    "SELECT 1 FROM documents WHERE subject_type='COLLATERAL' AND subject_id=? AND doc_type='MPSR_CERTIFICATE' AND status='VERIFIED'").get(assetId);
}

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
      revaluationRequests: db.prepare(`SELECT id, payload_json, summary_json, reason, requested_by, requested_by_name, requested_at FROM settings_change_requests WHERE kind='ASSET_REVALUATION' AND status='PENDING' ORDER BY requested_at`).all(),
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
    if (legalStatus === 'PLEDGEABLE_PERFECTED' && MOVABLE_MPSR_CATEGORIES.includes(category)) {
      return void res.status(400).json({ error: 'Register the asset first, then attach its MPSR certificate and have it verified before marking it perfected.' });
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
    if (nextLegalStatus === 'PLEDGEABLE_PERFECTED' && existing.pledgeable_legal_status !== 'PLEDGEABLE_PERFECTED' &&
        mpsrCertificateMissing(db, assetId, existing.asset_category)) {
      return void res.status(409).json({ error: 'Attach the MPSR certificate and have it verified before marking this asset perfected.' });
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

    if (!valuerName?.trim()) return void res.status(400).json({ error: 'Enter the valuer who supplied this appraisal.' });
    if (typeof valuerName !== 'string' || valuerName.length > 200) return void res.status(400).json({ error: 'Valuer name must be 200 characters or fewer.' });
    if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > 1000)) return void res.status(400).json({ error: 'Notes must be 1,000 characters or fewer.' });
    const rule = approvalControl(db, 'COLLATERAL_REVALUATION');
    if (!(rule.approvers === 1 && rule.allowInitiator)) {
      if (db.prepare(`SELECT 1 FROM settings_change_requests WHERE kind='ASSET_REVALUATION' AND status='PENDING' AND json_extract(payload_json,'$.assetId')=?`).get(assetId))
        return void res.status(409).json({ error: 'A revaluation for this asset is already waiting for approval.' });
      const payload = { assetId, valuationKes, haircutPct: haircutPct ?? null, valuerName: valuerName.trim(), notes: notes?.trim() || null };
      const nextHaircutPreview = haircutPct !== undefined ? Number(haircutPct) : Number(existing.haircut_pct ?? 25);
      const summary = { title: existing.title, fromKes: Math.round(Number(existing.valuation_cents) / 100), toKes: valuationKes,
        fromHaircut: Number(existing.haircut_pct ?? 25), toHaircut: nextHaircutPreview, valuer: valuerName.trim() };
      const requestId = newId('scr');
      const at = nowNairobiISO();
      runInTx(db, () => {
        db.prepare(`INSERT INTO settings_change_requests (id, kind, payload_json, summary_json, reason, status, requested_by, requested_by_name, requested_at)
          VALUES (?, 'ASSET_REVALUATION', ?, ?, ?, 'PENDING', ?, ?, ?)`).run(requestId, JSON.stringify(payload), JSON.stringify(summary), notes?.trim() || null, req.auth!.userId, req.auth!.fullName, at);
        logCreditAudit(db, req, { correlationId: assetId, smeId: existing.sme_id, action: 'COLLATERAL_REVALUATION_REQUESTED', entityType: 'ASSET_COLLATERAL', entityId: assetId,
          before: { valuationCents: existing.valuation_cents, haircutPct: existing.haircut_pct }, after: summary, reason: notes?.trim() || 'Revaluation requested' });
      });
      return void res.status(202).json({ pendingApproval: true, requestId, message: 'Revaluation sent for approval. The asset value stays the same until it is approved.' });
    }
    applyRevaluation(db, req, existing, { valuationKes, haircutPct, valuerName, notes });
    res.json({ asset: db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(assetId) });
  }
);

function applyRevaluation(db: ReturnType<typeof getDb>, req: Parameters<typeof logCreditAudit>[1], existing: any,
  input: { valuationKes: number; haircutPct?: number | null; valuerName: string; notes?: string | null }, approvalNote = '') {
    const assetId = existing.id;
    const { valuationKes, haircutPct, valuerName, notes } = input;
    const now = nowNairobiISO();
    const nextVal = kesToCents(valuationKes);
    const nextHaircut = haircutPct !== undefined && haircutPct !== null ? Number(haircutPct) : Number(existing.haircut_pct ?? 25);
    const nextFsv = computeFsvCents(nextVal, nextHaircut, existing.pledgeable_legal_status);

    runInTx(db, () => {
      db.prepare(`UPDATE assets_collateral SET valuation_cents = ?, haircut_pct = ?, fsv_cents = ? WHERE id = ?`).run(
        nextVal,
        nextHaircut,
        nextFsv,
        assetId
      );

      const detail = `${valuerName ? `Valuer: ${valuerName} · ` : ''}${notes?.trim() || 'Independent collateral revaluation logged.'}${approvalNote}`;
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
}

creditRouter.post('/assets/revaluation-requests/:id/decide', requirePortal('ADMIN'), requireSubmodule('assets:registry', 'assets:coverage'), requireCapability('canApprove'), (req, res) => {
  const { decision, notes } = (req.body || {}) as { decision?: string; notes?: unknown };
  if (decision !== 'APPROVE' && decision !== 'REJECT') return void res.status(400).json({ error: 'decision must be APPROVE or REJECT.' });
  if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) return void res.status(400).json({ error: 'Notes must be text of 1,000 characters or fewer.' });
  const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
  if (decision === 'REJECT' && !cleanNotes) return void res.status(400).json({ error: 'Give a reason for rejecting this revaluation.' });
  const db = getDb();
  const request = db.prepare(`SELECT * FROM settings_change_requests WHERE id = ? AND kind = 'ASSET_REVALUATION'`).get(String(req.params.id)) as any;
  if (!request) return void res.status(404).json({ error: 'Revaluation request not found.' });
  if (request.status !== 'PENDING') return void res.status(409).json({ error: `This revaluation is already ${String(request.status).toLowerCase()}.` });
  const payload = JSON.parse(request.payload_json) as { assetId: string; valuationKes: number; haircutPct: number | null; valuerName: string; notes: string | null };
  const existing = db.prepare(`SELECT * FROM assets_collateral WHERE id = ?`).get(payload.assetId) as any;
  if (decision === 'APPROVE' && (!existing || existing.status === 'RELEASED')) return void res.status(409).json({ error: 'This asset is no longer active, so the revaluation cannot be applied.' });
  const gate = runInTx(db, () => gateDecision(db, 'COLLATERAL_REVALUATION', request.id, req.auth!, request.requested_by, decision, request.payload_json));
  if ('respond' in gate) return void res.status(gate.respond.status).json(gate.respond.body);
  const now = nowNairobiISO();
  runInTx(db, () => {
    gate.proceed();
    db.prepare(`UPDATE settings_change_requests SET status=?, decided_by=?, decided_by_name=?, decided_at=?, decision_notes=? WHERE id=? AND status='PENDING'`)
      .run(decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', req.auth!.userId, req.auth!.fullName, now, cleanNotes || null, request.id);
    if (decision === 'APPROVE') {
      applyRevaluation(db, req, existing, payload, ` · Requested by ${request.requested_by_name}, approved by ${req.auth!.fullName}${gate.signers.length ? ', ' + gate.signers.join(', ') : ''}`);
    } else if (existing) {
      logCreditAudit(db, req, { correlationId: existing.id, smeId: existing.sme_id, action: 'COLLATERAL_REVALUATION_REJECTED', entityType: 'ASSET_COLLATERAL', entityId: existing.id, reason: cleanNotes });
    }
  });
  res.json({ ok: true, status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED' });
});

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
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000 || (forceOverride !== undefined && typeof forceOverride !== 'boolean')) return void res.status(400).json({ error: 'A discharge reason (up to 1,000 characters) and valid override selection are required.' });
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
    // Releasing security on a loan that is still owed needs two people: one requests, a different approver confirms.
    if (outstandingCents > 0) {
      const request = db.prepare(`SELECT id, actor_user_id FROM audit_events WHERE entity_type='ASSET_COLLATERAL' AND entity_id=?
        AND action='COLLATERAL_EARLY_RELEASE_REQUESTED' AND created_at > COALESCE((SELECT MAX(created_at) FROM audit_events
          WHERE entity_type='ASSET_COLLATERAL' AND entity_id=? AND action IN ('COLLATERAL_RELEASED','COLLATERAL_EARLY_RELEASE_CANCELLED')), '')
        ORDER BY created_at DESC, id DESC LIMIT 1`).get(assetId, assetId) as { id: string; actor_user_id: string } | undefined;
      const releaseRule = approvalControl(db, 'COLLATERAL_EARLY_RELEASE');
      if (!request && !releaseRule.allowInitiator) {
        logCreditAudit(db, req, {
          correlationId: assetId, smeId: existing.sme_id, action: 'COLLATERAL_EARLY_RELEASE_REQUESTED', entityType: 'ASSET_COLLATERAL', entityId: assetId,
          before: { status: existing.status, facilityId: existing.facility_id, outstandingCents }, after: { requested: true }, reason: dischargeReason,
        });
        return void res.status(202).json({ pendingSecondApproval: true, message: 'Early release requested. A different approver must confirm it before the collateral is released.' });
      }
      if (request) {
        const gate = runInTx(db, () => gateDecision(db, 'COLLATERAL_EARLY_RELEASE', request.id, req.auth!, request.actor_user_id, 'APPROVE', { assetId }));
        if ('respond' in gate) return void res.status(gate.respond.status === 403 ? 409 : gate.respond.status).json(gate.respond.body);
        gate.proceed();
      }
    }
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
  async (req, res) => {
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
    let compressedFrom: { bytes: number; sha256: string } | undefined;
    if (fileBase64 !== undefined) {
      if (typeof fileBase64 !== 'string' || !fileBase64.length || Buffer.byteLength(fileBase64, 'base64') > MAX_RISK_DOC_BYTES) {
        res.status(400).json({ error: `Select a non-empty file up to ${MAX_UPLOAD_MB} MB.` });
        return;
      }
      bytes = Buffer.from(fileBase64, 'base64');
      if (bytes.length === 0 || fileBase64.length % 4 || Buffer.byteLength(fileBase64, 'base64') !== bytes.length) {
        res.status(400).json({ error: 'Invalid evidence file encoding.' });
        return;
      }
      ({ bytes, compressedFrom } = await compressUpload(bytes));
    }
    if (typeof title !== 'string' || typeof fileName !== 'string' || !title.trim() || !fileName.trim()) {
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
    const storedName = safeUploadName(fileName);
    const sha256 = bytes ? crypto.createHash('sha256').update(bytes).digest('hex') : null;
    runInTx(db, () => {
      db.prepare(
        `INSERT INTO documents (id, subject_type, subject_id, doc_type, title, file_name, status, verified_by, expiry_date, version, uploaded_by, created_at)
         VALUES (?, 'COLLATERAL', ?, ?, ?, ?, 'PENDING', NULL, ?, 1, ?, ?)`
      ).run(docId, assetId, docType || 'VALUATION_REPORT', title.trim(), storedName, expiryDate || null, req.auth!.userId, now);
      if (bytes) db.prepare('INSERT INTO collateral_document_files (document_id, sha256, content) VALUES (?, ?, ?)').run(docId, sha256, bytes);

      db.prepare(
        `INSERT INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
         VALUES (?, ?, 'DOCUMENT_ADDED', NULL, ?, ?, ?, ?)`
      ).run(newId('cevt'), assetId, `${docType || 'VALUATION_REPORT'}: ${storedName}`, `Attached "${title.trim()}" to collateral dossier.`, req.auth!.fullName, now);

      logCreditAudit(db, req, {
        correlationId: docId,
        smeId: existing.sme_id,
        action: 'COLLATERAL_DOCUMENT_ADDED',
        entityType: 'ASSET_COLLATERAL',
        entityId: assetId,
        after: { docId, docType: docType || 'VALUATION_REPORT', fileName: storedName, sha256, byteLength: bytes?.length || 0, compressedFrom },
        reason: `Attached "${title.trim()}" to collateral dossier.`,
      });
    });

    res.status(201).json({ document: db.prepare(`SELECT * FROM documents WHERE id = ?`).get(docId) });
  }
);
