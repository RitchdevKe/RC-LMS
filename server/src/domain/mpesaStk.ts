import { allocateReceipt, recordInstalmentReceipt } from './instalments.js';
import { applyFacilityPayment } from './invoiceSettlement.js';
import { applyDrawdownPayment, drawdownPaymentError, facilityStatement, matchFacilityStatement } from './drawdownSettlement.js';
import type { DatabaseSync } from 'node:sqlite';
import { newId, runInTx } from '../db/index.js';
import { postJournal } from './ledgerEngine.js';
import { nowNairobiISO, todayNairobiISO, validateKenyanPhone } from './money.js';
import { processEmployerSalaryAdvanceRemittance } from './payrollEngine.js';

export interface DarajaConfig {
  isLiveConfigured: boolean;
  webhookSecret: string;
  baseUrl: string;
  shortcode: string;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  callbackUrl: string;
}

export interface StkPushRecord {
  id: string;
  checkout_request_id: string;
  merchant_request_id: string;
  portal: 'CLIENT' | 'SME' | 'ADMIN';
  payment_purpose: 'FACILITY_REPAYMENT' | 'SA_REMITTANCE';
  obligor_type: string;
  obligor_id: string;
  obligor_name: string;
  facility_id: string | null;
  drawdown_id: string | null;
  advance_ids_json: string | null;
  phone_msisdn: string;
  account_reference: string;
  amount_cents: number;
  daraja_mode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED';
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
  result_code: number | null;
  result_desc: string | null;
  mpesa_receipt_no: string | null;
  receipt_id: string | null;
  settlement_summary_json: string | null;
  initiated_by: string;
  created_at: string;
  completed_at: string | null;
}

/** Normalize Kenyan numbers (+2547XX / 07XX / 01XX) into Daraja 2547XXXXXXXX MSISDN format. */
export function normalizeKenyanMsisdn(phone: string): string | null {
  const e164 = validateKenyanPhone(String(phone || '').trim());
  if (!e164) return null;
  return e164.replace(/^\+/, '');
}

function readConfigMap(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare(`SELECT key, value FROM config_register`).all() as Array<{
    key: string;
    value: string;
  }>;
  const map = new Map<string, string>();
  for (const r of rows) map.set(r.key, r.value);
  return map;
}

function isUsableSecret(val: string | undefined): string {
  const s = (val || '').trim();
  if (!s || s.includes('••••') || s === '***MASKED***') return '';
  return s;
}

