import { typedAccount } from './mpesaNotifications.js';
import {queueHeldSalaryNotice,queueNotice} from './paymentNotices.js';
import {releasePayrollBatch,processEmployerSalaryAdvanceRemittance,recoveryBalance,payrollReservation} from './payrollEngine.js';
import {planPayment,postPlan} from './loanAccounts.js';
import { applyFacilityPayment, applyInvoicePayment, invoicePaymentError, receiptAllocation } from './invoiceSettlement.js';
import type { DatabaseSync } from 'node:sqlite';
import { settleSalaryAdvance } from './salaryAdvance.js';
import { allowsDemoData, isIsolatedDatabase, newId, runInTx } from '../db/index.js';
import { postJournal } from './ledgerEngine.js';
import { kesToCents, nowNairobiISO, todayNairobiISO } from './money.js';
import {
  applyStkPushCallback,
  generateMpesaReceiptCode,
  normalizeKenyanMsisdn,
  resolveDarajaConfig,
  sharedDarajaConfig,
  type StkPushRecord,
} from './mpesaStk.js';

export interface ExtendedDarajaConfig {
  env: 'production' | 'sandbox';
  baseUrl: string;
  shortcode: string;
  b2cShortcode: string;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  initiatorName: string;
  securityCredential: string;
  nominatedNumber: string;
  callbackBaseUrl: string;
  webhookSecret: string;
  isOauthReady: boolean;
  isStkLiveConfigured: boolean;
  isB2cLiveConfigured: boolean;
  isC2bLiveConfigured: boolean;
  isPullLiveConfigured: boolean;
  callbacks: {
    stkCallback: string;
    c2bValidation: string;
    c2bConfirmation: string;
    b2cResult: string;
    b2cTimeout: string;
    txStatusResult: string;
    txStatusTimeout: string;
    pullCallback: string;
  };
}

function readConfigMap(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare(`SELECT key, value FROM config_register`).all() as Array<{ key: string; value: string }>;
  const map = new Map<string, string>();
  for (const r of rows) map.set(r.key, r.value);
  return map;
}

function cleanSecret(val: string | undefined): string {
  const s = (val || '').trim();
  if (!s || s.includes('••••') || s === '***MASKED***') return '';
  return s;
}

function formatDarajaTimestamp(d = new Date()): string {
  const nairobi = new Date(d.getTime() + 3 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${nairobi.getUTCFullYear()}${pad(nairobi.getUTCMonth() + 1)}${pad(nairobi.getUTCDate())}${pad(
    nairobi.getUTCHours()
  )}${pad(nairobi.getUTCMinutes())}${pad(nairobi.getUTCSeconds())}`;
}

function withToken(url: string, webhookSecret: string): string {
  if (!webhookSecret) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(webhookSecret)}`;
}

export function resolveExtendedDarajaConfig(db: DatabaseSync): ExtendedDarajaConfig {
  const stkCfg = sharedDarajaConfig(db);
  const cfg = readConfigMap(db);
  const env = (process.env.DARAJA_ENV || cfg.get('CONST_DARAJA_ENV') || 'sandbox').toLowerCase() === 'production'
    ? 'production'
    : 'sandbox';
  const baseUrl = env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
  const explicitShortcode = (process.env.DARAJA_B2C_SHORTCODE || cfg.get('CONST_DARAJA_B2C_SHORTCODE') || '').trim();
  const b2cShortcode = explicitShortcode || (env === 'sandbox' ? stkCfg.shortcode : '');
  const initiatorName = (process.env.DARAJA_INITIATOR_NAME || cfg.get('CONST_DARAJA_INITIATOR_NAME') || '').trim();
  const securityCredential = cleanSecret(
    process.env.DARAJA_SECURITY_CREDENTIAL || cfg.get('CONST_DARAJA_SECURITY_CREDENTIAL')
  );
  const nominatedNumber = (
    process.env.DARAJA_PULL_NOMINATED_NUMBER ||
    cfg.get('CONST_DARAJA_PULL_NOMINATED_NUMBER') ||
    ''
  ).trim();
  const callbackBaseUrl = (
    process.env.DARAJA_CALLBACK_BASE_URL ||
    cfg.get('CONST_DARAJA_CALLBACK_BASE_URL') ||
    'https://app.mkash.co.ke/api/mpesa'
  )
    .trim()
    .replace(/\/+$/, '');
  const webhookSecret = cleanSecret(process.env.DARAJA_WEBHOOK_SECRET || cfg.get('CONST_DARAJA_WEBHOOK_SECRET'));

  const isOauthReady = Boolean(stkCfg.consumerKey && stkCfg.consumerSecret);
  const isB2cLiveConfigured = Boolean(
    isOauthReady && /^\d{5,9}$/.test(b2cShortcode) && initiatorName && securityCredential && callbackBaseUrl
      && (env !== 'production' || (webhookSecret && callbackBaseUrl.startsWith('https://')))
  );
  // Daraja rejects the word MPESA anywhere in a registered C2B URL.
  const paybillBase = callbackBaseUrl.replace(/\/mpesa$/i, '/paybill');
  const isC2bLiveConfigured = Boolean(isOauthReady && stkCfg.shortcode && callbackBaseUrl);
  const isPullLiveConfigured = Boolean(isOauthReady && stkCfg.shortcode && nominatedNumber && callbackBaseUrl);

  return {
    env,
    baseUrl,
    shortcode: stkCfg.shortcode,
    b2cShortcode,
    consumerKey: stkCfg.consumerKey,
    consumerSecret: stkCfg.consumerSecret,
    passkey: stkCfg.passkey,
    initiatorName,
    securityCredential,
    nominatedNumber,
    callbackBaseUrl,
    webhookSecret,
    isOauthReady,
    isStkLiveConfigured: stkCfg.isLiveConfigured,
    isB2cLiveConfigured,
    isC2bLiveConfigured,
    isPullLiveConfigured,
    callbacks: {
      stkCallback: `${callbackBaseUrl}/stk/callback`,
      c2bValidation: `${paybillBase}/c2b/validation`,
      c2bConfirmation: `${paybillBase}/c2b/confirmation`,
      b2cResult: `${callbackBaseUrl}/b2c/result`,
      b2cTimeout: `${callbackBaseUrl}/b2c/timeout`,
      txStatusResult: `${callbackBaseUrl}/tx-status/result`,
      txStatusTimeout: `${callbackBaseUrl}/tx-status/timeout`,
      pullCallback: `${callbackBaseUrl}/pull/callback`,
    },
  };
}

export async function fetchDarajaAccessToken(cfg: ExtendedDarajaConfig): Promise<string> {
  if (!cfg.isOauthReady) {
    throw new Error('Safaricom Daraja Consumer Key and Consumer Secret are not configured.');
  }
  const basicAuth = Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString('base64');
  const authRes = await fetch(`${cfg.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${basicAuth}` },
  });
  if (!authRes.ok) {
    throw new Error(`Safaricom Daraja OAuth failed (${authRes.status})`);
  }
  const authJson = (await authRes.json()) as { access_token?: string };
  if (!authJson.access_token) {
    throw new Error('Safaricom Daraja OAuth response missing access_token.');
  }
  return authJson.access_token;
}

/** Keep payout credentials independent of collection, STK and transaction-query settings. */
export function resolveB2cConfig(db: DatabaseSync): ExtendedDarajaConfig {
  const shared = resolveExtendedDarajaConfig(db);
  const mode = process.env.DARAJA_B2C_ENV;
  if (!mode) return shared;
  const production = mode === 'production';
  const consumerKey = cleanSecret(process.env.DARAJA_B2C_CONSUMER_KEY);
  const consumerSecret = cleanSecret(process.env.DARAJA_B2C_CONSUMER_SECRET);
  const securityCredential = cleanSecret(process.env.DARAJA_B2C_SECURITY_CREDENTIAL);
  const initiatorName = (process.env.DARAJA_B2C_INITIATOR_NAME || '').trim();
  const b2cShortcode = (process.env.DARAJA_B2C_SHORTCODE || '').trim();
  const webhookSecret = cleanSecret(process.env.DARAJA_B2C_WEBHOOK_SECRET);
  const isOauthReady = Boolean(consumerKey && consumerSecret);
  return {...shared, env:production ? 'production' : 'sandbox',
    baseUrl:production ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke',
    consumerKey,consumerSecret,isOauthReady,initiatorName,b2cShortcode,webhookSecret,securityCredential,
    isB2cLiveConfigured:Boolean((production || mode === 'sandbox') && isOauthReady && /^\d{5,9}$/.test(b2cShortcode)
      && initiatorName && securityCredential && webhookSecret && shared.callbackBaseUrl.startsWith('https://'))};
}

/** The same shape for M-Pesa prompts, whose keys and callback code may differ from the other collection calls. */
export function resolveStkConfig(db: DatabaseSync): ExtendedDarajaConfig {
  const stk = resolveDarajaConfig(db);
  return { ...resolveExtendedDarajaConfig(db), env: stk.baseUrl === 'https://api.safaricom.co.ke' ? 'production' : 'sandbox', baseUrl: stk.baseUrl,
    consumerKey: stk.consumerKey, consumerSecret: stk.consumerSecret, passkey: stk.passkey, webhookSecret: stk.webhookSecret,
    isOauthReady: Boolean(stk.consumerKey && stk.consumerSecret), isStkLiveConfigured: stk.isLiveConfigured };
}

// Sharing a shortcode does not grant STK, status or pull access.
export function resolveC2bConfig(db: DatabaseSync): ExtendedDarajaConfig {
  const shared = resolveExtendedDarajaConfig(db);
  if (process.env.DARAJA_C2B_USE_B2C_OAUTH!=='true') return shared;
  const payout = resolveB2cConfig(db);
  const webhookSecret = cleanSecret(process.env.DARAJA_C2B_WEBHOOK_SECRET);
  const enabled = payout.env==='production' && payout.isOauthReady && shared.shortcode===payout.b2cShortcode &&
    /^\d{5,9}$/.test(shared.shortcode) && webhookSecret.length>=32 &&
    shared.callbackBaseUrl==='https://app.mkash.co.ke/api/mpesa';
  return {...shared, env:'production',baseUrl:payout.baseUrl,consumerKey:payout.consumerKey,
    consumerSecret:payout.consumerSecret,webhookSecret,isOauthReady:enabled,isC2bLiveConfigured:enabled};
}

/**
 * Checking a payment code needs its own Safaricom permission, so the payout credentials are reused only when
 * DARAJA_STATUS_USE_B2C is switched on and payouts and collections share one shortcode.
 */
export function resolveStatusConfig(db: DatabaseSync): ExtendedDarajaConfig {
  const shared = resolveExtendedDarajaConfig(db);
  if (process.env.DARAJA_STATUS_USE_B2C !== 'true') return shared;
  const payout = resolveB2cConfig(db);
  const enabled = payout.env === 'production' && payout.isB2cLiveConfigured && shared.shortcode === payout.b2cShortcode;
  return { ...payout, isB2cLiveConfigured: enabled };
}

function nextUniqueReceiptNo(db: DatabaseSync, dateStr = todayNairobiISO()): string {
  const year = dateStr.slice(0, 4) || '2026';
  let seq = (db.prepare(`SELECT COUNT(*) AS cnt FROM payment_receipts`).get() as { cnt: number }).cnt + 1;
  while (db.prepare(`SELECT 1 FROM payment_receipts WHERE receipt_no = ?`).get(`RCP-${year}-${String(seq).padStart(4, '0')}`)) {
    seq += 1;
  }
  return `RCP-${year}-${String(seq).padStart(4, '0')}`;
}

function getReceivableAccountForFacility(fac: { product_family: string; obligor_type: string }): string {
  if (fac.product_family === 'PAYROLL_FINANCING') return '1220';
  if (fac.product_family === 'DIGITAL_INFRASTRUCTURE') return '1240';
  return fac.obligor_type === 'INDIVIDUAL' ? '1250' : '1230';
}

function insertAudit(
  db: DatabaseSync,
  params: {
    corr: string;
    actorId: string;
    actorRole: string;
    portal?: string;
    smeId?: string | null;
    action: string;
    entityType: string;
    entityId: string;
    before?: unknown;
    after?: unknown;
    reason: string;
  }
) {
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    params.corr,
    params.actorId,
    params.actorRole,
    params.portal || 'ADMIN',
    params.smeId ?? null,
    params.action,
    params.entityType,
    params.entityId,
    params.before ? JSON.stringify(params.before) : null,
    params.after ? JSON.stringify(params.after) : null,
    params.reason,
    nowNairobiISO()
  );
}

