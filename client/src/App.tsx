import { userOnScreen } from './utils/access';
import {ApprovalRules} from './portals/admin/ApprovalRules';
import {EmailLanding, FinanceRegistration} from './components/common/EmailConsent';
import React, { Suspense, lazy, startTransition, useCallback, useEffect, useState } from 'react';
import { AuthUser, PersonaItem, PortalType } from './types';
import { apiFetch, clearStoredAuth, endSession, getDeadline, getStoredToken, setDeadline, setStoredAuth } from './api/client';
import { SessionActivity } from './SessionActivity';
import { canOpenNav, isOpenTab, siblingTabs } from './components/layout/navConfig';
import { LoginPage } from './pages/LoginPage';
import { getPortalMode, isUserAllowedInMode, tabTitle } from './portalMode';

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
  <div className="flex h-screen items-center justify-center bg-[#162E6E] text-sm font-semibold text-white">
    Loading MKASH Portal...
  </div>
);

const EmployerDesk=lazy(()=>import('./portals/admin/EmployerDesk'));
const EnquiriesModule=lazy(()=>import('./portals/admin/EnquiriesModule').then(m=>({default:m.EnquiriesModule})));
const SalesDesk=lazy(()=>import('./portals/admin/SalesDesk'));

function WorkspaceViews({ labels, children }: {
  labels: [string, string];
  children: [React.ReactNode, React.ReactNode];
}) {
  const [view, setView] = useState(0);
  return (
    <div className="min-w-0 space-y-3">
      <div role="group" aria-label="Workspace views" className="inline-flex max-w-full gap-1 rounded-xl border border-[#DCE4F2] bg-white p-1">
        {labels.map((label, index) => (
          <button key={label} type="button" aria-pressed={view === index}
            onClick={() => setView(index)}
            className={'min-h-11 flex-1 rounded-lg px-3 py-2 text-sm font-semibold sm:flex-auto ' +
              (view === index ? 'bg-[#162E6E] text-white' : 'text-[#4A5878] hover:bg-blue-50')}>
            {label}
          </button>
        ))}
      </div>
      {children[view]}
    </div>
  );
}

function SubmoduleTabs({ activeNav, allowed, onSelect }: {
  activeNav: string;
  allowed?: string[];
  onSelect: (id: string) => void;
}) {
  const tabs = siblingTabs(activeNav, allowed);
  if (!tabs.length) return null;
  return (
    <nav aria-label="Submodule tabs" className="mb-3 inline-flex max-w-full flex-wrap gap-1 rounded-xl border border-[#DCE4F2] bg-white p-1">
      {tabs.map((tab) => (
        <button key={tab.id} type="button" aria-current={isOpenTab(tab, activeNav, tabs) ? 'page' : undefined}
          onClick={() => onSelect(tab.id)}
          className={'min-h-11 flex-1 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-semibold sm:flex-auto ' +
            (isOpenTab(tab, activeNav, tabs) ? 'bg-[#162E6E] text-white' : 'text-[#4A5878] hover:bg-blue-50')}>
          {tab.label}
        </button>
      ))}
    </nav>
  );
}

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

