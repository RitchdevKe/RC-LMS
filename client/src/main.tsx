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

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PortalRecovery><App /></PortalRecovery>
  </React.StrictMode>
);
