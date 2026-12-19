import type { DatabaseSync } from 'node:sqlite';

export interface TililConfig {
  isLiveConfigured: boolean;
  apiKey: string;
  shortcode: string;
  serviceId: number;
  apiUrl: string;
  balanceUrl: string;
}

export interface TililDispatchItem {
  mobile: string;
  message: string;
}

export interface TililDispatchResult {
  mobile: string;
  delivered: boolean;
  statusCode: string;
  statusDesc: string;
  messageId?: string;
  messageCost?: number;
  creditBalance?: number;
}

function cleanSecret(val: string | undefined): string {
  const s = (val || '').trim();
  if (!s || s.includes('••••') || s === '***MASKED***') return '';
  return s;
}

export function normalizeTililMobile(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length >= 12) return digits.slice(0, 12);
  if (digits.startsWith('0') && digits.length >= 10) return `254${digits.slice(1, 10)}`;
  if ((digits.startsWith('7') || digits.startsWith('1')) && digits.length >= 9) return `254${digits.slice(0, 9)}`;
  return String(phone || '').replace(/^\+/, '').trim();
}

export function resolveTililConfig(db: DatabaseSync): TililConfig {
  const rows = db.prepare(`SELECT key, value FROM config_register`).all() as Array<{ key: string; value: string }>;
  const cfg = new Map<string, string>();
  for (const r of rows) cfg.set(r.key, r.value);

  const apiKey = cleanSecret(process.env.TILIL_API_KEY || cfg.get('CONST_TILIL_API_KEY'));
  const shortcode =
    (process.env.TILIL_SHORTCODE || cfg.get('CONST_TILIL_SHORTCODE') || 'MKASH').trim() || 'MKASH';
  const rawServiceId = process.env.TILIL_SERVICE_ID ?? cfg.get('CONST_TILIL_SERVICE_ID') ?? '0';
  const serviceId = Number.isFinite(Number(rawServiceId)) ? Number(rawServiceId) : 0;
  const apiUrl =
    (process.env.TILIL_API_URL || cfg.get('CONST_TILIL_API_URL') || 'https://api.tililtech.com/sms/v3/sendsms').trim();
  const balanceUrl =
    (process.env.TILIL_BALANCE_URL ||
      cfg.get('CONST_TILIL_BALANCE_URL') ||
      (apiUrl.includes('/sendsms')
        ? apiUrl.replace(/\/sendsms\/?$/i, '/getbalance')
        : 'https://api.tililtech.com/sms/v3/getbalance')).trim();

  return {
    isLiveConfigured: Boolean(apiKey && shortcode && apiUrl),
    apiKey,
    shortcode,
    serviceId,
    apiUrl,
    balanceUrl,
  };
}

async function dispatchSingleTililSms(
  cfg: TililConfig,
  item: TililDispatchItem
): Promise<TililDispatchResult> {
  const mobile = normalizeTililMobile(item.mobile);
  try {
    const resp = await fetch(cfg.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: cfg.apiKey,
        service_id: cfg.serviceId,
        mobile,
        response_type: 'json',
        shortcode: cfg.shortcode,
        message: item.message,
      }),
    });

    const rawText = await resp.text();
    let parsed: any = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }

    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    const statusCode = String(entry?.status_code ?? (resp.ok ? '1000' : `HTTP_${resp.status}`));
    const statusDesc = String(entry?.status_desc ?? entry?.message ?? (resp.ok ? 'Dispatched' : `HTTP ${resp.status}`));
    const delivered = resp.ok && statusCode === '1000';

    return {
      mobile,
      delivered,
      statusCode,
      statusDesc,
      messageId: entry?.message_id !== undefined ? String(entry.message_id) : undefined,
      messageCost: entry?.message_cost !== undefined ? Number(entry.message_cost) : undefined,
      creditBalance: entry?.credit_balance !== undefined ? Number(entry.credit_balance) : undefined,
    };
  } catch (err: unknown) {
    return {
      mobile,
      delivered: false,
      statusCode: 'NETWORK_ERROR',
      statusDesc: err instanceof Error ? err.message : 'Tilil SMS dispatch failed',
    };
  }
}

