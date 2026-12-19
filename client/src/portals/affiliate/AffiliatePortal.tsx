import React, { useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';

export const AffiliatePortal: React.FC<{ user: AuthUser }> = ({ user }) => {
  const [data, setData] = useState<{ affiliate: any; referrals: any[]; commissions: any[] } | null>(null);
  const [form, setForm] = useState({ businessName: '', contactPerson: '', contactPhone: '' });
  const [msg, setMsg] = useState<string | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadData = async () => {
    const res = await apiFetch<any>('/affiliate/overview');
    setData(res);
  };

  useEffect(() => {
    setData(null);
    setError(null);
    loadData().catch(e => setError(e instanceof Error ? e.message : 'Unable to load affiliate records.'));
  }, [user.userId]);

  const submitReferral = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setFormError(null);
    setMsg(null);
    try {
      await apiFetch('/affiliate/referrals', { method: 'POST', body: JSON.stringify(form) });
      setForm({ businessName: '', contactPerson: '', contactPhone: '' });
      setMsg('Business referral submitted for attribution review.');
      await loadData();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Unable to submit the referral.');
    } finally {
      setSaving(false);
    }
  };

  if (!data?.affiliate) {
    return <div className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-xs text-[#5B4D72]">{error || 'Loading Affiliate Portal...'}</div>;
  }

  const totalEarned = data.commissions.filter(c => c.status !== 'REVERSED').reduce((s, c) => s + c.commission_amount_cents, 0);
  const paidEarned = data.commissions
    .filter((c) => c.status === 'PAID')
    .reduce((s, c) => s + c.commission_amount_cents, 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-display text-xl font-extrabold text-[#310264]">
            Affiliate Portal — {data.affiliate.full_name}
          </h1>
          <p className="text-xs text-[#5B4D72]">
            Referral Code: <strong className="font-mono-num text-[#9403AC]">{data.affiliate.affiliate_code}</strong> • Year-1 Portfolio Commission: <strong>{(Number((data.affiliate as any).commission_rate_bps || 100) / 100).toFixed(2)}%</strong> (0.25%–1.00% on Payroll Overdraft & Salary Advances ONLY)
          </p>
        </div>
        <Badge tone="purple">{data.affiliate.category}</Badge>
      </div>

      {error && <div role="alert" className="rounded-xl bg-rose-50 p-3 text-xs text-rose-800">{error}</div>}
      {msg && <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800">{msg}</div>}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard label="Monthly Retainer" value={formatKes(data.affiliate.retainer_monthly_cents)} context={`Pay via ${data.affiliate.payout_channel}`} tone="purple" />
        <MetricCard label="Total Commission Accrued" value={formatKes(totalEarned)} context={`${data.commissions.length} qualifying disbursements`} tone="orange" />
        <MetricCard label="Paid Commissions" value={formatKes(paidEarned)} context="Settled to payout account" tone="magenta" />
        <MetricCard label="Referred Businesses" value={String(data.referrals.length)} context={`${data.referrals.filter((r) => r.attribution_status === 'APPROVED').length} approved attributions`} tone="purple" />
      </div>

      <div className="grid gap-5 lg:grid-cols-12">
        <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5">
          <h2 className="mb-3 text-sm font-bold text-[#310264]">Submit New Business Referral</h2>
          <form onSubmit={submitReferral} className="space-y-3 text-xs">
            <input required placeholder="Business / SME Name" value={form.businessName} onChange={(e) => setForm({ ...form, businessName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input required placeholder="Director / Contact Person" value={form.contactPerson} onChange={(e) => setForm({ ...form, contactPerson: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input required placeholder="Contact Phone (+254...)" value={form.contactPhone} onChange={(e) => setForm({ ...form, contactPhone: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <button type="submit" disabled={saving || data.affiliate.status !== 'ACTIVE'} className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              Register Business Referral
            </button>
            {formError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-800">{formError}</p>}
          </form>
        </div>

        <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5">
          <h2 className="mb-3 text-sm font-bold text-[#310264]">Attributed Businesses & Commission Accruals</h2>
          <div className="space-y-2 mb-4">
            {data.referrals.map((r) => (
              <div key={r.id} className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 text-xs">
                <div>
                  <div className="font-bold text-[#310264]">{r.business_name}</div>
                  <div className="text-[#5B4D72]">Activation: {r.activation_date || 'Pending first disbursement'}</div>
                </div>
                <Badge>{r.attribution_status}</Badge>
              </div>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] uppercase text-[#5B4D72]">
                  <th className="px-3 py-2">Business</th>
                  <th className="px-3 py-2">Year</th>
                  <th className="px-3 py-2">Rate</th>
                  <th className="px-3 py-2">Loan Base</th>
                  <th className="px-3 py-2">Commission</th>
                  <th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {data.commissions.map((c) => (
                  <tr key={c.id}>
                    <td className="px-3 py-2 font-semibold text-[#310264]">{c.business_name}</td>
                    <td className="px-3 py-2">Year {c.activation_year}</td>
                    <td className="px-3 py-2 font-mono-num">{(c.rate_bps / 100).toFixed(2)}%</td>
                    <td className="px-3 py-2 font-mono-num">{formatKes(c.commission_base_cents)}</td>
                    <td className="px-3 py-2 font-mono-num font-bold text-[#F86805]">{formatKes(c.commission_amount_cents)}</td>
                    <td className="px-3 py-2"><Badge>{c.status}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
