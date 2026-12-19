import { financialAuditActor } from './financialAuditActor.js';
import { findOutboundEvidence, matchOutboundEvidence } from './outboundEvidence.js';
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

export interface CommissionSource {
  source_type: string; source_id: string; source_ref: string; facility_id: string; sme_id: string;
  referral_id: string; affiliate_id: string; product_family: string; disbursement_date: string; principal_cents: number;
}

export function getEligibleCommissionSources(db: DatabaseSync, asOfDateISO: string): CommissionSource[] {
  // A partial payroll release has a separate journal for each tranche. Older batches with
  // no tranche journals can be identified by their original dated drawdown.
  return db.prepare(`WITH sources(source_type,source_id,source_ref,facility_id,sme_id,product_family,disbursement_date,principal_cents) AS (
    SELECT 'PAYROLL_JOURNAL',j.id,j.journal_no,b.facility_id,b.sme_id,'PAYROLL_FINANCING',j.posting_date,SUM(l.debit_cents)
    FROM journals j JOIN payroll_batches b ON j.source_event_id=b.id JOIN journal_lines l ON l.journal_id=j.id AND l.account_code='1220'
    JOIN facilities f ON f.id=b.facility_id AND f.obligor_id=b.sme_id AND f.product_family='PAYROLL_FINANCING'
    WHERE j.source_module='PAYROLL_FINANCING' AND j.status='POSTED' GROUP BY j.id
    UNION ALL
    SELECT 'DRAWDOWN',d.id,d.drawdown_no,f.id,f.obligor_id,'PAYROLL_FINANCING',d.disbursement_date,d.principal_cents
    FROM facility_drawdowns d JOIN facilities f ON f.id=d.facility_id AND f.product_family='PAYROLL_FINANCING'
    WHERE NOT EXISTS(SELECT 1 FROM journals j WHERE j.source_module='PAYROLL_FINANCING' AND j.source_event_id=d.payroll_batch_id)
    UNION ALL
    SELECT 'FACILITY_JOURNAL',j.id,j.journal_no,f.id,f.obligor_id,'PAYROLL_FINANCING',j.posting_date,SUM(l.debit_cents)
    FROM journals j JOIN facilities f ON f.id=j.source_event_id AND f.product_family='PAYROLL_FINANCING'
    JOIN journal_lines l ON l.journal_id=j.id AND l.account_code='1220' WHERE j.source_module='CREDIT_DISBURSEMENT' AND j.status='POSTED' GROUP BY j.id
    UNION ALL
    SELECT 'SALARY_ADVANCE',s.id,s.advance_no,s.advance_no,s.sme_id,'SALARY_ADVANCE',COALESCE((SELECT j.posting_date FROM journals j WHERE j.source_module='SALARY_ADVANCE' AND j.source_event_id=s.id ORDER BY j.created_at LIMIT 1),substr(s.requested_at,1,10)),s.requested_amount_cents
    FROM salary_advances s WHERE s.status IN ('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_EMPLOYER_REMITTANCE','SETTLED_BY_PAYROLL_NETTING')
  )
  SELECT x.*,r.id referral_id,r.affiliate_id FROM sources x JOIN smes s ON s.id=x.sme_id
    JOIN affiliate_referrals r ON r.sme_id=x.sme_id AND r.attribution_status='APPROVED'
    JOIN affiliates a ON a.id=r.affiliate_id AND a.status='ACTIVE'
  WHERE (s.referred_by_affiliate_id IS NULL OR s.referred_by_affiliate_id=r.affiliate_id)
    AND NOT EXISTS(SELECT 1 FROM affiliate_referrals other WHERE other.sme_id=r.sme_id AND other.id<>r.id AND other.attribution_status='APPROVED')
    AND x.principal_cents>0 AND x.disbursement_date<=?
    AND julianday(x.disbursement_date)-julianday(COALESCE(s.activation_date,r.activation_date)) BETWEEN 0 AND 364
  ORDER BY x.disbursement_date,x.source_type,x.source_id`).all(asOfDateISO) as unknown as CommissionSource[];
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
    source?: Pick<CommissionSource,'source_type'|'source_id'|'source_ref'>;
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
       WHERE ar.sme_id = ? AND ar.attribution_status = 'APPROVED' AND NOT EXISTS(SELECT 1 FROM affiliate_referrals other WHERE other.sme_id=ar.sme_id AND other.id<>ar.id AND other.attribution_status='APPROVED')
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
  const sme = db.prepare('SELECT activation_date, referred_by_affiliate_id FROM smes WHERE id=?').get(params.smeId);
  if (!sme || (sme.referred_by_affiliate_id && sme.referred_by_affiliate_id !== referral.affiliate_id)) return null;
  const activationDate = String(sme.activation_date || referral.activation_date || '');
  if (!activationDate) return null;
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
      db.prepare(`UPDATE smes SET activation_date = ? WHERE id = ? AND activation_date IS NULL`).run(
        activationDate,
        params.smeId
      );
    }

    if (params.source && db.prepare('SELECT 1 FROM commission_accruals WHERE source_type=? AND source_id=?').get(params.source.source_type,params.source.source_id)) return null;
    const accrualId = newId('com');
    db.prepare(
      `INSERT INTO commission_accruals (
        id, affiliate_id, referral_id, sme_id, facility_id, product_family,
        disbursement_date, activation_year, rate_bps, commission_base_cents,
        commission_amount_cents, status, created_at, source_type, source_id, source_ref
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'ACCRUED', ?, ?, ?, ?)`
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
      now, params.source?.source_type ?? null, params.source?.source_id ?? null, params.source?.source_ref ?? null
    );

    const journalId = postJournal(db, {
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

    const actor = financialAuditActor(db,params.actorUserId);
    db.prepare(`INSERT INTO audit_events
      (id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,created_at)
      VALUES (?,?,?,?,?,?,'COMMISSION_ACCRUED','COMMISSION_ACCRUAL',?,?,?)`).run(
      newId('aud'),accrualId,params.actorUserId,actor.role,actor.portal,params.smeId,accrualId,
      JSON.stringify({referralId:referral.id,affiliateId:referral.affiliate_id,source:params.source,
        facilityId:params.facilityId,rateBps,baseCents:params.disbursedPrincipalCents,commissionAmountCents,journalId}),now);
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
  return runInTx(db, () => {
    if (!db.prepare('SELECT 1 FROM commission_accruals WHERE id=? AND source_id IS NOT NULL').get(com.id)) {
      linkLegacyCommissionSources(db,getEligibleCommissionSources(db,today));
      if (!db.prepare('SELECT 1 FROM commission_accruals WHERE id=? AND source_id IS NOT NULL').get(com.id)) {
        throw new Error('The legacy commission needs a verified disbursement source before payout.');
      }
    }
    const statement = findOutboundEvidence(db,params.statementRef,isMpesa ? 'MPESA' : 'BANK_TRANSFER',
      com.commission_amount_cents,com.affiliate_name,com.payout_account,params.actorUserId);
    if (!statement) throw new Error('Import a unique unmatched outbound statement with the affiliate name or payout account, matching amount and channel.');
    const providerRef = statement.statement_ref;
    const valueDate = String(db.prepare('SELECT value_date FROM reconciliation_entries WHERE id=?').get(statement.id)!.value_date);
    const changed = db.prepare("UPDATE commission_accruals SET status='PAID' WHERE id=? AND status='APPROVED'").run(com.id);
    if (changed.changes !== 1) throw new Error('Commission must be approved before recording payout.');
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

    matchOutboundEvidence(db,statement.id,payId,params.actorUserId);
    postJournal(db, {
      sourceModule: 'AFFILIATE_PAYOUT',
      sourceEventId: com.id,
      description: `Affiliate commission payout to ${com.affiliate_name} (${providerRef})`,
      postedBy: params.actorUserId,
      postingDate: valueDate,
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

    const actor = financialAuditActor(db, params.actorUserId);

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, 'COMMISSION_PAID', 'COMMISSION_ACCRUAL', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      providerRef,
      params.actorUserId,
      actor.role,
      actor.portal,
      com.id,
      JSON.stringify({ amountCents: com.commission_amount_cents, channel, providerRef, statementId:statement.id, paymentInstructionId:payId, valueDate }),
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
function linkLegacyCommissionSources(db: DatabaseSync, sources: CommissionSource[]) {
  const legacy = db.prepare('SELECT * FROM commission_accruals WHERE source_id IS NULL').all() as any[];
  // Only attach a legacy commission when the disbursement matches in both directions.
  const matches = legacy.map(commission => sources.filter(source =>
    source.referral_id === commission.referral_id &&
    source.product_family === commission.product_family &&
    source.facility_id === commission.facility_id &&
    source.disbursement_date === commission.disbursement_date &&
    source.principal_cents === commission.commission_base_cents
  ));
  const alreadyLinked = db.prepare('SELECT 1 FROM commission_accruals WHERE source_type=? AND source_id=?');
  const link = db.prepare('UPDATE commission_accruals SET source_type=?, source_id=?, source_ref=? WHERE id=?');
  const unresolved = [];
  for (const [index, commission] of legacy.entries()) {
    const candidates = matches[index];
    const source = candidates[0];
    if (candidates.length !== 1 || matches.filter(list => list.includes(source)).length !== 1 ||
        alreadyLinked.get(source.source_type, source.source_id)) {
      unresolved.push(commission);
      continue;
    }
    link.run(source.source_type, source.source_id, source.source_ref, commission.id);
  }
  return unresolved;
}

export function runYear1PortfolioCommissionAccrual(
  db: DatabaseSync,
  params: { actorUserId: string; asOfDateISO?: string }
) {
  const cutoff = params.asOfDateISO || todayNairobiISO();
  return runInTx(db, () => {
    const sources = getEligibleCommissionSources(db, cutoff);
    const unresolved = linkLegacyCommissionSources(db, sources);
    const created = [];
    for (const source of sources) {
      // A historic aggregate can include any disbursement already present at booking.
      const mayAlreadyBeAccrued = unresolved.some(commission =>
        commission.sme_id === source.sme_id && commission.product_family === source.product_family &&
        source.disbursement_date <= String(commission.created_at || commission.disbursement_date).slice(0, 10)
      );
      if (mayAlreadyBeAccrued) continue;
      const commission = accrueCommissionForDisbursement(db, {
        smeId: source.sme_id,
        facilityId: source.facility_id,
        productFamily: source.product_family,
        disbursedPrincipalCents: source.principal_cents,
        disbursementDateISO: source.disbursement_date,
        actorUserId: params.actorUserId,
        source,
      });
      if (commission) created.push(commission);
    }
    return created;
  });
}

export function commissionVolumeByReferral(db: DatabaseSync, asOf: string) {
  const totals = new Map<string, { payroll: number; advances: number }>();
  for (const source of getEligibleCommissionSources(db, asOf)) {
    const volume = totals.get(source.referral_id) ?? { payroll: 0, advances: 0 };
    if (source.product_family === 'PAYROLL_FINANCING') volume.payroll += source.principal_cents;
    if (source.product_family === 'SALARY_ADVANCE') volume.advances += source.principal_cents;
    totals.set(source.referral_id, volume);
  }
  return totals;
}
