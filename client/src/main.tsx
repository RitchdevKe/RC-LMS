import { StaffSetup } from './pages/StaffSetup';
import { PasswordSetup } from './pages/PasswordSetup';
import { clearStoredAuth } from './api/client';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/theme.css';

// An open sign-in tab can still reference the previous release after OTP.
class PortalRecovery extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    if (!/dynamically imported module|importing a module script|module script failed|preload CSS|loading chunk/i.test(error?.message)) return;
    try {
      const key = 'mkash:asset-retry';
      if (Date.now() - Number(sessionStorage.getItem(key) || 0) < 60000) return;
      sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
    } catch {
      // If storage is unavailable, leave the manual reload action visible.
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#310264] p-6 text-center text-white">
        <div role="alert" className="max-w-sm space-y-4">
          <h1 className="text-xl font-bold">MKASH couldn’t load this page</h1>
          <p>Check your connection and reload to get the latest version.</p>
          <button className="rounded-xl bg-[#29d6ae] px-6 py-3 font-bold text-[#230249]" onClick={() => window.location.reload()}>Reload page</button>
        </div>
      </main>
    );
  }
}

const root = ReactDOM.createRoot(document.getElementById('root')!);

function openPortal() {
  root.render(<React.StrictMode><PortalRecovery><App /></PortalRecovery></React.StrictMode>);
}

function unavailable(duplicate: boolean) {
  // "Duplicate tab" can copy sessionStorage. Never revoke the original's token.
  clearStoredAuth();
  root.render(
    <main className="flex min-h-screen items-center justify-center bg-[#310264] p-6 text-center text-white">
      <div role="alert" className="max-w-sm space-y-4">
        <h1 className="text-xl font-bold">{duplicate ? 'MKASH is open in another tab' : 'Secure tab access unavailable'}</h1>
        <p>{duplicate ? 'Return to that tab, or close it and try again here.' : 'Open this portal over HTTPS in an up-to-date browser.'}</p>
        <button className="rounded-xl bg-[#29d6ae] px-6 py-3 font-bold text-[#230249]" onClick={() => location.reload()}>Try again</button>
      </div>
    </main>
  );
}

// Acquire before React boots so a cloned tab never makes authenticated requests.
if (location.pathname==='/staff-setup') {
  // Keep the invitation out of access logs, referrers, storage and browser history.
  const invitation=location.hash.slice(1);
  history.replaceState(null,'',location.pathname);
  root.render(<StaffSetup token={invitation}/>);
} else if (location.pathname==='/setup-password') {
  // Same handling as Staff invitations: the token never reaches logs, storage or history.
  const link=location.hash.slice(1);
  history.replaceState(null,'',location.pathname);
  root.render(<PasswordSetup token={link}/>);
} else if (/^\/invoice\/[a-zA-Z0-9_-]+/.test(location.pathname)) {
  openPortal();
} else if (!navigator.locks) {
  unavailable(false);
} else {
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  void navigator.locks.request('mkash:portal', {ifAvailable:true}, lock => {
    if (!lock) return unavailable(true);
    openPortal();
    return new Promise<void>(release => window.addEventListener('pagehide', () => {
      document.documentElement.style.visibility = 'hidden';
      release();
    }, {once:true}));
  }).catch(() => unavailable(false));
}
