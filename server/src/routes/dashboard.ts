import { OPEN_LOAN_DEMAND } from '../domain/loanDemand.js';
import { Router } from 'express';
import { getDb, newId } from '../db/index.js';
import { isSubmoduleAllowed } from '../domain/rbac.js';
import { requireAuth, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { formatKes, nowNairobiISO, todayNairobiISO } from '../domain/money.js';

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function getLast6Months(anchorYm: string): Array<{ ym: string; label: string }> {
  const [y0, m0] = anchorYm.split('-').map(Number);
  const res: Array<{ ym: string; label: string }> = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(y0, m0 - 1 - i, 1));
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    res.push({ ym, label: MONTH_LABELS[d.getUTCMonth()] });
  }
  return res;
}

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth, requirePortal('ADMIN'));

/**
 * Live 4-Tier Dashboard > Overview (Section 4.3 & 12.1)
 * All KPIs, charts, funnel, PAR ageing and ledger rows are computed live from SQLite.
 */
dashboardRouter.get('/overview', requireSubmodule('dashboard:overview', 'dashboard:quick-stats'), (req, res) => {
  res.set('Cache-Control','no-store');
  const auth = req.auth!;
  const can = (id: string) => isSubmoduleAllowed(auth.access, id);
  const widget = (key: string) => auth.access.allowedWidgets.includes(key);
  const db = getDb();

  const facilityTotals = db
    .prepare(
      `SELECT
         COUNT(*) AS total_facilities,
         COUNT(CASE WHEN disbursed_principal_cents>0 AND status IN ('ACTIVE','OVERDUE','RESTRUCTURED') THEN 1 END) AS active_facilities,
         COUNT(DISTINCT CASE WHEN disbursed_principal_cents>0 AND status IN ('ACTIVE','OVERDUE','RESTRUCTURED') THEN product_family END) AS active_families,
         COUNT(CASE WHEN disbursed_principal_cents > 0 THEN 1 END) AS funded_facilities,
         COALESCE(SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM payroll_application_intents i WHERE i.application_id=facilities.application_id AND i.limit_facility_id IS NOT NULL) THEN approved_limit_cents ELSE 0 END), 0) AS approved_limit_cents,
         COALESCE(SUM(disbursed_principal_cents), 0) AS disbursed_principal_cents,
         COALESCE(SUM(outstanding_principal_cents), 0) AS outstanding_principal_cents,
         COALESCE(SUM(accrued_interest_fees_cents), 0) AS accrued_interest_fees_cents,
         COALESCE(SUM(CASE WHEN product_family = 'PAYROLL_FINANCING' THEN outstanding_principal_cents ELSE 0 END), 0) AS pf_exposure_cents,
         COALESCE(SUM(CASE WHEN product_family = 'WORKING_CAPITAL' THEN outstanding_principal_cents ELSE 0 END), 0) AS wc_exposure_cents,
         COALESCE(SUM(CASE WHEN product_family = 'DIGITAL_INFRASTRUCTURE' THEN outstanding_principal_cents ELSE 0 END), 0) AS di_exposure_cents,
         COALESCE(SUM(CASE WHEN days_past_due > 0 THEN outstanding_principal_cents ELSE 0 END), 0) AS par_gt_0_cents,
         COALESCE(SUM(CASE WHEN days_past_due > 30 THEN outstanding_principal_cents ELSE 0 END), 0) AS par_gt_30_cents
       FROM facilities`
    )
    .get() as Record<string, number>;

  const fundedStatuses = "('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE')";
  const saExposure = db
    .prepare(
      `SELECT
         COUNT(*) AS total_advances,
         COALESCE(SUM(CASE WHEN status IN ('DISBURSED','EMPLOYER_OVERDUE') THEN requested_amount_cents ELSE 0 END), 0) AS sa_outstanding_cents,
         COALESCE(SUM(requested_amount_cents), 0) AS sa_total_disbursed_cents,
         COALESCE(SUM(processing_fee_cents), 0) AS sa_fee_income_cents
       FROM salary_advances WHERE status IN ${fundedStatuses}`
    )
    .get() as Record<string, number>;

  const pipeline = db
    .prepare(
      `SELECT
         COUNT(*) AS pending_count,
         COALESCE(SUM(requested_amount_cents), 0) AS pipeline_value_cents
       FROM ${OPEN_LOAN_DEMAND}`
    )
    .get() as { pending_count: number; pipeline_value_cents: number };

  const collections = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN clearing_status = 'CLEARED' THEN amount_cents ELSE 0 END), 0) AS cleared_receipts_cents,
         COALESCE(SUM(CASE WHEN clearing_status = 'PENDING_CLEARING' THEN amount_cents ELSE 0 END), 0) AS pending_clearing_cents
       FROM payment_receipts`
    )
    .get() as { cleared_receipts_cents: number; pending_clearing_cents: number };

  const totalPortfolioDisbursed =
    facilityTotals.disbursed_principal_cents + saExposure.sa_total_disbursed_cents;
  const totalOutstanding =
    facilityTotals.outstanding_principal_cents + saExposure.sa_outstanding_cents;
  const totalRevenueCents =
    facilityTotals.accrued_interest_fees_cents + saExposure.sa_fee_income_cents;
  const par30Pct =
    totalOutstanding > 0
      ? Number(((facilityTotals.par_gt_30_cents / totalOutstanding) * 100).toFixed(2))
      : 0;

  const anchorYm = todayNairobiISO().slice(0, 7);
  const monthsWindow = getLast6Months(anchorYm);
  const firstYm = monthsWindow[0].ym;

  const facRowsAll = db
    .prepare(
      `SELECT substr(created_at, 1, 7) AS ym, product_family, status, approved_limit_cents,
              disbursed_principal_cents, outstanding_principal_cents, accrued_interest_fees_cents
       FROM facilities`
    )
    .all() as Array<{
    ym: string;
    product_family: string;
    status: string;
    approved_limit_cents: number;
    disbursed_principal_cents: number;
    outstanding_principal_cents: number;
    accrued_interest_fees_cents: number;
  }>;

  const saRowsAll = db
    .prepare(`SELECT substr(requested_at, 1, 7) AS ym, requested_amount_cents, processing_fee_cents, status FROM salary_advances WHERE status IN ${fundedStatuses}`)
    .all() as Array<{ ym: string; requested_amount_cents: number; processing_fee_cents: number; status: string }>;

  const rcpByMonthMap = new Map<string, number>();
  for (const row of db
    .prepare(
      `SELECT substr(value_date, 1, 7) AS ym, COALESCE(SUM(amount_cents), 0) AS cents
       FROM payment_receipts WHERE clearing_status = 'CLEARED' GROUP BY substr(value_date, 1, 7)`
    )
    .all() as Array<{ ym: string; cents: number }>) {
    rcpByMonthMap.set(row.ym, row.cents);
  }

  const invByMonthMap = new Map<string, number>();
  for (const row of db
    .prepare(
      `SELECT COALESCE(NULLIF(billing_period, ''), substr(due_date, 1, 7)) AS ym,
              COALESCE(SUM(total_amount_cents), 0) AS cents
       FROM invoices GROUP BY ym`
    )
    .all() as Array<{ ym: string; cents: number }>) {
    invByMonthMap.set(row.ym, row.cents);
  }

  const appByMonthMap = new Map<string, number>();
  for (const row of db
    .prepare(
      `SELECT substr(created_at, 1, 7) AS ym, COALESCE(SUM(requested_amount_cents), 0) AS cents
       FROM ${OPEN_LOAN_DEMAND}
       GROUP BY substr(created_at, 1, 7)`
    )
    .all() as Array<{ ym: string; cents: number }>) {
    appByMonthMap.set(row.ym, row.cents);
  }

  const buildCumulativeSeries = (getMonthCents: (ym: string) => number, priorCents: number): number[] => {
    let running = priorCents;
    return monthsWindow.map(({ ym }) => {
      running += getMonthCents(ym);
      return Math.round(running / 100);
    });
  };

  const facDisbPrior = facRowsAll.filter((r) => r.ym < firstYm).reduce((a, b) => a + b.disbursed_principal_cents, 0);
  const saDisbPrior = saRowsAll.filter((r) => r.ym < firstYm).reduce((a, b) => a + b.requested_amount_cents, 0);
  const facOutPrior = facRowsAll.filter((r) => r.ym < firstYm).reduce((a, b) => a + b.outstanding_principal_cents, 0);
  const saOutPrior = saRowsAll
    .filter((r) => r.ym < firstYm && ['DISBURSED', 'EMPLOYER_OVERDUE'].includes(r.status))
    .reduce((a, b) => a + b.requested_amount_cents, 0);

  let priorCleared = 0;
  for (const [ym, cents] of rcpByMonthMap.entries()) {
    if (ym < firstYm) priorCleared += cents;
  }
  let priorPipe = 0;
  for (const [ym, cents] of appByMonthMap.entries()) {
    if (ym < firstYm) priorPipe += cents;
  }

  const disbursedSpark = buildCumulativeSeries(
    (ym) =>
      facRowsAll.filter((r) => r.ym === ym).reduce((a, b) => a + b.disbursed_principal_cents, 0) +
      saRowsAll.filter((r) => r.ym === ym).reduce((a, b) => a + b.requested_amount_cents, 0),
    facDisbPrior + saDisbPrior
  );
  const outstandingSpark = buildCumulativeSeries(
    (ym) =>
      facRowsAll.filter((r) => r.ym === ym).reduce((a, b) => a + b.outstanding_principal_cents, 0) +
      saRowsAll
        .filter((r) => r.ym === ym && ['DISBURSED', 'EMPLOYER_OVERDUE'].includes(r.status))
        .reduce((a, b) => a + b.requested_amount_cents, 0),
    facOutPrior + saOutPrior
  );
  const pipelineSpark = buildCumulativeSeries((ym) => appByMonthMap.get(ym) || 0, priorPipe);
  const activeCountSpark = (() => {
    let running = facRowsAll.filter(
      (r) => r.ym < firstYm && r.disbursed_principal_cents > 0 && ['ACTIVE', 'OVERDUE', 'RESTRUCTURED'].includes(r.status)
    ).length;
    return monthsWindow.map(({ ym }) => {
      running += facRowsAll.filter(
        (r) => r.ym === ym && r.disbursed_principal_cents > 0 && ['ACTIVE', 'OVERDUE', 'RESTRUCTURED'].includes(r.status)
      ).length;
      return running;
    });
  })();
  const saSpark = buildCumulativeSeries(
    (ym) =>
      saRowsAll
        .filter((r) => r.ym === ym && ['DISBURSED', 'EMPLOYER_OVERDUE'].includes(r.status))
        .reduce((a, b) => a + b.requested_amount_cents, 0),
    saOutPrior
  );
  const famSpark = (fam: string) =>
    buildCumulativeSeries(
      (ym) =>
        facRowsAll
          .filter((r) => r.ym === ym && r.product_family === fam)
          .reduce((a, b) => a + b.outstanding_principal_cents, 0),
      facRowsAll
        .filter((r) => r.ym < firstYm && r.product_family === fam)
        .reduce((a, b) => a + b.outstanding_principal_cents, 0)
    );
  const collectionsSpark = buildCumulativeSeries((ym) => rcpByMonthMap.get(ym) || 0, priorCleared);
  const revenueSpark = buildCumulativeSeries(
    (ym) =>
      facRowsAll.filter((r) => r.ym === ym).reduce((a, b) => a + b.accrued_interest_fees_cents, 0) +
      saRowsAll.filter((r) => r.ym === ym).reduce((a, b) => a + b.processing_fee_cents, 0),
    facRowsAll.filter((r) => r.ym < firstYm).reduce((a, b) => a + b.accrued_interest_fees_cents, 0) +
      saRowsAll.filter((r) => r.ym < firstYm).reduce((a, b) => a + b.processing_fee_cents, 0)
  );

  // Tier 1: 10 Core Metric Cards (100% SQLite-derived KPIs & sparklines)
  const coreMetrics = [
    {
      id: 'disbursed_volume',
      label: 'Disbursed Principal',
      valueCents: totalPortfolioDisbursed,
      formattedValue: formatKes(totalPortfolioDisbursed),
      context: `${facilityTotals.funded_facilities} funded facilities + ${saExposure.total_advances} advances`,
      tone: 'purple',
      sparkline: disbursedSpark,
    },
    {
      id: 'outstanding_book',
      label: 'Outstanding Portfolio',
      valueCents: totalOutstanding,
      formattedValue: formatKes(totalOutstanding),
      context: `Approved limits ${formatKes(facilityTotals.approved_limit_cents)}`,
      tone: 'magenta',
      sparkline: outstandingSpark,
    },
    {
      id: 'demand_pipeline',
      label: 'Demand Pipeline',
      valueCents: pipeline.pipeline_value_cents,
      formattedValue: formatKes(pipeline.pipeline_value_cents),
      context: `${pipeline.pending_count} undisbursed loan request${pipeline.pending_count === 1 ? '' : 's'}`,
      tone: 'orange',
      sparkline: pipelineSpark,
    },
    {
      id: 'active_accounts',
      label: 'Active Facilities',
      valueCents: facilityTotals.active_facilities,
      formattedValue: String(facilityTotals.active_facilities),
      context: `Active product families: ${facilityTotals.active_families}`,
      tone: 'purple',
      sparkline: activeCountSpark,
    },
    {
      id: 'sa_exposure',
      label: 'Salary Advance Book',
      valueCents: saExposure.sa_outstanding_cents,
      formattedValue: formatKes(saExposure.sa_outstanding_cents),
      context: `Employer obligor • 1/3 net salary cap`,
      tone: 'orange',
      sparkline: saSpark,
    },
    {
      id: 'pf_exposure',
      label: 'Payroll Financing',
      valueCents: facilityTotals.pf_exposure_cents,
      formattedValue: formatKes(facilityTotals.pf_exposure_cents),
      context: `Manual repayment • per batch due date`,
      tone: 'magenta',
      sparkline: famSpark('PAYROLL_FINANCING'),
    },
    {
      id: 'wc_exposure',
      label: 'Working Capital',
      valueCents: facilityTotals.wc_exposure_cents,
      formattedValue: formatKes(facilityTotals.wc_exposure_cents),
      context: `Term & revolving • ISP/SME`,
      tone: 'purple',
      sparkline: famSpark('WORKING_CAPITAL'),
    },
    {
      id: 'di_exposure',
      label: 'Digital Infrastructure',
      valueCents: facilityTotals.di_exposure_cents,
      formattedValue: formatKes(facilityTotals.di_exposure_cents),
      context: `Racks, cross-connects, ASN & licences`,
      tone: 'teal',
      sparkline: famSpark('DIGITAL_INFRASTRUCTURE'),
    },
    {
      id: 'collections_cleared',
      label: 'Cleared Collections',
      valueCents: collections.cleared_receipts_cents,
      formattedValue: formatKes(collections.cleared_receipts_cents),
      context: `Pending cheque clearing: ${formatKes(collections.pending_clearing_cents)}`,
      tone: 'teal',
      sparkline: collectionsSpark,
    },
    {
      id: 'revenue_and_par',
      label: 'Fee & Interest Income',
      valueCents: totalRevenueCents,
      formattedValue: formatKes(totalRevenueCents),
      context: `PAR > 30 days: ${par30Pct}% (${formatKes(facilityTotals.par_gt_30_cents)})`,
      tone: par30Pct > 10 ? 'magenta' : 'orange',
      sparkline: revenueSpark,
    },
  ];

  // Tier 2: Live 6-Month Performance Visualisations
  const approvedAdvances = db.prepare("SELECT substr(requested_at, 1, 7) AS ym, SUM(requested_amount_cents) AS cents FROM salary_advances WHERE status = 'APPROVED' GROUP BY ym").all();
  const monthlyPerformance = monthsWindow.map(({ ym, label }) => {
    const monthFac = facRowsAll.filter((r) => r.ym === ym);
    const monthSa = saRowsAll.filter((r) => r.ym === ym);
    const disbursedCents =
      monthFac.reduce((a, b) => a + b.disbursed_principal_cents, 0) +
      monthSa.reduce((a, b) => a + b.requested_amount_cents, 0);
    const approvedLimitCents =
      monthFac.reduce((a, b) => a + b.approved_limit_cents, 0) + Number(approvedAdvances.find(row => row.ym === ym)?.cents || 0) +
      monthSa.reduce((a, b) => a + b.requested_amount_cents, 0);
    const collectedCents = rcpByMonthMap.get(ym) || 0;
    const expectedCents = invByMonthMap.get(ym) || 0;
    return {
      month: label,
      targetKes: Math.round(approvedLimitCents / 100),
      disbursedKes: Math.round(disbursedCents / 100),
      expectedKes: Math.round(expectedCents / 100),
      collectedKes: Math.round(collectedCents / 100),
    };
  });

  const productDiversity = [
    { name: 'Digital Infrastructure', valueCents: facilityTotals.di_exposure_cents, color: '#087F8C' },
    { name: 'Working Capital', valueCents: facilityTotals.wc_exposure_cents, color: '#9403AC' },
    { name: 'Payroll Financing', valueCents: facilityTotals.pf_exposure_cents, color: '#A30653' },
    { name: 'Salary Advance', valueCents: saExposure.sa_outstanding_cents, color: '#F86805' },
  ];

  // Tier 3: Diagnostic Triad (Exact DB Counts — Zero Synthetic Offsets)
  const leadCount = (db.prepare(`SELECT COUNT(*) AS c FROM leads`).get() as { c: number }).c;
  const qualLeadCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM leads WHERE status IN ('QUALIFIED','INVITED','CONVERTED')`).get() as { c: number }
  ).c;
  const appCount = (db.prepare(`SELECT COUNT(*) AS c FROM credit_applications`).get() as { c: number }).c;
  const approvedCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM credit_applications WHERE status IN ('CONDITIONALLY_APPROVED','APPROVED','DISBURSED')`
      )
      .get() as { c: number }
  ).c;
  const disbursedCount = facilityTotals.funded_facilities;
  const funnelMax = Math.max(1, leadCount, appCount, disbursedCount);

  const originationFunnel = [
    { stage: 'Leads Captured', count: leadCount, pct: leadCount > 0 ? Math.min(100, Math.round((leadCount / funnelMax) * 100)) : 0 },
    { stage: 'Qualified / Invited', count: qualLeadCount, pct: qualLeadCount > 0 ? Math.min(100, Math.round((qualLeadCount / funnelMax) * 100)) : 0 },
    { stage: 'Credit Applications', count: appCount, pct: appCount > 0 ? Math.min(100, Math.round((appCount / funnelMax) * 100)) : 0 },
    { stage: 'Credit Approved', count: approvedCount, pct: approvedCount > 0 ? Math.min(100, Math.round((approvedCount / funnelMax) * 100)) : 0 },
    { stage: 'Disbursed Facilities', count: disbursedCount, pct: disbursedCount > 0 ? Math.min(100, Math.round((disbursedCount / funnelMax) * 100)) : 0 },
  ];

  const saAutoStats = db
    .prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN auto_approved = 1 THEN 1 ELSE 0 END) AS auto_cnt FROM salary_advances`)
    .get() as { total: number; auto_cnt: number };
  const pendingClearingStats = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount_cents), 0) AS cents FROM payment_receipts WHERE clearing_status = 'PENDING_CLEARING'`
    )
    .get() as { cnt: number; cents: number };
  const invoiceTotals = db
    .prepare(`SELECT COALESCE(SUM(total_amount_cents), 0) AS billed_cents FROM invoices`)
    .get() as { billed_cents: number };
  const batchRows = db
    .prepare(`SELECT created_at, locked_at FROM payroll_batches WHERE locked_at IS NOT NULL`)
    .all() as Array<{ created_at: string; locked_at: string }>;
  let avgBatchTurnaroundMins = 0;
  if (batchRows.length > 0) {
    const totalMins = batchRows.reduce((acc, b) => {
      const diffMs = Math.max(0, new Date(b.locked_at).getTime() - new Date(b.created_at).getTime());
      return acc + diffMs / 60000;
    }, 0);
    avgBatchTurnaroundMins = Math.round(totalMins / batchRows.length);
  }
  const quickStats = {
    autoApprovalRatePct:
      saAutoStats.total > 0 ? Math.round(((saAutoStats.auto_cnt || 0) / saAutoStats.total) * 100) : 0,
    totalSalaryAdvances: saAutoStats.total,
    pendingClearingCount: pendingClearingStats.cnt,
    pendingClearingCents: pendingClearingStats.cents,
    collectionEfficiencyPct:
      invoiceTotals.billed_cents > 0
        ? Math.min(100, Number(((collections.cleared_receipts_cents / invoiceTotals.billed_cents) * 100).toFixed(1)))
        : 0,
    avgBatchTurnaroundMins,
    payrollBatchesCount: batchRows.length,
  };

  const parBuckets = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN days_past_due = 0 THEN outstanding_principal_cents ELSE 0 END), 0) AS current_cents,
         COALESCE(SUM(CASE WHEN days_past_due BETWEEN 1 AND 30 THEN outstanding_principal_cents ELSE 0 END), 0) AS dpd_1_30_cents,
         COALESCE(SUM(CASE WHEN days_past_due BETWEEN 31 AND 60 THEN outstanding_principal_cents ELSE 0 END), 0) AS dpd_31_60_cents,
         COALESCE(SUM(CASE WHEN days_past_due BETWEEN 61 AND 90 THEN outstanding_principal_cents ELSE 0 END), 0) AS dpd_61_90_cents,
         COALESCE(SUM(CASE WHEN days_past_due > 90 THEN outstanding_principal_cents ELSE 0 END), 0) AS dpd_90_plus_cents
       FROM facilities`
    )
    .get() as Record<string, number>;

  const priorityActions = db
    .prepare(
      `SELECT * FROM work_items WHERE status != 'RESOLVED' ORDER BY
       CASE priority WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'MEDIUM' THEN 3 ELSE 4 END, created_at DESC LIMIT 6`
    )
    .all();

  // Tier 4: Live Portfolio Ledger
  const portfolioLedger = db
    .prepare(
      `SELECT f.*, d.controlling_constraint, d.effective_due_date
       FROM facilities f
       LEFT JOIN facility_drawdowns d ON d.id = (
         SELECT draw.id FROM facility_drawdowns draw WHERE draw.facility_id=f.id AND draw.status IN ('ACTIVE','OVERDUE','PARTIALLY_PAID') AND draw.outstanding_cents>0
         ORDER BY draw.effective_due_date IS NULL, draw.effective_due_date, draw.id LIMIT 1
       )
       WHERE f.disbursed_principal_cents > 0
       ORDER BY f.days_past_due DESC, f.outstanding_principal_cents DESC`
    )
    .all();

  // Counts are review indicators, never instructions to delete records.
  const readiness = auth.access.roleCode === 'SUPER_ADMIN' && !auth.isPreview ? db.prepare(`
    SELECT (SELECT count(*) FROM ownership_review WHERE disposition='OPEN') AS openOwnership,
      (SELECT count(*) FROM net_salary_snapshots WHERE period_label NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
         OR substr(period_label,6) NOT BETWEEN '01' AND '12') AS invalidPeriods,
      (SELECT count(*) FROM payment_instructions WHERE status='FAILED') AS failedPayments,
      (SELECT count(*) FROM verification_quarantine) AS quarantined,
      (SELECT count(*) FROM invoices WHERE instr(lower(id),'seed')>0) +
      (SELECT count(*) FROM salary_advances WHERE instr(lower(id),'seed')>0) +
      (SELECT count(*) FROM payment_instructions WHERE instr(lower(id),'seed')>0) +
      (SELECT count(*) FROM reconciliation_entries WHERE instr(lower(id),'seed')>0) AS seedMarkers,
      (SELECT count(*) FROM (SELECT j.id FROM journals j LEFT JOIN journal_lines l ON j.id=l.journal_id
        GROUP BY j.id HAVING count(l.journal_id)<2 OR sum(l.debit_cents)<>sum(l.credit_cents))) AS journalExceptions
  `).get() : undefined;

  res.json({
    asOf: new Date().toISOString(),
    readiness,
    canViewLedger: can('loans:register'),
    coreMetrics: widget('wgt_core_kpis') ? coreMetrics : [],
    monthlyPerformance: widget('wgt_disbursement_velocity') ? monthlyPerformance : [],
    productDiversity: widget('wgt_product_mix') ? productDiversity : [],
    originationFunnel: widget('wgt_par_funnel') ? originationFunnel : [],
    quickStats: can('dashboard:quick-stats') ? quickStats : undefined,
    parAgeing: widget('wgt_par_funnel') ? [
      { bucket: 'Current (0 DPD)', amountCents: parBuckets.current_cents + saExposure.sa_outstanding_cents, color: '#087F8C' },
      { bucket: 'PAR 1–30', amountCents: parBuckets.dpd_1_30_cents, color: '#9403AC' },
      { bucket: 'PAR 31–60', amountCents: parBuckets.dpd_31_60_cents, color: '#F86805' },
      { bucket: 'PAR 61–90', amountCents: parBuckets.dpd_61_90_cents, color: '#A30653' },
      { bucket: 'PAR 90+', amountCents: parBuckets.dpd_90_plus_cents, color: '#7F1D1D' },
    ] : [],
    priorityActions: widget('wgt_4eyes_approvals') && can('operations:queues') ? priorityActions : [],
    portfolioLedger: can('loans:register') ? portfolioLedger : [],
  });
});