// ===========================================================================
// 1. STK PUSH STATUS QUERY (/mpesa/stkpushquery/v1/query)
// ===========================================================================
export async function queryDarajaStkStatus(
  db: DatabaseSync,
  stkId: string,
  actorUserId: string
): Promise<{
  stkRequest: StkPushRecord;
  queriedLive: boolean;
  settledNow: boolean;
  queryMessage: string;
}> {
  const row = db.prepare(`SELECT * FROM mpesa_stk_requests WHERE id = ?`).get(stkId) as unknown as
    | StkPushRecord
    | undefined;
  if (!row) {
    const err = new Error('STK Push request not found.') as Error & { statusCode?: number };
    err.statusCode = 404;
    throw err;
  }
  if (row.status !== 'PENDING') {
    return {
      stkRequest: row,
      queriedLive: false,
      settledNow: false,
      queryMessage: `STK request is already finalized (${row.status}).`,
    };
  }

  const cfg = resolveStkConfig(db);
  if (row.daraja_mode !== 'LIVE_DARAJA' || !cfg.isStkLiveConfigured) {
    return {
      stkRequest: row,
      queriedLive: false,
      settledNow: false,
      queryMessage:
        'Sandbox mode: awaiting STK confirmation or use sandbox simulation / callback webhook.',
    };
  }

  const token = await fetchDarajaAccessToken(cfg);
  const timestamp = formatDarajaTimestamp();
  const password = Buffer.from(`${cfg.shortcode}${cfg.passkey}${timestamp}`).toString('base64');

  const qRes = await fetch(`${cfg.baseUrl}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: cfg.shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: row.checkout_request_id,
    }),
  });
  const qJson = (await qRes.json()) as {
    ResultCode?: string | number;
    ResultDesc?: string;
    errorMessage?: string;
  };
  if (!qRes.ok && qJson.ResultCode === undefined) {
    throw new Error(qJson.errorMessage || `Daraja STK Query failed (${qRes.status})`);
  }

  const resultCode = qJson.ResultCode !== undefined ? Number(qJson.ResultCode) : NaN;
  const resultDesc = String(qJson.ResultDesc || 'Queried from Safaricom Daraja');
  if (Number.isNaN(resultCode) || resultCode === 4999) {
    return {
      stkRequest: row,
      queriedLive: true,
      settledNow: false,
      queryMessage: resultDesc || 'Transaction still processing on subscriber handset.',
    };
  }

  if (resultCode === 0) return { stkRequest:row, queriedLive:true, settledNow:false, queryMessage:'Payment accepted. Awaiting the provider callback with receipt and confirmed amount.' };
  const { alreadyProcessed, stkRequest } = applyStkPushCallback(db, {
    checkoutRequestId: row.checkout_request_id,
    resultCode,
    resultDesc,
    actorUserId,
  });

  return {
    stkRequest,
    queriedLive: true,
    settledNow: !alreadyProcessed && stkRequest.status === 'COMPLETED',
    queryMessage: resultDesc,
  };
}

// ===========================================================================
// 2. B2C DISBURSEMENT (/mpesa/b2c/v3/paymentrequest + Result/Timeout)
// ===========================================================================
export interface B2cRecord {
  id: string;
  conversation_id: string;
  originator_conversation_id: string;
  command_id: 'BusinessPayment' | 'SalaryPayment' | 'PromotionPayment';
  phone_msisdn: string;
  amount_cents: number;
  source_type: string;
  source_id: string | null;
  instruction_id: string | null;
  remarks: string | null;
  occasion: string | null;
  daraja_mode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED';
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'TIMEOUT';
  result_code: number | null;
  result_desc: string | null;
  mpesa_receipt_no: string | null;
  recipient_name: string | null;
  utility_balance_cents: number | null;
  working_balance_cents: number | null;
  initiated_by: string;
  created_at: string;
  completed_at: string | null;
}

function checkTestExpense(db: DatabaseSync) {
  const account = db.prepare("SELECT 1 FROM ledger_accounts WHERE code='5050' AND name='M-Pesa B2C Test Expense' AND account_type='EXPENSE' AND normal_balance='DEBIT'").get();
  if (!account) throw new Error('Check B2C test expense account 5050 before sending.');
  if (db.prepare("SELECT 1 FROM accounting_periods WHERE period_key=? AND status='CLOSED'").get(todayNairobiISO().slice(0,7))) {
    throw new Error('Cannot post a B2C test in a closed accounting period.');
  }
}

export async function initiateB2cDisbursement(db:DatabaseSync,params:Parameters<typeof reserveB2c>[1]) {
  if(params.sourceType?.trim()==='PAYROLL_LINE')throw Error('Use the payroll approval workflow.');
  return reserveB2c(db,params)();
}

// Reserve all lines synchronously. Only submit to Safaricom after the approval transaction commits.
export function reserveB2c(
  db: DatabaseSync,
  params: {
    phone: string;
    amountKes: number;
    recipientName: string;
    commandId?: 'BusinessPayment' | 'SalaryPayment' | 'PromotionPayment';
    remarks?: string;
    occasion?: string;
    sourceType?: string;
    sourceId?: string | null;
    actorUserId: string;
    actorRole: string;
    requestId?: string;
  }
): ()=>Promise<{ transaction: B2cRecord; responseMessage: string }> {
  const msisdn = normalizeKenyanMsisdn(params.phone);
  if (!msisdn) {
    throw new Error('Enter a valid Kenyan M-Pesa phone number (e.g., 0712345678 or +254712345678).');
  }
  const amountKes = Number(params.amountKes);
  if (!Number.isSafeInteger(amountKes) || amountKes < 10) {
    throw new Error('M-Pesa B2C amount must be a whole number of shillings of at least KES 10.');
  }
  const commandId = params.commandId || 'BusinessPayment';
  if (!['BusinessPayment', 'SalaryPayment', 'PromotionPayment'].includes(commandId)) {
    throw new Error(`Invalid B2C commandId: ${commandId}`);
  }
  const recipientName = String(params.recipientName || '').trim();
  if (!recipientName) {
    throw new Error('recipientName is required for M-Pesa B2C disbursement.');
  }

  // A rehearsal can exercise the same instruction and callback logic without resolving any credentials.
  const cfg = isIsolatedDatabase(db) || (params.sourceType==='PAYROLL_LINE'&&allowsDemoData(db)) ? null : resolveB2cConfig(db);
  const amountCents = kesToCents(amountKes);
  if (cfg && (cfg.env === 'production' || process.env.NODE_ENV === 'production') && (cfg.env !== 'production' || !cfg.isB2cLiveConfigured)) {
    throw new Error('Production B2C requires a dedicated payout shortcode, OAuth credentials, an initiator, an encrypted security credential and a protected HTTPS callback.');
  }
  const remarks = (params.remarks || `MKASH B2C payout to ${recipientName}`).slice(0, 100);
  const occasion = (params.occasion || params.sourceType || 'DISBURSEMENT').slice(0, 100);
  const now = nowNairobiISO();

  let darajaMode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED' = 'SANDBOX_SIMULATED';
  let originatorConversationId = `ORIG_B2C_${newId('b2c').toUpperCase()}`;
  let conversationId = `AG_B2C_${Date.now().toString(36).toUpperCase()}_${newId('cv').slice(-5).toUpperCase()}`;
  let responseMessage = 'Sandbox B2C disbursement queued — await result webhook or simulate completion.';

  if (cfg?.isB2cLiveConfigured) {
    if (!params.requestId || !/^[a-f0-9-]{36}$/i.test(params.requestId)) throw new Error('A payout request ID is required.');
    originatorConversationId = params.requestId;
    const prior = db.prepare('SELECT * FROM mpesa_b2c_transactions WHERE originator_conversation_id=?').get(originatorConversationId) as unknown as B2cRecord | undefined;
    if (prior) {
      if (prior.initiated_by !== params.actorUserId || prior.phone_msisdn !== msisdn || prior.amount_cents !== amountCents || prior.command_id !== commandId ||
          prior.source_type !== (params.sourceType || 'DIRECT_DISBURSEMENT') || (params.sourceId && prior.source_id!==params.sourceId))
        throw new Error('Payout request ID already used for different details.');
      return async()=>({transaction:prior,responseMessage:'Existing payout request. Check its status before taking further action.'});
    }
    conversationId = originatorConversationId;
    darajaMode = 'LIVE_DARAJA';
    responseMessage = 'Submission awaiting provider acknowledgement.';
  }

  const b2cId = newId('b2c');
  const sourceType = (params.sourceType || 'DIRECT_DISBURSEMENT').trim();
  // Only an already confirmed, single-use handset request can use this separate route.
  const handset=sourceType==='SALARY_ADVANCE' && params.sourceId && params.requestId &&
    db.prepare(`SELECT p.staff_user_id FROM ussd_salary_dispatches d
      JOIN ussd_permitted_sources p ON p.id=d.snapshot_id AND p.expires_on>=? AND p.shortcode=?
      JOIN salary_advances a ON a.id=d.advance_id AND a.snapshot_id=d.snapshot_id AND a.channel='USSD'
      JOIN ussd_advance_quotes q ON q.id=d.quote_id AND q.advance_id=a.id AND q.snapshot_id=d.snapshot_id
        AND q.amount_cents=a.requested_amount_cents
      JOIN audit_events terms ON terms.id=p.event_id AND q.fee_bps=json_extract(terms.after_json,'$.feeBps')
      WHERE d.request_id=? AND d.advance_id=? AND p.staff_user_id=? AND a.net_payout_cents=?
        AND EXISTS (SELECT 1 FROM json_each(terms.after_json,'$.tiers') t WHERE t.type='integer' AND t.value*100=a.requested_amount_cents)
        AND abs(a.processing_fee_cents*10000-a.requested_amount_cents*q.fee_bps)<=5000 AND
         (SELECT SUM(requested_amount_cents) FROM salary_advances WHERE snapshot_id=p.id AND status<>'FAILED')<=p.max_cents`)
      .get(todayNairobiISO(),cfg?.b2cShortcode||'',params.requestId,params.sourceId,params.actorUserId,amountCents);
  if(handset && (process.env.MKASH_USSD_B2C_PERMITS!=='true'||cfg?.env!=='production'||!cfg.isB2cLiveConfigured))
    throw Error('Handset payouts are paused.');
  if (!handset && sourceType==='SALARY_ADVANCE' && cfg?.env==='production' && process.env.DARAJA_SALARY_B2C_ENABLED!=='true') {
    throw new Error('Live salary payouts are paused.');
  }
  // A payout with no originating loan, advance or payroll record has no approval behind it; real databases need it switched on explicitly.
  if (sourceType === 'DIRECT_DISBURSEMENT' && !allowsDemoData(db) && process.env.DARAJA_DIRECT_B2C_ENABLED !== 'true') {
    throw new Error('Direct M-Pesa payouts are switched off. Pay through the loan, salary advance or payroll workflow.');
  }
  if (sourceType === 'B2C_TEST_EXPENSE') {
    if (commandId !== 'BusinessPayment' || params.sourceId) throw new Error('Test expenses require an independent BusinessPayment.');
    const configured = Number((db.prepare("SELECT value FROM config_register WHERE key='B2C_TEST_MAX_KES'").get() as { value?: string } | undefined)?.value);
    const maxKes = Number.isFinite(configured) && configured > 0 ? configured : 500;
    if (amountCents > maxKes * 100) throw new Error(`A B2C test payment can be at most KES ${maxKes}.`);
    checkTestExpense(db);
  }
  const sourceId = params.sourceId || b2cId;
  let instrId = newId('pay');

  runInTx(db, () => {
    if (sourceType === 'SALARY_ADVANCE') {
      const queued = db.prepare(`SELECT p.id,p.account_ref,p.counterparty_name,p.amount_cents
        FROM payment_instructions p JOIN salary_advances a ON a.id=p.source_id
        JOIN sme_employees e ON e.id=a.employee_id AND e.sme_id=a.sme_id
        JOIN smes s ON s.id=a.sme_id
        JOIN net_salary_snapshots n ON n.id=a.snapshot_id AND n.employee_id=e.id AND n.sme_id=s.id
        JOIN employee_roster_periods r ON r.id=n.roster_period_id AND r.sme_id=s.id AND r.period_label=n.period_label
        WHERE a.id=? AND a.status='REQUESTED' AND a.auto_approved=1 AND p.source_type='SALARY_ADVANCE'
          AND e.status='ACTIVE' AND e.pre_approved_salary_advance=1 AND s.status='ACTIVE' AND s.salary_advance_enabled=1
          AND r.status='CONFIRMED' AND n.employee_status='ACTIVE'
          AND p.direction='OUTBOUND' AND p.channel='MPESA_B2C' AND p.status='QUEUED'
          AND p.amount_cents=a.net_payout_cents AND a.requested_amount_cents=a.processing_fee_cents+a.net_payout_cents
          AND e.payout_channel='MPESA' AND e.payout_account=p.account_ref AND a.payout_destination='MPESA:'||p.account_ref
          AND NOT EXISTS(SELECT 1 FROM mpesa_b2c_transactions t WHERE t.source_type=p.source_type AND t.source_id=a.id)`).all(sourceId);
      if (queued.length!==1 || queued[0].amount_cents!==amountCents || queued[0].counterparty_name!==recipientName ||
          normalizeKenyanMsisdn(String(queued[0].account_ref))!==msisdn || commandId!==(handset?'BusinessPayment':'SalaryPayment')) {
        throw new Error('No matching approved, unpaid salary advance. Check the original instruction and roster.');
      }
      instrId = String(queued[0].id);
      db.prepare("UPDATE payment_instructions SET status='SUBMITTED',provider_ref=?,updated_at=? WHERE id=?")
        .run(conversationId,now,instrId);
    } else db.prepare(
      `INSERT INTO payment_instructions (
        id, idempotency_key, direction, channel, source_type, source_id, counterparty_name, account_ref,
        amount_cents, provider_ref, status, created_by, created_at, updated_at
      ) VALUES (?, ?, 'OUTBOUND', 'MPESA_B2C', ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?, ?)`
    ).run(
      instrId,
      `b2c_${originatorConversationId}`,
      sourceType,
      sourceId,
      recipientName,
      `+${msisdn}`,
      amountCents,
      conversationId,
      params.actorUserId,
      now,
      now
    );

    db.prepare(
      `INSERT INTO mpesa_b2c_transactions (
        id, conversation_id, originator_conversation_id, command_id, phone_msisdn, amount_cents,
        source_type, source_id, instruction_id, remarks, occasion, daraja_mode, status,
        result_desc, recipient_name, initiated_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`
    ).run(
      b2cId,
      conversationId,
      originatorConversationId,
      commandId,
      msisdn,
      amountCents,
      sourceType,
      sourceId,
      instrId,
      remarks,
      occasion,
      darajaMode,
      responseMessage,
      recipientName,
      params.actorUserId,
      now
    );

    insertAudit(db, {
      corr: b2cId,
      actorId: params.actorUserId,
      actorRole: params.actorRole,
      action: 'MPESA_B2C_INITIATED',
      entityType: 'MPESA_B2C',
      entityId: b2cId,
      after: { conversationId, msisdn, amountKes, commandId, darajaMode },
      reason: `Initiated M-Pesa B2C payout of KES ${amountKes} to +${msisdn}`,
    });
  });

  let started=false;
  return async()=>{
  if(started || !db.prepare("SELECT 1 FROM mpesa_b2c_transactions WHERE id=? AND status='PENDING'").get(b2cId))
    throw Error('Payout reservation is unavailable.');
  started=true;
  if (cfg?.isB2cLiveConfigured) {
    try {
    const token = await fetchDarajaAccessToken(cfg);
    const b2cRes = await fetch(`${cfg.baseUrl}/mpesa/b2c/v3/paymentrequest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        OriginatorConversationID: originatorConversationId,
        InitiatorName: cfg.initiatorName,
        SecurityCredential: cfg.securityCredential,
        CommandID: commandId,
        Amount: amountKes,
        PartyA: cfg.b2cShortcode,
        PartyB: msisdn,
        Remarks: remarks,
        QueueTimeOutURL: withToken(cfg.callbacks.b2cTimeout, cfg.webhookSecret),
        ResultURL: withToken(cfg.callbacks.b2cResult, cfg.webhookSecret),
        Occasion: occasion,
      }),
    });
    const b2cJson = (await b2cRes.json()) as {
      ConversationID?: string;
      OriginatorConversationID?: string;
      ResponseCode?: string;
      ResponseDescription?: string;
      errorMessage?: string;
    };
    if (!b2cRes.ok || b2cJson.ResponseCode !== '0' || !b2cJson.ConversationID) {
      throw new Error(b2cJson.errorMessage || b2cJson.ResponseDescription || `Daraja B2C error (${b2cRes.status})`);
    }

    conversationId = b2cJson.ConversationID;
    if (b2cJson.OriginatorConversationID && b2cJson.OriginatorConversationID !== originatorConversationId) throw new Error('Provider returned a different originator reference.');
    responseMessage = b2cJson.ResponseDescription || 'Accept the service request successfully.';
    runInTx(db,()=> {
      db.prepare("UPDATE mpesa_b2c_transactions SET conversation_id=?,result_desc=CASE WHEN status='PENDING' THEN ? ELSE result_desc END WHERE id=?").run(conversationId,responseMessage,b2cId);
      db.prepare("UPDATE payment_instructions SET provider_ref=? WHERE id=? AND status='SUBMITTED'").run(conversationId,instrId);
    });
    } catch {
      responseMessage = 'Provider acknowledgement unavailable. Reconcile this reference before retrying.';
      db.prepare("UPDATE mpesa_b2c_transactions SET result_desc=? WHERE id=? AND status='PENDING'").run(responseMessage,b2cId);
    }
  }

  const transaction = db.prepare(`SELECT * FROM mpesa_b2c_transactions WHERE id = ?`).get(b2cId) as unknown as B2cRecord;
  return { transaction, responseMessage };
  };
}

