import type { AuthUser } from '../types';
import { ArrowRight } from 'lucide-react';

type Batch = { status: string; prepared_by: string; approved_by_sme?: string | null };

const labels: Record<string, string> = {
  ALL: 'All batches', PREPARED: 'Awaiting employer approval', SME_APPROVED: 'Employer approved',
  RELEASE_PENDING: 'Awaiting release', PARTIALLY_DISBURSED: 'Partially paid',
  DISBURSED: 'Employees paid', SETTLED: 'Repaid', REJECTED: 'Rejected', DRAFT: 'Draft',
};
export function batchLabel(status: string) {
  return labels[status] ?? status.replaceAll('_', ' ').toLowerCase();
}

export function employerApprover(user: AuthUser) {
  return ['PRIMARY_OWNER','PAYROLL_APPROVER','DIRECTOR'].includes(user.role) && !!user.access?.capabilities.canApprove;
}

export function releaseStage(batch: Batch) {
  return ['SME_APPROVED', 'RELEASE_PENDING', 'PARTIALLY_DISBURSED'].includes(batch.status);
}

export function canReleaseBatch(batch: Batch, user?: AuthUser) {
  return releaseStage(batch) && !!user && !user.isPreview && user.portal === 'ADMIN' &&
    !!user.access?.capabilities.canApprove && user.userId !== batch.prepared_by && user.userId !== batch.approved_by_sme;
}

function nextStep(batch: Batch, user?: AuthUser) {
  if (!user || user.isPreview) return 'View only. Sign in directly to take action.';
  if (batch.status === 'PREPARED') {
    if (user.userId === batch.prepared_by) return user.access?.capabilities.canEdit
      ? 'Check or edit payouts. A different employer approver must lock the batch.'
      : 'Wait for another employer approver to lock the batch.';
    if (user.portal === 'SME' && employerApprover(user)) return 'Review employee payouts, then approve and lock the batch.';
    return 'Wait for an authorised employer approver to lock the batch in Payroll.';
  }
  if (releaseStage(batch)) {
    if (canReleaseBatch(batch, user)) return batch.status === 'PARTIALLY_DISBURSED'
      ? 'Check payment evidence and retry failed payouts only.'
      : 'Verify payment evidence before submitting for release.';
    return 'An independent MKASH approver must review payment evidence before release.';
  }
  if (batch.status === 'DISBURSED') return 'Check the repayment amount and due date.';
  if (batch.status === 'SETTLED') return 'No further payment is due.';
  if (batch.status === 'REJECTED') return 'Review the rejection reason with the preparer.';
  return 'Review the batch details.';
}

export function BatchStatus({batch, user}: {batch: Batch; user?: AuthUser}) {
  return <span className="batch-status block rounded-xl border border-[#ddd5eb] bg-[#f8f6fc] p-3 text-left">
    <strong className="block text-sm text-[#310264]">{batchLabel(batch.status)}</strong>
    <span className="mt-1 flex gap-1.5 text-[13px] font-medium text-[#413453]">
      <ArrowRight aria-hidden="true" size={15} className="mt-0.5 shrink-0" />
      <span>{nextStep(batch,user)}</span>
    </span>
  </span>;
}
