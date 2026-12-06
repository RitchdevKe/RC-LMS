import type { DatabaseSync } from 'node:sqlite';
import { newId, runInTx } from '../db/index.js';
import { daysBetweenISO, nowNairobiISO, percentOfCents, todayNairobiISO } from './money.js';
import { postJournal } from './ledgerEngine.js';

/**
 * Affiliate Commission Policy:
 * - Eligible products ONLY: Payroll Overdraft (PAYROLL_FINANCING) & Salary Advances (SALARY_ADVANCE).
 * - Duration: FIRST YEAR ONLY (< 365 days from SME activation date). Year 2+ = 0%.
 * - Configurable Rate: 0.25% to 1.00% (25 to 100 bps) of eligible loan portfolio volume.
 * - No commission accrued without approved attribution (AFF-02).
 */
export const AFFILIATE_ELIGIBLE_PRODUCTS = ['PAYROLL_FINANCING', 'SALARY_ADVANCE'] as const;
export const AFFILIATE_MIN_RATE_BPS = 25; // 0.25%
export const AFFILIATE_MAX_RATE_BPS = 100; // 1.00%

export function isAffiliateCommissionEligibleProduct(productFamily?: string | null): boolean {
  return productFamily === 'PAYROLL_FINANCING' || productFamily === 'SALARY_ADVANCE';
}

export function clampAffiliateRateBps(rateBps: number): number {
  if (!Number.isFinite(rateBps)) return AFFILIATE_MAX_RATE_BPS;
  return Math.max(AFFILIATE_MIN_RATE_BPS, Math.min(AFFILIATE_MAX_RATE_BPS, Math.round(rateBps)));
}

export function getCommissionRateForYear(activationYear: number, configuredRateBps = 100): number {
  if (activationYear === 1) return clampAffiliateRateBps(configuredRateBps);
  return 0; // First year only!
}

export function determineActivationYear(activationDateISO: string, disbursementDateISO: string): number {
  const days = daysBetweenISO(activationDateISO, disbursementDateISO);
  if (days < 0) return 0;
  if (days < 365) return 1;
  return Math.floor(days / 365) + 1;
}