dashboardRouter.get('/quick-search', requireSubmodule('dashboard:quick-search'), (req, res) => {
  if (req.query.q !== undefined && typeof req.query.q !== 'string') return void res.status(400).json({ error: 'Search text must be a single value.' });
  const q = String(req.query.q || '').trim();
  if (!q) {
    res.json({ results: [] });
    return;
  }
  if (q.length > 100) return void res.status(400).json({ error: 'Search text must be 100 characters or fewer.' });
  const db = getDb();
  const can = (id: string) => isSubmoduleAllowed(req.auth!.access, id);
  // Treat % and _ as plain characters, not wildcards.
  const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;

  const smes = !can('registration:smes') ? [] : db
    .prepare(`SELECT id, trading_name AS title, registration_number AS subtitle, 'SME' AS type FROM smes WHERE trading_name LIKE ? ESCAPE '\\' OR legal_name LIKE ? ESCAPE '\\' OR registration_number LIKE ? ESCAPE '\\' LIMIT 8`)
    .all(like, like, like);
  const facilities = !can('loans:register') ? [] : db
    .prepare(`SELECT id, facility_no AS title, obligor_name || ' • ' || product_family AS subtitle, 'FACILITY' AS type FROM facilities WHERE facility_no LIKE ? ESCAPE '\\' OR obligor_name LIKE ? ESCAPE '\\' LIMIT 8`)
    .all(like, like);
  const individuals = !can('registration:individuals') ? [] : db
    .prepare(`SELECT id, full_name AS title, 'ID: ****' || SUBSTR(national_id, -4) AS subtitle, 'INDIVIDUAL' AS type FROM individual_customers WHERE full_name LIKE ? ESCAPE '\\' OR national_id = ? LIMIT 8`)
    .all(like, q);
  const batches = !can('payroll:batches') ? [] : db
    .prepare(`SELECT id, batch_no AS title, period_label || ' • ' || status AS subtitle, 'PAYROLL_BATCH' AS type FROM payroll_batches WHERE batch_no LIKE ? ESCAPE '\\' OR period_label LIKE ? ESCAPE '\\' LIMIT 8`)
    .all(like, like);

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'QUICK_SEARCH_LOOKUP', 'SEARCH', ?, 'Admin Quick Search query', ?)`
  ).run(newId('aud'), newId('search'), req.auth!.userId, req.auth!.role, 'quick-search', nowNairobiISO());

  res.json({ results: [...facilities, ...smes, ...individuals, ...batches] });
});

/**
 * Seer AI / Decision Support (Section 5.1)
 * Queries live permission-filtered SQLite records, returns transparent basis & source data.
 * Never approves, disburses, or alters ledger entries autonomously.
 */
dashboardRouter.post('/seer-ai', requireSubmodule('dashboard:seer-ai'), (req, res) => {
  const { prompt } = req.body as { prompt?: string };
  if (typeof prompt !== 'string' || !prompt.trim()) {
    res.status(400).json({error:'Enter a question.'});
    return;
  }
  if (prompt.length > 500) return void res.status(400).json({ error: 'Questions must be 500 characters or fewer.' });
  const text = prompt.toLowerCase();
  const can = (id: string) => isSubmoduleAllowed(req.auth!.access, id);
  const wantsRisk = /overdue|par\b|arrears|risk/.test(text);
  const wantsCheques = /cheque|pending|reconcil/.test(text);
  if (((wantsRisk || !wantsCheques) && !can('loans:register')) ||
      ((wantsCheques || !wantsRisk) && !can('payments:inbound'))) {
    res.status(403).json({error:'Your role cannot view the records needed for this question.'});
    return;
  }
  const db = getDb();

  const facSummary = db
    .prepare(
      `SELECT product_family, COUNT(*) AS cnt, SUM(outstanding_principal_cents) AS out_cents
       FROM facilities GROUP BY product_family`
    )
    .all() as Array<{ product_family: string; cnt: number; out_cents: number }>;

  const overdue = db
    .prepare(`SELECT facility_no, obligor_name, days_past_due, outstanding_principal_cents FROM facilities WHERE days_past_due > 0`)
    .all() as Array<{ facility_no: string; obligor_name: string; days_past_due: number; outstanding_principal_cents: number }>;

  const pendingCheques = db
    .prepare(`SELECT receipt_no, obligor_name, amount_cents FROM payment_receipts WHERE clearing_status = 'PENDING_CLEARING'`)
    .all() as Array<{ receipt_no: string; obligor_name: string; amount_cents: number }>;

  let answer = '';
  let basis = '';

  if (wantsRisk) {
    answer =
      overdue.length > 0
        ? `There ${overdue.length === 1 ? 'is' : 'are'} ${overdue.length} overdue facilit${overdue.length === 1 ? 'y' : 'ies'}: ${overdue
            .map((o) => `${o.facility_no} (${o.obligor_name}) at ${o.days_past_due} DPD with ${formatKes(o.outstanding_principal_cents)} outstanding`)
            .join('; ')}.`
        : 'All facilities are currently 0 DPD (performing).';
    basis = 'Live facilities table (days_past_due > 0), Africa/Nairobi reporting date.';
    if (wantsCheques) {
      answer += ' Pending clearing cheques: ' + pendingCheques.length + '.';
      basis += ' Also includes payment receipts pending clearing.';
    }
  } else if (wantsCheques) {
    answer =
      pendingCheques.length > 0
        ? `Pending clearing cheques: ${pendingCheques
            .map((c) => `${c.receipt_no} from ${c.obligor_name} (${formatKes(c.amount_cents)})`)
            .join(', ')}. Per Section 10 control, uncleared cheques do not settle facility balances until Finance marks them CLEARED.`
        : 'No uncleared cheques are currently pending.';
    basis = 'payment_receipts where clearing_status = PENDING_CLEARING.';
  } else {
    answer = `Live MKASH portfolio breakdown: ${facSummary
      .map((f) => `${f.product_family.replace(/_/g, ' ')}: ${f.cnt} facilit${f.cnt === 1 ? 'y' : 'ies'} (${formatKes(f.out_cents)})`)
      .join(' | ')}. ${pendingCheques.length} cheque(s) pending clearing; ${overdue.length} account(s) in arrears.`;
    basis = 'Aggregated live facilities & payment_receipts subledgers. Advisory only — human approval required for credit or disbursement actions.';
  }

  res.json({
    answer,
    basis,
    guardrail: 'Seer AI is read-only decision support. It cannot approve credit, release disbursements, or modify accounting journals.',
    generatedAt: nowNairobiISO(),
  });
});
