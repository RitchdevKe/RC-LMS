import { useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';

type Row = { kind: string; outcome: string; reason: string | null; trans_id: string | null; amount_cents: number | null; account_ref: string | null; created_at: string };
type Payload = { last: string | null; lastRefused: string | null; recent: Row[] };
const when = (iso: string) => new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Nairobi' });
const said: Record<string, string> = { CREDITED: 'Credited automatically', WAITING: 'Received, needs matching to a loan', CHECKED: 'Payment check answered', FAILED: 'Received but not recorded' };

/** Shows whether Safaricom's payment notifications are really reaching the site. */
export function PaybillNotifications({ version }: { version?: unknown }) {
  const [data, setData] = useState<Payload | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    apiFetch<Payload>('/mpesa/c2b/notifications').then((d) => { if (live) { setData(d); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [version]);
  if (!data) return failed ? <p role="alert" className="text-xs text-rose-800">Could not check Safaricom notifications.</p> : null;
  return <div className={'rounded-xl border p-3 text-xs ' + (data.last ? 'border-[#1F9D45] bg-[#E6F6EB] text-[#0D4F25]' : 'border-amber-200 bg-amber-50 text-amber-950')}>
    <strong>{data.last ? 'Last Safaricom notification: ' + when(data.last) : 'No Safaricom notification has been received yet'}</strong>
    {!data.last && <p>Until one arrives, Paybill payments are not credited automatically. Check the M-Pesa code of each payment below.</p>}
    {data.lastRefused && <p>The last call with a missing or wrong secret code was refused on {when(data.lastRefused)}. This may not have been Safaricom.</p>}
    {data.recent.length > 0 && <details className="mt-1"><summary className="cursor-pointer font-semibold">Recent notifications</summary>
      <ul className="divide-y divide-current/10">{data.recent.map((r, i) => <li key={i} className="break-words py-1.5">
        {when(r.created_at)} · {[r.trans_id, r.amount_cents ? formatKes(r.amount_cents) : '', r.account_ref ? 'Account ' + r.account_ref : 'No account entered'].filter(Boolean).join(' · ')} · <b>{said[r.outcome] || r.outcome}</b>{r.reason && ': ' + r.reason}
      </li>)}</ul></details>}
  </div>;
}
