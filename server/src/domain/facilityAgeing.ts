import type { DatabaseSync } from 'node:sqlite';
import { loanPlan } from './instalments.js';
import { todayNairobiISO } from './money.js';

function parBucketFor(dpd: number): { key: 'WATCH_1_30' | 'SUBSTANDARD_31_60' | 'DOUBTFUL_61_90' | 'LOSS_90_PLUS' | 'CURRENT'; label: string; provisionRatePct: number } {
  if (dpd >= 90) return { key: 'LOSS_90_PLUS', label: '90+ DPD (Loss)', provisionRatePct: 100 };
  if (dpd >= 61) return { key: 'DOUBTFUL_61_90', label: '61–89 DPD (Doubtful)', provisionRatePct: 50 };
  if (dpd >= 31) return { key: 'SUBSTANDARD_31_60', label: '31–60 DPD (Substandard)', provisionRatePct: 20 };
  if (dpd >= 1) return { key: 'WATCH_1_30', label: '1–30 DPD (Watch)', provisionRatePct: 1 };
  return { key: 'CURRENT', label: 'Current (0 DPD)', provisionRatePct: 0 };
}

export function facilityAgeing(db: DatabaseSync) {
  const asOf = todayNairobiISO();
  const oldestDueByFacility = new Map<string, { due_date: string; source_ref: string }>();
  const openDues = db.prepare(`SELECT facility_id, due_date, invoice_no AS source_ref FROM invoices
    WHERE facility_id IS NOT NULL AND status IN ('ISSUED','PARTIALLY_PAID','OVERDUE') AND total_amount_cents > paid_amount_cents
    UNION ALL SELECT facility_id, effective_due_date, drawdown_no FROM facility_drawdowns
    WHERE outstanding_cents > 0 AND status NOT IN ('SETTLED','WRITTEN_OFF')
    ORDER BY due_date, source_ref`).all() as Array<{ facility_id: string; due_date: string; source_ref: string }>;
  for (const due of openDues) {
    if (due.due_date && !oldestDueByFacility.has(due.facility_id)) oldestDueByFacility.set(due.facility_id, due);
  }

  return (f: { id: string; status: string; facility_no: string; next_due_date: string | null; maturity_date?: string | null; days_past_due: number; outstanding_principal_cents: number }) => {
    // An instalment loan is late from its oldest unpaid instalment, or an older unpaid invoice.
    const plan = ['ACTIVE','OVERDUE','RESTRUCTURED'].includes(f.status) ? loanPlan(db, f.id, asOf) : null;
    const billed = oldestDueByFacility.get(f.id);
    const due = plan
      ? (plan.oldestDueDate && !(billed && billed.due_date <= plan.oldestDueDate) ? { due_date: plan.oldestDueDate, source_ref: f.facility_no } : billed)
      : f.status === 'RESTRUCTURED' && f.next_due_date
      ? { due_date: f.next_due_date, source_ref: f.facility_no }
      // A loan past its end date with money still owed is late, even when nobody has billed it.
      : oldestDueByFacility.get(f.id) ?? (f.maturity_date && f.maturity_date < asOf && Number(f.outstanding_principal_cents) > 0
        ? { due_date: f.maturity_date, source_ref: f.facility_no } : undefined);
    const daysPastDue = due ? Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(due.due_date)) / 86400000)) : plan ? 0 : Number(f.days_past_due || 0);
    const bucket = parBucketFor(daysPastDue);
    const recommendedProvisionCents = Math.round(
      (Number(f.outstanding_principal_cents || 0) * bucket.provisionRatePct) / 100
    );
    return { due, daysPastDue, bucket, recommendedProvisionCents, plan };
  };
}