export function applyB2cCallback(
  db: DatabaseSync,
  params: {
    conversationId?: string;
    originatorConversationId?: string;
    resultCode: number;
    resultDesc: string;
    mpesaReceiptNo?: string;
    amountKes?: number;
    utilityBalanceKes?: number;
    workingBalanceKes?: number;
    recipient?:string;
    timedOut?: boolean;
    actorUserId?: string;
  }
): { alreadyProcessed: boolean; transaction: B2cRecord } {
  return runInTx(db, () => {
    let row = (
      params.conversationId
        ? db.prepare(`SELECT * FROM mpesa_b2c_transactions WHERE conversation_id = ?`).get(params.conversationId)
        : db
            .prepare(`SELECT * FROM mpesa_b2c_transactions WHERE originator_conversation_id = ?`)
            .get(params.originatorConversationId || '')
    ) as unknown as B2cRecord | undefined;

    if (!row && params.originatorConversationId && params.conversationId) {
      row = db.prepare("SELECT * FROM mpesa_b2c_transactions WHERE originator_conversation_id=? AND conversation_id=originator_conversation_id AND daraja_mode='LIVE_DARAJA'").get(params.originatorConversationId) as unknown as B2cRecord | undefined;
      if (row) db.prepare('UPDATE mpesa_b2c_transactions SET conversation_id=? WHERE id=?').run(params.conversationId,row.id);
    }
    if (!row) {
      const err = new Error('M-Pesa B2C transaction not found for callback.') as Error & { statusCode?: number };
      err.statusCode = 404;
      throw err;
    }

    if (params.originatorConversationId && params.originatorConversationId !== row.originator_conversation_id) throw new Error('B2C originator reference mismatch.');
    if(row.source_type==='PAYROLL_LINE' && !params.timedOut && (!params.originatorConversationId || !params.conversationId))
      throw Error('Both payroll payout references are required.');
    if (row.status !== 'PENDING' && !(row.status === 'TIMEOUT' && !params.timedOut)) {
      return { alreadyProcessed: true, transaction: row };
    }

    const now = nowNairobiISO();
    const actor = params.actorUserId || row.initiated_by;

    if (params.timedOut) {
      db.prepare(
        `UPDATE mpesa_b2c_transactions
         SET status = 'TIMEOUT', result_code = ?, result_desc = ?, completed_at = ?
         WHERE id = ?`
      ).run(params.resultCode ?? -1, params.resultDesc || 'Daraja B2C Queue Timeout', now, row.id);
      if (row.instruction_id) {
        db.prepare(`UPDATE payment_instructions SET status = 'UNKNOWN', updated_at = ? WHERE id = ?`).run(
          now,
          row.instruction_id
        );
      }
      insertAudit(db, {
        corr: row.id,
        actorId: actor,
        actorRole: 'SYSTEM',
        action: 'MPESA_B2C_TIMEOUT',
        entityType: 'MPESA_B2C',
        entityId: row.id,
        after: { conversationId: row.conversation_id },
        reason: params.resultDesc || 'Daraja B2C Queue Timeout',
      });
      const updated = db.prepare(`SELECT * FROM mpesa_b2c_transactions WHERE id = ?`).get(row.id) as unknown as B2cRecord;
      return { alreadyProcessed: false, transaction: updated };
    }

    if (params.resultCode !== 0) {
      db.prepare(
        `UPDATE mpesa_b2c_transactions
         SET status = 'FAILED', result_code = ?, result_desc = ?, completed_at = ?
         WHERE id = ?`
      ).run(params.resultCode, params.resultDesc, now, row.id);
      if (row.instruction_id) {
        db.prepare(`UPDATE payment_instructions SET status = 'FAILED', updated_at = ? WHERE id = ?`).run(
          now,
          row.instruction_id
        );
      }
      if(row.source_type==='PAYROLL_LINE'){
        db.prepare("UPDATE payroll_lines SET payout_status='FAILED',failure_reason=? WHERE id=? AND payout_status<>'PAID'")
          .run('M-Pesa rejected payout ('+params.resultCode+')',row.source_id);
      }
      if (row.source_type==='SALARY_ADVANCE' && row.instruction_id) {
        db.prepare(`UPDATE salary_advances SET status='FAILED' WHERE id=? AND status='REQUESTED'
          AND EXISTS (SELECT 1 FROM payment_instructions WHERE id=? AND source_type='SALARY_ADVANCE'
            AND source_id=salary_advances.id AND status='FAILED')`).run(row.source_id,row.instruction_id);
      }
      insertAudit(db, {
        corr: row.id,
        actorId: actor,
        actorRole: 'SYSTEM',
        action: 'MPESA_B2C_FAILED',
        entityType: 'MPESA_B2C',
        entityId: row.id,
        after: { resultCode: params.resultCode, resultDesc: params.resultDesc },
        reason: `M-Pesa B2C failed (${params.resultCode}): ${params.resultDesc}`,
      });
      const updated = db.prepare(`SELECT * FROM mpesa_b2c_transactions WHERE id = ?`).get(row.id) as unknown as B2cRecord;
      return { alreadyProcessed: false, transaction: updated };
    }

    if (row.daraja_mode === 'LIVE_DARAJA' && !params.mpesaReceiptNo?.trim()) throw new Error('A successful live B2C result requires a provider receipt.');
    if (params.amountKes!==undefined && params.amountKes!==row.amount_cents/100) throw new Error('B2C amount mismatch.');
    if (row.daraja_mode==='LIVE_DARAJA' && row.source_type==='SALARY_ADVANCE' &&
        (!params.conversationId || !params.originatorConversationId || params.amountKes===undefined)) {
      throw new Error('Salary payout requires both provider references and the amount.');
    }
    if (row.source_type === 'B2C_TEST_EXPENSE') {
      checkTestExpense(db);
      if (row.daraja_mode === 'LIVE_DARAJA' && (!params.conversationId || !params.originatorConversationId || params.amountKes === undefined)) {
        throw new Error('The B2C test result must include both references and the amount.');
      }
      const instruction = db.prepare(`SELECT account_ref FROM payment_instructions WHERE id=? AND source_type='B2C_TEST_EXPENSE'
        AND source_id=? AND channel='MPESA_B2C' AND direction='OUTBOUND' AND amount_cents=? AND status IN ('SUBMITTED','UNKNOWN')`)
        .get(row.instruction_id,row.id,row.amount_cents);
      if (!instruction || normalizeKenyanMsisdn(String(instruction.account_ref)) !== row.phone_msisdn) {
        throw new Error('No matching B2C test expense instruction.');
      }
      if (db.prepare("SELECT 1 FROM reconciliation_entries WHERE channel='MPESA' AND direction='OUTBOUND' AND statement_ref=? COLLATE NOCASE").get(params.mpesaReceiptNo?.trim() || '')) {
        throw new Error('B2C receipt already present in reconciliation. Review before posting.');
      }
    }
    const receiptCode = (params.mpesaReceiptNo?.trim() || generateMpesaReceiptCode()).toUpperCase();
    const utilCents = params.utilityBalanceKes !== undefined ? kesToCents(params.utilityBalanceKes) : null;
    const workCents = params.workingBalanceKes !== undefined ? kesToCents(params.workingBalanceKes) : null;

    db.prepare(
      `UPDATE mpesa_b2c_transactions
       SET status = 'COMPLETED', result_code = 0, result_desc = ?, mpesa_receipt_no = ?,
           utility_balance_cents = ?, working_balance_cents = ?, completed_at = ?
       WHERE id = ?`
    ).run(params.resultDesc, receiptCode, utilCents, workCents, now, row.id);

    if (db.prepare("SELECT 1 FROM mpesa_b2c_transactions WHERE mpesa_receipt_no=? COLLATE NOCASE AND id<>?").get(receiptCode,row.id)) {
      throw new Error('Provider receipt already used for another payout.');
    }
    if(row.source_type==='PAYROLL_LINE') {
      const line=db.prepare(`SELECT l.* FROM payroll_lines l JOIN payment_instructions p ON p.source_id=l.id
        WHERE p.id=? AND p.direction='OUTBOUND' AND p.source_type='PAYROLL_LINE' AND p.channel='MPESA_B2C'
        AND p.amount_cents=l.net_payout_cents AND p.created_by=? AND l.id=? AND l.payout_channel='MPESA'`)
        .get(row.instruction_id,row.initiated_by,row.source_id);
      const receiver=params.recipient?.split(/\s+-\s+/)[0]?.trim();
      if(!line||!params.mpesaReceiptNo?.trim()||params.amountKes===undefined||line.net_payout_cents!==row.amount_cents||
         normalizeKenyanMsisdn(String(line.payout_account))!==row.phone_msisdn||
         (receiver && /^\+?\d{9,12}$/.test(receiver) && normalizeKenyanMsisdn(receiver)!==row.phone_msisdn))
        throw Error('Invalid M-Pesa payroll receipt, amount or beneficiary.');
      if(db.prepare("SELECT 1 FROM reconciliation_entries WHERE channel='MPESA' AND statement_ref=? COLLATE NOCASE").get(receiptCode))
        throw Error('Receipt already exists. Review the payroll payment.');
      releasePayrollBatch(db,{batchId:String(line.batch_id),siscomApproverUserId:row.initiated_by,
        confirmedB2c:{lineId:String(line.id),instructionId:String(row.instruction_id),receipt:receiptCode}});
      db.prepare(`INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,amount_cents,
        matched_entity_type,matched_entity_id,matched_ref,match_status,notes,reconciled_by,created_at)
        VALUES(?,?,'MPESA','OUTBOUND',?,?,?,'PAYMENT_INSTRUCTION',?,?,'MATCHED',?,'SERVICE:daraja',?)`)
        .run(newId('rec'),receiptCode,todayNairobiISO(),line.payout_account,row.amount_cents,row.instruction_id,receiptCode,'Payroll B2C '+row.id,now);
    } else if (row.source_type==='SALARY_ADVANCE') {
      const instruction = db.prepare(`SELECT * FROM payment_instructions WHERE id=? AND source_type='SALARY_ADVANCE'
        AND source_id=? AND channel='MPESA_B2C' AND status IN ('SUBMITTED','UNKNOWN')`).get(row.instruction_id,row.source_id);
      if (!instruction || instruction.amount_cents!==row.amount_cents ||
          normalizeKenyanMsisdn(String(instruction.account_ref))!==row.phone_msisdn) {
        throw new Error('Salary advance instruction does not match this payout.');
      }
      const existing = db.prepare("SELECT 1 FROM reconciliation_entries WHERE channel='MPESA' AND direction='OUTBOUND' AND statement_ref=? COLLATE NOCASE").get(receiptCode);
      if (!existing) {
        db.prepare(`INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,
          amount_cents,match_status,notes,created_at) VALUES (?,?,'MPESA','OUTBOUND',?,?,?,'UNMATCHED',?,?)`)
          .run(newId('rec'),receiptCode,todayNairobiISO(),instruction.account_ref,row.amount_cents,'B2C callback '+row.id,now);
      }
      settleSalaryAdvance(db,String(row.instruction_id),receiptCode,actor,row.id);
    } else {
      if (row.instruction_id) {
        db.prepare(
          `UPDATE payment_instructions SET status = 'SUCCESS', provider_ref = ?, updated_at = ? WHERE id = ?`
        ).run(receiptCode, now, row.instruction_id);
      }

      // Post balanced GL disbursement unless an upstream source (commission/batch) already posted GL on creation
      if (!['AFFILIATE_COMMISSION', 'AFFILIATE_RETAINER'].includes(row.source_type)) {
        const drAcct = row.source_type === 'B2C_TEST_EXPENSE' ? '5050' : row.source_type === 'STAFF_ADVANCE' ? '1260' : '1230';
        postJournal(db, {
          sourceModule: 'PAYMENTS',
          sourceEventId: `B2C_${row.id}`,
          description: `M-Pesa B2C payout ${receiptCode} to ${row.recipient_name || row.phone_msisdn}`,
          postedBy: actor,
          postingDate: todayNairobiISO(),
          lines: [
            {
              accountCode: drAcct,
              debitCents: row.amount_cents,
              subledgerRef: receiptCode,
              memo: `B2C disbursement (+${row.phone_msisdn})`,
            },
            {
              accountCode: '1020',
              creditCents: row.amount_cents,
              subledgerRef: receiptCode,
              memo: `M-Pesa B2C float outflow (${row.conversation_id})`,
            },
          ],
        });
      }

      db.prepare(
        `INSERT INTO reconciliation_entries (
          id, statement_ref, channel, direction, value_date, counterparty, amount_cents,
          matched_entity_type, matched_entity_id, matched_ref, variance_cents, match_status, notes, reconciled_by, created_at
        ) VALUES (?, ?, 'MPESA', 'OUTBOUND', ?, ?, ?, 'PAYMENT_INSTRUCTION', ?, ?, 0, 'MATCHED', ?, ?, ?)`
      ).run(
        newId('rec'),
        receiptCode,
        todayNairobiISO(),
        row.recipient_name || `+${row.phone_msisdn}`,
        row.amount_cents,
        row.instruction_id || row.id,
        receiptCode,
        `Settled M-Pesa B2C ${row.command_id} (${row.conversation_id})`,
        actor,
        now
      );

    }

    insertAudit(db, {
      corr: row.id,
      actorId: actor,
      actorRole: 'SYSTEM',
      action: 'MPESA_B2C_SETTLED',
      entityType: 'MPESA_B2C',
      entityId: row.id,
      after: { receiptCode, amountKes: row.amount_cents / 100, msisdn: row.phone_msisdn },
      reason: `M-Pesa B2C settled cleanly (${receiptCode})`,
    });

    const updated = db.prepare(`SELECT * FROM mpesa_b2c_transactions WHERE id = ?`).get(row.id) as unknown as B2cRecord;
    return { alreadyProcessed: false, transaction: updated };
  });
}

