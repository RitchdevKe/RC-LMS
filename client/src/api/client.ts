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

export function endSession(token: string, idle = false, why = '') {
  if (token !== getStoredToken()) return;
  clearStoredAuth();
  sessionStorage.setItem(NOTICE_KEY, why || (idle ? 'Signed out after 10 minutes of inactivity.' : 'Your session ended. Please sign in again.'));
  if (idle) {
    void fetch('/api/auth/logout', {method:'POST',keepalive:true,headers:{Authorization:'Bearer '+token}}).catch(() => {});
  }
  window.location.reload();
}

const signInUnavailable = 'Sign-in is temporarily unavailable. Try again shortly.';

function authError(path: string, status: number, error: unknown): string {
  if (status === 429 && (path === '/auth/login' || !error)) return 'Too many attempts. Try again later.';
  if (path === '/auth/login') {
    if (status === 401) {
      if (typeof error === 'string' && error.startsWith('Your first SME password expired.')) {
        return 'Your first password expired. Choose Forgot password.';
      }
      return 'Check your email or phone number and password.';
    }
    if (status === 400) return 'Enter your email or phone number and password.';
    if (status === 409) return 'Contact MKASH to confirm your mobile number.';
    return signInUnavailable;
  }
  // Preserve actionable OTP and recovery guidance, never gateway pages or stack traces.
  if ((status < 500 || status === 503) && typeof error === 'string' &&
      error.length <= 240 && error.trim() && !/[<>\r\n]|&lt;|\bat \S+\s*\(/i.test(error)) {
    return error;
  }
  return signInUnavailable;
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

  const auth = path === '/auth/login' || path.startsWith('/auth/mfa/') || path.startsWith('/auth/recovery/');
  let res: Response;
  let text: string;
  try {
    res = await fetch(`/api${path}`, { ...options, headers });
    text = await res.text();
  } catch (error) {
    if (auth && !options.signal?.aborted) throw new Error('Unable to connect. Check your connection and try again.');
    throw error;
  }

  if (res.status === 401 && token && path !== '/auth/logout') {
    let why = '';
    try { const body = JSON.parse(text); if (body.reason === 'OTHER_DEVICE') why = String(body.error); } catch { /* The usual notice is shown. */ }
    endSession(token, !why && Date.now() >= getDeadline(), why);
  }
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    if (auth) throw new Error(res.status === 429 ? 'Too many attempts. Try again later.' : signInUnavailable);
    data = { error: text };
  }
  if (auth && !res.ok) {
    const error = data && typeof data === 'object' && 'error' in data ? data.error : undefined;
    throw new Error(authError(path, res.status, error));
  }
  if (auth && res.status !== 204 && (!text || !data || typeof data !== 'object' || Array.isArray(data))) {
    throw new Error(signInUnavailable);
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