export async function sendTililSmsBatch(
  db: DatabaseSync,
  items: TililDispatchItem[]
): Promise<{
  mode: 'LIVE_TILIL' | 'SANDBOX_FALLBACK';
  shortcode: string;
  results: TililDispatchResult[];
  lastCreditBalance: number | null;
}> {
  const cfg = resolveTililConfig(db);
  if (!cfg.isLiveConfigured) {
    return {
      mode: 'SANDBOX_FALLBACK',
      shortcode: cfg.shortcode,
      results: items.map((i) => ({
        mobile: normalizeTililMobile(i.mobile),
        delivered: false,
        statusCode: 'SANDBOX',
        statusDesc: 'Tilil API key not configured — message queued for manual dispatch',
      })),
      lastCreditBalance: null,
    };
  }

  const results: TililDispatchResult[] = [];
  const batchSize = 5;
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const chunkRes = await Promise.all(chunk.map((item) => dispatchSingleTililSms(cfg, item)));
    results.push(...chunkRes);
  }

  let lastCreditBalance: number | null = null;
  for (const r of results) {
    if (typeof r.creditBalance === 'number' && Number.isFinite(r.creditBalance)) {
      lastCreditBalance = r.creditBalance;
    }
  }

  return {
    mode: 'LIVE_TILIL',
    shortcode: cfg.shortcode,
    results,
    lastCreditBalance,
  };
}

export async function fetchTililBalance(db: DatabaseSync): Promise<{
  isLiveConfigured: boolean;
  shortcode: string;
  serviceId: number;
  apiUrl: string;
  creditBalance: number | null;
  statusMessage: string;
}> {
  const cfg = resolveTililConfig(db);
  if (!cfg.isLiveConfigured) {
    return {
      isLiveConfigured: false,
      shortcode: cfg.shortcode,
      serviceId: cfg.serviceId,
      apiUrl: cfg.apiUrl,
      creditBalance: null,
      statusMessage: 'Sandbox mode — enter Tilil API key in Settings > Constants to send live SMS.',
    };
  }

  try {
    const resp = await fetch(cfg.balanceUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: cfg.apiKey, response_type: 'json' }),
    });
    const raw = await resp.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    const rawBal = entry?.credit_balance ?? entry?.balance ?? entry?.credits;
    const creditBalance =
      rawBal !== undefined && rawBal !== null && Number.isFinite(Number(rawBal)) ? Number(rawBal) : null;
    const statusDesc =
      resp.status === 404
        ? 'Gateway configured (credit balance updates after SMS dispatch)'
        : String(entry?.status_desc ?? entry?.message ?? (resp.ok ? 'Connected' : `HTTP ${resp.status}`));

    let fallbackBalance = creditBalance;
    if (fallbackBalance === null) {
      const lastAud = db
        .prepare(
          `SELECT after_json FROM audit_events WHERE action = 'SUPPORT_SMS_DISPATCHED' ORDER BY created_at DESC LIMIT 1`
        )
        .get() as { after_json?: string } | undefined;
      if (lastAud?.after_json) {
        try {
          const parsedAud = JSON.parse(lastAud.after_json);
          const bal = parsedAud?.smsDispatchSummary?.lastCreditBalance;
          if (typeof bal === 'number' && Number.isFinite(bal)) {
            fallbackBalance = bal;
          }
        } catch {
          // ignore
        }
      }
    }

    return {
      isLiveConfigured: true,
      shortcode: cfg.shortcode,
      serviceId: cfg.serviceId,
      apiUrl: cfg.apiUrl,
      creditBalance: fallbackBalance,
      statusMessage: statusDesc,
    };
  } catch (err: unknown) {
    return {
      isLiveConfigured: true,
      shortcode: cfg.shortcode,
      serviceId: cfg.serviceId,
      apiUrl: cfg.apiUrl,
      creditBalance: null,
      statusMessage: err instanceof Error ? err.message : 'Unable to reach Tilil balance endpoint',
    };
  }
}