// ===========================================================================
// 3. C2B PAYBILL (RegisterURL, Validation, Confirmation, Suspense Allocation)
// ===========================================================================
export interface C2bRecord {
  id: string;
  trans_id: string;
  trans_type: string;
  trans_time: string;
  amount_cents: number;
  business_short_code: string;
  bill_ref_number: string;
  invoice_number: string | null;
  org_account_balance: string | null;
  msisdn: string;
  payer_name: string | null;
  source_channel: 'C2B_CALLBACK' | 'PULL_API' | 'TX_STATUS_VERIFY' | 'SANDBOX_SIMULATED';
  allocation_status: 'ALLOCATED' | 'SUSPENSE' | 'UNMATCHED';
  matched_facility_id: string | null;
  receipt_id: string | null;
  reconciliation_id: string | null;
  raw_payload_json: string | null;
  created_at: string;
}

export async function registerDarajaC2bUrls(
  db: DatabaseSync,
  actorUserId: string,
  actorRole: string
): Promise<{ darajaMode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED'; responseDescription: string; validationUrl: string; confirmationUrl: string }> {
  const cfg = resolveC2bConfig(db);
  if (!allowsDemoData(db) && (!cfg.isC2bLiveConfigured || cfg.env!=='production' || !cfg.webhookSecret)) {
    throw new Error('C2B registration requires production credentials and protected callbacks.');
  }
  const {c2bValidation,c2bConfirmation}=cfg.callbacks;
  const validationUrl = withToken(cfg.callbacks.c2bValidation, cfg.webhookSecret);
  const confirmationUrl = withToken(cfg.callbacks.c2bConfirmation, cfg.webhookSecret);

  if (!cfg.isC2bLiveConfigured) {
    insertAudit(db, {
      corr: 'c2b_reg',
      actorId: actorUserId,
      actorRole,
      action: 'MPESA_C2B_URLS_REGISTERED',
      entityType: 'MPESA_C2B',
      entityId: cfg.shortcode,
      after: { mode: 'SANDBOX_SIMULATED', validationUrl, confirmationUrl },
      reason: 'Prepared C2B Paybill validation & confirmation endpoints (sandbox)',
    });
    return {
      darajaMode: 'SANDBOX_SIMULATED',
      responseDescription: 'C2B callback endpoints ready in Sandbox Simulation mode (add Consumer Key & Secret for live Safaricom registration).',
      validationUrl,
      confirmationUrl,
    };
  }

  const token = await fetchDarajaAccessToken(cfg);
  const regRes = await fetch(`${cfg.baseUrl}/mpesa/c2b/v2/registerurl`, {
    redirect:'error',signal:AbortSignal.timeout(15000),
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ShortCode: cfg.shortcode,
      ResponseType: 'Completed',
      ConfirmationURL: confirmationUrl,
      ValidationURL: validationUrl,
    }),
  });
  const regJson = (await regRes.json()) as {
    ResponseDescription?: string;
    ResponseCode?: string;
    errorMessage?: string;
  };
  // Safaricom C2B v2 also returns an eight-digit success code.
  const code=regJson.ResponseCode;
  if (!regRes.ok || ![0,'0','00000000'].includes(code ?? '')) {
    throw new Error('Daraja C2B registration not confirmed (HTTP '+regRes.status+', code '+
      String(regJson.ResponseCode ?? (regJson as {errorCode?:string}).errorCode ?? 'missing').replace(/[^\d.]/g,'').slice(0,20)+').');
  }

  insertAudit(db, {
    corr: 'c2b_reg',
    actorId: actorUserId,
    actorRole,
    action: 'MPESA_C2B_URLS_REGISTERED',
    entityType: 'MPESA_C2B',
    entityId: cfg.shortcode,
    after: { mode: 'LIVE_DARAJA', responseCode:code, validationUrl:c2bValidation, confirmationUrl:c2bConfirmation },
    reason: `Registered C2B v2 URLs with Safaricom for ShortCode ${cfg.shortcode}`,
  });

  return {
    darajaMode: 'LIVE_DARAJA',
    responseDescription: 'Safaricom accepted the C2B URL registration.',
    validationUrl:c2bValidation,
    confirmationUrl:c2bConfirmation,
  };
}

// These are identifiers only. Keep a real cash confirmation in suspense even
// when the provider skipped validation or the payer used an old reference.
export function isInternalReference(db:DatabaseSync,ref:string) {
  return !!db.prepare(`SELECT 1 FROM loan_accounts l LEFT JOIN facilities f ON f.id=l.facility_id
    WHERE l.account_no=? AND (l.advance_id IS NOT NULL OR f.product_family='PAYROLL_FINANCING')`).get(ref);
}
export function validateC2bPayload(
  db: DatabaseSync,
  payload: { TransAmount?: unknown; BusinessShortCode?: unknown; TransID?: unknown; BillRefNumber?:unknown }, confirmation=false
): { ResultCode: string | number; ResultDesc: string } {
  const cfg = resolveC2bConfig(db);
  const amt = Number(payload?.TransAmount || 0);
  if (!Number.isFinite(amt) || amt <= 0 || !Number.isSafeInteger(kesToCents(amt)) || kesToCents(amt)/100!==amt) {
    return { ResultCode: 'C2B00013', ResultDesc: 'Rejected: Invalid Amount' };
  }
  const sc = String(payload?.BusinessShortCode || '').trim();
  if (cfg.env === 'production' && (!sc || sc !== cfg.shortcode)) {
    return { ResultCode: 'C2B00015', ResultDesc: 'Rejected: Invalid Shortcode' };
  }
  if(!confirmation&&isInternalReference(db,typedAccount(payload.BillRefNumber)))
    return {ResultCode:'C2B00012',ResultDesc:'Use the employer salary advance or payroll financing account.'};
  return { ResultCode: 0, ResultDesc: 'Accepted' };
}

