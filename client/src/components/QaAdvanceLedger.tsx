import React from 'react';
import { formatKes } from '../types';

export interface QaStatement {
  advance_no: string;
  employee_id: string;
  snapshot_id: string;
  roster_period_id: string;
  period_label: string;
  roster_confirmed_by: string;
  roster_confirmed_at: string;
  status: string;
  lines: Array<{journal_ref:string; account:string; debit_cents:number; credit_cents:number}>;
}

export function QaAdvanceLedger({records, download}: {records:QaStatement[]; download?:(record:QaStatement)=>void}) {
  if (!records.length) return null;
  return <section className="my-4 min-w-0 space-y-3 rounded-xl border border-purple-200 bg-purple-50 p-4 text-sm [overflow-wrap:anywhere]">
    <h2 className="font-bold">QA ledger · simulated salary advances</h2>
    <p>Test entries are excluded from payments and financial balances.</p>
    {records.map(record=><article key={record.advance_no} className="space-y-2 border-t pt-3">
      <h3 className="font-semibold">{record.advance_no} · {record.status}</h3>
      <p>Employee {record.employee_id} · Confirmed roster {record.roster_period_id} · Snapshot {record.snapshot_id}</p>
      <details><summary className="cursor-pointer py-2">QA journal entries</summary>
        <p>Roster period {record.period_label} · Confirmed by {record.roster_confirmed_by} on {record.roster_confirmed_at}</p>
        {record.lines.map(line=><p key={line.journal_ref+line.account}>{line.journal_ref} · {line.account} · {line.debit_cents ? 'Debit' : 'Credit'} {formatKes(line.debit_cents || line.credit_cents)}</p>)}
      </details>
      {download && <button type="button" className="rounded-xl border bg-white px-3 py-2" onClick={()=>download(record)}>Download QA statement</button>}
    </article>)}
  </section>;
}
