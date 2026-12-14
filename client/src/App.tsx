import React, { Suspense, lazy, useEffect, useState } from 'react';
import { AuthUser, PersonaItem, PortalType } from './types';
import { apiFetch, clearStoredAuth, getStoredToken, setStoredAuth } from './api/client';
import { LoginPage } from './pages/LoginPage';
import { getPortalMode, isUserAllowedInMode, portalTitleForMode } from './portalMode';

const AppShell = lazy(() => import('./components/layout/AppShell').then((m) => ({ default: m.AppShell })));
const PublicInvoicePage = lazy(() =>
  import('./pages/PublicInvoicePage').then((m) => ({ default: m.PublicInvoicePage }))
);
const DashboardOverview = lazy(() =>
  import('./portals/admin/DashboardOverview').then((m) => ({ default: m.DashboardOverview }))
);
const AdminModulesPart1 = lazy(() =>
  import('./portals/admin/AdminModulesPart1').then((m) => ({ default: m.AdminModulesPart1 }))
);
const AdminModulesPart2 = lazy(() =>
  import('./portals/admin/AdminModulesPart2').then((m) => ({ default: m.AdminModulesPart2 }))
);
const ClientPortal = lazy(() =>
  import('./portals/client/ClientPortal').then((m) => ({ default: m.ClientPortal }))
);
const SmePortal = lazy(() => import('./portals/sme/SmePortal').then((m) => ({ default: m.SmePortal })));
const EmployeePortal = lazy(() =>
  import('./portals/employee/EmployeePortal').then((m) => ({ default: m.EmployeePortal }))
);
const AffiliatePortal = lazy(() =>
  import('./portals/affiliate/AffiliatePortal').then((m) => ({ default: m.AffiliatePortal }))
);

const PortalLoader: React.FC = () => (
  <div className="flex h-screen items-center justify-center bg-[#310264] text-sm font-semibold text-white">
    Loading MKASH Portal...
  </div>
);

const EmployerDesk=lazy(()=>import('./portals/admin/EmployerDesk'));
const SalesDesk=lazy(()=>import('./portals/admin/SalesDesk'));
const requiredNav=(id:string)=>id==='sales'?'affiliates:partners':id==='commission-payments'?'payments:commissions':id==='companies'?'registration:smes':id==='transactions'?'loans:salary-advance':id;

function defaultNavForPortal(portal: PortalType): string {
  switch (portal) {
    case 'ADMIN':
      return 'dashboard:overview';
    case 'CLIENT':
      return 'client:dashboard';
    case 'SME':
      return 'sme:dashboard';
    case 'EMPLOYEE':
      return 'employee:dashboard';
    case 'AFFILIATE':
      return 'affiliate:dashboard';
  }
}

