import type { DatabaseSync } from 'node:sqlite';
import { latestCrbEvidence } from './crbEvidence.js';
import { todayNairobiISO } from './money.js';

type Owner = { ownerType: 'CLIENT' | 'SME'; ownerId: string };
type State = 'VERIFIED' | 'UPLOADED' | 'REPLACE' | 'MISSING';
type Spec = { key: string; label: string; category: string; categories?: string[]; kyc?: string[]; required?: boolean; hint?: string };

export type ChecklistItem = {
  key: string; label: string; category: string; required: boolean; state: State;
  fileName: string | null; uploadedAt: string | null; source: 'ASSESSMENT' | 'DOCUMENTS' | null; note: string | null;
};
export type ChecklistPillar = {
  key: 'statements' | 'financials' | 'companyCompliance' | 'crb'; label: string; maxPoints: number;
  /** ANY: one of the items is enough. ALL: every required item is needed. */
  rule: 'ANY' | 'ALL'; done: boolean; items: ChecklistItem[];
};

const onFile = (item: ChecklistItem) => item.state === 'VERIFIED' || item.state === 'UPLOADED';

/**
 * What a borrower has given us and what is still needed. Papers count whether they were uploaded
 * in AI Assessment or under Documents, so nobody is asked for the same paper twice.
 */
