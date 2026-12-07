import { approvalAccess } from '../middleware/approvalAccess.js';
import { Router } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { daysBetweenISO, kesToCents, nowNairobiISO, todayNairobiISO } from '../domain/money.js';
import { hasCapability } from '../domain/rbac.js';
import {
  AFFILIATE_MAX_RATE_BPS,
  AFFILIATE_MIN_RATE_BPS,
  payoutCommissionAccrual,
  runYear1PortfolioCommissionAccrual,
} from '../domain/affiliateEngine.js';
import { postJournal } from '../domain/ledgerEngine.js';

export const affiliateRouter = Router();
affiliateRouter.use(requireAuth, requirePortal('AFFILIATE', 'ADMIN'));

function syncAffiliateRateOverride(
  db: ReturnType<typeof getDb>,
  affiliateId: string,
  affiliateName: string,
  rateBps: number,
  actorName: string,
  now: string
) {
  const pctStr = (rateBps / 100).toFixed(2);
  const existingOvr = db
    .prepare(`SELECT id FROM rate_overrides WHERE entity_type = 'AFFILIATE' AND entity_id = ? AND rule_key = 'AFF_YEAR1_RATE_PCT'`)
    .get(affiliateId) as { id: string } | undefined;
  if (existingOvr) {
    db.prepare(
      `UPDATE rate_overrides SET override_value = ?, entity_name = ?, updated_by = ?, updated_at = ? WHERE id = ?`
    ).run(pctStr, affiliateName, actorName, now, existingOvr.id);
  }
}

