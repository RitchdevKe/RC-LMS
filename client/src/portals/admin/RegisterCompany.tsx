import { MAX_UPLOAD_MB } from '../../utils/uploads';
import { PASSWORD_HINT, PASSWORD_INPUT } from '../../utils/password';
import React, { useId, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '../../api/client';
import type { AuthUser } from '../../types';
import { Modal } from '../../components/common/Modal';
import { COUNTIES, SECTORS } from '../../components/common/CompanyFields';
import { mayDo } from '../../utils/access';
import { COMPANY_DOCUMENTS, DOCUMENT_FILES, REQUIRED_DOCUMENTS, documentError, nairobiToday, uploadCompanyDocument, type CompanyDocument } from './companyDocuments';

const LISTED = [...REQUIRED_DOCUMENTS, 'KRA_PIN'];
const EXTRA = Object.keys(COMPANY_DOCUMENTS).filter((k) => !LISTED.includes(k));
const label = 'mb-1 block text-xs font-semibold text-[#4A5878]';
const input = 'min-h-11 w-full rounded-xl border border-[#C9D4EA] bg-white px-3 text-base text-[#0F1B3D] sm:text-sm';
const fileInput = 'block min-h-11 w-full min-w-0 rounded-xl border border-[#C9D4EA] bg-white p-2 text-sm text-[#0F1B3D]';

type Doc = CompanyDocument & { key: string; sent?: boolean; error?: string };

/** Registers a company in one go: details, documents, then its portal login. */
export function RegisterCompany({ user, affiliates, close, done }: {
  user?: AuthUser;
  affiliates: any[];
  close: () => void;
  done: (company: any, message: string) => void;
}) {
  const id = useId();
  const canUpload = mayDo(user, 'canAdd', 'kyc:documents', 'kyc:verification', 'registration:customer360') && !user?.isPreview;
  const steps = canUpload ? ['Company details', 'Documents', 'Portal login'] : ['Company details', 'Portal login'];
  const [step, setStep] = useState(0);
  const [form, setForm] = useState({
    advanceFeePct:'', borrowerCategory: 'BOTH', legalName: '', tradingName: '', registrationNumber: '', kraPin: '', sector: '', isIspTelecom: false,
    county: '', address: '', primaryContactName: '', primaryContactPhone: '', primaryContactEmail: '', nextPayrollDate: '',
    referredByAffiliateId: '', createPortalUser: true, portalPassword: '',
  });
  const [docs, setDocs] = useState<Doc[]>(LISTED.map((kind) => ({ key: kind, kind })));
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [company, setCompany] = useState<any>(null);

  const isSme = form.borrowerCategory==='SME';
  const title = isSme ? 'Register SME' : form.borrowerCategory==='EMPLOYER' ? 'Register Employer' : 'Register SME / Employer';
  const loginLabel = isSme ? 'an SME portal login' : 'a Payroll portal login';
  const chosen = docs.filter((d) => d.file);
  const change = (key: string, next: Partial<Doc>) => setDocs((all) => all.map((d) => d.key === key ? { ...d, error: undefined, ...next } : d));
  const message = (sent: number, saved = company) => `${form.legalName.trim()} registered`
    + (form.createPortalUser ? ' with ' + loginLabel : '')
    + (sent ? `. ${sent} document${sent === 1 ? '' : 's'} uploaded for review.` : '.')
    + (saved?.welcomeEmail==='accepted' ? ' Welcome email sent to ' + form.primaryContactEmail.trim() + '.' : saved?.welcomeEmail==='failed' ? ' Welcome email unconfirmed. The owner can use Forgot password at sme.mkash.co.ke.' : '');
  const leave = () => {
    if (busy) return;
    if (company) return done(company, message(docs.filter((d) => d.sent).length));
    if (!(form.legalName || form.registrationNumber || chosen.length) || confirm('Close without registering this company? What you typed will be lost.')) close();
  };

  // The company is saved once. A document that fails can be sent again without registering twice.
  const register = async () => {
    setError('');
    let saved = company;
    try {
      if (!saved) {
        setBusy('Registering the company…');
        const registration = await apiFetch<{ sme: any; welcomeEmail?: 'accepted'|'failed' }>('/crm/smes', {
          method: 'POST',
          body: JSON.stringify({
            ...form,
            advanceFeePct:form.borrowerCategory==='SME'?undefined:form.advanceFeePct,
            registrationNumber: form.registrationNumber.trim().toUpperCase(),
            kraPin: form.kraPin.trim().toUpperCase(),
            tradingName: form.tradingName.trim() || form.legalName,
            nextPayrollDate: form.borrowerCategory==='SME' ? undefined : form.nextPayrollDate,
            payrollDayOfMonth: form.borrowerCategory==='SME' ? undefined : Number(form.nextPayrollDate.slice(-2)),
            referredByAffiliateId: form.referredByAffiliateId || undefined,
            relationshipManager: affiliates.find((a) => a.id === form.referredByAffiliateId)?.full_name,
            portalPassword: !isSme && form.createPortalUser ? form.portalPassword : undefined,
          }),
        });
        saved = { ...registration.sme, welcomeEmail: registration.welcomeEmail };
        setCompany(saved);
      }
      const waiting = docs.filter((d) => d.file && !d.sent);
      let failed = 0;
      for (const [i, doc] of waiting.entries()) {
        setBusy(`Uploading document ${i + 1} of ${waiting.length}…`);
        try {
          await uploadCompanyDocument(saved.id, doc);
          change(doc.key, { sent: true });
        } catch (e) {
          failed++;
          change(doc.key, { error: e instanceof Error ? e.message : 'Upload failed.' });
        }
      }
      if (!failed && saved.welcomeEmail!=='failed') return done(saved, message(chosen.length, saved));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The company could not be registered.');
    } finally {
      setBusy('');
    }
  };

  const next = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    if (steps[step] === 'Documents') {
      const problem = chosen.map(documentError).find(Boolean);
      if (problem) return setError(problem);
    }
    if (step < steps.length - 1) setStep(step + 1);
    else void register();
  };

  const field = (key: keyof typeof form, text: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}, wide = false) => (
    <div className={wide ? 'sm:col-span-2' : ''}>
      <label htmlFor={id + key} className={label}>{text}</label>
      <input id={id + key} required className={input} value={String(form[key])} onChange={(e) => setForm({ ...form, [key]: e.target.value })} {...extra} />
    </div>
  );
  const select = (key: keyof typeof form, text: string, options: Array<[string, string]>, required = true) => (
    <div>
      <label htmlFor={id + key} className={label}>{text}</label>
      <select id={id + key} required={required} className={input} value={String(form[key])} onChange={(e) => {
        const categoryChanged = key === 'borrowerCategory';
        if (categoryChanged) setShow(false);
        setForm({ ...form, [key]: e.target.value, ...(categoryChanged && e.target.value === 'SME'
          ? { nextPayrollDate: '', advanceFeePct: '', portalPassword: '' } : {}) });
      }}>
        {options.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select>
    </div>
  );
  const list = (names: string[]): Array<[string, string]> => [['', 'Choose'], ...names.map((n): [string, string] => [n, n])];
  const attach = (doc: Doc) => {
    const extra = EXTRA.includes(doc.kind);
    return (
      <li key={doc.key} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          {extra ? (
            <select aria-label="Document type" className={input} value={doc.kind} onChange={(e) => change(doc.key, { kind: e.target.value })}>
              {EXTRA.map((k) => <option key={k} value={k}>{COMPANY_DOCUMENTS[k]}</option>)}
            </select>
          ) : (
            <span className="text-sm font-semibold text-[#162E6E]">
              {COMPANY_DOCUMENTS[doc.kind]}
              {REQUIRED_DOCUMENTS.includes(doc.kind) && <span className="ml-2 text-xs font-medium text-[#9A4300]">Needed for approval</span>}
            </span>
          )}
          {extra && (
            <button type="button" aria-label="Remove this document" onClick={() => setDocs(docs.filter((d) => d.key !== doc.key))}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-[#4A5878] hover:bg-blue-100"><Trash2 className="h-4 w-4" /></button>
          )}
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {doc.kind === 'OTHER' && (
            <div className="sm:col-span-2"><label htmlFor={id + doc.key + 't'} className={label}>Document name</label>
              <input id={id + doc.key + 't'} className={input} maxLength={120} value={doc.title || ''} onChange={(e) => change(doc.key, { title: e.target.value })} /></div>
          )}
          <div className={doc.kind === 'CR12_OWNERSHIP' || extra ? '' : 'sm:col-span-2'}>
            <label htmlFor={id + doc.key} className={label}>{doc.file ? 'Selected: ' + doc.file.name : `File (PDF, Word, JPG or PNG, up to ${MAX_UPLOAD_MB} MB)`}</label>
            <input id={id + doc.key} type="file" accept={DOCUMENT_FILES} className={fileInput} onChange={(e) => change(doc.key, { file: e.target.files?.[0] })} />
          </div>
          {doc.kind === 'CR12_OWNERSHIP' && (
            <div><label htmlFor={id + 'issued'} className={label}>CR12 issue date</label>
              <input id={id + 'issued'} type="date" max={nairobiToday()} required={!!doc.file} className={input} value={doc.issued || ''} onChange={(e) => change(doc.key, { issued: e.target.value })} /></div>
          )}
          {extra && (
            <div><label htmlFor={id + doc.key + 'x'} className={label}>Expiry date (if it has one)</label>
              <input id={id + doc.key + 'x'} type="date" className={input} value={doc.expiry || ''} onChange={(e) => change(doc.key, { expiry: e.target.value })} /></div>
          )}
        </div>
      </li>
    );
  };

  if (company && !busy) {
    const incomplete=chosen.some(d=>!d.sent);
    return (
      <Modal open onClose={leave} title={company.legal_name + ' is registered'}>
        {company.welcomeEmail==='failed' && <div role="alert" className="mb-4 rounded-xl bg-amber-50 p-4 text-sm text-amber-950">
          <strong>Welcome email unconfirmed</strong>
          <p className="mt-1 break-words">The SME login was created. If the email does not arrive, ask the owner to select Forgot password at sme.mkash.co.ke with {form.primaryContactEmail}. There is no need to register again.</p>
        </div>}
        {incomplete && <p className="text-sm text-[#0F1B3D]">Some documents were not uploaded.</p>}
        <ul className="my-4 space-y-2">
          {docs.filter((d) => d.file).map((d) => (
            <li key={d.key} className={'rounded-xl border p-3 text-sm ' + (d.sent ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-rose-200 bg-rose-50 text-rose-900')}>
              <strong>{COMPANY_DOCUMENTS[d.kind]}</strong>: {d.sent ? 'uploaded' : d.error}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={leave} className="min-h-11 rounded-xl border border-[#C1CFEB] px-4 text-sm font-semibold text-[#052A95]">Open company</button>
          {incomplete && <button type="button" onClick={() => void register()} className="rc-btn-primary min-h-11 rounded-xl px-5 text-sm font-bold">Retry uploads</button>}
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={leave} title={title} subtitle={`Step ${step + 1} of ${steps.length} · ${steps[step]}`}>
      <form key={step} onSubmit={next}>
        <fieldset disabled={!!busy} className="min-w-0 space-y-4">
          {steps[step] === 'Company details' && (
            <div className="grid gap-3 sm:grid-cols-2">
              {select('borrowerCategory', 'Borrower type', [['BOTH', 'SME and employer'], ['SME', 'SME'], ['EMPLOYER', 'Employer']])}
              {field('legalName', 'Registered company name', { maxLength: 160 })}
              {field('tradingName', 'Trading name (if different)', { required: false, maxLength: 160 })}
              {field('registrationNumber', 'Registration number', { maxLength: 60, placeholder: 'As on the certificate' })}
              {field('kraPin', 'Company KRA PIN', { maxLength: 11, pattern: '\\s*[Pp][0-9]{9}[A-Za-z]\\s*', title: 'P, nine digits, then a letter', placeholder: 'P051234567A' })}
              {select('sector', 'Type of business', list(SECTORS))}
              {select('county', 'County', list(COUNTIES))}
              {form.borrowerCategory!=='SME' && field('nextPayrollDate', 'Next payroll date', { type: 'date' })}
              {form.borrowerCategory!=='SME' && <div>{field('advanceFeePct','Salary advance fee (%)',{type:'number',min:0.01,max:50,step:0.01,inputMode:'decimal'})}<p className="mt-1 text-xs text-[#4A5878]">Enter the agreed rate for approval in Rates &amp; Rules. Advances open after rate approval and payroll confirmation.</p></div>}
              {field('address', 'Physical address', { maxLength: 200, placeholder: 'Building, street, town' }, true)}
              {field('primaryContactName', 'Contact person', { maxLength: 120 })}
              {field('primaryContactPhone', 'Contact phone', { type: 'tel', pattern: '(\\+?254|0)[17][0-9]{8}', title: 'For example 0712345678', placeholder: '0712345678' })}
              {field('primaryContactEmail', 'Contact email', { type: 'email', maxLength: 254 })}
              {select('referredByAffiliateId', 'Sales person', [['', 'None · ' + (user?.fullName || 'Admin')], ...affiliates.map((a): [string, string] => [a.id, `${a.full_name} (${a.affiliate_code})`])], false)}
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium text-[#162E6E] sm:col-span-2">
                <input type="checkbox" checked={form.isIspTelecom} onChange={(e) => setForm({ ...form, isIspTelecom: e.target.checked })} className="h-4 w-4 accent-[#162E6E]" />
                Internet provider or telecom company
              </label>
            </div>
          )}

          {steps[step] === 'Documents' && (
            <>
              <p className="text-sm text-[#4A5878]">Add what you have now. You can upload the rest later from the company's page.</p>
              <ul className="space-y-3">{docs.map(attach)}</ul>
              <button type="button" onClick={() => setDocs([...docs, { key: 'x' + Date.now(), kind: EXTRA[0] }])}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-dashed border-[#0149C5] px-4 text-sm font-semibold text-[#052A95]"><Plus className="h-4 w-4" /> Add another document</button>
            </>
          )}

          {steps[step] === 'Portal login' && (
            <>
              <div className="space-y-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4">
                <label className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-[#162E6E]">
                  <input type="checkbox" checked={form.createPortalUser} onChange={(e) => setForm({ ...form, createPortalUser: e.target.checked })} className="h-4 w-4 accent-[#162E6E]" />
                  Create {loginLabel} for {form.primaryContactName}
                </label>
                {form.createPortalUser && (
                  isSme ? <div className="space-y-2 break-words text-sm text-[#4A5878]">
                    <p>We’ll email <strong>{form.primaryContactEmail.trim()}</strong> a link to <strong>sme.mkash.co.ke</strong> and a temporary password valid for 24 hours.</p>
                    <p>On first sign-in, the owner verifies by SMS and sets a private password.</p>
                  </div> : <div>
                    <p className="mb-3 text-sm text-[#4A5878]">They sign in at payroll.mkash.co.ke with {form.primaryContactEmail}.</p>
                    <label htmlFor={id + 'pw'} className={label}>First password</label>
                    <p className="mb-1 text-xs text-[#4A5878]">{PASSWORD_HINT}</p>
                    <div className="relative">
                      <input id={id + 'pw'} required {...PASSWORD_INPUT} type={show ? 'text' : 'password'} autoComplete="new-password" className={input + ' pr-12'}
                        value={form.portalPassword} onChange={(e) => setForm({ ...form, portalPassword: e.target.value })} />
                      <button type="button" onClick={() => setShow(!show)} aria-label={show ? 'Hide password' : 'Show password'}
                        className="absolute right-0 top-0 grid h-11 w-11 place-items-center text-[#4A5878]">{show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</button>
                    </div>
                  </div>
                )}
              </div>
              <div className="rounded-xl border border-[#DCE4F2] p-4 text-sm text-[#0F1B3D]">
                <strong className="text-[#162E6E]">{form.legalName}</strong>
                <p className="text-[#4A5878]">{form.registrationNumber} · {form.kraPin.toUpperCase()} · {form.county}</p>
                {canUpload && <ul className="mt-2 space-y-1">
                  {LISTED.map((k) => {
                    const has = docs.some((d) => d.kind === k && d.file);
                    return <li key={k} className={'flex items-center gap-2 ' + (has ? 'text-emerald-800' : 'text-[#4A5878]')}>
                      <CheckCircle2 className={'h-4 w-4 ' + (has ? '' : 'opacity-30')} /> {COMPANY_DOCUMENTS[k]}{has ? '' : ' · not added'}
                    </li>;
                  })}
                  {chosen.filter((d) => EXTRA.includes(d.kind)).map((d) => <li key={d.key} className="flex items-center gap-2 text-emerald-800"><CheckCircle2 className="h-4 w-4" /> {d.title || COMPANY_DOCUMENTS[d.kind]}</li>)}
                </ul>}
              </div>
            </>
          )}

          {error && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-900">{error}</p>}
          <div className="flex items-center justify-between gap-2 border-t border-[#DCE4F2] pt-4">
            <button type="button" onClick={() => { setError(''); if (step) setStep(step - 1); else leave(); }}
              className="min-h-11 rounded-xl border border-[#C1CFEB] px-4 text-sm font-semibold text-[#052A95]">{step ? 'Back' : 'Cancel'}</button>
            <button type="submit" className="rc-btn-primary min-h-11 rounded-xl px-6 text-sm font-bold disabled:opacity-60">
              {busy || (step < steps.length - 1 ? 'Next' : 'Register company')}
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}
