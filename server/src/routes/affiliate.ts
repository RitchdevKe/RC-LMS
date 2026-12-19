import { salesRouter } from './sales.js';
import { gateDecision } from '../domain/approvalControls.js';
import { approvalAccess } from '../middleware/approvalAccess.js';
import { Router } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { daysBetweenISO, kesToCents, nowNairobiISO, todayNairobiISO, validateKenyanPhone } from '../domain/money.js';
import { hasCapability, isSubmoduleAllowed } from '../domain/rbac.js';
import {
  commissionVolumeByReferral,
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

affiliateRouter.use('/sales',salesRouter);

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
      `SELECT ar.*, a.full_name AS affiliate_name, a.affiliate_code, a.status AS affiliate_status,
              s.trading_name AS sme_name, s.status AS sme_status, s.activation_date AS sme_activation_date, s.referred_by_affiliate_id AS registered_partner_id
       FROM affiliate_referrals ar
       JOIN affiliates a ON a.id = ar.affiliate_id
       LEFT JOIN smes s ON s.id = ar.sme_id
       ORDER BY ar.created_at DESC`
    )
    .all() as any[];

  const commissions = db
    .prepare(
      `SELECT ca.*, (SELECT pi.provider_ref FROM payment_instructions pi WHERE pi.source_type = 'AFFILIATE_COMMISSION' AND pi.source_id = ca.id AND pi.status = 'SUCCESS' ORDER BY pi.created_at DESC LIMIT 1) AS payout_ref, a.full_name AS affiliate_name, a.affiliate_code, a.payout_channel, a.payout_account,
              s.trading_name AS business_name
       FROM commission_accruals ca
       JOIN affiliates a ON a.id = ca.affiliate_id
       JOIN smes s ON s.id = ca.sme_id
       ORDER BY ca.disbursement_date DESC, ca.created_at DESC`
    )
    .all() as any[];

  const volumeByReferral = commissionVolumeByReferral(db, today);

  const approvedCounts = new Map<string, number>();
  for (const row of rawReferrals) {
    if (row.sme_id && row.attribution_status === 'APPROVED') {
      approvedCounts.set(row.sme_id, (approvedCounts.get(row.sme_id) ?? 0) + 1);
    }
  }
  const referrals = rawReferrals.map((r) => {
    const actDate = r.sme_activation_date || r.activation_date || null;
    const elapsed = actDate ? daysBetweenISO(actDate, today) : null;
    const daysRemaining = elapsed !== null && elapsed >= 0 ? Math.max(0, 365 - elapsed) : null;
    const year1Eligible = approvedCounts.get(r.sme_id) === 1 && (!r.registered_partner_id || r.registered_partner_id === r.affiliate_id)
      && r.attribution_status === 'APPROVED' && r.affiliate_status === 'ACTIVE' && daysRemaining !== null && daysRemaining > 0;
    const volume = volumeByReferral.get(r.id);
    const eligibleVolumeCents = year1Eligible && volume ? volume.payroll + volume.advances : 0;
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
      .filter((c) => c.status === 'ACCRUED' || c.status === 'APPROVED' || c.status === 'HELD')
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

  const access = req.auth!.access;
  const partnersAccess = isSubmoduleAllowed(access, 'affiliates:partners');
  const referralsAccess = isSubmoduleAllowed(access, 'affiliates:referrals');
  const commissionsAccess = isSubmoduleAllowed(access, 'affiliates:commissions', 'payments:commissions');
  res.json({
    affiliates: partnersAccess ? affiliates : referralsAccess ? affiliates.map(({ id, affiliate_code, full_name, status }) => ({ id, affiliate_code, full_name, status })) : [],
    referrals: referralsAccess ? referrals : [],
    commissions: commissionsAccess ? commissions : [],
    smes: referralsAccess ? smes : [],
    summary,
    changeRequests: partnersAccess
      ? db.prepare(`SELECT r.id, r.affiliate_id, a.full_name AS affiliate_name, r.summary_json, r.status, r.requested_by, r.requested_by_name, r.requested_at
          FROM affiliate_change_requests r JOIN affiliates a ON a.id = r.affiliate_id
          WHERE r.status = 'PENDING' ORDER BY r.requested_at`).all()
      : [],
  });
});

