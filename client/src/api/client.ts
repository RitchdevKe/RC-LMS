const TOKEN_KEY = 'ritch_capital_token';
const USER_KEY = 'ritch_capital_user';
const DEADLINE_KEY = 'mkash:idle-deadline';
export const IDLE_MS = 600_000;
export const NOTICE_KEY = 'mkash:sign-out';

// Drop the previous release's shared credentials, including the cached profile.
localStorage.removeItem(TOKEN_KEY);
localStorage.removeItem(USER_KEY);

export function getStoredToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function getDeadline() {
  return Number(sessionStorage.getItem(DEADLINE_KEY) || 0);
}

export function setDeadline(deadline: number) {
  sessionStorage.setItem(DEADLINE_KEY, String(deadline));
}

export function setStoredAuth(token: string): void {
  sessionStorage.setItem(TOKEN_KEY, token);
  setDeadline(Date.now() + IDLE_MS);
  sessionStorage.removeItem(NOTICE_KEY);
}

export function clearStoredAuth(): void {
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
  sessionStorage.removeItem(DEADLINE_KEY);
}

export function endSession(token: string, idle = false) {
  if (token !== getStoredToken()) return;
  clearStoredAuth();
  sessionStorage.setItem(NOTICE_KEY, idle ? 'Signed out after 10 minutes of inactivity.' : 'Your session ended. Please sign in again.');
  if (idle) {
    void fetch('/api/auth/logout', {method:'POST',keepalive:true,headers:{Authorization:'Bearer '+token}}).catch(() => {});
  }
  window.location.reload();
}

export class ApprovalPending extends Error {}
export async function apiFetch<T = unknown>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`/api${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401 && token && path !== '/auth/logout') {
    endSession(token, Date.now() >= getDeadline());
  }
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }

  if(res.status===202 && (data as any)?.approvalPending)throw new ApprovalPending((data as any).message);
  if (!res.ok) {
    const errMsg =
      typeof data === 'object' && data !== null && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export async function downloadKycOriginal(id: string, filename: string) {
  const token = getStoredToken();
  const res = await fetch(`/api/crm/kyc/documents/${encodeURIComponent(id)}/original`, {
    headers: token ? {Authorization: 'Bearer ' + token} : {},
  });
  if (!res.ok) throw new Error((await res.json()).error || 'Download failed.');
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
