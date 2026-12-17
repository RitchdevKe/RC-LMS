import { useEffect } from 'react';
import { apiFetch, endSession, getDeadline, getStoredToken, IDLE_MS, setDeadline } from './client';

const inputEvents = ['pointerdown','pointermove','keydown','wheel','touchstart','touchmove','input','click'];

export function useSessionActivity(token: string | null) {
  useEffect(() => {
    if (!token) return;
    let timer = 0;
    let trailing = 0;
    let lastSent = 0;
    let dirty = false;
    let checking = false;
    const sessionToken = token;
    const current = () => sessionToken === getStoredToken();
    function expired() {
      if (!current()) return true;
      if (Date.now() < getDeadline()) return false;
      endSession(sessionToken, true);
      return true;
    }
    function arm() {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!expired()) arm();
      }, Math.max(0, getDeadline() - Date.now()));
    }
    // Send the first event immediately and coalesce continuous input. A final
    // trailing update protects users who pause just after a burst of activity.
    function flush() {
      window.clearTimeout(trailing);
      trailing = 0;
      if (!dirty || expired()) return;
      dirty = false;
      lastSent = Date.now();
      const ageMs = Math.max(0, lastSent + IDLE_MS - getDeadline());
      void apiFetch('/auth/activity',{method:'POST',keepalive:true,body:JSON.stringify({ageMs})}).catch(() => {});
    }
    function activity(event: Event) {
      if (!event.isTrusted || document.hidden || expired()) return;
      setDeadline(Date.now()+IDLE_MS);
      dirty = true;
      const wait = lastSent + 5000 - Date.now();
      if (wait <= 0) flush();
      else if (!trailing) trailing = window.setTimeout(flush,wait);
    }
    function check() {
      if (expired()) return;
      if (document.hidden) { flush(); return; }
      // Detect sign-in from a different device without refreshing the idle deadline.
      if (checking) return;
      checking = true;
      void apiFetch('/auth/session',{cache:'no-store'}).catch(() => {}).finally(() => { checking = false; });
    }
    if (expired()) return;
    arm();
    const poll = window.setInterval(check,15000);
    for (const name of inputEvents) window.addEventListener(name,activity,{capture:true,passive:true});
    document.addEventListener('visibilitychange',check);
    window.addEventListener('focus',check);
    window.addEventListener('pagehide',flush);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(trailing);
      window.clearInterval(poll);
      for (const name of inputEvents) window.removeEventListener(name,activity,true);
      document.removeEventListener('visibilitychange',check);
      window.removeEventListener('focus',check);
      window.removeEventListener('pagehide',flush);
    };
  }, [token]);
}