/**
 * Onboard a new Affiliate Partner (Independent Affiliate or BD Staff)
 */
function isOwnAffiliate(db: ReturnType<typeof getDb>, affiliateId: string, email?: string) {
  if (!email) return false;
  const row = db.prepare('SELECT email FROM affiliates WHERE id=?').get(affiliateId) as { email?: string } | undefined;
  return Boolean(row?.email && row.email.trim().toLowerCase() === email.trim().toLowerCase());
}

function partnerInputError(input: Record<string, unknown>, existing?: Record<string, unknown>) {
  const changed = (key: string, column: string) => input[key] !== undefined && input[key] !== existing?.[column];
  for (const [key, column] of [['fullName','full_name'], ['phone','phone'], ['email','email'], ['payoutAccount','payout_account']]) {
    if (changed(key, column) && (typeof input[key] !== 'string' || !String(input[key]).trim())) return `${key} must contain text.`;
  }
  for (const [key, max] of [['fullName', 120], ['email', 254], ['payoutAccount', 60]] as const) {
    if (typeof input[key] === 'string' && String(input[key]).trim().length > max) return `${key} must be ${max} characters or fewer.`;
  }
  if (changed('email','email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(input.email).trim())) return 'Enter a valid contact email.';
  if (changed('phone','phone') && !validateKenyanPhone(String(input.phone))) return 'Enter a valid Kenyan mobile contact.';
  if (changed('category','category') && !['INDEPENDENT_AFFILIATE','BD_STAFF'].includes(String(input.category))) return 'Select a valid partner category.';
  if (changed('status','status') && !['ACTIVE','PAUSED','TERMINATED'].includes(String(input.status))) return 'Select a valid partner status.';
  if (changed('payoutChannel','payout_channel') && !['MPESA','BANK','BANK_TRANSFER'].includes(String(input.payoutChannel))) return 'Select a valid payout channel.';
  const channel = input.payoutChannel ?? existing?.payout_channel ?? 'MPESA';
  const account = input.payoutAccount ?? existing?.payout_account ?? (channel === 'MPESA' ? input.phone : '');
  if (!existing || changed('payoutAccount','payout_account') || changed('payoutChannel','payout_channel')) {
    if (typeof account !== 'string' || !account.trim() || (channel === 'MPESA' && !validateKenyanPhone(account))) return 'Enter a valid payout account for the selected channel.';
  }
  if (input.retainerMonthlyKes !== undefined) {
    const amount = input.retainerMonthlyKes;
    if (typeof amount !== 'number' || amount < 0 || !Number.isSafeInteger(Math.round(amount * 100)) || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001) return 'Enter a nonnegative retainer in whole cents.';
  }
  if (input.commissionRateBps !== undefined && (!Number.isInteger(input.commissionRateBps) || Number(input.commissionRateBps) < AFFILIATE_MIN_RATE_BPS || Number(input.commissionRateBps) > AFFILIATE_MAX_RATE_BPS)) return 'Enter a commission rate from 25 to 100 whole basis points.';
  return null;
}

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
  const inputError = partnerInputError(req.body);
  if (inputError) return void res.status(400).json({ error: inputError });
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
  return runInTx(db, () => {
    if (db.prepare('SELECT 1 FROM affiliates WHERE lower(trim(email)) = ?').get(email.trim().toLowerCase())) return void res.status(409).json({ error: 'This partner email is already registered.' });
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      req.body.status || 'ACTIVE',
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
      JSON.stringify(db.prepare('SELECT * FROM affiliates WHERE id = ?').get(id)),
      now
    );

    res.status(201).json({ affiliate: db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(id) });
  });
});

/**
 * Update Affiliate Partner Profile, Rate (25–100 bps), Retainer, Payout Details or Status
 */
/** Payout destination and retainer changes redirect or raise money paid out, so a second approver confirms them. */
function affiliatePayChanges(existing: any, b: Record<string, unknown>) {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const norm = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
  if (b.payoutChannel !== undefined && norm(b.payoutChannel) !== norm(existing.payout_channel)) changes.payoutChannel = { from: existing.payout_channel, to: b.payoutChannel };
  if (b.payoutAccount !== undefined && norm(b.payoutAccount) && norm(b.payoutAccount) !== norm(existing.payout_account)) changes.payoutAccount = { from: existing.payout_account, to: norm(b.payoutAccount) };
  if (b.retainerMonthlyKes !== undefined && kesToCents(Number(b.retainerMonthlyKes)) !== Number(existing.retainer_monthly_cents || 0))
    changes.retainerMonthlyKes = { from: Number(existing.retainer_monthly_cents || 0) / 100, to: Number(b.retainerMonthlyKes) };
  return changes;
}