function resolveFacilityMatchForC2b(
  db: DatabaseSync,
  params: { billRefNumber: string; invoiceNumber?: string | null; msisdn: string }
): {
  facility: {
    id: string;
    facility_no: string;
    product_family: string;
    obligor_type: string;
    obligor_id: string;
    obligor_name: string;
    outstanding_principal_cents: number;
    status: string;
  } | null;
  invoice: { id: string; invoice_no: string; total_amount_cents: number; paid_amount_cents: number } | null;
} {
  const ref = String(params.billRefNumber || '').trim();
  const invRef = String(params.invoiceNumber || '').trim();

  // 1. Direct match by Invoice Number (either BillRefNumber or InvoiceNumber field)
  for (const candidate of [ref, invRef].filter(Boolean)) {
    const inv = db
      .prepare(
        `SELECT *
         FROM invoices WHERE UPPER(invoice_no) = UPPER(?)`
      )
      .get(candidate) as
      | { id: string; invoice_no: string; facility_id: string; total_amount_cents: number; paid_amount_cents: number }
      | undefined;
    if (inv) {
      const fac = db
        .prepare(`SELECT * FROM facilities WHERE id = ? AND status != 'WRITTEN_OFF'`)
        .get(inv.facility_id) as any;
      if (fac) return { facility: fac, invoice: inv };
    }
  }

  // 2. Direct match by Facility No (e.g. RC-WC-2026-002)
  if (ref) {
    const fac = db
      .prepare(`SELECT * FROM facilities WHERE UPPER(facility_no) = UPPER(?) AND status != 'WRITTEN_OFF'`)
      .get(ref) as any;
    if (fac) return { facility: fac, invoice: null };

    // 3. Match by SME Registration Number if unambiguous single open facility
    const sme = db
      .prepare(`SELECT id FROM smes WHERE UPPER(registration_number) = UPPER(?) OR UPPER(kra_pin) = UPPER(?)`)
      .get(ref, ref) as { id: string } | undefined;
    if (sme) {
      const facList = db
        .prepare(
          `SELECT * FROM facilities WHERE obligor_type = 'SME' AND obligor_id = ? AND status IN ('ACTIVE','OVERDUE','RESTRUCTURED') ORDER BY days_past_due DESC, created_at ASC`
        )
        .all(sme.id) as any[];
      if (facList.length === 1) return { facility: facList[0], invoice: null };
    }

    // 4. Match Individual customer by National ID or Phone
    const ind = db
      .prepare(`SELECT id FROM individual_customers WHERE national_id = ?`)
      .get(ref) as { id: string } | undefined;
    if (ind) {
      const facList = db
        .prepare(
          `SELECT * FROM facilities WHERE obligor_type = 'INDIVIDUAL' AND obligor_id = ? AND status IN ('ACTIVE','OVERDUE','RESTRUCTURED')`
        )
        .all(ind.id) as any[];
      if (facList.length === 1) return { facility: facList[0], invoice: null };
    }
  }

  // 5. Fallback match by last 9 digits of payer MSISDN to an individual borrower's single active facility
  const tail9 = normalizeKenyanMsisdn(params.msisdn)?.slice(-9) || '';
  if ((!ref || ref === 'UNSPECIFIED') && !invRef && tail9.length === 9) {
    const ind = db
      .prepare(`SELECT id FROM individual_customers WHERE REPLACE(phone, '+', '') LIKE ?`)
      .get(`%${tail9}`) as { id: string } | undefined;
    if (ind) {
      const facList = db
        .prepare(
          `SELECT * FROM facilities WHERE obligor_type = 'INDIVIDUAL' AND obligor_id = ? AND status IN ('ACTIVE','OVERDUE','RESTRUCTURED')`
        )
        .all(ind.id) as any[];
      if (facList.length === 1) return { facility: facList[0], invoice: null };
    }
  }

  return { facility: null, invoice: null };
}

function facilityByAccount(db:DatabaseSync,account:string){
  return db.prepare(`SELECT f.* FROM facility_payment_accounts a JOIN facilities f ON a.facility_id=f.id
      WHERE a.account_no=? AND f.product_family IN ('WORKING_CAPITAL','PAYROLL_FINANCING','INDIVIDUAL_LOAN','DIGITAL_INFRASTRUCTURE')
      AND (f.product_family<>'PAYROLL_FINANCING' OR (f.status IN ('ACTIVE','RESTRUCTURED','OVERDUE') AND
        (f.outstanding_principal_cents>0 OR f.accrued_interest_fees_cents>0 OR EXISTS(SELECT 1 FROM invoices i
         WHERE i.facility_id=f.id AND i.status IN ('ISSUED','PARTIALLY_PAID','OVERDUE') AND i.total_amount_cents>i.paid_amount_cents))))
      ORDER BY coalesce((SELECT min(i.due_date) FROM invoices i WHERE i.facility_id=f.id AND i.status IN ('ISSUED','PARTIALLY_PAID','OVERDUE')
        AND i.total_amount_cents>i.paid_amount_cents),f.created_at),f.id LIMIT 1`).get(account) as any;
}

function mayCreditAutomatically(cfg:ExtendedDarajaConfig,shortcode:string,channel:string){
  return cfg.env!=='production'||(cfg.isC2bLiveConfigured&&shortcode===cfg.shortcode&&
    process.env.DARAJA_C2B_AUTO_ALLOCATE!=='false'&&['C2B_CALLBACK','PULL_API','TX_STATUS_VERIFY'].includes(channel));
}

/** Staff checked the code first, then the notification brought the account number: credit that loan if the money still waits. */
function addTypedAccount(db:DatabaseSync,existing:C2bRecord,typed:string,channel:string):C2bRecord {
  return runInTx(db,()=>{
    db.prepare("UPDATE mpesa_c2b_transactions SET bill_ref_number=? WHERE id=? AND bill_ref_number='UNSPECIFIED'").run(typed,existing.id);
    insertAudit(db,{corr:existing.id,actorId:'SYSTEM',actorRole:'SYSTEM',action:'MPESA_C2B_ACCOUNT_ADDED',entityType:'MPESA_C2B',entityId:existing.id,
      before:{billRefNumber:'UNSPECIFIED'},after:{billRefNumber:typed},reason:`Safaricom gave the account number for ${existing.trans_id}`});
    // A match that staff already sent for approval stays with them.
    const asked=db.prepare("SELECT 1 FROM manual_repayments WHERE status='PENDING' AND reference=?").get(existing.trans_id);
    const loan=facilityByAccount(db,typedAccount(typed));
    if(existing.allocation_status==='SUSPENSE'&&!asked&&loan&&mayCreditAutomatically(resolveC2bConfig(db),existing.business_short_code,channel)
        &&planPayment(db,loan,existing.amount_cents,todayNairobiISO()))
      allocateSuspenseC2b(db,{c2bId:existing.id,facilityId:loan.id,actorUserId:'SYSTEM:C2B',actorRole:'SYSTEM',
        notes:`Paybill payment credited by its loan account number ${typed}`});
    return db.prepare('SELECT * FROM mpesa_c2b_transactions WHERE id=?').get(existing.id) as unknown as C2bRecord;
  });
}

export function ingestC2bTransaction(
  db: DatabaseSync,
  params: {
    transId: string;
    transType?: string;
    transTime?: string;
    amountKes: number;
    businessShortCode?: string;
    billRefNumber?: string;
    invoiceNumber?: string | null;
    orgAccountBalance?: string | null;
    msisdn: string;
    payerName?: string;
    sourceChannel: 'C2B_CALLBACK' | 'PULL_API' | 'TX_STATUS_VERIFY' | 'SANDBOX_SIMULATED';
    rawPayload?: unknown;
    actorUserId?: string;
  }
): { alreadyRecorded: boolean; transaction: C2bRecord } {
  const transId = String(params.transId || '').trim().toUpperCase();
  if (!transId) {
    throw new Error('TransID is required for M-Pesa C2B transaction recording.');
  }
  const amountKes = Number(params.amountKes);
  if (!Number.isFinite(amountKes) || amountKes <= 0) {
    throw new Error('TransAmount must be a positive finite number.');
  }

  const existing = db
    .prepare(`SELECT * FROM mpesa_c2b_transactions WHERE UPPER(trans_id) = ?`)
    .get(transId) as unknown as C2bRecord | undefined;
  if (existing) {
    // A code check never says which account was typed, so either report may arrive without it.
    const typed=(params.billRefNumber||'').trim(), known=typed&&typed!=='UNSPECIFIED';
    if ((known && existing.bill_ref_number!=='UNSPECIFIED' && existing.bill_ref_number!==typed) ||
        existing.amount_cents!==kesToCents(amountKes) || (params.businessShortCode && existing.business_short_code!==params.businessShortCode)) {
      throw new Error('Conflicting C2B receipt details. Reconcile the original transaction.');
    }
    if (known && existing.bill_ref_number==='UNSPECIFIED') return { alreadyRecorded: true, transaction: addTypedAccount(db,existing,typed,params.sourceChannel) };
    return { alreadyRecorded: true, transaction: existing };
  }

  return runInTx(db, () => {
    const recheck = db
      .prepare(`SELECT * FROM mpesa_c2b_transactions WHERE UPPER(trans_id) = ?`)
      .get(transId) as unknown as C2bRecord | undefined;
    if (recheck) {
      return { alreadyRecorded: true, transaction: recheck };
    }

    const cfg = resolveC2bConfig(db);
    const amountCents = kesToCents(amountKes);
    const now = nowNairobiISO();
    const vDate = todayNairobiISO();
    const actor = params.actorUserId || 'SYSTEM';
    const cleanMsisdn = String(params.msisdn || 'UNKNOWN').replace(/^\+/, '').trim();
    const billRef = String(params.billRefNumber || '').trim() || 'UNSPECIFIED';
    const payerName = String(params.payerName || '').trim() || `M-Pesa (+${cleanMsisdn})`;
    const account = typedAccount(billRef);
    const shortcode = String(params.businessShortCode || cfg.shortcode || '4092811');

    if(!Number.isSafeInteger(amountCents)||amountCents/100!==amountKes)throw Error('Invalid collection amount.');
    if(cfg.env==='production'&&shortcode!==cfg.shortcode)throw Error('Unexpected collection shortcode.');
    const duplicate=db.prepare(`SELECT id FROM payment_receipts WHERE channel='MPESA' AND upper(trim(external_ref))=?
      UNION ALL SELECT l.id FROM journal_lines l JOIN journals j ON j.id=l.journal_id
      WHERE j.status='POSTED' AND l.account_code='1020' AND l.debit_cents>0 AND upper(trim(l.subledger_ref))=? LIMIT 1`).get(transId,transId);
    if(duplicate)throw Error('M-Pesa transaction already posted. Review its existing receipt.');
    const byAccount=facilityByAccount(db,account);
    const authorised=mayCreditAutomatically(cfg,shortcode,params.sourceChannel);
    const salary=authorised&&!byAccount ? db.prepare(
      'SELECT sme_id FROM employer_loan_accounts WHERE salary_account=?').get(account):undefined;
    // Never resolve a live transfer by phone, identity number or a similar-looking reference.
    const legacy=cfg.env!=='production'&&!byAccount&&!salary&&!isInternalReference(db,account)&&allowsDemoData(db)?resolveFacilityMatchForC2b(db,{
      billRefNumber:billRef,invoiceNumber:params.invoiceNumber,msisdn:cleanMsisdn}):null;
    const facility=authorised?(byAccount||legacy?.facility):null;
    const plan=byAccount&&facility?planPayment(db,facility,amountCents,vDate):null;
    const invoice=plan?.invoice||legacy?.invoice||null;
    const c2bId = newId('c2b');
    const recId = newId('rec');

    const allocation = facility ? receiptAllocation(facility, invoice, amountCents) : null;
    if (facility && allocation && (plan || (!byAccount && !['SETTLED', 'WRITTEN_OFF'].includes(facility.status)
        && allocation.principalCents <= facility.outstanding_principal_cents
        && (!invoice || !invoicePaymentError(invoice, facility.id, amountCents))))) {
      const rcpId = newId('rcp');
      const rcpNo = nextUniqueReceiptNo(db, vDate);

      db.prepare(
        `INSERT INTO payment_receipts (
          id, receipt_no, facility_id, invoice_id, drawdown_id, obligor_type, obligor_id, obligor_name,
          channel, external_ref, amount_cents, value_date, clearing_status, allocated_cents,
          proof_notes, recorded_by, cleared_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'MPESA', ?, ?, ?, 'CLEARED', ?, ?, ?, ?, ?)`
      ).run(
        rcpId,
        rcpNo,
        facility.id,
        invoice?.id || null,
        plan?.drawdownId??null,
        facility.obligor_type,
        facility.obligor_id,
        facility.obligor_name,
        transId,
        amountCents,
        vDate,
        amountCents,
        `C2B Paybill (${params.sourceChannel}) • Ref: ${billRef} • Payer: ${payerName}`,
        actor,
        actor,
        now
      );

      if(plan)allocation.credits=postPlan(db,facility,rcpId,plan);
      else {
        applyFacilityPayment(db, facility, allocation);
        if (invoice) applyInvoicePayment(db, invoice, amountCents);
      }

      postJournal(db, {
        sourceModule: 'PAYMENTS',
        sourceEventId: `C2B_${c2bId}`,
        description: `M-Pesa C2B Paybill ${transId} matched -> ${facility.facility_no} (${rcpNo})`,
        postedBy: actor,
        postingDate: vDate,
        lines: [
          {
            accountCode: '1020',
            debitCents: amountCents,
            subledgerRef: transId,
            memo: `M-Pesa C2B Paybill inflow (${billRef})`,
          },
          ...allocation.credits,
        ],
      });

      db.prepare(
        `INSERT INTO reconciliation_entries (
          id, statement_ref, channel, direction, value_date, counterparty, amount_cents,
          matched_entity_type, matched_entity_id, matched_ref, variance_cents, match_status, notes, reconciled_by, created_at
        ) VALUES (?, ?, 'MPESA', 'INBOUND', ?, ?, ?, 'PAYMENT_RECEIPT', ?, ?, 0, 'MATCHED', ?, ?, ?)`
      ).run(
        recId,
        transId,
        vDate,
        facility.obligor_name,
        amountCents,
        rcpId,
        rcpNo,
        `Auto-matched C2B (${params.sourceChannel}) via ref '${billRef}' -> ${facility.facility_no}`,
        actor,
        now
      );

      db.prepare(
        `INSERT INTO mpesa_c2b_transactions (
          id, trans_id, trans_type, trans_time, amount_cents, business_short_code, bill_ref_number,
          invoice_number, org_account_balance, msisdn, payer_name, source_channel, allocation_status,
          matched_facility_id, receipt_id, reconciliation_id, raw_payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?)`
      ).run(
        c2bId,
        transId,
        params.transType || 'Pay Bill',
        params.transTime || formatDarajaTimestamp(),
        amountCents,
        shortcode,
        billRef,
        params.invoiceNumber || null,
        params.orgAccountBalance || null,
        cleanMsisdn,
        payerName,
        params.sourceChannel,
        facility.id,
        rcpId,
        recId,
        params.rawPayload ? JSON.stringify(params.rawPayload) : null,
        now
      );

      insertAudit(db, {
        corr: c2bId,
        actorId: actor,
        actorRole: 'SYSTEM',
        smeId: facility.obligor_type === 'SME' ? facility.obligor_id : null,
        action: 'MPESA_C2B_RECORDED',
        entityType: 'MPESA_C2B',
        entityId: c2bId,
        after: { transId, receiptNo: rcpNo, facilityNo: facility.facility_no, amountKes },
        reason: `Recorded C2B Paybill ${transId} and allocated to ${facility.facility_no}`,
      });
    } else {
      // Unmatched BillRefNumber -> Park in GL 2200 Unallocated Suspense + UNMATCHED reconciliation entry
      postJournal(db, {
        sourceModule: 'PAYMENTS',
        sourceEventId: `C2B_SUSP_${c2bId}`,
        description: `Unmatched M-Pesa C2B Paybill ${transId} (${billRef}) parked in Suspense 2200`,
        postedBy: actor,
        postingDate: vDate,
        lines: [
          {
            accountCode: '1020',
            debitCents: amountCents,
            subledgerRef: transId,
            memo: `M-Pesa C2B Paybill inflow (${billRef})`,
          },
          {
            accountCode: '2200',
            creditCents: amountCents,
            subledgerRef: transId,
            memo: `Unallocated Paybill receipt awaiting matching (${billRef})`,
          },
        ],
      });

      db.prepare(
        `INSERT INTO reconciliation_entries (
          id, statement_ref, channel, direction, value_date, counterparty, amount_cents,
          matched_entity_type, matched_entity_id, matched_ref, variance_cents, match_status, notes, reconciled_by, created_at
        ) VALUES (?, ?, 'MPESA', 'INBOUND', ?, ?, ?, 'MPESA_C2B', ?, NULL, ?, 'UNMATCHED', ?, NULL, ?)`
      ).run(
        recId,
        transId,
        vDate,
        payerName,
        amountCents,
        c2bId,
        amountCents,
        `Unmatched C2B (${params.sourceChannel}) BillRef '${billRef}' in Suspense 2200 — allocate to facility`,
        now
      );

      db.prepare(
        `INSERT INTO mpesa_c2b_transactions (
          id, trans_id, trans_type, trans_time, amount_cents, business_short_code, bill_ref_number,
          invoice_number, org_account_balance, msisdn, payer_name, source_channel, allocation_status,
          matched_facility_id, receipt_id, reconciliation_id, raw_payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUSPENSE', NULL, NULL, ?, ?, ?)`
      ).run(
        c2bId,
        transId,
        params.transType || 'Pay Bill',
        params.transTime || formatDarajaTimestamp(),
        amountCents,
        shortcode,
        billRef,
        params.invoiceNumber || null,
        params.orgAccountBalance || null,
        cleanMsisdn,
        payerName,
        params.sourceChannel,
        recId,
        params.rawPayload ? JSON.stringify(params.rawPayload) : null,
        now
      );

      insertAudit(db, {
        corr: c2bId,
        actorId: actor,
        actorRole: 'SYSTEM',
        action: 'MPESA_C2B_SUSPENSE',
        entityType: 'MPESA_C2B',
        entityId: c2bId,
        after: { transId, billRefNumber: billRef, amountKes, suspenseGl: '2200' },
        reason: `Unmatched M-Pesa C2B ${transId} parked in GL 2200 Suspense`,
      });
    }

    // Salary recoveries use the same reconciled 2200 -> 1210 path as reviewed receipts.
    // The cash leg and recovery commit together. Keep conflicting payroll reservations in review.
    if (salary) {
      const smeId=String(salary.sme_id);
      const batches=db.prepare(`SELECT id,requested_amount_cents FROM salary_advances
        WHERE sme_id=? AND status IN ('DISBURSED','EMPLOYER_OVERDUE')
        AND settlement_ref IS NULL ORDER BY requested_at,advance_no,id`).all(smeId);
      const allocations=new Map<string,{amountCents:number;balanceCents:number}>();
      let left=amountCents;
      for(const batch of batches){
        if(!left)break;
        const id=String(batch.id),balanceCents=recoveryBalance(db,id,Number(batch.requested_amount_cents));
        if(!balanceCents)continue;
        const bills=db.prepare("SELECT obligor_id,total_amount_cents FROM invoices WHERE salary_advance_id=? AND status<>'VOID'").all(id);
        // Stop at a reserved or inconsistent batch. Never skip it or partly post the receipt.
        if(payrollReservation(db,smeId,id)||bills.length>1||
            bills.some(b=>b.obligor_id!==smeId||b.total_amount_cents!==batch.requested_amount_cents))break;
        const applied=Math.min(left,balanceCents);
        allocations.set(id,{amountCents:applied,balanceCents});
        left-=applied;
      }
      if(!left&&allocations.size){
        processEmployerSalaryAdvanceRemittance(db,{smeId,advanceIds:[...allocations.keys()],allocations,
          channel:'MPESA',externalRef:transId,actorUserId:'SYSTEM:C2B',paybill:{id:c2bId,reconciliation_id:recId,automatic:true}});
      }
    }
    if(salary)queueHeldSalaryNotice(db,c2bId);
    if(byAccount&&plan)queueNotice(db,c2bId,byAccount.id,amountCents);
    const saved = db.prepare(`SELECT * FROM mpesa_c2b_transactions WHERE id = ?`).get(c2bId) as unknown as C2bRecord;
    return { alreadyRecorded: false, transaction: saved };
  });
}

