import { allocateReceipt, loanPlan } from '../domain/instalments.js';
import {capabilityIn as mayRevise} from '../domain/rbac.js';
import {manualPayment} from './manualRepayments.js';
import {planPayment} from '../domain/loanAccounts.js';
import {todayNairobiISO as paymentDay} from '../domain/money.js';
import { ownsClientRecord, clientOwner } from '../domain/clientOwner.js';
import { drawdownPaymentError } from '../domain/drawdownSettlement.js';
import { ADVANCE_REMAINING_CENTS_SQL, followsEmployerOrder, processEmployerSalaryAdvanceRemittance, recoveryBalance } from '../domain/payrollEngine.js';
import { payrollReservation } from '../domain/payrollEngine.js';
import { Router, type Request, type Response } from 'express';
import { allowsDemoData, getDb, newId } from '../db/index.js';
import {
  requireAuth,
  requireCapability,
  requirePortal,
  requireSubmodule,
  resolveScopedSmeId,
} from '../middleware/auth.js';
import { logPaybillNotification, paidByPrompt, paybillNotifications } from '../domain/mpesaNotifications.js';
import { kesToCents, nowNairobiISO } from '../domain/money.js';
import {
  applyStkPushCallback,
  canSettleStk,
  dispatchDarajaStkPush,
  normalizeKenyanMsisdn,
  resolveDarajaConfig,
  type StkPushRecord,
} from '../domain/mpesaStk.js';
import {
  allocateSuspenseC2b,
  applyB2cCallback,
  applyTxStatusCallback,
  closeTimedOutStatusQuery,
  resolveStatusConfig,
  ingestC2bTransaction,
  initiateB2cDisbursement,
  queryDarajaPullTransactions,
  queryDarajaStkStatus,
  queryDarajaTransactionStatus,
  registerDarajaC2bUrls,
  registerDarajaPullApi,
  resolveExtendedDarajaConfig,
  resolveStkConfig,
  resolveB2cConfig,
  resolveC2bConfig,
  runMpesaAutoReconciliation,
  validateC2bPayload,
  type PullRawTransaction,
} from '../domain/mpesaDaraja.js';

export const mpesaRouter = Router();
export const paybillRouter = Router();
mpesaRouter.use(paybillRouter); // Keep existing C2B callbacks working.

