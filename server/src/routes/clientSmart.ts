import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from '../domain/uploadLimit.js';
import { compressUpload } from '../domain/compressUpload.js';
import { companyClient } from '../domain/clientOwner.js';
import { queuedReview, startPageReviews } from '../domain/pageReviewQueue.js';
import { reviewDocument, readPdfStatement } from '../domain/documentReview.js';
import { explainCredit } from '../domain/creditExplanation.js';
import { latestCrbEvidence } from '../domain/crbEvidence.js';
import { checklistHas, scoringChecklist } from '../domain/scoringChecklist.js';
import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requirePortal, requireSubmodule, requireCapability } from '../middleware/auth.js';
import {
  addCalendarDaysISO,
  kesToCents,
  nowNairobiISO,
  todayNairobiISO,
} from '../domain/money.js';
import { postJournal } from '../domain/ledgerEngine.js';
import { parseStatementCsv, type ParsedStatementSummary } from '../domain/statementParser.js';
import {
  evaluateCreditScorecardV1,
  type AlternativeDataInputs,
  type PaymentWindowInput,
} from '../domain/creditScoringEngine.js';

export const clientSmartRouter = Router();
// MKASH staff need credit access; customer roles need the right for each change.
clientSmartRouter.use(requireAuth, requirePortal('CLIENT', 'SME', 'ADMIN'), requireSubmodule('credit:applications', 'credit:affordability', 'credit:decisions'));

const MAX_DOC_BYTES = MAX_UPLOAD_BYTES;
const SECRET_MASK = '••••••••••••';

const DOC_CATEGORY_TO_PILLAR: Record<
  string,
  'CAT1_STATEMENTS' | 'CAT2_FINANCIALS' | 'CAT3_COMPANY' | 'CAT4_CRB' | 'COLLATERAL'
> = {
  MPESA_STATEMENT: 'CAT1_STATEMENTS',
  BANK_STATEMENT: 'CAT1_STATEMENTS',
  MANAGEMENT_ACCOUNTS: 'CAT2_FINANCIALS',
  AUDITED_FINANCIALS: 'CAT2_FINANCIALS',
  MRR_CONTRACTS: 'CAT2_FINANCIALS',
  COMPANY_CR12: 'CAT3_COMPANY',
  CERT_INCORPORATION: 'CAT3_COMPANY',
  KRA_PIN: 'CAT3_COMPANY',
  KRA_TCC: 'CAT3_COMPANY',
  KRA_PIN_TCC: 'CAT3_COMPANY',
  NATIONAL_ID: 'CAT3_COMPANY',
  BUSINESS_PERMIT: 'CAT3_COMPANY',
  ISP_CAK_LICENCE: 'CAT3_COMPANY',
  CRB_REPORT: 'CAT4_CRB',
  COLLATERAL_DOC: 'COLLATERAL',
  OTHER: 'COLLATERAL',
};

interface SmartOwner {
  ownerType: 'CLIENT' | 'SME';
  ownerId: string;
}

