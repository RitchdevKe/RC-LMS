import { useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { useSessionActivity } from './api/useSessionActivity';

export function SessionActivity({token,onLogout}:{token:string;onLogout:()=>void}) {
  const {seconds,minimized,dismiss,error,busy,stay} = useSessionActivity(token);
  const dialog = useRef<HTMLDialogElement>(null);
  const open = seconds > 0 && !minimized;
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!open || !el) return;
    el.showModal();
    el.querySelector<HTMLElement>('h2')?.focus({preventScroll:true});
    return () => el.close();
  }, [open]);
  if (!seconds) return null;
  const time = Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0');
  if (minimized) return (
    <button type="button" data-session-warning onClick={()=>dismiss(false)}
      className="fixed bottom-4 right-4 z-[9999] min-h-11 max-w-[calc(100%-2rem)] rounded-full bg-[#cb0073] px-5 text-sm font-semibold text-white shadow-lg">
      Signing out in <span className="tabular-nums">{time}</span>
    </button>
  );
  return (
    <dialog ref={dialog} data-session-warning aria-labelledby="idle-title" aria-describedby="idle-detail"
      onCancel={e=>{e.preventDefault();if(!busy)dismiss(true);}}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-[560px] overflow-y-auto overscroll-contain rounded-[18px] border border-[#e0e4ea] bg-white p-5 text-[#141820] shadow-xl backdrop:bg-[#0c1019]/50 sm:p-[30px]">
      <div className="flex items-start justify-between gap-3">
        <h2 tabIndex={-1} id="idle-title" className="text-[20px] leading-7 font-semibold tracking-tight outline-none">Your session is about to expire</h2>
        <button type="button" aria-label="Minimize session warning" disabled={busy} onClick={()=>dismiss(true)}
          className="-mr-1.5 -mt-2 flex size-11 shrink-0 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100">
          <X size={22} strokeWidth={1.5}/>
        </button>
      </div>
      <p id="idle-detail" className="mt-5 text-base leading-6">You have been inactive. For your security, you will be signed out in{' '}
        <span role="timer" className="font-semibold tabular-nums">{time}</span>.
      </p>
      {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
      <div className="mt-7 flex flex-wrap justify-end gap-2.5 text-[15px]">
        <button type="button" onClick={onLogout} className="min-h-[46px] rounded-lg border border-[#dde3eb] bg-white px-4 font-medium shadow-sm hover:bg-slate-50">Sign out</button>
        <button type="button" onClick={stay} disabled={busy}
          className="min-h-[46px] rounded-lg bg-[#cb0073] px-4 font-bold text-white shadow-sm hover:bg-[#a6005e] disabled:opacity-70">
          {busy?'Extending…':'Stay signed in'}
        </button>
      </div>
    </dialog>
  );
}
