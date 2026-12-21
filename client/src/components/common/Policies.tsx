import React, { useEffect, useRef, useState } from 'react';
import { Check, FileText, X } from 'lucide-react';

export type PolicyKey = 'terms' | 'privacy' | 'dataPolicy';
type Policy = { title: string; intro: string; sections: Array<[string, string[]]>; link?: { href: string; label: string } };

// When this text changes, also change REGISTRATION_POLICY_VERSION in server/src/routes/enquiries.ts.
export const POLICIES: Record<PolicyKey, Policy> = {
  terms: {
    title: 'Terms and Conditions',
    intro: 'These terms apply when you register for and use the MKASH SME and Payroll portals. "MKASH", "we" and "us" mean the MKASH company that operates the portals. "You" means the company being registered and the person registering it.',
    sections: [
      ['Registering', [
        'You must be at least 18 years old and have authority to act for the company you register.',
        'The details you give must be true, complete and up to date. Tell us promptly if they change.',
        'Sending a registration does not give you access. MKASH reviews each registration and may approve it, ask for more information or decline it.',
      ]],
      ['Your account', [
        'After approval we email you a private link to set your password. Keep your password and sign-in codes to yourself.',
        'You are responsible for the people you give access to and for what they do on your account.',
        'Tell us at once on 0722 592 592 if you think someone else has used your account. We will never ask for your password, sign-in code or M-Pesa PIN.',
      ]],
      ['Documents and checks', [
        'We may ask for documents such as your registration certificate, CR12, KRA PIN certificate, owner identification and bank or M-Pesa statements.',
        'You allow us to check your information with public registries, credit reference bureaus and other lawful sources where we need to.',
      ]],
      ['Financing', [
        'Approval of your registration is not approval of a loan, salary advance or any other financing.',
        'Each application is assessed separately. The amount, interest, fees and repayment dates are shown to you before you accept an offer, and the signed agreement for that product applies.',
        'You must repay on time. Late repayment may lead to extra charges set out in your agreement, recovery action and a report to a credit reference bureau, as the law allows.',
      ]],
      ['Employers', [
        'If you add employees, you confirm that you have a lawful basis to share their information with us and that you have told them.',
        'You must keep staff and salary details correct, and pay over salary advance deductions on the agreed date.',
      ]],
      ['Fair use', [
        'Do not use the portals for fraud, money laundering or any unlawful purpose, and do not try to reach information that is not yours.',
        'We may suspend or close access if these terms are broken, if information is false or if the law requires it. Amounts already owed remain payable.',
      ]],
      ['Our responsibility', [
        'We take reasonable care to keep the portals available and correct, but we cannot promise that they will never be interrupted.',
        'We are not responsible for losses caused by wrong information you gave us, or by services outside our control such as mobile networks and banks. Nothing here removes a right you have by law.',
      ]],
      ['Changes, law and contact', [
        'We may update these terms. We will tell you about important changes before they apply to you.',
        'The laws of Kenya apply. Please contact us first so we can try to resolve any complaint. You keep your right to go to the relevant regulator or the courts of Kenya.',
        'Call 0722 592 592 or email hello@mkash.co.ke.',
      ]],
    ],
  },
  privacy: {
    title: 'Privacy Policy',
    intro: 'This is a short guide to how MKASH handles personal information under the Data Protection Act, 2019. The full Privacy Policy is on our website, and it is the version that applies.',
    link: { href: 'https://www.mkash.co.ke/privacy', label: 'Read the full Privacy Policy' },
    sections: [
      ['What we collect', [
        'Names, phone numbers, email addresses and identification of the people who represent your company.',
        'Company details, documents, payroll and financial records that you give us or that we get from lawful sources.',
        'Sign-in and activity records, which help keep accounts safe.',
      ]],
      ['Why we use it', [
        'To review your registration, provide the service, assess credit, process payments, prevent fraud and meet our legal duties.',
      ]],
      ['Who we share it with', [
        'Service providers who work for us, payment and messaging providers, credit reference bureaus, regulators and authorities, only where there is a lawful reason.',
        'We do not sell personal information.',
      ]],
      ['Your rights', [
        'You can ask to see, correct or delete your information, object to how it is used, or complain to the Office of the Data Protection Commissioner.',
        'Some records must be kept for a set time by law, even after an account closes.',
        'Email hello@mkash.co.ke or call 0722 592 592.',
      ]],
    ],
  },
  dataPolicy: {
    title: 'Data Policy',
    intro: 'This policy explains how company and employee information is handled in the SME and Payroll portals, and what we expect from you when you upload it.',
    sections: [
      ['Information you upload', [
        'Upload only information that you are allowed to share and that is needed for the service.',
        'Company documents are used to verify your company and to assess applications. Staff lists and salaries are used for payroll, limits and repayments.',
        'Your company still owns its information. You allow us to use it to provide the service and to meet our legal duties.',
      ]],
      ['Employee information', [
        'Before you upload staff details, tell your employees that you are sharing them with MKASH and why.',
        'Keep the list current, and remove or update people who leave.',
      ]],
      ['Who can see it', [
        'People in your company see only what their role allows. You choose who has access to your portal.',
        'MKASH staff see information only when their work needs it, and changes to records are logged.',
      ]],
      ['Keeping it safe', [
        'Connections to the portals are encrypted, and signing in needs a password and a verification code.',
        'If a breach puts your information at risk, we will notify you and the Data Protection Commissioner as the law requires.',
      ]],
      ['Automated checks', [
        'We may use automated tools to help score applications. You can ask for a person to review a decision that affects you.',
      ]],
      ['How long we keep it', [
        'We keep records for as long as you use the service and for the period that financial, tax and anti-money-laundering laws require. After that they are deleted or made anonymous.',
        'If we decline your registration, we keep only what we need to show how the decision was made and to prevent fraud.',
      ]],
      ['Questions and requests', [
        'Email hello@mkash.co.ke or call 0722 592 592 to ask for a copy, a correction or deletion.',
      ]],
    ],
  },
};