/** Collection settings from environment variables or config_register, without any borrowed payout keys. */
export function sharedDarajaConfig(db: DatabaseSync): DarajaConfig {
  const cfg = readConfigMap(db);
  const envName = (process.env.DARAJA_ENV || cfg.get('CONST_DARAJA_ENV') || 'sandbox').toLowerCase();
  const baseUrl =
    envName === 'production'
      ? 'https://api.safaricom.co.ke'
      : 'https://sandbox.safaricom.co.ke';

  const consumerKey = isUsableSecret(
    process.env.DARAJA_CONSUMER_KEY || cfg.get('CONST_DARAJA_CONSUMER_KEY')
  );
  const consumerSecret = isUsableSecret(
    process.env.DARAJA_CONSUMER_SECRET || cfg.get('CONST_DARAJA_SECRET_KEY')
  );
  const passkey = isUsableSecret(process.env.DARAJA_PASSKEY || cfg.get('CONST_DARAJA_PASSKEY'));
  const shortcode =
    (process.env.DARAJA_SHORTCODE || cfg.get('CONST_MPESA_SHORTCODE') || '4092811').trim() ||
    '4092811';
  const callbackBase = (
    process.env.DARAJA_CALLBACK_BASE_URL ||
    cfg.get('CONST_DARAJA_CALLBACK_BASE_URL') ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  const webhookSecret = isUsableSecret(
    process.env.DARAJA_WEBHOOK_SECRET || cfg.get('CONST_DARAJA_WEBHOOK_SECRET')
  );
  const rawCallbackUrl = (
    process.env.DARAJA_CALLBACK_URL ||
    cfg.get('CONST_DARAJA_CALLBACK_URL') ||
    (consumerKey && consumerSecret && passkey && callbackBase ? `${callbackBase}/stk/callback` : '')
  ).trim();
  const callbackUrl =
    rawCallbackUrl && webhookSecret && !rawCallbackUrl.includes('token=')
      ? `${rawCallbackUrl}${rawCallbackUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(webhookSecret)}`
      : rawCallbackUrl;

  const isLiveConfigured = Boolean(consumerKey && consumerSecret && passkey && callbackUrl);
  return {
    isLiveConfigured,
    webhookSecret,
    baseUrl,
    shortcode,
    consumerKey,
    consumerSecret,
    passkey,
    callbackUrl,
  };
}

const STK_CALLBACK = 'https://app.mkash.co.ke/api/mpesa/stk/callback';

/**
 * Settings for M-Pesa prompts. DARAJA_STK_USE_B2C_OAUTH lets prompts log in with the payout keys when both use one Paybill,
 * so only the passkey is entered in Settings. Prompt keys saved in Settings are used first. Borrowed keys never open the pull API.
 */
export function resolveDarajaConfig(db: DatabaseSync): DarajaConfig {
  const shared = sharedDarajaConfig(db);
  if (process.env.DARAJA_STK_USE_B2C_OAUTH !== 'true') return shared;
  const own = Boolean(shared.consumerKey && shared.consumerSecret);
  const consumerKey = own ? shared.consumerKey : isUsableSecret(process.env.DARAJA_B2C_CONSUMER_KEY);
  const consumerSecret = own ? shared.consumerSecret : isUsableSecret(process.env.DARAJA_B2C_CONSUMER_SECRET);
  const webhookSecret = isUsableSecret(process.env.DARAJA_STK_WEBHOOK_SECRET);
  const samePaybill = process.env.DARAJA_B2C_ENV === 'production' && shared.shortcode === (process.env.DARAJA_B2C_SHORTCODE || '').trim();
  return {
    ...shared, consumerKey, consumerSecret, webhookSecret,
    baseUrl: 'https://api.safaricom.co.ke',
    callbackUrl: `${STK_CALLBACK}?token=${encodeURIComponent(webhookSecret)}`,
    isLiveConfigured: Boolean(consumerKey && consumerSecret && shared.passkey && webhookSecret.length >= 32 && /^\d{5,9}$/.test(shared.shortcode) && (own || samePaybill)),
  };
}

export function canSettleStk(cfg: DarajaConfig, purpose: StkPushRecord['payment_purpose']): boolean {
  if (cfg.isLiveConfigured && cfg.baseUrl === 'https://api.safaricom.co.ke' && cfg.webhookSecret) return true;
  const sandbox = !cfg.isLiveConfigured || cfg.baseUrl === 'https://sandbox.safaricom.co.ke';
  return sandbox && process.env.NODE_ENV !== 'production' && (purpose === 'SA_REMITTANCE' ? process.env.RITCH_ALLOW_SIMULATED_SA_STK : process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK) === '1';
}

function formatDarajaTimestamp(d = new Date()): string {
  const nairobi = new Date(d.getTime() + 3 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${nairobi.getUTCFullYear()}${pad(nairobi.getUTCMonth() + 1)}${pad(
    nairobi.getUTCDate()
  )}${pad(nairobi.getUTCHours())}${pad(nairobi.getUTCMinutes())}${pad(nairobi.getUTCSeconds())}`;
}

export class StkRejected extends Error {}
export async function dispatchDarajaStkPush(
  cfg: DarajaConfig,
  params: {
    phoneMsisdn: string;
    amountKes: number;
    accountReference: string;
    transactionDesc: string;
  }
): Promise<{
  darajaMode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED';
  merchantRequestId: string;
  checkoutRequestId: string;
  customerMessage: string;
}> {
  if (!cfg.isLiveConfigured) {
    const suffix = `${Date.now().toString().slice(-6)}${Math.floor(100 + Math.random() * 900)}`;
    return {
      darajaMode: 'SANDBOX_SIMULATED',
      merchantRequestId: `MR-${suffix}`,
      checkoutRequestId: `ws_CO_${suffix}`,
      customerMessage: 'Success. Request accepted for processing — check your M-Pesa phone prompt.',
    };
  }

  const basicAuth = Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString('base64');
  const authRes = await fetch(`${cfg.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    redirect:'error',signal:AbortSignal.timeout(4500),
    headers: { Authorization: `Basic ${basicAuth}` },
  }).catch(()=>{ throw new StkRejected('Daraja login failed'); });
  if (!authRes.ok) {
    throw new StkRejected(`Safaricom Daraja OAuth error (${authRes.status})`);
  }
  const authJson = (await authRes.json()) as { access_token?: string };
  if (!authJson.access_token) {
    throw new StkRejected('Safaricom Daraja OAuth did not return an access_token.');
  }

  const timestamp = formatDarajaTimestamp();
  const password = Buffer.from(`${cfg.shortcode}${cfg.passkey}${timestamp}`).toString('base64');

  const stkRes = await fetch(`${cfg.baseUrl}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',redirect:'error',signal:AbortSignal.timeout(4500),
    headers: {
      Authorization: `Bearer ${authJson.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      BusinessShortCode: cfg.shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      Amount: Math.max(1, Math.round(params.amountKes)),
      PartyA: params.phoneMsisdn,
      PartyB: cfg.shortcode,
      PhoneNumber: params.phoneMsisdn,
      CallBackURL: cfg.callbackUrl,
      AccountReference: params.accountReference.slice(0, 12),
      TransactionDesc: params.transactionDesc.slice(0, 32),
    }),
  });

  const stkJson = (await stkRes.json()) as {
    MerchantRequestID?: string;
    CheckoutRequestID?: string;
    ResponseCode?: string;
    CustomerMessage?: string;
    errorMessage?: string;
  };
  if(stkJson.ResponseCode && stkJson.ResponseCode!=='0') throw new StkRejected('Prompt declined');
  if (!stkRes.ok || stkJson.ResponseCode !== '0' || !stkJson.CheckoutRequestID) {
    throw new Error(
      stkJson.errorMessage || stkJson.CustomerMessage || `Daraja STK Push failed (${stkRes.status})`
    );
  }

  return {
    darajaMode: 'LIVE_DARAJA',
    merchantRequestId: stkJson.MerchantRequestID || `MR-${Date.now()}`,
    checkoutRequestId: stkJson.CheckoutRequestID,
    customerMessage:
      stkJson.CustomerMessage || 'Success. Request accepted for processing — check your M-Pesa phone prompt.',
  };
}

