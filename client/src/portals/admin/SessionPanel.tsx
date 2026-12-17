import { useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';

type Session = {
  ref:string; name:string; role:string; portal:string; mode:string;
  lastActivity:number; device:string|null; current:boolean;
};
const portals:Record<string,string>={ADMIN:'Main',CLIENT:'SME',SME:'Payroll',EMPLOYEE:'Staff',AFFILIATE:'Sales'};

export function SessionPanel() {
  const [sessions,setSessions]=useState<Session[]>([]);
  const [confirm,setConfirm]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  async function refresh() {
    try {
      const data=await apiFetch<{sessions:Session[]}>('/auth/sessions');
      setSessions(data.sessions);
      setError('');
    } catch {setError('Unable to refresh sessions. Try again.');}
  }
  useVisibleRefresh(refresh,!busy);
  useEffect(()=>{ void refresh(); },[]);
  async function revoke(row:Session) {
    setBusy(true);
    try {
      await apiFetch('/auth/sessions/'+row.ref,{method:'DELETE'});
      setNotice('Ended the '+portals[row.portal]+' session for '+row.name+'.');
    } catch(e) {setNotice(e instanceof Error?e.message:'Could not end session.');}
    finally {setConfirm(''); await refresh(); setBusy(false);}
  }
  return <section aria-label="Active sessions" className="min-w-0 rounded-2xl border border-violet-100 bg-white p-4 shadow-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-bold text-[#310264]">Active sessions ({sessions.length})</h3>
      <button type="button" className="min-h-10 rounded-lg border px-3 text-sm font-semibold" onClick={()=>void refresh()} disabled={busy}>Refresh sessions</button>
    </div>
    <p className="text-xs text-slate-600">Last activity in Nairobi time. Ending a session requires the user to sign in again.</p>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    <p role="status" className="text-sm text-violet-800">{notice}</p>
    <ul className="mt-2 divide-y divide-slate-100">
      {sessions.map(row=><li key={row.ref} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
        <div className="min-w-0 break-words">
          <strong>{row.name}</strong> · {portals[row.portal]} · {row.mode}
          <p className="text-xs text-slate-600">{row.role.replaceAll('_',' ')} · {row.device || 'Device unavailable'} · {new Date(row.lastActivity).toLocaleString('en-GB',{timeZone:'Africa/Nairobi'})}</p>
        </div>
        {row.current ? <span className="font-medium text-emerald-700">This session</span> :
          confirm===row.ref ? <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={()=>void revoke(row)} className="min-h-11 rounded-lg bg-rose-700 px-3 font-semibold text-white">Confirm sign out</button>
            <button type="button" disabled={busy} onClick={()=>setConfirm('')} className="min-h-11 px-3">Cancel</button>
          </div> : <button type="button" disabled={busy} className="min-h-11 rounded-lg border border-rose-200 px-3 font-semibold text-rose-700"
            onClick={()=>{setNotice('');setConfirm(row.ref);}}>End session</button>}
      </li>)}
    </ul>
  </section>;
}
