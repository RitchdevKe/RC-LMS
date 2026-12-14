import React, { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client';
import { Badge } from '../../components/common/Badge';

import { useVisibleRefresh } from '../../api/useVisibleRefresh';

interface HelpCase {
  id: string;
  case_no: string;
  subject: string;
  description: string;
  status: string;
  messages: Array<{ id: string; sender_name: string; sender_portal: string | null; body: string; created_at: string }>;
}

export function ClientHelpDesk({ readOnly=false, onCreated, category = 'CLIENT_SUPPORT' }: { readOnly?: boolean; onCreated?: () => Promise<void>; category?: 'CLIENT_SUPPORT' | 'SALARY_ADVANCE' }) {
  const [cases, setCases] = useState<HelpCase[]>([]);
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const request = useRef(0);

  async function refresh(background = false) {
    const id = ++request.current;
    if (!background) setLoading(true);
    setError('');
    try {
      const result = await apiFetch<{cases: HelpCase[]}>('/operations/support-cases?includeMessages=true');
      if (id === request.current) setCases(result.cases);
    } catch (e) {
      if (id === request.current) setError(e instanceof Error ? e.message : 'Could not load support cases.');
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  useVisibleRefresh(() => void refresh(true), category === 'SALARY_ADVANCE' && !sending);

  useEffect(() => {
    void refresh();
    return () => { request.current++; };
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (sending || !subject.trim() || !description.trim()) return;
    setSending(true);
    setError('');
    setNotice('');
    try {
      const { caseItem } = await apiFetch<{ caseItem: HelpCase }>('/operations/support-cases', {
        method: 'POST',
        body: JSON.stringify({ category, subject: subject.trim(), description: description.trim() }),
      });
      setSubject('');
      setDescription('');
      setNotice('Opened support case ' + caseItem.case_no + '.');
      await refresh();
      await onCreated?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open the support case.');
    } finally {
      setSending(false);
    }
  }

  return <section className="min-w-0 [overflow-wrap:anywhere] space-y-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 text-xs">
    <div className="flex items-center justify-between">
      <h2 className="text-sm font-bold text-[#310264]">Support Help Desk</h2>
      <button type="button" disabled={loading} onClick={() => void refresh()} className="rounded-xl border px-3 py-2">Refresh cases</button>
    </div>
    <form onSubmit={submit} className="grid gap-2 sm:grid-cols-3">
      <input required aria-label="Case subject" placeholder="Case Subject" value={subject} disabled={readOnly || sending}
        onChange={e => setSubject(e.target.value)} className="min-w-0 rounded-xl border border-[#E6E0F0] px-3 py-2"/>
      <textarea required aria-label="Description" placeholder="Description" value={description} disabled={readOnly || sending}
        onChange={e => setDescription(e.target.value)} className="min-w-0 rounded-xl border border-[#E6E0F0] px-3 py-2"/>
      <button type="submit" disabled={readOnly || sending || !subject.trim() || !description.trim()} className="rc-btn-primary rounded-xl px-4 py-2 font-semibold disabled:opacity-50">Open Support Case</button>
    </form>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">Loading cases…</p>}
    {!loading && !error && cases.length === 0 && <p>No support cases on file.</p>}
    {cases.map(c => <article key={c.id} className="space-y-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
      <div className="flex flex-wrap items-start justify-between gap-2 font-bold"><h3>{c.case_no} — {c.subject}</h3><Badge>{c.status}</Badge></div>
      {(!c.messages.length || c.messages[0].body !== c.description) && <p className="whitespace-pre-wrap">{c.description}</p>}
      {c.messages.map(m => <div key={m.id} className="border-l-2 border-[#E6E0F0] pl-3">
        <p className="text-[#5B4D72]">{m.sender_portal === 'ADMIN' ? 'Support · ' : ''}{m.sender_name} · <time dateTime={m.created_at}>{m.created_at}</time></p>
        <p className="whitespace-pre-wrap">{m.body}</p>
      </div>)}
    </article>)}
  </section>;
}
