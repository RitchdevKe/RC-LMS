import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CalendarClock,
  Mail,
  Megaphone,
  MessageSquare,
  Phone,
  Plus,
  Search,
  UserCheck,
  Users,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';

interface CrmModuleProps {
  activeNav: string;
  user?: AuthUser;
  leadsData: {
    leads: any[];
    campaigns: any[];
    opportunities: any[];
    activities: any[];
    smes?: any[];
    individuals?: any[];
    affiliates?: any[];
  };
  onReload: () => void;
  onNavigate?: (nav: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const LEAD_STATUSES = ['NEW', 'CONTACTED', 'QUALIFIED', 'INVITED', 'CONVERTED', 'NURTURE', 'LOST'] as const;
const OPP_STAGES = ['DISCOVERY', 'PROPOSAL', 'UNDERWRITING', 'NEGOTIATION', 'WON'] as const;

function crmTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (['QUALIFIED', 'CONVERTED', 'WON', 'ACTIVE', 'DONE'].includes(status)) return 'teal';
  if (['NEW', 'CONTACTED', 'INVITED', 'PROPOSAL', 'UNDERWRITING', 'NEGOTIATION', 'OPEN'].includes(status))
    return 'orange';
  if (['LOST', 'PAUSED', 'CANCELLED'].includes(status)) return 'magenta';
  return 'purple';
}

function channelIcon(type: string) {
  if (type === 'CALL') return <Phone className="h-3.5 w-3.5 text-[#F86805]" />;
  if (type === 'WHATSAPP') return <MessageSquare className="h-3.5 w-3.5 text-[#087F8C]" />;
  if (type === 'EMAIL') return <Mail className="h-3.5 w-3.5 text-[#9403AC]" />;
  if (type === 'MEETING') return <Users className="h-3.5 w-3.5 text-[#310264]" />;
  return <CalendarClock className="h-3.5 w-3.5 text-[#A30653]" />;
}

export const CrmModule: React.FC<CrmModuleProps> = ({
  activeNav,
  user,
  leadsData,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = caps ? caps.canAdd : true;
  const canEdit = caps ? caps.canEdit : true;
  const canApprove = caps ? caps.canApprove : true;
  const sub = activeNav.split(':')[1] || 'leads';
  const leads = leadsData.leads || [];
  const campaigns = leadsData.campaigns || [];
  const opportunities = leadsData.opportunities || [];
  const activities = leadsData.activities || [];
  const smes = leadsData.smes || [];
  const individuals = leadsData.individuals || [];
  const affiliates = leadsData.affiliates || [];

  // Filters
  const [leadSearch, setLeadSearch] = useState('');
  const [leadStatusFilter, setLeadStatusFilter] = useState('ALL');
  const [leadSourceFilter, setLeadSourceFilter] = useState('ALL');
  const [actFilter, setActFilter] = useState('ALL');

  // Modals
  const [newLeadOpen, setNewLeadOpen] = useState(false);
  const [leadForm, setLeadForm] = useState({
    leadType: 'SME',
    businessOrName: '',
    contactName: '',
    phone: '+254722000111',
    email: '',
    location: 'Nairobi',
    productInterest: 'WORKING_CAPITAL',
    source: 'DIRECT',
    campaignId: '',
    affiliateId: '',
    estimatedValueKes: 2500000,
    notes: '',
  });

  const [newCmpOpen, setNewCmpOpen] = useState(false);
  const [cmpForm, setCmpForm] = useState({
    name: '',
    channel: 'LINKEDIN_B2B',
    utmSource: '',
    budgetKes: 250000,
  });

  const [newOppOpen, setNewOppOpen] = useState(false);
  const [oppForm, setOppForm] = useState({
    smeId: '',
    leadId: '',
    title: '',
    productFamily: 'WORKING_CAPITAL',
    proposedAmountKes: 3500000,
    stage: 'DISCOVERY' as 'DISCOVERY' | 'PROPOSAL' | 'UNDERWRITING' | 'NEGOTIATION',
    probability: 40,
    expectedCloseDate: '2026-12-20',
  });

  // Activity form
  const [actForm, setActForm] = useState({
    entityType: 'SME' as 'SME' | 'INDIVIDUAL' | 'LEAD',
    entityId: '',
    activityType: 'CALL' as 'CALL' | 'MEETING' | 'EMAIL' | 'WHATSAPP' | 'NOTE' | 'FOLLOW_UP',
    subject: '',
    summary: '',
    dueDate: '',
  });

  const [showLostOpps, setShowLostOpps] = useState(false);

  useEffect(() => {
    if (!actForm.entityId) {
      const defId =
        actForm.entityType === 'SME'
          ? smes[0]?.id || ''
          : actForm.entityType === 'INDIVIDUAL'
          ? individuals[0]?.id || ''
          : leads[0]?.id || '';
      if (defId) setActForm((prev) => ({ ...prev, entityId: defId }));
    }
  }, [actForm.entityType, smes, individuals, leads, actForm.entityId]);

  // Metrics
  const leadMetrics = useMemo(() => {
    const total = leads.length;
    const qualified = leads.filter((l) => ['QUALIFIED', 'INVITED', 'CONVERTED'].includes(l.status)).length;
    const estValue = leads.reduce((sum, l) => sum + Number(l.estimated_value_cents || 0), 0);
    const convRate = total > 0 ? Math.round((qualified / total) * 100) : 0;
    return { total, qualified, estValue, convRate };
  }, [leads]);

  const campaignMetrics = useMemo(() => {
    const activeCount = campaigns.filter((c) => c.status === 'ACTIVE').length;
    const totalBudget = campaigns.reduce((s, c) => s + Number(c.budget_cents || 0), 0);
    const totalLeads = campaigns.reduce((s, c) => s + Number(c.leads_count || 0), 0);
    const totalConv = campaigns.reduce((s, c) => s + Number(c.conversions_count || 0), 0);
    return { activeCount, totalBudget, totalLeads, totalConv };
  }, [campaigns]);

  const weightedForecastCents = useMemo(
    () =>
      opportunities
        .filter((o) => o.stage !== 'LOST')
        .reduce((s, o) => s + Math.round((Number(o.proposed_amount_cents || 0) * Number(o.probability || 0)) / 100), 0),
    [opportunities]
  );

  const existingSmePhonesAndNames = useMemo(() => {
    const set = new Set<string>();
    smes.forEach((s) => {
      if (s.legal_name) set.add(s.legal_name.toLowerCase());
      if (s.trading_name) set.add(s.trading_name.toLowerCase());
    });
    return set;
  }, [smes]);

  const filteredLeads = useMemo(() => {
    const q = leadSearch.trim().toLowerCase();
    return leads.filter((l) => {
      const matchQ =
        !q ||
        l.business_or_name?.toLowerCase().includes(q) ||
        l.contact_name?.toLowerCase().includes(q) ||
        l.phone?.toLowerCase().includes(q) ||
        l.location?.toLowerCase().includes(q);
      const matchStatus = leadStatusFilter === 'ALL' || l.status === leadStatusFilter;
      const matchSource = leadSourceFilter === 'ALL' || l.source === leadSourceFilter;
      return matchQ && matchStatus && matchSource;
    });
  }, [leads, leadSearch, leadStatusFilter, leadSourceFilter]);

  const filteredActivities = useMemo(() => {
    if (actFilter === 'ALL') return activities;
    return activities.filter((a) => a.activity_type === actFilter);
  }, [activities, actFilter]);

  const openTasks = useMemo(
    () => activities.filter((a) => a.status === 'OPEN' && (a.activity_type === 'FOLLOW_UP' || a.due_date)),
    [activities]
  );

  // RM Workload breakdown
  const rmWorkload = useMemo(() => {
    const map: Record<string, { smes: number; inds: number; opps: number }> = {};
    smes.forEach((s) => {
      const rm = s.relationship_manager || 'Unassigned';
      if (!map[rm]) map[rm] = { smes: 0, inds: 0, opps: 0 };
      map[rm].smes += 1;
    });
    individuals.forEach((i) => {
      const rm = i.relationship_manager || 'Unassigned';
      if (!map[rm]) map[rm] = { smes: 0, inds: 0, opps: 0 };
      map[rm].inds += 1;
    });
    opportunities.forEach((o) => {
      const rm = o.owner_name || 'Unassigned';
      if (!map[rm]) map[rm] = { smes: 0, inds: 0, opps: 0 };
      map[rm].opps += 1;
    });
    return Object.entries(map);
  }, [smes, individuals, opportunities]);

  return (
    <div className="space-y-5">
      {/* ==================== 1. LEADS — QUALIFICATION DESK ==================== */}
      {sub === 'leads' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264]">
                Lead Capture & Qualification Desk
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Qualify inbound SME, ISP, employer & infrastructure leads and promote qualified prospects to deals
              </p>
            </div>
            {canAdd && (
              <button
                type="button"
                onClick={() => setNewLeadOpen(true)}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
              >
                <Plus className="h-4 w-4" /> Capture Lead
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Total Leads"
              value={String(leadMetrics.total)}
              tone="purple"
            />
            <MetricCard
              label="Qualified / Invited"
              value={String(leadMetrics.qualified)}
              tone="teal"
            />
            <MetricCard
              label="Est. Pipeline Value"
              value={formatKes(leadMetrics.estValue)}
              tone="orange"
            />
            <MetricCard
              label="Qualification Rate"
              value={`${leadMetrics.convRate}%`}
              tone="magenta"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E6E0F0] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={leadSearch}
                onChange={(e) => setLeadSearch(e.target.value)}
                placeholder="Search business, contact, phone, location..."
                className="w-64 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs text-[#310264]"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <select
                value={leadSourceFilter}
                onChange={(e) => setLeadSourceFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 text-xs font-medium text-[#310264]"
              >
                <option value="ALL">All Sources</option>
                <option value="WEBSITE">Website</option>
                <option value="AFFILIATE">Affiliate Referral</option>
                <option value="WHATSAPP">WhatsApp</option>
                <option value="EVENT">Industry Event</option>
                <option value="DIRECT">Direct BD</option>
              </select>
              <select
                value={leadStatusFilter}
                onChange={(e) => setLeadStatusFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 text-xs font-medium text-[#310264]"
              >
                <option value="ALL">All Statuses</option>
                {LEAD_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-4 py-3">Prospect & Contact</th>
                  <th className="px-4 py-3">Segment & Product</th>
                  <th className="px-4 py-3">Est. Value</th>
                  <th className="px-4 py-3">Attribution & Owner</th>
                  <th className="px-4 py-3">Stage Progression</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {filteredLeads.map((l) => {
                  const isDup = existingSmePhonesAndNames.has(l.business_or_name?.toLowerCase() || '');
                  return (
                    <tr key={l.id} className="hover:bg-[#FAF8FD]">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-[#310264]">{l.business_or_name}</span>
                          {isDup && (
                            <span className="rounded-full bg-[#FE9A02]/20 px-1.5 py-0.5 text-[9px] font-bold text-[#C84E00]">
                              Existing SME Match
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[#5B4D72]">
                          {l.contact_name} • {l.phone} • {l.location}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone="purple">{l.lead_type}</Badge>
                        <div className="mt-1 text-[10px] font-semibold text-[#9403AC]">
                          {l.product_interest}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono-num font-bold text-[#310264]">
                        {formatKes(l.estimated_value_cents)}
                      </td>
                      <td className="px-4 py-3 text-[11px]">
                        <div className="font-semibold text-[#310264]">{l.source}</div>
                        <div className="text-[#5B4D72]">
                          {l.affiliate_name
                            ? `Partner: ${l.affiliate_name}`
                            : l.campaign_name
                            ? l.campaign_name
                            : `Owner: ${l.assigned_owner}`}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <select
                          value={l.status}
                          disabled={!canEdit || l.status === 'CONVERTED'}
                          title={l.status === 'CONVERTED' ? 'Converted leads are closed.' : undefined}
                          onChange={async (e) => {
                            const status = e.target.value;
                            try {
                              await apiFetch(`/crm/leads/${l.id}/status`, {
                                method: 'PATCH',
                                body: JSON.stringify({ status }),
                              });
                              onNotify(`${l.business_or_name} moved to ${status}.`);
                              onReload();
                            } catch (err: unknown) {
                              onError(err instanceof Error ? err.message : 'Failed to update lead stage');
                            }
                          }}
                          className="rounded-lg border border-[#E6E0F0] bg-[#FAF8FD] px-2 py-1 text-[11px] font-bold text-[#310264] disabled:opacity-60"
                        >
                          {LEAD_STATUSES.map((st) => (
                            <option key={st} value={st}>
                              {st}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {canAdd && l.status !== 'CONVERTED' && l.status !== 'LOST' ? (
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiFetch(`/crm/leads/${l.id}/promote`, { method: 'POST' });
                                onNotify(`Promoted ${l.business_or_name} to CRM Opportunities.`);
                                onReload();
                              } catch (err: unknown) {
                                onError(err instanceof Error ? err.message : 'Failed to promote lead');
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-[#310264] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#9403AC]"
                          >
                            Promote → Opp
                          </button>
                        ) : (
                          <Badge tone={crmTone(l.status)}>{l.status}</Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== 2. CAMPAIGNS — ATTRIBUTION & ROI STUDIO ==================== */}
      {sub === 'campaigns' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264]">
                Campaigns, UTM Attribution & Affiliate Channels
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Acquisition spend, cost-per-lead ROI analytics & approved partner introducer network
              </p>
            </div>
            {canAdd && (
              <button
                type="button"
                onClick={() => setNewCmpOpen(true)}
                className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
              >
                <Megaphone className="h-4 w-4" /> Launch Campaign
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <MetricCard
              label="Active Campaigns"
              value={String(campaignMetrics.activeCount)}
              tone="purple"
            />
            <MetricCard
              label="Total Acquisition Budget"
              value={formatKes(campaignMetrics.totalBudget)}
              tone="orange"
            />
            <MetricCard
              label="Attributed Leads / Conv."
              value={`${campaignMetrics.totalLeads} / ${campaignMetrics.totalConv}`}
              tone="teal"
            />
          </div>

          {/* Campaign ROI Cards */}
          <div className="grid gap-4 md:grid-cols-2">
            {campaigns.map((c) => {
              const convPct =
                c.leads_count > 0 ? Math.round((c.conversions_count / c.leads_count) * 100) : 0;
              const cplCents = c.leads_count > 0 ? Math.round(c.budget_cents / c.leads_count) : 0;
              const cpaCents =
                c.conversions_count > 0 ? Math.round(c.budget_cents / c.conversions_count) : 0;

              return (
                <div
                  key={c.id}
                  className="rounded-2xl border border-[#E6E0F0] bg-white p-5 transition hover:border-[#9403AC]/40"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="rounded-full bg-[#FAF5FD] px-2.5 py-0.5 text-[10px] font-bold text-[#9403AC]">
                        {c.channel} • utm={c.utm_source || 'direct'}
                      </span>
                      <h3 className="mt-1.5 text-base font-extrabold text-[#310264]">{c.name}</h3>
                    </div>
                    <button
                      type="button"
                      disabled={!canEdit}
                      onClick={async () => {
                        try {
                          const next = c.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
                          await apiFetch(`/crm/campaigns/${c.id}/status`, {
                            method: 'PATCH',
                            body: JSON.stringify({ status: next }),
                          });
                          onNotify(`Campaign ${c.name} marked ${next}.`);
                          onReload();
                        } catch (err: unknown) {
                          onError(err instanceof Error ? err.message : 'Failed to toggle campaign status');
                        }
                      }}
                      className="cursor-pointer disabled:cursor-default disabled:opacity-75"
                    >
                      <Badge tone={crmTone(c.status)}>{c.status}</Badge>
                    </button>
                  </div>

                  <div className="mt-4 grid grid-cols-4 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 text-xs">
                    <div>
                      <div className="text-[10px] text-[#5B4D72]">Budget</div>
                      <div className="font-mono-num font-bold text-[#310264]">{formatKes(c.budget_cents)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#5B4D72]">Leads</div>
                      <div className="font-bold text-[#310264]">{c.leads_count}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#5B4D72]">Cost / Lead</div>
                      <div className="font-mono-num font-bold text-[#087F8C]">{formatKes(cplCents)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#5B4D72]">Cost / Acq</div>
                      <div className="font-mono-num font-bold text-[#F86805]">{formatKes(cpaCents)}</div>
                    </div>
                  </div>

                  <div className="mt-3">
                    <div className="flex justify-between text-[11px] font-semibold">
                      <span className="text-[#5B4D72]">Lead → Deal Conversion ({c.conversions_count} won)</span>
                      <span className="font-mono-num text-[#310264]">{convPct}%</span>
                    </div>
                    <div className="mt-1 h-2 overflow-hidden rounded-full bg-[#E6E0F0]">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-[#310264] to-[#087F8C]"
                        style={{ width: `${Math.min(100, convPct)}%` }}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Active Affiliate & BD Introducer Partners */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
            <h2 className="mb-3 text-sm font-extrabold text-[#310264]">
              Active Affiliate & BD Attribution Partners ({affiliates.length})
            </h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {affiliates.map((a) => (
                <div
                  key={a.id}
                  className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 text-xs"
                >
                  <div>
                    <div className="font-bold text-[#310264]">{a.full_name}</div>
                    <div className="font-mono-num text-[11px] text-[#9403AC]">
                      Code: {a.affiliate_code} • {a.category}
                    </div>
                  </div>
                  <Badge tone="teal">{a.status}</Badge>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {/* ==================== 3. OPPORTUNITIES — 5-STAGE KANBAN BOARD ==================== */}
      {sub === 'opportunities' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264]">
                Business Opportunities Pipeline Board
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Weighted Revenue Forecast:{' '}
                <strong className="font-mono-num text-[#087F8C]">{formatKes(weightedForecastCents)}</strong> • Track SME, ISP & Infra financing deals into Underwriting
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {opportunities.some((o) => o.stage === 'LOST') && (
                <button
                  type="button"
                  onClick={() => setShowLostOpps((p) => !p)}
                  className="rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 text-xs font-semibold text-[#5B4D72] hover:text-[#310264]"
                >
                  {showLostOpps ? 'Hide Lost Deals' : `Show Lost Deals (${opportunities.filter((o) => o.stage === 'LOST').length})`}
                </button>
              )}
              {canAdd && (
                <button
                  type="button"
                  onClick={() => setNewOppOpen(true)}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  <Plus className="h-4 w-4" /> New Opportunity
                </button>
              )}
            </div>
          </div>

          <div className={`grid gap-3 md:grid-cols-2 ${showLostOpps ? 'xl:grid-cols-6' : 'xl:grid-cols-5'}`}>
            {(showLostOpps ? [...OPP_STAGES, 'LOST' as const] : OPP_STAGES).map((stage) => {
              const colOpps = opportunities.filter((o) => o.stage === stage);
              const colSum = colOpps.reduce((s, o) => s + Number(o.proposed_amount_cents || 0), 0);
              return (
                <div
                  key={stage}
                  className="flex flex-col rounded-2xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                >
                  <div className="mb-3 flex items-center justify-between border-b border-[#E6E0F0] pb-2">
                    <div>
                      <div className="text-[11px] font-extrabold uppercase tracking-wider text-[#310264]">
                        {stage}
                      </div>
                      <div className="font-mono-num text-[10px] font-bold text-[#5B4D72]">
                        {formatKes(colSum)}
                      </div>
                    </div>
                    <span className="rounded-full bg-[#310264] px-2 py-0.5 text-[10px] font-bold text-white">
                      {colOpps.length}
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    {colOpps.length === 0 && (
                      <div className="rounded-xl border border-dashed border-[#E6E0F0] bg-white/60 p-4 text-center text-[11px] text-[#5B4D72]">
                        No deals in {stage}
                      </div>
                    )}
                    {colOpps.map((o) => (
                      <div
                        key={o.id}
                        className="rounded-xl border border-[#E6E0F0] bg-white p-3.5 text-xs shadow-xs"
                      >
                        <div className="flex items-start justify-between gap-1.5">
                          <span className="rounded-md bg-[#FAF5FD] px-1.5 py-0.5 text-[9px] font-bold text-[#9403AC]">
                            {o.product_family}
                          </span>
                          <span className="font-mono-num text-[10px] font-extrabold text-[#087F8C]">
                            {o.probability}% prob
                          </span>
                        </div>
                        <div className="mt-1.5 font-bold text-[#310264]">{o.title}</div>
                        <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                          {o.entity_name} • {o.owner_name}
                        </div>
                        <div className="mt-2 font-mono-num text-sm font-extrabold text-[#F86805]">
                          {formatKes(o.proposed_amount_cents)}
                        </div>
                        <div className="mt-1 text-[10px] text-[#5B4D72]">
                          Close: {o.expected_close_date || 'TBD'}
                        </div>

                        {o.stage !== 'WON' && (canEdit || canApprove) && (
                          <div className="mt-3 space-y-1.5 border-t border-[#E6E0F0] pt-2">
                            {canEdit && (
                              <select
                                value={o.stage}
                                onChange={async (e) => {
                                  try {
                                    await apiFetch(`/crm/opportunities/${o.id}`, {
                                      method: 'PATCH',
                                      body: JSON.stringify({ stage: e.target.value }),
                                    });
                                    onNotify(`Moved "${o.title}" to ${e.target.value}.`);
                                    onReload();
                                  } catch (err: unknown) {
                                    onError(err instanceof Error ? err.message : 'Failed to update opportunity stage');
                                  }
                                }}
                                className="w-full rounded-lg border border-[#E6E0F0] bg-[#FAF8FD] px-2 py-1 text-[10px] font-bold text-[#310264]"
                              >
                                {OPP_STAGES.filter((st) => st !== 'WON').map((st) => (
                                  <option key={st} value={st}>
                                    Stage: {st}
                                  </option>
                                ))}
                                <option value="LOST">Stage: LOST</option>
                              </select>
                            )}
                            {canApprove && o.stage !== 'LOST' && (
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await apiFetch(`/crm/opportunities/${o.id}/convert`, { method: 'POST' });
                                    onNotify(`Converted "${o.title}" into a Credit Application.`);
                                    onReload();
                                  } catch (err: unknown) {
                                    onError(err instanceof Error ? err.message : 'Failed to convert opportunity');
                                  }
                                }}
                                className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-[#310264] py-1.5 text-[10px] font-semibold text-white hover:bg-[#9403AC]"
                              >
                                Convert to Credit App <ArrowRight className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* ==================== 4. TIMELINE — ACTIVITY HUB & RM ASSIGNMENTS ==================== */}
      {sub === 'timeline' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264]">
                Relationship Timeline & RM Workload
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Log omnichannel calls, WhatsApp chats, meetings, follow-up SLA tasks & manage RM territories
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5 text-xs">
              {['ALL', 'CALL', 'WHATSAPP', 'MEETING', 'EMAIL', 'FOLLOW_UP', 'NOTE'].map((ch) => (
                <button
                  key={ch}
                  type="button"
                  onClick={() => setActFilter(ch)}
                  className={`rounded-xl px-3 py-1.5 font-semibold transition ${
                    actFilter === ch
                      ? 'bg-[#310264] text-white'
                      : 'border border-[#E6E0F0] bg-white text-[#5B4D72] hover:text-[#310264]'
                  }`}
                >
                  {ch}
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left (5 cols): Activity Logger + Open SLA Tasks */}
            <div className="space-y-4 lg:col-span-5">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
                <h2 className="mb-3 text-sm font-extrabold text-[#310264]">Log Relationship Activity</h2>
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    try {
                      await apiFetch('/crm/activities', {
                        method: 'POST',
                        body: JSON.stringify(actForm),
                      });
                      setActForm((prev) => ({ ...prev, subject: '', summary: '', dueDate: '' }));
                      onNotify('CRM engagement logged to relationship timeline.');
                      onReload();
                    } catch (err: unknown) {
                      onError(err instanceof Error ? err.message : 'Failed to log activity');
                    }
                  }}
                  className="space-y-2.5 text-xs"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={actForm.entityType}
                      onChange={(e) => {
                        const t = e.target.value as 'SME' | 'INDIVIDUAL' | 'LEAD';
                        const nextId =
                          t === 'SME'
                            ? smes[0]?.id || ''
                            : t === 'INDIVIDUAL'
                            ? individuals[0]?.id || ''
                            : leads[0]?.id || '';
                        setActForm({ ...actForm, entityType: t, entityId: nextId });
                      }}
                      className="rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                    >
                      <option value="SME">SME / Employer</option>
                      <option value="INDIVIDUAL">Individual Borrower</option>
                      <option value="LEAD">Marketing Lead</option>
                    </select>
                    <select
                      required
                      value={actForm.entityId}
                      onChange={(e) => setActForm({ ...actForm, entityId: e.target.value })}
                      className="rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                    >
                      {(actForm.entityType === 'SME'
                        ? smes
                        : actForm.entityType === 'INDIVIDUAL'
                        ? individuals
                        : leads
                      ).map((ent) => (
                        <option key={ent.id} value={ent.id}>
                          {actForm.entityType === 'SME'
                            ? ent.legal_name
                            : actForm.entityType === 'INDIVIDUAL'
                            ? ent.full_name
                            : ent.business_or_name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={actForm.activityType}
                      onChange={(e) => setActForm({ ...actForm, activityType: e.target.value as any })}
                      className="rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                    >
                      <option value="CALL">Phone Call</option>
                      <option value="WHATSAPP">WhatsApp</option>
                      <option value="MEETING">In-Person / Video Meeting</option>
                      <option value="EMAIL">Email</option>
                      <option value="FOLLOW_UP">Follow-up SLA Task</option>
                      <option value="NOTE">Internal Note</option>
                    </select>
                    <input
                      type="date"
                      value={actForm.dueDate}
                      onChange={(e) => setActForm({ ...actForm, dueDate: e.target.value })}
                      className="rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                      title="Follow-up due date"
                    />
                  </div>

                  <input
                    required
                    placeholder="Subject (e.g. Discuss Q4 rack colocation expansion)"
                    value={actForm.subject}
                    onChange={(e) => setActForm({ ...actForm, subject: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                  <textarea
                    required
                    rows={2}
                    placeholder="Summary & Agreed Next Steps..."
                    value={actForm.summary}
                    onChange={(e) => setActForm({ ...actForm, summary: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                  />
                  {canAdd && (
                    <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
                      Save to Relationship Timeline
                    </button>
                  )}
                </form>
              </div>

              {/* Open Follow-Up SLA Tasks */}
              <div className="rounded-2xl border border-[#FE9A02]/50 bg-white p-5">
                <h2 className="mb-3 text-sm font-extrabold text-[#310264]">
                  Open Follow-Up SLA Tasks ({openTasks.length})
                </h2>
                <div className="space-y-2 text-xs">
                  {openTasks.length === 0 && (
                    <p className="text-[#5B4D72]">No pending follow-up tasks.</p>
                  )}
                  {openTasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                    >
                      <div>
                        <div className="font-bold text-[#310264]">{t.subject}</div>
                        <div className="text-[11px] text-[#5B4D72]">
                          {t.entity_name} • Due: {t.due_date || 'ASAP'}
                        </div>
                      </div>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await apiFetch(`/crm/activities/${t.id}/status`, {
                                method: 'PATCH',
                                body: JSON.stringify({ status: 'DONE' }),
                              });
                              onNotify(`Follow-up task "${t.subject}" completed.`);
                              onReload();
                            } catch (err: unknown) {
                              onError(err instanceof Error ? err.message : 'Failed to complete task');
                            }
                          }}
                          className="rounded-lg bg-[#087F8C] px-2.5 py-1 text-[10px] font-bold text-white"
                        >
                          Mark Done
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Right (7 cols): Chronological Timeline + RM Workload */}
            <div className="space-y-4 lg:col-span-7">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
                <h2 className="mb-3 text-sm font-extrabold text-[#310264]">
                  Chronological Engagement Stream ({filteredActivities.length})
                </h2>
                <div className="space-y-2.5 text-xs">
                  {filteredActivities.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[#E6E0F0] p-6 text-center text-[#5B4D72]">
                      No engagements logged for this filter yet. Record a call, WhatsApp check-in, or meeting on the left.
                    </div>
                  ) : (
                    filteredActivities.map((a) => (
                      <div
                        key={a.id}
                        className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {channelIcon(a.activity_type)}
                            <span className="font-bold text-[#310264]">{a.subject}</span>
                            <Badge tone="purple">{a.entity_name || a.entity_id}</Badge>
                          </div>
                          <div className="flex items-center gap-2">
                            <Badge tone={crmTone(a.status)}>{a.status}</Badge>
                            <span className="text-[10px] text-[#5B4D72]">{a.owner_name}</span>
                          </div>
                        </div>
                        <p className="mt-1.5 text-[#5B4D72]">{a.summary}</p>
                        {a.due_date && (
                          <div className="mt-1 text-[10px] font-semibold text-[#F86805]">
                            Follow-up due: {a.due_date}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* RM Portfolio Distribution */}
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
                <h2 className="mb-3 text-sm font-extrabold text-[#310264]">
                  Relationship Manager Portfolio Workload
                </h2>
                <div className="grid gap-2.5 sm:grid-cols-2 text-xs">
                  {rmWorkload.map(([rm, stats]) => (
                    <div
                      key={rm}
                      className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                    >
                      <div className="flex items-center gap-2">
                        <UserCheck className="h-4 w-4 text-[#9403AC]" />
                        <span className="font-bold text-[#310264]">{rm}</span>
                      </div>
                      <span className="text-[11px] font-semibold text-[#5B4D72]">
                        {stats.smes} SME • {stats.inds} Ind • {stats.opps} Opp
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* ==================== MODALS ==================== */}
      {/* Capture Lead Modal */}
      <Modal open={newLeadOpen} onClose={() => setNewLeadOpen(false)} title="Capture Prospect Lead">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/crm/leads', { method: 'POST', body: JSON.stringify(leadForm) });
              setNewLeadOpen(false);
              setLeadForm((prev) => ({ ...prev, businessOrName: '', contactName: '', notes: '' }));
              onNotify('Lead captured into CRM qualification pipeline.');
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Failed to capture lead');
            }
          }}
          className="space-y-3 text-xs"
        >
          <div className="grid grid-cols-2 gap-2">
            <select
              value={leadForm.leadType}
              onChange={(e) => setLeadForm({ ...leadForm, leadType: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              <option value="SME">SME Corporate</option>
              <option value="ISP_TELECOM">ISP / Telecom</option>
              <option value="INFRASTRUCTURE">Infrastructure Project</option>
              <option value="EMPLOYER">Employer Roster</option>
              <option value="INDIVIDUAL">Individual / Sole-Prop</option>
            </select>
            <select
              value={leadForm.productInterest}
              onChange={(e) => setLeadForm({ ...leadForm, productInterest: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              <option value="WORKING_CAPITAL">Working Capital</option>
              <option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
              <option value="PAYROLL_FINANCING">Payroll Financing</option>
              <option value="SALARY_ADVANCE">Salary Advance</option>
            </select>
          </div>
          <input
            required
            placeholder="Business / Prospect Name"
            value={leadForm.businessOrName}
            onChange={(e) => setLeadForm({ ...leadForm, businessOrName: e.target.value })}
            className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              required
              placeholder="Contact Name"
              value={leadForm.contactName}
              onChange={(e) => setLeadForm({ ...leadForm, contactName: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
            <input
              required
              placeholder="Phone (+254...)"
              value={leadForm.phone}
              onChange={(e) => setLeadForm({ ...leadForm, phone: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="email"
              placeholder="Contact Email (optional)"
              value={leadForm.email}
              onChange={(e) => setLeadForm({ ...leadForm, email: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
            <select
              value={leadForm.affiliateId}
              onChange={(e) => setLeadForm({ ...leadForm, affiliateId: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              <option value="">No Affiliate Partner</option>
              {affiliates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.full_name} ({a.affiliate_code})
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              placeholder="County / Location"
              value={leadForm.location}
              onChange={(e) => setLeadForm({ ...leadForm, location: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
            <NumberField
              type="number"
              placeholder="Estimated Value (KES)"
              value={leadForm.estimatedValueKes}
              onChange={(e) => setLeadForm({ ...leadForm, estimatedValueKes: Number(e.target.value) })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <select
              value={leadForm.source}
              onChange={(e) => setLeadForm({ ...leadForm, source: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              <option value="DIRECT">Direct BD</option>
              <option value="WEBSITE">Website Form</option>
              <option value="WHATSAPP">WhatsApp Enquiry</option>
              <option value="AFFILIATE">Affiliate Referral</option>
              <option value="EVENT">Industry Event</option>
            </select>
            <select
              value={leadForm.campaignId}
              onChange={(e) => setLeadForm({ ...leadForm, campaignId: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              <option value="">No Campaign Attribution</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <textarea
            rows={2}
            placeholder="Qualification Notes (optional)"
            value={leadForm.notes}
            onChange={(e) => setLeadForm({ ...leadForm, notes: e.target.value })}
            className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
          />
          <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
            Capture Lead
          </button>
        </form>
      </Modal>

      {/* Launch Campaign Modal */}
      <Modal open={newCmpOpen} onClose={() => setNewCmpOpen(false)} title="Launch Marketing Campaign">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/crm/campaigns', { method: 'POST', body: JSON.stringify(cmpForm) });
              setNewCmpOpen(false);
              setCmpForm({ name: '', channel: 'LINKEDIN_B2B', utmSource: '', budgetKes: 250000 });
              onNotify('Campaign launched and tracking attribution.');
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Failed to launch campaign');
            }
          }}
          className="space-y-3 text-xs"
        >
          <input
            required
            placeholder="Campaign Name (e.g. Q1 ISP Fiber Expansion Fund)"
            value={cmpForm.name}
            onChange={(e) => setCmpForm({ ...cmpForm, name: e.target.value })}
            className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
          />
          <div className="grid grid-cols-2 gap-2">
            <select
              value={cmpForm.channel}
              onChange={(e) => setCmpForm({ ...cmpForm, channel: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              <option value="LINKEDIN_B2B">LinkedIn B2B</option>
              <option value="EMAIL_WHATSAPP">Email / WhatsApp</option>
              <option value="PARTNER_EVENT">Partner Roadshow</option>
              <option value="SEARCH_ADS">Search Ads</option>
            </select>
            <input
              placeholder="UTM Source (e.g. linkedin_q1)"
              value={cmpForm.utmSource}
              onChange={(e) => setCmpForm({ ...cmpForm, utmSource: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
          </div>
          <div>
            <label className="mb-1 block font-bold text-[#310264]">Budget (KES)</label>
            <NumberField
              type="number"
              min={0}
              value={cmpForm.budgetKes}
              onChange={(e) => setCmpForm({ ...cmpForm, budgetKes: Number(e.target.value) })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
            />
          </div>
          <button type="submit" className="rc-btn-orange w-full rounded-xl py-2.5 font-semibold">
            Launch Campaign
          </button>
        </form>
      </Modal>

      {/* New Opportunity Modal */}
      <Modal open={newOppOpen} onClose={() => setNewOppOpen(false)} title="Create Business Opportunity">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/crm/opportunities', { method: 'POST', body: JSON.stringify(oppForm) });
              setNewOppOpen(false);
              setOppForm((prev) => ({ ...prev, title: '' }));
              onNotify('Business opportunity added to Kanban pipeline.');
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Failed to create opportunity');
            }
          }}
          className="space-y-3 text-xs"
        >
          <input
            required
            placeholder="Opportunity title"
            value={oppForm.title}
            onChange={(e) => setOppForm({ ...oppForm, title: e.target.value })}
            className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
          />
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Linked SME (optional)</label>
              <select
                value={oppForm.smeId}
                onChange={(e) => setOppForm({ ...oppForm, smeId: e.target.value, leadId: '' })}
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
              >
                <option value="">-- Prospect Lead --</option>
                {smes.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.legal_name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Product Family</label>
              <select
                value={oppForm.productFamily}
                onChange={(e) => setOppForm({ ...oppForm, productFamily: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
              >
                <option value="WORKING_CAPITAL">Working Capital</option>
                <option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
                <option value="PAYROLL_FINANCING">Payroll Financing</option>
                <option value="SALARY_ADVANCE">Salary Advance</option>
              </select>
            </div>
          </div>
          {!oppForm.smeId && (
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Linked Prospect Lead (optional)</label>
              <select
                value={oppForm.leadId}
                onChange={(e) => setOppForm({ ...oppForm, leadId: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
              >
                <option value="">-- Unlinked / New Prospect --</option>
                {leads
                  .filter((l) => l.status !== 'CONVERTED' && l.status !== 'LOST')
                  .map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.business_or_name} ({l.lead_type})
                    </option>
                  ))}
              </select>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Amount (KES)</label>
              <NumberField
                type="number"
                required
                min={50000}
                value={oppForm.proposedAmountKes}
                onChange={(e) => setOppForm({ ...oppForm, proposedAmountKes: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Expected Close Date</label>
              <input
                type="date"
                value={oppForm.expectedCloseDate}
                onChange={(e) => setOppForm({ ...oppForm, expectedCloseDate: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Stage</label>
              <select
                value={oppForm.stage}
                onChange={(e) => setOppForm({ ...oppForm, stage: e.target.value as any })}
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
              >
                <option value="DISCOVERY">DISCOVERY</option>
                <option value="PROPOSAL">PROPOSAL</option>
                <option value="UNDERWRITING">UNDERWRITING</option>
                <option value="NEGOTIATION">NEGOTIATION</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Prob (%)</label>
              <NumberField
                type="number"
                min={5}
                max={100}
                value={oppForm.probability}
                onChange={(e) => setOppForm({ ...oppForm, probability: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 font-mono-num"
              />
            </div>
          </div>
          <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
            Add Opportunity
          </button>
        </form>
      </Modal>
    </div>
  );
};
