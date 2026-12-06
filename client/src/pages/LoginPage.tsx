import React, { useState } from 'react';
import { Eye, EyeOff, Lock, Mail } from 'lucide-react';
import { AuthUser } from '../types';
import { apiFetch } from '../api/client';
import { getPortalMode, isUserAllowedInMode, portalTitleForMode } from '../portalMode';

export const LoginPage: React.FC<{
  onAuthenticated: (token: string, user: AuthUser) => void;
}> = ({ onAuthenticated }) => {
  const portalMode = getPortalMode();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    try {
      const res = await apiFetch<{ token: string; user: AuthUser }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password }),
      });
      if (!isUserAllowedInMode(res.user.portal, portalMode)) {
        setError(`Access restricted: this URL serves the ${portalMode} Portal only.`);
        return;
      }
      onAuthenticated(res.token, res.user);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Invalid email/phone or password');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-screen w-full flex-col items-center justify-center overflow-hidden bg-[#1A0436] px-4 py-6">
      {/* Crisp MKASH background image in natural orientation */}
      <img
        src="/images/mkash-login-bg.jpg"
        alt=""
        aria-hidden="true"
        decoding="async"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center"
      />

      {/* Balanced subtle scrim so centered card stays crisp over sharp photo */}
      <div className="pointer-events-none absolute inset-0 bg-[#16022E]/35" />

      {/* Compact Minimalistic Login Card Column — centered */}
      <div className="relative z-10 flex w-full max-w-[340px] flex-col items-center">
        <div className="w-full rounded-[28px] bg-gradient-to-br from-[#FE9A02] via-[#F86805] to-[#A30653] p-[2.5px] shadow-[0_24px_60px_rgba(12,1,28,0.65)]">
          <div className="w-full rounded-[25.5px] bg-[#230249]/95 px-5 py-6 text-white">
            {/* Top Transparent White-Text MKASH Logo */}
            <div className="mx-auto flex h-16 w-56 items-center justify-center rounded-2xl bg-[#16022E]/75 px-3.5 py-2 shadow-xl ring-2 ring-[#FE9A02]/60">
              <img
                src="/images/mkash-logo.png"
                alt="MKASH Logo"
                fetchPriority="high"
                className="h-full w-full object-contain"
              />
            </div>

            {/* App Name */}
            <h1 className="mt-3 text-center font-display text-xl font-extrabold tracking-tight text-white">
              {portalTitleForMode(portalMode)}
            </h1>

            {/* Inner Welcome Banner Card */}
            <div className="mt-3 rounded-2xl border border-white/12 bg-gradient-to-r from-[#3D0478] via-[#7A039E] to-[#A30653] px-4 py-3 text-center shadow-inner">
              <div className="font-display text-lg font-extrabold text-white">Welcome Back</div>
              <p className="mt-0.5 text-[11px] font-medium text-white/85">
                {portalMode === 'ALL'
                  ? 'Sign in to your account'
                  : `Sign in to your ${portalMode} account`}
              </p>
            </div>

            {error && (
              <div className="mt-4 rounded-xl border border-[#F86805]/50 bg-[#A30653]/30 px-3 py-2 text-center text-xs text-white">
                {error}
              </div>
            )}
            {infoMsg && (
              <div className="mt-4 rounded-xl border border-[#FE9A02]/50 bg-[#310264]/70 px-3 py-2 text-center text-xs text-[#FE9A02]">
                {infoMsg}
              </div>
            )}

            {/* Form */}
            <form onSubmit={handleLogin} autoComplete="off" className="mt-5 space-y-4">
              <div>
                <label className="mb-1.5 block text-[11px] font-bold uppercase tracking-wider text-white/90">
                  Email or Phone Number
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-white/60" />
                  <input
                    type="text"
                    required
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    placeholder="Enter email or phone"
                    autoComplete="username"
                    className="w-full rounded-xl border border-white/20 bg-white/8 py-3 pl-10 pr-3.5 text-sm text-white placeholder-white/45 focus:border-[#FE9A02] focus:bg-white/12 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[11px] font-bold uppercase tracking-wider text-white/90">
                    Password
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setInfoMsg('Contact your SME Administrator or MKASH Support for MFA reset.')
                    }
                    className="text-xs font-semibold text-[#FE9A02] hover:underline"
                  >
                    Forgot?
                  </button>
                </div>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-white/60" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    autoComplete="current-password"
                    className="w-full rounded-xl border border-white/20 bg-white/8 py-3 pl-10 pr-10 text-sm text-white placeholder-white/45 focus:border-[#FE9A02] focus:bg-white/12 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-3 top-3 rounded-md p-0.5 text-white/60 hover:text-white"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="mt-1 w-full rounded-xl bg-gradient-to-r from-[#9403AC] via-[#A30653] to-[#F86805] py-3 text-sm font-bold text-white shadow-lg transition hover:brightness-110 disabled:opacity-60"
              >
                {busy ? 'Signing In...' : 'Sign In'}
              </button>
            </form>

            {/* Clean Production Help Text */}
            <div className="mt-5 text-center text-xs text-white/80">
              Need access?{' '}
              <span className="font-semibold text-[#FE9A02]">Contact your MKASH Administrator.</span>
            </div>
          </div>
        </div>

        {/* Footer Outside Card */}
        <footer className="mt-5 text-center text-xs text-white/85 drop-shadow">
          &copy; 2026 MKASH. Serving the Underserved. All rights reserved.
        </footer>
      </div>
    </div>
  );
};