export function generateMpesaReceiptCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = 'S';
  for (let i = 0; i < 9; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

/**
 * Idempotently settle or fail/cancel an STK Push request inside a single DB transaction.
 * Guarantees duplicate callbacks never double-credit receipts or GL journals.
 */
export function applyStkPushCallback(
  db: DatabaseSync,
  params: {
    checkoutRequestId: string;
    resultCode: number;
    resultDesc: string;
    mpesaReceiptNo?: string;
    confirmedAmountKes?: number;
    actorUserId?: string;
  }
): { alreadyProcessed: boolean; stkRequest: StkPushRecord } {
  return runInTx(db, () => {
    const row = db
      .prepare(`SELECT * FROM mpesa_stk_requests WHERE checkout_request_id = ?`)
      .get(params.checkoutRequestId) as unknown as StkPushRecord | undefined;

    if (!row) {
      const err = new Error(`STK Push request ${params.checkoutRequestId} not found`) as Error & {
        statusCode?: number;
      };
      err.statusCode = 404;
      throw err;
    }

    if (row.status !== 'PENDING') {
      return { alreadyProcessed: true, stkRequest: row };
    }

    const now = nowNairobiISO();
    if (params.resultCode !== 0) {
      const nextStatus = params.resultCode === 1032 ? 'CANCELLED' : 'FAILED';
      db.prepare(
        `UPDATE mpesa_stk_requests
         SET status = ?, result_code = ?, result_desc = ?, completed_at = ?
         WHERE id = ?`
      ).run(nextStatus, params.resultCode, params.resultDesc, now, row.id);

      const updated = db
        .prepare(`SELECT * FROM mpesa_stk_requests WHERE id = ?`)
        .get(row.id) as unknown as StkPushRecord;
      return { alreadyProcessed: false, stkRequest: updated };
    }

    {
      const cfg = resolveDarajaConfig(db);
      if (!canSettleStk(cfg,row.payment_purpose) ||
          (row.daraja_mode === 'SANDBOX_SIMULATED' && (process.env.NODE_ENV === 'production' || (row.payment_purpose === 'SA_REMITTANCE' ? process.env.RITCH_ALLOW_SIMULATED_SA_STK : process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK) !== '1'))) {
        throw new Error('A configured production M-Pesa gateway is required to post this payment.');
      }
      if (row.daraja_mode === 'LIVE_DARAJA' && (!params.mpesaReceiptNo?.trim() || !Number.isFinite(params.confirmedAmountKes) ||
          Math.round(Number(params.confirmedAmountKes) * 100) !== row.amount_cents)) {
        throw new Error('Provider receipt and confirmed M-Pesa amount must match the original request.');
      }
    }
    const receiptCode = (params.mpesaReceiptNo?.trim() || generateMpesaReceiptCode()).toUpperCase();
    const vDate = todayNairobiISO();
    const actor = params.actorUserId || row.initiated_by;

    if (row.payment_purpose === 'FACILITY_REPAYMENT') {
      const fac = db
        .prepare(`SELECT * FROM facilities WHERE id = ?`)
        .get(row.facility_id || '') as
        | {
            id: string;
            facility_no: string;
            obligor_type: string;
            obligor_id: string;
            obligor_name: string;
            product_family: string;
            outstanding_principal_cents: number;
            status: string;
          }
        | undefined;

      if (!fac) {
        throw new Error(`Target facility ${row.facility_id} not found for STK Push settlement`);
      }
      if (fac.obligor_id!==row.obligor_id || fac.obligor_type!==row.obligor_type) throw new Error('Facility owner changed. Review payment before posting.');
      if (fac.status === 'WRITTEN_OFF') {
        throw new Error(`Facility ${fac.facility_no} is WRITTEN_OFF and cannot accept STK repayment.`);
      }

      // A prompt paid to our Paybill can also arrive as a Paybill payment. If that came first, link it and post nothing twice.
      const paid = db.prepare("SELECT * FROM payment_receipts WHERE channel='MPESA' AND upper(trim(external_ref))=?").get(receiptCode);
      if (paid && paid.facility_id === fac.id && paid.amount_cents === row.amount_cents && paid.clearing_status === 'CLEARED' &&
          !db.prepare('SELECT 1 FROM mpesa_stk_requests WHERE receipt_id=?').get(String(paid.id))) {
        db.prepare(`UPDATE mpesa_stk_requests SET status='COMPLETED', result_code=0, result_desc=?, mpesa_receipt_no=?, receipt_id=?, settlement_summary_json=?, completed_at=? WHERE id=?`)
          .run(params.resultDesc, receiptCode, paid.id, JSON.stringify({ receipt: paid, facility: fac }), now, row.id);
        return { alreadyProcessed: false, stkRequest: db.prepare('SELECT * FROM mpesa_stk_requests WHERE id=?').get(row.id) as unknown as StkPushRecord };
      }
      if (!paid && db.prepare("SELECT 1 FROM mpesa_c2b_transactions WHERE upper(trans_id)=?").get(receiptCode)) throw new Error('This payment is already held in suspense. Allocate it there.');

      const allocation = allocateReceipt(db, fac, null, row.amount_cents, vDate);
      if (fac.status === 'SETTLED' || allocation.principalCents > fac.outstanding_principal_cents) throw new Error('Payment exceeds the current facility balance.');
      {
        const error = drawdownPaymentError(db,fac.id,row.drawdown_id,row.amount_cents);
        if (error) throw new Error(error);
      }
      if (db.prepare("SELECT 1 FROM payment_receipts WHERE channel='MPESA' AND upper(trim(external_ref))=?").get(receiptCode)) throw new Error('M-Pesa receipt already posted.');
      const existing = db.prepare("SELECT id FROM reconciliation_entries WHERE channel='MPESA' AND direction='INBOUND' AND upper(trim(statement_ref))=?").get(receiptCode);
      const imported = existing && facilityStatement(db,fac.id,'INBOUND','MPESA',receiptCode,row.amount_cents,vDate);
      if (existing && !imported) throw new Error('Imported M-Pesa statement differs from the callback or has already been used.');
      const cnt = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM payment_receipts`).get() as { cnt: number }
      ).cnt;
      const rcpId = newId('rcp');
      let seq = cnt + 1;
      let rcpNo: string;
      do { rcpNo = `RCP-${vDate.slice(0,4)}-${String(seq++).padStart(4,'0')}`; } while (db.prepare('SELECT 1 FROM payment_receipts WHERE receipt_no=?').get(rcpNo));

      db.prepare(
        `INSERT INTO payment_receipts (
          id, receipt_no, facility_id, drawdown_id, obligor_type, obligor_id, obligor_name,
          channel, external_ref, amount_cents, value_date, clearing_status, allocated_cents,
          proof_notes, recorded_by, cleared_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'MPESA', ?, ?, ?, 'CLEARED', ?, ?, ?, ?, ?)`
      ).run(
        rcpId,
        rcpNo,
        fac.id,
        row.drawdown_id || null,
        fac.obligor_type,
        fac.obligor_id,
        fac.obligor_name,
        receiptCode,
        row.amount_cents,
        vDate,
        row.amount_cents,
        `M-Pesa STK Push (+${row.phone_msisdn}) • ${row.checkout_request_id}`,
        actor,
        actor,
        now
      );

      applyFacilityPayment(db, fac, allocation);

      if (row.drawdown_id) {
        applyDrawdownPayment(db,fac.id,row.drawdown_id,row.amount_cents);
      }
      recordInstalmentReceipt(db, fac.id, rcpId, allocation, row.amount_cents, vDate);

      postJournal(db, {
        sourceModule: 'PAYMENTS',
        sourceEventId: rcpId,
        description: `Cleared MPESA STK Push ${rcpNo} (${receiptCode}) for ${fac.facility_no}`,
        postedBy: actor,
        postingDate: vDate,
        lines: [
          {
            accountCode: '1020',
            debitCents: row.amount_cents,
            subledgerRef: receiptCode,
            memo: `M-Pesa STK Push (+${row.phone_msisdn})`,
          },
          ...allocation.credits,
        ],
      });

      const receipt = db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(rcpId);
      const facility = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(fac.id);

      if (imported) {
        matchFacilityStatement(db,String(imported.id),'PAYMENT_RECEIPT',rcpId,rcpNo,actor);
      } else db.prepare(
        `INSERT INTO reconciliation_entries (
          id, statement_ref, channel, direction, value_date, counterparty, amount_cents,
          matched_entity_type, matched_entity_id, matched_ref, variance_cents, match_status, notes, reconciled_by, created_at
        ) VALUES (?, ?, 'MPESA', 'INBOUND', ?, ?, ?, 'PAYMENT_RECEIPT', ?, ?, 0, 'MATCHED', ?, ?, ?)`
      ).run(
        newId('rec'),
        receiptCode,
        vDate,
        fac.obligor_name,
        row.amount_cents,
        rcpId,
        rcpNo,
        `Auto-matched M-Pesa STK Push (+${row.phone_msisdn}) to ${fac.facility_no}`,
        actor,
        now
      );

      db.prepare(
        `UPDATE mpesa_stk_requests
         SET status = 'COMPLETED', result_code = 0, result_desc = ?, mpesa_receipt_no = ?,
             receipt_id = ?, settlement_summary_json = ?, completed_at = ?
         WHERE id = ?`
      ).run(
        params.resultDesc,
        receiptCode,
        rcpId,
        JSON.stringify({ receipt, facility }),
        now,
        row.id
      );
    } else {
      const advanceIds: string[] = JSON.parse(row.advance_ids_json || '[]');
      const prior = db.prepare("SELECT id,amount_cents FROM reconciliation_entries WHERE channel='MPESA' AND direction='INBOUND' AND upper(statement_ref)=upper(?)").get(receiptCode);
      if (!prior) {
        db.prepare(`INSERT INTO reconciliation_entries (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,notes,created_at)
          VALUES (?,?,'MPESA','INBOUND',?,?,?,'UNMATCHED',?,?)`)
          .run(newId('rec'),receiptCode,vDate,row.obligor_name,row.amount_cents,'STK ' + row.daraja_mode + ' / ' + row.checkout_request_id,now);
      }
      const receiptAlreadyUsed = db.prepare(
        "SELECT id FROM mpesa_stk_requests WHERE id<>? AND upper(mpesa_receipt_no)=upper(?) AND status='COMPLETED'"
      ).get(row.id, receiptCode);
      const results = (prior && prior.amount_cents !== row.amount_cents) || receiptAlreadyUsed
        ? advanceIds.map(advanceId => ({ advanceId, status:'DUPLICATE_REJECTED', amountCents:0, reason:'Receipt already used or amount differs from original STK confirmation.' }))
        : processEmployerSalaryAdvanceRemittance(db, {
        smeId: row.obligor_id,
        advanceIds,
        channel: 'MPESA',
        externalRef: receiptCode,
        actorUserId: actor,
      });

      const allocatedResults = results.filter((r) => r.status === 'ALLOCATED');
      const rejectedCount = results.length - allocatedResults.length;
      if (rejectedCount) {
        db.prepare(`INSERT INTO work_items (id,queue_type,title,entity_type,entity_id,priority,assigned_role,status,created_at)
          VALUES (?,'RECONCILIATION_EXCEPTION',?,'MPESA_STK',?,'HIGH','FINANCE_OFFICER','OPEN',?)`)
          .run(newId('wrk'),'Review unallocated salary advance receipt ' + receiptCode,row.id,now);
      }
      const totalSettledCents = allocatedResults.reduce(
        (sum, r) => sum + r.amountCents,
        0
      );

      db.prepare(
        `UPDATE mpesa_stk_requests
         SET status = 'COMPLETED', result_code = 0, result_desc = ?, mpesa_receipt_no = ?,
             settlement_summary_json = ?, completed_at = ?
         WHERE id = ?`
      ).run(
        params.resultDesc,
        receiptCode,
        JSON.stringify({
          results,
          allocatedCount: allocatedResults.length,
          rejectedCount,
          totalSettledCents,
        }),
        now,
        row.id
      );
    }

    const updated = db
      .prepare(`SELECT * FROM mpesa_stk_requests WHERE id = ?`)
      .get(row.id) as unknown as StkPushRecord;
    return { alreadyProcessed: false, stkRequest: updated };
  });
}