/** Safaricom sends 20261012091508 or "2026-10-12 09:15:08", always Nairobi time. */
function paidAt(value: unknown): string | null {
  const m = /^(\d{4})-?(\d\d)-?(\d\d)[ T]?(\d\d):?(\d\d):?(\d\d)/.exec(String(value || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+03:00` : null;
}

function checkWebhookSecret(req: any, res: any, db: ReturnType<typeof getDb>, b2c = false): boolean {
  const c2b = req.path.startsWith('/c2b/');
  const cfg = b2c ? resolveB2cConfig(db) : req.path.startsWith('/tx-status/') ? resolveStatusConfig(db) : c2b ? resolveC2bConfig(db) : resolveExtendedDarajaConfig(db);
  if (c2b && !allowsDemoData(db) && !cfg.isC2bLiveConfigured) {
    res.status(503).json({error:'C2B unavailable.'});
    return false;
  }
  if (!allowsDemoData(db) && (cfg.env !== 'production' || !cfg.webhookSecret)) {
    res.status(503).json({error:'Production callback authentication is unavailable.'});
    return false;
  }
  const productionB2c = b2c && (cfg.env === 'production' || process.env.NODE_ENV === 'production');
  if (productionB2c && !cfg.webhookSecret) {
    res.status(503).json({ error: 'B2C callback authentication is unavailable.' });
    return false;
  }
  if ((!allowsDemoData(db) || b2c || cfg.isOauthReady) && cfg.webhookSecret) {
    const provided = String(req.headers['x-daraja-secret'] || req.query.token || '');
    if (provided !== cfg.webhookSecret) {
      res.status(403).json({ error: 'Invalid Daraja callback token.' });
      return false;
    }
  }
  return true;
}

function serializeStkRequest(row: StkPushRecord, paybillShortcode?: string) {
  return {
    ...row,
    paybillShortcode: paybillShortcode || '4092811',
    settlement_summary: row.settlement_summary_json
      ? JSON.parse(row.settlement_summary_json)
      : null,
  };
}

function canAccessStkRequest(
  req: { auth?: { portal: string; smeId?: string | null; individualId?: string | null } },
  row: StkPushRecord
): boolean {
  if (!req.auth) return false;
  if (req.auth.portal === 'ADMIN') return true;
  if (req.auth.portal === 'SME') {
    return row.obligor_type === 'SME' && row.obligor_id === req.auth.smeId;
  }
  if (req.auth.portal === 'CLIENT') {
    return ownsClientRecord(req.auth,row.obligor_type,row.obligor_id);
  }
  return false;
}

/**
 * Public Safaricom Daraja STK Push Callback Webhook
 * Receives Body.stkCallback asynchronously from Safaricom after PIN confirmation or cancellation.
 */
mpesaRouter.post('/stk/callback', (req, res) => {
  const db = getDb();
  const cfg = resolveDarajaConfig(db);
  const webhookSecret = cfg.webhookSecret;
  if (!allowsDemoData(db) && (!cfg.isLiveConfigured || !webhookSecret || cfg.baseUrl !== 'https://api.safaricom.co.ke')) {
    res.status(503).json({error:'STK callback authentication is unavailable.'});
    return;
  }
  if (cfg.isLiveConfigured && webhookSecret) {
    const provided = String(req.headers['x-daraja-secret'] || req.query.token || '');
    if (provided !== webhookSecret) {
      res.status(403).json({ error: 'Invalid Daraja callback token.' });
      return;
    }
  }

  const stkCallback = req.body?.Body?.stkCallback || req.body?.stkCallback;
  const checkoutRequestId = String(stkCallback?.CheckoutRequestID || '').trim();
  const resultCode = Number(stkCallback?.ResultCode);
  const resultDesc = String(stkCallback?.ResultDesc || 'Daraja callback received');

  if (!checkoutRequestId || Number.isNaN(resultCode)) {
    res.status(400).json({ error: 'Invalid Daraja stkCallback payload: CheckoutRequestID and ResultCode required.' });
    return;
  }

  const items: Array<{ Name?: string; Value?: unknown }> = Array.isArray(
    stkCallback?.CallbackMetadata?.Item
  )
    ? stkCallback.CallbackMetadata.Item
    : [];
  const receiptItem = items.find((i) => i.Name === 'MpesaReceiptNumber');
  const mpesaReceiptNo = receiptItem?.Value ? String(receiptItem.Value) : undefined;

  try {
    const handset=db.prepare(`SELECT r.* FROM mpesa_stk_requests r JOIN ussd_stk_dispatch u ON u.stk_id=r.id
      WHERE r.checkout_request_id=?`).get(checkoutRequestId);
    if(handset && (handset.merchant_request_id!==stkCallback.MerchantRequestID ||
        (resultCode===0 && (String(items.find(i=>i.Name==='PhoneNumber')?.Value)!==handset.phone_msisdn ||
          !mpesaReceiptNo || !/^[A-Z0-9]{10}$/.test(mpesaReceiptNo) ||
          Number(items.find(i=>i.Name==='Amount')?.Value)*100!==handset.amount_cents)))){
      res.status(400).json({error:'Payment confirmation does not match this request.'});
      return;
    }
    const { alreadyProcessed, stkRequest } = applyStkPushCallback(db, {
      checkoutRequestId,
      resultCode,
      resultDesc,
      mpesaReceiptNo,
      confirmedAmountKes: Number(items.find(item => item.Name === 'Amount')?.Value),
    });
    if (!alreadyProcessed) {
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, 'SYSTEM', ?, ?, 'MPESA_STK_WEBHOOK_PROCESSED', 'MPESA_STK', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        checkoutRequestId,
        stkRequest.initiated_by || 'SYSTEM',
        stkRequest.portal || 'CLIENT',
        stkRequest.obligor_type === 'SME' ? stkRequest.obligor_id : null,
        stkRequest.id,
        JSON.stringify({ resultCode, status: stkRequest.status, mpesaReceiptNo }),
        `Daraja STK webhook processed (${stkRequest.status})`,
        nowNairobiISO()
      );
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err: unknown) {
    const status = (err as Error & { statusCode?: number }).statusCode || 400;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Callback processing failed' });
  }
});

/**
 * Public Safaricom Daraja B2C Result & Timeout Webhooks
 */
mpesaRouter.post('/b2c/result', (req, res) => {
  const db = getDb();
  if (!checkWebhookSecret(req, res, db, true)) return;

  const result = req.body?.Result || req.body;
  const conversationId = String(result?.ConversationID || '').trim();
  const originatorConversationId = String(result?.OriginatorConversationID || '').trim();
  const rawCode = result?.ResultCode;
  const resultCode = typeof rawCode === 'number' || (typeof rawCode === 'string' && /^\d+$/.test(rawCode)) ? Number(rawCode) : NaN;
  const resultDesc = String(result?.ResultDesc || 'B2C callback processed');

  if ((!conversationId && !originatorConversationId) || !Number.isSafeInteger(resultCode)) {
    res.status(400).json({ error: 'Invalid B2C Result payload: ConversationID and ResultCode required.' });
    return;
  }

  const paramsList: Array<{ Key?: string; Value?: unknown }> = Array.isArray(
    result?.ResultParameters?.ResultParameter
  )
    ? result.ResultParameters.ResultParameter
    : [];
  const pMap = new Map<string, string>();
  for (const p of paramsList) {
    if (p?.Key) pMap.set(p.Key, String(p.Value ?? ''));
  }

  const receiptNo = pMap.get('TransactionReceipt') || result?.TransactionID || undefined;
  const utilRaw = Number(pMap.get('B2CUtilityAccountAvailableFunds'));
  const workRaw = Number(pMap.get('B2CWorkingAccountAvailableFunds'));

  try {
    applyB2cCallback(db, {
      conversationId: conversationId || undefined,
      originatorConversationId: originatorConversationId || undefined,
      resultCode,
      resultDesc,
      mpesaReceiptNo: receiptNo ? String(receiptNo) : undefined,
      recipient: pMap.get('ReceiverPartyPublicName'),
      amountKes: pMap.has('TransactionAmount') ? Number(pMap.get('TransactionAmount')) : undefined,
      utilityBalanceKes: Number.isFinite(utilRaw) ? utilRaw : undefined,
      workingBalanceKes: Number.isFinite(workRaw) ? workRaw : undefined,
    });
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err: unknown) {
    const status = (err as Error & { statusCode?: number }).statusCode || 400;
    res.status(status).json({ error: err instanceof Error ? err.message : 'B2C callback failed' });
  }
});

mpesaRouter.post('/b2c/timeout', (req, res) => {
  const db = getDb();
  if (!checkWebhookSecret(req, res, db, true)) return;

  const result = req.body?.Result || req.body;
  const conversationId = String(result?.ConversationID || '').trim();
  const originatorConversationId = String(result?.OriginatorConversationID || '').trim();
  try {
    applyB2cCallback(db, {
      conversationId: conversationId || undefined,
      originatorConversationId: originatorConversationId || undefined,
      resultCode: -1,
      resultDesc: String(result?.ResultDesc || 'B2C QueueTimeout from Safaricom Daraja'),
      timedOut: true,
    });
    res.json({ ResultCode: 0, ResultDesc: 'Timeout Accepted' });
  } catch (err: unknown) {
    const status = (err as Error & { statusCode?: number }).statusCode || 400;
    res.status(status).json({ error: err instanceof Error ? err.message : 'B2C timeout handling failed' });
  }
});

/**
 * Public Safaricom Daraja C2B Validation & Confirmation Webhooks
 */
paybillRouter.post(['/c2b/validation', '/c2b/confirmation'], (req, res, next) => {
  const send = res.json.bind(res);
  res.json = (answer: any) => {
    try {
      logPaybillNotification(getDb(), req.path.includes('validation') ? 'VALIDATION' : 'CONFIRMATION', res.statusCode, answer, req.body);
    } catch (e) { console.error('Paybill notification was not logged:', e instanceof Error ? e.message : 'unknown error'); }
    return send(answer);
  };
  next();
});

paybillRouter.post('/c2b/validation', (req, res) => {
  const db = getDb();
  if (!checkWebhookSecret(req, res, db)) return;
  const verdict = validateC2bPayload(db, req.body || {});
  res.json(verdict);
});

paybillRouter.post('/c2b/confirmation', (req, res) => {
  const db = getDb();
  if (!checkWebhookSecret(req, res, db)) return;
  const b = req.body || {};
  const transId = String(b.TransID || '').trim();
  const amount = Number(b.TransAmount);
  const verdict=validateC2bPayload(db,b,true);
  if (verdict.ResultCode!==0) { res.status(400).json(verdict); return; }
  if (!transId || !Number.isFinite(amount) || amount <= 0) {
    res.status(400).json({ error: 'Invalid C2B confirmation payload: TransID and positive TransAmount required.' });
    return;
  }

  if (paidByPrompt(db, transId, amount)) return void res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  const payerName = [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' ').trim();
  try {
    ingestC2bTransaction(db, {
      transId,
      transType: String(b.TransactionType || 'Pay Bill'),
      transTime: String(b.TransTime || ''),
      amountKes: amount,
      businessShortCode: String(b.BusinessShortCode || ''),
      billRefNumber: String(b.BillRefNumber || ''),
      invoiceNumber: b.InvoiceNumber ? String(b.InvoiceNumber) : null,
      orgAccountBalance: b.OrgAccountBalance ? String(b.OrgAccountBalance) : null,
      msisdn: String(b.MSISDN || 'UNKNOWN'),
      payerName: payerName || undefined,
      sourceChannel: 'C2B_CALLBACK',
      rawPayload: b,
    });
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'C2B confirmation failed' });
  }
});

/**
 * Public Safaricom Daraja Transaction Status & Pull API Callbacks
 */
mpesaRouter.post('/tx-status/result', (req, res) => {
  const db = getDb();
  if (!checkWebhookSecret(req, res, db)) return;
  try {
    applyTxStatusCallback(db, req.body || {});
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'TxStatus callback failed' });
  }
});

mpesaRouter.post('/tx-status/timeout', (req, res) => {
  const db = getDb();
  if (!checkWebhookSecret(req, res, db)) return;
  closeTimedOutStatusQuery(db, req.body || {});
  res.json({ ResultCode: 0, ResultDesc: 'Timeout Accepted' });
});

mpesaRouter.post('/pull/callback', async (req, res) => {
  const db = getDb();
  if (!checkWebhookSecret(req, res, db)) return;
  try {
    const groups = Array.isArray(req.body?.Response) ? req.body.Response : [];
    const items: PullRawTransaction[] = [];
    for (const grp of groups) {
      if (!Array.isArray(grp)) continue;
      for (const item of grp) {
        if (item?.transactionId && Number(item?.amount) > 0) {
          items.push({
            transactionId: String(item.transactionId),
            trxDate: String(item.trxDate || ''),
            amount: Number(item.amount),
            msisdn: String(item.msisdn || '254700000000'),
            billRefNumber: String(item.billRefNumber || item.organizationname || 'UNSPECIFIED'),
            sender: String(item.sender || ''),
          });
        }
      }
    }
    if (items.length > 0) {
      await queryDarajaPullTransactions(db, {
        simulatedTransactions: items,
        actorUserId: 'SYSTEM',
        actorRole: 'SYSTEM',
      });
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Pull callback failed' });
  }
});

// Authenticated endpoints for Client Portal, Employer (SME) Portal & Admin
mpesaRouter.use(requireAuth);

// Explicit simulator routes are only available in isolated, in-memory sessions.
mpesaRouter.post(['/c2b/simulate','/stk/:id/simulate-callback','/b2c/:id/simulate-callback'], (_req,res,next) => {
  if (allowsDemoData(getDb())) return next();
  res.status(403).json({error:'Payment simulation is disabled for persistent databases.'});
});

mpesaRouter.post(['/pull/query','/pull/register','/c2b/register-urls','/stk/initiate','/b2c/disburse'], (req,res,next) => {
  const db = getDb();
  if (allowsDemoData(db)) return next();
  if (req.body?.simulatedTransactions !== undefined) {
    res.status(403).json({error:'Only provider-sourced payments are accepted.'});
    return;
  }
  const kind = req.path.split('/')[1].toLowerCase();
  const cfg = kind === 'b2c' ? resolveB2cConfig(db) : kind==='c2b' ? resolveC2bConfig(db) : kind==='stk' ? resolveStkConfig(db) : resolveExtendedDarajaConfig(db);
  const ready = kind === 'b2c' ? cfg.isB2cLiveConfigured : kind === 'pull' ? cfg.isPullLiveConfigured :
    kind === 'stk' ? cfg.isStkLiveConfigured : cfg.isC2bLiveConfigured;
  if (cfg.env !== 'production' || !cfg.webhookSecret || !ready) {
    res.status(503).json({error:'Production M-PESA is not configured for this action.'});
    return;
  }
  next();
});

mpesaRouter.get(
  '/status',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound', 'payments:outbound', 'payments:reconciliations', 'settings:constants'),
  (_req, res) => {
    const db = getDb();
    const cfg = resolveExtendedDarajaConfig(db);
    const b2c = resolveB2cConfig(db);
    const c2b = resolveC2bConfig(db);
    const stk = resolveStkConfig(db);
    res.json({
      simulationEnabled: allowsDemoData(db),
      directPayoutsEnabled: allowsDemoData(db) || process.env.DARAJA_DIRECT_B2C_ENABLED === 'true',
      b2cEnv: b2c.env,
      env: cfg.env,
      baseUrl: cfg.baseUrl,
      shortcode: cfg.shortcode,
      b2cShortcode: b2c.b2cShortcode,
      isOauthReady: cfg.isOauthReady,
      isStkLiveConfigured: stk.isStkLiveConfigured && (allowsDemoData(db) || (stk.env === 'production' && Boolean(stk.webhookSecret))),
      isB2cLiveConfigured: b2c.isB2cLiveConfigured && (allowsDemoData(db) || b2c.env === 'production'),
      isC2bLiveConfigured: c2b.isC2bLiveConfigured && (allowsDemoData(db) || (c2b.env === 'production' && Boolean(c2b.webhookSecret))),
      c2bRegistered: Boolean(db.prepare("SELECT 1 FROM audit_events WHERE action='MPESA_C2B_URLS_REGISTERED' AND entity_id=? AND json_extract(after_json,'$.mode')='LIVE_DARAJA'").get(c2b.shortcode)),
      isPullLiveConfigured: cfg.isPullLiveConfigured && (allowsDemoData(db) || (cfg.env === 'production' && Boolean(cfg.webhookSecret))),
      isCodeCheckLive: (() => { const s = resolveStatusConfig(db); return s.isB2cLiveConfigured && (allowsDemoData(db) || (s.env === 'production' && Boolean(s.webhookSecret))); })(),
      hasInitiatorName: Boolean(cfg.initiatorName),
      hasSecurityCredential: Boolean(cfg.securityCredential),
      hasNominatedNumber: Boolean(cfg.nominatedNumber),
      callbacks: cfg.callbacks,
    });
  }
);

mpesaRouter.get('/stk', requirePortal('CLIENT', 'SME', 'ADMIN'), (req, res) => {
  const db = getDb();
  const cfg = resolveDarajaConfig(db);

  let rows: StkPushRecord[] = [];
  if (req.auth!.portal === 'CLIENT') {
    const owner = clientOwner(req.auth!);
    rows = db
      .prepare(
        `SELECT * FROM mpesa_stk_requests
         WHERE obligor_type = ? AND obligor_id = ?
         ORDER BY created_at DESC LIMIT 50`
      )
      .all(owner.type,owner.id) as unknown as StkPushRecord[];
  } else if (req.auth!.portal === 'SME') {
    rows = db
      .prepare(
        `SELECT * FROM mpesa_stk_requests
         WHERE obligor_type = 'SME' AND obligor_id = ?
         ORDER BY created_at DESC LIMIT 50`
      )
      .all(req.auth!.smeId || '') as unknown as StkPushRecord[];
  } else {
    rows = db
      .prepare(`SELECT * FROM mpesa_stk_requests ORDER BY created_at DESC LIMIT 50`)
      .all() as unknown as StkPushRecord[];
  }

  res.json({
    requests: rows.map((r) => serializeStkRequest(r, cfg.shortcode)),
  });
});

mpesaRouter.post(
  '/stk/initiate',
  requirePortal('CLIENT', 'SME', 'ADMIN'),
  requireSubmodule('payments:inbound', 'collections:arrears', 'collections:ptp'),
  requireCapability('canPay'),
  async (req, res) => {
  const {
    paymentPurpose = 'FACILITY_REPAYMENT',
    phone,
    facilityId,
    drawdownId,
    amountKes,
    advanceIds,
    smeId: bodySmeId,
  } = req.body as {
    paymentPurpose?: 'FACILITY_REPAYMENT' | 'SA_REMITTANCE';
    phone?: string;
    facilityId?: string;
    drawdownId?: string;
    amountKes?: number;
    advanceIds?: unknown;
    smeId?: string;
  };

  const phoneMsisdn = normalizeKenyanMsisdn(String(phone || ''));
  if (!phoneMsisdn) {
    res.status(400).json({
      error: 'Enter a valid Kenyan M-Pesa phone number (e.g., 0712345678 or +254712345678).',
    });
    return;
  }

  const db = getDb();
  const cfg = resolveDarajaConfig(db);
  const now = nowNairobiISO();
  const portal = req.auth!.portal as 'CLIENT' | 'SME' | 'ADMIN';

  try {
    let obligorType = '';
    let obligorId = '';
    let obligorName = '';
    let targetFacilityId: string | null = null;
    let targetDrawdownId: string | null = null;
    let targetAdvanceIdsJson: string | null = null;
    let accountReference = cfg.shortcode;
    let transactionDesc = 'MKASH Repayment';
    let amountCents = 0;

    if (paymentPurpose === 'SA_REMITTANCE') {
      if (!['SME', 'ADMIN'].includes(req.auth!.portal)) {
        res.status(403).json({ error: 'Only Employer (SME) or Admin can initiate SA remittance STK Push.' });
        return;
      }
      if (!canSettleStk(cfg,paymentPurpose)) {
        res.status(503).json({ error: 'Salary advance STK requires a configured production M-Pesa gateway. Use a statement-backed remittance.' });
        return;
      }
      const smeId = resolveScopedSmeId(req, res, bodySmeId);
      if (!smeId) return;

      if (
        !Array.isArray(advanceIds) ||
        advanceIds.length === 0 ||
        !advanceIds.every((id) => typeof id === 'string' && id.trim().length > 0)
      ) {
        res.status(400).json({ error: 'advanceIds must be a non-empty array of advance IDs.' });
        return;
      }

      const uniqueIds = Array.from(new Set(advanceIds.map((id) => id.trim())));
      const openStatuses = new Set(['DISBURSED', 'EMPLOYER_OVERDUE']);
      let openTotalCents = 0;
      for (const advId of uniqueIds) {
        const adv = db
          .prepare(`SELECT id, requested_amount_cents, status FROM salary_advances WHERE id = ? AND sme_id = ?`)
          .get(advId, smeId) as
          | { id: string; requested_amount_cents: number; status: string }
          | undefined;
        if (!adv) {
          res.status(404).json({ error: `Salary advance ${advId} was not found for this employer.` });
          return;
        }
        if (!openStatuses.has(adv.status)) {
          res.status(400).json({ error: `Salary advance ${advId} is already settled or closed (${adv.status}).` });
          return;
        }
        const reserved = payrollReservation(db, smeId, advId);
        if (reserved) {
          res.status(409).json({ error: 'Advance already reserved for payroll batch ' + reserved.batch_no });
          return;
        }
        openTotalCents += recoveryBalance(db, adv.id, adv.requested_amount_cents);
      }
      if(!followsEmployerOrder(db,smeId,uniqueIds.map(id=>({id,amountCents:recoveryBalance(db,id,
        Number(db.prepare("SELECT requested_amount_cents FROM salary_advances WHERE id=?").get(id)!.requested_amount_cents))})))){
        return void res.status(409).json({error:'Use the employer account and select the oldest advances first.'});
      }
      if (amountKes !== undefined && amountKes !== null) {
        if (typeof amountKes !== 'number' || !Number.isFinite(amountKes) || amountKes <= 0) {
          res.status(400).json({ error: 'Invalid remittance amountKes.' });
          return;
        }
        if (kesToCents(amountKes) !== openTotalCents) {
          res.status(400).json({
            error: `Salary Advance STK remittance must equal exact open batch total (${openTotalCents / 100} KES).`,
          });
          return;
        }
      }

      if (openTotalCents % 100 !== 0) {
        res.status(400).json({ error: 'M-Pesa STK requires a whole KES amount. Use bank transfer for this recovery.' });
        return;
      }
      if (openTotalCents <= 0) {
        res.status(400).json({
          error: 'No open/unsettled salary advances found in the selected list for STK Push remittance.',
        });
        return;
      }

      const sme = db.prepare(`SELECT id, legal_name, trading_name, registration_number FROM smes WHERE id = ?`).get(smeId) as
        | { id: string; legal_name: string; trading_name: string; registration_number: string }
        | undefined;

      obligorType = 'SME';
      obligorId = smeId;
      obligorName = sme?.legal_name || sme?.trading_name || 'SME Employer';
      targetAdvanceIdsJson = JSON.stringify(uniqueIds);
      if (amountKes != null && Number(amountKes) !== openTotalCents / 100) {
        res.status(400).json({ error: 'Remittance must equal the total outstanding on the selected salary advances.' });
        return;
      }
      amountCents = openTotalCents;
      accountReference=String(db.prepare('SELECT salary_account FROM employer_loan_accounts WHERE sme_id=?').get(smeId)!.salary_account);
      transactionDesc = `Salary Advance Remit (${uniqueIds.length})`;
    } else {
      const parsedAmountKes = Number(amountKes);
      if (!facilityId || !Number.isFinite(parsedAmountKes) || parsedAmountKes <= 0) {
        res.status(400).json({ error: 'facilityId and positive finite amountKes are required for facility STK Push.' });
        return;
      }

      const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as
        | {
            id: string;
            facility_no: string;
            obligor_type: string;
            obligor_id: string;
            obligor_name: string;
            outstanding_principal_cents: number;
            status: string;
          }
        | undefined;

      if (!fac) {
        res.status(404).json({ error: 'Facility not found.' });
        return;
      }

      if (fac.status === 'WRITTEN_OFF' || fac.status === 'SETTLED') {
        res.status(400).json({ error: `Facility ${fac.facility_no} is ${fac.status} and cannot accept STK repayments.` });
        return;
      }

      if (req.auth!.portal === 'SME' && fac.obligor_id !== req.auth!.smeId) {
        res.status(403).json({
          error: 'Tenant isolation violation: cannot push M-Pesa STK on another SME facility.',
        });
        return;
      }
      if (req.auth!.portal === 'CLIENT' && !ownsClientRecord(req.auth!,fac.obligor_type,fac.obligor_id)) {
        res.status(403).json({
          error: 'Cannot push M-Pesa STK on another borrower facility.',
        });
        return;
      }

      if (paymentPurpose!=='FACILITY_REPAYMENT') return void res.status(400).json({error:'Unknown payment purpose.'});
      if (!canSettleStk(cfg,paymentPurpose)) return void res.status(503).json({error:'Facility repayments require a configured production M-Pesa gateway. Use a statement-backed repayment.'});
      const reqCents = kesToCents(parsedAmountKes);
      if (!Number.isSafeInteger(reqCents) || reqCents<=0 || reqCents/100!==parsedAmountKes) return void res.status(400).json({error:'Enter a positive amount in whole cents.'});
      // Safaricom charges whole shillings. A cents amount would be paid but never match its confirmation.
      if (reqCents % 100) return void res.status(400).json({error:'M-Pesa takes whole shillings only. Remove the cents from the amount.'});
      const outCents = allocateReceipt(db, fac, null, reqCents).plan?.payoffCents ?? Number(fac.outstanding_principal_cents || 0);
      if (outCents <= 0 || reqCents > outCents) {
        res.status(400).json({
          error: `STK Push amount (${parsedAmountKes} KES) exceeds facility outstanding balance (${outCents / 100} KES).`,
        });
        return;
      }

      {
        const error = drawdownPaymentError(db,fac.id,drawdownId,reqCents);
        if (error) return void res.status(400).json({error});
      }

      obligorType = fac.obligor_type;
      obligorId = fac.obligor_id;
      obligorName = fac.obligor_name;
      targetFacilityId = fac.id;
      targetDrawdownId = drawdownId || null;
      amountCents = reqCents;
      accountReference = String(db.prepare('SELECT account_no FROM facility_payment_accounts WHERE facility_id=?').get(facilityId)?.account_no||fac.facility_no);
      transactionDesc = `Repay ${fac.facility_no}`;
    }

    const dispatched = await dispatchDarajaStkPush(cfg, {
      phoneMsisdn,
      amountKes: amountCents / 100,
      accountReference,
      transactionDesc,
    });

    const stkId = newId('stk');
    db.prepare(
      `INSERT INTO mpesa_stk_requests (
        id, checkout_request_id, merchant_request_id, portal, payment_purpose,
        obligor_type, obligor_id, obligor_name, facility_id, drawdown_id, advance_ids_json,
        phone_msisdn, account_reference, amount_cents, daraja_mode, status,
        result_desc, initiated_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
    ).run(
      stkId,
      dispatched.checkoutRequestId,
      dispatched.merchantRequestId,
      portal,
      paymentPurpose,
      obligorType,
      obligorId,
      obligorName,
      targetFacilityId,
      targetDrawdownId,
      targetAdvanceIdsJson,
      phoneMsisdn,
      accountReference,
      amountCents,
      dispatched.darajaMode,
      dispatched.customerMessage,
      req.auth!.userId,
      now
    );

    const row = db
      .prepare(`SELECT * FROM mpesa_stk_requests WHERE id = ?`)
      .get(stkId) as unknown as StkPushRecord;

    res.status(201).json({
      stkRequest: serializeStkRequest(row, cfg.shortcode),
      paybillShortcode: cfg.shortcode,
      customerMessage: dispatched.customerMessage,
    });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to initiate M-Pesa STK Push' });
  }
});

