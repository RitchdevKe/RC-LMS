import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  History,
  Link2,
  Mail,
  MessageCircle,
  MessageSquare,
  Plus,
  Send,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { Modal } from '../../components/common/Modal';

interface LineItemDraft {
  description: string;
  quantity: number;
  unitPriceKes: number;
}

interface GenerateInvoiceModalProps {
  open: boolean;
  onClose: () => void;
  facilities: any[];
  smes: any[];
  individuals: any[];
  onCreated: (invoice: any, openShareAfter: boolean) => void;
  onError: (err: string) => void;
}

export const GenerateInvoiceModal: React.FC<GenerateInvoiceModalProps> = ({
  open,
  onClose,
  facilities,
  smes,
  individuals,
  onCreated,
  onError,
}) => {
  const today = new Date().toISOString().slice(0, 10);
  const [mode, setMode] = useState<'FACILITY' | 'CUSTOM'>('FACILITY');
  const [submitting, setSubmitting] = useState(false);

  const [facilityId, setFacilityId] = useState('');
  const [customPartyType, setCustomPartyType] = useState<'SME' | 'INDIVIDUAL' | 'CUSTOM'>('SME');
  const [customPartyId, setCustomPartyId] = useState('');
  const [obligorName, setObligorName] = useState('');
  const [productFamily, setProductFamily] = useState('WORKING_CAPITAL');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [billingPeriod, setBillingPeriod] = useState(today.slice(0, 7));
  const [issueDate, setIssueDate] = useState(today);
  const [dueDate, setDueDate] = useState('');

  // Structured facility fields
  const [principalDueKes, setPrincipalDueKes] = useState(0);
  const [interestDueKes, setInterestDueKes] = useState(0);
  const [processingFeeKes, setProcessingFeeKes] = useState(0);
  const [accessFeeKes, setAccessFeeKes] = useState(0);
  const [maintenanceFeeKes, setMaintenanceFeeKes] = useState(0);

  // Additional / custom line items
  const [lineItems, setLineItems] = useState<LineItemDraft[]>([]);
  const [notes, setNotes] = useState('');

  const lookupContact = (type: string, id: string) => {
    if (type === 'SME') {
      const s = smes.find((x) => x.id === id);
      if (s) {
        return {
          name: s.trading_name || s.legal_name,
          email: s.primary_contact_email || '',
          phone: s.primary_contact_phone || '',
        };
      }
    } else if (type === 'INDIVIDUAL') {
      const ind = individuals.find((x) => x.id === id);
      if (ind) {
        return {
          name: ind.full_name,
          email: ind.email || '',
          phone: ind.phone || '',
        };
      }
    }
    return { name: '', email: '', phone: '' };
  };

  const applyFacilityDefaults = (facId: string) => {
    setFacilityId(facId);
    const fac = facilities.find((f) => f.id === facId);
    if (!fac) return;
    const outKes = Math.round(Number(fac.outstanding_principal_cents || 0) / 100);
    const monthlyRate = Number(fac.interest_rate_bps || 0) / 10000;
    // SME loans carry their maintenance fee once, inside the instalments.
    const maintRate = ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(fac.product_family) ? 0 : Number(fac.maintenance_fee_bps || 0) / 10000;
    const contact = lookupContact(fac.obligor_type, fac.obligor_id);
    setObligorName(fac.obligor_name);
    setProductFamily(fac.product_family);
    setRecipientEmail(contact.email);
    setRecipientPhone(contact.phone);
    setDueDate(fac.next_due_date || today);
    setPrincipalDueKes(fac.product_family === 'PAYROLL_FINANCING' ? outKes : Math.round(outKes * 0.15));
    setInterestDueKes(Math.round(outKes * monthlyRate));
    setProcessingFeeKes(0);
    setAccessFeeKes(0);
    setMaintenanceFeeKes(Math.round(outKes * maintRate));
    setNotes(`Monthly statement for ${fac.facility_no} (${(Number(fac.interest_rate_bps || 0) / 100).toFixed(2)}% p.m.)`);
  };

  useEffect(() => {
    if (!open) return;
    if (mode === 'FACILITY' && facilities[0]) {
      applyFacilityDefaults(facilities[0].id);
      setLineItems([]);
    } else if (mode === 'CUSTOM') {
      const defId = smes[0]?.id || '';
      setCustomPartyType('SME');
      setCustomPartyId(defId);
      const c = lookupContact('SME', defId);
      setObligorName(c.name);
      setRecipientEmail(c.email);
      setRecipientPhone(c.phone);
      setPrincipalDueKes(0);
      setInterestDueKes(0);
      setProcessingFeeKes(0);
      setAccessFeeKes(0);
      setMaintenanceFeeKes(0);
      setLineItems([{ description: '', quantity: 1, unitPriceKes: 0 }]);
      setDueDate('');
      setProductFamily('WORKING_CAPITAL');
      setNotes('Itemised invoice from MKASH Limited');
    }
  }, [open, mode]);

  const customItemsTotal = lineItems.reduce(
    (s, li) => s + Math.max(0, Number(li.quantity || 0)) * Math.max(0, Number(li.unitPriceKes || 0)),
    0
  );
  const grandTotalKes =
    (mode === 'FACILITY'
      ? principalDueKes + interestDueKes + processingFeeKes + accessFeeKes + maintenanceFeeKes
      : 0) + customItemsTotal;

  const submitInvoice = async (status: 'DRAFT' | 'ISSUED', openShareAfter: boolean) => {
    if (lineItems.some((li) => !li.description.trim() || li.quantity <= 0 || li.unitPriceKes <= 0)) {
      onError('Each line needs a description, positive quantity and positive price. Remove unused lines.');
      return;
    }
    if (grandTotalKes <= 0) {
      onError('Invoice total must be greater than KES 0.');
      return;
    }
    setSubmitting(true);
    try {
      const payload =
        mode === 'FACILITY'
          ? {
              facilityId,
              billingPeriod,
              issueDate,
              dueDate,
              principalDueKes,
              interestDueKes,
              processingFeeKes,
              accessFeeKes,
              maintenanceFeeKes,
              lineItems,
              recipientEmail,
              recipientPhone,
              status,
              notes,
            }
          : {
              obligorType: customPartyType,
              obligorId: customPartyType === 'CUSTOM' ? 'custom' : customPartyId,
              obligorName,
              productFamily,
              billingPeriod,
              issueDate,
              dueDate,
              lineItems,
              recipientEmail,
              recipientPhone,
              status,
              notes,
            };

      const res = await apiFetch<{ invoice: any }>('/finance/invoices', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onClose();
      onCreated(res.invoice, openShareAfter);
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to generate invoice');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Generate Full Invoice Statement">
      <div className="space-y-3.5 text-xs">
        {/* Mode Switcher */}
        <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-[#F7F9FE] p-1 border border-[#DCE4F2]">
          <button
            type="button"
            onClick={() => setMode('FACILITY')}
            className={`rounded-lg py-2 font-bold transition ${
              mode === 'FACILITY' ? 'bg-[#162E6E] text-white' : 'text-[#4A5878] hover:text-[#162E6E]'
            }`}
          >
            Facility Billing (Monthly % p.m.)
          </button>
          <button
            type="button"
            onClick={() => setMode('CUSTOM')}
            className={`rounded-lg py-2 font-bold transition ${
              mode === 'CUSTOM' ? 'bg-[#162E6E] text-white' : 'text-[#4A5878] hover:text-[#162E6E]'
            }`}
          >
            Custom / Multi-Line Invoice
          </button>
        </div>

        {/* Target Facility OR Customer Selection */}
        {mode === 'FACILITY' ? (
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Select Active Facility</label>
            <select
              value={facilityId}
              onChange={(e) => applyFacilityDefaults(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-semibold text-[#162E6E]"
            >
              {facilities.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.facility_no} — {f.obligor_name} ({(Number(f.interest_rate_bps || 0) / 100).toFixed(2)}% p.m.)
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Customer Type</label>
                <select
                  value={customPartyType}
                  onChange={(e) => {
                    const next = e.target.value as 'SME' | 'INDIVIDUAL' | 'CUSTOM';
                    setCustomPartyType(next);
                    if (next === 'SME' && smes[0]) {
                      setCustomPartyId(smes[0].id);
                      const c = lookupContact('SME', smes[0].id);
                      setObligorName(c.name);
                      setRecipientEmail(c.email);
                      setRecipientPhone(c.phone);
                    } else if (next === 'INDIVIDUAL' && individuals[0]) {
                      setCustomPartyId(individuals[0].id);
                      const c = lookupContact('INDIVIDUAL', individuals[0].id);
                      setObligorName(c.name);
                      setRecipientEmail(c.email);
                      setRecipientPhone(c.phone);
                    } else {
                      setCustomPartyId('custom');
                      setObligorName('');
                      setRecipientEmail('');
                      setRecipientPhone('');
                    }
                  }}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="SME">Registered SME</option>
                  <option value="INDIVIDUAL">Individual Borrower</option>
                  <option value="CUSTOM">External / Custom Client</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Product / Category</label>
                <select
                  value={productFamily}
                  onChange={(e) => setProductFamily(e.target.value)}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="WORKING_CAPITAL">Working Capital</option>
                  <option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
                  <option value="PAYROLL_FINANCING">Payroll Overdraft</option>
                  <option value="SALARY_ADVANCE">Salary Advance</option>
                </select>
              </div>
            </div>

            {customPartyType !== 'CUSTOM' ? (
              <select
                value={customPartyId}
                onChange={(e) => {
                  setCustomPartyId(e.target.value);
                  const c = lookupContact(customPartyType, e.target.value);
                  setObligorName(c.name);
                  setRecipientEmail(c.email);
                  setRecipientPhone(c.phone);
                }}
                className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-semibold text-[#162E6E]"
              >
                {(customPartyType === 'SME' ? smes : individuals).map((item) => (
                  <option key={item.id} value={item.id}>
                    {customPartyType === 'SME' ? item.legal_name : item.full_name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                required
                placeholder="Client / Company Full Legal Name"
                value={obligorName}
                onChange={(e) => setObligorName(e.target.value)}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
            )}
          </div>
        )}

        {/* Recipient Email & Phone (for Email, WhatsApp & SMS Sharing) */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Recipient Email</label>
            <input
              type="email"
              placeholder="finance@company.co.ke"
              value={recipientEmail}
              onChange={(e) => setRecipientEmail(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
            />
          </div>
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Recipient Phone (WhatsApp / SMS)</label>
            <input
              placeholder="+254722000000"
              value={recipientPhone}
              onChange={(e) => setRecipientPhone(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
            />
          </div>
        </div>

        {/* Dates & Billing Period */}
        <div className="grid grid-cols-3 gap-2">
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Billing Period</label>
            <input
              value={billingPeriod}
              onChange={(e) => setBillingPeriod(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2 font-mono-num"
            />
          </div>
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Issue Date</label>
            <input
              type="date"
              value={issueDate}
              onChange={(e) => setIssueDate(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2 font-mono-num"
            />
          </div>
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Due Date</label>
            <input
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2 font-mono-num"
            />
          </div>
        </div>

        {/* Structured Facility Amounts */}
        {mode === 'FACILITY' && (
          <div className="space-y-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Principal Due (KES)</label>
                <NumberField
                  type="number"
                  min={0}
                  value={principalDueKes}
                  onChange={(e) => setPrincipalDueKes(Number(e.target.value))}
                  className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Monthly Interest (KES)</label>
                <NumberField
                  type="number"
                  min={0}
                  value={interestDueKes}
                  onChange={(e) => setInterestDueKes(Number(e.target.value))}
                  className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num"
                />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="mb-1 block text-[11px] font-bold text-[#4A5878]">Processing Fee</label>
                <NumberField
                  type="number"
                  min={0}
                  value={processingFeeKes}
                  onChange={(e) => setProcessingFeeKes(Number(e.target.value))}
                  className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2 py-1.5 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-bold text-[#4A5878]">Access Fee</label>
                <NumberField
                  type="number"
                  min={0}
                  value={accessFeeKes}
                  onChange={(e) => setAccessFeeKes(Number(e.target.value))}
                  className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2 py-1.5 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-bold text-[#4A5878]">Maintenance Fee</label>
                <NumberField
                  type="number"
                  min={0}
                  value={maintenanceFeeKes}
                  onChange={(e) => setMaintenanceFeeKes(Number(e.target.value))}
                  className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2 py-1.5 font-mono-num"
                />
              </div>
            </div>
          </div>
        )}

        {/* Dynamic Custom Line Items */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-bold text-[#162E6E]">
              {mode === 'FACILITY' ? 'Additional Custom Line Items (Optional)' : 'Invoice Line Items'}
            </span>
            <button
              type="button"
              onClick={() => setLineItems([...lineItems, { description: '', quantity: 1, unitPriceKes: 0 }])}
              className="inline-flex items-center gap-1 text-[11px] font-bold text-[#0149C5] hover:underline"
            >
              <Plus className="h-3.5 w-3.5" /> Add Line Item
            </button>
          </div>
          {lineItems.map((li, idx) => (
            <div key={idx} className="grid grid-cols-12 items-center gap-1.5">
              <input
                placeholder="Line description"
                value={li.description}
                onChange={(e) => {
                  const next = [...lineItems];
                  next[idx] = { ...li, description: e.target.value };
                  setLineItems(next);
                }}
                className="col-span-6 rounded-lg border border-[#DCE4F2] px-2.5 py-1.5"
              />
              <input
                type="number"
                min={1}
                placeholder="Qty"
                value={li.quantity}
                onChange={(e) => {
                  const next = [...lineItems];
                  next[idx] = { ...li, quantity: Math.max(1, Number(e.target.value) || 1) };
                  setLineItems(next);
                }}
                className="col-span-2 rounded-lg border border-[#DCE4F2] px-2 py-1.5 font-mono-num text-right"
              />
              <NumberField
                type="number"
                min={0}
                placeholder="Unit KES"
                value={li.unitPriceKes}
                onChange={(e) => {
                  const next = [...lineItems];
                  next[idx] = { ...li, unitPriceKes: Number(e.target.value) };
                  setLineItems(next);
                }}
                className="col-span-3 rounded-lg border border-[#DCE4F2] px-2 py-1.5 font-mono-num text-right"
              />
              <button
                type="button"
                aria-label={`Remove line item ${idx + 1}`}
                onClick={() => setLineItems(lineItems.filter((_, i) => i !== idx))}
                className="col-span-1 flex justify-center text-[#4A5878] hover:text-[#B42318]"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>

        <input
          placeholder="Invoice notes / remittance terms"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
        />

        {/* Grand Total Bar */}
        <div className="flex items-center justify-between rounded-xl border border-[#162E6E]/20 bg-[#F1F6FF] px-4 py-2.5">
          <span className="font-bold text-[#162E6E]">Grand Total Due:</span>
          <span className="font-mono-num text-base font-extrabold text-[#17803A]">
            KES {grandTotalKes.toLocaleString()}
          </span>
        </div>

        {/* Action Buttons */}
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => submitInvoice('DRAFT', false)}
            className="rounded-xl border border-[#DCE4F2] bg-white py-2 font-semibold text-[#4A5878] hover:bg-[#F7F9FE] disabled:opacity-50"
          >
            Save Draft
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => submitInvoice('ISSUED', false)}
            className="rounded-xl border border-[#162E6E]/30 bg-white py-2 font-semibold text-[#162E6E] hover:bg-[#F1F6FF] disabled:opacity-50"
          >
            Issue Invoice
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => submitInvoice('ISSUED', true)}
            className="rc-btn-primary inline-flex items-center justify-center gap-1 rounded-xl py-2 font-semibold disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" /> Issue &amp; Share
          </button>
        </div>
      </div>
    </Modal>
  );
};

interface ShareInvoiceModalProps {
  invoice: any | null;
  onClose: () => void;
  onShared: (msg: string) => void;
  onError: (err: string) => void;
}

export const ShareInvoiceModal: React.FC<ShareInvoiceModalProps> = ({
  invoice,
  onClose,
  onShared,
  onError,
}) => {
  const [channel, setChannel] = useState<'EMAIL' | 'WHATSAPP' | 'SMS'>('WHATSAPP');
  const [emailTo, setEmailTo] = useState('');
  const [phoneTo, setPhoneTo] = useState('');
  const [customMessage, setCustomMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedSms, setCopiedSms] = useState(false);

  const shareUrl = invoice?.share_token
    ? `${window.location.origin}/invoice/${invoice.share_token}`
    : '';

  const balanceKes = invoice
    ? Math.max(0, (Number(invoice.total_amount_cents) - Number(invoice.paid_amount_cents || 0)) / 100)
    : 0;
  const displayAmt = (
    balanceKes
  ).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const buildDefaultMessage = (ch: 'EMAIL' | 'WHATSAPP' | 'SMS') => {
    if (!invoice) return '';
    if (invoice.status === 'PAID') return `MKASH Invoice ${invoice.invoice_no} has been paid in full. View: ${shareUrl}`;
    if (ch === 'SMS') {
      return `MKASH Invoice ${invoice.invoice_no}: KES ${displayAmt} due ${invoice.due_date}. Paybill ${invoice.mpesaPaybill || 'See invoice link'} Acct ${invoice.mpesaAccount||invoice.invoice_no}. View: ${shareUrl}`;
    }
    return `Hello ${invoice.obligor_name},\n\nYour MKASH invoice ${invoice.invoice_no} for KES ${displayAmt} (Due: ${invoice.due_date}) is ready.\n\nView & download invoice: ${shareUrl}\n\nPayment Details:\n• M-Pesa Paybill: ${invoice.mpesaPaybill || 'See invoice link'} | Account: ${invoice.mpesaAccount||invoice.invoice_no}\n• Bank EFT: KCB Bank A/C 1102998811 (MKASH Settlement)\n\nThank you,\nMKASH Treasury`;
  };

  useEffect(() => {
    if (!invoice) return;
    setEmailTo(invoice.recipient_email || '');
    setPhoneTo(invoice.recipient_phone || '');
    setCustomMessage(buildDefaultMessage(channel));
  }, [invoice?.id]);

  useEffect(() => {
    if (invoice) {
      setCustomMessage(buildDefaultMessage(channel));
    }
  }, [channel]);

  if (!invoice) return null;

  const dispatchShare = async (targetChannel: 'EMAIL' | 'WHATSAPP' | 'SMS' | 'LINK') => {
    const recipient =
      targetChannel === 'EMAIL'
        ? emailTo.trim()
        : targetChannel === 'WHATSAPP' || targetChannel === 'SMS'
        ? phoneTo.trim()
        : 'Direct Share Link';

    if (targetChannel !== 'LINK' && !recipient) {
      onError(`Please enter a recipient ${targetChannel === 'EMAIL' ? 'email address' : 'phone number'}.`);
      return;
    }

    setSending(true);
    try {
      const res = await apiFetch<{
        shareUrl: string;
        mailtoUrl: string;
        whatsappUrl: string;
        smsUrl: string;
        messageText: string;
      }>(`/finance/invoices/${invoice.id}/share`, {
        method: 'POST',
        body: JSON.stringify({
          channel: targetChannel,
          recipient,
          customMessage: targetChannel === 'LINK' ? undefined : customMessage,
          origin: window.location.origin,
        }),
      });

      if (targetChannel === 'LINK') {
        try {
          await navigator.clipboard.writeText(res.shareUrl);
        } catch {
          onShared('Share link generated. Select the link and copy it manually.');
          return;
        }
        setCopiedLink(true);
        setTimeout(() => setCopiedLink(false), 2000);
        onShared(`Copied shareable link for ${invoice.invoice_no} and logged audit entry.`);
      } else if (targetChannel === 'WHATSAPP') {
        window.open(res.whatsappUrl, '_blank', 'noopener,noreferrer');
        onShared(`Logged WhatsApp dispatch for ${invoice.invoice_no} to ${recipient} and opened WhatsApp.`);
      } else if (targetChannel === 'EMAIL') {
        window.location.href = res.mailtoUrl;
        onShared(`Logged Email dispatch for ${invoice.invoice_no} to ${recipient} and opened email draft.`);
      } else if (targetChannel === 'SMS') {
        try {
          await navigator.clipboard.writeText(res.messageText);
          setCopiedSms(true);
          setTimeout(() => setCopiedSms(false), 2000);
        } catch {
          // Continue launching sms: URI even if clipboard write is blocked
        }
        window.location.href = res.smsUrl;
        onShared(`Logged SMS link dispatch for ${invoice.invoice_no} to ${recipient}.`);
      }
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to share invoice');
    } finally {
      setSending(false);
    }
  };

  const shareLogs: any[] = invoice.share_logs || [];

  return (
    <Modal open={!!invoice} onClose={onClose} title={`Share Invoice — ${invoice.invoice_no}`}>
      <div className="space-y-4 text-xs">
        {/* Summary Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
          <div>
            <div className="font-bold text-[#162E6E]">{invoice.obligor_name}</div>
            <div className="text-[11px] text-[#4A5878]">
              Due {invoice.due_date} • Total {formatKes(invoice.total_amount_cents)}
            </div>
          </div>
          <div className="text-right font-mono-num">
            <div className="text-[10px] uppercase text-[#4A5878]">Balance Due</div>
            <div className="text-sm font-extrabold text-[#0149C5]">KES {displayAmt}</div>
          </div>
        </div>

        {/* 1. Direct Shareable Link Bar */}
        <div className="rounded-xl border border-[#17803A]/35 bg-[#F2FAF3] p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-bold text-[#126430]">
              <Link2 className="h-3.5 w-3.5 text-[#17803A]" /> Public Shareable Invoice Link
            </span>
            {shareUrl && (
              <a
                href={shareUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-bold text-[#0149C5] hover:underline"
              >
                Open Public Invoice <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input
              readOnly
              value={shareUrl || 'Click Copy Link to generate share URL'}
              className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num text-[11px] text-[#162E6E]"
            />
            <button
              type="button"
              disabled={sending}
              onClick={() => dispatchShare('LINK')}
              className="shrink-0 inline-flex items-center gap-1 rounded-lg bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430]"
            >
              {copiedLink ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedLink ? 'Copied!' : 'Copy Link'}
            </button>
          </div>
        </div>

        {/* 2. Channel Selector (WhatsApp, Email, SMS Link) */}
        <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-[#F7F9FE] p-1 border border-[#DCE4F2]">
          <button
            type="button"
            onClick={() => setChannel('WHATSAPP')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 font-bold transition ${
              channel === 'WHATSAPP' ? 'bg-[#17803A] text-white' : 'text-[#4A5878] hover:text-[#162E6E]'
            }`}
          >
            <MessageCircle className="h-3.5 w-3.5" /> WhatsApp
          </button>
          <button
            type="button"
            onClick={() => setChannel('EMAIL')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 font-bold transition ${
              channel === 'EMAIL' ? 'bg-[#162E6E] text-white' : 'text-[#4A5878] hover:text-[#162E6E]'
            }`}
          >
            <Mail className="h-3.5 w-3.5" /> Email
          </button>
          <button
            type="button"
            onClick={() => setChannel('SMS')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 font-bold transition ${
              channel === 'SMS' ? 'bg-[#17803A] text-white' : 'text-[#4A5878] hover:text-[#162E6E]'
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" /> SMS Link
          </button>
        </div>

        {/* Recipient Field */}
        {channel === 'EMAIL' ? (
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Recipient Email Address</label>
            <input
              type="email"
              required
              placeholder="finance@company.co.ke"
              value={emailTo}
              onChange={(e) => setEmailTo(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
            />
          </div>
        ) : (
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">
              Recipient Mobile Number ({channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'})
            </label>
            <input
              required
              placeholder="+254722889900"
              value={phoneTo}
              onChange={(e) => setPhoneTo(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
            />
          </div>
        )}

        {/* Editable Message Preview */}
        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="font-bold text-[#162E6E]">Message Preview (includes direct invoice link)</label>
            {channel === 'SMS' && (
              <span className={`font-mono-num text-[10px] font-bold ${customMessage.length > 160 ? 'text-[#0149C5]' : 'text-[#17803A]'}`}>
                {customMessage.length} chars
              </span>
            )}
          </div>
          <textarea
            rows={channel === 'SMS' ? 3 : 6}
            value={customMessage}
            onChange={(e) => setCustomMessage(e.target.value)}
            className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5 text-[11px] font-mono-num text-[#162E6E]"
          />
        </div>

        <button
          type="button"
          disabled={sending}
          onClick={() => dispatchShare(channel)}
          className="rc-btn-primary w-full inline-flex items-center justify-center gap-1.5 rounded-xl py-2.5 font-semibold disabled:opacity-50"
        >
          <Send className="h-3.5 w-3.5" />
          {channel === 'WHATSAPP'
            ? 'Send via WhatsApp & Log Dispatch'
            : channel === 'EMAIL'
            ? 'Send via Email & Log Dispatch'
            : copiedSms
            ? 'SMS Link Dispatched & Copied!'
            : 'Send SMS Link & Log Dispatch'}
        </button>

        {/* Share Audit History */}
        <div className="border-t border-[#DCE4F2] pt-3">
          <div className="mb-2 inline-flex items-center gap-1.5 font-bold text-[#162E6E]">
            <History className="h-3.5 w-3.5 text-[#0149C5]" /> Delivery &amp; Share History ({shareLogs.length})
          </div>
          {shareLogs.length === 0 ? (
            <p className="text-[11px] text-[#4A5878]">Not shared yet. Use any channel above to send and record delivery.</p>
          ) : (
            <div className="max-h-36 space-y-1.5 overflow-y-auto">
              {shareLogs.map((log) => (
                <div key={log.id} className="flex items-center justify-between rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-[11px]">
                  <div className="flex items-center gap-2">
                    <Badge tone={log.channel === 'WHATSAPP' ? 'teal' : log.channel === 'SMS' ? 'orange' : 'purple'}>
                      {log.channel}
                    </Badge>
                    <span className="font-semibold text-[#162E6E]">{log.recipient}</span>
                  </div>
                  <span className="font-mono-num text-[10px] text-[#4A5878]">
                    {String(log.created_at || '').slice(0, 16).replace('T', ' ')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
};