const linkPath=location.pathname;
let linkToken='';
if(['/email-invoice','/financing','/register-financing'].includes(linkPath)){
  linkToken=location.hash.slice(1);
  history.replaceState(null,'',linkPath);
}
export function App() {
  if(linkPath==='/register-financing')return <FinanceRegistration token={linkToken}/>;
  if(linkPath==='/email-invoice')return <EmailLanding path={linkPath} token={linkToken}/>;
  const publicInvoiceMatch = window.location.pathname.match(/^\/invoice\/([a-zA-Z0-9_-]+)/);
  if (publicInvoiceMatch) {
    return (
      <Suspense fallback={<PortalLoader />}>
        <PublicInvoicePage token={publicInvoiceMatch[1]} />
      </Suspense>
    );
  }

  const [linkPending,setLinkPending]=useState(['/financing','/payroll-reminder'].includes(linkPath));
  const portalMode = getPortalMode();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [personaStatus, setPersonaStatus] = useState('');
  const [personas, setPersonas] = useState<PersonaItem[]>([]);
  const [creditStart,setCreditStart]=useState<{id:string;family:string}>();
  const [activeNav, showNav] = useState<string>('dashboard:overview');
  // Keeps the current screen visible until the next one is ready, instead of flashing a loading box.
  const setActiveNav = useCallback((nav: string) => startTransition(() => showNav(nav)), []);
  useEffect(()=>{if(activeNav!=='credit:applications')setCreditStart(undefined)},[activeNav]);
  const [booting, setBooting] = useState(() => Boolean(getStoredToken()));


  // Fetch the other Main screens in the background after sign-in, so the first visit to each is quick too.
  useEffect(() => {
    if (user?.portal !== 'ADMIN') return;
    const t = window.setTimeout(() => { void Promise.allSettled([import('./portals/admin/AdminModulesPart1'), import('./portals/admin/AdminModulesPart2')]); }, 1500);
    return () => window.clearTimeout(t);
  }, [user?.portal]);
  useEffect(() => { document.title = tabTitle(portalMode, user?.portal); }, [portalMode, user?.portal]);
  useEffect(() => {
    const token = getStoredToken();
    if (!token) {
      setBooting(false);
      return;
    }
    if (getDeadline() <= Date.now()) {
      endSession(token, true);
      return;
    }
    const init = async () => {
      try {
        const started = Date.now();
        const me = await apiFetch<{ user: AuthUser; remainingMs: number }>('/auth/me');
        if (getStoredToken() !== token) return;
        if (Number.isFinite(me.remainingMs)) setDeadline(Math.min(getDeadline(), started + me.remainingMs));
        if (isUserAllowedInMode(me.user.portal, portalMode)) {
          setUser(me.user);
          showNav(defaultNavForPortal(me.user.portal));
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
    setStoredAuth(token);
    const defaultNav = defaultNavForPortal(nextUser.portal);
    if (
      nextUser.portal === 'ADMIN' &&
      nextUser.access?.allowedSubmodules?.length &&
      !nextUser.access.allowedSubmodules.includes(defaultNav)
    ) {
      showNav(nextUser.access.allowedSubmodules[0]);
    } else {
      showNav(defaultNav);
    }
    setUser(nextUser);
  };

  const refreshAuth = async () => {
    const token = getStoredToken();
    if (!token) return;
    try {
      const me = await apiFetch<{ user: AuthUser }>('/auth/me');
      if (token !== getStoredToken()) return;
      setUser(me.user);
    } catch {
      // ignore transient errors
    }
  };

  useEffect(() => {
    if (user?.portal !== 'ADMIN' || !user.access?.allowedSubmodules?.length) return;
    if (!canOpenNav(activeNav, user.access.allowedSubmodules)) {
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
    // Clear the local session immediately, even on an unresponsive connection.
    void apiFetch('/auth/logout', { method: 'POST', keepalive: true }).catch(() => {});
    clearStoredAuth();
    setUser(null);
  };

  if (booting) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#162E6E] text-sm font-semibold text-white">
        Initializing MKASH Platform...
      </div>
    );
  }

  if (!user) {
    return <LoginPage onAuthenticated={handleAuthenticated} />;
  }
  const token = getStoredToken();
  const activity = token && <SessionActivity key={token} token={token} onLogout={handleLogout}/>;
  if(linkPending)return <>{activity}<EmailLanding path={linkPath} token={linkToken} cancel={handleLogout}
    proceed={nav=>{linkToken='';setActiveNav(nav);setLinkPending(false);}}/></>;

  const signedIn = user;
  const renderAdminContent = () => {
    // Buttons on a screen follow the features allowed in that submodule.
    const user = userOnScreen(signedIn, activeNav);
    if (
      user.access?.allowedSubmodules?.length &&
      !canOpenNav(activeNav, user.access.allowedSubmodules)
    ) {
      return (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-8 text-center text-xs text-amber-900">
          <div className="text-sm font-bold text-[#162E6E]">Access Restricted by Role Policy</div>
          <p className="mt-1">
            Your assigned role (<strong>{user.access.roleName || user.role}</strong>) does not permit access to{' '}
            <code>{activeNav}</code>. Contact Super Admin to adjust role permissions in Settings.
          </p>
        </div>
      );
    }
    if (activeNav === 'settings:approvals') return <ApprovalRules/>;
    if (activeNav === 'crm:enquiries') return <EnquiriesModule user={user} />;
    if (activeNav === 'crm:sales-team') return <SalesDesk user={user} commissions={false} />;

    const operations = (
      <AdminModulesPart2 activeNav={activeNav} currentUser={user} personas={personas}
        personaStatus={personaStatus} onSwitchPersona={handleSwitchPersona}
        onRefreshAccess={refreshAuth} onNavigate={setActiveNav} />
    );
    if (activeNav === 'payments:outbound') {
      const allowed = user.access?.allowedSubmodules;
      if (!allowed?.includes('loans:salary-advance')) return operations;
      const transactions = <EmployerDesk user={user} page="transactions" navigate={setActiveNav} />;
      if (!allowed.includes('payments:outbound')) return transactions;
      return (
        <WorkspaceViews key={activeNav} labels={['All outgoing payments', 'Salary advance transactions']}>
          {operations}
          {transactions}
        </WorkspaceViews>
      );
    }
    if (activeNav === 'payments:commissions') return <SalesDesk user={user} commissions />;
    const mod = activeNav.split(':')[0];
    if (mod === 'dashboard') {
      return <DashboardOverview subTab={activeNav} user={user} onNavigate={setActiveNav} />;
    }
    if (['marketing', 'crm', 'registration', 'kyc', 'credit', 'products', 'loans', 'payroll'].includes(mod)) {
      return <AdminModulesPart1 creditStart={creditStart} setCreditStart={setCreditStart} activeNav={activeNav} user={user} onNavigate={setActiveNav} />;
    }
    return operations;
  };

  return (
    <>
      {activity}
      <Suspense fallback={<PortalLoader />}>
        <AppShell
          user={user}
          activeNav={activeNav}
          onSelectNav={setActiveNav}
          onLogout={handleLogout}
          key={user.userId}
          onReturnFromPreview={handleReturnFromPreview}
        >
          {user.portal === 'ADMIN' && (
            <SubmoduleTabs activeNav={activeNav} allowed={user.access?.allowedSubmodules} onSelect={setActiveNav} />
          )}
          <Suspense fallback={<div role="status" className="rc-late rounded-2xl border border-[#DCE4F2] bg-white p-6 text-sm font-semibold text-[#162E6E]">
            Loading module…
          </div>}>
          {user.portal === 'ADMIN' && renderAdminContent()}
          {user.portal === 'CLIENT' && (
            <ClientPortal user={user} activeNav={activeNav} onNavigate={setActiveNav} />
          )}
          {user.portal === 'SME' && <SmePortal user={user} activeNav={activeNav} onNavigate={setActiveNav} />}
          {user.portal === 'EMPLOYEE' && <EmployeePortal user={user} activeNav={activeNav} onNavigate={setActiveNav} />}
          {user.portal === 'AFFILIATE' && <AffiliatePortal user={user} />}
          </Suspense>
        </AppShell>
      </Suspense>
    </>
  );
}

export default App;