mpesaRouter.get('/stk/:id', requirePortal('CLIENT', 'SME', 'ADMIN'), (req, res) => {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM mpesa_stk_requests WHERE id = ?`)
    .get(String(req.params.id)) as unknown as StkPushRecord | undefined;

  if (!row) {
    res.status(404).json({ error: 'STK Push request not found.' });
    return;
  }
  if (!canAccessStkRequest(req, row)) {
    res.status(403).json({ error: 'Tenant isolation violation: cannot inspect another tenant STK Push.' });
    return;
  }

  const cfg = resolveDarajaConfig(db);
  res.json({ stkRequest: serializeStkRequest(row, cfg.shortcode) });
});

mpesaRouter.post(
  '/stk/:id/simulate-callback',
  requirePortal('CLIENT', 'SME', 'ADMIN'),
  requireSubmodule('payments:inbound', 'collections:arrears', 'collections:ptp'),
  requireCapability('canPay'),
  (req, res) => {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM mpesa_stk_requests WHERE id = ?`)
    .get(String(req.params.id)) as unknown as StkPushRecord | undefined;

  if (!row) {
    res.status(404).json({ error: 'STK Push request not found.' });
    return;
  }
  if (!canAccessStkRequest(req, row)) {
    res.status(403).json({ error: 'Tenant isolation violation: cannot confirm another tenant STK Push.' });
    return;
  }
  if (row.daraja_mode !== 'SANDBOX_SIMULATED') {
    res.status(400).json({
      error: 'Simulated callback is disabled for LIVE_DARAJA requests; awaiting Safaricom webhook.',
    });
    return;
  }

  const { outcome, mpesaReceiptNo } = req.body as {
    outcome?: 'ACCEPT' | 'CANCEL' | 'INSUFFICIENT_FUNDS';
    mpesaReceiptNo?: string;
  };

  let resultCode = 0;
  let resultDesc = 'The service request is processed successfully.';
  if (outcome === 'CANCEL') {
    resultCode = 1032;
    resultDesc = 'Request cancelled by user on handset.';
  } else if (outcome === 'INSUFFICIENT_FUNDS') {
    resultCode = 1;
    resultDesc = 'The balance is insufficient for the transaction.';
  }

  try {
    const { alreadyProcessed, stkRequest } = applyStkPushCallback(db, {
      checkoutRequestId: row.checkout_request_id,
      resultCode,
      resultDesc,
      mpesaReceiptNo,
      actorUserId: req.auth!.userId,
    });
    const cfg = resolveDarajaConfig(db);
    res.json({
      alreadyProcessed,
      stkRequest: serializeStkRequest(stkRequest, cfg.shortcode),
    });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Simulation failed' });
  }
});

