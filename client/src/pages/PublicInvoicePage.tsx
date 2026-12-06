import React, { useEffect, useState } from 'react';
import { Check, Copy, Landmark, Printer, Smartphone } from 'lucide-react';
import { formatKes } from '../types';
import { Badge } from '../components/common/Badge';

function invTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (status === 'PAID') return 'teal';
  if (status === 'ISSUED' || status === 'PARTIALLY_PAID' || status === 'DRAFT') return 'orange';
  if (status === 'OVERDUE' || status === 'VOID') return 'magenta';
  return 'purple';
}

export const PublicInvoicePage: React.FC<{ token: string }> = ({ token }) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<{ invoice: any; paymentInstructions: any } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'MKASH — Invoice Statement';
    fetch(`/api/public/invoices/${encodeURIComponent(token)}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'Invoice not found');
        setData(j);
        document.title = `MKASH — ${j.invoice.invoice_no}`;
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Unable to load invoice'))
      .finally(() => setLoading(false));
  }, [token]);

  const copyText = async (key: string, val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(key);
    } catch {
      setCopiedKey(key + '-manual');
    }
    setTimeout(() => setCopiedKey(null), 1800);
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F6F3FA] text-sm font-semibold text-[#310264]">
        Loading MKASH Invoice Statement...
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F6F3FA] p-6">
        <div className="max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-8 text-center shadow-sm">
          <div className="font-display text-lg font-extrabold text-[#310264]">Invoice Link Unavailable</div>
          <p className="mt-2 text-xs text-[#5B4D72]">{error || 'This invoice link could not be located.'}</p>
        </div>
      </div>
    );
  }

  const { invoice: inv, paymentInstructions: pay } = data;
  const balanceCents = Math.max(0, Number(inv.total_amount_cents || 0) - Number(inv.paid_amount_cents || 0));
  const customLines: Array<{ description: string; quantity: number; unitPriceCents: number; amountCents: number }> =
    inv.line_items || [];

  const structuredRows = [
    { label: 'Principal Instalment Due', amount: Number(inv.principal_due_cents || 0) },
    { label: 'Monthly Interest Charge', amount: Number(inv.interest_due_cents || 0) },
    { label: 'Processing Fee', amount: Number(inv.processing_fee_cents || 0) },
    { label: 'Access Fee', amount: Number(inv.access_fee_cents || 0) },
    { label: 'Maintenance Fee', amount: Number(inv.maintenance_fee_cents || 0) },
  ].filter((r) => r.amount > 0);

  return (
    <div className="min-h-screen bg-[#F6F3FA] px-4 py-8 text-xs text-[#1A0D2E]">
      <div className="mx-auto max-w-3xl space-y-4">
        {/* Action Bar (hidden when printing) */}
        <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
          <div className="text-xs font-semibold text-[#5B4D72]">
            Official Digital Invoice • <strong className="text-[#310264]">{inv.invoice_no}</strong>
          </div>
          <button
            type="button"
            onClick={() => window.print()}
            className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
          >
            <Printer className="h-3.5 w-3.5" /> Print / Save PDF
          </button>
        </div>

        {/* Main Branded Invoice Sheet */}
        <div className="overflow-hidden rounded-3xl border border-[#E6E0F0] bg-white shadow-md">
          {/* Header Banner */}
          <div className="bg-gradient-to-r from-[#310264] via-[#4D078E] to-[#9403AC] p-6 text-white">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="font-display text-xl font-extrabold tracking-tight">MKASH LIMITED</div>
                <div className="mt-0.5 text-[11px] text-white/80">
                  Serving the Underserved &bull; Integrated SME &amp; Infrastructure Financing &bull; Nairobi, Kenya
                </div>
              </div>
              <div className="text-right">
                <div className="text-[10px] uppercase tracking-wider text-[#FE9A02]">Invoice Number</div>
                <div className="font-mono-num text-lg font-extrabold">{inv.invoice_no}</div>
                <div className="mt-1">
                  <Badge tone={invTone(inv.status)}>{inv.status}</Badge>
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-6 p-6">
            {/* Billed To & Metadata */}
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="rounded-2xl border border-[#E6E0F0] bg-[#FAF8FD] p-4">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#9403AC]">Billed To</div>
                <div className="mt-1 text-base font-extrabold text-[#310264]">{inv.obligor_name}</div>
                {inv.recipient_email && <div className="mt-0.5 text-[#5B4D72]">{inv.recipient_email}</div>}
                {inv.recipient_phone && <div className="text-[#5B4D72] font-mono-num">{inv.recipient_phone}</div>}
              </div>
              <div className="grid grid-cols-2 gap-2 rounded-2xl border border-[#E6E0F0] bg-[#FAF8FD] p-4">
                <div>
                  <div className="text-[10px] uppercase text-[#5B4D72]">Issue Date</div>
                  <div className="font-mono-num font-bold text-[#310264]">{inv.issue_date}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase text-[#5B4D72]">Due Date</div>
                  <div className="font-mono-num font-bold text-[#F86805]">{inv.due_date}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase text-[#5B4D72]">Facility / Product</div>
                  <div className="font-bold text-[#310264]">{inv.facility_no || inv.product_family}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase text-[#5B4D72]">Billing Period</div>
                  <div className="font-mono-num font-bold text-[#310264]">{inv.billing_period}</div>
                </div>
              </div>
            </div>

            {/* Itemised Table */}
            <div className="overflow-hidden rounded-2xl border border-[#E6E0F0]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
                  <tr>
                    <th className="px-4 py-3">Description</th>
                    <th className="px-4 py-3 text-right">Qty</th>
                    <th className="px-4 py-3 text-right">Unit Price</th>
                    <th className="px-4 py-3 text-right">Amount (KES)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {structuredRows.map((row) => (
                    <tr key={row.label}>
                      <td className="px-4 py-3 font-semibold text-[#310264]">{row.label}</td>
                      <td className="px-4 py-3 text-right font-mono-num text-[#5B4D72]">1</td>
                      <td className="px-4 py-3 text-right font-mono-num text-[#5B4D72]">{formatKes(row.amount)}</td>
                      <td className="px-4 py-3 text-right font-mono-num font-bold text-[#310264]">{formatKes(row.amount)}</td>
                    </tr>
                  ))}
                  {customLines.map((li, i) => (
                    <tr key={`li-${i}`}>
                      <td className="px-4 py-3 font-semibold text-[#310264]">{li.description}</td>
                      <td className="px-4 py-3 text-right font-mono-num text-[#5B4D72]">{li.quantity}</td>
                      <td className="px-4 py-3 text-right font-mono-num text-[#5B4D72]">{formatKes(li.unitPriceCents)}</td>
                      <td className="px-4 py-3 text-right font-mono-num font-bold text-[#310264]">{formatKes(li.amountCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Totals Strip */}
            <div className="flex flex-col items-end gap-1.5 border-t border-[#E6E0F0] pt-4 font-mono-num">
              <div className="flex w-full max-w-xs justify-between text-xs text-[#5B4D72]">
                <span>Invoice Total:</span>
                <strong className="text-[#310264]">{formatKes(inv.total_amount_cents)}</strong>
              </div>
              <div className="flex w-full max-w-xs justify-between text-xs text-[#087F8C]">
                <span>Amount Paid:</span>
                <strong>{formatKes(inv.paid_amount_cents || 0)}</strong>
              </div>
              <div className="flex w-full max-w-xs justify-between rounded-xl bg-[#310264] px-3.5 py-2.5 text-sm font-extrabold text-white">
                <span>Balance Due:</span>
                <span className="text-[#FE9A02]">{formatKes(balanceCents)}</span>
              </div>
            </div>

            {inv.notes && (
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 text-[11px] text-[#5B4D72]">
                <strong className="text-[#310264]">Statement Notes:</strong> {inv.notes}
              </div>
            )}

            {/* Payment Instructions */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-2xl border border-[#087F8C]/35 bg-[#F0FAFB] p-4 space-y-1.5">
                <div className="inline-flex items-center gap-1.5 font-bold text-[#06636D]">
                  <Smartphone className="h-4 w-4 text-[#087F8C]" /> Pay via M-Pesa Paybill
                </div>
                <div className="flex items-center justify-between">
                  <span>Paybill Business No: <strong className="font-mono-num text-[#310264]">{pay.mpesaPaybill}</strong></span>
                  <button
                    type="button"
                    onClick={() => copyText('paybill', pay.mpesaPaybill)}
                    className="inline-flex items-center gap-1 text-[10px] font-bold text-[#087F8C] hover:underline print:hidden"
                  >
                    {copiedKey === 'paybill' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === 'paybill' ? 'Copied' : copiedKey === 'paybill-manual' ? 'Select and copy manually' : 'Copy'}
                  </button>
                </div>
                <div className="flex items-center justify-between">
                  <span>Account Reference: <strong className="font-mono-num text-[#310264]">{pay.mpesaAccount}</strong></span>
                  <button
                    type="button"
                    onClick={() => copyText('acct', pay.mpesaAccount)}
                    className="inline-flex items-center gap-1 text-[10px] font-bold text-[#087F8C] hover:underline print:hidden"
                  >
                    {copiedKey === 'acct' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === 'acct' ? 'Copied' : copiedKey === 'acct-manual' ? 'Select and copy manually' : 'Copy'}
                  </button>
                </div>
              </div>

              <div className="rounded-2xl border border-[#310264]/25 bg-[#FAF5FD] p-4 space-y-1.5">
                <div className="inline-flex items-center gap-1.5 font-bold text-[#310264]">
                  <Landmark className="h-4 w-4 text-[#9403AC]" /> Pay via Bank EFT / RTGS
                </div>
                <div>Bank: <strong>{pay.bankName}</strong> ({pay.bankBranch})</div>
                <div>Account Name: <strong>{pay.bankAccountName}</strong></div>
                <div className="flex items-center justify-between">
                  <span>Account No: <strong className="font-mono-num text-[#310264]">{pay.bankAccountNumber}</strong></span>
                  <button
                    type="button"
                    onClick={() => copyText('bank', pay.bankAccountNumber)}
                    className="inline-flex items-center gap-1 text-[10px] font-bold text-[#9403AC] hover:underline print:hidden"
                  >
                    {copiedKey === 'bank' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === 'bank' ? 'Copied' : copiedKey === 'bank-manual' ? 'Select and copy manually' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
