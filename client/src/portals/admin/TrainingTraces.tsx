import { useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';

type Receipt = {
  id: string;
  historical: string;
  disposition: string | null;
  workflow: string;
  evidence: Record<string, unknown>;
  reportSha256: string;
};

function fileName(file: unknown) {
  return file && typeof file === 'object' && 'filename' in file ? String(file.filename) : '';
}

function traceSummary({ evidence: e, workflow }: Receipt) {
  switch (workflow) {
    case 'Campaign creation': return [e.creation, e.owner];
    case 'Support assignment': return [e.source_case, e.owner];
    case 'Credit submission': return [[e.opportunity, e.document && String(e.document)+' v'+e.documentVersion, e.event].filter(Boolean).join(' · '), e.owner];
    case 'Salary advance settlement': return [[e.roster, e.salary_snapshot, e.instruction, e.statement].join(' · '), [e.employee, e.employer].join(' · ')];
    case 'Payroll release': return [[fileName(e.payrollFile), e.batch, e.journal].join(' · '), [e.employer, e.approvedBy].join(' · ')];
    case 'Commission attribution': return [[e.source_id, e.referral].join(' · '), e.owner];
    default: return [undefined, undefined];
  }
}

export function TrainingTraces({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const [rows, setRows] = useState<Receipt[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    apiFetch<{ traces: Receipt[] }>('/operations/settings/training-traces')
      .then(result => { if (active) setRows(result.traces); })
      .catch(err => { if (active) setError(err.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  if (loading) return <p className="p-4">Loading training traces…</p>;
  if (error) return <p role="alert" className="p-4">{error}</p>;
  const receipt = rows.find(row => row.id === selected);
  if (receipt) {
    const [source, owner] = traceSummary(receipt);
    return <section aria-label="Trace details" className="space-y-4 p-5 text-sm">
      <div className="flex justify-between gap-4"><h2 className="font-bold">{receipt.workflow}</h2>
        <button type="button" className="font-semibold text-[#740788]" onClick={() => onSelect(null)}>Close trace</button></div>
      <dl className="grid gap-3 sm:grid-cols-2">
        <div><dt className="font-semibold">Source</dt><dd data-testid="trace-source">{String(source || 'Source unavailable')}</dd></div>
        <div><dt className="font-semibold">Workflow owner</dt><dd data-testid="trace-owner">{String(owner || 'Owner unavailable')}</dd></div>
        <div><dt className="font-semibold">Historical finding</dt><dd>{receipt.historical}</dd></div>
        <div><dt className="font-semibold">Historical status</dt><dd data-testid="historical-status">{receipt.disposition || 'Unavailable'}</dd></div>
      </dl>
      <h3 className="font-semibold">Recorded training evidence</h3>
      <pre className="overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[#FAF8FD] p-3 text-xs">{JSON.stringify(receipt.evidence, null, 2)}</pre>
      <p className="break-all text-xs">Training report SHA-256 · {receipt.reportSha256}</p>
    </section>;
  }
  return <section aria-label="Training traces" className="p-4">
    {selected && <p role="alert">This trace is unavailable.</p>}
    {rows.length === 0 && <p>No training traces have been published.</p>}
    {rows.map(row => <button key={row.id} type="button" aria-label={'Open trace '+row.historical}
      onClick={() => onSelect(row.id)} className="flex w-full items-center justify-between gap-3 border-b border-[#E6E0F0] px-2 py-3 text-left hover:bg-[#FAF8FD]">
      <span><strong>{row.workflow}</strong> · {row.historical}</span><span className="font-semibold text-[#740788]">Open trace</span>
    </button>)}
  </section>;
}
