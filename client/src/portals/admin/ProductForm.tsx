import { hasMinimum } from '../../utils/loanTerms';
import { useState, type FormEvent } from 'react';
import { apiFetch } from '../../api/client';
import { Modal } from '../../components/common/Modal';
import { NumberField } from '../../components/common/NumberField';

export const LOAN_TYPES: Record<string, { label: string; structures: string[] }> = {
  WORKING_CAPITAL: { label: 'Working Capital', structures: ['TERM', 'REVOLVING', 'TERM_OR_REVOLVING'] },
  PAYROLL_FINANCING: { label: 'Payroll Financing', structures: ['REVOLVING'] },
  INDIVIDUAL_LOAN: { label: 'Individual Loan', structures: ['TERM'] },
  SALARY_ADVANCE: { label: 'Salary Advance', structures: ['ADVANCE'] },
  DIGITAL_INFRASTRUCTURE: { label: 'Digital Infrastructure', structures: ['TERM', 'REVOLVING', 'TERM_OR_REVOLVING'] },
};
const STRUCTURES: Record<string, string> = {
  TERM: 'Term', REVOLVING: 'Revolving', TERM_OR_REVOLVING: 'Term or revolving', ADVANCE: 'Advance',
};
const input = 'mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal text-[#0F1B3D]';
const label = 'block font-bold text-[#162E6E]';

type Product = Record<string, any>;

/** Registers a product, or edits the one given. Either way the change waits for approval. */
export function ProductForm({ product, products, close, done }: {
  product?: Product;
  products: Product[];
  close: () => void;
  done: (message: string) => void;
}) {
  // Salary advances run on one product; digital infrastructure is closed to new applications.
  const types = Object.keys(LOAN_TYPES).filter((t) => product ? t === product.family
    : t !== 'DIGITAL_INFRASTRUCTURE' && (t !== 'SALARY_ADVANCE' || !products.some((p) => p.family === t)));
  const percent = (bps?: number) => Number(bps || 0) / 100;
  const [form, setForm] = useState({
    family: product?.family || types[0],
    name: product?.name || '',
    code: product?.code || '',
    structure: product?.structure || 'TERM',
    rate: percent(product?.interest_rate_bps),
    fee: percent(product?.fee_bps),
    access: percent(product?.access_fee_bps),
    maintenance: percent(product?.maintenance_fee_bps),
    min: Number(product?.min_amount_cents || 0) / 100,
    max: Number(product?.max_amount_cents || 0) / 100,
    status: product?.status || 'ACTIVE',
    isDefault: Boolean(product?.is_default),
    reason: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (next: Partial<typeof form>) => setForm((old) => ({ ...old, ...next }));
  const interestOnly = form.family === 'INDIVIDUAL_LOAN';
  const bps = (value: number) => Math.round(value * 100);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    const body = {
      name: form.name, structure: form.structure, interestRateBps: bps(form.rate),
      feeBps: interestOnly ? 0 : bps(form.fee), accessFeeBps: interestOnly ? 0 : bps(form.access),
      maintenanceFeeBps: interestOnly ? 0 : bps(form.maintenance),
      ...(hasMinimum(form.family) ? { minAmountKes: form.min } : {}), maxAmountKes: form.max, status: form.status, reason: form.reason,
      ...(form.isDefault && !product?.is_default ? { isDefault: true } : {}),
    };
    try {
      if (product) await apiFetch(`/credit/products/${product.id}/pricing`, { method: 'PATCH', body: JSON.stringify(body) });
      else await apiFetch('/credit/products', { method: 'POST', body: JSON.stringify({ ...body, family: form.family, code: form.code }) });
      done(`${form.name} sent for approval. ${product ? 'The change takes effect' : 'The product opens'} once it is approved.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The product could not be saved.');
      setBusy(false);
    }
  };
  const number = (text: string, key: 'rate' | 'fee' | 'access' | 'maintenance' | 'min' | 'max', step = '0.05') => (
    <label className={label}>{text}
      <NumberField type="number" required step={step} min={key === 'min' || key === 'max' ? 1 : 0} value={form[key] || (key === 'min' || key === 'max' ? '' : 0)}
        onChange={(e) => set({ [key]: Number(e.target.value) })} className={input + ' font-mono-num'} />
    </label>
  );

  return (
    <Modal open onClose={close} title={product ? `Edit ${product.name}` : 'Register product'}>
      <form onSubmit={submit} className="space-y-3 text-xs">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={label}>Product name
            <input required maxLength={80} value={form.name} onChange={(e) => set({ name: e.target.value })} className={input} />
          </label>
          <label className={label}>Product code
            <input required disabled={Boolean(product)} maxLength={20} pattern="[A-Za-z0-9][A-Za-z0-9\-]+" title="Letters, numbers and dashes"
              placeholder="WC-BODA" value={form.code} onChange={(e) => set({ code: e.target.value.toUpperCase() })} className={input + ' disabled:bg-[#F7F9FE]'} />
          </label>
          <label className={label}>Loan type
            <select disabled={Boolean(product)} value={form.family} className={input + ' disabled:bg-[#F7F9FE]'}
              onChange={(e) => set({ family: e.target.value, structure: LOAN_TYPES[e.target.value].structures[0] })}>
              {types.map((t) => <option key={t} value={t}>{LOAN_TYPES[t].label}</option>)}
            </select>
          </label>
          <label className={label}>Repayment structure
            <select value={form.structure} onChange={(e) => set({ structure: e.target.value })} className={input}>
              {LOAN_TYPES[form.family].structures.map((s) => <option key={s} value={s}>{STRUCTURES[s]}</option>)}
            </select>
          </label>
          {number('Monthly interest (%)', 'rate')}
          {!interestOnly && number('Processing fee (%)', 'fee')}
          {!interestOnly && number('Access fee (%)', 'access')}
          {!interestOnly && number(['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(form.family) ? 'Maintenance fee (%), once per loan' : 'Maintenance fee (% a month)', 'maintenance')}
          {hasMinimum(form.family) && number('Minimum amount (KES)', 'min', '1')}
          {number('Maximum amount (KES)', 'max', '1')}
          <label className={label}>Status
            <select value={form.status} onChange={(e) => set({ status: e.target.value })} className={input}>
              <option value="ACTIVE">Active</option>
              <option value="PAUSED">Paused</option>
            </select>
          </label>
        </div>
        <div className="flex items-start gap-2 text-[#162E6E]">
          <input id="standard-product" type="checkbox" className="mt-0.5 shrink-0" disabled={Boolean(product?.is_default)} checked={form.isDefault}
            onChange={(e) => set({ isDefault: e.target.checked })} />
          <label htmlFor="standard-product"><strong>Standard product for {LOAN_TYPES[form.family].label}.</strong> Customer portals offer the standard product. Staff can choose any active product.</label>
        </div>
        <label className={label}>Reason for this {product ? 'change' : 'product'}
          <input required maxLength={500} value={form.reason} onChange={(e) => set({ reason: e.target.value })} className={input} />
        </label>
        {product && <p className="text-[#4A5878]">Loans already booked keep their current price.</p>}
        {error && <p role="alert" className="font-semibold text-[#B42318]">{error}</p>}
        <button type="submit" disabled={busy} className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold disabled:opacity-60">
          {busy ? 'Sending…' : 'Send for approval'}
        </button>
      </form>
    </Modal>
  );
}
