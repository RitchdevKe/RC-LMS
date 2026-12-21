import { useState } from 'react';
import { Building2, Search } from 'lucide-react';
import type { SettingsHubPayload } from './SettingsModule';

export const COMPANY_FEE_RULE = 'SA_PROCESSING_FEE_PCT';
export const COMPANY_PF_RULE = 'PF_MONTHLY_RATE_PCT';
const PREFIX = 'COMPANY_SA_FEE:';
const PAGE = 10;
const kes = (n: number) => 'KES ' + n.toLocaleString('en-KE', { maximumFractionDigits: 2 });

/** Salary advance rate per employer. A missing rate blocks requests. */
export function CompanyRates({ payroll=false, data, standardPct, canEdit, busy, save }: {
  payroll?: boolean;
  data: SettingsHubPayload;
  standardPct: number;
  canEdit: boolean;
  busy: boolean;
  save: (key: string, value: string, reason: string, name: string) => Promise<boolean>;
}) {
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState('');
  const [rate, setRate] = useState('');
  const [reason, setReason] = useState('');
  const [limit, setLimit] = useState(PAGE);

  const rates = new Map((data.rateOverrides || []).filter((r) => r.entity_type === 'SME' && r.rule_key === (payroll ? COMPANY_PF_RULE : COMPANY_FEE_RULE)).map((r) => [r.entity_id, r]));
  const q = query.trim().toLowerCase();
  const companies = (data.overrideTargets || [])
    .filter((t) => t.entityType === 'SME' && t.name.toLowerCase().includes(q))
    .sort((a, b) => Number(rates.has(b.id)) - Number(rates.has(a.id)) || Number(!!b.advances) - Number(!!a.advances) || a.name.localeCompare(b.name));
  const valid = /^\d{1,2}(\.\d{1,2})?$/.test(rate.trim()) && Number(rate) <= 50 && (payroll || Number(rate)>0);

  const start = (id: string) => {
    setEditing(id);
    setRate(rates.get(id)?.override_value || '');
    setReason('');
  };
  const submit = async (id: string, name: string, value: string) => {
    if (await save((payroll?'COMPANY_PF_RATE:':PREFIX) + id, value, reason.trim(), name)) setEditing('');
  };
  const field = 'min-h-11 w-full rounded-xl border border-[#E6E0F0] bg-white px-3 text-sm focus:border-[#9403AC] focus:outline-none';

  return (
    <section className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs" aria-label={payroll?"Payroll interest by company":"Salary advance rate by company"}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-extrabold text-[#310264]"><Building2 className="h-4 w-4 text-[#F86805]" /> {payroll?'Payroll interest by company':'Salary advance rate by company'}</h2>
          <p className="mt-1 max-w-2xl text-xs text-[#5B4D72]">{payroll?'Set the interest charged on each new 30-day payroll batch. Without an override, the signed facility rate applies. Prepared batches keep their terms.':<>New salary advances require an approved company rate. Existing advances keep their original fees.</>}</p>
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-[#5B4D72]" />
          <input value={query} onChange={(e) => { setQuery(e.target.value); setLimit(PAGE); }} placeholder="Find a company" aria-label="Find a company" className={field + ' pl-9'} />
        </div>
      </div>

      <ul className="mt-3 divide-y divide-[#F0EBF7]">
        {companies.slice(0, limit).map((c) => {
          const stored = rates.get(c.id);
          const own = payroll || Number(stored?.override_value)>0 ? stored : undefined;
          return (
            <li key={c.id} className="py-2">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-[#1A0D2E]">{c.name}</div>
                  <div className="text-xs text-[#5B4D72]">{own ? `Set on ${String(own.updated_at).slice(0, 10)}` : c.advances ? 'Salary advances on' : 'Salary advances off'}</div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="font-mono-num text-base font-bold text-[#310264]">{own ? Number(own.override_value)+'%' : payroll?'Facility rate':'Rate missing'}</div>
                  <div className={`text-[11px] font-semibold ${own ? 'text-[#C84E00]' : 'text-[#5B4D72]'}`}>{own ? 'Own rate' : payroll?'Standard':'Advances blocked'}</div>
                </div>
                {canEdit && editing !== c.id && (
                  <button type="button" onClick={() => start(c.id)} aria-label={`${payroll?'Change payroll interest':'Change rate'} for ${c.name}`}
                    className="min-h-11 shrink-0 rounded-xl border border-[#D6C8E5] px-4 text-sm font-semibold text-[#500684] hover:bg-purple-50">Change</button>
                )}
              </div>
              {editing === c.id && (
                <form className="mt-2 grid gap-3 rounded-xl bg-[#FAF8FD] p-3 sm:grid-cols-[9rem_1fr_auto] sm:items-end"
                  onSubmit={(e) => { e.preventDefault(); if (valid) void submit(c.id, c.name, rate.trim()); }}>
                  <label className="text-xs font-semibold text-[#310264]">Rate (%)
                    <input autoFocus inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} placeholder={payroll?String(standardPct):'Agreed %'} aria-invalid={Boolean(rate) && !valid} className={field + ' mt-1 font-mono-num'} />
                  </label>
                  <label className="text-xs font-semibold text-[#310264]">Reason (optional)
                    <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="For example, agreed in the employer contract" className={field + ' mt-1'} />
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <button type="submit" disabled={!valid || busy} className="rc-btn-primary min-h-11 rounded-xl px-5 text-sm font-bold disabled:opacity-50">Save</button>
                    <button type="button" onClick={() => setEditing('')} className="min-h-11 rounded-xl px-3 text-sm font-semibold text-[#5B4D72]">Cancel</button>
                  </div>
                  <div className="text-xs text-[#5B4D72] sm:col-span-3" role="status">
                    {rate && !valid ? <span className="font-semibold text-rose-700">Enter a rate from {payroll?'0':'0.01'} to 50, with up to two decimals.</span>
                      : valid && payroll ? <>On KES 5,000, principal plus interest after 30 days is {kes(5000+50*Number(rate))}. The processing fee is separate.</> : valid ? <>On a KES 5,000 advance, the fee is {kes(50 * Number(rate))} and the employee receives {kes(5000 - 50 * Number(rate))}.</>
                      : 'Enter the rate agreed with this company.'}
                    {own && (
                      <button type="button" disabled={busy} onClick={() => submit(c.id, c.name, '')} className="ml-2 min-h-10 font-semibold text-[#9403AC] underline disabled:opacity-50">{payroll?'Use facility rate':'Remove rate and block new advances'}</button>
                    )}
                  </div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
      {!companies.length && <p className="py-6 text-center text-sm text-[#5B4D72]">No company matches.</p>}
      {companies.length > limit && (
        <button type="button" onClick={() => setLimit(limit + PAGE)} className="mt-2 min-h-11 text-sm font-semibold text-[#9403AC]">Show more ({companies.length - limit})</button>
      )}
    </section>
  );
}