affiliateRouter.post('/partners/changes/:id/decide', requirePortal('ADMIN'), requireSubmodule('affiliates:partners'), requireCapability('canApprove'), (req, res) => {
  const { decision, notes } = (req.body || {}) as { decision?: string; notes?: unknown };
  if (decision !== 'APPROVE' && decision !== 'REJECT') return void res.status(400).json({ error: 'decision must be APPROVE or REJECT.' });
  if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) return void res.status(400).json({ error: 'Notes must be text of 1,000 characters or fewer.' });
  const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
  if (decision === 'REJECT' && !cleanNotes) return void res.status(400).json({ error: 'Give a reason for rejecting this change.' });
  const db = getDb();
  const request = db.prepare('SELECT r.*, a.email AS affiliate_email, a.affiliate_code FROM affiliate_change_requests r JOIN affiliates a ON a.id=r.affiliate_id WHERE r.id=?')
    .get(String(req.params.id)) as any;
  if (!request) return void res.status(404).json({ error: 'Change request not found.' });
  if (request.status !== 'PENDING') return void res.status(409).json({ error: `This change request is already ${String(request.status).toLowerCase()}.` });
  if (req.auth!.email && String(request.affiliate_email || '').trim().toLowerCase() === String(req.auth!.email).trim().toLowerCase())
    return void res.status(403).json({ error: 'You cannot approve a change to your own partner payout details.' });
  const gate = runInTx(db, () => gateDecision(db, 'PARTNER_PAYOUT_CHANGE', request.id, req.auth!, request.requested_by, decision, request.changes_json));
  if ('respond' in gate) return void res.status(gate.respond.status).json(gate.respond.body);
  const now = nowNairobiISO();
  const existing = db.prepare('SELECT * FROM affiliates WHERE id=?').get(request.affiliate_id) as any;
  const changes = JSON.parse(request.changes_json) as Record<string, unknown>;
  runInTx(db, () => {
    gate.proceed();
    if (decision === 'APPROVE') {
      db.prepare('UPDATE affiliates SET payout_channel=?, payout_account=?, retainer_monthly_cents=? WHERE id=?').run(
        changes.payoutChannel !== undefined ? String(changes.payoutChannel) : existing.payout_channel,
        changes.payoutAccount !== undefined && String(changes.payoutAccount).trim() ? String(changes.payoutAccount).trim() : existing.payout_account,
        changes.retainerMonthlyKes !== undefined ? kesToCents(Number(changes.retainerMonthlyKes)) : existing.retainer_monthly_cents,
        request.affiliate_id);
    }
    db.prepare(`UPDATE affiliate_change_requests SET status=?, decided_by=?, decided_by_name=?, decided_at=?, decision_notes=? WHERE id=? AND status='PENDING'`)
      .run(decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', req.auth!.userId, req.auth!.fullName, now, cleanNotes || null, request.id);
    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
      VALUES (?, ?, ?, ?, 'ADMIN', ?, 'AFFILIATE', ?, ?, ?, ?, ?)`).run(newId('aud'), request.affiliate_code, req.auth!.userId, req.auth!.role,
      decision === 'APPROVE' ? 'AFFILIATE_PAYOUT_CHANGE_APPROVED' : 'AFFILIATE_PAYOUT_CHANGE_REJECTED', request.affiliate_id,
      JSON.stringify({ payoutChannel: existing.payout_channel, payoutAccount: existing.payout_account, retainerCents: existing.retainer_monthly_cents }),
      request.summary_json, cleanNotes || `Approved change requested by ${request.requested_by_name}`, now);
  });
  res.json({ request: db.prepare('SELECT * FROM affiliate_change_requests WHERE id=?').get(request.id), affiliate: db.prepare('SELECT * FROM affiliates WHERE id=?').get(request.affiliate_id) });
});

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

  const inputError = partnerInputError(req.body, existing);
  if (inputError) return void res.status(400).json({ error: inputError });
  if (db.prepare("SELECT 1 FROM affiliate_change_requests WHERE affiliate_id=? AND status='PENDING'").get(affId))
    return void res.status(409).json({ error: 'A payout or retainer change for this partner is waiting for approval. Approve or reject it before editing again.' });
  const payChanges = affiliatePayChanges(existing, req.body || {});
  let pendingRequestId: string | null = null;
  let queuedChanges: Record<string, unknown> = {};
  if (Object.keys(payChanges).length) {
    pendingRequestId = newId('acr');
    const queued: Record<string, unknown> = {};
    for (const key of Object.keys(payChanges)) queued[key] = (req.body as Record<string, unknown>)[key];
    queuedChanges = queued;
    b.payoutChannel = undefined; b.payoutAccount = undefined; b.retainerMonthlyKes = undefined;
  }
  return runInTx(db, () => {
    if (b.email && b.email.trim().toLowerCase() !== existing.email.trim().toLowerCase() &&
        db.prepare('SELECT 1 FROM affiliates WHERE id != ? AND lower(trim(email)) = ?').get(affId, b.email.trim().toLowerCase())) return void res.status(409).json({ error: 'This partner email is already registered.' });
    const nextRate = b.commissionRateBps !== undefined ? Math.round(Number(b.commissionRateBps)) : existing.commission_rate_bps;
    if (!Number.isFinite(nextRate) || nextRate < AFFILIATE_MIN_RATE_BPS || nextRate > AFFILIATE_MAX_RATE_BPS) {
      res.status(400).json({
        error: `Affiliate commission rate must be between 0.25% (${AFFILIATE_MIN_RATE_BPS} bps) and 1.00% (${AFFILIATE_MAX_RATE_BPS} bps).`,
      });
      return;
    }

    const now = nowNairobiISO();
    if (pendingRequestId) db.prepare(`INSERT INTO affiliate_change_requests (id, affiliate_id, changes_json, summary_json, status, requested_by, requested_by_name, requested_at)
      VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?)`).run(pendingRequestId, affId, JSON.stringify(queuedChanges), JSON.stringify(payChanges), req.auth!.userId, req.auth!.fullName, now);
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
    if(nextRate!==existing.commission_rate_bps)db.prepare('UPDATE sales_profiles SET follow_default=0 WHERE affiliate_id=?').run(affId);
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
      JSON.stringify(existing),
      JSON.stringify(db.prepare('SELECT * FROM affiliates WHERE id = ?').get(affId)),
      now
    );

    if (pendingRequestId) return void res.status(202).json({ affiliate: db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(affId), pendingApproval: true,
      requestId: pendingRequestId, changes: payChanges, message: 'Payout and retainer changes need a different approver. Other changes were saved.' });
    res.json({ affiliate: db.prepare(`SELECT * FROM affiliates WHERE id = ?`).get(affId) });
  });
});

affiliateRouter.post('/referrals', requireSubmodule('affiliates:referrals'), requireCapability('canAdd'), (req, res) => {
  const { businessName, contactPerson, contactPhone, affiliateId } = req.body as {
    businessName: string;
    contactPerson: string;
    contactPhone: string;
    affiliateId?: string;
  };
  const phone = typeof contactPhone === 'string' ? validateKenyanPhone(contactPhone) : null;
  if (typeof businessName === 'string' && businessName.trim().length > 200) return void res.status(400).json({ error: 'Business name must be 200 characters or fewer.' });
  if (typeof contactPerson === 'string' && contactPerson.trim().length > 120) return void res.status(400).json({ error: 'Contact person must be 120 characters or fewer.' });
  if (typeof businessName !== 'string' || !businessName.trim() || typeof contactPerson !== 'string' || !contactPerson.trim() || !phone) {
    res.status(400).json({ error: 'Enter the business name, contact person and a valid Kenyan contact phone.' });
    return;
  }

  const targetAffId =
    req.auth!.portal === 'AFFILIATE' ? req.auth!.affiliateId! : typeof affiliateId === 'string' ? affiliateId.trim() : '';
  if (!targetAffId) {
    res.status(400).json({ error: 'affiliateId is required.' });
    return;
  }
  const db = getDb();
  const partner = db.prepare(`SELECT status FROM affiliates WHERE id = ?`).get(targetAffId);
  if (!partner) {
    res.status(404).json({ error: 'Affiliate partner not found.' });
    return;
  }
  if (partner.status !== 'ACTIVE') {
    res.status(409).json({ error: 'Select an active referring partner.' });
    return;
  }
  // One open referral per business and contact, and a daily cap per partner, keep the approval queue clean.
  if (db.prepare(`SELECT 1 FROM affiliate_referrals WHERE contact_phone = ? AND lower(trim(business_name)) = lower(?) AND attribution_status IN ('PENDING','APPROVED','DISPUTED') LIMIT 1`).get(phone, businessName.trim())) {
    res.status(409).json({ error: 'This business already has an open referral. Call MKASH if you think it should be credited to you.' });
    return;
  }
  const today = nowNairobiISO().slice(0, 10);
  const loggedToday = Number(db.prepare(`SELECT COUNT(*) n FROM affiliate_referrals WHERE affiliate_id = ? AND substr(created_at,1,10) = ?`).get(targetAffId, today)?.n || 0);
  if (loggedToday >= 30) {
    res.status(429).json({ error: 'You can log up to 30 referrals a day. Try again tomorrow.' });
    return;
  }
  const id = newId('ref');
  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(
      `INSERT INTO affiliate_referrals (id, affiliate_id, business_name, contact_person, contact_phone, attribution_status, created_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`
    ).run(id, targetAffId, businessName.trim(), contactPerson.trim(), phone, now);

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
  });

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
  runInTx(db, () => {
    const existingRef = db.prepare(`SELECT * FROM affiliate_referrals WHERE id = ?`).get(referralId) as any;
    if (!existingRef) {
      res.status(404).json({ error: 'Referral not found.' });
      return;
    }
    if (isOwnAffiliate(db, existingRef.affiliate_id, req.auth!.email))
      return void res.status(403).json({ error: 'You cannot decide a referral credited to your own partner account.' });
    const now = nowNairobiISO();
    const today = todayNairobiISO();

    const approved = attributionStatus === 'APPROVED';
    if ((smeId !== undefined && typeof smeId !== 'string') || (activationDate !== undefined && typeof activationDate !== 'string')) {
      return void res.status(400).json({ error: 'Invalid SME or activation date.' });
    }
    const linkedSmeId: string | null = smeId?.trim() || existingRef.sme_id || null;
    if (approved && !linkedSmeId) {
      return void res.status(400).json({ error: 'Select the registered SME before approving attribution.' });
    }
    const sme = linkedSmeId ? db.prepare(
      'SELECT id, activation_date, referred_by_affiliate_id FROM smes WHERE id = ?'
    ).get(linkedSmeId) : undefined;
    if (linkedSmeId && !sme) return void res.status(404).json({ error: 'Linked SME not found.' });
    if (!approved && (activationDate || (smeId && smeId !== existingRef.sme_id))) {
      return void res.status(400).json({ error: 'SME and activation changes require an approved attribution.' });
    }
    const newLink = linkedSmeId !== existingRef.sme_id;
    if (approved && newLink && existingRef.sme_id && db.prepare(
      'SELECT 1 FROM commission_accruals WHERE referral_id = ? LIMIT 1'
    ).get(referralId)) {
      return void res.status(409).json({ error: 'This referral already has commissions for its linked SME.' });
    }
    if (approved && ((sme?.referred_by_affiliate_id && sme.referred_by_affiliate_id !== existingRef.affiliate_id) ||
        db.prepare("SELECT 1 FROM affiliate_referrals WHERE sme_id = ? AND attribution_status = 'APPROVED' AND id <> ? LIMIT 1")
          .get(linkedSmeId, referralId))) {
      return void res.status(409).json({ error: 'The SME already has another referral attribution.' });
    }
    const startDate = String(sme?.activation_date || (!newLink && existingRef.activation_date) || '') || null;
    const supplied = activationDate?.trim();
    if (supplied && (!/^\d{4}-\d{2}-\d{2}$/.test(supplied) || !Number.isFinite(Date.parse(supplied)) ||
        new Date(supplied).toISOString().slice(0, 10) !== supplied || supplied > today)) {
      return void res.status(400).json({ error: 'Enter a valid activation date through today.' });
    }
    if (approved && startDate && supplied && supplied !== startDate) {
      return void res.status(409).json({ error: 'Use the recorded SME activation date. Its commission window has already been established.' });
    }
    const resolvedDate = approved ? startDate || supplied || null : existingRef.activation_date;
    db.prepare(`UPDATE affiliate_referrals SET attribution_status = ?, sme_id = ?, activation_date = ?, approved_by = ? WHERE id = ?`)
      .run(attributionStatus, linkedSmeId, resolvedDate, req.auth!.userId, referralId);
    if (existingRef.sme_id && (!approved || newLink)) {
      db.prepare(`UPDATE smes SET referred_by_affiliate_id = NULL WHERE id = ? AND referred_by_affiliate_id = ?
        AND NOT EXISTS (SELECT 1 FROM affiliate_referrals WHERE sme_id = smes.id AND attribution_status = 'APPROVED' AND affiliate_id = ?)`)
        .run(existingRef.sme_id, existingRef.affiliate_id, existingRef.affiliate_id);
    }
    if (approved) {
      db.prepare('UPDATE smes SET referred_by_affiliate_id = ?, activation_date = COALESCE(activation_date, ?) WHERE id = ?')
        .run(existingRef.affiliate_id, resolvedDate, linkedSmeId);
    }
    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'AFFILIATE_ATTRIBUTION_DECISION', 'REFERRAL', ?, ?, ?, ?, ?)`)
      .run(newId('aud'), referralId, req.auth!.userId, req.auth!.role, linkedSmeId, referralId,
        JSON.stringify({ affiliateId: existingRef.affiliate_id, smeId: existingRef.sme_id, status: existingRef.attribution_status, activationDate: existingRef.activation_date }),
        JSON.stringify({ affiliateId: existingRef.affiliate_id, smeId: linkedSmeId, status: attributionStatus, activationDate: resolvedDate }), attributionStatus, now);
  });

  if (res.headersSent) return;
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
    !Number.isInteger(numericRate) ||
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
  return runInTx(db, () => {
    db.prepare(`UPDATE affiliates SET commission_rate_bps = ? WHERE id = ?`).run(rounded, affId);
    db.prepare('UPDATE sales_profiles SET follow_default=0 WHERE affiliate_id=?').run(affId);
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
});

/**
 * Run incremental Year-1 portfolio commission accrual (Payroll Overdraft + Salary Advances ONLY)
 */
affiliateRouter.post('/commissions/run-portfolio', requirePortal('ADMIN'), requireSubmodule('affiliates:commissions', 'payments:commissions'), requireCapability('canApprove'), (req, res) => {
  const db = getDb();
  const asOf = req.body?.asOfDate;
  if (asOf !== undefined && (typeof asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOf) ||
      !Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString().slice(0,10)!==asOf || asOf>todayNairobiISO())) {
    res.status(400).json({error:'Choose a valid accrual cutoff on or before today.'}); return;
  }
  try {
    const created = runInTx(db, () => {
      const created = runYear1PortfolioCommissionAccrual(db, {
        actorUserId: req.auth!.userId, asOfDateISO:asOf,
      });
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, 'COM_PORTFOLIO_RUN', ?, ?, 'ADMIN', 'AFFILIATE_PORTFOLIO_ACCRUAL_RUN', 'COMMISSION_ACCRUAL', 'BATCH', ?, 'Ran incremental Year-1 affiliate portfolio accrual', ?)`
      ).run(newId('aud'), req.auth!.userId, req.auth!.role, JSON.stringify({ createdCount: created.length, asOf:asOf || todayNairobiISO(), commissionIds:created.map((c:any)=>c.id) }), nowNairobiISO());
      return created;
    });
    res.status(201).json({createdCount:created.length, commissions:created});
  } catch(error) {
    res.status(400).json({error:error instanceof Error ? error.message : 'Commission accrual failed.'});
  }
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

  if (isOwnAffiliate(db, existing.affiliate_id, req.auth!.email))
    return void res.status(403).json({ error: 'You cannot approve or pay a commission earned by your own partner account.' });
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

  if (existing.status === status || existing.status === 'PAID' || existing.status === 'REVERSED') {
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
