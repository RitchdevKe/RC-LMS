import React, { useEffect, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { Modal } from '../../components/common/Modal';

interface DarajaStatusInfo {
  simulationEnabled: boolean;
  directPayoutsEnabled?: boolean;
  env: string;
  shortcode: string;
  b2cShortcode: string;
  isOauthReady: boolean;
  isStkLiveConfigured: boolean;
  isB2cLiveConfigured: boolean;
  b2cEnv: 'sandbox' | 'production';
  isC2bLiveConfigured: boolean;
  c2bRegistered: boolean;
  isPullLiveConfigured: boolean;
}

function mpesaBadgeTone(st: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (['COMPLETED', 'ALLOCATED', 'VERIFIED_LOCAL', 'VERIFIED_CALLBACK', 'VERIFIED_AND_RECORDED', 'SANDBOX_COMPLETED', 'REGISTERED'].includes(st)) {
    return 'teal';
  }
  if (['PENDING', 'PENDING_CALLBACK', 'SUSPENSE'].includes(st)) return 'orange';
  if (['FAILED', 'CANCELLED', 'TIMEOUT', 'UNMATCHED'].includes(st)) return 'magenta';
  return 'purple';
}

export const MpesaOutboundB2cPanel: React.FC<{
  canPay: boolean;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}> = ({ canPay, onReload, onNotify, onError }) => {
  const [statusInfo, setStatusInfo] = useState<DarajaStatusInfo | null>(null);
  const [queue,setQueue] = useState<Array<{id:string;advance_no:string;counterparty_name:string;account_ref:string;amount_cents:number}>>([]);
  const [salaryEnabled,setSalaryEnabled] = useState(false);
  const [b2cRows, setB2cRows] = useState<any[]>([]);
  const [latestId, setLatestId] = useState('');
  const latest = b2cRows.find(row => row.id === latestId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [requestId,setRequestId] = useState(() => crypto.randomUUID());
  const [openModal, setOpenModal] = useState(false);
  const [testExpense, setTestExpense] = useState(false);
  const [form, setForm] = useState({
    recipientName: '',
    phone: '',
    amountKes: '',
    commandId: 'BusinessPayment' as 'BusinessPayment' | 'SalaryPayment' | 'PromotionPayment',
    occasion: 'PAYOUT',
    remarks: '',
  });

  const loadB2c = async () => {
    try {
      const [st, list] = await Promise.all([
        apiFetch<DarajaStatusInfo>('/mpesa/status'),
        apiFetch<{ transactions: any[]; advances: typeof queue; salaryPayoutsEnabled:boolean }>('/mpesa/b2c'),
      ]);
      setStatusInfo(st);
      setB2cRows(list.transactions || []);
      setQueue(list.advances || []);
      setSalaryEnabled(list.salaryPayoutsEnabled);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Unable to load M-Pesa payouts.');
    }
  };

  useEffect(() => {
    loadB2c();
  }, []);

  // Refresh the payout only by reading the queue. Never resubmit from a timer.
  const pending = b2cRows.some(row => row.status === 'PENDING' && row.daraja_mode === 'LIVE_DARAJA');
  useEffect(() => {
    if (!pending) return;
    let active = true;
    let reading = false;
    const refresh = async () => {
      if (document.hidden || reading) return;
      reading = true;
      try {
        const {transactions} = await apiFetch<{transactions: typeof b2cRows}>('/mpesa/b2c', {cache:'no-store'});
        if (!active) return;
        const changed = b2cRows.some(old => old.status === 'PENDING' &&
          transactions.some(row => row.id === old.id && row.status !== 'PENDING'));
        if (changed) {
          setB2cRows(transactions);
          onReload();
        }
      } catch {
        // A network interruption is not proof of failure. Keep the pending status.
      } finally {
        reading = false;
      }
    };
    const timer = window.setInterval(refresh,5000);
    document.addEventListener('visibilitychange',refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',refresh);
    };
  },[pending,b2cRows]);

  const trackPayout = (row: any) => {
    setLatestId(row.id);
    setB2cRows(rows => [row,...rows.filter(item => item.id !== row.id)]);
    onNotify('');
  };

  // Direct payouts (no loan, advance or payroll record behind them) are off unless the server enables them.
  const directAllowed = statusInfo?.directPayoutsEnabled !== false;
  const submitB2c = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!statusInfo?.isB2cLiveConfigured && statusInfo?.b2cEnv==='production') return onError('B2C is unavailable.');
    if (statusInfo?.b2cEnv==='production' && !window.confirm('Send a REAL payment of KES '+form.amountKes+' to '+form.recipientName+' ('+form.phone+') from '+statusInfo.b2cShortcode+'? '+(testExpense || !directAllowed ? 'Debit 5050 B2C Test Expense.' : 'Debit 1230 SME Working Capital Receivable.'))) return;
    setBusyKey('b2c-send');
    try {
      const res = await apiFetch<{ transaction: any; responseMessage: string }>('/mpesa/b2c/disburse', {
        method: 'POST',
        body: JSON.stringify({
          requestId,
          recipientName: form.recipientName,
          phone: form.phone,
          amountKes: Number(form.amountKes),
          sourceType: testExpense || !directAllowed ? 'B2C_TEST_EXPENSE' : 'DIRECT_DISBURSEMENT',
          commandId: form.commandId,
          occasion: form.occasion,
          remarks: form.remarks || undefined,
        }),
      });
      setOpenModal(false);
      setTestExpense(false);
      setRequestId(crypto.randomUUID());
      setForm({ recipientName: '', phone: '', amountKes: '', commandId: 'BusinessPayment', occasion: 'PAYOUT', remarks: '' });
      trackPayout(res.transaction);
      await loadB2c();
      onReload();
    } catch (err: any) {
      onError(err?.message || 'Failed to initiate M-Pesa B2C payout');
    } finally {
      setBusyKey(null);
    }
  };

  const payAdvance = async (a:typeof queue[number]) => {
    const label=statusInfo?.b2cEnv==='production'?'Send REAL M-Pesa payment':'Simulate payment';
    if (!window.confirm(label+' for '+a.advance_no+' of '+formatKes(a.amount_cents)+' to '+a.counterparty_name+' ('+a.account_ref+')?')) return;
    setBusyKey(a.id);
    try {
      const res=await apiFetch<{transaction: any}>('/mpesa/b2c/disburse',{method:'POST',body:JSON.stringify({
        requestId:crypto.randomUUID(),sourceType:'SALARY_ADVANCE',sourceId:a.id,amountKes:a.amount_cents/100,
        recipientName:a.counterparty_name,phone:a.account_ref,commandId:'SalaryPayment',remarks:a.advance_no
      })});
      trackPayout(res.transaction);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Check payout status before retrying.');
    } finally {
      await loadB2c();
      onReload();
      setBusyKey(null);
    }
  };

  const simulateB2c = async (id: string, outcome: 'SUCCESS' | 'FAILED') => {
    setBusyKey(`sim-${id}`);
    try {
      const res = await apiFetch<{ transaction: any }>(`/mpesa/b2c/${id}/simulate-callback`, {
        method: 'POST',
        body: JSON.stringify({ outcome }),
      });
      onNotify(`B2C ${res.transaction.conversation_id} updated to ${res.transaction.status}.`);
      await loadB2c();
      onReload();
    } catch (err: any) {
      onError(err?.message || 'Failed to simulate B2C callback');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-sm font-extrabold text-[#310264] inline-flex items-center gap-2">
              <Smartphone className="h-4 w-4 text-[#F86805]" /> M-Pesa B2C Disbursements
            </h2>
            <Badge tone={statusInfo?.isB2cLiveConfigured ? 'teal' : 'orange'}>
              {statusInfo?.isB2cLiveConfigured
                ? `${statusInfo.b2cEnv === 'production' ? 'PRODUCTION' : 'SANDBOX'} B2C (${statusInfo.b2cShortcode})`
                : statusInfo?.simulationEnabled ? 'SANDBOX SIMULATION' : 'B2C UNAVAILABLE'}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs text-[#5B4D72]">
            Send direct B2C payouts to M-Pesa recipients with automatic GL posting and reconciliation logging.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadB2c}
            className="inline-flex items-center gap-1 rounded-xl border border-[#E6E0F0] px-3 py-1.5 text-xs font-semibold text-[#310264] hover:bg-[#FAF8FD]"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Refresh B2C
          </button>
          {canPay && (statusInfo?.simulationEnabled || statusInfo?.isB2cLiveConfigured) && (
            <button
              type="button"
              onClick={() => setOpenModal(true)}
              className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-bold"
            >
              <ArrowUpRight className="h-3.5 w-3.5" /> Send via M-Pesa B2C
            </button>
          )}
        </div>
      </div>

      {latest && (
        <div role="status" className={'rounded-xl p-3 text-xs break-words ' + (latest.status === 'COMPLETED'
          ? 'bg-emerald-50 text-emerald-900' : latest.status === 'FAILED' ? 'bg-rose-50 text-rose-900' : 'bg-amber-50 text-amber-900')}>
          <strong>{formatKes(latest.amount_cents)} to +{latest.phone_msisdn} · {latest.status}</strong>
          <p>{latest.status === 'PENDING' ? 'Waiting for the M-Pesa result. Do not send again.'
            : latest.status === 'COMPLETED' ? 'Receipt ' + latest.mpesa_receipt_no
            : latest.status === 'TIMEOUT' ? 'No final result. Reconcile before retrying.'
            : 'M-Pesa ' + latest.result_code + ' · ' + latest.result_desc}</p>
          <p>Reference {latest.conversation_id}</p>
        </div>
      )}

      {queue.length>0 && <section className="space-y-2 text-sm">
        <h3 className="font-bold">Approved salary advances</h3>
        {!salaryEnabled && <p>Live salary payouts are paused.</p>}
        {queue.map(a=><div key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-violet-50 p-3">
          <span className="break-all">{a.advance_no} · {a.counterparty_name} · {a.account_ref} · {formatKes(a.amount_cents)}</span>
          {canPay && salaryEnabled && (statusInfo?.simulationEnabled || statusInfo?.isB2cLiveConfigured) &&
            <button className="rc-btn-orange" type="button" disabled={!!busyKey} onClick={()=>payAdvance(a)}>Review salary payout</button>}
        </div>)}
      </section>}
      <div className="overflow-x-auto rounded-xl border border-[#E6E0F0]">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
            <tr>
              <th className="px-3 py-2">Conversation ID</th>
              <th className="px-3 py-2">Recipient / MSISDN</th>
              <th className="px-3 py-2">Command &amp; Mode</th>
              <th className="px-3 py-2 text-right">Amount</th>
              <th className="px-3 py-2">M-Pesa Receipt</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E6E0F0]">
            {b2cRows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-6 text-center text-[#5B4D72]">
                  No M-Pesa B2C disbursements recorded yet. Click &ldquo;Send via M-Pesa B2C&rdquo; to initiate a payout.
                </td>
              </tr>
            ) : (
              b2cRows.map((row) => (
                <tr key={row.id} className="hover:bg-[#FAF8FD]">
                  <td className="px-3 py-2.5 font-mono-num font-bold text-[#310264]">{row.conversation_id}</td>
                  <td className="px-3 py-2.5">
                    <div className="font-semibold text-[#1A0D2E]">{row.recipient_name || 'Recipient'}</div>
                    <div className="font-mono-num text-[11px] text-[#5B4D72]">+{row.phone_msisdn}</div>
                  </td>
                  <td className="px-3 py-2.5">
                    <div>{row.command_id}</div>
                    <div className="text-[10px] text-[#5B4D72]">{row.daraja_mode}</div>
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono-num font-bold text-[#310264]">
                    {formatKes(row.amount_cents)}
                  </td>
                  <td className="px-3 py-2.5 font-mono-num text-[#087F8C]">{row.mpesa_receipt_no || '—'}</td>
                  <td className="px-3 py-2.5">
                    <Badge tone={mpesaBadgeTone(row.status)}>{row.status}</Badge>
                  </td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap">
                    {row.status === 'PENDING' && row.daraja_mode === 'SANDBOX_SIMULATED' && statusInfo?.simulationEnabled && canPay ? (
                      <div className="inline-flex gap-1">
                        <button
                          type="button"
                          disabled={busyKey === `sim-${row.id}`}
                          onClick={() => simulateB2c(row.id, 'SUCCESS')}
                          className="rounded-lg bg-[#087F8C] px-2.5 py-1 text-[11px] font-bold text-white hover:bg-[#06636D] disabled:opacity-50"
                        >
                          Simulate Settle
                        </button>
                        <button
                          type="button"
                          disabled={busyKey === `sim-${row.id}`}
                          onClick={() => simulateB2c(row.id, 'FAILED')}
                          className="rounded-lg border border-rose-200 px-2 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                        >
                          Fail
                        </button>
                      </div>
                    ) : (
                      <span className="text-[11px] text-[#5B4D72]">{row.status === 'PENDING'
                        ? 'Awaiting confirmation' : row.status === 'FAILED' ? row.result_code + ' · ' + row.result_desc
                        : row.result_desc || row.status}</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={openModal}
        onClose={() => setOpenModal(false)}
        title="Send Money via Safaricom M-Pesa B2C"
        subtitle="Disburses via /mpesa/b2c/v3/paymentrequest and updates GL & reconciliations on settlement."
      >
        <form onSubmit={submitB2c} className="space-y-3 text-xs">
          <label className="block rounded-xl bg-amber-50 p-3 text-[#310264]">
            <input type="checkbox" className="mr-2" checked={testExpense || !directAllowed} disabled={!directAllowed} onChange={e=>{
              setTestExpense(e.target.checked);
              setForm({...form,commandId:'BusinessPayment',occasion:e.target.checked?'B2C TEST':'PAYOUT'});
            }} />
            <strong>Book as B2C test expense (5050)</strong>
            <span className="mt-1 block">{!directAllowed ? 'Only small test payments can be sent here. Pay loans, salary advances and payroll from their own screens.' : testExpense ? 'Real funds will be sent. No loan or payroll deduction will be created.' : 'Standard payments debit SME working capital receivable (1230).'}</span>
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Recipient Name</label>
              <input
                required
                value={form.recipientName}
                onChange={(e) => setForm({ ...form, recipientName: e.target.value })}
                placeholder="e.g., Kevin Otieno"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">M-Pesa Phone (Safaricom)</label>
              <input
                required
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
                placeholder="0712345678 or +254712345678"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Amount (KES, min 10)</label>
              <input
                required
                type="number"
                min={10}
                value={form.amountKes}
                onChange={(e) => setForm({ ...form, amountKes: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num font-bold"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Daraja CommandID</label>
              <select
                disabled={testExpense || !directAllowed}
                value={form.commandId}
                onChange={(e) => setForm({ ...form, commandId: e.target.value as any })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="BusinessPayment">BusinessPayment</option>
                <option value="SalaryPayment">SalaryPayment</option>
                <option value="PromotionPayment">PromotionPayment</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Occasion</label>
              <input
                value={form.occasion}
                onChange={(e) => setForm({ ...form, occasion: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block font-bold text-[#310264]">Remarks</label>
            <input
              value={form.remarks}
              onChange={(e) => setForm({ ...form, remarks: e.target.value })}
              placeholder="Disbursement reference / narration..."
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setOpenModal(false)}
              className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busyKey === 'b2c-send'}
              className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-bold disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" /> {busyKey === 'b2c-send' ? 'Dispatching...' : 'Send M-Pesa B2C'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

export const MpesaInboundPanel: React.FC<{
  facilities: any[];
  canPay: boolean;
  canEdit: boolean;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}> = ({ facilities, canPay, canEdit, onReload, onNotify, onError }) => {
  const [statusInfo, setStatusInfo] = useState<DarajaStatusInfo | null>(null);
  const [stkRows, setStkRows] = useState<any[]>([]);
  const [c2bRows, setC2bRows] = useState<any[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [stkModalOpen, setStkModalOpen] = useState(false);
  const [stkForm, setStkForm] = useState({ facilityId: '', phone: '', amountKes: '' });

  const [simC2bOpen, setSimC2bOpen] = useState(false);
  const [simC2bForm, setSimC2bForm] = useState({ billRefNumber: '', phone: '0712345678', amountKes: '', payerName: '' });

  const [allocTarget, setAllocTarget] = useState<any | null>(null);
  const [allocFacilityId, setAllocFacilityId] = useState('');
  const [allocNotes, setAllocNotes] = useState('');

  const activeFacilities = facilities.filter((f) => f.status !== 'SETTLED' && f.status !== 'WRITTEN_OFF');

  const loadInbound = async () => {
    try {
      const [st, stkRes, c2bRes] = await Promise.all([
        apiFetch<DarajaStatusInfo>('/mpesa/status'),
        apiFetch<{ requests: any[] }>('/mpesa/stk'),
        apiFetch<{ transactions: any[] }>('/mpesa/c2b'),
      ]);
      setStatusInfo(st);
      setStkRows(stkRes.requests || []);
      setC2bRows(c2bRes.transactions || []);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Unable to load M-Pesa receipts.');
    }
  };

  useEffect(() => {
    loadInbound();
  }, []);

  const submitAdminStk = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyKey('stk-push');
    try {
      const res = await apiFetch<{ stkRequest: any; customerMessage: string }>('/mpesa/stk/initiate', {
        method: 'POST',
        body: JSON.stringify({
          paymentPurpose: 'FACILITY_REPAYMENT',
          facilityId: stkForm.facilityId,
          phone: stkForm.phone,
          amountKes: Number(stkForm.amountKes),
        }),
      });
      setStkModalOpen(false);
      setStkForm({ facilityId: '', phone: '', amountKes: '' });
      onNotify(`STK Push sent (${res.stkRequest.checkout_request_id}): ${res.customerMessage}`);
      await loadInbound();
      onReload();
    } catch (err: any) {
      onError(err?.message || 'Failed to initiate M-Pesa STK Push');
    } finally {
      setBusyKey(null);
    }
  };

  const queryStk = async (id: string) => {
    setBusyKey(`stk-q-${id}`);
    try {
      const res = await apiFetch<{ queryMessage: string; settledNow: boolean }>(`/mpesa/stk/${id}/query`, {
        method: 'POST',
      });
      onNotify(res.queryMessage);
      await loadInbound();
      if (res.settledNow) onReload();
    } catch (err: any) {
      onError(err?.message || 'STK status query failed');
    } finally {
      setBusyKey(null);
    }
  };

  const simulateStk = async (id: string) => {
    setBusyKey(`stk-sim-${id}`);
    try {
      const res = await apiFetch<{ stkRequest: any }>(`/mpesa/stk/${id}/simulate-callback`, {
        method: 'POST',
        body: JSON.stringify({ outcome: 'ACCEPT' }),
      });
      onNotify(`STK settled cleanly (${res.stkRequest.mpesa_receipt_no}).`);
      await loadInbound();
      onReload();
    } catch (err: any) {
      onError(err?.message || 'STK simulation failed');
    } finally {
      setBusyKey(null);
    }
  };

  const registerC2bUrls = async () => {
    setBusyKey('c2b-reg');
    try {
      const res = await apiFetch<{ darajaMode: string; responseDescription: string }>('/mpesa/c2b/register-urls', {
        method: 'POST',
      });
      onNotify(`${res.darajaMode}: ${res.responseDescription}`);
    } catch (err: any) {
      onError(err?.message || 'Failed to register C2B URLs');
    } finally {
      setBusyKey(null);
    }
  };

  const submitSimC2b = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyKey('c2b-sim');
    try {
      const res = await apiFetch<{ transaction: any }>('/mpesa/c2b/simulate', {
        method: 'POST',
        body: JSON.stringify({
          billRefNumber: simC2bForm.billRefNumber,
          phone: simC2bForm.phone,
          amountKes: Number(simC2bForm.amountKes),
          payerName: simC2bForm.payerName || undefined,
        }),
      });
      setSimC2bOpen(false);
      setSimC2bForm({ billRefNumber: '', phone: '0712345678', amountKes: '', payerName: '' });
      onNotify(
        `Recorded C2B ${res.transaction.trans_id} — Status: ${res.transaction.allocation_status}`
      );
      await loadInbound();
      onReload();
    } catch (err: any) {
      onError(err?.message || 'C2B simulation failed');
    } finally {
      setBusyKey(null);
    }
  };

  const submitAllocateSuspense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allocTarget || !allocFacilityId) return;
    setBusyKey(`alloc-${allocTarget.id}`);
    try {
      const res = await apiFetch<{message:string}>(`/mpesa/c2b/${allocTarget.id}/allocate`, {
        method: 'POST',
        body: JSON.stringify({ facilityId: allocFacilityId, notes: allocNotes }),
      });
      setAllocTarget(null);
      setAllocFacilityId('');
      setAllocNotes('');
      onNotify(res.message);
      await loadInbound();
      onReload();
    } catch (err: any) {
      onError(err?.message || 'Failed to allocate suspense C2B payment');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* STK Push Card */}
      <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="font-display text-sm font-extrabold text-[#310264] inline-flex items-center gap-2">
                <Smartphone className="h-4 w-4 text-[#9403AC]" /> Lipa Na M-Pesa STK Push &amp; Query
              </h2>
              <Badge tone={statusInfo?.isStkLiveConfigured ? 'teal' : 'orange'}>
                {statusInfo?.isStkLiveConfigured ? 'LIVE DARAJA STK' : statusInfo?.simulationEnabled ? 'SANDBOX STK' : 'STK UNAVAILABLE'}
              </Badge>
            </div>
            <p className="mt-0.5 text-xs text-[#5B4D72]">
              Prompt customer M-Pesa PINs from Admin and query pending checkout statuses directly via Daraja.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadInbound}
              className="inline-flex items-center gap-1 rounded-xl border border-[#E6E0F0] px-3 py-1.5 text-xs font-semibold text-[#310264]"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
            {canPay && (statusInfo?.simulationEnabled || statusInfo?.isStkLiveConfigured) && (
              <button
                type="button"
                onClick={() => {
                  setStkForm({
                    facilityId: activeFacilities[0]?.id || '',
                    phone: '',
                    amountKes: '',
                  });
                  setStkModalOpen(true);
                }}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-bold"
              >
                <Send className="h-3.5 w-3.5" /> Push M-Pesa STK
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-[#E6E0F0]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
              <tr>
                <th className="px-3 py-2">Checkout Ref</th>
                <th className="px-3 py-2">Obligor / Phone</th>
                <th className="px-3 py-2">Account Ref</th>
                <th className="px-3 py-2 text-right">Amount</th>
                <th className="px-3 py-2">Receipt</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6E0F0]">
              {stkRows.slice(0, 10).map((r) => (
                <tr key={r.id} className="hover:bg-[#FAF8FD]">
                  <td className="px-3 py-2 font-mono-num font-semibold text-[#310264]">{r.checkout_request_id}</td>
                  <td className="px-3 py-2">
                    <div className="font-semibold text-[#1A0D2E]">{r.obligor_name}</div>
                    <div className="font-mono-num text-[11px] text-[#5B4D72]">+{r.phone_msisdn}</div>
                  </td>
                  <td className="px-3 py-2 font-mono-num">{r.account_reference}</td>
                  <td className="px-3 py-2 text-right font-mono-num font-bold text-[#310264]">{formatKes(r.amount_cents)}</td>
                  <td className="px-3 py-2 font-mono-num text-[#087F8C]">{r.mpesa_receipt_no || '—'}</td>
                  <td className="px-3 py-2"><Badge tone={mpesaBadgeTone(r.status)}>{r.status}</Badge></td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {r.status === 'PENDING' ? (
                      <div className="inline-flex gap-1">
                        <button
                          type="button"
                          disabled={busyKey === `stk-q-${r.id}`}
                          onClick={() => queryStk(r.id)}
                          className="rounded-lg border border-[#E6E0F0] px-2 py-1 text-[11px] font-semibold text-[#310264] hover:border-[#9403AC]"
                        >
                          Query Status
                        </button>
                        {r.daraja_mode === 'SANDBOX_SIMULATED' && statusInfo?.simulationEnabled && canPay && (
                          <button
                            type="button"
                            disabled={busyKey === `stk-sim-${r.id}`}
                            onClick={() => simulateStk(r.id)}
                            className="rounded-lg bg-[#087F8C] px-2 py-1 text-[11px] font-bold text-white"
                          >
                            Confirm Sandbox
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="text-[11px] text-[#5B4D72]">{r.daraja_mode}</span>
                    )}
                  </td>
                </tr>
              ))}
              {stkRows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-5 text-center text-[#5B4D72]">No STK Push requests recorded yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* C2B Paybill Stream */}
      <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="font-display text-sm font-extrabold text-[#310264] inline-flex items-center gap-2">
                <ArrowDownLeft className="h-4 w-4 text-[#087F8C]" /> M-Pesa C2B Paybill {statusInfo?.shortcode}
              </h2>
              <Badge tone={statusInfo?.isC2bLiveConfigured ? 'teal' : 'orange'}>
                {statusInfo?.isC2bLiveConfigured ? (statusInfo.c2bRegistered ? 'URLS REGISTERED' : 'REGISTRATION UNVERIFIED') : statusInfo?.simulationEnabled ? 'SANDBOX C2B' : 'C2B UNAVAILABLE'}
              </Badge>
            </div>
            <p className="mt-0.5 text-xs text-[#5B4D72]">
              Working Capital paybill payments match by loan account. Check pending payments against the original receipt and submit a match for independent approval.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (statusInfo?.isC2bLiveConfigured || statusInfo?.simulationEnabled) && (
              <button
                type="button"
                disabled={busyKey === 'c2b-reg'}
                onClick={registerC2bUrls}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 text-xs font-semibold text-[#310264] hover:border-[#9403AC] disabled:opacity-50"
              >
                Register C2B URLs
              </button>
            )}
            {canPay && statusInfo?.simulationEnabled && !(statusInfo.isC2bLiveConfigured && statusInfo.env === 'production') && (
              <button
                type="button"
                onClick={() => setSimC2bOpen(true)}
                className="rc-btn-orange rounded-xl px-3.5 py-1.5 text-xs font-bold"
              >
                Simulate Paybill C2B
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-[#E6E0F0]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
              <tr>
                <th className="px-3 py-2">TransID</th>
                <th className="px-3 py-2">Payer &amp; MSISDN</th>
                <th className="px-3 py-2">BillRef / Channel</th>
                <th className="px-3 py-2 text-right">Amount</th>
                <th className="px-3 py-2">Matched Facility / Receipt</th>
                <th className="px-3 py-2">Allocation</th>
                <th className="px-3 py-2 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6E0F0]">
              {c2bRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-[#5B4D72]">
                    No C2B Paybill webhook or Pull API records captured yet.
                  </td>
                </tr>
              ) : (
                c2bRows.map((c) => (
                  <tr key={c.id} className="hover:bg-[#FAF8FD]">
                    <td className="px-3 py-2.5 font-mono-num font-bold text-[#310264]">{c.trans_id}</td>
                    <td className="px-3 py-2.5">
                      <div className="font-semibold text-[#1A0D2E]">{c.payer_name || 'M-Pesa Payer'}</div>
                      <div className="font-mono-num text-[11px] text-[#5B4D72]">+{c.msisdn}</div>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-mono-num font-semibold text-[#310264]">{c.bill_ref_number}</div>
                      <div className="text-[10px] text-[#5B4D72]">{c.source_channel}</div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono-num font-bold text-[#310264]">{formatKes(c.amount_cents)}</td>
                    <td className="px-3 py-2.5 font-mono-num text-[11px]">
                      {c.facility_no ? (
                        <span className="text-[#087F8C] font-bold">{c.facility_no} · {c.receipt_no}</span>
                      ) : (
                        <span className="text-[#A30653]">GL 2200 Suspense</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5"><Badge tone={mpesaBadgeTone(c.allocation_status)}>{c.allocation_status}</Badge></td>
                    <td className="px-3 py-2.5 text-right">
                      {c.allocation_status !== 'ALLOCATED' && canEdit && canPay ? (
                        <button
                          type="button"
                          onClick={() => {
                            setAllocTarget(c);
                            setAllocFacilityId('');
                            setAllocNotes('');
                          }}
                          className="rounded-lg bg-[#310264] px-2.5 py-1 text-[11px] font-bold text-white hover:bg-[#9403AC]"
                        >
                          Allocate
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#087F8C]">
                          {c.allocation_status === 'ALLOCATED' ? <><CheckCircle2 className="h-3.5 w-3.5" /> Allocated</> : 'Awaiting allocation'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Admin STK Push Modal */}
      <Modal
        open={stkModalOpen}
        onClose={() => setStkModalOpen(false)}
        title="Initiate Admin M-Pesa STK Push"
        subtitle="Prompts customer phone to authorize immediate Paybill repayment."
      >
        <form onSubmit={submitAdminStk} className="space-y-3 text-xs">
          <div>
            <label className="mb-1 block font-bold text-[#310264]">Target Facility</label>
            <select
              required
              value={stkForm.facilityId}
              onChange={(e) => setStkForm({ ...stkForm, facilityId: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              {activeFacilities.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.account_no} · {f.facility_no} — {f.obligor_name} (Bal: {formatKes(f.outstanding_principal_cents)})
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Payer Phone</label>
              <input
                required
                value={stkForm.phone}
                onChange={(e) => setStkForm({ ...stkForm, phone: e.target.value })}
                placeholder="0712345678"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Amount (KES)</label>
              <input
                required
                type="number"
                min={1}
                value={stkForm.amountKes}
                onChange={(e) => setStkForm({ ...stkForm, amountKes: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num font-bold"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setStkModalOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold">
              Cancel
            </button>
            <button type="submit" disabled={busyKey === 'stk-push'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">
              {busyKey === 'stk-push' ? 'Sending...' : 'Send STK Prompt'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Sandbox C2B Simulator Modal */}
      <Modal
        open={simC2bOpen}
        onClose={() => setSimC2bOpen(false)}
        title="Simulate M-Pesa C2B Paybill Payment"
        subtitle="Test BillRef auto-matching or Suspense 2200 landing cleanly in Sandbox mode."
      >
        <form onSubmit={submitSimC2b} className="space-y-3 text-xs">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">BillRefNumber (loan account)</label>
              <input
                required
                value={simC2bForm.billRefNumber}
                onChange={(e) => setSimC2bForm({ ...simC2bForm, billRefNumber: e.target.value })}
                placeholder="e.g., RC-WC-2026-002 or UNKNOWN-REF"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Amount (KES)</label>
              <input
                required
                type="number"
                min={1}
                value={simC2bForm.amountKes}
                onChange={(e) => setSimC2bForm({ ...simC2bForm, amountKes: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num font-bold"
              />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Payer Phone</label>
              <input
                required
                value={simC2bForm.phone}
                onChange={(e) => setSimC2bForm({ ...simC2bForm, phone: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Payer Name</label>
              <input
                value={simC2bForm.payerName}
                onChange={(e) => setSimC2bForm({ ...simC2bForm, payerName: e.target.value })}
                placeholder="Optional payer full name"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setSimC2bOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold">
              Cancel
            </button>
            <button type="submit" disabled={busyKey === 'c2b-sim'} className="rc-btn-orange rounded-xl px-4 py-2 font-bold disabled:opacity-50">
              Record C2B Inflow
            </button>
          </div>
        </form>
      </Modal>

      {/* Allocate Suspense C2B Modal */}
      <Modal
        open={!!allocTarget}
        onClose={() => setAllocTarget(null)}
        title={allocTarget ? `Allocate Suspense C2B ${allocTarget.trans_id}` : ''}
        subtitle={allocTarget ? `Amount: ${formatKes(allocTarget.amount_cents)} · Ref: ${allocTarget.bill_ref_number}` : ''}
      >
        {allocTarget && (
          <form onSubmit={submitAllocateSuspense} className="space-y-3 text-xs">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Allocate To Facility</label>
              <select
                required
                value={allocFacilityId}
                onChange={(e) => setAllocFacilityId(e.target.value)}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="">Select loan account</option>
                {activeFacilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.account_no} · {f.facility_no} — {f.obligor_name} (Bal: {formatKes(f.outstanding_principal_cents)})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Allocation Notes</label>
              <input
                value={allocNotes}
                onChange={(e) => setAllocNotes(e.target.value)}
                placeholder="Matched payer confirmation / bank trace..."
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setAllocTarget(null)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold">
                Cancel
              </button>
              <button type="submit" disabled={busyKey === `alloc-${allocTarget.id}`} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
                Submit match for approval
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
};

export const MpesaReconcilePullPanel: React.FC<{
  canEdit: boolean;
  canResolve: boolean;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}> = ({ canEdit, canResolve, onReload, onNotify, onError }) => {
  const [statusInfo, setStatusInfo] = useState<DarajaStatusInfo | null>(null);
  const [logs, setLogs] = useState<any[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [pullOpen, setPullOpen] = useState(false);
  const [pullRange, setPullRange] = useState({ startDate: '', endDate: '' });

  const [txOpen, setTxOpen] = useState(false);
  const [txForm, setTxForm] = useState({ receiptCode: '', amountKes: '', phone: '', billRefNumber: '', recordIfMissing: false });

  const loadPull = async () => {
    try {
      const [st, l] = await Promise.all([
        apiFetch<DarajaStatusInfo>('/mpesa/status'),
        apiFetch<{ logs: any[] }>('/mpesa/pull/logs'),
      ]);
      setStatusInfo(st);
      setLogs(l.logs || []);
    } catch {
      // ignore if restricted
    }
  };

  useEffect(() => {
    loadPull();
  }, []);

  const registerPull = async () => {
    setBusyKey('pull-reg');
    try {
      const res = await apiFetch<{ message: string }>('/mpesa/pull/register', { method: 'POST' });
      onNotify(res.message);
      await loadPull();
    } catch (err: any) {
      onError(err?.message || 'Pull registration failed');
    } finally {
      setBusyKey(null);
    }
  };

  const runPullQuery = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyKey('pull-query');
    try {
      const res = await apiFetch<{ transactionsFound: number; newlyRecorded: number; alreadyRecorded: number }>('/mpesa/pull/query', {
        method: 'POST',
        body: JSON.stringify({
          startDate: pullRange.startDate || undefined,
          endDate: pullRange.endDate || undefined,
        }),
      });
      setPullOpen(false);
      onNotify(
        `Pull API found ${res.transactionsFound} tx (${res.newlyRecorded} newly recorded, ${res.alreadyRecorded} already present).`
      );
      await loadPull();
      onReload();
    } catch (err: any) {
      onError(err?.message || 'Pull query failed');
    } finally {
      setBusyKey(null);
    }
  };

  const runTxVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyKey('tx-verify');
    try {
      const res = await apiFetch<{ message: string; recordedC2b: any }>('/mpesa/tx-status/query', {
        method: 'POST',
        body: JSON.stringify(txForm),
      });
      setTxOpen(false);
      onNotify(res.message);
      await loadPull();
      if (res.recordedC2b) onReload();
    } catch (err: any) {
      onError(err?.message || 'Transaction status verification failed');
    } finally {
      setBusyKey(null);
    }
  };

  const runAutoReconcile = async () => {
    setBusyKey('auto-rec');
    try {
      const res = await apiFetch<{ scanned: number; matched: number; stillUnmatched: number }>('/mpesa/reconcile/auto', {
        method: 'POST',
      });
      onNotify(
        `Auto-reconciliation scanned ${res.scanned} open M-Pesa entries: ${res.matched} matched, ${res.stillUnmatched} remaining.`
      );
      onReload();
    } catch (err: any) {
      onError(err?.message || 'Auto-reconciliation failed');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="font-display text-sm font-extrabold text-[#310264] inline-flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-[#087F8C]" /> M-Pesa Pull Recovery, Transaction Verification &amp; Auto-Reconcile
            </h2>
            <Badge tone={statusInfo?.isPullLiveConfigured ? 'teal' : 'orange'}>
              {statusInfo?.isPullLiveConfigured ? 'LIVE PULL API' : statusInfo?.simulationEnabled ? 'SANDBOX PULL' : 'PULL UNAVAILABLE'}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs text-[#5B4D72]">
            Recover missed Paybill inflows up to 48 hours via Daraja Pull API, verify missing receipt codes via Transaction Status, and auto-reconcile statements.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <>
              <button
                type="button"
                disabled={busyKey === 'pull-reg' || !(statusInfo?.isPullLiveConfigured || statusInfo?.simulationEnabled)}
                onClick={registerPull}
                className="rounded-xl border border-[#E6E0F0] px-3 py-1.5 text-xs font-semibold text-[#310264] hover:border-[#9403AC] disabled:opacity-50"
              >
                Register Pull API
              </button>
              <button
                type="button"
                disabled={!(statusInfo?.isPullLiveConfigured || statusInfo?.simulationEnabled)} onClick={() => setPullOpen(true)}
                className="rounded-xl bg-[#310264] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#9403AC]"
              >
                Pull Missing Payments (48h)
              </button>
              <button
                type="button"
                onClick={() => setTxOpen(true)}
                className="inline-flex items-center gap-1 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 text-xs font-semibold text-[#310264] hover:border-[#9403AC]"
              >
                <Search className="h-3.5 w-3.5" /> Verify Receipt Code
              </button>
            </>
          )}
          {canResolve && (
            <button
              type="button"
              disabled={busyKey === 'auto-rec'}
              onClick={runAutoReconcile}
              className="rc-btn-orange rounded-xl px-3.5 py-1.5 text-xs font-bold disabled:opacity-50"
            >
              {busyKey === 'auto-rec' ? 'Matching...' : 'Run M-Pesa Auto-Reconcile'}
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-[#E6E0F0]">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
            <tr>
              <th className="px-3 py-2">Operation</th>
              <th className="px-3 py-2">Query Ref / Window</th>
              <th className="px-3 py-2 text-right">Found</th>
              <th className="px-3 py-2 text-right">Newly Recorded</th>
              <th className="px-3 py-2 text-right">Deduplicated</th>
              <th className="px-3 py-2">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E6E0F0]">
            {logs.slice(0, 8).map((l) => (
              <tr key={l.id} className="hover:bg-[#FAF8FD]">
                <td className="px-3 py-2 font-bold text-[#310264]">{l.pull_type}</td>
                <td className="px-3 py-2 font-mono-num text-[11px] text-[#5B4D72]">
                  {l.query_ref} {l.start_date ? `(${l.start_date.slice(0, 10)} → ${(l.end_date || '').slice(0, 10)})` : ''}
                </td>
                <td className="px-3 py-2 text-right font-mono-num">{l.transactions_found}</td>
                <td className="px-3 py-2 text-right font-mono-num font-bold text-[#087F8C]">{l.newly_recorded}</td>
                <td className="px-3 py-2 text-right font-mono-num text-[#5B4D72]">{l.already_recorded}</td>
                <td className="px-3 py-2"><Badge tone={mpesaBadgeTone(l.status)}>{l.status}</Badge></td>
              </tr>
            ))}
            {logs.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-5 text-center text-[#5B4D72]">
                  No Pull API or Transaction Status verification runs recorded yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Pull Query Modal */}
      <Modal
        open={pullOpen}
        onClose={() => setPullOpen(false)}
        title="Pull Missing M-Pesa Transactions"
        subtitle="Queries Safaricom Pull API (/pulltransactions/v1/query) over the past 48 hours and records unlogged inflows idempotently."
      >
        <form onSubmit={runPullQuery} className="space-y-3 text-xs">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Start Timestamp (Optional)</label>
              <input
                value={pullRange.startDate}
                onChange={(e) => setPullRange({ ...pullRange, startDate: e.target.value })}
                placeholder="YYYY-MM-DD HH:mm:ss (defaults 48h ago)"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">End Timestamp (Optional)</label>
              <input
                value={pullRange.endDate}
                onChange={(e) => setPullRange({ ...pullRange, endDate: e.target.value })}
                placeholder="YYYY-MM-DD HH:mm:ss (defaults now)"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setPullOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold">
              Cancel
            </button>
            <button type="submit" disabled={busyKey === 'pull-query'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
              {busyKey === 'pull-query' ? 'Pulling...' : 'Run Pull Query'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Verify Receipt Code Modal */}
      <Modal
        open={txOpen}
        onClose={() => setTxOpen(false)}
        title="Verify M-Pesa Receipt Code (Transaction Status)"
        subtitle="Checks ledger & queries Daraja /mpesa/transactionstatus/v1/query for payments that did not reflect."
      >
        <form onSubmit={runTxVerify} className="space-y-3 text-xs">
          <div>
            <label className="mb-1 block font-bold text-[#310264]">M-Pesa Receipt / TransID Code</label>
            <input
              required
              value={txForm.receiptCode}
              onChange={(e) => setTxForm({ ...txForm, receiptCode: e.target.value.toUpperCase() })}
              placeholder="e.g., SGH89KL2P1"
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num font-bold uppercase"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">BillRef (if missing)</label>
              <input
                value={txForm.billRefNumber}
                onChange={(e) => setTxForm({ ...txForm, billRefNumber: e.target.value })}
                placeholder="e.g., RC-WC-2026-002"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Amount KES</label>
              <input
                type="number"
                value={txForm.amountKes}
                onChange={(e) => setTxForm({ ...txForm, amountKes: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Phone MSISDN</label>
              <input
                value={txForm.phone}
                onChange={(e) => setTxForm({ ...txForm, phone: e.target.value })}
                placeholder="0712345678"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
          </div>
          {statusInfo?.simulationEnabled && <label className="flex items-center gap-2 text-[#310264] font-semibold">
            <input
              type="checkbox"
              checked={txForm.recordIfMissing}
              onChange={(e) => setTxForm({ ...txForm, recordIfMissing: e.target.checked })}
            />
            Record into ledger immediately if verified missing (Sandbox / verified recovery)
          </label>}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setTxOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold">
              Cancel
            </button>
            <button type="submit" disabled={busyKey === 'tx-verify'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
              {busyKey === 'tx-verify' ? 'Verifying...' : 'Verify Transaction Status'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
