import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Lock,
  ShieldCheck,
  Smartphone,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';
import { Badge } from './Badge';

export interface StkPushSession {
  id: string;
  checkout_request_id: string;
  merchant_request_id?: string;
  phone_msisdn: string;
  account_reference: string;
  amount_cents: number;
  daraja_mode: 'LIVE_DARAJA' | 'SANDBOX_SIMULATED';
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
  result_code?: number | null;
  result_desc?: string | null;
  mpesa_receipt_no?: string | null;
  settlement_summary?: any;
  paybillShortcode?: string;
}

interface MpesaStkPushModalProps {
  session: StkPushSession | null;
  onClose: () => void;
  onCompleted: (completedSession: StkPushSession) => void;
}

export const MpesaStkPushModal: React.FC<MpesaStkPushModalProps> = ({
  session,
  onClose,
  onCompleted,
}) => {
  const [current, setCurrent] = useState<StkPushSession | null>(session);
  const [simulating, setSimulating] = useState<'ACCEPT' | 'CANCEL' | 'INSUFFICIENT_FUNDS' | null>(
    null
  );
  const [simError, setSimError] = useState<string | null>(null);
  const completedNotifiedRef = useRef<string | null>(null);

  useEffect(() => {
    setCurrent(session);
    setSimError(null);
    completedNotifiedRef.current = null;
  }, [session?.id]);

  // Notify parent exactly once when status reaches COMPLETED
  useEffect(() => {
    if (
      current &&
      current.status === 'COMPLETED' &&
      completedNotifiedRef.current !== current.id
    ) {
      completedNotifiedRef.current = current.id;
      onCompleted(current);
    }
  }, [current, onCompleted]);

  // Poll every 2 seconds while awaiting handset PIN confirmation
  useEffect(() => {
    if (!current || current.status !== 'PENDING') return;
    let active = true, tick = 0;
    const timer = window.setInterval(async () => {
      try {
        // Now and then ask Safaricom directly, in case its cancel or failure message never reached us.
        const ask = ++tick % 10 === 0 && current.daraja_mode === 'LIVE_DARAJA';
        const res = await apiFetch<{ stkRequest: StkPushSession }>(`/mpesa/stk/${current.id}${ask ? '/query' : ''}`, ask ? { method: 'POST' } : undefined);
        if (active && res?.stkRequest) {
          setCurrent(res.stkRequest);
        }
      } catch {
        // Keep polling gracefully
      }
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [current?.id, current?.status]);

  if (!current) return null;

  const handleSimulateOutcome = async (outcome: 'ACCEPT' | 'CANCEL' | 'INSUFFICIENT_FUNDS') => {
    setSimError(null);
    setSimulating(outcome);
    try {
      const res = await apiFetch<{ stkRequest: StkPushSession }>(
        `/mpesa/stk/${current.id}/simulate-callback`,
        {
          method: 'POST',
          body: JSON.stringify({ outcome }),
        }
      );
      if (res?.stkRequest) {
        setCurrent(res.stkRequest);
      }
    } catch (err: unknown) {
      setSimError(err instanceof Error ? err.message : 'Failed to process STK response');
    } finally {
      setSimulating(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 backdrop-blur-xs p-4">
      <div className="w-full max-w-md overflow-hidden rounded-3xl border border-emerald-200 bg-white shadow-2xl text-xs">
        {/* Safaricom M-Pesa Branded Header */}
        <div className="bg-gradient-to-r from-[#1F5F30] via-[#126430] to-[#126430] px-5 py-4 text-white flex items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider">
                <Smartphone className="w-3 h-3" /> Safaricom M-Pesa STK Push
              </span>
              <Badge tone={current.daraja_mode === 'LIVE_DARAJA' ? 'green' : 'gold'}>
                {current.daraja_mode === 'LIVE_DARAJA' ? 'LIVE DARAJA' : 'SANDBOX MODE'}
              </Badge>
            </div>
            <h3 className="font-display text-lg font-extrabold tracking-tight">
              {current.status === 'PENDING'
                ? 'Waiting for M-Pesa PIN...'
                : current.status === 'COMPLETED'
                ? 'M-Pesa Payment Confirmed'
                : current.status === 'CANCELLED'
                ? 'Prompt Cancelled on Handset'
                : 'M-Pesa Prompt Failed'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-emerald-50 hover:bg-white/15"
            aria-label="Close STK Push modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Prompt Metadata Card */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[#4A5878]">Amount Requested</span>
              <span className="font-display text-xl font-extrabold tabular-nums text-[#047857]">
                {formatKes(current.amount_cents)}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-[#DCE4F2] pt-2.5 text-[11px]">
              <div>
                <span className="text-[#4A5878] block">M-Pesa Phone</span>
                <strong className="font-mono text-[#162E6E]">+{current.phone_msisdn}</strong>
              </div>
              <div>
                <span className="text-[#4A5878] block">Paybill / Account Ref</span>
                <strong className="font-mono text-[#162E6E]">
                  {current.paybillShortcode || '4092811'} &bull; {current.account_reference}
                </strong>
              </div>
              <div className="col-span-2">
                <span className="text-[#4A5878] block">Checkout Request ID</span>
                <code className="font-mono text-[10px] text-[#162E6E]">
                  {current.checkout_request_id}
                </code>
              </div>
            </div>
          </div>

          {simError && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-800">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{simError}</span>
            </div>
          )}

          {/* Status Body */}
          {current.status === 'PENDING' && (
            <div className="space-y-4">
              <div className="flex items-start gap-3 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3.5 text-emerald-950">
                <Loader2 className="w-5 h-5 text-emerald-700 animate-spin shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold">
                    STK Push sent to +{current.phone_msisdn}
                  </p>
                  <p className="text-[11px] text-emerald-800 mt-0.5">
                    Unlock your phone, verify Paybill <strong>{current.paybillShortcode || '4092811'}</strong>{' '}
                    ({current.account_reference}), and enter your M-Pesa PIN to authorize payment.
                  </p>
                </div>
              </div>

              {current.daraja_mode === 'SANDBOX_SIMULATED' && (
                <div className="rounded-2xl border border-blue-200 bg-[#EEF3FD] p-3.5 space-y-2.5">
                  <div className="flex items-center gap-1.5 font-bold text-[#162E6E]">
                    <Lock className="w-3.5 h-3.5 text-[#0B3FA8]" />
                    Sandbox Handset Simulator (Daraja Test Mode)
                  </div>
                  <p className="text-[11px] text-[#4A5878]">
                    Live Safaricom Daraja keys are not configured in this environment. Simulate your
                    phone&apos;s PIN prompt response below:
                  </p>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <button
                      type="button"
                      disabled={simulating !== null}
                      onClick={() => handleSimulateOutcome('ACCEPT')}
                      className="inline-flex items-center justify-center gap-1 rounded-xl bg-[#047857] hover:bg-[#1F5F30] px-3 py-2 font-bold text-white disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {simulating === 'ACCEPT' ? 'Confirming...' : 'Enter PIN & Confirm'}
                    </button>
                    <button
                      type="button"
                      disabled={simulating !== null}
                      onClick={() => handleSimulateOutcome('CANCEL')}
                      className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 px-3 py-2 font-semibold text-slate-700 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={simulating !== null}
                      onClick={() => handleSimulateOutcome('INSUFFICIENT_FUNDS')}
                      className="inline-flex items-center justify-center gap-1 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 px-3 py-2 font-semibold text-rose-700 disabled:opacity-50"
                    >
                      Low Funds
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {current.status === 'COMPLETED' && (
            <div className="space-y-3">
              <div className="flex items-start gap-3 rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-emerald-950">
                <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-bold">Payment received and recorded</p>
                  <p className="text-[11px] text-emerald-900">
                    M-Pesa Receipt:{' '}
                    <strong className="font-mono">{current.mpesa_receipt_no}</strong>
                    {current.settlement_summary?.receipt?.receipt_no && (
                      <>
                        {' '}
                        &bull; Voucher:{' '}
                        <strong className="font-mono">
                          {current.settlement_summary.receipt.receipt_no}
                        </strong>
                      </>
                    )}
                    {typeof current.settlement_summary?.allocatedCount === 'number' && (
                      <>
                        {' '}
                        &bull; Settled <strong>{current.settlement_summary.allocatedCount}</strong>{' '}
                        advance(s)
                      </>
                    )}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="w-full rounded-xl bg-[#162E6E] hover:bg-[#032695] py-2.5 font-bold text-white"
              >
                Done
              </button>
            </div>
          )}

          {(current.status === 'CANCELLED' ||
            current.status === 'FAILED' ||
            current.status === 'EXPIRED') && (
            <div className="space-y-3">
              <div className="flex items-start gap-3 rounded-2xl border border-rose-200 bg-rose-50 p-4 text-rose-900">
                <XCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold">Transaction Not Completed (Code {current.result_code ?? '—'})</p>
                  <p className="text-[11px] mt-0.5">{current.result_desc || 'Cancelled or timed out.'}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="w-full rounded-xl border border-slate-300 py-2.5 font-semibold text-slate-700 hover:bg-slate-50"
              >
                Close &amp; Try Again
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
