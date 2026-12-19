import { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

/** The Settings → Approval Rules choice for each action: approvers needed, and whether a lone approver may be the initiator. */
export type ApprovalControlMap = Record<string, { approvers: number; allowInitiator: boolean }>;

let cache: ApprovalControlMap | null = null;
let inflight: Promise<ApprovalControlMap> | null = null;

function load(): Promise<ApprovalControlMap> {
  if (!inflight) {
    inflight = apiFetch<{ controls: ApprovalControlMap }>('/auth/approval-controls')
      .then((r) => (cache = r.controls || {}))
      .catch(() => (cache = cache || {}))
      .finally(() => { inflight = null; });
  }
  return inflight;
}

/** True when the person who started this kind of request may approve it themselves. */
export function useInitiatorMayApprove(key: string): boolean {
  const [controls, setControls] = useState<ApprovalControlMap | null>(cache);
  useEffect(() => {
    let live = true;
    load().then((c) => { if (live) setControls(c); });
    return () => { live = false; };
  }, []);
  return Boolean(controls?.[key]?.allowInitiator);
}
