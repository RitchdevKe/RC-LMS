/**
 * SME Alternative-Data Credit Scoring Engine — Policy v1.0
 * Implements the 100-point deterministic scorecard (40 / 25 / 20 / 10 / 5),
 * separate 0-100 Data Confidence score, six-window daily-normalized payment-timing analytics,
 * strict Missing-Data / Provisional rule (no silent zeroing, no automatic rescaling),
 * and AI 12-Month PD Governance Gate (NOT_AVAILABLE in shadow/pilot phase).
 */

export const SCORING_POLICY_VERSION = 'v1.0-2026-10-19';
export const FEATURE_ENGINE_VERSION = 'feat-v1.0';
export const AI_MODEL_STATUS = 'PILOT_UNVALIDATED' as const;

export const SCORECARD_ELIGIBLE_PRODUCT_FAMILIES = [
  'WORKING_CAPITAL',
  'DIGITAL_INFRASTRUCTURE',
] as const;

export const SCORECARD_EXEMPT_REASON =
  'Policy v1.0 Alternative-Data Credit Scoring applies exclusively to Working Capital and Digital Infrastructure Financing. Payroll Financing and Salary Advance facilities are fully secured and exempt from risk scoring.';

export function isScorecardApplicable(productFamily?: string | null): boolean {
  return productFamily === 'WORKING_CAPITAL' || productFamily === 'DIGITAL_INFRASTRUCTURE';
}

export interface PaymentWindowInput {
  windowId: 1 | 2 | 3 | 4 | 5 | 6;
  label: string;
  calendarDays: number;
  verifiedReceiptsKes: number;
  txCount: number;
  medianTicketKes?: number;
}

export interface AlternativeDataInputs {
  // Coverage & Reconciliation
  statementCoverageMonths: number; // target 12, min 6 for standard automated assessment
  statementIntegrityConcern?: boolean;
  reconciledWithinTolerance: boolean;
  excludedTransfersKes: number;
  excludedFinancingKes: number;

  // Category 1: Bank & M-Pesa (40 pts)
  verifiedOperatingInflowsPct: number | null; // % of eligible external credits verified
  repeatableReceiptsPct: number | null; // % recurring / contracted / repeat customer
  credibleBusinessCycleEvidence?: boolean;
  recentRevenueTrendPct: number | null; // (recent 3m / prior 3m) - 1 in %
  monthlyReceiptCvPct: number | null; // CV % over >=6m
  peakWindowRepeatPct: number | null; // % of months peak/adjacent window repeats
  shortfallMonthsCount: number; // months with liquidity shortfall / missed essential obligations
  topCustomerSharePct: number | null; // largest identifiable customer share %
  liquidityBufferDays: number | null; // avg daily liquid balance / avg daily operating expense
  debtPaymentConduct: 'CURRENT_TIMELY' | 'NO_HISTORY_OR_MINOR_CURED' | 'REPEATED_30_59_CURED' | 'ACTIVE_60_PLUS_ARREARS' | null;

  // Category 2: Revenue vs Expenses (25 pts)
  ttmOperatingReceiptsKes: number;
  recurringRevenueEvidenced: boolean;
  mrrVerifiedKes: number | null;
  monthlyOperatingRevenueKes: number;
  monthlyOperatingExpenseKes: number;
  existingMonthlyDebtServiceKes: number;
  proposedMonthlyInstalmentKes: number;
  expenseCvPct: number | null;
  materialUnexplainedExpenseSpikes?: boolean;
  positiveCashFlowMonths6m: number | null; // 0..6
  expenseVerifiedPct: number | null; // % of expenses classified & supportable

  // Category 3: Company Structure & Resilience (20 pts — rubric scores)
  keyPersonContinuityScore: number | null; // 0..6
  managementDelegationScore: number | null; // 0..4
  financialControlsScore: number | null; // 0..4
  supplierResilienceScore: number | null; // 0..3
  registrationComplianceScore: number | null; // 0..3
  legalEligibilityBreach?: boolean;

  // Category 4: CRB Status (10 pts)
  crbHistoryBand: 'CLEAN_24M' | 'CLEAN_LIMITED_OR_MINOR' | 'THIN_OR_CURED_30_59' | 'RESOLVED_60_89_OR_REPEATED' | 'CURRENT_90_PLUS_DEFAULT' | null;
  crbCurrentArrearsBand: 'NONE' | 'MINOR_1_29_OR_RECENT_CURED' | 'ACTIVE_30_PLUS_OR_DEFAULT' | null;
  crbDirectorsBand: 'CLEAN' | 'THIN_OR_OLD_RESOLVED' | 'ACTIVE_ADVERSE' | null;
  crbObligationsConsistent: boolean | null;
  crbNoRecentUnresolved24m: boolean | null;
  crbUnderActiveDispute?: boolean;

  // Category 5: Years of Operation (5 pts)
  verifiedYearsOperating: number | null;

  // Six-Window Payment-Timing Data (1st-5th ... 26th-month-end)
  paymentWindows: PaymentWindowInput[];

  // Separate Data Confidence Component Scores (0-100 total: 25/20/20/15/10/10)
  confidenceComponents: {
    coverageAndRecency: number; // max 25
    sourceProvenance: number; // max 20
    reconciliation: number; // max 20
    transactionClassification: number; // max 15
    crossSourceConsistency: number; // max 10
    identityDocumentConsistency: number; // max 10
  };

  // Requested facility terms for context
  requestedAmountKes: number;
  tenorDays: number;
  isIspTelecom?: boolean;
}

export interface FactorScoreResult {
  code: string;
  category: 1 | 2 | 3 | 4 | 5;
  label: string;
  maxPoints: number;
  points: number | null; // null when N/A (Missing-data rule)
  status: 'SCORED' | 'NA';
  observedValue: string;
  thresholdMet: string;
  evidenceRef: string;
  exceptionFlag?: string;
}

export interface CategoryScoreSummary {
  category: 1 | 2 | 3 | 4 | 5;
  name: string;
  maxPoints: number;
  assessedMax: number;
  points: number;
  hasMissingFactors: boolean;
  factors: FactorScoreResult[];
}

export interface PaymentWindowComputed {
  windowId: 1 | 2 | 3 | 4 | 5 | 6;
  label: string;
  calendarDays: number;
  verifiedReceiptsKes: number;
  avgDailyKes: number;
  sharePct: number;
  txCount: number;
  avgTicketKes: number;
  medianTicketKes: number;
  isPeak: boolean;
  isLowest: boolean;
}

