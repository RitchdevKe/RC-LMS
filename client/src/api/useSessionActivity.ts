import { useEffect, useRef, useState } from 'react';
import { apiFetch, endSession, getDeadline, getStoredToken, IDLE_MS, setDeadline } from './client';

const WARNING_MS = 120_000;
const inputEvents = ['pointerdown','pointermove','keydown','wheel','touchstart','touchmove','input','click'];

export function useSessionActivity(token: string) {
  const [seconds, setSeconds] = useState(0);
  const [minimized, minimize] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const collapsed = useRef(false);
  const renew = useRef<() => void>(() => {});
  function dismiss(value: boolean) {
    collapsed.current = value;
    minimize(value);
  }
  useEffect(() => {
    let mounted = true;
    let renewing = false;
    let warning = false;
    let revision = 0;
    let timer = 0;
    let trailing = 0;
    let lastSent = 0;
    let dirty = false;
    let sending = 0;
    let checking = false;
    const sessionToken = token;
    const current = () => mounted && sessionToken === getStoredToken();
    function expired() {
      if (!current()) return true;
      if (Date.now() < getDeadline()) return false;
      endSession(sessionToken, true);
      return true;
    }
    // Derive every tick from the stored deadline, including after sleep or a hidden tab.
    function arm() {
      window.clearTimeout(timer);
      if (expired()) return;
      const left = Math.max(1, getDeadline() - Date.now());
      warning = left <= WARNING_MS;
      const remaining = Math.ceil(left / 1000);
      setSeconds(warning ? remaining : 0);
      timer = window.setTimeout(arm, warning ? left - (remaining - 1) * 1000 : left - WARNING_MS);
    }
    renew.current = async () => {
      if (renewing || expired()) return;
      renewing = true;
      setBusy(true);
      setError('');
      const sent = Date.now();
      try {
        await apiFetch('/auth/activity', {method:'POST', body:JSON.stringify({ageMs:0}), signal:AbortSignal.timeout(8000)});
        if (expired()) return;
        revision++;
        lastSent = sent;
        setDeadline(sent + IDLE_MS);
        dismiss(false);
        arm();
      } catch {
        if (!expired()) setError('Could not extend your session. Check your connection and try again.');
      } finally {
        renewing = false;
        if (current()) setBusy(false);
      }
    };
    // Send the first event immediately and coalesce continuous input. A final
    // trailing update protects users who pause just after a burst of activity.
    function flush() {
      window.clearTimeout(trailing);
      trailing = 0;
      if (!dirty || expired()) return;
      dirty = false;
      lastSent = Date.now();
      const ageMs = Math.max(0, lastSent + IDLE_MS - getDeadline());
      sending++;
      void apiFetch('/auth/activity',{method:'POST',keepalive:true,body:JSON.stringify({ageMs})})
        .catch(() => {}).finally(() => { sending--; });
    }
    function activity(event: Event) {
      if (!event.isTrusted || document.hidden || expired()) return;
      if (renewing || (event.target instanceof Element && event.target.closest('[data-session-warning]'))) return;
      if (warning || getDeadline()-Date.now() <= WARNING_MS) {
        if (!collapsed.current || event.type==='pointermove') return;
        dismiss(false);
        setError('');
      }
      revision++;
      setDeadline(Date.now()+IDLE_MS);
      if (warning) arm();
      dirty = true;
      const wait = lastSent + 5000 - Date.now();
      if (wait <= 0) flush();
      else if (!trailing) trailing = window.setTimeout(flush,wait);
    }
    function check() {
      if (expired()) return;
      if (document.hidden) { flush(); return; }
      arm();
      // Detect sign-in from a different device without refreshing the idle deadline.
      if (checking) return;
      checking = true;
      const sent = Date.now(), observed = revision, updating = dirty || sending > 0 || renewing;
      void apiFetch<{remainingMs:number}>('/auth/session',{cache:'no-store'}).then(({remainingMs}) => {
        // Polls may shorten an overoptimistic local clock, never renew it.
        if (!current() || updating || observed !== revision || dirty || renewing || !Number.isFinite(remainingMs)) return;
        const limit = sent + remainingMs;
        if (limit < getDeadline() - 1000) {
          setDeadline(limit);
          arm();
        }
      }).catch(() => {}).finally(() => { checking = false; });
    }
    if (expired()) return;
    arm();
    const poll = window.setInterval(check,15000);
    for (const name of inputEvents) window.addEventListener(name,activity,{capture:true,passive:true});
    document.addEventListener('visibilitychange',check);
    window.addEventListener('focus',check);
    window.addEventListener('pagehide',flush);
    return () => {
      mounted = false;
      window.clearTimeout(timer);
      window.clearTimeout(trailing);
      window.clearInterval(poll);
      for (const name of inputEvents) window.removeEventListener(name,activity,true);
      document.removeEventListener('visibilitychange',check);
      window.removeEventListener('focus',check);
      window.removeEventListener('pagehide',flush);
    };
  }, [token]);
  return {seconds, minimized, dismiss, error, busy, stay: () => renew.current()};
}