function resolveSmartOwner(req: Request, res: Response): SmartOwner | null {
  if (companyClient(req.auth!)) return {ownerType:'SME',ownerId:req.auth!.smeId!};
  if (req.auth!.portal === 'CLIENT') {
    if (!req.auth!.individualId) {
      res.status(403).json({ error: 'Individual profile not linked to this session.' });
      return null;
    }
    return { ownerType: 'CLIENT', ownerId: req.auth!.individualId };
  }
  if (req.auth!.portal === 'SME') {
    if (!req.auth!.smeId) {
      res.status(403).json({ error: 'SME profile not linked to this session.' });
      return null;
    }
    return { ownerType: 'SME', ownerId: req.auth!.smeId };
  }

  const requestedType = String(req.query.ownerType || req.body?.ownerType || 'CLIENT').toUpperCase();
  const ownerType: 'CLIENT' | 'SME' = requestedType === 'SME' ? 'SME' : 'CLIENT';
  const ownerId = String(req.query.ownerId || req.body?.ownerId || '').trim();
  const table = ownerType === 'SME' ? 'smes' : 'individual_customers';
  if (!ownerId || !getDb().prepare('SELECT 1 FROM ' + table + ' WHERE id=?').get(ownerId)) {
    res.status(400).json({error:'Select an existing borrower explicitly.'});
    return null;
  }
  return { ownerType, ownerId };
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function formatScoringDoc(row: any) {
  const extracted = parseJsonSafe<Record<string, any> | null>(row.extracted_json, null);
  if (extracted?.type === 'PARSED_STATEMENT_CSV') {
    extracted.reconciledWithinTolerance = extracted.reconciliation?.status === 'RECONCILED';
  }
  return {
    ...row,
    extracted,
  };
}

function formatScoringRun(row: any) {
  return {
    ...row,
    pillars: parseJsonSafe(row.pillars_json, []),
    timing: parseJsonSafe(row.timing_json, null),
    reasonCodes: parseJsonSafe(row.reason_codes_json, { positive: [], negative: [], hard_stop_flags: [] }),
  };
}

// =============================================================================
// PART A: CLIENT / SME AUTONOMOUS AI CREDIT SCORING
// =============================================================================

clientSmartRouter.get('/scoring', (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;

  const db = getDb();
  const docs = db
    .prepare(
      `SELECT * FROM client_ai_scoring_docs
       WHERE owner_type = ? AND owner_id = ?
       ORDER BY created_at DESC`
    )
    .all(owner.ownerType, owner.ownerId)
    .map(formatScoringDoc);

  const runs = db
    .prepare(
      `SELECT * FROM client_ai_scoring_runs
       WHERE owner_type = ? AND owner_id = ?
       ORDER BY version DESC, created_at DESC`
    )
    .all(owner.ownerType, owner.ownerId)
    .map(formatScoringRun);

  const checklist = scoringChecklist(db, owner);
  const complete = (key: string) => checklist.some((p) => p.key === key && p.done);
  const checklistCoverage = {
    statements: complete('statements'),
    financials: complete('financials'),
    companyCompliance: complete('companyCompliance'),
    crb: complete('crb'),
    collateral: docs.some((d: any) => d.policy_pillar === 'COLLATERAL'),
    totalDocs: docs.length,
  };

  res.json({
    owner,
    documents: docs,
    runs,
    latestRun: runs[0] || null,
    checklistCoverage,
    checklist,
  });
});

clientSmartRouter.post('/scoring/documents', requireCapability('canAdd'), async (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;

  const { docCategory, title, fileName, mimeType, contentBase64, coverageMonths } = req.body as {
    docCategory?: string;
    title?: string;
    fileName?: string;
    mimeType?: string;
    contentBase64?: string;
    coverageMonths?: number;
  };

  if (!docCategory || !DOC_CATEGORY_TO_PILLAR[docCategory]) {
    res.status(400).json({ error: 'Valid Policy v1.0 docCategory is required.' });
    return;
  }
  if (!title?.trim() || !fileName?.trim() || !contentBase64) {
    res.status(400).json({ error: 'title, fileName, and file contentBase64 are required.' });
    return;
  }

  const rawBase64 = contentBase64.includes(',') ? contentBase64.split(',').pop() || '' : contentBase64;
  const buf = Buffer.from(rawBase64, 'base64');
  if (buf.length === 0) {
    res.status(400).json({ error: 'Uploaded file is empty.' });
    return;
  }
  if (buf.length > MAX_DOC_BYTES) {
    res.status(400).json({ error: `Choose a file of up to ${MAX_UPLOAD_MB} MB.` });
    return;
  }

  const safeName = fileName.trim();
  const resolvedMime =
    mimeType?.trim() ||
    (safeName.toLowerCase().endsWith('.csv')
      ? 'text/csv'
      : safeName.toLowerCase().endsWith('.pdf')
      ? 'application/pdf'
      : 'application/octet-stream');

  const isCsv =
    safeName.toLowerCase().endsWith('.csv') ||
    resolvedMime.includes('csv') ||
    resolvedMime === 'text/plain';

  let parsedStatement: ParsedStatementSummary | null = null;
  if (isCsv && ['MPESA_STATEMENT', 'BANK_STATEMENT'].includes(docCategory)) {
    parsedStatement = parseStatementCsv(buf.toString('utf8'));
    if (!parsedStatement) {
      res.status(400).json({ error: 'Statement CSV must contain dated transactions with credit, debit or signed amount columns.' });
      return;
    }
  }

  const pdfStatement = !parsedStatement && ['BANK_STATEMENT','MPESA_STATEMENT'].includes(docCategory)
    ? await readPdfStatement(buf) : null;
  const isPdf = buf.subarray(0,5).toString() === '%PDF-';
  const documentReview = isPdf ? queuedReview : await reviewDocument(buf, resolvedMime, safeName);
  const { bytes: stored, compressedFrom } = await compressUpload(buf);
  const sha256Hash = crypto.createHash('sha256').update(stored).digest('hex');
  const extractedObj = parsedStatement
    ? {
        type: 'PARSED_STATEMENT_CSV',
        ...parsedStatement, documentReview,
      }
    : { ...pdfStatement, type: 'NON_CSV_DOCUMENT', documentReview, compressedFrom, summaryNote: 'Uploaded for evidence review.', detectedSignals: [] };

  const effectiveCoverage =
    parsedStatement?.monthsCovered ?? pdfStatement?.monthsCovered ?? Number(coverageMonths || 0);

  const pillar = DOC_CATEGORY_TO_PILLAR[docCategory];
  const id = newId('scdoc');
  const now = nowNairobiISO();
  const db = getDb();

  runInTx(db, () => {
  db.prepare(
    `INSERT INTO client_ai_scoring_docs (
      id, owner_type, owner_id, doc_category, policy_pillar, title, file_name, mime_type,
      file_size_bytes, sha256_hash, coverage_months, extracted_json, ai_status, uploaded_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PARSED', ?, ?)`
  ).run(
    id,
    owner.ownerType,
    owner.ownerId,
    docCategory,
    pillar,
    title.trim(),
    safeName,
    resolvedMime,
    stored.length,
    sha256Hash,
    effectiveCoverage,
    JSON.stringify(extractedObj),
    req.auth!.fullName,
    now
  );

  // Keep every original: evidence nobody can open again cannot be checked.
  db.prepare('INSERT INTO scoring_pdf_sources(document_id,content) VALUES (?,?)').run(id,stored);
  });
  if (isPdf) startPageReviews(db);
  const row = db.prepare(`SELECT * FROM client_ai_scoring_docs WHERE id = ?`).get(id);
  res.status(201).json({ document: formatScoringDoc(row) });
});

clientSmartRouter.get('/scoring/documents/:docId/page-review', (req,res) => {
  const owner = resolveSmartOwner(req,res);
  if (!owner) return;
  const row = getDb().prepare("SELECT json_extract(extracted_json,'$.documentReview') AS review FROM client_ai_scoring_docs WHERE id=? AND owner_type=? AND owner_id=?").get(String(req.params.docId),owner.ownerType,owner.ownerId);
  if (!row) { res.sendStatus(404); return; }
  res.json({review:JSON.parse(String(row.review))});
});

clientSmartRouter.get('/scoring/documents/:docId/source', (req,res) => {
  const owner = resolveSmartOwner(req,res);
  if (!owner) return;
  const row = getDb().prepare('SELECT s.content FROM scoring_pdf_sources s JOIN client_ai_scoring_docs d ON d.id=s.document_id WHERE d.id=? AND d.owner_type=? AND d.owner_id=?').get(String(req.params.docId),owner.ownerType,owner.ownerId);
  if (!(row?.content instanceof Uint8Array)) { res.status(404).json({error:'The original of this file was not kept. Upload it again.'}); return; }
  const original = Buffer.from(row.content);
  res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
  if (original.subarray(0,5).toString() === '%PDF-') res.type('application/pdf');
  else res.set('Content-Disposition','attachment').type('application/octet-stream');
  res.send(original);
});

clientSmartRouter.delete('/scoring/documents/:docId', requireCapability('canEdit'), (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;

  const docId = String(req.params.docId);
  const db = getDb();
  const existing = db
    .prepare(`SELECT id FROM client_ai_scoring_docs WHERE id = ? AND owner_type = ? AND owner_id = ?`)
    .get(docId, owner.ownerType, owner.ownerId);

  if (!existing) {
    res.status(404).json({ error: 'Document not found for this account.' });
    return;
  }

  const used = db.prepare(`SELECT assessment_no FROM client_ai_scoring_runs r
    JOIN json_each(r.reason_codes_json, '$.source.documents') d
    WHERE r.owner_type=? AND r.owner_id=? AND json_extract(d.value,'$.id')=? LIMIT 1`).get(owner.ownerType,owner.ownerId,docId);
  if (used) {
    res.status(409).json({error:'Retained as evidence for assessment ' + used.assessment_no + '.'});
    return;
  }
  db.prepare(`DELETE FROM client_ai_scoring_docs WHERE id = ?`).run(docId);
  res.json({ deleted: true });
});

clientSmartRouter.post('/scoring/assess', requireCapability('canAdd'), async (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;

  const {
    requestedAmountKes,
    declaredMonthlyRevenueKes,
    declaredMonthlyExpenseKes,
    yearsOperating,
  } = req.body as {
    requestedAmountKes?: number;
    declaredMonthlyRevenueKes?: number;
    declaredMonthlyExpenseKes?: number;
    yearsOperating?: number;
  };

  const db = getDb();
  const docs = db
    .prepare(
      `SELECT * FROM client_ai_scoring_docs
       WHERE owner_type = ? AND owner_id = ?
       ORDER BY created_at DESC`
    )
    .all(owner.ownerType, owner.ownerId)
    .map(formatScoringDoc);

  const numbers = [declaredMonthlyRevenueKes, declaredMonthlyExpenseKes, yearsOperating, requestedAmountKes];
  if (numbers.some(n=>n !== undefined && (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || !Number.isSafeInteger(Math.round(n*100)))) ||
      (yearsOperating !== undefined && yearsOperating > 50)) {
    res.status(400).json({error:'Enter non-negative financial amounts and up to 50 years of operation.'});
    return;
  }

  if (docs.length === 0 && !declaredMonthlyRevenueKes) {
    res.status(400).json({
      error: 'Upload at least one supporting document (e.g. M-Pesa/Bank Statement or CR12) before running AI Credit Assessment.',
    });
    return;
  }

  // Gather borrower profile, active debt service, and external verification checks
  const profile: any =
    owner.ownerType === 'SME'
      ? db.prepare(`SELECT * FROM smes WHERE id = ?`).get(owner.ownerId)
      : db.prepare(`SELECT * FROM individual_customers WHERE id = ?`).get(owner.ownerId);

  if (!profile || profile.status !== 'ACTIVE') {
    res.status(409).json({error:'An active borrower profile is required.'});
    return;
  }
  const activeFacs = db
    .prepare(
      `SELECT id, outstanding_principal_cents
       FROM facilities
       WHERE obligor_type = ? AND obligor_id = ? AND status IN ('ACTIVE','OVERDUE')`
    )
    .all(owner.ownerType === 'SME' ? 'SME' : 'INDIVIDUAL', owner.ownerId) as any[];

  const totalOutstandingKes = activeFacs.reduce(
    (s, f) => s + Math.round(Number(f.outstanding_principal_cents || 0) / 100),
    0
  );
  const existingMonthlyDebtServiceKes = Math.round(totalOutstandingKes / 6);

  const checks = db
    .prepare(
      `SELECT provider, result_status FROM verification_checks
       WHERE subject_type = ? AND subject_id = ?`
    )
    .all(owner.ownerType === 'SME' ? 'SME' : 'INDIVIDUAL', owner.ownerId) as any[];

  // Analyze uploaded documents per Policy v1.0 pillar
  const statementDocs = docs.filter((d: any) => d.policy_pillar === 'CAT1_STATEMENTS');
  const parsedStatements = statementDocs
    .map((d: any) => d.extracted)
    .filter((ex: any) => ex && ex.type === 'PARSED_STATEMENT_CSV') as ParsedStatementSummary[];

  const hasMpesaStmt = statementDocs.some((d: any) => d.doc_category === 'MPESA_STATEMENT');
  const hasBankStmt = statementDocs.some((d: any) => d.doc_category === 'BANK_STATEMENT');
  const hasStatements = statementDocs.length > 0;
  const hasFinancialDocs = docs.some((d: any) => d.policy_pillar === 'CAT2_FINANCIALS');
  const checklist = scoringChecklist(db, owner);
  const hasRegistration = checklistHas(checklist, 'COMPANY_CR12', 'CERT_INCORPORATION', 'NATIONAL_ID') ||
    docs.some((d: any) => ['COMPANY_CR12', 'CERT_INCORPORATION'].includes(d.doc_category));
  const hasKraTcc = checklistHas(checklist, 'KRA_TCC');

  const bureau = latestCrbEvidence(db, owner.ownerType === 'SME' ? 'SME' : 'INDIVIDUAL', owner.ownerId);
  const kraCheckMatched = checks.some(
    (c) => c.provider === 'KRA_PIN' && c.result_status === 'MATCHED'
  );

  // Aggregate cashflow metrics from parsed CSVs (or declared fallbacks)
  let monthlyOperatingRevenueKes = Math.max(0, Number(declaredMonthlyRevenueKes || 0));
  let monthlyOperatingExpenseKes = Math.max(0, Number(declaredMonthlyExpenseKes || 0));
  let ttmOperatingReceiptsKes = monthlyOperatingRevenueKes * 12;
  let excludedTransfersKes = 0;
  let monthlyReceiptCvPct: number | null = null;
  let recentRevenueTrendPct: number | null = null;
  let positiveCashFlowMonths6m: number | null = null;
  let paymentWindows: PaymentWindowInput[] = [];
  let reconciledWithinTolerance = false;

  if (parsedStatements.length > 0) {
    const revSum = parsedStatements.reduce((s, p) => s + Number(p.avgMonthlyRevenueKes || 0), 0);
    const expSum = parsedStatements.reduce((s, p) => s + Number(p.avgMonthlyExpenseKes || 0), 0);
    monthlyOperatingRevenueKes = Math.round(revSum / parsedStatements.length);
    monthlyOperatingExpenseKes = Math.round(expSum / parsedStatements.length);
    if (declaredMonthlyRevenueKes && declaredMonthlyRevenueKes > 0 && revSum === 0) {
      monthlyOperatingRevenueKes = declaredMonthlyRevenueKes;
    }
    const maxMonths = parsedStatements.reduce((m, p) => Math.max(m, Number(p.monthsCovered || 1)), 1);
    const totalCreds = parsedStatements.reduce((s, p) => s + Number(p.totalCreditsKes || 0), 0);
    ttmOperatingReceiptsKes =
      maxMonths >= 12 ? totalCreds : Math.round(monthlyOperatingRevenueKes * 12);
    excludedTransfersKes = parsedStatements.reduce((s, p) => s + Number(p.excludedTransfersKes || 0), 0);

    const primary = parsedStatements[0];
    monthlyReceiptCvPct = primary.monthlyReceiptCvPct;
    recentRevenueTrendPct = primary.recentRevenueTrendPct;
    positiveCashFlowMonths6m = primary.positiveCashFlowMonths6m;
    reconciledWithinTolerance = statementDocs.length === parsedStatements.length && parsedStatements.every((p) => p.reconciliation?.status === 'RECONCILED');
    paymentWindows = primary.paymentWindows;
  } else {
    ttmOperatingReceiptsKes = monthlyOperatingRevenueKes * 12;
  }

  const coverageMonths =
    parsedStatements.reduce((max, statement) => Math.max(max, statement.monthsCovered), 0);

  // Estimate DSCR & capacity BEFORE final scorecard so proposed instalment matches realistic request
  const monthlyFreeCash = Math.max(
    0,
    monthlyOperatingRevenueKes - monthlyOperatingExpenseKes - existingMonthlyDebtServiceKes
  );
  const provisionalArrCapKes = Math.round(monthlyOperatingRevenueKes * 12 * 0.7);
  const provisionalDscrCapKes = Math.round((monthlyFreeCash / 1.25) * 6);
  const targetReqKes =
    Number(requestedAmountKes || 0) > 0
      ? Number(requestedAmountKes)
      : Math.max(100000, Math.min(provisionalArrCapKes, provisionalDscrCapKes));
  const proposedMonthlyInstalmentKes = Math.max(1000, Math.round((targetReqKes * 1.15) / 6));

  // Build Policy v1.0 AlternativeDataInputs from uploaded documents
  // Missing evidence remains unscored. A declaration or file category is not verification.
  const cash = parsedStatements.length === 1 && reconciledWithinTolerance ? parsedStatements[0].cashMetrics : null;
  const mrr = cash?.mrrKes ?? null;
  const repeatableReceiptsPct = mrr !== null && monthlyOperatingRevenueKes > 0
    ? Math.min(100, 100 * mrr / monthlyOperatingRevenueKes) : null;


  const inputs: AlternativeDataInputs = {
    statementCoverageMonths: coverageMonths,
    statementIntegrityConcern: false,
    reconciledWithinTolerance,
    excludedTransfersKes,
    excludedFinancingKes: 0,

    // Cat 1: Bank & M-Pesa (40 pts)
    verifiedOperatingInflowsPct: null,
    repeatableReceiptsPct,
    credibleBusinessCycleEvidence: reconciledWithinTolerance,
    recentRevenueTrendPct,
    monthlyReceiptCvPct,
    peakWindowRepeatPct: null,
    shortfallMonthsCount: 0, // No override without evidence. Peak repeat data is unscored above.
    topCustomerSharePct: null,
    liquidityBufferDays: null,
    debtPaymentConduct: null,

    // Cat 2: Revenue vs Expenses (25 pts)
    ttmOperatingReceiptsKes,
    recurringRevenueEvidenced: mrr !== null && mrr > 0,
    mrrVerifiedKes: mrr,
    monthlyOperatingRevenueKes,
    monthlyOperatingExpenseKes,
    existingMonthlyDebtServiceKes,
    proposedMonthlyInstalmentKes,
    expenseCvPct: null,
    materialUnexplainedExpenseSpikes: false,
    positiveCashFlowMonths6m,
    expenseVerifiedPct: null,

    // Cat 3: Company Structure & Resilience (20 pts)
    keyPersonContinuityScore: null,
    managementDelegationScore: null,
    financialControlsScore: null,
    supplierResilienceScore: null,
    registrationComplianceScore: null,
    legalEligibilityBreach: false,

    // Cat 4: CRB Status (10 pts)
    crbHistoryBand: bureau?.findings.crbHistoryBand ?? null,
    crbCurrentArrearsBand: bureau?.findings.crbCurrentArrearsBand ?? null,
    crbDirectorsBand: bureau?.findings.crbDirectorsBand ?? null,
    crbObligationsConsistent: bureau?.findings.crbObligationsConsistent ?? null,
    crbNoRecentUnresolved24m: bureau?.findings.crbNoRecentUnresolved24m ?? null,
    crbUnderActiveDispute: bureau?.findings.crbUnderActiveDispute ?? false,

    // Cat 5: Years Operating (5 pts)
    verifiedYearsOperating: null,

    paymentWindows,

    confidenceComponents: {
      coverageAndRecency: coverageMonths >= 12 ? 24 : coverageMonths >= 6 ? 20 : coverageMonths > 0 ? 12 : 4,
      sourceProvenance: (hasMpesaStmt ? 9 : 0) + (hasBankStmt ? 9 : 0) + (parsedStatements.length > 0 ? 2 : 6),
      reconciliation: reconciledWithinTolerance ? 18 : 0,
      transactionClassification: parsedStatements.length > 0 ? 13 : hasFinancialDocs ? 10 : 5,
      crossSourceConsistency: hasMpesaStmt && (hasBankStmt || hasFinancialDocs) ? 9 : hasStatements ? 6 : 3,
      identityDocumentConsistency: (hasRegistration ? 5 : 0) + (hasKraTcc || kraCheckMatched ? 5 : 2),
    },

    requestedAmountKes: targetReqKes,
    tenorDays: targetReqKes >= 1000000 ? 360 : 180,
  };

  const result = evaluateCreditScorecardV1(inputs);

  const crbPillar = result.category_scores.find(p => p.category === 4);
  if (bureau && crbPillar) {
    for (const factor of crbPillar.factors) factor.evidenceRef = bureau.reference + ' (' + bureau.id + ')';
  }

  // Compute Qualifying Credit Limit (KES)
  // Missing evidence must never be scaled up into a full policy score.
  const effectiveScore = result.policy_score ?? result.assessed_points;

  const arr70CapKes: number =
    (result.financial_metrics.arr_70pct_cap_kes ?? 0) > 0
      ? Number(result.financial_metrics.arr_70pct_cap_kes)
      : provisionalArrCapKes;
  const dscrCapKes = Math.max(0, provisionalDscrCapKes);

  const scoreMultiplier =
    effectiveScore >= 80 ? 1.0 : effectiveScore >= 65 ? 0.85 : effectiveScore >= 50 ? 0.6 : 0.35;

  let qualifyingLimitKes = 0;
  if (reconciledWithinTolerance && bureau && bureau.findings.crbHistoryBand !== 'CURRENT_90_PLUS_DEFAULT'
      && bureau.findings.crbCurrentArrearsBand !== 'ACTIVE_30_PLUS_OR_DEFAULT'
      && bureau.findings.crbDirectorsBand !== 'ACTIVE_ADVERSE' && coverageMonths >= 6 && result.reason_codes.hard_stop_flags.length === 0 && dscrCapKes > 0 && arr70CapKes > 0) {
    const bindingCap = Math.min(arr70CapKes, dscrCapKes);
    qualifyingLimitKes = Math.floor((bindingCap * scoreMultiplier) / 10000) * 10000;
  }

  const recommendedTenorDays = qualifyingLimitKes >= 1000000 ? 360 : 180;
  const estimatedMonthlyKes =
    qualifyingLimitKes > 0
      ? Math.round((qualifyingLimitKes * 1.15) / (recommendedTenorDays / 30))
      : 0;
  const estimatedDailySplitKes =
    estimatedMonthlyKes > 0 ? Math.ceil(estimatedMonthlyKes / 30) : 0;

  const explanation = await explainCredit(result, 'borrower', qualifyingLimitKes);

  const source = {
    actorId:req.auth!.userId, ownerId:owner.ownerId, ownerType:owner.ownerType,
    documents:docs.map(d=>({id:d.id,sha256:d.sha256_hash,category:d.doc_category})),
    checklist:checklist.flatMap(p=>p.items.map(i=>({key:i.key,state:i.state,source:i.source}))),
    bureauId:bureau?.id ?? null, declared:{yearsOperating,declaredMonthlyRevenueKes,declaredMonthlyExpenseKes,requestedAmountKes},
    existingMonthlyDebtServiceEstimateKes:existingMonthlyDebtServiceKes, facilities:activeFacs,
  };
  // The explanation provider can yield while evidence changes in another session.
  const current = db.prepare('SELECT id,sha256_hash FROM client_ai_scoring_docs WHERE owner_type=? AND owner_id=?')
    .all(owner.ownerType,owner.ownerId);
  if (current.length!==docs.length || !current.every(row=>docs.some(d=>d.id===row.id && d.sha256_hash===row.sha256_hash)) ||
      latestCrbEvidence(db,owner.ownerType==='SME'?'SME':'INDIVIDUAL',owner.ownerId)?.id !== bureau?.id) {
    res.status(409).json({error:'Evidence changed during assessment. Refresh and run again.'});
    return;
  }
  const prevVer = db
    .prepare(
      `SELECT COALESCE(MAX(version), 0) AS max_ver
       FROM client_ai_scoring_runs WHERE owner_type = ? AND owner_id = ?`
    )
    .get(owner.ownerType, owner.ownerId) as { max_ver: number };
  const nextVer = Number(prevVer?.max_ver || 0) + 1;
  const totalRunsCnt = (
    db.prepare(`SELECT COUNT(*) AS cnt FROM client_ai_scoring_runs`).get() as { cnt: number }
  ).cnt;
  const id = newId('scrun');
  const assessmentNo = `SCORE-AI-${String(totalRunsCnt + 101).padStart(4, '0')}`;
  const now = nowNairobiISO();

  runInTx(db, () => {
  db.prepare(
    `INSERT INTO client_ai_scoring_runs (
      id, assessment_no, owner_type, owner_id, version, policy_score, assessed_points, assessed_max,
      is_provisional, risk_grade, score_band, data_confidence, decision_status,
      qualifying_limit_cents, arr_70_cap_cents, dscr_cap_cents, recommended_tenor_days,
      estimated_monthly_cents, estimated_daily_split_cents, ai_engine_mode, ai_narrative,
      pillars_json, timing_json, reason_codes_json, documents_used_count, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    assessmentNo,
    owner.ownerType,
    owner.ownerId,
    nextVer,
    result.policy_score,
    result.assessed_points,
    result.assessed_max,
    result.is_provisional ? 1 : 0,
    result.risk_grade,
    result.score_band,
    result.data_confidence.score,
    result.decision_status,
    kesToCents(qualifyingLimitKes),
    kesToCents(arr70CapKes),
    kesToCents(dscrCapKes),
    recommendedTenorDays,
    kesToCents(estimatedMonthlyKes),
    kesToCents(estimatedDailySplitKes),
    explanation.provider === 'Groq' ? 'Groq / ' + explanation.model + ' / ' + explanation.promptVersion : 'Policy summary / ' + explanation.promptVersion,
    explanation.text,
    JSON.stringify(result.category_scores),
    JSON.stringify(result.payment_timing),
    JSON.stringify({...result.reason_codes,source}),
    docs.length,
    req.auth!.fullName,
    now
  );

  db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,created_at)
    VALUES (?,?,?,?,?,'BORROWER_ASSESSED','CREDIT_ASSESSMENT',?,?,?)`)
    .run(newId('aud'),assessmentNo,req.auth!.userId,req.auth!.role,req.auth!.portal,id,
      JSON.stringify({ownerId:owner.ownerId,ownerType:owner.ownerType,assessmentNo,documentIds:docs.map(d=>d.id),bureauId:source.bureauId}),now);
  });
  const saved = db.prepare(`SELECT * FROM client_ai_scoring_runs WHERE id = ?`).get(id);
  res.status(201).json({ run: formatScoringRun(saved), scorecard: result });
});

// =============================================================================
// PART B: AUTOMATED PAYBILL SPLIT PAYMENTS & 11:00 PM EAT SWEEP ENGINE
// =============================================================================

function computeMpesaB2bFeeCents(amountCents: number): number {
  if (amountCents <= 0) return 0;
  if (amountCents <= 50000) return 1500;
  if (amountCents <= 250000) return 3500;
  if (amountCents <= 1000000) return 7500;
  if (amountCents <= 3500000) return 10500;
  return 11000;
}

// Manual scenario inputs do not carry provider settlement evidence.
function splitSimulationEnabled() {
  const main = getDb().prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get();
  return main?.file === '' && process.env.NODE_ENV !== 'production';
}

function maskMandate(row: any) {
  if (!row) return null;
  return {
    ...row,
    preferences: row.setup_preferences ? JSON.parse(row.setup_preferences) : null,
    hasSecret: Boolean(row.daraja_consumer_secret),
    hasPasskey: Boolean(row.daraja_passkey),
    daraja_consumer_secret: row.daraja_consumer_secret ? SECRET_MASK : '',
    daraja_passkey: row.daraja_passkey ? SECRET_MASK : '',
  };
}

function ensureDailyCycle(db: ReturnType<typeof getDb>, mandate: any, cycleDate: string) {
  let cycle = db
    .prepare(`SELECT * FROM split_payment_daily_cycles WHERE mandate_id = ? AND cycle_date = ?`)
    .get(mandate.id, cycleDate) as any;

  if (!cycle) {
    const prior = db
      .prepare(
        `SELECT carry_forward_out_cents FROM split_payment_daily_cycles
         WHERE mandate_id = ? AND cycle_date < ?
         ORDER BY cycle_date DESC LIMIT 1`
      )
      .get(mandate.id, cycleDate) as { carry_forward_out_cents: number } | undefined;

    const carryIn = Number(prior?.carry_forward_out_cents || 0);
    const totalReq = Number(mandate.daily_target_cents || 0) + carryIn;
    const fee =
      carryIn > 0 ? computeMpesaB2bFeeCents(totalReq) : Number(mandate.mpesa_charge_cents || 0);

    const id = newId('spcyc');
    db.prepare(
      `INSERT INTO split_payment_daily_cycles (
        id, mandate_id, cycle_date, daily_target_cents, carry_forward_in_cents,
        total_required_cents, mpesa_charge_cents, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'LISTENING', ?)`
    ).run(
      id,
      mandate.id,
      cycleDate,
      mandate.daily_target_cents,
      carryIn,
      totalReq,
      fee,
      nowNairobiISO()
    );

    cycle = db.prepare(`SELECT * FROM split_payment_daily_cycles WHERE id = ?`).get(id);
  }
  return cycle;
}

function recordSplitPaymentToFacilityAndGl(
  db: ReturnType<typeof getDb>,
  params: {
    facilityId: string | null;
    amountCents: number;
    externalRef: string;
    valueDate: string;
    actorUserId: string;
    notes: string;
  }
) {
  if (!params.facilityId || params.amountCents <= 0) return null;
  const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(params.facilityId) as any;
  if (!fac) return null;

  const rcpId = newId('rcp');
  const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM payment_receipts`).get() as { cnt: number }).cnt;
  const rcpNo = `RCP-2026-${String(cnt + 1).padStart(3, '0')}`;
  const now = nowNairobiISO();

  db.prepare(
    `INSERT INTO payment_receipts (
      id, receipt_no, facility_id, drawdown_id, obligor_type, obligor_id, obligor_name,
      channel, external_ref, amount_cents, value_date, clearing_status, allocated_cents,
      proof_notes, recorded_by, cleared_by, created_at
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, 'MPESA', ?, ?, ?, 'CLEARED', ?, ?, ?, ?, ?)`
  ).run(
    rcpId,
    rcpNo,
    fac.id,
    fac.obligor_type,
    fac.obligor_id,
    fac.obligor_name,
    params.externalRef,
    params.amountCents,
    params.valueDate,
    params.amountCents,
    params.notes,
    params.actorUserId,
    params.actorUserId,
    now
  );

  const nextOut = Math.max(0, Number(fac.outstanding_principal_cents || 0) - params.amountCents);
  db.prepare(
    `UPDATE facilities
     SET outstanding_principal_cents = ?, status = CASE WHEN ? = 0 THEN 'SETTLED' ELSE status END
     WHERE id = ?`
  ).run(nextOut, nextOut, fac.id);

  const recAcct =
    fac.product_family === 'PAYROLL_FINANCING'
      ? '1220'
      : fac.product_family === 'DIGITAL_INFRASTRUCTURE'
      ? '1240'
      : fac.obligor_type === 'INDIVIDUAL'
      ? '1250'
      : '1230';

  postJournal(db, {
    sourceModule: 'PAYMENTS',
    sourceEventId: rcpId,
    description: `Split Payment M-Pesa auto-deduction ${rcpNo} for ${fac.facility_no}`,
    postedBy: params.actorUserId,
    postingDate: params.valueDate,
    lines: [
      {
        accountCode: '1020',
        debitCents: params.amountCents,
        subledgerRef: params.externalRef,
        memo: 'M-Pesa Paybill split deduction settled',
      },
      {
        accountCode: recAcct,
        creditCents: params.amountCents,
        subledgerRef: `FAC:${fac.id}`,
        memo: 'Split Payment facility principal reduction',
      },
    ],
  });

  return db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(rcpId);
}

clientSmartRouter.get('/split-payments', (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;

  const db = getDb();
  const obligorType = owner.ownerType === 'SME' ? 'SME' : 'INDIVIDUAL';
  const facilities = db
    .prepare(
      `SELECT * FROM facilities
       WHERE obligor_type = ? AND obligor_id = ?
       ORDER BY created_at DESC`
    )
    .all(obligorType, owner.ownerId);

  const mandateRow = db
    .prepare(`SELECT * FROM split_payment_mandates WHERE owner_type = ? AND owner_id = ?`)
    .get(owner.ownerType, owner.ownerId) as any;

  let todayCycle = null;
  let cycles: any[] = [];
  let events: any[] = [];

  if (mandateRow) {
    if (splitSimulationEnabled() && mandateRow.status === 'ACTIVE') {
      todayCycle = ensureDailyCycle(db, mandateRow, todayNairobiISO());
    } else {
      todayCycle = db
        .prepare(`SELECT * FROM split_payment_daily_cycles WHERE mandate_id = ? AND cycle_date = ?`)
        .get(mandateRow.id, todayNairobiISO());
    }
    cycles = db
      .prepare(
        `SELECT * FROM split_payment_daily_cycles
         WHERE mandate_id = ?
         ORDER BY cycle_date DESC LIMIT 30`
      )
      .all(mandateRow.id);
    events = db
      .prepare(
        `SELECT * FROM split_payment_events
         WHERE mandate_id = ?
         ORDER BY created_at DESC LIMIT 50`
      )
      .all(mandateRow.id);
  }

  res.json({
    owner,
    ritchPaybillNo: '4092811',
    simulationEnabled: splitSimulationEnabled(),
    sweepCutoffEat: '23:00',
    mandate: maskMandate(mandateRow),
    facilities,
    todayCycle,
    cycles,
    events,
  });
});

clientSmartRouter.put('/split-payments/mandate', requireCapability('canEdit'), (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;

  const b = req.body as {
    preferences?: { shortcodeType?: string; satisfied?: boolean; shielded?: boolean; carry?: boolean };
    facilityId?: string | null;
    companyPaybillNo?: string;
    companyAccountName?: string;
    ritchWhitelisted?: boolean;
    darajaConsumerKey?: string;
    darajaConsumerSecret?: string;
    darajaPasskey?: string;
    darajaInitiatorName?: string;
    webhookUrl?: string;
    monthlyInstalmentKes?: number;
    billingCycleDays?: number;
    mpesaChargeKes?: number;
    status?: 'DRAFT' | 'ACTIVE' | 'PAUSED';
  };

  const textOk = (v: unknown, max: number) => v === undefined || v === null || (typeof v === 'string' && v.length <= max);
  if (!textOk(b.companyPaybillNo, 20) || !textOk(b.companyAccountName, 120) || !textOk(b.darajaConsumerKey, 200)
    || !textOk(b.darajaConsumerSecret, 200) || !textOk(b.darajaPasskey, 200) || !textOk(b.darajaInitiatorName, 80)
    || !textOk(b.webhookUrl, 300) || !textOk(b.facilityId, 64)) {
    res.status(400).json({ error: 'Mandate fields must be text within their length limits.' });
    return;
  }
  if (!b.companyPaybillNo?.trim() || !b.companyAccountName?.trim()) {
    res.status(400).json({ error: 'companyPaybillNo and companyAccountName are required.' });
    return;
  }
  if (!/^\d{5,7}$/.test(b.companyPaybillNo.trim())) {
    res.status(400).json({ error: 'Company Paybill or Till number must be 5 to 7 digits.' });
    return;
  }
  if (b.webhookUrl?.trim() && !/^https:\/\/[^\s]+$/i.test(b.webhookUrl.trim())) {
    res.status(400).json({ error: 'Webhook URL must start with https://.' });
    return;
  }
  if (!splitSimulationEnabled() && (b.darajaConsumerSecret || b.darajaPasskey)) {
    res.status(409).json({error:'Secret entry is disabled until secure live onboarding is available.'});
    return;
  }
  if (b.status === 'ACTIVE' && !splitSimulationEnabled()) {
    res.status(409).json({ error: 'Activation requires verified Daraja integration.' });
    return;
  }
  const monthlyKes = Number(b.monthlyInstalmentKes || 0);
  if (!Number.isFinite(monthlyKes) || monthlyKes <= 0) {
    res.status(400).json({ error: 'Positive monthlyInstalmentKes is required.' });
    return;
  }

  const db = getDb();
  if (b.facilityId) {
    const obligorType = owner.ownerType === 'SME' ? 'SME' : 'INDIVIDUAL';
    const fac = db
      .prepare(`SELECT id FROM facilities WHERE id = ? AND obligor_type = ? AND obligor_id = ?`)
      .get(b.facilityId, obligorType, owner.ownerId);
    if (!fac) {
      res.status(403).json({ error: 'Selected facility does not belong to this borrower.' });
      return;
    }
  }

  const existing = db
    .prepare(`SELECT * FROM split_payment_mandates WHERE owner_type = ? AND owner_id = ?`)
    .get(owner.ownerType, owner.ownerId) as any;

  const monthlyCents = kesToCents(monthlyKes);
  const cycleDays = Math.max(1, Math.min(31, Number(b.billingCycleDays || 30)));
  const dailyTargetCents = Math.ceil(monthlyCents / cycleDays);
  const mpesaChargeCents =
    b.mpesaChargeKes !== undefined && Number(b.mpesaChargeKes) >= 0
      ? kesToCents(Number(b.mpesaChargeKes))
      : computeMpesaB2bFeeCents(dailyTargetCents);

  const secret =
    b.darajaConsumerSecret && b.darajaConsumerSecret !== SECRET_MASK
      ? b.darajaConsumerSecret.trim()
      : existing?.daraja_consumer_secret || null;
  const passkey =
    b.darajaPasskey && b.darajaPasskey !== SECRET_MASK
      ? b.darajaPasskey.trim()
      : existing?.daraja_passkey || null;

  const whitelistedInt = b.ritchWhitelisted ? 1 : 0;
  const nextStatus =
    b.status && ['DRAFT', 'ACTIVE', 'PAUSED'].includes(b.status)
      ? b.status === 'ACTIVE' && !whitelistedInt
        ? 'DRAFT'
        : b.status
      : splitSimulationEnabled() ? existing?.status || 'DRAFT' : 'DRAFT';
  const now = nowNairobiISO();

  const saved = runInTx(db, () => {
    let mandateId = existing?.id;
    if (!existing) {
      mandateId = newId('spmnd');
      db.prepare(
        `INSERT INTO split_payment_mandates (
          id, owner_type, owner_id, facility_id, company_paybill_no, company_account_name,
          ritch_paybill_no, ritch_whitelisted, daraja_consumer_key, daraja_consumer_secret,
          daraja_passkey, daraja_initiator_name, webhook_url, monthly_instalment_cents,
          billing_cycle_days, daily_target_cents, mpesa_charge_cents, sweep_cutoff_eat,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '4092811', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '23:00', ?, ?, ?)`
      ).run(
        mandateId,
        owner.ownerType,
        owner.ownerId,
        b.facilityId || null,
        b.companyPaybillNo!.trim(),
        b.companyAccountName!.trim(),
        whitelistedInt,
        b.darajaConsumerKey?.trim() || null,
        secret,
        passkey,
        b.darajaInitiatorName?.trim() || 'RITCH_SPLIT_API',
        b.webhookUrl?.trim() || null,
        monthlyCents,
        cycleDays,
        dailyTargetCents,
        mpesaChargeCents,
        nextStatus,
        now,
        now
      );
    } else {
      db.prepare(
        `UPDATE split_payment_mandates SET
          facility_id = ?, company_paybill_no = ?, company_account_name = ?, ritch_whitelisted = ?,
          daraja_consumer_key = ?, daraja_consumer_secret = ?, daraja_passkey = ?,
          daraja_initiator_name = ?, webhook_url = ?, monthly_instalment_cents = ?,
          billing_cycle_days = ?, daily_target_cents = ?, mpesa_charge_cents = ?,
          status = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        b.facilityId !== undefined ? b.facilityId || null : existing.facility_id,
        b.companyPaybillNo!.trim(),
        b.companyAccountName!.trim(),
        whitelistedInt,
        b.darajaConsumerKey !== undefined
          ? b.darajaConsumerKey.trim() || null
          : existing.daraja_consumer_key,
        secret,
        passkey,
        b.darajaInitiatorName?.trim() || existing.daraja_initiator_name,
        b.webhookUrl !== undefined ? b.webhookUrl.trim() || null : existing.webhook_url,
        monthlyCents,
        cycleDays,
        dailyTargetCents,
        mpesaChargeCents,
        nextStatus,
        now,
        mandateId
      );
    }

    if (b.preferences) {
      db.prepare('UPDATE split_payment_mandates SET setup_preferences = ? WHERE id = ?').run(
        JSON.stringify({
          shortcodeType: b.preferences.shortcodeType === 'TILL' ? 'TILL' : 'PAYBILL',
          satisfied: b.preferences.satisfied === true,
          shielded: b.preferences.shielded === true,
          carry: b.preferences.carry === true,
        }), mandateId
      );
    }
    // Sync today's LISTENING cycle if untouched so preview matches immediately
    const today = todayNairobiISO();
    const todayCyc = db
      .prepare(`SELECT * FROM split_payment_daily_cycles WHERE mandate_id = ? AND cycle_date = ?`)
      .get(mandateId, today) as any;
    if (todayCyc && todayCyc.status === 'LISTENING' && todayCyc.deducted_principal_cents === 0) {
      const nextReq = dailyTargetCents + Number(todayCyc.carry_forward_in_cents || 0);
      db.prepare(
        `UPDATE split_payment_daily_cycles
         SET daily_target_cents = ?, total_required_cents = ?, mpesa_charge_cents = ?
         WHERE id = ?`
      ).run(dailyTargetCents, nextReq, mpesaChargeCents, todayCyc.id);
    }

    return db.prepare(`SELECT * FROM split_payment_mandates WHERE id = ?`).get(mandateId);
  });

  res.json({ mandate: maskMandate(saved) });
});