affiliateRouter.get(
  '/overview',
  requireSubmodule('affiliates:partners', 'affiliates:referrals', 'affiliates:commissions', 'payments:commissions'),
  (req, res) => {
  const db = getDb();
  const today = todayNairobiISO();

  if (req.auth!.portal === 'AFFILIATE') {
    const affId = req.auth!.affiliateId!;
    const affiliate = db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(affId);
    const referrals = db
      .prepare(
        `SELECT ar.*, s.status AS sme_status, s.sector AS sme_sector
         FROM affiliate_referrals ar
         LEFT JOIN smes s ON s.id = ar.sme_id
         WHERE ar.affiliate_id = ?
         ORDER BY ar.created_at DESC`
      )
      .all(affId);
    // Strict privacy boundary: expose only high-level commission info, never employee personal data or credit files
    const commissions = db
      .prepare(
        `SELECT ca.id, ca.sme_id, s.trading_name AS business_name, ca.facility_id, ca.product_family,
                ca.disbursement_date, ca.activation_year, ca.rate_bps, ca.commission_base_cents,
                ca.commission_amount_cents, ca.status
         FROM commission_accruals ca
         JOIN smes s ON s.id = ca.sme_id
         WHERE ca.affiliate_id = ?
         ORDER BY ca.disbursement_date DESC`
      )
      .all(affId);
    res.json({ affiliate, referrals, commissions });
    return;
  }

  const rawAffiliates = db.prepare(`SELECT * FROM affiliates ORDER BY created_at DESC`).all() as any[];
  const rawReferrals = db
    .prepare(
      `SELECT ar.*, a.full_name AS affiliate_name, a.affiliate_code,
              s.trading_name AS sme_name, s.status AS sme_status, s.activation_date AS sme_activation_date
       FROM affiliate_referrals ar
       JOIN affiliates a ON a.id = ar.affiliate_id
       LEFT JOIN smes s ON s.id = ar.sme_id
       ORDER BY ar.created_at DESC`
    )
    .all() as any[];

  const commissions = db
    .prepare(
      `SELECT ca.*, a.full_name AS affiliate_name, a.affiliate_code, a.payout_channel, a.payout_account,
              s.trading_name AS business_name
       FROM commission_accruals ca
       JOIN affiliates a ON a.id = ca.affiliate_id
       JOIN smes s ON s.id = ca.sme_id
       ORDER BY ca.disbursement_date DESC, ca.created_at DESC`
    )
    .all() as any[];

  // Eligible Payroll Overdraft + Salary Advance portfolio volume per SME
  const pfVolRows = db
    .prepare(
      `SELECT obligor_id AS sme_id, COALESCE(SUM(disbursed_principal_cents), 0) AS vol
       FROM facilities WHERE product_family = 'PAYROLL_FINANCING' GROUP BY obligor_id`
    )
    .all() as Array<{ sme_id: string; vol: number }>;
  const saVolRows = db
    .prepare(
      `SELECT sme_id, COALESCE(SUM(requested_amount_cents), 0) AS vol
       FROM salary_advances WHERE status IN ('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_EMPLOYER_REMITTANCE','SETTLED_BY_PAYROLL_NETTING') GROUP BY sme_id`
    )
    .all() as Array<{ sme_id: string; vol: number }>;

  const smeEligibleVol = new Map<string, number>();
  for (const r of pfVolRows) smeEligibleVol.set(r.sme_id, (smeEligibleVol.get(r.sme_id) || 0) + Number(r.vol || 0));
  for (const r of saVolRows) smeEligibleVol.set(r.sme_id, (smeEligibleVol.get(r.sme_id) || 0) + Number(r.vol || 0));

  const referrals = rawReferrals.map((r) => {
    const actDate = r.activation_date || r.sme_activation_date || null;
    const elapsed = actDate ? Math.max(0, daysBetweenISO(actDate, today)) : null;
    const daysRemaining = elapsed !== null ? Math.max(0, 365 - elapsed) : null;
    const year1Eligible = r.attribution_status === 'APPROVED' && (daysRemaining === null || daysRemaining > 0);
    const eligibleVolumeCents = r.sme_id ? smeEligibleVol.get(r.sme_id) || 0 : 0;
    return {
      ...r,
      activation_date: actDate,
      year1_days_elapsed: elapsed,
      year1_days_remaining: daysRemaining,
      year1_eligible: year1Eligible,
      eligible_volume_cents: eligibleVolumeCents,
    };
  });

  const affiliates = rawAffiliates.map((a) => {
    const myRefs = referrals.filter((r) => r.affiliate_id === a.id);
    const approvedRefs = myRefs.filter((r) => r.attribution_status === 'APPROVED');
    const pendingRefs = myRefs.filter((r) => r.attribution_status === 'PENDING');
    const myComms = commissions.filter((c) => c.affiliate_id === a.id && c.status !== 'REVERSED');
    const eligiblePortfolioCents = approvedRefs.reduce((s, r) => s + Number(r.eligible_volume_cents || 0), 0);
    const accruedPayableCents = myComms
      .filter((c) => c.status === 'ACCRUED' || c.status === 'APPROVED')
      .reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);
    const paidOutCents = myComms
      .filter((c) => c.status === 'PAID')
      .reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);
    return {
      ...a,
      referralsCount: myRefs.length,
      approvedReferralsCount: approvedRefs.length,
      pendingReferralsCount: pendingRefs.length,
      conversionRatePct: myRefs.length > 0 ? Math.round((approvedRefs.length / myRefs.length) * 100) : 0,
      eligiblePortfolioCents,
      accruedPayableCents,
      paidOutCents,
      totalEarnedCents: accruedPayableCents + paidOutCents,
    };
  });

  const smes = db
    .prepare(`SELECT id, trading_name, legal_name, activation_date, referred_by_affiliate_id FROM smes ORDER BY trading_name`)
    .all();

  const summary = {
    activePartnersCount: affiliates.filter((a) => a.status === 'ACTIVE').length,
    totalPartnersCount: affiliates.length,
    independentPartnersCount: affiliates.filter((a) => a.category === 'INDEPENDENT_AFFILIATE').length,
    bdStaffPartnersCount: affiliates.filter((a) => a.category === 'BD_STAFF').length,
    totalEligiblePortfolioCents: affiliates.reduce((s, a) => s + Number(a.eligiblePortfolioCents || 0), 0),
    pendingAttributionsCount: referrals.filter((r) => r.attribution_status === 'PENDING').length,
    approvedAttributionsCount: referrals.filter((r) => r.attribution_status === 'APPROVED').length,
    disputedAttributionsCount: referrals.filter((r) => r.attribution_status === 'DISPUTED').length,
    activeYear1ReferralsCount: referrals.filter((r) => r.attribution_status === 'APPROVED' && r.year1_eligible).length,
    expiredYear1ReferralsCount: referrals.filter((r) => r.attribution_status === 'APPROVED' && r.year1_days_remaining === 0).length,
    accruedPayableCents: affiliates.reduce((s, a) => s + Number(a.accruedPayableCents || 0), 0),
    paidOutCents: affiliates.reduce((s, a) => s + Number(a.paidOutCents || 0), 0),
    payrollCommissionCents: commissions
      .filter((c) => c.product_family === 'PAYROLL_FINANCING' && c.status !== 'REVERSED')
      .reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0),
    salaryAdvanceCommissionCents: commissions
      .filter((c) => c.product_family === 'SALARY_ADVANCE' && c.status !== 'REVERSED')
      .reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0),
    heldCommissionsCents: commissions
      .filter((c) => c.status === 'HELD')
      .reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0),
    monthlyRetainersCents: affiliates
      .filter((a) => a.status === 'ACTIVE')
      .reduce((s, a) => s + Number(a.retainer_monthly_cents || 0), 0),
  };

  res.json({ affiliates, referrals, commissions, smes, summary });
});

