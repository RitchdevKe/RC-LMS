import { useEffect, useRef } from 'react';

// Refresh visible records after a portal switch and while the user keeps the page open.
export function useVisibleRefresh(refresh: () => void, enabled = true) {
  const latest = useRef(refresh);
  useEffect(() => { latest.current = refresh; }, [refresh]);
  useEffect(() => {
    if (!enabled) return;
    function update() {
      if (document.visibilityState === 'visible') latest.current();
    }
    const timer = window.setInterval(update, 15000);
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled]);
}