export function allocateSuspenseC2b(
  db: DatabaseSync,
  params: { maker?:string; c2bId: string; facilityId: string; notes?: string; actorUserId: string; actorRole: string }
): { transaction: C2bRecord; receipt: any; facility: any } {
  return runInTx(db, () => {
    const c2b = db.prepare(`SELECT * FROM mpesa_c2b_transactions WHERE id = ?`).get(params.c2bId) as unknown as
      | C2bRecord
      | undefined;
    if (!c2b) {
      const err = new Error('C2B transaction not found.') as Error & { statusCode?: number };
      err.statusCode = 404;
      throw err;
    }
    if (c2b.allocation_status === 'ALLOCATED') {
      throw new Error(`C2B transaction ${c2b.trans_id} is already allocated.`);
    }

    const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(params.facilityId) as any;
    if (!fac) {
      const err = new Error('Target facility not found.') as Error & { statusCode?: number };
      err.statusCode = 404;
      throw err;
    }
    const plan=planPayment(db,fac,c2b.amount_cents,todayNairobiISO());
    if (!plan) {
      throw new Error('Select an open facility with sufficient outstanding principal for this payment.');
    }

    const now = nowNairobiISO();
    const vDate = todayNairobiISO();
    const rcpId = newId('rcp');
    const rcpNo = nextUniqueReceiptNo(db, vDate);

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
      c2b.trans_id,
      c2b.amount_cents,
      vDate,
      c2b.amount_cents,
      params.notes || `Manual suspense allocation of C2B ${c2b.trans_id} (Ref ${c2b.bill_ref_number})`,
      params.maker||params.actorUserId,
      params.actorUserId,
      now
    );
    db.prepare('UPDATE payment_receipts SET invoice_id=?,drawdown_id=? WHERE id=?').run(plan.invoice?.id??null,plan.drawdownId,rcpId);
    const credits=postPlan(db,fac,rcpId,plan);
    postJournal(db, {
      sourceModule: 'PAYMENTS',
      sourceEventId: `C2B_ALLOC_${c2b.id}`,
      description: `Allocated Suspense C2B ${c2b.trans_id} -> ${fac.facility_no} (${rcpNo})`,
      postedBy: params.actorUserId,
      postingDate: vDate,
      lines: [
        {
          accountCode: '2200',
          debitCents: c2b.amount_cents,
          subledgerRef: c2b.trans_id,
          memo: `Clear Suspense 2200 for ${c2b.trans_id}`,
        },
        ...credits,
      ],
    });

    if (c2b.reconciliation_id) {
      db.prepare(
        `UPDATE reconciliation_entries
         SET matched_entity_type = 'PAYMENT_RECEIPT',
             matched_entity_id = ?,
             matched_ref = ?,
             counterparty = ?,
             variance_cents = 0,
             match_status = 'MATCHED',
             notes = ?,
             reconciled_by = ?
         WHERE id = ?`
      ).run(
        rcpId,
        rcpNo,
        fac.obligor_name,
        params.notes || `Manually allocated C2B ${c2b.trans_id} to ${fac.facility_no}`,
        params.actorUserId,
        c2b.reconciliation_id
      );
    }

    db.prepare(
      `UPDATE mpesa_c2b_transactions
       SET allocation_status = 'ALLOCATED', matched_facility_id = ?, receipt_id = ?
       WHERE id = ?`
    ).run(fac.id, rcpId, c2b.id);

    queueNotice(db,c2b.id,fac.id,c2b.amount_cents);
    insertAudit(db, {
      corr: c2b.id,
      actorId: params.actorUserId,
      actorRole: params.actorRole,
      smeId: fac.obligor_type === 'SME' ? fac.obligor_id : null,
      action: 'MPESA_C2B_ALLOCATED',
      entityType: 'MPESA_C2B',
      entityId: c2b.id,
      before: { allocation_status: c2b.allocation_status },
      after: { allocation_status: 'ALLOCATED', facilityNo: fac.facility_no, receiptNo: rcpNo },
      reason: `Allocated M-Pesa Suspense C2B ${c2b.trans_id} to ${fac.facility_no}`,
    });

    return {
      transaction: db.prepare(`SELECT * FROM mpesa_c2b_transactions WHERE id = ?`).get(c2b.id) as unknown as C2bRecord,
      receipt: db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(rcpId),
      facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(fac.id),
    };
  });
}

// ===========================================================================
// 4. PULL TRANSACTIONS & TRANSACTION STATUS VERIFICATION
// ===========================================================================
export interface PullRawTransaction {
  transactionId: string;
  trxDate?: string;
  amount: number;
  msisdn: string;
  billRefNumber?: string;
  sender?: string;
}

export async function registerDarajaPullApi(
  db: DatabaseSync,
  actorUserId: string,
  actorRole: string
): Promise<{ log: any; darajaMode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED'; message: string }> {
  const cfg = resolveExtendedDarajaConfig(db);
  const now = nowNairobiISO();
  const logId = newId('mpl');

  if (!cfg.isPullLiveConfigured) {
    db.prepare(
      `INSERT INTO mpesa_pull_logs (id, pull_type, query_ref, status, response_json, initiated_by, created_at)
       VALUES (?, 'PULL_REGISTER', ?, 'SANDBOX_SIMULATED', ?, ?, ?)`
    ).run(
      logId,
      cfg.shortcode,
      JSON.stringify({ callbackUrl: cfg.callbacks.pullCallback, nominatedNumber: cfg.nominatedNumber || null }),
      actorUserId,
      now
    );
    return {
      log: db.prepare(`SELECT * FROM mpesa_pull_logs WHERE id = ?`).get(logId),
      darajaMode: 'SANDBOX_SIMULATED',
      message: 'Pull API endpoint ready in Sandbox mode (add Daraja keys & Pull Nominated MSISDN for live registration).',
    };
  }

  const token = await fetchDarajaAccessToken(cfg);
  const regRes = await fetch(`${cfg.baseUrl}/pulltransactions/v1/register`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ShortCode: cfg.shortcode,
      RequestType: 'Pull',
      NominatedNumber: cfg.nominatedNumber,
      CallBackURL: withToken(cfg.callbacks.pullCallback, cfg.webhookSecret),
    }),
  });
  const regJson = (await regRes.json()) as { ResponseMessage?: string; ResponseStatus?: string; errorMessage?: string };
  if (!regRes.ok) {
    throw new Error(regJson.errorMessage || regJson.ResponseMessage || `Daraja Pull Register failed (${regRes.status})`);
  }

  db.prepare(
    `INSERT INTO mpesa_pull_logs (id, pull_type, query_ref, status, response_json, initiated_by, created_at)
     VALUES (?, 'PULL_REGISTER', ?, ?, ?, ?, ?)`
  ).run(logId, cfg.shortcode, regJson.ResponseStatus || 'REGISTERED', JSON.stringify(regJson), actorUserId, now);

  insertAudit(db, {
    corr: logId,
    actorId: actorUserId,
    actorRole,
    action: 'MPESA_PULL_REGISTERED',
    entityType: 'MPESA_PULL_LOG',
    entityId: logId,
    after: { shortcode: cfg.shortcode, nominatedNumber: cfg.nominatedNumber },
    reason: 'Registered Safaricom Pull Transactions API v1',
  });

  return {
    log: db.prepare(`SELECT * FROM mpesa_pull_logs WHERE id = ?`).get(logId),
    darajaMode: 'LIVE_DARAJA',
    message: regJson.ResponseMessage || 'Pull Transactions API registered with Safaricom.',
  };
}