clientSmartRouter.post('/split-payments/test-connection', requireCapability('canEdit'), (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;
  if (!splitSimulationEnabled()) {
    res.status(409).json({ error: 'Manual scenario posting requires an isolated test database.' });
    return;
  }

  const db = getDb();
  const mandate = db
    .prepare(`SELECT * FROM split_payment_mandates WHERE owner_type = ? AND owner_id = ?`)
    .get(owner.ownerType, owner.ownerId) as any;

  if (!mandate) {
    res.status(400).json({ error: 'Save your Paybill and Daraja API configuration first.' });
    return;
  }
  if (!mandate.ritch_whitelisted) {
    res.status(400).json({
      error: 'You must whitelist MKASH Paybill 4092811 before activating auto-deductions.',
    });
    return;
  }
  if (!mandate.daraja_consumer_key || !mandate.daraja_consumer_secret || !mandate.daraja_passkey) {
    res.status(400).json({
      error: 'Daraja Consumer Key, Consumer Secret, and Passkey are required for C2B/B2B listener handshake.',
    });
    return;
  }

  const now = nowNairobiISO();
  const today = todayNairobiISO();

  const payload = runInTx(db, () => {
    db.prepare(
      `UPDATE split_payment_mandates
       SET status = 'ACTIVE', last_tested_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(now, now, mandate.id);

    const activeMandate = db
      .prepare(`SELECT * FROM split_payment_mandates WHERE id = ?`)
      .get(mandate.id) as any;
    const todayCycle = ensureDailyCycle(db, activeMandate, today);

    db.prepare(
      `INSERT INTO split_payment_events (
        id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
      ) VALUES (?, ?, ?, 'API_CONNECTED', 0, 0, ?, ?, ?)`
    ).run(
      newId('spevt'),
      mandate.id,
      today,
      `DARAJA-${mandate.company_paybill_no}`,
      `Simulated Daraja connection for Paybill ${mandate.company_paybill_no}; MKASH 4092811 whitelisted.`,
      now
    );

    return {
      connected: true,
      mandate: maskMandate(activeMandate),
      todayCycle,
    };
  });

  res.json(payload);
});

clientSmartRouter.post('/split-payments/inflow', requireCapability('canPay'), (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;
  if (!splitSimulationEnabled()) {
    res.status(409).json({ error: 'Manual scenario posting requires an isolated test database.' });
    return;
  }

  const { amountKes, payerName, mpesaRef, cycleDate } = req.body as {
    amountKes?: number;
    payerName?: string;
    mpesaRef?: string;
    cycleDate?: string;
  };

  const amt = Number(amountKes || 0);
  if (amt <= 0) {
    res.status(400).json({ error: 'Positive amountKes is required.' });
    return;
  }

  const db = getDb();
  const mandate = db
    .prepare(`SELECT * FROM split_payment_mandates WHERE owner_type = ? AND owner_id = ?`)
    .get(owner.ownerType, owner.ownerId) as any;

  if (!mandate || mandate.status !== 'ACTIVE' || !mandate.ritch_whitelisted) {
    res.status(400).json({
      error: 'Split Payment mandate must be ACTIVE with MKASH Paybill 4092811 whitelisted.',
    });
    return;
  }

  const targetDate = cycleDate?.trim() || todayNairobiISO();
  const inflowCents = kesToCents(amt);
  const extRef = mpesaRef?.trim() || newId('C2B');
  const prior = db.prepare(`SELECT id FROM split_payment_events
    WHERE mandate_id = ? AND event_type = 'INFLOW_RECEIVED' AND provider_ref = ?`).get(mandate.id, extRef);
  if (prior) {
    res.status(409).json({ error: 'This paybill reference has already been recorded.' });
    return;
  }
  const customer = payerName?.trim() || 'SME Paybill Customer';
  const now = nowNairobiISO();

  const out = runInTx(db, () => {
    const cycle = ensureDailyCycle(db, mandate, targetDate);
    const createdEvents: any[] = [];

    const evtInId = newId('spevt');
    db.prepare(
      `INSERT INTO split_payment_events (
        id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
      ) VALUES (?, ?, ?, 'INFLOW_RECEIVED', ?, 0, ?, ?, ?)`
    ).run(
      evtInId,
      mandate.id,
      targetDate,
      inflowCents,
      extRef,
      `Customer payment from ${customer} to Paybill ${mandate.company_paybill_no}`,
      now
    );
    createdEvents.push(db.prepare(`SELECT * FROM split_payment_events WHERE id = ?`).get(evtInId));

    let autoDeducted = false;
    let untouchedCents = 0;

    if (cycle.status === 'SATISFIED') {
      // Today's instalment already collected — do NOT touch any further Paybill inflows today!
      untouchedCents = inflowCents;
      db.prepare(
        `UPDATE split_payment_daily_cycles
         SET gross_inflows_cents = gross_inflows_cents + ?,
             untouched_sme_funds_cents = untouched_sme_funds_cents + ?
         WHERE id = ?`
      ).run(inflowCents, inflowCents, cycle.id);

      const evtUnId = newId('spevt');
      db.prepare(
        `INSERT INTO split_payment_events (
          id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
        ) VALUES (?, ?, ?, 'EXCESS_UNTOUCHED', ?, 0, ?, ?, ?)`
      ).run(
        evtUnId,
        mandate.id,
        targetDate,
        inflowCents,
        extRef,
        `Daily obligation already SATISFIED — KES ${(inflowCents / 100).toLocaleString()} left 100% untouched in SME Paybill.`,
        now
      );
      createdEvents.push(db.prepare(`SELECT * FROM split_payment_events WHERE id = ?`).get(evtUnId));
    } else if (cycle.status === 'LISTENING') {
      const newAvail = Number(cycle.available_paybill_balance_cents || 0) + inflowCents;
      const threshold = Number(cycle.total_required_cents) + Number(cycle.mpesa_charge_cents);

      if (newAvail >= threshold) {
        autoDeducted = true;
        const principalCents = Number(cycle.total_required_cents);
        const feeCents = Number(cycle.mpesa_charge_cents);
        const excessCents = Math.max(0, newAvail - threshold);
        untouchedCents = excessCents;

        db.prepare(
          `UPDATE split_payment_daily_cycles SET
            gross_inflows_cents = gross_inflows_cents + ?,
            available_paybill_balance_cents = 0,
            deducted_principal_cents = ?,
            deducted_mpesa_fee_cents = ?,
            untouched_sme_funds_cents = untouched_sme_funds_cents + ?,
            carry_forward_out_cents = 0,
            status = 'SATISFIED',
            swept_at = ?
           WHERE id = ?`
        ).run(inflowCents, principalCents, feeCents, excessCents, now, cycle.id);

        const dedRef = `SPL-${cycle.id}`;
        const evtDedId = newId('spevt');
        db.prepare(
          `INSERT INTO split_payment_events (
            id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
          ) VALUES (?, ?, ?, 'AUTO_DEDUCTED', ?, ?, ?, ?, ?)`
        ).run(
          evtDedId,
          mandate.id,
          targetDate,
          principalCents,
          feeCents,
          dedRef,
          `Threshold reached! Auto-deducted KES ${(principalCents / 100).toLocaleString()} + KES ${(
            feeCents / 100
          ).toLocaleString()} M-Pesa fee to Ritch Paybill ${mandate.ritch_paybill_no}.`,
          now
        );
        createdEvents.push(db.prepare(`SELECT * FROM split_payment_events WHERE id = ?`).get(evtDedId));

        if (excessCents > 0) {
          const evtExId = newId('spevt');
          db.prepare(
            `INSERT INTO split_payment_events (
              id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
            ) VALUES (?, ?, ?, 'EXCESS_UNTOUCHED', ?, 0, ?, ?, ?)`
          ).run(
            evtExId,
            mandate.id,
            targetDate,
            excessCents,
            extRef,
            `Excess KES ${(excessCents / 100).toLocaleString()} left untouched in SME Paybill.`,
            now
          );
          createdEvents.push(db.prepare(`SELECT * FROM split_payment_events WHERE id = ?`).get(evtExId));
        }

        recordSplitPaymentToFacilityAndGl(db, {
          facilityId: mandate.facility_id,
          amountCents: principalCents,
          externalRef: dedRef,
          valueDate: targetDate,
          actorUserId: req.auth!.userId,
          notes: `Automated Paybill split deduction (M-Pesa fee KES ${(feeCents / 100).toFixed(2)})`,
        });
      } else {
        db.prepare(
          `UPDATE split_payment_daily_cycles
           SET gross_inflows_cents = gross_inflows_cents + ?,
               available_paybill_balance_cents = ?
           WHERE id = ?`
        ).run(inflowCents, newAvail, cycle.id);
      }
    } else {
      // Closed via 11PM sweep already — treat late inflows on closed cycle as untouched SME balance
      untouchedCents = inflowCents;
      db.prepare(
        `UPDATE split_payment_daily_cycles
         SET gross_inflows_cents = gross_inflows_cents + ?,
             untouched_sme_funds_cents = untouched_sme_funds_cents + ?
         WHERE id = ?`
      ).run(inflowCents, inflowCents, cycle.id);
    }

    const updatedCycle = db
      .prepare(`SELECT * FROM split_payment_daily_cycles WHERE id = ?`)
      .get(cycle.id);
    return {
      cycle: updatedCycle,
      events: createdEvents,
      autoDeducted,
      untouchedCents,
    };
  });

  res.json(out);
});

clientSmartRouter.post('/split-payments/run-11pm-sweep', requireCapability('canPay'), (req, res) => {
  const owner = resolveSmartOwner(req, res);
  if (!owner) return;
  if (!splitSimulationEnabled()) {
    res.status(409).json({ error: 'Manual scenario posting requires an isolated test database.' });
    return;
  }

  const { cycleDate } = req.body as { cycleDate?: string };
  const db = getDb();
  const mandate = db
    .prepare(`SELECT * FROM split_payment_mandates WHERE owner_type = ? AND owner_id = ?`)
    .get(owner.ownerType, owner.ownerId) as any;

  if (!mandate || mandate.status !== 'ACTIVE' || !mandate.ritch_whitelisted) {
    res.status(400).json({ error: 'Split Payment mandate must be ACTIVE before running 11:00 PM EAT sweep.' });
    return;
  }

  const targetDate = cycleDate?.trim() || todayNairobiISO();
  const now = nowNairobiISO();

  let errorMsg: string | null = null;
  const result = runInTx(db, () => {
    const cycle = ensureDailyCycle(db, mandate, targetDate);
    if (cycle.status !== 'LISTENING') {
      errorMsg = `Cycle ${targetDate} is already closed (${cycle.status}).`;
      return null;
    }

    const avail = Number(cycle.available_paybill_balance_cents || 0);
    let sweptPrincipal = 0;
    let feeCents = 0;
    let shortfall = Number(cycle.total_required_cents || 0);

    if (avail > 0) {
      const tariff = avail > 500 ? computeMpesaB2bFeeCents(avail) : 0;
      feeCents = Math.min(tariff, Math.max(0, avail - 100));
      sweptPrincipal = Math.max(0, avail - feeCents);
      if (sweptPrincipal > Number(cycle.total_required_cents)) {
        sweptPrincipal = Number(cycle.total_required_cents);
      }
      shortfall = Math.max(0, Number(cycle.total_required_cents) - sweptPrincipal);
      const nextCycleStatus = shortfall === 0 ? 'SATISFIED' : 'PARTIAL_SWEEP_11PM';
      const sweepRef = `SWEEP11PM-${cycle.id}`;

      db.prepare(
        `UPDATE split_payment_daily_cycles SET
          available_paybill_balance_cents = 0,
          untouched_sme_funds_cents = untouched_sme_funds_cents + ?,
          deducted_principal_cents = ?,
          deducted_mpesa_fee_cents = ?,
          carry_forward_out_cents = ?,
          status = ?,
          swept_at = ?
         WHERE id = ?`
      ).run(avail - sweptPrincipal - feeCents, sweptPrincipal, feeCents, shortfall, nextCycleStatus, now, cycle.id);

      db.prepare(
        `INSERT INTO split_payment_events (
          id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
        ) VALUES (?, ?, ?, 'SWEEP_11PM_PARTIAL', ?, ?, ?, ?, ?)`
      ).run(
        newId('spevt'),
        mandate.id,
        targetDate,
        sweptPrincipal,
        feeCents,
        sweepRef,
        `11:00 PM EAT sweep collected available KES ${(sweptPrincipal / 100).toLocaleString()} (M-Pesa fee KES ${(
          feeCents / 100
        ).toLocaleString()}).`,
        now
      );

      if (sweptPrincipal > 0) {
        recordSplitPaymentToFacilityAndGl(db, {
          facilityId: mandate.facility_id,
          amountCents: sweptPrincipal,
          externalRef: sweepRef,
          valueDate: targetDate,
          actorUserId: req.auth!.userId,
          notes: `11:00 PM EAT partial Paybill sweep to MKASH`,
        });
      }
    } else {
      db.prepare(
        `UPDATE split_payment_daily_cycles SET
          carry_forward_out_cents = ?,
          status = 'MISSED_11PM',
          swept_at = ?
         WHERE id = ?`
      ).run(shortfall, now, cycle.id);

      db.prepare(
        `INSERT INTO split_payment_events (
          id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
        ) VALUES (?, ?, ?, 'SWEEP_11PM_ZERO', 0, 0, ?, ?, ?)`
      ).run(
        newId('spevt'),
        mandate.id,
        targetDate,
        `SWEEP11PM-${cycle.id}`,
        `11:00 PM EAT sweep found KES 0 in SME Paybill ${mandate.company_paybill_no}.`,
        now
      );
    }

    // Carry forward unpaid shortfall into next day's target
    const nextDate = addCalendarDaysISO(targetDate, 1);
    if (shortfall > 0) {
      db.prepare(
        `INSERT INTO split_payment_events (
          id, mandate_id, cycle_date, event_type, amount_cents, fee_cents, provider_ref, narration, created_at
        ) VALUES (?, ?, ?, 'CARRY_FORWARD_POSTED', ?, 0, ?, ?, ?)`
      ).run(
        newId('spevt'),
        mandate.id,
        targetDate,
        shortfall,
        `CF-${nextDate}`,
        `Shortfall of KES ${(shortfall / 100).toLocaleString()} carried forward into ${nextDate}.`,
        now
      );
    }

    const nextReqTotal = Number(mandate.daily_target_cents) + shortfall;
    const nextFee = computeMpesaB2bFeeCents(nextReqTotal);
    const existingNext = db
      .prepare(`SELECT id FROM split_payment_daily_cycles WHERE mandate_id = ? AND cycle_date = ?`)
      .get(mandate.id, nextDate) as { id: string } | undefined;

    let nextDayCycleId = existingNext ? String(existingNext.id) : '';
    if (!existingNext) {
      nextDayCycleId = newId('spcyc');
      db.prepare(
        `INSERT INTO split_payment_daily_cycles (
          id, mandate_id, cycle_date, daily_target_cents, carry_forward_in_cents,
          total_required_cents, mpesa_charge_cents, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'LISTENING', ?)`
      ).run(
        nextDayCycleId,
        mandate.id,
        nextDate,
        mandate.daily_target_cents,
        shortfall,
        nextReqTotal,
        nextFee,
        now
      );
    } else {
      db.prepare(
        `UPDATE split_payment_daily_cycles SET
          daily_target_cents = ?, carry_forward_in_cents = ?, total_required_cents = ?, mpesa_charge_cents = ?
         WHERE id = ?`
      ).run(mandate.daily_target_cents, shortfall, nextReqTotal, nextFee, nextDayCycleId);
    }

    return {
      closedCycle: db
        .prepare(`SELECT * FROM split_payment_daily_cycles WHERE id = ?`)
        .get(cycle.id),
      nextDayCycle: db
        .prepare(`SELECT * FROM split_payment_daily_cycles WHERE id = ?`)
        .get(nextDayCycleId),
      shortfallCarriedForwardCents: shortfall,
    };
  });

  if (errorMsg || !result) {
    res.status(400).json({ error: errorMsg || 'Unable to sweep cycle' });
    return;
  }
  res.json(result);
});