mpesaRouter.post('/stk/:id/query', requirePortal('CLIENT', 'SME', 'ADMIN'), async (req, res) => {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM mpesa_stk_requests WHERE id = ?`)
    .get(String(req.params.id)) as unknown as StkPushRecord | undefined;
  if (!row) {
    res.status(404).json({ error: 'STK Push request not found.' });
    return;
  }
  if (!canAccessStkRequest(req, row)) {
    res.status(403).json({ error: 'Tenant isolation violation: cannot query another tenant STK Push.' });
    return;
  }
  try {
    const result = await queryDarajaStkStatus(db, row.id, req.auth!.userId);
    const cfg = resolveDarajaConfig(db);
    res.json({
      ...result,
      stkRequest: serializeStkRequest(result.stkRequest, cfg.shortcode),
    });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to query STK Push status' });
  }
});

// ==================== B2C DISBURSEMENT ENDPOINTS ====================
mpesaRouter.get(
  '/b2c',
  requirePortal('ADMIN'),
  requireSubmodule('payments:outbound'),
  requireCapability('canView'),
  (_req, res) => {
    const db = getDb();
    const transactions = db
      .prepare(`SELECT * FROM mpesa_b2c_transactions ORDER BY created_at DESC LIMIT 100`)
      .all();
    const advances = db.prepare(`SELECT a.id,a.advance_no,p.counterparty_name,p.account_ref,p.amount_cents
      FROM payment_instructions p JOIN salary_advances a ON a.id=p.source_id
      WHERE p.source_type='SALARY_ADVANCE' AND p.channel='MPESA_B2C' AND p.status='QUEUED'
        AND a.status='REQUESTED' AND a.auto_approved=1 AND p.amount_cents=a.net_payout_cents
      ORDER BY a.requested_at LIMIT 100`).all();
    res.json({ transactions, advances, salaryPayoutsEnabled: allowsDemoData(db) || process.env.DARAJA_SALARY_B2C_ENABLED==='true' });
  }
);

mpesaRouter.post(
  '/b2c/disburse',
  requirePortal('ADMIN'),
  requireSubmodule('payments:outbound'),
  requireCapability('canPay'),
  async (req, res) => {
    const db = getDb();
    const b = req.body || {};
    try {
      if (b.sourceType && !['SALARY_ADVANCE','DIRECT_DISBURSEMENT','B2C_TEST_EXPENSE'].includes(b.sourceType)) {
        throw new Error('Use the originating payment workflow.');
      }
      if (b.sourceType==='SALARY_ADVANCE' && !allowsDemoData(db) && process.env.DARAJA_SALARY_B2C_ENABLED!=='true') {
        throw new Error('Live salary payouts are paused.');
      }
      if (b.sourceType==='SALARY_ADVANCE' && !b.sourceId) throw new Error('Select a salary advance.');
      const result = await initiateB2cDisbursement(db, {
        requestId: typeof b.requestId === 'string' ? b.requestId : undefined,
        phone: String(b.phone || ''),
        amountKes: Number(b.amountKes),
        recipientName: String(b.recipientName || ''),
        commandId: b.commandId,
        remarks: b.remarks ? String(b.remarks) : undefined,
        occasion: b.occasion ? String(b.occasion) : undefined,
        sourceType: b.sourceType ? String(b.sourceType) : undefined,
        sourceId: b.sourceId ? String(b.sourceId) : undefined,
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
      });
      res.status(201).json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'B2C disbursement failed' });
    }
  }
);

mpesaRouter.post(
  '/b2c/:id/simulate-callback',
  requirePortal('ADMIN'),
  requireSubmodule('payments:outbound'),
  requireCapability('canPay'),
  (req, res) => {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM mpesa_b2c_transactions WHERE id = ?`).get(String(req.params.id)) as any;
    if (!row) {
      res.status(404).json({ error: 'B2C transaction not found.' });
      return;
    }
    if (row.daraja_mode !== 'SANDBOX_SIMULATED') {
      res.status(400).json({ error: 'Simulated callback is disabled for LIVE_DARAJA B2C requests.' });
      return;
    }
    const { outcome, mpesaReceiptNo } = req.body as {
      outcome?: 'SUCCESS' | 'FAILED' | 'TIMEOUT';
      mpesaReceiptNo?: string;
    };
    const isTimeout = outcome === 'TIMEOUT';
    const isFailed = outcome === 'FAILED';
    try {
      const out = applyB2cCallback(db, {
        conversationId: row.conversation_id,
        resultCode: isFailed ? 2001 : 0,
        resultDesc: isTimeout
          ? 'Simulated B2C Queue Timeout'
          : isFailed
          ? 'The initiator information is invalid / recipient barred.'
          : 'The service request is processed successfully.',
        mpesaReceiptNo,
        timedOut: isTimeout,
        actorUserId: req.auth!.userId,
      });
      res.json(out);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'B2C simulation failed' });
    }
  }
);