export function scoringChecklist(db: DatabaseSync, owner: Owner): ChecklistPillar[] {
  const company = owner.ownerType === 'SME';
  const subject = company ? 'SME' : 'INDIVIDUAL';
  const today = todayNairobiISO();
  const uploads = db.prepare(`SELECT doc_category, file_name, created_at FROM client_ai_scoring_docs
    WHERE owner_type=? AND owner_id=? ORDER BY created_at DESC, rowid DESC`).all(owner.ownerType, owner.ownerId) as any[];
  const papers = db.prepare(`SELECT d.doc_type, d.title, d.file_name, d.status, d.expiry_date, d.notes, d.created_at,
      f.document_id IS NOT NULL AS has_file
    FROM documents d LEFT JOIN kyc_document_files f ON f.document_id=d.id
    WHERE d.subject_type=? AND d.subject_id=? ORDER BY d.version DESC, d.rowid DESC`).all(subject, owner.ownerId) as any[];
  const licensed = company && Boolean(db.prepare('SELECT 1 FROM smes WHERE id=? AND is_isp_telecom=1').get(owner.ownerId));

  const item = (spec: Spec): ChecklistItem => {
    const base = { key: spec.key, label: spec.label, category: spec.category, required: spec.required ?? true };
    const upload = uploads.find((u) => (spec.categories ?? [spec.category]).includes(u.doc_category));
    const paper = papers.find((p) => spec.kyc?.includes(p.doc_type) ||
      // The Payroll portal files the KRA PIN and tax compliance certificate together.
      (spec.key === 'KRA_TCC' && p.doc_type === 'KRA_PIN' && /\btcc\b|tax compliance/i.test(p.title + ' ' + String(p.file_name).replace(/[_-]/g, ' '))));
    const fromPaper = (state: State, note: string | null): ChecklistItem =>
      ({ ...base, state, note, fileName: paper.file_name, uploadedAt: paper.created_at, source: 'DOCUMENTS' });
    const expired = paper && (paper.status === 'EXPIRED' || (paper.expiry_date && String(paper.expiry_date) < today));
    if (paper?.status === 'VERIFIED' && !expired && paper.has_file) return fromPaper('VERIFIED', null);
    const refused = paper && (paper.status === 'REJECTED' || expired);
    if (upload && !(refused && String(paper.created_at) > String(upload.created_at)))
      return { ...base, state: 'UPLOADED', note: null, fileName: upload.file_name, uploadedAt: upload.created_at, source: 'ASSESSMENT' };
    if (paper) {
      if (paper.status === 'REJECTED') return fromPaper('REPLACE', paper.notes ? 'Not accepted: ' + paper.notes : 'Not accepted by MKASH. Upload a new copy.');
      if (expired) return fromPaper('REPLACE', 'Expired. Upload a current copy.');
      if (!paper.has_file) return fromPaper('REPLACE', 'Only the file name is on record. Upload the file again.');
      return fromPaper('UPLOADED', null);
    }
    return { ...base, state: 'MISSING', note: spec.hint ?? null, fileName: null, uploadedAt: null, source: null };
  };
  // The assessment reads the figures, so a statement has to be uploaded here.
  const statement = (category: string, label: string): ChecklistItem => {
    const found = item({ key: category, category, label, kyc: [category] });
    return found.source === 'DOCUMENTS'
      ? { ...found, state: 'REPLACE', note: 'On file under Documents, but it must be uploaded here to be assessed.' } : found;
  };

  const pillar = (key: ChecklistPillar['key'], label: string, maxPoints: number, rule: 'ANY' | 'ALL', items: ChecklistItem[]): ChecklistPillar =>
    ({ key, label, maxPoints, rule, items, done: rule === 'ANY' ? items.some(onFile) : items.filter((i) => i.required).every(onFile) });

  const pin: Spec = { key: 'KRA_PIN', label: 'KRA PIN certificate', category: 'KRA_PIN', categories: ['KRA_PIN', 'KRA_PIN_TCC'], kyc: ['KRA_PIN'] };
  const tcc: Spec = { key: 'KRA_TCC', label: 'KRA Tax Compliance Certificate (TCC)', category: 'KRA_TCC', categories: ['KRA_TCC', 'KRA_PIN_TCC'], kyc: ['KRA_TAX_COMPLIANCE', 'KRA_TCC'] };
  const compliance = company
    ? [
        item({ key: 'COMPANY_CR12', label: 'BRS CR12', category: 'COMPANY_CR12', kyc: ['CR12_OWNERSHIP'], hint: 'Must be issued in the last 6 months.' }),
        item({ key: 'CERT_INCORPORATION', label: 'Company registration certificate', category: 'CERT_INCORPORATION', kyc: ['BUSINESS_CERTIFICATE'] }),
        item(pin), item(tcc),
        item({ key: 'ISP_CAK_LICENCE', label: 'CA / sector licence', category: 'ISP_CAK_LICENCE', kyc: ['ISP_LICENCE', 'CA_ISP_LICENCE'], required: licensed,
          hint: licensed ? 'Needed for internet and telecom companies.' : 'Only if your business needs a licence to operate.' }),
      ]
    : [
        item({ key: 'NATIONAL_ID', label: 'National ID', category: 'NATIONAL_ID', kyc: ['NATIONAL_ID'] }),
        item(pin), item(tcc),
        item({ key: 'BUSINESS_PERMIT', label: 'Business permit', category: 'BUSINESS_PERMIT', kyc: ['BUSINESS_PERMIT'], required: false, hint: 'Only if you run a business.' }),
      ];

  const crb = item({ key: 'CRB_REPORT', label: 'CRB report', category: 'CRB_REPORT', kyc: ['CRB_REPORT'] });
  const checked = Boolean(latestCrbEvidence(db, subject, owner.ownerId));
  if (checked) Object.assign(crb, { state: 'VERIFIED', note: null });
  else if (onFile(crb)) Object.assign(crb, { state: 'UPLOADED', note: 'MKASH still has to check it before it counts.' });

  return [
    pillar('statements', 'Bank / M-Pesa statements', 40, 'ANY', [
      statement('MPESA_STATEMENT', 'M-Pesa Paybill or Till statement'),
      statement('BANK_STATEMENT', 'Bank statement'),
    ]),
    pillar('financials', 'Financials & contracts', 25, 'ANY', [
      item({ key: 'MANAGEMENT_ACCOUNTS', label: 'Management accounts', category: 'MANAGEMENT_ACCOUNTS', kyc: ['MANAGEMENT_ACCOUNTS'] }),
      item({ key: 'AUDITED_FINANCIALS', label: 'Audited financial statements', category: 'AUDITED_FINANCIALS', kyc: ['AUDITED_FINANCIALS'] }),
      item({ key: 'MRR_CONTRACTS', label: 'Recurring customer contracts', category: 'MRR_CONTRACTS' }),
    ]),
    pillar('companyCompliance', company ? 'BRS CR12 & KRA Tax Compliance' : 'ID & KRA Tax Compliance', 20, 'ALL', compliance),
    { ...pillar('crb', 'CRB clearance', 10, 'ALL', [crb]), done: checked },
  ];
}

/** Whether a paper is on file, wherever it was uploaded. */
export function checklistHas(pillars: ChecklistPillar[], ...keys: string[]): boolean {
  return pillars.some((p) => p.items.some((i) => keys.includes(i.key) && onFile(i)));
}
