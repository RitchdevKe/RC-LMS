import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '../../components/common/Modal';
import type { AuthUser } from '../../types';
import { EmployerCreditLimits } from './EmployerCreditLimits';

type Props = {
  user?: AuthUser;
  company: Record<string, any>;
  apply?: (id: string, family: string) => void;
};

export function CompanyCreditActions({ user, company, apply }: Props) {
  const [limitsOpen, setLimitsOpen] = useState(false);
  const payroll = !!company.payroll_financing_enabled;
  const showLimits = payroll || !!company.salary_advance_enabled;
  const canApply = apply && !user?.isPreview && user?.access?.capabilities?.canAdd &&
    user.access.allowedSubmodules.includes('credit:applications') && company.status !== 'CLOSED';
  const button = 'rounded-lg border border-[#d7c6e7] px-3 py-2 text-xs font-semibold text-[#500684]';
  return (
    <div className="company-credit-actions mt-2 flex min-w-0 flex-wrap gap-2" role="group"
      aria-label={'Credit actions for ' + company.legal_name}>
      {showLimits && (
        <button type="button" className={button} onClick={() => setLimitsOpen(true)}>
          {payroll ? 'Payroll & credit limits' : 'Salary advance limits'}
        </button>
      )}
      {canApply && !!company.working_capital_enabled && (
        <button type="button" className="rounded-lg bg-[#087F8C] px-3 py-2 text-xs font-semibold text-white"
          onClick={() => apply(company.id, 'WORKING_CAPITAL')}>Apply for working capital</button>
      )}
      {canApply && payroll && (
        <button type="button" className={button}
          onClick={() => apply(company.id, 'PAYROLL_FINANCING')}>Apply for payroll financing</button>
      )}
      {limitsOpen && createPortal(
        <Modal open onClose={() => setLimitsOpen(false)} title={company.legal_name}>
          <EmployerCreditLimits employerId={company.id} />
        </Modal>, document.body
      )}
    </div>
  );
}