// ==================== C2B PAYBILL ENDPOINTS ====================
mpesaRouter.get(
  '/c2b',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound', 'payments:reconciliations'),
  requireCapability('canView'),
  (_req, res) => {
    const db = getDb();
    const transactions = db
      .prepare(
        `SELECT c.*, f.facility_no, r.receipt_no
         FROM mpesa_c2b_transactions c
         LEFT JOIN facilities f ON f.id = c.matched_facility_id
         LEFT JOIN payment_receipts r ON r.id = c.receipt_id
         ORDER BY c.created_at DESC LIMIT 100`
      )
      .all();
    res.json({ transactions });
  }
);

/** Whether Safaricom's notifications are arriving, and what became of the latest ones. */
mpesaRouter.get(
  '/c2b/notifications',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound', 'payments:reconciliations'),
  requireCapability('canView'),
  (_req, res) => { res.json(paybillNotifications(getDb())); }
);

/** Paybill payments nobody has been credited with yet. */
mpesaRouter.get(
  '/c2b/unmatched',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound', 'payments:reconciliations'),
  requireCapability('canView'),
  (_req, res) => {
    const rows = getDb().prepare(`SELECT c.*, EXISTS(SELECT 1 FROM manual_repayments m
        WHERE m.channel='MPESA' AND m.reference=c.trans_id COLLATE NOCASE AND m.status='PENDING') AS pending
      FROM mpesa_c2b_transactions c WHERE c.allocation_status<>'ALLOCATED' ORDER BY c.created_at DESC, c.rowid DESC`).all() as any[];
    const notices=getDb().prepare(`SELECT p.trans_id receipt,coalesce(
      (SELECT x.account_no FROM loan_accounts l JOIN salary_payment_accounts x ON x.advance_id=l.advance_id WHERE l.account_no=n.account_no),
      (SELECT x.account_no FROM loan_accounts l JOIN facility_payment_accounts x ON x.facility_id=l.facility_id WHERE l.account_no=n.account_no),n.account_no) account,n.status,n.reason,n.created_at created
      FROM paybill_notices n JOIN mpesa_c2b_transactions p ON p.id=n.payment_id
      ORDER BY n.status='REVIEW' DESC,n.created_at DESC,n.rowid DESC LIMIT 30`).all();
    res.json({ notices, payments: rows.map((c) => ({
      id: c.id, receipt: c.trans_id, amountCents: c.amount_cents, sender: c.payer_name,
      accountRef: c.bill_ref_number === 'UNSPECIFIED' ? '' : c.bill_ref_number,
      // Safaricom hides most payers' numbers behind a long code, which is no use to staff.
      phone: /^\d{9,15}$/.test(c.msisdn) ? '+' + c.msisdn : null,
      paidAt: paidAt(c.trans_time) || c.created_at, awaitingApproval: Boolean(c.pending),
    })) });
  }
);