export function accrueCommissionForDisbursement(
  db: DatabaseSync,
  params: {
    smeId: string;
    facilityId: string;
    productFamily: string;
    disbursedPrincipalCents: number;
    disbursementDateISO?: string;
    customRateBps?: number;
    actorUserId: string;
  }
) {
  // Policy: Eligible strictly on Payroll Overdraft (PAYROLL_FINANCING) & Salary Advances (SALARY_ADVANCE)
  if (!isAffiliateCommissionEligibleProduct(params.productFamily)) {
    return null;
  }

  const referral = db
    .prepare(
      `SELECT ar.*, a.status AS affiliate_status, a.full_name AS affiliate_name,
              COALESCE(a.commission_rate_bps, 100) AS commission_rate_bps
       FROM affiliate_referrals ar
       JOIN affiliates a ON a.id = ar.affiliate_id
       WHERE ar.sme_id = ? AND ar.attribution_status = 'APPROVED'
       ORDER BY ar.created_at DESC LIMIT 1`
    )
    .get(params.smeId) as
    | {
        id: string;
        affiliate_id: string;
        activation_date: string | null;
        affiliate_status: string;
        affiliate_name: string;
        commission_rate_bps: number;
      }
    | undefined;

  if (!referral || referral.affiliate_status !== 'ACTIVE') {
    // AFF-02: No approved attribution -> no commission accrued
    return null;
  }

  const disbursementDate = params.disbursementDateISO || todayNairobiISO();
  const activationDate = referral.activation_date || disbursementDate;
  const year = determineActivationYear(activationDate, disbursementDate);
  // Policy: First year ONLY (year === 1)
  if (year !== 1) {
    return null;
  }

  const rateBps = getCommissionRateForYear(year, params.customRateBps ?? referral.commission_rate_bps);
  const commissionAmountCents = percentOfCents(params.disbursedPrincipalCents, rateBps);
  if (commissionAmountCents <= 0) return null;

  const now = nowNairobiISO();
  return runInTx(db, () => {
    if (!referral.activation_date) {
      db.prepare(`UPDATE affiliate_referrals SET activation_date = ? WHERE id = ?`).run(
        activationDate,
        referral.id
      );
      db.prepare(`UPDATE smes SET activation_date = ? WHERE id = ?`).run(
        activationDate,
        params.smeId
      );
    }

    const accrualId = newId('com');
    db.prepare(
      `INSERT INTO commission_accruals (
        id, affiliate_id, referral_id, sme_id, facility_id, product_family,
        disbursement_date, activation_year, rate_bps, commission_base_cents,
        commission_amount_cents, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'ACCRUED', ?)`
    ).run(
      accrualId,
      referral.affiliate_id,
      referral.id,
      params.smeId,
      params.facilityId,
      params.productFamily,
      disbursementDate,
      rateBps,
      params.disbursedPrincipalCents,
      commissionAmountCents,
      now
    );

    postJournal(db, {
      sourceModule: 'AFFILIATE',
      sourceEventId: accrualId,
      description: `Year 1 (${(rateBps / 100).toFixed(2)}%) ${params.productFamily} commission accrued for ${referral.affiliate_name}`,
      postedBy: params.actorUserId,
      postingDate: disbursementDate,
      lines: [
        {
          accountCode: '5010',
          debitCents: commissionAmountCents,
          subledgerRef: `AFF:${referral.affiliate_id}|${params.productFamily}:${params.facilityId}`,
          memo: `Year 1 affiliate commission expense (${params.productFamily})`,
        },
        {
          accountCode: '2110',
          creditCents: commissionAmountCents,
          subledgerRef: `AFF:${referral.affiliate_id}`,
          memo: 'Affiliate commission payable',
        },
      ],
    });

    return db.prepare(`SELECT * FROM commission_accruals WHERE id = ?`).get(accrualId);
  });
}

/**
 * Pays out an approved affiliate commission accrual:
 * - Transitions status -> PAID
 * - Generates an OUTBOUND payment instruction (M-Pesa B2C or Bank Transfer)
 * - Posts balanced GL journal (DR 2110 Affiliate Commission Payable / CR 1010 Bank or 1020 M-Pesa)
 */