export function App() {
  const publicInvoiceMatch = window.location.pathname.match(/^\/invoice\/([a-zA-Z0-9_-]+)/);
  if (publicInvoiceMatch) {
    return (
      <Suspense fallback={<PortalLoader />}>
        <PublicInvoicePage token={publicInvoiceMatch[1]} />
      </Suspense>
    );
  }

  const portalMode = getPortalMode();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [personaStatus, setPersonaStatus] = useState('');
  const [personas, setPersonas] = useState<PersonaItem[]>([]);
  const [activeNav, setActiveNav] = useState<string>('dashboard:overview');
  const [booting, setBooting] = useState(() => Boolean(getStoredToken()));

  useEffect(() => {
    document.title = portalTitleForMode(portalMode);
    if (!getStoredToken()) {
      setBooting(false);
      return;
    }
    const init = async () => {
      try {
        const me = await apiFetch<{ user: AuthUser }>('/auth/me');
        if (isUserAllowedInMode(me.user.portal, portalMode)) {
          setUser(me.user);
          setActiveNav(defaultNavForPortal(me.user.portal));
        } else {
          clearStoredAuth();
        }
      } catch {
        clearStoredAuth();
      }
      setBooting(false);
    };
    init();
  }, [portalMode]);

  const canPreview = Boolean(user?.portal === 'ADMIN' && !user.isPreview && user.access?.allowedSubmodules.includes('testing-dashboard:preview'));
  const showPreviewDirectory = canPreview && activeNav === 'testing-dashboard:preview';
  useEffect(() => {
    setPersonas([]);
    setPersonaStatus('');
    if (!showPreviewDirectory) return;
    let active = true;
    setPersonaStatus('Loading preview accounts…');
    apiFetch<{ personas: PersonaItem[] }>('/auth/personas')
      .then((response) => {
        if (active) {
          setPersonas(response.personas.filter(p => isUserAllowedInMode(p.portal, portalMode)));
          setPersonaStatus('');
        }
      })
      .catch((error) => {
        if (active) setPersonaStatus(error instanceof Error ? error.message : 'Could not load preview accounts.');
      });
    return () => { active = false; };
  }, [showPreviewDirectory, user?.userId, portalMode]);

  const handleAuthenticated = (token: string, nextUser: AuthUser) => {
    setStoredAuth(token, nextUser);
    const defaultNav = defaultNavForPortal(nextUser.portal);
    if (
      nextUser.portal === 'ADMIN' &&
      nextUser.access?.allowedSubmodules?.length &&
      !nextUser.access.allowedSubmodules.includes(defaultNav)
    ) {
      setActiveNav(nextUser.access.allowedSubmodules[0]);
    } else {
      setActiveNav(defaultNav);
    }
    setUser(nextUser);
  };

  const refreshAuth = async () => {
    const token = getStoredToken();
    if (!token) return;
    try {
      const me = await apiFetch<{ user: AuthUser }>('/auth/me');
      setStoredAuth(token, me.user);
      setUser(me.user);
    } catch {
      // ignore transient errors
    }
  };

  useEffect(() => {
    if (user?.portal !== 'ADMIN' || !user.access?.allowedSubmodules?.length) return;
    if (!user.access.allowedSubmodules.includes(requiredNav(activeNav))) {
      setActiveNav(user.access.allowedSubmodules[0]);
    }
  }, [user?.portal, user?.access, activeNav]);

  const handleSwitchPersona = async (userId: string) => {
    const res = await apiFetch<{ token: string; user: AuthUser }>('/auth/switch-persona', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    });
    handleAuthenticated(res.token, res.user);
  };

  const handleReturnFromPreview = async () => {
    const res = await apiFetch<{ token: string; user: AuthUser }>('/auth/return-persona', { method: 'POST' });
    handleAuthenticated(res.token, res.user);
    if (res.user.access?.allowedSubmodules.includes('testing-dashboard:preview')) setActiveNav('testing-dashboard:preview');
  };

  const handleLogout = async () => {
    try {
      await apiFetch('/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    clearStoredAuth();
    setUser(null);
  };

  if (booting) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#310264] text-sm font-semibold text-white">
        Initializing MKASH Platform...
      </div>
    );
  }

  if (!user) {
    return <LoginPage onAuthenticated={handleAuthenticated} />;
  }

  const renderAdminContent = () => {
    if (
      user.access?.allowedSubmodules?.length &&
      !user.access.allowedSubmodules.includes(requiredNav(activeNav))
    ) {
      return (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-8 text-center text-xs text-amber-900">
          <div className="text-sm font-bold text-[#310264]">Access Restricted by Role Policy</div>
          <p className="mt-1">
            Your assigned role (<strong>{user.access.roleName || user.role}</strong>) does not permit access to{' '}
            <code>{activeNav}</code>. Contact Super Admin to adjust role permissions in Settings.
          </p>
        </div>
      );
    }
    if(activeNav==='sales'||activeNav==='commission-payments')return <SalesDesk key={activeNav} user={user} commissions={activeNav==='commission-payments'}/>;
    if(activeNav==='companies'||activeNav==='transactions')
      return <EmployerDesk key={activeNav} user={user} page={activeNav} navigate={setActiveNav}/>;
    const mod = activeNav.split(':')[0];
    if (mod === 'dashboard') {
      return <DashboardOverview subTab={activeNav} user={user} onNavigate={setActiveNav} />;
    }
    if (['marketing', 'crm', 'registration', 'kyc', 'credit', 'products', 'loans', 'payroll'].includes(mod)) {
      return <AdminModulesPart1 activeNav={activeNav} user={user} onNavigate={setActiveNav} />;
    }
    return (
      <AdminModulesPart2
        activeNav={activeNav}
        currentUser={user}
        personas={personas}
        personaStatus={personaStatus}
        onSwitchPersona={handleSwitchPersona}
        onRefreshAccess={refreshAuth}
        onNavigate={setActiveNav}
      />
    );
  };

  return (
    <Suspense fallback={<PortalLoader />}>
      <AppShell
        user={user}
        activeNav={activeNav}
        onSelectNav={setActiveNav}
        onLogout={handleLogout}
        key={user.userId}
        onReturnFromPreview={handleReturnFromPreview}
      >
        {user.portal === 'ADMIN' && renderAdminContent()}
        {user.portal === 'CLIENT' && (
          <ClientPortal user={user} activeNav={activeNav} onNavigate={setActiveNav} />
        )}
        {user.portal === 'SME' && <SmePortal user={user} activeNav={activeNav} onNavigate={setActiveNav} />}
        {user.portal === 'EMPLOYEE' && <EmployeePortal user={user} activeNav={activeNav} onNavigate={setActiveNav} />}
        {user.portal === 'AFFILIATE' && <AffiliatePortal user={user} />}
      </AppShell>
    </Suspense>
  );
}

export default App;