/** Everyone with an open balance a paybill payment can be matched to. */
mpesaRouter.get(
  '/c2b/match-targets',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound', 'payments:reconciliations'),
  requireCapability('canPay'),
  (_req, res) => {
    const db = getDb();
    const loans = db.prepare(`SELECT f.id, f.obligor_name name, f.facility_no ref, f.product_family family, l.account_no account, f.outstanding_principal_cents owes
      FROM facilities f JOIN facility_payment_accounts l ON l.facility_id=f.id
      WHERE f.status IN ('ACTIVE','OVERDUE','RESTRUCTURED') AND f.outstanding_principal_cents>0 ORDER BY f.obligor_name, f.created_at`).all() as any[];
    for (const f of loans) f.owes = loanPlan(db, f.id)?.payoffCents ?? f.owes;
    const advances = (db.prepare(`SELECT a.id, a.sme_id, a.advance_no ref, a.employee_name name, s.legal_name company, l.account_no account, ${ADVANCE_REMAINING_CENTS_SQL} AS owes
      FROM salary_advances a JOIN smes s ON s.id=a.sme_id JOIN salary_payment_accounts l ON l.advance_id=a.id
      WHERE a.status IN ('DISBURSED','EMPLOYER_OVERDUE') ORDER BY a.requested_at,a.advance_no,a.id`).all() as any[])
      .map(a=>({...a,reservation:payrollReservation(db,a.sme_id,a.id)?.batch_no})).filter(a=>a.owes>0);
    const companies = [...new Set(advances.map(a=>a.sme_id))].map(id=>advances.filter(a=>a.sme_id===id))
      .filter(own=>!own[0].reservation||(mayRevise(_req.auth!.access,'canEdit','payroll:batches')&&
        db.prepare("SELECT 1 FROM payroll_batches WHERE batch_no=? AND status='PREPARED' AND locked_at IS NULL").get(own[0].reservation)));
    const pick = (a: any) => ({ id: a.id, ref: a.ref, name: a.name, owesCents: a.owes, batch:a.reservation });
    res.json({ targets: [
      ...loans.map((f) => ({ key: f.id, facilityId: f.id, family: f.family, name: f.name, ref: f.ref, account: f.account, owesCents: f.owes })),
      ...companies.map((own) => ({ key: own[0].sme_id, smeId: own[0].sme_id, family: 'SALARY_ADVANCE', name: own[0].company, ref: own.length + ' staff advances, oldest first',
        account: own[0].account, owesCents: own.reduce((n, a) => n + a.owes, 0), advances: own.map(pick) })),
    ] });
  }
);