export function payoutCommissionAccrual(
  db: DatabaseSync,
  params: {
    commissionId: string;
    actorUserId: string;
    statementRef: string;
  }
) {
  const com = db
    .prepare(
      `SELECT ca.*, a.full_name AS affiliate_name, a.payout_channel, a.payout_account, a.affiliate_code
       FROM commission_accruals ca
       JOIN affiliates a ON a.id = ca.affiliate_id
       WHERE ca.id = ?`
    )
    .get(params.commissionId) as
    | {
        id: string;
        affiliate_id: string;
        affiliate_name: string;
        affiliate_code: string;
        payout_channel: string;
        payout_account: string;
        product_family: string;
        commission_amount_cents: number;
        status: string;
      }
    | undefined;

  if (!com) {
    throw new Error('Commission accrual not found.');
  }
  if (com.status === 'PAID') {
    throw new Error('Commission accrual has already been paid.');
  }
  if (com.status === 'REVERSED') {
    throw new Error('Cannot pay out a reversed commission accrual.');
  }

  const now = nowNairobiISO();
  const today = todayNairobiISO();
  if (com.status !== 'APPROVED') throw new Error('Commission must be approved before recording payout.');
  const isMpesa = com.payout_channel.toUpperCase().includes('MPESA');
  const channel = isMpesa ? 'MPESA_B2C' : 'BANK_TRANSFER';
  const cashAccount = isMpesa ? '1020' : '1010';
  const statement = db.prepare(
    `SELECT id, statement_ref FROM reconciliation_entries
     WHERE UPPER(statement_ref) = UPPER(?) AND direction = 'OUTBOUND' AND channel = ?
       AND match_status = 'UNMATCHED' AND matched_entity_id IS NULL AND amount_cents = ?
       AND LOWER(TRIM(counterparty)) IN (LOWER(TRIM(?)), LOWER(TRIM(?)))`
  ).get(params.statementRef, isMpesa ? 'MPESA' : 'BANK_TRANSFER', com.commission_amount_cents, com.affiliate_name, com.payout_account) as
    { id: string; statement_ref: string } | undefined;
  if (!statement) throw new Error('Import an unmatched outbound statement with the affiliate name or payout account, matching amount and channel.');
  const providerRef = statement.statement_ref;
  if (db.prepare('SELECT id FROM payment_instructions WHERE direction = ? AND channel = ? AND UPPER(provider_ref) = UPPER(?)').get('OUTBOUND', channel, providerRef)) {
    throw new Error('This payout reference already has an outbound instruction.');
  }

  return runInTx(db, () => {
    db.prepare(`UPDATE commission_accruals SET status = 'PAID' WHERE id = ?`).run(com.id);

    const payId = newId('pay');
    db.prepare(
      `INSERT INTO payment_instructions (
        id, idempotency_key, direction, channel, source_type, source_id,
        counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at
      ) VALUES (?, ?, 'OUTBOUND', ?, 'AFFILIATE_COMMISSION', ?, ?, ?, ?, ?, 'SUCCESS', ?, ?, ?)`
    ).run(
      payId,
      `com_pay_${com.id}`,
      channel,
      com.id,
      `${com.affiliate_name} (${com.affiliate_code})`,
      com.payout_account,
      com.commission_amount_cents,
      providerRef,
      params.actorUserId,
      now,
      now
    );

    db.prepare(
      `UPDATE reconciliation_entries SET match_status='MATCHED', matched_entity_type='PAYMENT_INSTRUCTION',
       matched_entity_id=?, matched_ref=?, variance_cents=0, reconciled_by=? WHERE id=?`
    ).run(payId, payId, params.actorUserId, statement.id);
    postJournal(db, {
      sourceModule: 'AFFILIATE_PAYOUT',
      sourceEventId: com.id,
      description: `Affiliate commission payout to ${com.affiliate_name} (${providerRef})`,
      postedBy: params.actorUserId,
      postingDate: today,
      lines: [
        {
          accountCode: '2110',
          debitCents: com.commission_amount_cents,
          subledgerRef: `AFF:${com.affiliate_id}`,
          memo: 'Settle affiliate commission payable',
        },
        {
          accountCode: cashAccount,
          creditCents: com.commission_amount_cents,
          subledgerRef: providerRef,
          memo: `Outbound ${channel} affiliate commission payout`,
        },
      ],
    });

    const actor = db
      .prepare(`SELECT role, portal FROM users WHERE id = ?`)
      .get(params.actorUserId) as { role?: string; portal?: string } | undefined;

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, 'COMMISSION_PAID', 'COMMISSION_ACCRUAL', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      providerRef,
      params.actorUserId,
      actor?.role || 'ADMIN',
      actor?.portal || 'ADMIN',
      com.id,
      JSON.stringify({ amountCents: com.commission_amount_cents, channel, providerRef }),
      `Executed affiliate payout to ${com.affiliate_name}`,
      now
    );

    return {
      commission: db.prepare(`SELECT * FROM commission_accruals WHERE id = ?`).get(com.id),
      paymentInstruction: db.prepare(`SELECT * FROM payment_instructions WHERE id = ?`).get(payId),
    };
  });
}

/**
 * Computes incremental Year-1 portfolio commissions across all active affiliates'
 * Payroll Overdraft (PAYROLL_FINANCING) + Salary Advance (SALARY_ADVANCE) portfolio volume.
 */