/**
 * Onboard a new Affiliate Partner (Independent Affiliate or BD Staff)
 */
affiliateRouter.post('/partners', requirePortal('ADMIN'), requireSubmodule('affiliates:partners'), requireCapability('canAdd'), (req, res) => {
  const {
    fullName,
    category,
    phone,
    email,
    commissionRateBps,
    retainerMonthlyKes,
    payoutChannel,
    payoutAccount,
  } = req.body as {
    fullName: string;
    category?: 'INDEPENDENT_AFFILIATE' | 'BD_STAFF';
    phone: string;
    email: string;
    commissionRateBps?: number;
    retainerMonthlyKes?: number;
    payoutChannel?: string;
    payoutAccount?: string;
  };
  if (!fullName?.trim() || !phone?.trim() || !email?.trim()) {
    res.status(400).json({ error: 'fullName, phone, and email are required.' });
    return;
  }
  const resolvedCategory = category || 'INDEPENDENT_AFFILIATE';
  if (!['INDEPENDENT_AFFILIATE', 'BD_STAFF'].includes(resolvedCategory)) {
    res.status(400).json({ error: 'category must be INDEPENDENT_AFFILIATE or BD_STAFF' });
    return;
  }
  const retainerKes = Number(retainerMonthlyKes || 0);
  if (!Number.isFinite(retainerKes) || retainerKes < 0) {
    res.status(400).json({ error: 'retainerMonthlyKes must be non-negative.' });
    return;
  }
  const rateBps = commissionRateBps !== undefined ? Math.round(Number(commissionRateBps)) : 100;
  if (!Number.isFinite(rateBps) || rateBps < AFFILIATE_MIN_RATE_BPS || rateBps > AFFILIATE_MAX_RATE_BPS) {
    res.status(400).json({
      error: `Affiliate commission rate must be between 0.25% (${AFFILIATE_MIN_RATE_BPS} bps) and 1.00% (${AFFILIATE_MAX_RATE_BPS} bps).`,
    });
    return;
  }

  const db = getDb();
  const id = newId('aff');
  const maxNumRow = db
    .prepare(`SELECT COALESCE(MAX(CAST(SUBSTR(affiliate_code, 5) AS INTEGER)), 0) AS max_num FROM affiliates WHERE affiliate_code LIKE 'AFF-%'`)
    .get() as { max_num: number };
  const code = `AFF-${String(Number(maxNumRow?.max_num || 0) + 1).padStart(3, '0')}`;
  const now = nowNairobiISO();
  const today = todayNairobiISO();

  db.prepare(
    `INSERT INTO affiliates (
      id, affiliate_code, full_name, category, phone, email, retainer_monthly_cents,
      commission_rate_bps, payout_channel, payout_account, agreement_start, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
  ).run(
    id,
    code,
    fullName.trim(),
    resolvedCategory,
    phone.trim(),
    email.trim().toLowerCase(),
    kesToCents(retainerKes),
    rateBps,
    payoutChannel || 'MPESA',
    payoutAccount?.trim() || phone.trim(),
    today,
    now
  );

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'AFFILIATE_ONBOARDED', 'AFFILIATE', ?, ?, 'New affiliate partner onboarded', ?)`
  ).run(
    newId('aud'),
    code,
    req.auth!.userId,
    req.auth!.role,
    id,
    JSON.stringify({ code, fullName: fullName.trim(), category: resolvedCategory, rateBps }),
    now
  );

  res.status(201).json({ affiliate: db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(id) });
});