mpesaRouter.post(
  '/c2b/register-urls',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound', 'settings:constants'),
  requireCapability('canEdit'),
  async (req, res) => {
    const db = getDb();
    try {
      const out = await registerDarajaC2bUrls(db, req.auth!.userId, req.auth!.role);
      res.json(out);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'C2B URL registration failed' });
    }
  }
);

mpesaRouter.post(
  '/c2b/simulate',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound'),
  requireCapability('canPay'),
  (req, res) => {
    const db = getDb();
    const cfg = resolveC2bConfig(db);
    if (cfg.isC2bLiveConfigured && cfg.env === 'production') {
      res.status(400).json({ error: 'C2B simulation is disabled in live production mode.' });
      return;
    }
    const b = req.body || {};
    const msisdn = normalizeKenyanMsisdn(String(b.phone || '+254712345678'));
    if (!msisdn) {
      res.status(400).json({ error: 'Valid Kenyan phone number required.' });
      return;
    }
    try {
      const transId = String(b.transId || `C2B${Date.now().toString(36).toUpperCase().slice(-7)}`);
      const out = ingestC2bTransaction(db, {
        transId,
        amountKes: Number(b.amountKes),
        businessShortCode: cfg.shortcode,
        billRefNumber: String(b.billRefNumber || ''),
        msisdn,
        payerName: b.payerName ? String(b.payerName) : undefined,
        sourceChannel: 'SANDBOX_SIMULATED',
        rawPayload: b,
        actorUserId: req.auth!.userId,
      });
      res.status(out.alreadyRecorded ? 200 : 201).json(out);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'C2B simulation failed' });
    }
  }
);

/** Match a paybill payment to one company's staff advances. The whole payment must be used. */
function matchToAdvances(req: Request, res: Response, hold: (summary: any) => boolean, smeId: string, rows: unknown, review?:string) {
  const db = getDb();
  const payment = db.prepare("SELECT * FROM mpesa_c2b_transactions WHERE id=? AND allocation_status='SUSPENSE' AND receipt_id IS NULL").get(String(req.params.id)) as any;
  const company = db.prepare('SELECT s.legal_name,e.salary_account FROM smes s JOIN employer_loan_accounts e ON e.sme_id=s.id WHERE s.id=?').get(smeId);
  if (!payment || !company) return void res.status(409).json({ error: 'Payment or company unavailable. Refresh and review.' });
  // Previously submitted splits remain subject to their original immutable summary and checker.
  const priorReview=!!review && !!db.prepare(`SELECT 1 FROM manual_repayments WHERE record_id=? AND maker=? AND status='PENDING'
     AND reference=? AND borrower_id=? AND family='SALARY_ADVANCE' AND json_extract(summary_json,'$.employerAccount') IS NULL`)
     .get('C2B:'+payment.id,review,payment.trans_id,smeId);
  // A legacy exception closure can leave real money in suspense. Revalidate
  // only inside the existing independent approval transaction. The handler
  // rolls this change back on any difference from the maker's signed proposal.
  if(review){
    db.prepare(`UPDATE reconciliation_entries AS r SET match_status='UNMATCHED'
      WHERE r.id=? AND r.match_status='RESOLVED' AND r.direction='INBOUND' AND r.channel='MPESA'
      AND r.matched_entity_type='MPESA_C2B' AND r.matched_entity_id=? AND r.amount_cents=? AND r.statement_ref=?
      AND r.matched_ref IS NULL AND r.variance_cents=0 AND r.imported_by IS NULL
      AND NOT EXISTS (SELECT 1 FROM advance_payment_allocations p WHERE p.statement_id=r.id)
      AND NOT EXISTS (SELECT 1 FROM payment_receipts p WHERE p.channel='MPESA' AND p.external_ref=r.statement_ref COLLATE NOCASE)
      AND EXISTS (SELECT 1 FROM journals j JOIN journal_lines jl ON j.id=jl.journal_id
        WHERE j.status='POSTED' AND j.source_event_id='C2B_SUSP_'||r.matched_entity_id
        AND jl.account_code='2200' AND jl.credit_cents=r.amount_cents AND jl.subledger_ref=r.statement_ref)
      AND NOT EXISTS (SELECT 1 FROM journals j JOIN journal_lines jl ON j.id=jl.journal_id
        WHERE j.status='POSTED' AND jl.account_code='2200' AND jl.debit_cents>0 AND jl.subledger_ref=r.statement_ref)
      AND EXISTS (SELECT 1 FROM manual_repayments m WHERE m.record_id='C2B:'||r.matched_entity_id
        AND m.status='PENDING' AND m.maker=? AND m.maker<>? AND m.borrower_id=? AND m.family='SALARY_ADVANCE'
        AND json_extract(m.summary_json,'$.statement')=r.id)`)
      .run(payment.reconciliation_id,payment.id,payment.amount_cents,payment.trans_id,review,req.auth!.userId,smeId);
  }
  const amounts = new Map<string, { amountCents: number; balanceCents: number }>();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r.advanceId !== 'string' || amounts.has(r.advanceId) || !Number.isSafeInteger(r.amountCents) || r.amountCents < 1 ||
      !Number.isSafeInteger(r.balanceCents) || r.amountCents > r.balanceCents) return void res.status(400).json({ error: 'Each amount must be positive and within its advance balance.' });
    amounts.set(r.advanceId, r);
  }
  const total = [...amounts.values()].reduce((n, r) => n + r.amountCents, 0);
  if (total !== payment.amount_cents) return void res.status(409).json({ error: 'The payment must be used in full. It is more than these advances still owe.' });
  try {
    const results = processEmployerSalaryAdvanceRemittance(db, {
      smeId, advanceIds: [...amounts.keys()], allocations: amounts, channel: 'MPESA', externalRef: payment.trans_id, actorUserId: req.auth!.userId,
      paybill: { id: payment.id, reconciliation_id: payment.reconciliation_id, priorReview },
      hold: (statement, items, revisions) => {
        if(revisions&&!mayRevise(req.auth!.access,review?'canApprove':'canEdit','payroll:batches'))
          throw Error('Payroll batch rights are required to revise an existing payroll deduction.');
        return hold({ reference: payment.trans_id, channel: 'MPESA', amount: payment.amount_cents, date: payment.created_at.slice(0, 10),
        borrowerId: smeId, borrower: String(company.legal_name), family: 'SALARY_ADVANCE', statement: statement.id,
        items: items.map((i) => ({ ref: i.advance_no, name: String(db.prepare('SELECT employee_name FROM salary_advances WHERE id=?').get(i.id)!.employee_name),
          amount: i.amountCents, balance: i.remaining + i.amountCents })),revisions,employerAccount:priorReview?undefined:company.salary_account }); },
    });
    if (res.writableEnded) return;
    const failed = results.find((r) => r.status !== 'ALLOCATED');
    if (failed) return void res.status(409).json({ error: failed.reason });
    res.json({ results });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Matching failed.' });
  }
}