export function PolicyDialog({ policy, onClose, onAccept, accepted }: { policy: PolicyKey; onClose: () => void; onAccept?: () => void; accepted?: boolean }) {
  const doc = POLICIES[policy];
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key !== 'Tab' || !panel.current) return;
      const items = [...panel.current.querySelectorAll<HTMLElement>('a[href],button')];
      const edge = e.shiftKey ? items[0] : items[items.length - 1];
      if (document.activeElement === edge || document.activeElement === panel.current && e.shiftKey) {
        e.preventDefault();
        (e.shiftKey ? items[items.length - 1] : items[0]).focus();
      }
    };
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('keydown', key); before?.focus(); };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#16022E]/70 p-3 sm:p-4" onClick={onClose}>
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="policy-title" onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white text-left text-[#1A0D2E] shadow-2xl outline-none">
        <div className="flex items-center justify-between gap-3 border-b border-[#E6E0F0] px-5 py-3">
          <h2 id="policy-title" className="text-lg font-bold text-[#310264]">{doc.title}</h2>
          <button type="button" onClick={onClose} aria-label={'Close ' + doc.title} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-[#5B4D72] hover:bg-[#F6F4FA]"><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-5 overflow-y-auto px-5 py-4 text-sm leading-relaxed">
          <p>{doc.intro}</p>
          {doc.link && <p><a href={doc.link.href} target="_blank" rel="noopener noreferrer" className="font-semibold text-[#6A1B9A] underline">{doc.link.label} (opens in a new tab)</a></p>}
          {doc.sections.map(([heading, points], i) => (
            <section key={heading}>
              <h3 className="font-bold text-[#310264]">{i + 1}. {heading}</h3>
              <ul className="mt-1.5 list-disc space-y-1.5 pl-5">{points.map((p) => <li key={p}>{p}</li>)}</ul>
            </section>
          ))}
        </div>
        <div className="flex justify-end gap-2 border-t border-[#E6E0F0] px-5 py-3">
          {onAccept && !accepted
            ? <button type="button" onClick={onAccept} className="min-h-11 w-full rounded-xl bg-[#310264] px-5 text-sm font-bold text-white hover:bg-[#4B0B8F] sm:w-auto">I accept the {doc.title}</button>
            : <button type="button" onClick={onClose} className="min-h-11 rounded-xl border border-[#D8CFE6] px-5 text-sm font-semibold text-[#310264]">Close</button>}
        </div>
      </div>
    </div>
  );
}

/** Three buttons. Each opens its document, which is accepted from inside it. */
export function PolicyButtons({ accepted, onAccept }: { accepted: Record<PolicyKey, boolean>; onAccept: (key: PolicyKey) => void }) {
  const [open, setOpen] = useState<PolicyKey | null>(null);
  return (
    <div className="space-y-2">
      {(Object.keys(POLICIES) as PolicyKey[]).map((key) => (
        <button key={key} type="button" onClick={() => setOpen(key)}
          className={'flex min-h-12 w-full items-center gap-3 rounded-xl border px-3 text-left text-sm font-semibold transition ' +
            (accepted[key] ? 'border-emerald-300/70 bg-emerald-400/15 text-white' : 'border-white/30 bg-white/10 text-white hover:bg-white/15')}>
          {accepted[key] ? <Check aria-hidden="true" className="h-5 w-5 shrink-0 text-emerald-300" /> : <FileText aria-hidden="true" className="h-5 w-5 shrink-0 text-[#FFAC28]" />}
          <span className="flex-1">{POLICIES[key].title}</span>
          <span className={'text-xs font-bold ' + (accepted[key] ? 'text-emerald-200' : 'text-[#FFAC28]')}>{accepted[key] ? 'Accepted' : 'Read and accept'}</span>
        </button>
      ))}
      {open && <PolicyDialog policy={open} accepted={accepted[open]} onClose={() => setOpen(null)} onAccept={() => { onAccept(open); setOpen(null); }} />}
    </div>
  );
}