/**
 * Update Affiliate Partner Profile, Rate (25–100 bps), Retainer, Payout Details or Status
 */
affiliateRouter.patch('/partners/:id', requirePortal('ADMIN'), requireSubmodule('affiliates:partners'), requireCapability('canEdit'), (req, res) => {
  const affId = String(req.params.id);
  const b = req.body as {
    fullName?: string;
    category?: 'INDEPENDENT_AFFILIATE' | 'BD_STAFF';
    phone?: string;
    email?: string;
    commissionRateBps?: number;
    retainerMonthlyKes?: number;
    payoutChannel?: string;
    payoutAccount?: string;
    status?: 'ACTIVE' | 'PAUSED' | 'TERMINATED';
  };
  if (b.retainerMonthlyKes !== undefined && (!Number.isFinite(Number(b.retainerMonthlyKes)) || Number(b.retainerMonthlyKes) < 0)) {
    res.status(400).json({ error: 'retainerMonthlyKes must be non-negative.' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(affId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Affiliate partner not found' });
    return;
  }

  const nextRate = b.commissionRateBps !== undefined ? Math.round(Number(b.commissionRateBps)) : existing.commission_rate_bps;
  if (!Number.isFinite(nextRate) || nextRate < AFFILIATE_MIN_RATE_BPS || nextRate > AFFILIATE_MAX_RATE_BPS) {
    res.status(400).json({
      error: `Affiliate commission rate must be between 0.25% (${AFFILIATE_MIN_RATE_BPS} bps) and 1.00% (${AFFILIATE_MAX_RATE_BPS} bps).`,
    });
    return;
  }

  const now = nowNairobiISO();
  const nextName = b.fullName?.trim() || existing.full_name;
  db.prepare(
    `UPDATE affiliates
     SET full_name = ?, category = ?, phone = ?, email = ?, retainer_monthly_cents = ?,
         commission_rate_bps = ?, payout_channel = ?, payout_account = ?, status = ?
     WHERE id = ?`
  ).run(
    nextName,
    b.category || existing.category,
    b.phone?.trim() || existing.phone,
    b.email?.trim().toLowerCase() || existing.email,
    b.retainerMonthlyKes !== undefined ? kesToCents(Number(b.retainerMonthlyKes)) : existing.retainer_monthly_cents,
    nextRate,
    b.payoutChannel || existing.payout_channel,
    b.payoutAccount?.trim() || existing.payout_account,
    b.status || existing.status,
    affId
  );
  syncAffiliateRateOverride(db, affId, nextName, nextRate, req.auth!.fullName, now);

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'AFFILIATE_UPDATED', 'AFFILIATE', ?, ?, ?, 'Affiliate partner profile/terms updated', ?)`
  ).run(
    newId('aud'),
    existing.affiliate_code,
    req.auth!.userId,
    req.auth!.role,
    affId,
    JSON.stringify({ status: existing.status, rateBps: existing.commission_rate_bps }),
    JSON.stringify({ status: b.status || existing.status, rateBps: nextRate }),
    now
  );

  res.json({ affiliate: db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(affId) });
});

affiliateRouter.post('/referrals', requireSubmodule('affiliates:referrals'), requireCapability('canAdd'), (req, res) => {
  const { businessName, contactPerson, contactPhone, affiliateId } = req.body as {
    businessName: string;
    contactPerson: string;
    contactPhone: string;
    affiliateId?: string;
  };
  if (!businessName?.trim() || !contactPerson?.trim() || !contactPhone?.trim()) {
    res.status(400).json({ error: 'businessName, contactPerson, and contactPhone are required.' });
    return;
  }

  const targetAffId =
    req.auth!.portal === 'AFFILIATE' ? req.auth!.affiliateId! : affiliateId?.trim();
  if (!targetAffId) {
    res.status(400).json({ error: 'affiliateId is required.' });
    return;
  }
  const db = getDb();
  if (!db.prepare(`SELECT id FROM affiliates WHERE id = ?`).get(targetAffId)) {
    res.status(404).json({ error: 'Affiliate partner not found.' });
    return;
  }
  const id = newId('ref');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO affiliate_referrals (id, affiliate_id, business_name, contact_person, contact_phone, attribution_status, created_at)
     VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`
  ).run(id, targetAffId, businessName.trim(), contactPerson.trim(), contactPhone.trim(), now);

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, 'AFFILIATE_REFERRAL_LOGGED', 'REFERRAL', ?, ?, 'Logged affiliate business referral', ?)`
  ).run(
    newId('aud'),
    targetAffId,
    req.auth!.userId,
    req.auth!.role,
    req.auth!.portal,
    id,
    JSON.stringify({ affiliateId: targetAffId, businessName: businessName.trim() }),
    now
  );

  res.status(201).json({ referral: db.prepare(`SELECT * FROM affiliate_referrals WHERE id = ?`).get(id) });
});

affiliateRouter.post('/referrals/:id/approve', requirePortal('ADMIN'), approvalAccess('referral', 'canApprove', 'affiliates:referrals'), (req, res) => {
  const referralId = String(req.params.id);
  const { smeId, attributionStatus, activationDate } = req.body as {
    smeId?: string;
    attributionStatus: 'APPROVED' | 'REJECTED' | 'DISPUTED';
    activationDate?: string;
  };
  if (!['APPROVED', 'REJECTED', 'DISPUTED'].includes(attributionStatus)) {
    res.status(400).json({ error: 'attributionStatus must be APPROVED, REJECTED, or DISPUTED.' });
    return;
  }
  const db = getDb();
  const existingRef = db.prepare(`SELECT * FROM affiliate_referrals WHERE id = ?`).get(referralId) as any;
  if (!existingRef) {
    res.status(404).json({ error: 'Referral not found.' });
    return;
  }
  const now = nowNairobiISO();
  const today = todayNairobiISO();

  let smeRow: { id: string; activation_date: string | null } | undefined;
  if (smeId) {
    smeRow = db.prepare(`SELECT id, activation_date FROM smes WHERE id = ?`).get(smeId) as
      | { id: string; activation_date: string | null }
      | undefined;
    if (!smeRow) {
      res.status(404).json({ error: 'Linked SME not found.' });
      return;
    }
  }

  let resolvedActDate: string | null = activationDate?.trim() || null;
  if (attributionStatus === 'APPROVED' && !resolvedActDate && smeId) {
    resolvedActDate = smeRow?.activation_date || existingRef.activation_date || null;
  }

  runInTx(db, () => {
    db.prepare(
      `UPDATE affiliate_referrals
       SET attribution_status = ?,
           sme_id = COALESCE(?, sme_id),
           activation_date = COALESCE(?, activation_date),
           approved_by = ?
       WHERE id = ?`
    ).run(attributionStatus, smeId || null, resolvedActDate, req.auth!.userId, referralId);

    const linkedSmeId = smeId || existingRef.sme_id;
    if (attributionStatus === 'APPROVED' && linkedSmeId) {
      db.prepare(
        `UPDATE smes SET referred_by_affiliate_id = ?, activation_date = COALESCE(activation_date, ?) WHERE id = ?`
      ).run(existingRef.affiliate_id, resolvedActDate, linkedSmeId);
    } else if ((attributionStatus === 'REJECTED' || attributionStatus === 'DISPUTED') && linkedSmeId) {
      db.prepare(
        `UPDATE smes SET referred_by_affiliate_id = NULL WHERE id = ? AND referred_by_affiliate_id = ?`
      ).run(linkedSmeId, existingRef.affiliate_id);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'AFFILIATE_ATTRIBUTION_DECISION', 'REFERRAL', ?, ?, ?)`
    ).run(newId('aud'), referralId, req.auth!.userId, req.auth!.role, linkedSmeId || null, referralId, attributionStatus, now);
  });

  res.json({ referral: db.prepare(`SELECT * FROM affiliate_referrals WHERE id = ?`).get(referralId) });
});