export async function queryDarajaPullTransactions(
  db: DatabaseSync,
  params: {
    startDate?: string;
    endDate?: string;
    simulatedTransactions?: PullRawTransaction[];
    actorUserId: string;
    actorRole: string;
  }
): Promise<{
  log: any;
  darajaMode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED';
  transactionsFound: number;
  newlyRecorded: number;
  alreadyRecorded: number;
  recordedTransactions: C2bRecord[];
}> {
  const cfg = resolveExtendedDarajaConfig(db);
  const now = new Date();
  const startDt = params.startDate
    ? String(params.startDate)
    : new Date(now.getTime() - 48 * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
  const endDt = params.endDate
    ? String(params.endDate)
    : now.toISOString().replace('T', ' ').slice(0, 19);

  let darajaMode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED' = 'SANDBOX_SIMULATED';
  let incoming: PullRawTransaction[] = Array.isArray(params.simulatedTransactions) ? params.simulatedTransactions : [];
  let rawResponse: unknown = { simulatedCount: incoming.length };

  if (cfg.isPullLiveConfigured && !Array.isArray(params.simulatedTransactions)) {
    const token = await fetchDarajaAccessToken(cfg);
    const qRes = await fetch(`${cfg.baseUrl}/pulltransactions/v1/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ShortCode: cfg.shortcode,
        StartDate: startDt,
        EndDate: endDt,
        OffSetValue: '0',
      }),
    });
    const qJson = (await qRes.json()) as {
      ResponseCode?: string;
      ResponseMessage?: string;
      Response?: Array<Array<Record<string, any>>>;
      errorMessage?: string;
    };
    if (!qRes.ok && qJson.ResponseCode === undefined) {
      throw new Error(qJson.errorMessage || qJson.ResponseMessage || `Daraja Pull Query failed (${qRes.status})`);
    }
    darajaMode = 'LIVE_DARAJA';
    rawResponse = qJson;
    const flatGroups = Array.isArray(qJson.Response) ? qJson.Response : [];
    const extracted: PullRawTransaction[] = [];
    for (const grp of flatGroups) {
      if (!Array.isArray(grp)) continue;
      for (const item of grp) {
        const txId = String(item.transactionId || item.TransID || '').trim();
        const amt = Number(item.amount || item.TransAmount || 0);
        if (txId && amt > 0) {
          extracted.push({
            transactionId: txId,
            trxDate: String(item.trxDate || item.TransTime || ''),
            amount: amt,
            msisdn: String(item.msisdn || item.MSISDN || '254700000000'),
            billRefNumber: String(item.billRefNumber || item.BillRefNumber || item.organizationname || 'UNSPECIFIED'),
            sender: String(item.sender || item.FirstName || ''),
          });
        }
      }
    }
    incoming = extracted;
  }

  let newlyRecorded = 0;
  let alreadyRecorded = 0;
  const recordedTransactions: C2bRecord[] = [];

  for (const tx of incoming) {
    const txId = String(tx.transactionId || '').trim().toUpperCase();
    if (!txId || !(Number(tx.amount) > 0)) continue;

    // Skip if already present in payment_receipts OR mpesa_c2b_transactions
    const existingRcp = db
      .prepare(`SELECT id FROM payment_receipts WHERE UPPER(external_ref) = ?`)
      .get(txId);
    const existingC2b = db
      .prepare(`SELECT id FROM mpesa_c2b_transactions WHERE UPPER(trans_id) = ?`)
      .get(txId);
    if (existingRcp || existingC2b) {
      alreadyRecorded += 1;
      continue;
    }

    const res = ingestC2bTransaction(db, {
      transId: txId,
      transTime: tx.trxDate || formatDarajaTimestamp(),
      amountKes: Number(tx.amount),
      businessShortCode: cfg.shortcode,
      billRefNumber: tx.billRefNumber || 'UNSPECIFIED',
      msisdn: tx.msisdn || '254700000000',
      payerName: tx.sender || `M-Pesa (+${tx.msisdn})`,
      sourceChannel: 'PULL_API',
      rawPayload: tx,
      actorUserId: params.actorUserId,
    });
    if (res.alreadyRecorded) {
      alreadyRecorded += 1;
    } else {
      newlyRecorded += 1;
      recordedTransactions.push(res.transaction);
    }
  }

  const logId = newId('mpl');
  db.prepare(
    `INSERT INTO mpesa_pull_logs (
      id, pull_type, start_date, end_date, query_ref, transactions_found, newly_recorded, already_recorded,
      status, response_json, initiated_by, created_at
    ) VALUES (?, 'PULL_QUERY', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    logId,
    startDt,
    endDt,
    cfg.shortcode,
    incoming.length,
    newlyRecorded,
    alreadyRecorded,
    darajaMode === 'LIVE_DARAJA' ? 'COMPLETED' : 'SANDBOX_COMPLETED',
    JSON.stringify(rawResponse),
    params.actorUserId,
    nowNairobiISO()
  );

  insertAudit(db, {
    corr: logId,
    actorId: params.actorUserId,
    actorRole: params.actorRole,
    action: 'MPESA_PULL_EXECUTED',
    entityType: 'MPESA_PULL_LOG',
    entityId: logId,
    after: { transactionsFound: incoming.length, newlyRecorded, alreadyRecorded, darajaMode },
    reason: `M-Pesa Pull query processed ${incoming.length} tx (${newlyRecorded} newly recorded)`,
  });

  return {
    log: db.prepare(`SELECT * FROM mpesa_pull_logs WHERE id = ?`).get(logId),
    darajaMode,
    transactionsFound: incoming.length,
    newlyRecorded,
    alreadyRecorded,
    recordedTransactions,
  };
}

/** WAITING can be matched now; ASKED means Safaricom has not answered yet. */
export type CodeOutcome = 'WAITING' | 'MATCHED' | 'ON_STATEMENT' | 'PAID_OUT' | 'ASKED' | 'NOT_FOUND';

/** What our own records already say about an M-Pesa code. */
function findRecordedCode(db: DatabaseSync, code: string): { outcome: CodeOutcome; message: string } | null {
  const c2b = db.prepare(`SELECT c.allocation_status, r.receipt_no, r.obligor_name FROM mpesa_c2b_transactions c
    LEFT JOIN payment_receipts r ON r.id=c.receipt_id WHERE UPPER(c.trans_id)=?`).get(code);
  if (c2b && c2b.allocation_status !== 'ALLOCATED') return { outcome: 'WAITING', message: `${code} was received and is waiting to be matched.` };
  const receipt = db.prepare("SELECT receipt_no, obligor_name FROM payment_receipts WHERE channel='MPESA' AND UPPER(TRIM(external_ref))=?").get(code);
  if (receipt) return { outcome: 'MATCHED', message: `${code} is already recorded for ${receipt.obligor_name} on receipt ${receipt.receipt_no}.` };
  const paid = db.prepare(`SELECT recipient_name FROM mpesa_b2c_transactions WHERE UPPER(mpesa_receipt_no)=?
    UNION ALL SELECT counterparty_name FROM payment_instructions WHERE direction='OUTBOUND' AND UPPER(provider_ref)=? LIMIT 1`).get(code, code);
  if (paid) return { outcome: 'PAID_OUT', message: `${code} is a payment we sent${paid.recipient_name ? ' to ' + paid.recipient_name : ''}, not one we received.` };
  const line = db.prepare(`SELECT match_status, matched_ref, counterparty FROM reconciliation_entries
    WHERE channel='MPESA' AND direction='INBOUND' AND UPPER(TRIM(statement_ref))=?`).get(code);
  if (line) return ['UNMATCHED', 'VARIANCE'].includes(String(line.match_status))
    ? { outcome: 'ON_STATEMENT', message: `${code} is on an imported statement from ${line.counterparty} and still needs a repayment recorded against it.` }
    : { outcome: 'MATCHED', message: `${code} is already matched${line.matched_ref ? ' to ' + line.matched_ref : ''}.` };
  const stk = db.prepare("SELECT status FROM mpesa_stk_requests WHERE UPPER(mpesa_receipt_no)=?").get(code);
  if (stk || c2b) return { outcome: 'MATCHED', message: `${code} is already recorded.` };
  return null;
}

export async function queryDarajaTransactionStatus(
  db: DatabaseSync,
  params: {
    receiptCode: string;
    amountKes?: number;
    phone?: string;
    billRefNumber?: string;
    recordIfMissing?: boolean;
    actorUserId: string;
    actorRole: string;
  }
): Promise<{
  foundLocally: boolean;
  localMatch: { receipt?: any; c2b?: any; stk?: any; b2c?: any } | null;
  darajaMode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED';
  log: any;
  recordedC2b?: C2bRecord | null;
  outcome: CodeOutcome;
  message: string;
}> {
  const code = String(params.receiptCode || '').trim().toUpperCase();
  if (!code) {
    throw new Error('M-Pesa receipt / TransactionID code is required.');
  }

  const receipt = db.prepare(`SELECT * FROM payment_receipts WHERE UPPER(external_ref) = ?`).get(code);
  const c2b = db.prepare(`SELECT * FROM mpesa_c2b_transactions WHERE UPPER(trans_id) = ?`).get(code);
  const stk = db.prepare(`SELECT * FROM mpesa_stk_requests WHERE UPPER(mpesa_receipt_no) = ?`).get(code);
  const b2c = db.prepare(`SELECT * FROM mpesa_b2c_transactions WHERE UPPER(mpesa_receipt_no) = ?`).get(code);
  const recorded = findRecordedCode(db, code);

  const cfg = resolveStatusConfig(db);
  const now = nowNairobiISO();
  const logId = newId('mpl');

  if (recorded) {
    db.prepare(
      `INSERT INTO mpesa_pull_logs (
        id, pull_type, query_ref, transactions_found, newly_recorded, already_recorded, status, response_json, initiated_by, created_at
      ) VALUES (?, 'TX_STATUS_QUERY', ?, 1, 0, 1, 'VERIFIED_LOCAL', ?, ?, ?)`
    ).run(
      logId,
      code,
      JSON.stringify({ receiptId: (receipt as any)?.id, c2bId: (c2b as any)?.id, b2cId: (b2c as any)?.id }),
      params.actorUserId,
      now
    );
    return {
      foundLocally: true,
      localMatch: { receipt, c2b, stk, b2c },
      darajaMode: cfg.isB2cLiveConfigured ? 'LIVE_DARAJA' : 'SANDBOX_SIMULATED',
      log: db.prepare(`SELECT * FROM mpesa_pull_logs WHERE id = ?`).get(logId),
      recordedC2b: (c2b as unknown as C2bRecord) || null,
      ...recorded,
    };
  }

  if (!allowsDemoData(db) && (cfg.env !== 'production' || !cfg.isB2cLiveConfigured || !cfg.webhookSecret)) {
    throw new Error(`${code} is not in our records, and checking codes with Safaricom is not switched on yet.`);
  }
  if (cfg.isB2cLiveConfigured) {
    if (!/^[A-Z0-9]{10}$/.test(code)) throw new Error('An M-Pesa code has 10 letters and numbers. Check it and try again.');
    const asked = (log: string) => ({ foundLocally: false, localMatch: null, darajaMode: 'LIVE_DARAJA' as const, recordedC2b: null,
      log: db.prepare('SELECT * FROM mpesa_pull_logs WHERE id = ?').get(log), outcome: 'ASKED' as const,
      message: `${code} is not in our records. We have asked Safaricom about it.` });
    // One question at a time per code: a second click waits for the first answer.
    const open = db.prepare(`SELECT id FROM mpesa_pull_logs WHERE pull_type='TX_STATUS_QUERY' AND query_ref=? AND status='PENDING_CALLBACK' AND created_at>?`)
      .get(code, new Date(Date.now() - 2 * 60_000 + 3 * 3600_000).toISOString().slice(0, 19)) as { id: string } | undefined;
    if (open) return asked(open.id);
    const token = await fetchDarajaAccessToken(cfg);
    // Saved first, because Safaricom's answer can arrive before its acknowledgement.
    db.prepare(`INSERT INTO mpesa_pull_logs (id, pull_type, query_ref, status, response_json, initiated_by, created_at)
      VALUES (?, 'TX_STATUS_QUERY', ?, 'PENDING_CALLBACK', '{}', ?, ?)`).run(logId, code, params.actorUserId, now);
    const failed = (why: string) => {
      db.prepare("UPDATE mpesa_pull_logs SET status='FAILED', response_json=? WHERE id=? AND status='PENDING_CALLBACK'").run(JSON.stringify({ reason: why }), logId);
      return new Error(why);
    };
    const qRes = await fetch(`${cfg.baseUrl}/mpesa/transactionstatus/v1/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Initiator: cfg.initiatorName,
        SecurityCredential: cfg.securityCredential,
        CommandID: 'TransactionStatusQuery',
        TransactionID: code,
        PartyA: cfg.shortcode,
        IdentifierType: '4',
        ResultURL: withToken(cfg.callbacks.txStatusResult, cfg.webhookSecret),
        QueueTimeOutURL: withToken(cfg.callbacks.txStatusTimeout, cfg.webhookSecret),
        Remarks: `MKASH verify missing receipt ${code}`,
        Occasion: 'RECONCILIATION',
      }),
    }).catch(() => { throw failed('Safaricom could not be reached. Try again shortly.'); });
    const qJson = (await qRes.json().catch(() => ({}))) as {
      ConversationID?: string;
      OriginatorConversationID?: string;
      ResponseCode?: string;
      ResponseDescription?: string;
      errorMessage?: string;
    };
    if (!qRes.ok || (qJson.ResponseCode !== undefined && qJson.ResponseCode !== '0')) {
      throw failed('Safaricom refused the check: ' + (qJson.errorMessage || qJson.ResponseDescription || `error ${qRes.status}`));
    }
    db.prepare("UPDATE mpesa_pull_logs SET response_json=? WHERE id=? AND status='PENDING_CALLBACK'")
      .run(JSON.stringify({ conversation: qJson.ConversationID, originator: qJson.OriginatorConversationID }), logId);
    return asked(logId);
  }

  // Sandbox verification & optional recovery of missing payment when amount/phone supplied
  let recordedC2b: C2bRecord | null = null;
  if (params.recordIfMissing && Number(params.amountKes) > 0) {
    const msisdn = normalizeKenyanMsisdn(params.phone || '+254712345678') || '254712345678';
    const ingested = ingestC2bTransaction(db, {
      transId: code,
      amountKes: Number(params.amountKes),
      businessShortCode: cfg.shortcode,
      billRefNumber: params.billRefNumber || 'UNSPECIFIED',
      msisdn,
      sourceChannel: 'TX_STATUS_VERIFY',
      rawPayload: { verifiedCode: code, mode: 'SANDBOX_SIMULATED' },
      actorUserId: params.actorUserId,
    });
    recordedC2b = ingested.transaction;
  }

  db.prepare(
    `INSERT INTO mpesa_pull_logs (
      id, pull_type, query_ref, transactions_found, newly_recorded, already_recorded, status, response_json, initiated_by, created_at
    ) VALUES (?, 'TX_STATUS_QUERY', ?, ?, ?, 0, ?, ?, ?, ?)`
  ).run(
    logId,
    code,
    recordedC2b ? 1 : 0,
    recordedC2b ? 1 : 0,
    recordedC2b ? 'VERIFIED_AND_RECORDED' : 'NOT_FOUND_LOCAL',
    JSON.stringify({ mode: 'SANDBOX_SIMULATED', code, recordedC2bId: recordedC2b?.id || null }),
    params.actorUserId,
    now
  );

  return {
    foundLocally: false,
    localMatch: null,
    darajaMode: 'SANDBOX_SIMULATED',
    log: db.prepare(`SELECT * FROM mpesa_pull_logs WHERE id = ?`).get(logId),
    recordedC2b,
    outcome: recordedC2b ? (recordedC2b.allocation_status === 'ALLOCATED' ? 'MATCHED' : 'WAITING') : 'NOT_FOUND',
    message: recordedC2b ? `${code} was confirmed and recorded.` : `${code} is not in our records.`,
  };
}

function openStatusQuery(db: DatabaseSync, result: any, receiptNo: string) {
  const ids = [result?.ConversationID, result?.OriginatorConversationID].map((v) => String(v || '').trim()).filter(Boolean);
  const open = db.prepare("SELECT id, query_ref, response_json, initiated_by FROM mpesa_pull_logs WHERE pull_type='TX_STATUS_QUERY' AND status='PENDING_CALLBACK' ORDER BY rowid DESC")
    .all() as Array<{ id: string; query_ref: string; response_json: string; initiated_by: string }>;
  return open.find((q) => {
    const saved = JSON.parse(q.response_json || '{}');
    return ids.some((id) => id === saved.conversation || id === saved.originator);
  }) || open.find((q) => receiptNo && q.query_ref === receiptNo);
}

export function closeTimedOutStatusQuery(db: DatabaseSync, payload: any) {
  const result = payload?.Result || payload;
  const query = openStatusQuery(db, result, String(result?.TransactionID || '').trim().toUpperCase());
  if (query) db.prepare("UPDATE mpesa_pull_logs SET status='TIMED_OUT', response_json=? WHERE id=?")
    .run(JSON.stringify({ reason: 'Safaricom took too long to answer. Try again.' }), query.id);
}

export function applyTxStatusCallback(
  db: DatabaseSync,
  payload: any
): { processed: boolean; receiptNo: string | null; c2bTransaction: C2bRecord | null } {
  const result = payload?.Result || payload;
  const list = result?.ResultParameters?.ResultParameter;
  const fields = new Map<string, string>();
  for (const item of Array.isArray(list) ? list : []) if (item?.Key) fields.set(String(item.Key), String(item.Value ?? '').trim());
  const receiptNo = (fields.get('ReceiptNo') || '').toUpperCase();
  const query = openStatusQuery(db, result, receiptNo);
  if (!query) return { processed: false, receiptNo: receiptNo || null, c2bTransaction: null };

  const cfg = resolveStatusConfig(db);
  const close = (status: string, reason: string, c2b: C2bRecord | null = null) => {
    db.prepare('UPDATE mpesa_pull_logs SET status=?, transactions_found=?, newly_recorded=?, response_json=? WHERE id=?')
      .run(status, c2b ? 1 : 0, c2b ? 1 : 0, JSON.stringify({ reason, c2bId: c2b?.id }), query.id);
    return { processed: Boolean(c2b), receiptNo: receiptNo || null, c2bTransaction: c2b };
  };
  const code = query.query_ref;
  const amount = Number(fields.get('Amount') || 0);
  if (Number(result?.ResultCode) !== 0) return close('NOT_CONFIRMED', `Safaricom could not confirm ${code}: ${String(result?.ResultDesc || 'no reason given').slice(0, 160)}`);
  if (receiptNo !== code || !(amount > 0)) return close('NOT_CONFIRMED', `Safaricom's answer did not match ${code}. Nothing was recorded.`);
  const state = fields.get('TransactionStatus') || '';
  if (state.toLowerCase() !== 'completed') return close('NOT_CONFIRMED', `Safaricom says ${code} is ${state || 'not completed'}. Nothing was recorded.`);
  // "4201785 - Company": a code for money sent elsewhere, or sent by us, is not a payment to this paybill.
  if (cfg.shortcode !== (fields.get('CreditPartyName') || '').split(/[\s-]/)[0])
    return close('NOT_OURS', `${code} is a real payment, but it was not paid to our paybill ${cfg.shortcode}. Nothing was recorded.`);

  const [, phone = '', name = ''] = /^\+?(\d{9,15})?\s*-?\s*(.*)$/.exec(fields.get('DebitPartyName') || '') || [];
  try {
    const { transaction } = ingestC2bTransaction(db, {
      transId: receiptNo,
      transTime: fields.get('InitiatedTime') || fields.get('FinalisedTime') || undefined,
      amountKes: amount,
      billRefNumber: fields.get('BillRefNumber') || fields.get('AccountReference') || 'UNSPECIFIED',
      msisdn: phone || 'UNKNOWN',
      payerName: name || undefined,
      sourceChannel: 'TX_STATUS_VERIFY',
      rawPayload: payload,
    });
    return close('VERIFIED_CALLBACK', `Safaricom confirmed ${code}.`, transaction);
  } catch (err) {
    return close('NOT_CONFIRMED', `Safaricom confirmed ${code}, but it could not be recorded: ${err instanceof Error ? err.message : 'unknown error'}`);
  }
}

// ===========================================================================
// 5. AUTOMATED M-PESA PAYMENT RECONCILIATION ENGINE
// ===========================================================================
export function runMpesaAutoReconciliation(
  db: DatabaseSync,
  actorUserId: string,
  actorRole: string
): { scanned: number; matched: number; stillUnmatched: number; matchedRefs: string[] } {
  return runInTx(db, () => {
    const openRows = db
      .prepare(
        `SELECT * FROM reconciliation_entries
         WHERE channel = 'MPESA' AND match_status IN ('UNMATCHED','VARIANCE')
         ORDER BY created_at ASC`
      )
      .all() as Array<{
      id: string;
      statement_ref: string;
      direction: 'INBOUND' | 'OUTBOUND';
      amount_cents: number;
      value_date: string;
      counterparty: string;
      match_status: string;
      notes: string | null;
    }>;

    let matched = 0;
    const matchedRefs: string[] = [];

    for (const row of openRows) {
      const refUpper = String(row.statement_ref || '').trim().toUpperCase();
      let matchedType: string | null = null;
      let matchedId: string | null = null;
      let matchedRef: string | null = null;

      if (row.direction === 'INBOUND') {
        const rcpExact = db
          .prepare(
            `SELECT id, receipt_no, amount_cents FROM payment_receipts
             WHERE channel = 'MPESA' AND UPPER(external_ref) = ? AND amount_cents = ? AND clearing_status = 'CLEARED'`
          )
          .get(refUpper, row.amount_cents) as { id: string; receipt_no: string; amount_cents: number } | undefined;

        if (rcpExact) {
          matchedType = 'PAYMENT_RECEIPT';
          matchedId = rcpExact.id;
          matchedRef = rcpExact.receipt_no;
        } else {
          const c2bAlloc = db
            .prepare(
              `SELECT id, receipt_id FROM mpesa_c2b_transactions
               WHERE UPPER(trans_id) = ? AND allocation_status = 'ALLOCATED' AND amount_cents = ?`
            )
            .get(refUpper, row.amount_cents) as { id: string; receipt_id: string | null } | undefined;
          if (c2bAlloc?.receipt_id) {
            matchedType = 'PAYMENT_RECEIPT';
            matchedId = c2bAlloc.receipt_id;
            matchedRef = refUpper;
          }
        }
      } else {
        const payExact = db
          .prepare(
            `SELECT id, provider_ref FROM payment_instructions
             WHERE direction = 'OUTBOUND' AND channel = 'MPESA_B2C' AND UPPER(COALESCE(provider_ref, '')) = ? AND amount_cents = ? AND status = 'SUCCESS'`
          )
          .get(refUpper, row.amount_cents) as { id: string; provider_ref: string } | undefined;
        if (payExact) {
          matchedType = 'PAYMENT_INSTRUCTION';
          matchedId = payExact.id;
          matchedRef = payExact.provider_ref;
        }
      }

      if (matchedType && matchedId && matchedRef) {
        db.prepare(
          `UPDATE reconciliation_entries
           SET matched_entity_type = ?,
               matched_entity_id = ?,
               matched_ref = ?,
               variance_cents = 0,
               match_status = 'MATCHED',
               notes = ?,
               reconciled_by = ?
           WHERE id = ?`
        ).run(
          matchedType,
          matchedId,
          matchedRef,
          `Auto-reconciled M-Pesa statement ${row.statement_ref} -> ${matchedRef}`,
          actorUserId,
          row.id
        );
        db.prepare(
          `UPDATE work_items
           SET status = 'RESOLVED', resolved_by = ?, resolution_notes = ?
           WHERE entity_id = ? AND status != 'RESOLVED'`
        ).run(actorUserId, `Auto-reconciled to ${matchedRef}`, row.id);
        matched += 1;
        matchedRefs.push(row.statement_ref);
      }
    }

    insertAudit(db, {
      corr: `reconcile_auto_${Date.now()}`,
      actorId: actorUserId,
      actorRole,
      action: 'MPESA_AUTO_RECONCILED',
      entityType: 'RECONCILIATION',
      entityId: 'MPESA_BATCH',
      after: { scanned: openRows.length, matched, matchedRefs },
      reason: `Ran automated M-Pesa reconciliation: matched ${matched} of ${openRows.length} open entries`,
    });

    return {
      scanned: openRows.length,
      matched,
      stillUnmatched: openRows.length - matched,
      matchedRefs,
    };
  });
}
