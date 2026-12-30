import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Award,
  BarChart3,
  Bell,
  BookOpen,
  Briefcase,
  Building2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Handshake,
  Landmark,
  Layers,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  Megaphone,
  Menu,
  MessageSquare,
  Scale,
  Server,
  Settings,
  ShieldCheck,
  Smartphone,
  UserCheck,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { AuthUser, NotificationItem } from '../../types';
import { ADMIN_NAV_MODULES, NavModule, PORTAL_NAVS, isOpenTab, moduleTabs, openTabs } from './navConfig';
import { apiFetch } from '../../api/client';
import { Badge } from '../common/Badge';

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  LayoutDashboard,
  Megaphone,
  Handshake,
  Building2,
  ShieldCheck,
  Scale,
  Layers,
  Landmark,
  Users,
  ArrowLeftRight,
  AlertTriangle,
  GitBranch,
  Server,
  BookOpen,
  Briefcase,
  Award,
  LifeBuoy,
  BarChart3,
  Settings,
  Smartphone,
  Wallet,
};

function formatNairobiClock(now: Date): string {
  return new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);
}

export const AppShell: React.FC<{
  user: AuthUser;
  activeNav: string;
  onSelectNav: (navId: string) => void;
  onLogout: () => void;
  onReturnFromPreview: () => Promise<void>;
  children: React.ReactNode;
}> = ({ user, activeNav, onSelectNav, onLogout, onReturnFromPreview, children }) => {
  const [returning, setReturning] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [nairobiTime, setNairobiTime] = useState(() => formatNairobiClock(new Date()));
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [openPopover, setOpenPopover] = useState<'NOTIF' | 'MSG' | 'PROFILE' | null>(null);

  const allModules: NavModule[] =
    user.portal === 'ADMIN' ? ADMIN_NAV_MODULES : PORTAL_NAVS[user.portal];

  const modules: NavModule[] =
    user.portal === 'ADMIN' && user.access?.allowedSubmodules?.length
      ? (() => {
          const allowed = user.access.allowedSubmodules;
          const filtered = allModules
            .map((m) => ({
              ...m,
              // A merged submodule opens on the first of its screens this role may use.
              children: m.children.flatMap((c) => {
                const tabs = openTabs(c, allowed);
                return tabs.length ? [{ ...c, id: tabs[0].id, tabs }] : [];
              }),
            }))
            .filter((m) => m.children.length > 0);
          return filtered.length > 0 ? filtered : [allModules[0]];
        })()
      : allModules;

  const isActiveChild = (c: NavModule['children'][number]) =>
    c.id === activeNav || Boolean(c.tabs?.some((tab) => tab.id === activeNav));
  const activeParentId = modules.find((m) => m.children.some(isActiveChild))?.id || modules[0]?.id;

  const directNavigation = ['CLIENT', 'SME', 'EMPLOYEE'].includes(user.portal);
  const features = directNavigation ? modules.find(m => m.id === activeParentId) : undefined;
  const featureTabs = moduleTabs(features);
  const workspace = React.useRef<HTMLElement>(null);
  React.useLayoutEffect(() => {
    if (workspace.current) workspace.current.scrollTop = 0;
  }, [activeNav, user.portal]);

  const [expandedModules, setExpandedModules] = useState<Record<string, boolean>>(() => ({
    [activeParentId]: true,
  }));

  useEffect(() => {
    setExpandedModules((prev) => ({ ...prev, [activeParentId]: true }));
  }, [activeParentId]);

  useEffect(() => {
    const timer = setInterval(() => setNairobiTime(formatNairobiClock(new Date())), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let current = true;
    const load = () => apiFetch<{ notifications: NotificationItem[] }>('/auth/notifications')
      .then((d) => { if (current) setNotifications(d.notifications || []); })
      .catch(() => {});
    load();
    // Approval tasks change as colleagues prepare and decide records, so keep the bell current.
    const timer = setInterval(load, 60_000);
    return () => { current = false; clearInterval(timer); };
  }, [user.userId, activeNav]);

  const supportNav = modules.flatMap(m => m.children).find(c =>
    ['support:cases', 'client:support', 'sme:support', 'employee:support'].includes(c.id)
  );
  const [messages, setMessages] = useState<Array<{ id: string; case_no: string; subject: string; status: string }> | null>(null);
  const [messageError, setMessageError] = useState(false);
  useEffect(() => {
    if (openPopover !== 'MSG' || !supportNav) return;
    let current = true;
    setMessages(null);
    setMessageError(false);
    apiFetch<{ cases: NonNullable<typeof messages> }>('/operations/support-cases')
      .then(({ cases }) => { if (current) setMessages(cases.slice(0, 4)); })
      .catch(() => { if (current) setMessageError(true); });
    return () => { current = false; };
  }, [openPopover, supportNav?.id, user.userId]);

  const unreadCount = notifications.filter((n) => n.is_read === 0).length;
  const initials = user.fullName
    .split(' ')
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const toggleModule = (modId: string) => {
    if (sidebarCollapsed) {
      setSidebarCollapsed(false);
      setExpandedModules((prev) => ({ ...prev, [modId]: true }));
      return;
    }
    setExpandedModules((prev) => ({ ...prev, [modId]: !prev[modId] }));
  };

  const openApprovalTask = (n: NotificationItem) => {
    if (!n.link) return;
    setOpenPopover(null);
    setMobileMenuOpen(false);
    onSelectNav(n.link);
  };
  const approvalTaskCount = notifications.filter((n) => n.kind === 'APPROVAL_TASK').reduce((s, n) => s + (n.count || 1), 0);

  const markNotifRead = async (id: string) => {
    await apiFetch(`/auth/notifications/${id}/read`, { method: 'POST' });
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_read: 1 } : n)));
  };

  const company = ['SME', 'CLIENT'].includes(user.portal) ? user.companyName : null;
  const portalLabel =
    user.portal === 'ADMIN'
      ? 'ADMIN COMMAND PORTAL'
      : user.portal === 'SME'
      ? 'PAYROLL PORTAL'
      : user.portal === 'EMPLOYEE'
      ? 'EMPLOYEE SALARY ADVANCE'
      : user.portal === 'CLIENT'
      ? 'SME PORTAL'
      : 'AFFILIATE PARTNER PORTAL';

  const SidebarBody = (isMobile: boolean) => (
    <div
      className={`flex h-full flex-col bg-[#162E6E] text-white select-none overflow-hidden shadow-xl border-2 border-[#1F9D45] ${
        isMobile ? 'rounded-r-2xl border-l-0' : 'rounded-2xl'
      }`}
    >
      {/* Mobile-only Brand Header inside drawer */}
      {isMobile && (
        <div className="flex h-14 items-center justify-between border-b border-white/10 px-4 shrink-0">
          <img src="/images/mkash-logo.png" alt="MKASH" className="h-8 w-auto object-contain" />
        </div>
      )}

      {/* Scrollable Navigation Tree */}
      <nav
        aria-label="Portal Navigation"
        className="rc-sidebar-scroll flex-1 overflow-y-auto px-2 py-2.5 space-y-1"
      >
        {modules.map((mod) => {
          const IconComp = ICON_MAP[mod.iconName] || LayoutDashboard;
          const isParentActive = mod.id === activeParentId;
          // An area with a single screen opens it directly instead of listing it again underneath.
          const opensDirectly = directNavigation || mod.children.length === 1;
          const isExpanded = !opensDirectly && !!expandedModules[mod.id];

          return (
            <div key={mod.id} className="space-y-0.5">
              <button
                type="button"
                aria-current={opensDirectly && isParentActive ? 'page' : undefined}
                onClick={() => {
                  if (opensDirectly) {
                    if (!isParentActive) onSelectNav(mod.children[0].id);
                    else if (workspace.current) workspace.current.scrollTop = 0;
                    if (isMobile) setMobileMenuOpen(false);
                    return;
                  }
                  toggleModule(mod.id);
                }}
                title={sidebarCollapsed && !isMobile ? mod.label : undefined}
                className={`${directNavigation ? "min-h-11" : ""} flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-xs font-semibold transition-all ${
                  isParentActive
                    ? 'bg-gradient-to-r from-[#0149C5] via-[#0149C5] to-[#126430] text-white shadow-md'
                    : 'text-white/80 hover:bg-white/10 hover:text-white'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <IconComp className="h-4 w-4 shrink-0" />
                  {(!sidebarCollapsed || isMobile) && (
                    <span className="truncate">{mod.label}</span>
                  )}
                </span>
                {!opensDirectly && (!sidebarCollapsed || isMobile) && (
                  <span className="flex items-center gap-1.5 shrink-0">
                    {mod.badge && (
                      <span className="rounded bg-[#7BE495] px-1.5 py-0.5 text-[9px] font-bold text-[#162E6E]">
                        {mod.badge}
                      </span>
                    )}
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 opacity-80" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 opacity-60" />
                    )}
                  </span>
                )}
              </button>

              {(!sidebarCollapsed || isMobile) && isExpanded && (
                <div className="ml-4 space-y-0.5 border-l border-white/15 pl-2.5 py-1">
                  {mod.children.map((child) => {
                    const isChildActive = isActiveChild(child);
                    return (
                      <button
                        key={child.id}
                        aria-current={isChildActive ? 'page' : undefined}
                        type="button"
                        onClick={() => {
                          onSelectNav(child.id);
                          if (isMobile) setMobileMenuOpen(false);
                        }}
                        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                          isChildActive
                            ? 'bg-white/15 font-semibold text-[#BDF1C5]'
                            : 'text-white/70 hover:bg-white/8 hover:text-white'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                            isChildActive ? 'bg-[#7BE495]' : 'bg-white/30'
                          }`}
                        />
                        <span className="truncate">{child.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {/* Docked User Strip at Bottom (Preserved UI Section 4.2) */}
      <div className="border-t border-white/10 bg-[#041A5D] p-3 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#126430] to-[#126430] text-xs font-bold text-white shadow">
              {initials}
            </div>
            {(!sidebarCollapsed || isMobile) && (
              <div className="min-w-0">
                <div className="truncate text-xs font-bold text-white">{user.fullName}</div>
                <div className="truncate text-[10px] text-white/70">{user.role.replace(/_/g, ' ')}</div>
              </div>
            )}
          </div>
          {(!sidebarCollapsed || isMobile) && (
            <button
              type="button"
              onClick={onLogout}
              title="Sign Out"
              className="rounded-lg p-1.5 text-white/75 hover:bg-white/10 hover:text-[#BDF1C5]"
            >
              <LogOut className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div data-portal={user.portal} className="rc-shell flex h-dvh w-full flex-col gap-2.5 overflow-clip bg-[#F3F6FC] p-2.5">
      {/* Preserved Global Top Header — End-to-End above Sidebar & Content, Curved Corners, Uniform Primary Colour & Secondary Border */}
      <header className="relative z-40 flex h-16 w-full shrink-0 items-center justify-between rounded-2xl border-2 border-[#7BE495] bg-[#162E6E] px-4 lg:px-6 text-white shadow-lg">
        {/* Left: Sidebar Toggle & Brand */}
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              if (window.innerWidth < 768) {
                setMobileMenuOpen((v) => !v);
              } else {
                setSidebarCollapsed((v) => !v);
              }
            }}
            aria-label="Toggle navigation sidebar"
            aria-expanded={window.innerWidth < 768 ? mobileMenuOpen : !sidebarCollapsed}
            className="rounded-xl border border-white/25 bg-white/12 p-2 text-white transition hover:bg-white/22"
          >
            <Menu className="h-4 w-4" />
          </button>
          <div className="flex items-center gap-3">
            <img
              src="/images/mkash-logo.png"
              alt="MKASH"
              className="h-9 w-auto shrink-0 object-contain"
            />
            <span className="hidden sm:inline-block rounded-full bg-[#7BE495] px-2 py-0.5 text-[10px] font-extrabold text-[#162E6E]">
              KES • v1.0
            </span>
          </div>
        </div>

        {/* Center: Application Identity / Watermark */}
        <div className="hidden min-w-0 lg:flex items-center gap-2 rounded-full border border-white/25 bg-white/12 px-4 py-1">
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#7BE495]" />
          <span title={company || undefined} className={'max-w-xs truncate font-bold text-white ' + (company ? 'text-sm' : 'text-[11px] tracking-widest')}>
            {company || portalLabel}
          </span>
        </div>

        {/* Right: Nairobi Time, Messages, Notifications, Profile Menu */}
        <div className="flex items-center gap-2 sm:gap-2.5">
          <div className="hidden xl:flex items-center gap-1.5 rounded-xl border border-white/20 bg-white/12 px-3 py-1.5 text-[11px] font-medium text-white">
            <span className="font-bold text-[#7BE495]">EAT</span>
            <span className="font-mono-num">{nairobiTime}</span>
          </div>

          {/* Messages Popover Trigger */}
          <div className="relative">
            <button
              type="button"
              aria-label="Open messages"
              onClick={() => setOpenPopover(openPopover === 'MSG' ? null : 'MSG')}
              className="relative rounded-xl border border-white/25 bg-white/12 p-2 text-white transition hover:bg-white/22"
            >
              <MessageSquare className="h-4 w-4" />
            </button>
            {openPopover === 'MSG' && (
              <div className="rc-header-popup absolute right-0 mt-2 w-80 rounded-xl border border-[#DCE4F2] bg-white p-4 text-[#0F1B3D] shadow-xl z-50">
                <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-2 mb-2">
                  <span className="text-xs font-bold text-[#162E6E]">Secure Portal Messages</span>
                  {supportNav && <button type="button" onClick={() => {
                    onSelectNav(supportNav.id);
                    setOpenPopover(null);
                  }} className="text-xs font-semibold text-blue-800">View support desk</button>}
                </div>
                <div className="space-y-2 text-xs">
                  {!supportNav ? 'Support inbox unavailable for this role.' : messageError ? 'Could not load support cases.' :
                    messages === null ? 'Loading support cases…' : messages.length === 0 ? 'No support cases.' :
                    messages.map(item => <div key={item.id} className="rounded-lg bg-[#F3F6FC] p-2.5">
                      <strong>{item.subject}</strong>
                      <p className="mt-1">{item.case_no} · {item.status}</p>
                    </div>)}
                </div>
              </div>
            )}
          </div>

          {/* Notifications Popover Trigger */}
          <div className="relative">
            <button
              type="button"
              aria-label="Open notifications"
              onClick={() => setOpenPopover(openPopover === 'NOTIF' ? null : 'NOTIF')}
              className="relative rounded-xl border border-white/25 bg-white/12 p-2 text-white transition hover:bg-white/22"
            >
              <Bell className="h-4 w-4" />
              {unreadCount > 0 && (
                <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#7BE495] px-1 text-[10px] font-extrabold text-[#162E6E]">
                  {unreadCount}
                </span>
              )}
            </button>
            {openPopover === 'NOTIF' && (
              <div className="rc-header-popup absolute right-0 mt-2 w-80 rounded-xl border border-[#DCE4F2] bg-white p-4 text-[#0F1B3D] shadow-xl z-50">
                <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-2 mb-2">
                  <span className="text-xs font-bold text-[#162E6E]">
                    Notifications ({unreadCount} unread)
                  </span>
                  {approvalTaskCount > 0 && (
                    <span className="rounded-full bg-[#7BE495]/20 px-2 py-0.5 text-[10px] font-bold text-[#7A4A00]">
                      {approvalTaskCount} to approve
                    </span>
                  )}
                </div>
                <div className="max-h-72 space-y-2 overflow-y-auto">
                  {notifications.length === 0 ? (
                    <p className="py-4 text-center text-xs text-[#4A5878]">No notifications</p>
                  ) : (
                    notifications.map((n) => n.kind === 'APPROVAL_TASK' ? (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() => openApprovalTask(n)}
                        className="block w-full rounded-lg border border-[#F59E0B]/50 bg-[#FFF7EA] p-2.5 text-left text-xs transition hover:bg-[#FFEFD3]"
                      >
                        <span className="block font-bold text-[#162E6E]">{n.title}</span>
                        {n.message && <span className="mt-1 block text-[#4A5878]">{n.message}</span>}
                        <span className="mt-1.5 block font-semibold text-[#0149C5]">Open to review →</span>
                      </button>
                    ) : (
                      <div
                        key={n.id}
                        onClick={() => markNotifRead(n.id)}
                        className={`cursor-pointer rounded-lg border p-2.5 text-xs transition ${
                          n.is_read ? 'border-[#DCE4F2] bg-white opacity-75' : 'border-[#0149C5]/30 bg-[#F1F6FF]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-[#162E6E]">{n.title}</span>
                          <Badge>{n.severity}</Badge>
                        </div>
                        <p className="mt-1 text-[#4A5878]">{n.message}</p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Profile & Instant Portal/Persona Switcher */}
          <div className="relative">
            <button
              type="button"
              aria-label="Open profile menu"
              onClick={() => setOpenPopover(openPopover === 'PROFILE' ? null : 'PROFILE')}
              className="flex items-center gap-2 rounded-xl border border-white/25 bg-white/15 px-2.5 py-1.5 text-white transition hover:bg-white/25"
            >
              <div className="flex h-7 w-7 items-center justify-center rounded-full bg-[#7BE495] text-[11px] font-extrabold text-[#162E6E]">
                {initials}
              </div>
              <div className="hidden sm:block text-left">
                <div className="text-xs font-bold text-white leading-tight">{user.fullName}</div>
                <div className="text-[10px] text-white/80 leading-tight">{user.portal} • {user.role}</div>
              </div>
              <ChevronDown className="h-3.5 w-3.5 text-white/85" />
            </button>

            {openPopover === 'PROFILE' && (
              <div className="rc-header-popup absolute right-0 mt-2 w-80 rounded-xl border border-[#DCE4F2] bg-white p-4 text-[#0F1B3D] shadow-xl z-50">
                <div className="border-b border-[#DCE4F2] pb-3">
                  <div className="text-sm font-bold text-[#162E6E]">{user.fullName}</div>
                  <div className="text-xs text-[#4A5878]">{user.email}</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Badge tone="purple">{user.portal}</Badge>
                    <Badge tone="orange">{user.role}</Badge>
                    <Badge tone="green">MFA Active</Badge>
                  </div>
                </div>

                {!user.isPreview && user.portal === 'ADMIN' && user.access?.allowedSubmodules.includes('testing-dashboard:preview') && (
                  <button type="button" className="mt-3 flex w-full items-center gap-2 text-sm font-semibold text-[#162E6E]"
                    onClick={() => { setOpenPopover(null); onSelectNav('testing-dashboard:preview'); }}>
                    <UserCheck className="h-4 w-4" /> Open Portal Preview
                  </button>
                )}

                <button
                  type="button"
                  onClick={onLogout}
                  className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                >
                  <LogOut className="h-3.5 w-3.5" /> Sign Out
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Bottom Row: Sidebar + Main Workspace (separated from header by gap-2.5) */}
      <div className={`flex min-h-0 flex-1 overflow-clip ${sidebarCollapsed ? 'gap-0' : 'gap-2.5'}`}>
        {/* Desktop Sidebar — completely hidden when toggled off */}
        {!sidebarCollapsed && (
          <aside className="hidden md:block shrink-0 w-[216px]">
            {SidebarBody(false)}
          </aside>
        )}

        {/* Mobile Drawer Sidebar */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-50 flex md:hidden">
            <div className="fixed inset-0 bg-black/50" onClick={() => setMobileMenuOpen(false)} />
            <aside className="relative z-10 w-[224px] h-full shadow-2xl">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="absolute right-3 top-4 rounded-lg p-1 text-white/80 hover:bg-white/10"
                aria-label="Close navigation"
              >
                <X className="h-5 w-5" />
              </button>
              {SidebarBody(true)}
            </aside>
          </div>
        )}

        {/* Scrollable Workspace Content */}
        <main data-module={activeNav} ref={workspace} className="rc-workspace min-w-0 flex-1 overflow-y-auto rounded-2xl px-2 py-1 lg:px-4">
          <div className="mx-auto max-w-[1440px]">
            {user.isPreview && (
              <div className="sticky top-0 z-20 mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#0149C5]/30 bg-[#F1F6FF] px-4 py-2 text-sm text-[#162E6E]">
                <strong>Read-only preview · {user.fullName} · {user.portal}</strong>
                <button type="button" className="rc-btn-primary rounded-lg px-3 py-1.5 text-xs font-bold" disabled={returning}
                  onClick={async () => {
                    setReturning(true);
                    setPreviewError('');
                    try { await onReturnFromPreview(); }
                    catch (error) { setPreviewError(error instanceof Error ? error.message : 'Could not return to your session.'); }
                    finally { setReturning(false); }
                  }}>Return to Portal Preview</button>
                {previewError && <p role="alert" className="w-full text-rose-800">{previewError}</p>}
              </div>
            )}
            {features && featureTabs.length > 1 && (
              <nav aria-label={features.label + ' features'}
                className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#D9E1EF] bg-white p-2 shadow-sm sm:pl-5">
                <h2 className="px-2 py-1 text-base font-bold text-[#162E6E] sm:px-0">{features.label}</h2>
                <div className="flex w-full min-w-0 flex-wrap gap-1 rounded-xl bg-[#EFF3FC] p-1 sm:w-auto">
                  {featureTabs.map(feature => (
                    <button key={feature.id} type="button" aria-current={isOpenTab(feature, activeNav, featureTabs) ? 'page' : undefined}
                      onClick={() => onSelectNav(feature.id)}
                      className={`min-h-11 grow rounded-lg px-3 py-2 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 ${
                        isOpenTab(feature, activeNav, featureTabs) ? 'bg-[#03227F] text-white shadow-sm' : 'text-[#3D4E71] hover:bg-white hover:text-[#162E6E]'
                      }`}>
                      {feature.label}
                    </button>
                  ))}
                </div>
              </nav>
            )}
            {children}
          </div>
        </main>
      </div>
    </div>
  );
};