mpesaRouter.post(
  '/c2b/:id/allocate',
  requirePortal('ADMIN'),
  requireSubmodule('payments:inbound', 'payments:reconciliations'),
  requireCapability('canEdit'),
  requireCapability('canPay'),
  manualPayment('LOAN',(req,res,hold,review)=>{
    const db = getDb();
    const incoming=db.prepare('SELECT bill_ref_number FROM mpesa_c2b_transactions WHERE id=?').get(String(req.params.id));
    const owner=incoming&&db.prepare('SELECT * FROM employer_loan_accounts WHERE salary_account=? OR payroll_account=?').get(incoming.bill_ref_number,incoming.bill_ref_number);
    if(owner){
      const target=req.body.facilityId
        ?db.prepare('SELECT account_no FROM facility_payment_accounts WHERE facility_id=?').get(String(req.body.facilityId))?.account_no
        :db.prepare('SELECT salary_account FROM employer_loan_accounts WHERE sme_id=?').get(String(req.body.smeId))?.salary_account;
      if(incoming!.bill_ref_number!==target)return void res.status(409).json({error:'Use the employer and product on the payment reference.'});
    }
    const { facilityId, notes, smeId, allocations } = req.body as { facilityId?: string; notes?: string; smeId?: string; allocations?: any[] };
    if (smeId && !facilityId) return matchToAdvances(req, res, hold, String(smeId), allocations,review);
    if (!facilityId) {
      res.status(400).json({ error: 'facilityId is required to allocate suspense C2B payment.' });
      return;
    }
    try {
      const payment=db.prepare("SELECT * FROM mpesa_c2b_transactions WHERE id=? AND allocation_status='SUSPENSE' AND receipt_id IS NULL").get(String(req.params.id)) as any;
      const fac=db.prepare("SELECT f.*,a.account_no FROM facilities f JOIN facility_payment_accounts a ON a.facility_id=f.id WHERE f.id=?").get(String(facilityId)) as any;
      if(!payment||!fac)return void res.status(409).json({error:'Payment or facility unavailable. Refresh and review.'});
      const plan=planPayment(db,fac,payment.amount_cents,paymentDay());
      if(!plan)return void res.status(409).json({error:'The amount exceeds the outstanding loan or the account is closed. Keep the payment pending.'});
      const items=plan.parts.map(p=>({ref:p.invoice?.invoice_no||fac.facility_no,name:p.invoice?.due_date||'Principal',amount:p.amount,balance:p.invoice?p.invoice.total_amount_cents-p.invoice.paid_amount_cents:fac.outstanding_principal_cents}));
      if(plan.held)items.push({ref:fac.account_no,name:'Customer credit · '+plan.creditPeriod,amount:plan.held,balance:fac.outstanding_principal_cents});
      if(hold({reference:payment.trans_id,amount:payment.amount_cents,channel:'MPESA',date:payment.created_at.slice(0,10),
        borrowerId:fac.obligor_id,borrower:fac.obligor_name,family:fac.product_family,statement:payment.reconciliation_id,
        invoice:fac.account_no,items}))return;
      const out = allocateSuspenseC2b(db, {
        maker:review,
        c2bId: String(req.params.id),
        facilityId: String(facilityId),
        notes,
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
      });
      res.json(out);
    } catch (err: unknown) {
      const status = (err as Error & { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Suspense allocation failed' });
    }
  },'C2B')
);

// ==================== PULL TRANSACTIONS & TX STATUS & RECONCILE ====================
mpesaRouter.get(
  '/pull/logs',
  requirePortal('ADMIN'),
  requireSubmodule('payments:reconciliations', 'payments:inbound'),
  requireCapability('canView'),
  (_req, res) => {
    const db = getDb();
    const logs = db.prepare(`SELECT * FROM mpesa_pull_logs ORDER BY created_at DESC LIMIT 50`).all();
    res.json({ logs });
  }
);

mpesaRouter.post(
  '/pull/register',
  requirePortal('ADMIN'),
  requireSubmodule('payments:reconciliations', 'settings:constants'),
  requireCapability('canEdit'),
  async (req, res) => {
    const db = getDb();
    try {
      const out = await registerDarajaPullApi(db, req.auth!.userId, req.auth!.role);
      res.json(out);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Pull registration failed' });
    }
  }
);

mpesaRouter.post(
  '/pull/query',
  requirePortal('ADMIN'),
  requireSubmodule('payments:reconciliations', 'payments:inbound'),
  requireCapability('canEdit'),
  async (req, res) => {
    const db = getDb();
    const b = req.body || {};
    try {
      const out = await queryDarajaPullTransactions(db, {
        startDate: b.startDate ? String(b.startDate) : undefined,
        endDate: b.endDate ? String(b.endDate) : undefined,
        simulatedTransactions: Array.isArray(b.simulatedTransactions) ? b.simulatedTransactions : undefined,
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
      });
      res.json(out);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Pull query failed' });
    }
  }
);

mpesaRouter.post(
  '/tx-status/query',
  requirePortal('ADMIN'),
  requireSubmodule('payments:reconciliations', 'payments:inbound'),
  requireCapability('canEdit'),
  async (req, res) => {
    const db = getDb();
    const b = req.body || {};
    try {
      const out = await queryDarajaTransactionStatus(db, {
        receiptCode: String(b.receiptCode || b.transId || ''),
        amountKes: b.amountKes !== undefined && b.amountKes !== '' ? Number(b.amountKes) : undefined,
        phone: b.phone ? String(b.phone) : undefined,
        billRefNumber: b.billRefNumber ? String(b.billRefNumber) : undefined,
        recordIfMissing: Boolean(b.recordIfMissing),
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
      });
      res.json(out);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Transaction status check failed' });
    }
  }
);

/** Safaricom's answer to a code check, polled by the screen that asked. */
mpesaRouter.get(
  '/tx-status/:id',
  requirePortal('ADMIN'),
  requireSubmodule('payments:reconciliations', 'payments:inbound'),
  requireCapability('canView'),
  (req, res) => {
    const db = getDb();
    const log = db.prepare("SELECT * FROM mpesa_pull_logs WHERE id=? AND pull_type='TX_STATUS_QUERY'").get(String(req.params.id)) as any;
    if (!log) return void res.status(404).json({ error: 'Check not found.' });
    const saved = JSON.parse(log.response_json || '{}');
    const c2b = saved.c2bId ? db.prepare('SELECT allocation_status FROM mpesa_c2b_transactions WHERE id=?').get(saved.c2bId) : undefined;
    res.json({ code: log.query_ref, message: saved.reason || '',
      outcome: log.status === 'PENDING_CALLBACK' ? 'ASKED' : c2b ? (c2b.allocation_status === 'ALLOCATED' ? 'MATCHED' : 'WAITING') : 'NOT_FOUND' });
  }
);

mpesaRouter.post(
  '/reconcile/auto',
  requirePortal('ADMIN'),
  requireSubmodule('payments:reconciliations'),
  requireCapability('canResolve'),
  (req, res) => {
    const db = getDb();
    try {
      const out = runMpesaAutoReconciliation(db, req.auth!.userId, req.auth!.role);
      res.json(out);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Auto-reconciliation failed' });
    }
  }
);