/**
 * Configure Year-1 Affiliate Commission Rate (strictly 0.25% to 1.00% -> 25 to 100 bps)
 */
affiliateRouter.patch('/:id/rate', requirePortal('ADMIN'), requireSubmodule('affiliates:partners', 'payments:commissions'), requireCapability('canEdit'), (req, res) => {
  const affId = String(req.params.id);
  const { commissionRateBps } = req.body as { commissionRateBps: number };
  const numericRate = Number(commissionRateBps);
  if (
    commissionRateBps === undefined ||
    commissionRateBps === null ||
    !Number.isFinite(numericRate) ||
    numericRate < AFFILIATE_MIN_RATE_BPS ||
    numericRate > AFFILIATE_MAX_RATE_BPS
  ) {
    res.status(400).json({
      error: `Affiliate commission rate must be between 0.25% (${AFFILIATE_MIN_RATE_BPS} bps) and 1.00% (${AFFILIATE_MAX_RATE_BPS} bps).`,
    });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(affId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Affiliate not found' });
    return;
  }
  const rounded = Math.round(numericRate);
  const now = nowNairobiISO();
  db.prepare(`UPDATE affiliates SET commission_rate_bps = ? WHERE id = ?`).run(rounded, affId);
  syncAffiliateRateOverride(db, affId, existing.full_name, rounded, req.auth!.fullName, now);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'AFFILIATE_RATE_UPDATED', 'AFFILIATE', ?, ?, ?, 'Year-1 Payroll Overdraft & Salary Advance commission rate calibrated', ?)`
  ).run(
    newId('aud'),
    existing.affiliate_code,
    req.auth!.userId,
    req.auth!.role,
    affId,
    JSON.stringify({ commissionRateBps: existing.commission_rate_bps }),
    JSON.stringify({ commissionRateBps: rounded }),
    now
  );
  res.json({ affiliate: db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(affId) });
});

/**
 * Run incremental Year-1 portfolio commission accrual (Payroll Overdraft + Salary Advances ONLY)
 */
affiliateRouter.post('/commissions/run-portfolio', requirePortal('ADMIN'), requireSubmodule('affiliates:commissions', 'payments:commissions'), requireCapability('canApprove'), (req, res) => {
  const db = getDb();
  const created = runYear1PortfolioCommissionAccrual(db, {
    actorUserId: req.auth!.userId,
  });
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, 'COM_PORTFOLIO_RUN', ?, ?, 'ADMIN', 'AFFILIATE_PORTFOLIO_ACCRUAL_RUN', 'COMMISSION_ACCRUAL', 'BATCH', ?, 'Ran incremental Year-1 affiliate portfolio accrual', ?)`
  ).run(newId('aud'), req.auth!.userId, req.auth!.role, JSON.stringify({ createdCount: created.length }), nowNairobiISO());
  res.status(201).json({
    createdCount: created.length,
    commissions: created,
  });
});