export interface CreditScorecardOutput {
  policy_version: string;
  feature_version: string;
  calculated_at: string;
  policy_score: number | null; // integer 0-100 ONLY when complete (all required scored & >=6m coverage)
  assessed_points: number;
  assessed_max: number;
  is_provisional: boolean;
  provisional_reasons: string[];
  score_band: 'Strong' | 'Acceptable' | 'Caution' | 'High risk';
  risk_grade: string;
  category_scores: CategoryScoreSummary[];
  data_confidence: {
    score: number;
    band: 'High' | 'Moderate' | 'Low' | 'Very low';
    components: {
      coverageAndRecency: number;
      sourceProvenance: number;
      reconciliation: number;
      transactionClassification: number;
      crossSourceConsistency: number;
      identityDocumentConsistency: number;
    };
    missing_data_reasons: string[];
  };
  financial_metrics: {
    ttm_operating_receipts_kes: number;
    annualised_estimate_kes: number;
    recurring_evidenced: boolean;
    mrr_verified_kes: number | null;
    drr_verified_kes: number | null; // MRR / 30.4
    arr_verified_kes: number | null; // MRR * 12
    arr_70pct_cap_kes: number | null;
    arr_cap_breached: boolean;
    operating_margin_pct: number;
    monthly_operating_cash_kes: number;
    dscr_proforma: number | null;
    liquidity_buffer_days: number | null;
    top_customer_share_pct: number | null;
    revenue_cv_6m: number | null;
    revenue_trend_3v3: number | null;
    expense_cv_6m: number | null;
    operating_cash_positive_months_6m: number | null;
    excluded_transfers_kes: number;
    excluded_financing_kes: number;
    reconciled_within_tolerance: boolean;
  };
  payment_timing: {
    windows: PaymentWindowComputed[];
    total_verified_receipts_kes: number;
    peak_payment_window: PaymentWindowComputed | null;
    lowest_payment_window: PaymentWindowComputed | null;
    peak_repeat_pct: number | null;
    reliability_band: string;
    insufficient_history_warning: string | null;
  };
  ai_pd_12m: {
    value: number | null;
    status: 'NOT_AVAILABLE';
    model_status: typeof AI_MODEL_STATUS;
    gate_requirement: string;
  };
  reason_codes: {
    positive: string[];
    negative: string[];
    hard_stop_flags: string[];
  };
  decision_status:
    | 'APPROVE_RECOMMENDATION'
    | 'CONDITIONAL_REVIEW'
    | 'MANUAL_REVIEW'
    | 'PROVISIONAL'
    | 'DECLINE_RECOMMENDATION';
  compliance_notices: string[];
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function evaluateCreditScorecardV1(input: AlternativeDataInputs): CreditScorecardOutput {
  const provisionalReasons: string[] = [];
  const hardStopFlags: string[] = [];
  const missingDataReasons: string[] = [];
  const positiveReasons: string[] = [];
  const negativeReasons: string[] = [];

  const hasSixMonths = input.statementCoverageMonths >= 6;
  if (!hasSixMonths) {
    provisionalReasons.push(
      `Statement coverage is ${input.statementCoverageMonths} complete month(s) (< 6-month minimum for standard automated assessment).`
    );
    missingDataReasons.push('Fewer than 6 complete months of verified bank/M-Pesa statements.');
  }
  if (input.statementIntegrityConcern) {
    hardStopFlags.push('STATEMENT_INTEGRITY_CONCERN: Suspected tampering or manipulation — route to fraud/manual review.');
  }
  if (!input.reconciledWithinTolerance) {
    hardStopFlags.push('UNRECONCILED_BALANCE_VARIANCE: Opening + Credits - Debits deviates from Closing Balance.');
    provisionalReasons.push('Material statement reconciliation variance prevents final automated scoring.');
  }
  if (input.crbUnderActiveDispute) {
    hardStopFlags.push('CRB_ACTIVE_DISPUTE: Contested bureau record — suspend adverse reliance until verified.');
  }
  if (input.legalEligibilityBreach) {
    hardStopFlags.push('LEGAL_ELIGIBILITY_BREACH: Confirmed regulatory/licensing breach triggers compliance hold.');
  }

  // ---- FINANCIAL METRICS (Section 4 & Appendix C) ----
  const mrr = input.recurringRevenueEvidenced && input.mrrVerifiedKes && input.mrrVerifiedKes > 0
    ? Math.round(input.mrrVerifiedKes)
    : null;
  const drr = mrr !== null ? Math.round((mrr / 30.4) * 100) / 100 : null;
  const arr = mrr !== null ? Math.round(mrr * 12) : null;
  const arr70Cap = arr !== null ? Math.round(arr * 0.7) : null;
  const arrCapBreached = arr70Cap !== null && input.requestedAmountKes > arr70Cap;
  const annualisedEstimate = Math.round(input.monthlyOperatingRevenueKes * 12);
  const monthlyCash = input.monthlyOperatingRevenueKes - input.monthlyOperatingExpenseKes;
  const operatingMarginPct =
    input.monthlyOperatingRevenueKes > 0
      ? Math.round((monthlyCash / input.monthlyOperatingRevenueKes) * 1000) / 10
      : 0;
  const totalDebtService = input.existingMonthlyDebtServiceKes + input.proposedMonthlyInstalmentKes;
  const dscrProforma =
    totalDebtService > 0 && input.proposedMonthlyInstalmentKes > 0
      ? Math.round((monthlyCash / totalDebtService) * 100) / 100
      : null;

  // ---- SIX-WINDOW PAYMENT-TIMING ANALYTICS (Section 5) ----
  const defaultLabels: Record<number, { label: string; days: number }> = {
    1: { label: '1st–5th', days: 5 },
    2: { label: '6th–10th', days: 5 },
    3: { label: '11th–15th', days: 5 },
    4: { label: '16th–20th', days: 5 },
    5: { label: '21st–25th', days: 5 },
    6: { label: '26th–Month-End', days: 5.4 },
  };
  const normalizedInputs = ([1, 2, 3, 4, 5, 6] as const).map((wid) => {
    const found = input.paymentWindows?.find((w) => w.windowId === wid);
    const days = found && found.calendarDays > 0 ? found.calendarDays : defaultLabels[wid].days;
    return {
      windowId: wid,
      label: found?.label || defaultLabels[wid].label,
      calendarDays: days,
      verifiedReceiptsKes: Math.max(0, found?.verifiedReceiptsKes ?? 0),
      txCount: Math.max(0, found?.txCount ?? 0),
      medianTicketKes: found?.medianTicketKes,
    };
  });
  const totalWindowReceipts = normalizedInputs.reduce((s, w) => s + w.verifiedReceiptsKes, 0);
  const rawComputed = normalizedInputs.map((w) => {
    const avgDailyKes = Math.round(w.verifiedReceiptsKes / w.calendarDays);
    const sharePct =
      totalWindowReceipts > 0 ? Math.round((w.verifiedReceiptsKes / totalWindowReceipts) * 1000) / 10 : 0;
    const avgTicketKes = w.txCount > 0 ? Math.round(w.verifiedReceiptsKes / w.txCount) : 0;
    return {
      ...w,
      avgDailyKes,
      sharePct,
      avgTicketKes,
      medianTicketKes: w.medianTicketKes ?? Math.round(avgTicketKes * 0.88),
      isPeak: false,
      isLowest: false,
    };
  });
  let peakWindow: PaymentWindowComputed | null = null;
  let lowestWindow: PaymentWindowComputed | null = null;
  if (totalWindowReceipts > 0) {
    peakWindow = rawComputed.reduce((a, b) => (b.avgDailyKes > a.avgDailyKes ? b : a));
    lowestWindow = rawComputed.reduce((a, b) => (b.avgDailyKes < a.avgDailyKes ? b : a));
    peakWindow.isPeak = true;
    lowestWindow.isLowest = true;
  }
  const reliabilityBand =
    input.peakWindowRepeatPct === null
      ? 'Not assessed'
      : input.peakWindowRepeatPct >= 75
      ? 'High Repeatability (≥75% of months)'
      : input.peakWindowRepeatPct >= 60
      ? 'Moderate-High (60–74.9% of months)'
      : input.peakWindowRepeatPct >= 45
      ? 'Moderate (45–59.9% of months)'
      : 'Low (<45% — unstable peak)';

  // ================= CATEGORY 1: BANK & M-PESA BEHAVIOUR (40 pts) =================
  const c1Factors: FactorScoreResult[] = [];

  // 1.1 Statement coverage & integrity (max 4)
  {
    let pts = 0;
    let band = '<3 months or material integrity concern';
    if (input.statementIntegrityConcern || !input.reconciledWithinTolerance) {
      pts = 0;
      band = 'Material integrity / reconciliation failure';
    } else if (input.statementCoverageMonths >= 12) {
      pts = 4;
      band = '12+ complete months and reconciled';
    } else if (input.statementCoverageMonths >= 9) {
      pts = 3;
      band = '9–11 complete months; minor gaps';
    } else if (input.statementCoverageMonths >= 6) {
      pts = 2;
      band = '6–8 complete months; usable & reconciled';
    } else if (input.statementCoverageMonths >= 3) {
      pts = 1;
      band = '3–5 months (provisional only)';
    }
    c1Factors.push({
      code: '1.1',
      category: 1,
      label: 'Statement coverage & integrity',
      maxPoints: 4,
      points: pts,
      status: 'SCORED',
      observedValue: `${input.statementCoverageMonths} complete months${input.reconciledWithinTolerance ? ' (reconciled)' : ' (unreconciled)'}`,
      thresholdMet: band,
      evidenceRef: 'Bank & M-Pesa statements ingestion log',
      exceptionFlag: input.statementIntegrityConcern ? 'FRAUD_REVIEW_REQUIRED' : !hasSixMonths ? 'PROVISIONAL_COVERAGE' : undefined,
    });
  }

  // 1.2 Verified operating inflows (max 8)
  {
    const v = input.verifiedOperatingInflowsPct;
    if (v === null) {
      missingDataReasons.push('1.2 Verified operating inflows % unavailable');
      c1Factors.push({
        code: '1.2',
        category: 1,
        label: 'Verified operating inflows',
        maxPoints: 8,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Missing transaction classification',
        evidenceRef: 'Statement classification engine',
      });
    } else {
      const pts = v >= 90 ? 8 : v >= 80 ? 6 : v >= 65 ? 4 : v >= 50 ? 2 : 0;
      const band = v >= 90 ? '≥90% verified operating receipts' : v >= 80 ? '80–89.9%' : v >= 65 ? '65–79.9%' : v >= 50 ? '50–64.9%' : '<50%';
      c1Factors.push({
        code: '1.2',
        category: 1,
        label: 'Verified operating inflows',
        maxPoints: 8,
        points: pts,
        status: 'SCORED',
        observedValue: `${v.toFixed(1)}% (excl. KES ${input.excludedTransfersKes.toLocaleString()} transfers)`,
        thresholdMet: band,
        evidenceRef: 'Normalized customer operating receipts',
      });
      if (pts >= 6) positiveReasons.push(`Strong verified operating inflows (${v.toFixed(1)}%) after transfer deduplication.`);
      else if (pts <= 2) negativeReasons.push(`Low share of verified operating inflows (${v.toFixed(1)}%).`);
    }
  }

  // 1.3 Run-rate visibility / repeatable receipts (max 6)
  {
    const v = input.repeatableReceiptsPct;
    if (v === null) {
      missingDataReasons.push('1.3 Run-rate visibility unavailable');
      c1Factors.push({
        code: '1.3',
        category: 1,
        label: 'Run-rate visibility / repeatable receipts',
        maxPoints: 6,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Insufficient contract/repeat-payer evidence',
        evidenceRef: 'Recurring inflow & contract analysis',
      });
    } else {
      const pts =
        v >= 70 ? 6 : v >= 55 ? 5 : v >= 40 ? 4 : v >= 25 ? 3 : v >= 10 ? 2 : input.credibleBusinessCycleEvidence ? 1 : 0;
      const band =
        v >= 70 ? '≥70% recurring / contracted' : v >= 55 ? '55–69.9%' : v >= 40 ? '40–54.9%' : v >= 25 ? '25–39.9%' : v >= 10 ? '10–24.9%' : '<10%';
      c1Factors.push({
        code: '1.3',
        category: 1,
        label: 'Run-rate visibility / repeatable receipts',
        maxPoints: 6,
        points: pts,
        status: 'SCORED',
        observedValue: `${v.toFixed(1)}% repeatable`,
        thresholdMet: band,
        evidenceRef: input.recurringRevenueEvidenced ? 'Verified recurring contracts & receipts' : 'Repeat-customer receipt pattern',
      });
    }
  }

  // 1.4 Recent revenue trend (max 3) — N/A if <6 months
  {
    const v = hasSixMonths ? input.recentRevenueTrendPct : null;
    if (v === null) {
      missingDataReasons.push('1.4 Recent 3v3 revenue trend requires ≥6 complete months');
      c1Factors.push({
        code: '1.4',
        category: 1,
        label: 'Recent revenue trend (3m vs prior 3m)',
        maxPoints: 3,
        points: null,
        status: 'NA',
        observedValue: 'N/A (< 6 months)',
        thresholdMet: 'Requires 6 complete months',
        evidenceRef: 'Monthly verified operating receipts',
      });
    } else {
      const pts = v >= 5 ? 3 : v > -5 ? 2 : v >= -15 ? 1 : 0;
      const band = v >= 5 ? '≥+5% growth' : v > -5 ? '>-5% to <+5% stable' : v >= -15 ? '-15% to -5% decline' : 'Below -15% contraction';
      c1Factors.push({
        code: '1.4',
        category: 1,
        label: 'Recent revenue trend (3m vs prior 3m)',
        maxPoints: 3,
        points: pts,
        status: 'SCORED',
        observedValue: `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`,
        thresholdMet: band,
        evidenceRef: 'Complete 6-month receipt series',
      });
      if (pts === 0) negativeReasons.push(`Sharp recent revenue contraction (${v.toFixed(1)}% 3v3 trend).`);
    }
  }

  // 1.5 Monthly receipt volatility CV (max 4) — N/A if <6 months
  {
    const v = hasSixMonths ? input.monthlyReceiptCvPct : null;
    if (v === null) {
      missingDataReasons.push('1.5 Monthly receipt volatility requires ≥6 complete months');
      c1Factors.push({
        code: '1.5',
        category: 1,
        label: 'Monthly receipt volatility (CV)',
        maxPoints: 4,
        points: null,
        status: 'NA',
        observedValue: 'N/A (< 6 months)',
        thresholdMet: 'Requires 6 complete months',
        evidenceRef: 'Monthly receipt standard deviation / mean',
      });
    } else {
      const pts = v <= 20 ? 4 : v <= 35 ? 3 : v <= 50 ? 2 : v <= 75 ? 1 : 0;
      const band = v <= 20 ? 'CV ≤20%' : v <= 35 ? 'CV >20–35%' : v <= 50 ? 'CV >35–50%' : v <= 75 ? 'CV >50–75%' : 'CV >75%';
      c1Factors.push({
        code: '1.5',
        category: 1,
        label: 'Monthly receipt volatility (CV)',
        maxPoints: 4,
        points: pts,
        status: 'SCORED',
        observedValue: `CV ${v.toFixed(1)}%`,
        thresholdMet: band,
        evidenceRef: '6–12m monthly verified operating receipts',
      });
    }
  }

  // 1.6 Payment-cycle reliability (max 5) — Override: 2+ shortfall months = 0!
  {
    const rep = input.peakWindowRepeatPct;
    if (input.shortfallMonthsCount >= 2) {
      c1Factors.push({
        code: '1.6',
        category: 1,
        label: 'Payment-cycle reliability',
        maxPoints: 5,
        points: 0,
        status: 'SCORED',
        observedValue: `${input.shortfallMonthsCount} shortfall months (Override)`,
        thresholdMet: '0: Repeated liquidity shortfalls in 2+ months (override)',
        evidenceRef: 'Six-window payment-timing & obligation schedule',
        exceptionFlag: 'REPEATED_LIQUIDITY_SHORTFALL',
      });
      negativeReasons.push(`Repeated liquidity shortfalls near essential obligations (${input.shortfallMonthsCount} months) triggered Factor 1.6 override to 0/5.`);
    } else if (rep === null) {
      missingDataReasons.push('1.6 Payment-cycle repeatability unavailable');
      c1Factors.push({
        code: '1.6',
        category: 1,
        label: 'Payment-cycle reliability',
        maxPoints: 5,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Insufficient window history',
        evidenceRef: 'Six-window payment-timing analytics',
      });
    } else {
      let pts = 1;
      let band = '<30% repeatability';
      if (rep >= 75 && input.shortfallMonthsCount === 0) {
        pts = 5;
        band = '≥75% peak/adjacent repeat & no shortfalls';
      } else if (rep >= 60 && input.shortfallMonthsCount === 0) {
        pts = 4;
        band = '60–74.9% repeat; no repeated shortfall';
      } else if (rep >= 45 || input.shortfallMonthsCount === 1) {
        pts = rep >= 45 ? 3 : 2;
        band = input.shortfallMonthsCount === 1 ? 'One liquidity shortfall observed' : '45–59.9% repeat';
      } else if (rep >= 30) {
        pts = 2;
        band = '30–44.9% repeat';
      }
      c1Factors.push({
        code: '1.6',
        category: 1,
        label: 'Payment-cycle reliability',
        maxPoints: 5,
        points: pts,
        status: 'SCORED',
        observedValue: `${rep.toFixed(0)}% repeat • ${input.shortfallMonthsCount} shortfall(s)`,
        thresholdMet: band,
        evidenceRef: `Peak window: ${peakWindow ? peakWindow.label : 'N/A'}`,
      });
      if (pts >= 4) positiveReasons.push(`Repeatable peak collection cycle (${rep.toFixed(0)}% in ${peakWindow?.label || 'peak window'}).`);
    }
  }

  // 1.7 Customer concentration (max 4)
  {
    const v = input.topCustomerSharePct;
    if (v === null) {
      missingDataReasons.push('1.7 Top-customer concentration not reliably identifiable');
      c1Factors.push({
        code: '1.7',
        category: 1,
        label: 'Customer concentration (top payer)',
        maxPoints: 4,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Payer identity unavailable — request sales ledger',
        evidenceRef: 'Payer identity / sales ledger',
      });
    } else {
      const pts = v <= 20 ? 4 : v <= 35 ? 3 : v <= 50 ? 2 : v <= 70 ? 1 : 0;
      const band = v <= 20 ? '≤20% largest customer' : v <= 35 ? '>20–35%' : v <= 50 ? '>35–50%' : v <= 70 ? '>50–70%' : '>70% extreme concentration';
      c1Factors.push({
        code: '1.7',
        category: 1,
        label: 'Customer concentration (top payer)',
        maxPoints: 4,
        points: pts,
        status: 'SCORED',
        observedValue: `${v.toFixed(1)}% top customer`,
        thresholdMet: band,
        evidenceRef: 'Verified counterparty receipt attribution',
      });
      if (pts <= 1) negativeReasons.push(`High single-customer concentration (${v.toFixed(1)}% of verified receipts).`);
    }
  }

  // 1.8 Liquidity buffer (max 3)
  {
    const v = input.liquidityBufferDays;
    if (v === null) {
      missingDataReasons.push('1.8 Liquidity buffer days unavailable');
      c1Factors.push({
        code: '1.8',
        category: 1,
        label: 'Liquidity buffer',
        maxPoints: 3,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Average available balance missing',
        evidenceRef: 'Aggregated unencumbered cash balances',
      });
    } else {
      const pts = v >= 30 ? 3 : v >= 15 ? 2 : v >= 7 ? 1 : 0;
      const band = v >= 30 ? '≥30 days operating expenses' : v >= 15 ? '15–29 days' : v >= 7 ? '7–14 days' : '<7 days';
      c1Factors.push({
        code: '1.8',
        category: 1,
        label: 'Liquidity buffer',
        maxPoints: 3,
        points: pts,
        status: 'SCORED',
        observedValue: `${v.toFixed(1)} days`,
        thresholdMet: band,
        evidenceRef: 'Average daily unencumbered balance / daily opex',
      });
      if (pts === 0) negativeReasons.push(`Critically thin liquidity buffer (${v.toFixed(1)} days < 7-day floor).`);
    }
  }

  // 1.9 Observed debt-payment conduct (max 3)
  {
    const c = input.debtPaymentConduct;
    if (!c) {
      missingDataReasons.push('1.9 Observed debt-payment conduct unavailable');
      c1Factors.push({
        code: '1.9',
        category: 1,
        label: 'Observed debt-payment conduct',
        maxPoints: 3,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Not assessed',
        evidenceRef: 'Statement debt-service rows',
      });
    } else {
      const map: Record<typeof c, { pts: number; text: string }> = {
        CURRENT_TIMELY: { pts: 3, text: 'Scheduled repayments current & timely' },
        NO_HISTORY_OR_MINOR_CURED: { pts: 2, text: 'Neutral 2/3: No active borrowing or 1 minor delay cured <30d' },
        REPEATED_30_59_CURED: { pts: 1, text: 'Repeated 30–59d delays, now cured' },
        ACTIVE_60_PLUS_ARREARS: { pts: 0, text: 'Active ≥60d arrears or missed repayments' },
      };
      c1Factors.push({
        code: '1.9',
        category: 1,
        label: 'Observed debt-payment conduct',
        maxPoints: 3,
        points: map[c].pts,
        status: 'SCORED',
        observedValue: c.replace(/_/g, ' '),
        thresholdMet: map[c].text,
        evidenceRef: 'Identifiable bank/M-Pesa debt repayments',
      });
      if (map[c].pts === 0) negativeReasons.push('Active ≥60-day debt arrears observed in bank/M-Pesa statements.');
    }
  }

  // ================= CATEGORY 2: REVENUE VS EXPENSES (25 pts) =================
  const c2Factors: FactorScoreResult[] = [];

  // 2.1 Operating profit margin (max 6)
  {
    const m = operatingMarginPct;
    const pts = m >= 20 ? 6 : m >= 15 ? 5 : m >= 10 ? 4 : m >= 5 ? 3 : m >= 0 ? 2 : 0;
    const band = m >= 20 ? '≥20% margin' : m >= 15 ? '15–19.9%' : m >= 10 ? '10–14.9%' : m >= 5 ? '5–9.9%' : m >= 0 ? '0–4.9%' : 'Negative margin';
    c2Factors.push({
      code: '2.1',
      category: 2,
      label: 'Operating profit margin',
      maxPoints: 6,
      points: pts,
      status: 'SCORED',
      observedValue: `${m.toFixed(1)}% (Statement-based)`,
      thresholdMet: band,
      evidenceRef: 'Verified operating revenue vs operating expenses',
    });
    if (pts >= 5) positiveReasons.push(`Healthy operating profit margin (${m.toFixed(1)}%).`);
    else if (pts === 0) negativeReasons.push(`Negative operating profit margin (${m.toFixed(1)}%).`);
  }

  // 2.2 Expense stability / predictability (max 5)
  {
    const cv = hasSixMonths ? input.expenseCvPct : null;
    if (input.materialUnexplainedExpenseSpikes) {
      c2Factors.push({
        code: '2.2',
        category: 2,
        label: 'Expense stability / predictability',
        maxPoints: 5,
        points: 0,
        status: 'SCORED',
        observedValue: 'Unexplained spikes in 2+ months',
        thresholdMet: '0: Material unexplained spikes / deteriorating pattern',
        evidenceRef: 'Categorised operating expense series',
      });
    } else if (cv === null) {
      missingDataReasons.push('2.2 Operating expense CV requires ≥6 complete months');
      c2Factors.push({
        code: '2.2',
        category: 2,
        label: 'Expense stability / predictability',
        maxPoints: 5,
        points: null,
        status: 'NA',
        observedValue: 'N/A (< 6 months)',
        thresholdMet: 'Requires 6 complete months',
        evidenceRef: 'Categorised operating expenses',
      });
    } else {
      const pts = cv <= 20 ? 5 : cv <= 35 ? 4 : cv <= 50 ? 3 : cv <= 75 ? 2 : 1;
      const band = cv <= 20 ? 'CV ≤20%, no spikes' : cv <= 35 ? '>20–35%' : cv <= 50 ? '>35–50%' : cv <= 75 ? '>50–75%' : '>75% explainable';
      c2Factors.push({
        code: '2.2',
        category: 2,
        label: 'Expense stability / predictability',
        maxPoints: 5,
        points: pts,
        status: 'SCORED',
        observedValue: `Expense CV ${cv.toFixed(1)}%`,
        thresholdMet: band,
        evidenceRef: 'Monthly categorised operating expenses',
      });
    }
  }

  // 2.3 Positive operating cash generation (max 6)
  {
    const m = hasSixMonths ? input.positiveCashFlowMonths6m : null;
    if (m === null) {
      missingDataReasons.push('2.3 Positive operating cash-flow count requires 6 complete months');
      c2Factors.push({
        code: '2.3',
        category: 2,
        label: 'Positive operating cash generation',
        maxPoints: 6,
        points: null,
        status: 'NA',
        observedValue: 'N/A (< 6 months)',
        thresholdMet: 'Requires 6 complete months',
        evidenceRef: 'Monthly receipts less operating cash expenses',
      });
    } else {
      const pts = clamp(Math.round(m), 0, 6);
      c2Factors.push({
        code: '2.3',
        category: 2,
        label: 'Positive operating cash generation',
        maxPoints: 6,
        points: pts,
        status: 'SCORED',
        observedValue: `${pts} / 6 recent months`,
        thresholdMet: `${pts}/6 positive operating cash months`,
        evidenceRef: 'Pre-debt-service operating cash flow',
      });
      if (pts >= 5) positiveReasons.push(`Consistent positive operating cash generation (${pts}/6 recent months).`);
    }
  }

  // 2.4 Pro-forma debt-service coverage (max 5)
  {
    if (dscrProforma === null) {
      missingDataReasons.push('2.4 Pro-forma DSCR requires requested repayment terms');
      c2Factors.push({
        code: '2.4',
        category: 2,
        label: 'Pro-forma debt-service coverage (DSCR)',
        maxPoints: 5,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Requested repayment terms missing',
        evidenceRef: 'Cash available / (existing + proposed debt service)',
      });
    } else {
      const pts = dscrProforma >= 2.0 ? 5 : dscrProforma >= 1.5 ? 4 : dscrProforma >= 1.25 ? 3 : dscrProforma >= 1.0 ? 2 : dscrProforma >= 0.75 ? 1 : 0;
      const band = dscrProforma >= 2.0 ? 'DSCR ≥2.00x' : dscrProforma >= 1.5 ? '1.50–1.99x' : dscrProforma >= 1.25 ? '1.25–1.49x' : dscrProforma >= 1.0 ? '1.00–1.24x' : dscrProforma >= 0.75 ? '0.75–0.99x' : '<0.75x';
      c2Factors.push({
        code: '2.4',
        category: 2,
        label: 'Pro-forma debt-service coverage (DSCR)',
        maxPoints: 5,
        points: pts,
        status: 'SCORED',
        observedValue: `${dscrProforma.toFixed(2)}x`,
        thresholdMet: band,
        evidenceRef: 'Pro-forma monthly cash / total scheduled debt service',
      });
      if (pts >= 4) positiveReasons.push(`Strong pro-forma debt-service coverage (DSCR ${dscrProforma.toFixed(2)}x).`);
      else if (pts <= 1) negativeReasons.push(`Weak pro-forma DSCR (${dscrProforma.toFixed(2)}x < 1.00x).`);
    }
  }

  // 2.5 Expense verification (max 3)
  {
    const v = input.expenseVerifiedPct;
    if (v === null) {
      missingDataReasons.push('2.5 Expense verification % unavailable');
      c2Factors.push({
        code: '2.5',
        category: 2,
        label: 'Expense verification',
        maxPoints: 3,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Expense classification incomplete',
        evidenceRef: 'Classified expense transactions',
      });
    } else {
      const pts = v >= 90 ? 3 : v >= 75 ? 2 : v >= 50 ? 1 : 0;
      const band = v >= 90 ? '≥90% classified & supportable' : v >= 75 ? '75–89.9%' : v >= 50 ? '50–74.9%' : '<50%';
      c2Factors.push({
        code: '2.5',
        category: 2,
        label: 'Expense verification',
        maxPoints: 3,
        points: pts,
        status: 'SCORED',
        observedValue: `${v.toFixed(1)}% classified`,
        thresholdMet: band,
        evidenceRef: 'Statement debit taxonomy (excl. principal/transfers)',
      });
    }
  }

  // ================= CATEGORY 3: COMPANY STRUCTURE & RESILIENCE (20 pts) =================
  const c3Specs: Array<{
    code: string;
    label: string;
    max: number;
    val: number | null;
    ref: string;
    flag?: string;
  }> = [
    { code: '3.1', label: 'Key-person dependency & continuity', max: 6, val: input.keyPersonContinuityScore, ref: 'Continuity & deputy cover review' },
    { code: '3.2', label: 'Management roles & delegation', max: 4, val: input.managementDelegationScore, ref: 'Organogram / delegation matrix' },
    { code: '3.3', label: 'Financial controls & recordkeeping', max: 4, val: input.financialControlsScore, ref: 'Account separation & reconciliation controls' },
    { code: '3.4', label: 'Operational continuity & supplier resilience', max: 3, val: input.supplierResilienceScore, ref: 'Supplier/system fallback review' },
    {
      code: '3.5',
      label: 'Registration, licences & compliance',
      max: 3,
      val: input.registrationComplianceScore,
      ref: 'BRS, KRA TCC & sector licences',
      flag: input.legalEligibilityBreach ? 'LEGAL_COMPLIANCE_HOLD' : undefined,
    },
  ];
  const c3Factors: FactorScoreResult[] = c3Specs.map((s) => {
    if (s.val === null) {
      missingDataReasons.push(`${s.code} ${s.label} not assessed`);
      return {
        code: s.code,
        category: 3,
        label: s.label,
        maxPoints: s.max,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Governance assessment pending',
        evidenceRef: s.ref,
        exceptionFlag: s.flag,
      };
    }
    const pts = clamp(Math.round(s.val), 0, s.max);
    return {
      code: s.code,
      category: 3,
      label: s.label,
      maxPoints: s.max,
      points: pts,
      status: 'SCORED',
      observedValue: `${pts} / ${s.max} rubric`,
      thresholdMet: `Policy v1.0 rubric band ${pts}/${s.max}`,
      evidenceRef: s.ref,
      exceptionFlag: s.flag,
    };
  });

  // ================= CATEGORY 4: CRB STATUS (10 pts) =================
  const c4Factors: FactorScoreResult[] = [];
  {
    const b = input.crbHistoryBand;
    if (!b) {
      missingDataReasons.push('4.1 Company CRB repayment history missing');
      c4Factors.push({ code: '4.1', category: 4, label: 'Company repayment history', maxPoints: 4, points: null, status: 'NA', observedValue: 'N/A', thresholdMet: 'CRB report not supplied', evidenceRef: 'Lawful CRB bureau pull' });
    } else {
      const m: Record<typeof b, { pts: number; txt: string }> = {
        CLEAN_24M: { pts: 4, txt: 'Established history, no material arrears in 24m' },
        CLEAN_LIMITED_OR_MINOR: { pts: 3, txt: 'Clean recent history / 1 minor delay cured' },
        THIN_OR_CURED_30_59: { pts: 2, txt: 'Thin-file or 1 cured 30–59d delay' },
        RESOLVED_60_89_OR_REPEATED: { pts: 1, txt: 'Resolved 60–89d or repeated 30–59d delays' },
        CURRENT_90_PLUS_DEFAULT: { pts: 0, txt: 'Current 90+ DPD, default or write-off' },
      };
      c4Factors.push({
        code: '4.1',
        category: 4,
        label: 'Company repayment history',
        maxPoints: 4,
        points: m[b].pts,
        status: 'SCORED',
        observedValue: b.replace(/_/g, ' '),
        thresholdMet: m[b].txt,
        evidenceRef: 'Metropole / TransUnion CRB report',
        exceptionFlag: input.crbUnderActiveDispute ? 'CRB_DISPUTE_FLAG' : undefined,
      });
      if (m[b].pts === 0) negativeReasons.push('Adverse CRB company history (90+ DPD / unresolved default).');
    }
  }
  {
    const b = input.crbCurrentArrearsBand;
    if (!b) {
      missingDataReasons.push('4.2 CRB current arrears missing');
      c4Factors.push({ code: '4.2', category: 4, label: 'Current arrears / default', maxPoints: 2, points: null, status: 'NA', observedValue: 'N/A', thresholdMet: 'CRB report not supplied', evidenceRef: 'CRB active facilities' });
    } else {
      const m: Record<typeof b, { pts: number; txt: string }> = {
        NONE: { pts: 2, txt: 'No current arrears' },
        MINOR_1_29_OR_RECENT_CURED: { pts: 1, txt: 'Active 1–29 DPD or minor cured within 3m' },
        ACTIVE_30_PLUS_OR_DEFAULT: { pts: 0, txt: 'Active 30+ DPD or unresolved default' },
      };
      c4Factors.push({ code: '4.2', category: 4, label: 'Current arrears / default', maxPoints: 2, points: m[b].pts, status: 'SCORED', observedValue: b.replace(/_/g, ' '), thresholdMet: m[b].txt, evidenceRef: 'CRB active status' });
    }
  }
  {
    const b = input.crbDirectorsBand;
    if (!b) {
      missingDataReasons.push('4.3 Director/guarantor CRB missing');
      c4Factors.push({ code: '4.3', category: 4, label: 'Relevant directors / guarantors', maxPoints: 2, points: null, status: 'NA', observedValue: 'N/A', thresholdMet: 'Director CRB authorisation pending', evidenceRef: 'Authorised director/guarantor CRB' });
    } else {
      const m: Record<typeof b, { pts: number; txt: string }> = {
        CLEAN: { pts: 2, txt: 'No active adverse status or material arrears' },
        THIN_OR_OLD_RESOLVED: { pts: 1, txt: 'Thin-file or old resolved adverse history' },
        ACTIVE_ADVERSE: { pts: 0, txt: 'Active unresolved material adverse status' },
      };
      c4Factors.push({ code: '4.3', category: 4, label: 'Relevant directors / guarantors', maxPoints: 2, points: m[b].pts, status: 'SCORED', observedValue: b.replace(/_/g, ' '), thresholdMet: m[b].txt, evidenceRef: 'Lawful director/guarantor bureau check' });
    }
  }
  {
    const v = input.crbObligationsConsistent;
    c4Factors.push(
      v === null
        ? { code: '4.4', category: 4, label: 'Obligations consistency', maxPoints: 1, points: null, status: 'NA', observedValue: 'N/A', thresholdMet: 'Reconciliation pending', evidenceRef: 'CRB vs statement obligations' }
        : { code: '4.4', category: 4, label: 'Obligations consistency', maxPoints: 1, points: v ? 1 : 0, status: 'SCORED', observedValue: v ? 'Reconciled' : 'Material mismatch', thresholdMet: v ? 'Disclosed obligations reconcile' : 'Unresolved omission/mismatch', evidenceRef: 'CRB vs statement debt service' }
    );
  }
  {
    const v = input.crbNoRecentUnresolved24m;
    c4Factors.push(
      v === null
        ? { code: '4.5', category: 4, label: 'Recency & resolution', maxPoints: 1, points: null, status: 'NA', observedValue: 'N/A', thresholdMet: 'Not assessed', evidenceRef: 'CRB adverse event dates' }
        : { code: '4.5', category: 4, label: 'Recency & resolution', maxPoints: 1, points: v ? 1 : 0, status: 'SCORED', observedValue: v ? 'Clear >24m' : 'Unresolved <24m', thresholdMet: v ? 'No unresolved adverse event within 24m' : 'Unresolved adverse event within 24m', evidenceRef: 'CRB event & resolution dates' }
    );
  }

  // ================= CATEGORY 5: YEARS OF OPERATION (5 pts) =================
  const c5Factors: FactorScoreResult[] = [];
  {
    const y = input.verifiedYearsOperating;
    if (y === null) {
      missingDataReasons.push('5.1 Verified business operating start date uncertain');
      c5Factors.push({
        code: '5.1',
        category: 5,
        label: 'Verified operating history',
        maxPoints: 5,
        points: null,
        status: 'NA',
        observedValue: 'N/A',
        thresholdMet: 'Operating commencement date uncertain — route for review',
        evidenceRef: 'Trading start evidence (distinct from reg date)',
      });
    } else {
      const pts = y >= 7 ? 5 : y >= 5 ? 4 : y >= 3 ? 3 : y >= 2 ? 2 : y >= 1 ? 1 : 0;
      const band = y >= 7 ? '7+ years' : y >= 5 ? '5 to <7 years' : y >= 3 ? '3 to <5 years' : y >= 2 ? '2 to <3 years' : y >= 1 ? '1 to <2 years' : '<1 year';
      c5Factors.push({
        code: '5.1',
        category: 5,
        label: 'Verified operating history',
        maxPoints: 5,
        points: pts,
        status: 'SCORED',
        observedValue: `${y.toFixed(1)} years`,
        thresholdMet: band,
        evidenceRef: 'Verified trading commencement records',
      });
    }
  }

  // ---- SUMMARIZE 5 CATEGORIES WITH STRICT POINT CEILINGS (40 / 25 / 20 / 10 / 5) ----
  const buildCategory = (
    category: 1 | 2 | 3 | 4 | 5,
    name: string,
    maxPoints: number,
    factors: FactorScoreResult[]
  ): CategoryScoreSummary => {
    const scored = factors.filter((f) => f.status === 'SCORED' && f.points !== null);
    const points = Math.min(
      maxPoints,
      scored.reduce((s, f) => s + (f.points || 0), 0)
    );
    const assessedMax = Math.min(
      maxPoints,
      scored.reduce((s, f) => s + f.maxPoints, 0)
    );
    return {
      category,
      name,
      maxPoints,
      assessedMax,
      points,
      hasMissingFactors: scored.length < factors.length,
      factors,
    };
  };

  const categoryScores: CategoryScoreSummary[] = [
    buildCategory(1, 'Bank & M-Pesa behaviour', 40, c1Factors),
    buildCategory(2, 'Revenue versus expenses', 25, c2Factors),
    buildCategory(3, 'Company structure and resilience', 20, c3Factors),
    buildCategory(4, 'CRB status', 10, c4Factors),
    buildCategory(5, 'Years of operation', 5, c5Factors),
  ];

  const assessedPoints = Math.min(100, categoryScores.reduce((s, c) => s + c.points, 0));
  const assessedMax = Math.min(100, categoryScores.reduce((s, c) => s + c.assessedMax, 0));
  const anyMissing = assessedMax < 100;
  if (anyMissing) {
    provisionalReasons.push(
      `Missing material factors: assessed ${assessedPoints} / ${assessedMax} points (not rescaled to 100 per Missing-Data Rule).`
    );
  }
  const isProvisional = !hasSixMonths || anyMissing || !input.reconciledWithinTolerance;
  const finalPolicyScore = isProvisional ? null : assessedPoints;

  // Separate Data Confidence Score (0-100: 25/20/20/15/10/10)
  const cc = {
    coverageAndRecency: clamp(Math.round(input.confidenceComponents.coverageAndRecency), 0, 25),
    sourceProvenance: clamp(Math.round(input.confidenceComponents.sourceProvenance), 0, 20),
    reconciliation: clamp(Math.round(input.confidenceComponents.reconciliation), 0, 20),
    transactionClassification: clamp(Math.round(input.confidenceComponents.transactionClassification), 0, 15),
    crossSourceConsistency: clamp(Math.round(input.confidenceComponents.crossSourceConsistency), 0, 10),
    identityDocumentConsistency: clamp(Math.round(input.confidenceComponents.identityDocumentConsistency), 0, 10),
  };
  const confidenceScore =
    cc.coverageAndRecency +
    cc.sourceProvenance +
    cc.reconciliation +
    cc.transactionClassification +
    cc.crossSourceConsistency +
    cc.identityDocumentConsistency;
  const confidenceBand: 'High' | 'Moderate' | 'Low' | 'Very low' =
    confidenceScore >= 90 ? 'High' : confidenceScore >= 75 ? 'Moderate' : confidenceScore >= 60 ? 'Low' : 'Very low';

  // Policy Score Band (Section 6.6)
  const effectiveForBand = finalPolicyScore ?? assessedPoints;
  const scoreBand: 'Strong' | 'Acceptable' | 'Caution' | 'High risk' =
    effectiveForBand >= 80
      ? 'Strong'
      : effectiveForBand >= 65
      ? 'Acceptable'
      : effectiveForBand >= 50
      ? 'Caution'
      : 'High risk';
  const riskGrade =
    effectiveForBand >= 86
      ? 'A'
      : effectiveForBand >= 80
      ? 'A-'
      : effectiveForBand >= 72
      ? 'B+'
      : effectiveForBand >= 65
      ? 'B'
      : effectiveForBand >= 50
      ? 'C+'
      : 'D';

  if (arrCapBreached) {
    negativeReasons.push(
      `Requested amount (KES ${input.requestedAmountKes.toLocaleString()}) exceeds 70% ISP ARR cap (KES ${(arr70Cap || 0).toLocaleString()}).`
    );
  }

  // Decision Recommendation (Section 8.2 & 8.3)
  let decisionStatus: CreditScorecardOutput['decision_status'] = 'MANUAL_REVIEW';
  if (hardStopFlags.length > 0) {
    decisionStatus = 'MANUAL_REVIEW';
  } else if (isProvisional) {
    decisionStatus = 'PROVISIONAL';
  } else if (confidenceScore < 75) {
    decisionStatus = 'MANUAL_REVIEW';
  } else if (effectiveForBand >= 80 && !arrCapBreached && (dscrProforma === null || dscrProforma >= 1.25)) {
    decisionStatus = 'APPROVE_RECOMMENDATION';
  } else if (effectiveForBand >= 65) {
    decisionStatus = 'CONDITIONAL_REVIEW';
  } else if (effectiveForBand >= 50) {
    decisionStatus = 'MANUAL_REVIEW';
  } else {
    decisionStatus = 'DECLINE_RECOMMENDATION';
  }

  return {
    policy_version: SCORING_POLICY_VERSION,
    feature_version: FEATURE_ENGINE_VERSION,
    calculated_at: new Date().toISOString(),
    policy_score: finalPolicyScore,
    assessed_points: assessedPoints,
    assessed_max: assessedMax,
    is_provisional: isProvisional,
    provisional_reasons: provisionalReasons,
    score_band: scoreBand,
    risk_grade: riskGrade,
    category_scores: categoryScores,
    data_confidence: {
      score: confidenceScore,
      band: confidenceBand,
      components: cc,
      missing_data_reasons: missingDataReasons,
    },
    financial_metrics: {
      ttm_operating_receipts_kes: Math.round(input.ttmOperatingReceiptsKes),
      annualised_estimate_kes: annualisedEstimate,
      recurring_evidenced: input.recurringRevenueEvidenced,
      mrr_verified_kes: mrr,
      drr_verified_kes: drr,
      arr_verified_kes: arr,
      arr_70pct_cap_kes: arr70Cap,
      arr_cap_breached: arrCapBreached,
      operating_margin_pct: operatingMarginPct,
      monthly_operating_cash_kes: Math.round(monthlyCash),
      dscr_proforma: dscrProforma,
      liquidity_buffer_days: input.liquidityBufferDays,
      top_customer_share_pct: input.topCustomerSharePct,
      revenue_cv_6m: hasSixMonths ? input.monthlyReceiptCvPct : null,
      revenue_trend_3v3: hasSixMonths ? input.recentRevenueTrendPct : null,
      expense_cv_6m: hasSixMonths ? input.expenseCvPct : null,
      operating_cash_positive_months_6m: hasSixMonths ? input.positiveCashFlowMonths6m : null,
      excluded_transfers_kes: Math.round(input.excludedTransfersKes),
      excluded_financing_kes: Math.round(input.excludedFinancingKes),
      reconciled_within_tolerance: input.reconciledWithinTolerance,
    },
    payment_timing: {
      windows: rawComputed,
      total_verified_receipts_kes: Math.round(totalWindowReceipts),
      peak_payment_window: peakWindow,
      lowest_payment_window: lowestWindow,
      peak_repeat_pct: input.peakWindowRepeatPct,
      reliability_band: reliabilityBand,
      insufficient_history_warning: hasSixMonths
        ? null
        : 'Insufficient history for stable pattern inference (< 6 complete months).',
    },
    ai_pd_12m: {
      value: null,
      status: 'NOT_AVAILABLE',
      model_status: AI_MODEL_STATUS,
      gate_requirement: 'Requires ≥1,000 fully matured 12m loan outcomes & ≥100 default events + independent calibration sign-off.',
    },
    reason_codes: {
      positive: positiveReasons,
      negative: negativeReasons,
      hard_stop_flags: hardStopFlags,
    },
    decision_status: decisionStatus,
    compliance_notices: [
      'Kenya CBK CRB Regulations 2020 (Reg 40): Credit score informs appraisal and must NOT be the sole basis to decline credit; written reasons are required.',
      'Kenya Data Protection Act 2019 (Sec 35): Significant credit decisions require human review, lawful basis, and borrower reconsideration channels.',
      'Policy v1.0 baseline thresholds are provisional and require empirical portfolio calibration before automated approval/decline rules.',
    ],
  };
}
