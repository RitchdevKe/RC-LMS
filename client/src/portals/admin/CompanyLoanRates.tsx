import { useState } from 'react';
import { Building2, Search } from 'lucide-react';
import type { SettingsHubPayload } from './SettingsModule';
import { LOAN_TERM_FIELDS, LoanTermsFields, type LoanTerms, validTerms } from './LoanDateField';

const PAGE = 10;
export const LOAN_RULES = LOAN_TERM_FIELDS.map((f) => f.rule) as string[];

/** Loan interest and fees agreed with one company. An empty box follows the product. */
export function CompanyLoanRates({ data, canEdit, busy, save }: {
  data: SettingsHubPayload; canEdit: boolean; busy: boolean;
  save: (updates: Array<{ key: string; value: string }>, reason: string, name: string) => Promise<boolean>;
}) {
  const [query, setQuery] = useState(''), [limit, setLimit] = useState(PAGE), [editing, setEditing] = useState('');
  const [terms, setTerms] = useState<LoanTerms>({}), [reason, setReason] = useState('');
  const stored = (id: string): LoanTerms => Object.fromEntries(LOAN_TERM_FIELDS.flatMap((f) => {
    const row = (data.rateOverrides || []).find((r) => r.entity_type === 'SME' && r.entity_id === id && r.rule_key === f.rule);
    return row ? [[f.key, String(Number(row.override_value))]] : [];
  }));
  const standard = data.loanStandard;
  const companies = (data.overrideTargets || []).filter((t) => t.entityType === 'SME' && t.name.toLowerCase().includes(query.trim().toLowerCase()))
    .map((t) => ({ ...t, own: stored(t.id) }))
    .sort((a, b) => Number(!!Object.keys(b.own).length) - Number(!!Object.keys(a.own).length) || Number(!!b.borrows) - Number(!!a.borrows) || a.name.localeCompare(b.name));
  const field = 'min-h-11 w-full rounded-xl border border-[#DCE4F2] bg-white px-3 text-sm focus:border-[#0149C5] focus:outline-none';

  return (
    <section className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs" aria-label="Loan interest and fees by company">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-extrabold text-[#162E6E]"><Building2 className="h-4 w-4 text-[#0149C5]" /> Loan interest and fees by company</h2>
          <p className="mt-1 max-w-2xl text-xs text-[#4A5878]">Monthly interest and fees on SME loans. A change also updates the company's open loans that have no payment yet. Loans with payments keep their terms.</p>
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-[#4A5878]" />
          <input value={query} onChange={(e) => { setQuery(e.target.value); setLimit(PAGE); }} placeholder="Find a company" aria-label="Find a company for loan rates" className={field + ' pl-9'} />
        </div>
      </div>
      <ul className="mt-3 divide-y divide-[#E8EEF9]">
        {companies.slice(0, limit).map((c) => {
          const has = Object.keys(c.own).length > 0;
          const pct = (key: keyof LoanTerms) => c.own[key] ?? (standard ? String(standard[LOAN_TERM_FIELDS.find((f) => f.key === key)!.column] / 100) : '');
          return (
            <li key={c.id} className="py-2">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-[#0F1B3D]">{c.name}</div>
                  <div className="text-xs text-[#4A5878]">Processing fee {pct('fee')}%{Number(pct('access')) ? ` · Access ${pct('access')}%` : ''}{Number(pct('maintenance')) ? ` · Maintenance ${pct('maintenance')}%` : ''}</div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="font-mono-num text-base font-bold text-[#162E6E]">{pct('interest')}% a month</div>
                  <div className={`text-[11px] font-semibold ${has ? 'text-[#B54708]' : 'text-[#4A5878]'}`}>{has ? 'Own rates' : 'Product rates'}</div>
                </div>
                {canEdit && editing !== c.id && <button type="button" aria-label={`Change loan rates for ${c.name}`} onClick={() => { setEditing(c.id); setTerms(c.own); setReason(''); }}
                  className="min-h-11 shrink-0 rounded-xl border border-[#C1CFEB] px-4 text-sm font-semibold text-[#052A95] hover:bg-blue-50">Change</button>}
              </div>
              {editing === c.id && (
                <form className="mt-2 space-y-3 rounded-xl bg-[#F7F9FE] p-3" onSubmit={async (e) => {
                  e.preventDefault();
                  const updates = LOAN_TERM_FIELDS.filter((f) => (terms[f.key] ?? '').trim() !== (c.own[f.key] ?? '')).map((f) => ({ key: f.prefix + c.id, value: (terms[f.key] ?? '').trim() }));
                  if (!updates.length || await save(updates, reason.trim(), c.name)) setEditing('');
                }}>
                  <LoanTermsFields value={terms} onChange={setTerms} standard={standard} />
                  <label className="block text-xs font-semibold text-[#162E6E]">Reason (optional)
                    <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className={field + ' mt-1'} /></label>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="submit" disabled={!validTerms(terms) || busy} className="rc-btn-primary min-h-11 rounded-xl px-5 text-sm font-bold disabled:opacity-50">Save</button>
                    <button type="button" onClick={() => setEditing('')} className="min-h-11 rounded-xl px-3 text-sm font-semibold text-[#4A5878]">Cancel</button>
                    <span className="text-xs text-[#4A5878]">Leave a box empty to use the product's rate.</span>
                  </div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
      {!companies.length && <p className="py-6 text-center text-sm text-[#4A5878]">No company matches.</p>}
      {companies.length > limit && <button type="button" onClick={() => setLimit(limit + PAGE)} className="mt-2 min-h-11 text-sm font-semibold text-[#0149C5]">Show more ({companies.length - limit})</button>}
    </section>
  );
}