export function runYear1PortfolioCommissionAccrual(
  db: DatabaseSync,
  params: { actorUserId: string; asOfDateISO?: string }
) {
  const asOf = params.asOfDateISO || todayNairobiISO();
  const referrals = db
    .prepare(
      `SELECT ar.*, a.full_name AS affiliate_name, a.status AS affiliate_status,
              COALESCE(a.commission_rate_bps, 100) AS commission_rate_bps,
              s.trading_name AS sme_name, s.activation_date AS sme_activation_date
       FROM affiliate_referrals ar
       JOIN affiliates a ON a.id = ar.affiliate_id
       JOIN smes s ON s.id = ar.sme_id
       WHERE ar.attribution_status = 'APPROVED' AND a.status = 'ACTIVE' AND ar.sme_id IS NOT NULL`
    )
    .all() as Array<{
    id: string;
    affiliate_id: string;
    sme_id: string;
    sme_name: string;
    activation_date: string | null;
    sme_activation_date: string | null;
    commission_rate_bps: number;
  }>;

  const created: any[] = [];

  for (const ref of referrals) {
    const actDate = ref.activation_date || ref.sme_activation_date || asOf;
    if (determineActivationYear(actDate, asOf) !== 1) continue;

    // 1. Payroll Overdraft portfolio volume for this SME
    const pfRow = db
      .prepare(
        `SELECT COALESCE(SUM(disbursed_principal_cents), 0) AS vol, MIN(id) AS fac_id
         FROM facilities WHERE obligor_id = ? AND product_family = 'PAYROLL_FINANCING'`
      )
      .get(ref.sme_id) as { vol: number; fac_id: string | null };

    const pfAlreadyAccrued = (
      db
        .prepare(
          `SELECT COALESCE(SUM(commission_base_cents), 0) AS base
           FROM commission_accruals
           WHERE (referral_id = ? OR (sme_id = ? AND affiliate_id = ?)) AND product_family = 'PAYROLL_FINANCING'`
        )
        .get(ref.id, ref.sme_id, ref.affiliate_id) as { base: number }
    ).base;

    const pfIncremental = Math.max(0, Number(pfRow.vol || 0) - Number(pfAlreadyAccrued || 0));
    if (pfIncremental > 0 && pfRow.fac_id) {
      const c = accrueCommissionForDisbursement(db, {
        smeId: ref.sme_id,
        facilityId: pfRow.fac_id,
        productFamily: 'PAYROLL_FINANCING',
        disbursedPrincipalCents: pfIncremental,
        disbursementDateISO: asOf,
        customRateBps: ref.commission_rate_bps,
        actorUserId: params.actorUserId,
      });
      if (c) created.push(c);
    }

    // 2. Salary Advance portfolio volume for this SME
    const saRow = db
      .prepare(
        `SELECT COALESCE(SUM(requested_amount_cents), 0) AS vol
         FROM salary_advances WHERE sme_id = ? AND status IN ('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_EMPLOYER_REMITTANCE','SETTLED_BY_PAYROLL_NETTING')`
      )
      .get(ref.sme_id) as { vol: number };

    const saAlreadyAccrued = (
      db
        .prepare(
          `SELECT COALESCE(SUM(commission_base_cents), 0) AS base
           FROM commission_accruals
           WHERE (referral_id = ? OR (sme_id = ? AND affiliate_id = ?)) AND product_family = 'SALARY_ADVANCE'`
        )
        .get(ref.id, ref.sme_id, ref.affiliate_id) as { base: number }
    ).base;

    const saIncremental = Math.max(0, Number(saRow.vol || 0) - Number(saAlreadyAccrued || 0));
    if (saIncremental > 0) {
      const c = accrueCommissionForDisbursement(db, {
        smeId: ref.sme_id,
        facilityId: `SA-PORTFOLIO-${asOf.slice(0, 7)}`,
        productFamily: 'SALARY_ADVANCE',
        disbursedPrincipalCents: saIncremental,
        disbursementDateISO: asOf,
        customRateBps: ref.commission_rate_bps,
        actorUserId: params.actorUserId,
      });
      if (c) created.push(c);
    }
  }

  return created;
}
