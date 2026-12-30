import { useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';

type Request = { id: string; kind: 'PAYMENT' | 'DRAWDOWN'; facility_no: string; obligor_name: string; product_family: string; amount_cents: number; channel: string | null;
  reference: string | null; value_date: string | null; note: string | null; on_statement: number; submitted_by: string; created_at: string; canDecide: boolean };

/** Payments borrowers say they sent and funds they ask for. The money itself is still recorded on the usual screens. */
export function BorrowerRequests({ family, version }: { family?: string; version?: unknown }) {
  const [rows, setRows] = useState<Request[]>([]), [error, setError] = useState(''), [declining, setDeclining] = useState(''), [note, setNote] = useState(''), [saving, setSaving] = useState(false), [revision, bump] = useState(0);
  useEffect(() => {
    let alive = true;
    apiFetch<{ requests: Request[] }>('/facility-requests').then((d) => { if (alive) { setRows(d.requests); setError(''); } }).catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [version, revision]);
  const list = rows.filter((r) => !family || r.product_family === family);
  if (!list.length && !error) return null;
  const decline = async (id: string) => {
    setSaving(true); setError('');
    try { await apiFetch(`/facility-requests/${id}/close`, { method: 'POST', body: JSON.stringify({ note }) }); setDeclining(''); setNote(''); bump((v) => v + 1); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not decline the request.'); }
    finally { setSaving(false); }
  };
  const button = 'min-h-10 rounded-xl border border-[#CED9EF] bg-white px-3 py-2 font-semibold text-[#052585] hover:bg-blue-50 disabled:opacity-50';
  return (
    <section className="space-y-2 rounded-2xl border border-[#8FB4FF] bg-white p-4 text-xs text-[#162E6E]">
      <h3 className="text-sm font-bold">Requests from borrowers &middot; {list.length}</h3>
      {error && <p role="alert" className="font-semibold text-[#B42318]">{error}</p>}
      {list.map((r) => (
        <div key={r.id} className="space-y-2 border-t py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 break-words">
              <strong>{r.obligor_name} &middot; {formatKes(r.amount_cents)} &middot; {r.facility_no}</strong>
              <p>{r.kind === 'PAYMENT' ? `Says it paid by ${r.channel === 'MPESA' ? 'M-PESA' : 'bank transfer'}, reference ${r.reference}, on ${r.value_date}.` : 'Asks for funds from its credit line.'} Sent by {r.submitted_by}.</p>
              {r.note && <p>Note: {r.note}</p>}
              <p className="font-semibold">{r.kind === 'DRAWDOWN' ? 'Next: send the money, import the bank statement, then use Post Drawdown under Loans.'
                : r.on_statement ? 'Found on the bank statement. Next: record the repayment on this loan.' : r.channel !== 'MPESA' ? 'Next: check the money is in the bank account, then record the repayment on this loan with this reference.' : 'Not on an imported statement yet. Next: import the statement, then record the repayment.'}</p>
            </div>
            {r.canDecide && declining !== r.id && <button className={button} onClick={() => { setDeclining(r.id); setNote(''); setError(''); }}>Decline</button>}
          </div>
          {declining === r.id && (
            <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void decline(r.id); }}>
              <input required autoFocus maxLength={500} aria-label="Reason the borrower will see" placeholder="Reason the borrower will see" value={note} onChange={(e) => setNote(e.target.value)} className="min-h-10 min-w-0 flex-1 rounded-xl border border-[#CED9EF] px-3" />
              <button className={button} disabled={saving || !note.trim()}>{saving ? 'Saving…' : 'Decline request'}</button>
              <button type="button" className={button} onClick={() => setDeclining('')}>Cancel</button>
            </form>
          )}
        </div>
      ))}
    </section>
  );
}
