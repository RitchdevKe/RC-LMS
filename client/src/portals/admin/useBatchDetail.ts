import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client';
import type { BatchDetail } from '../../components/PayrollPayout';

/**
 * The payroll batch on screen. It is fetched again whenever `trigger` changes, quietly: what is shown
 * stays until the new copy arrives, and only choosing another batch clears it. If a refresh fails,
 * the last good copy stays and `failure` says so.
 */
export function useBatchDetail(batchId: string, trigger: unknown) {
  const [loaded, setLoaded] = useState<BatchDetail | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  // Requests are numbered so that a slow, older reply never replaces a newer one.
  const asked = useRef(0);
  const settled = useRef(0);

  const show = useCallback((result: BatchDetail) => {
    settled.current = ++asked.current;
    setLoaded(result);
    setLoadedAt(new Date());
    setFailed(null);
  }, []);

  const refresh = useCallback(async () => {
    if (!batchId) return null;
    const turn = ++asked.current;
    try {
      const result = await apiFetch<BatchDetail>('/sme/payroll-batches/' + batchId);
      if (turn <= settled.current) return null;
      settled.current = turn;
      setLoaded(result);
      setLoadedAt(new Date());
      setFailed(null);
      return result;
    } catch (e) {
      if (turn > settled.current) setFailed({ id: batchId, message: e instanceof Error ? e.message : 'Could not load this payroll.' });
      return null;
    }
  }, [batchId]);

  // Replies still on their way for the previous batch no longer count.
  useEffect(() => () => { settled.current = asked.current; }, [batchId]);
  useEffect(() => { void refresh(); }, [refresh, trigger]);

  return {
    detail: loaded?.batch?.id === batchId ? loaded : null,
    failure: failed?.id === batchId ? failed.message : '',
    loadedAt, refresh, show,
  };
}