/**
 * Update commission status; transitioning to PAID creates an Outbound payout instruction & balanced GL entry
 */
affiliateRouter.post('/commissions/:id/status', requirePortal('ADMIN'), approvalAccess('commission', null, 'affiliates:commissions', 'payments:commissions'), (req, res) => {
  const commissionId = String(req.params.id);
  const { status } = req.body as { status: 'APPROVED' | 'PAID' | 'HELD' | 'REVERSED' };
  if (!['APPROVED', 'PAID', 'HELD', 'REVERSED'].includes(status)) {
    res.status(400).json({ error: 'Invalid commission status. Must be APPROVED, PAID, HELD, or REVERSED.' });
    return;
  }
  if (status === 'PAID' && !hasCapability(req.auth!.access, 'canPay')) {
    res.status(403).json({ error: 'Permission denied: Pay capability required to execute affiliate payout.' });
    return;
  }
  if (status !== 'PAID' && !hasCapability(req.auth!.access, 'canApprove')) {
    res.status(403).json({ error: 'Permission denied: Approve capability required to update commission status.' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM commission_accruals WHERE id = ?`).get(commissionId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Commission accrual not found.' });
    return;
  }

  if (status === 'PAID') {
    if (existing.status === 'HELD') {
      res.status(400).json({ error: 'Held commissions must be approved before payout.' });
      return;
    }
    try {
      const result = payoutCommissionAccrual(db, {
        commissionId,
        statementRef: String(req.body.statementRef || '').trim(),
        actorUserId: req.auth!.userId,
      });
      res.json(result);
    } catch (e: unknown) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'Commission payout failed' });
    }
    return;
  }

  if (existing.status === 'PAID' || existing.status === 'REVERSED') {
    res.status(400).json({ error: `Cannot change status of a ${existing.status} commission.` });
    return;
  }

  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(`UPDATE commission_accruals SET status = ? WHERE id = ?`).run(status, commissionId);
    if (status === 'REVERSED' && Number(existing.commission_amount_cents || 0) > 0) {
      postJournal(db, {
        sourceModule: 'REVERSAL',
        sourceEventId: `com_rev_${commissionId}`,
        description: `Reverse affiliate commission accrual ${commissionId}`,
        postedBy: req.auth!.userId,
        postingDate: todayNairobiISO(),
        lines: [
          {
            accountCode: '2110',
            debitCents: Number(existing.commission_amount_cents),
            subledgerRef: `AFF:${existing.affiliate_id}`,
            memo: 'Reverse accrued affiliate commission payable',
          },
          {
            accountCode: '5010',
            creditCents: Number(existing.commission_amount_cents),
            subledgerRef: `AFF:${existing.affiliate_id}|${existing.product_family}:${existing.facility_id}`,
            memo: 'Reverse Year 1 affiliate commission expense',
          },
        ],
      });
    }
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'COMMISSION_STATUS_UPDATED', 'COMMISSION_ACCRUAL', ?, ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      commissionId,
      req.auth!.userId,
      req.auth!.role,
      existing.sme_id || null,
      commissionId,
      JSON.stringify({ status: existing.status }),
      JSON.stringify({ status }),
      `Updated affiliate commission status to ${status}`,
      now
    );
  });
  res.json({ commission: db.prepare(`SELECT * FROM commission_accruals WHERE id = ?`).get(commissionId) });
});
