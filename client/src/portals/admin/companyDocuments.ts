import { apiFetch } from '../../api/client';

/** Company papers, using the same types as the SME and Payroll portals. The first three are needed to approve a company. */
export const COMPANY_DOCUMENTS: Record<string, string> = {
  BUSINESS_CERTIFICATE: 'Company registration certificate',
  CR12_OWNERSHIP: 'CR12 (issued in the last 6 months)',
  OWNER_ID: 'Owner ID',
  KRA_PIN: 'Company KRA PIN certificate',
  KRA_TAX_COMPLIANCE: 'KRA tax compliance certificate',
  BUSINESS_PERMIT: 'Business permit',
  ISP_LICENCE: 'CA or sector licence',
  BOARD_RESOLUTION: 'Board resolution',
  EMPLOYER_MANDATE: 'Signed employer mandate',
  AUDITED_FINANCIALS: 'Audited financial statements',
  BANK_STATEMENT: 'Bank statement',
  MPESA_STATEMENT: 'M-Pesa statement',
  OTHER: 'Other company document',
};
export const REQUIRED_DOCUMENTS = ['BUSINESS_CERTIFICATE', 'CR12_OWNERSHIP', 'OWNER_ID'];
export const DOCUMENT_FILES = '.pdf,.doc,.docx,.jpg,.jpeg,.png';

export type CompanyDocument = { kind: string; file?: File; issued?: string; expiry?: string; title?: string };

export const nairobiToday = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Nairobi' });

/** A CR12 is accepted for six months from its issue date. */
export function cr12Expiry(issued: string): string {
  const d = new Date(issued);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 6);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString().slice(0, 10);
}

/** Why this document cannot be sent yet, or null when it is ready. */
export function documentError(doc: CompanyDocument): string | null {
  const name = COMPANY_DOCUMENTS[doc.kind];
  const today = nairobiToday();
  if (!doc.file) return `Choose a file for ${name}.`;
  if (!doc.file.size || doc.file.size > 8388608 || !/\.(pdf|docx?|jpe?g|png)$/i.test(doc.file.name))
    return `${name}: choose a PDF, Word, JPG or PNG file up to 8 MB.`;
  if (doc.kind === 'CR12_OWNERSHIP') {
    if (!doc.issued || doc.issued > today) return 'Enter the date the CR12 was issued.';
    if (cr12Expiry(doc.issued) < today) return 'The CR12 must have been issued in the last six months.';
  } else if (doc.expiry && doc.expiry < today) return `${name} has expired. Upload a current one.`;
  if (doc.kind === 'OTHER' && !doc.title?.trim()) return 'Give the other document a name.';
  return null;
}

export async function uploadCompanyDocument(smeId: string, doc: CompanyDocument): Promise<void> {
  const problem = documentError(doc);
  if (problem) throw new Error(problem);
  const contentBase64 = await new Promise<string>((ok, fail) => {
    const reader = new FileReader();
    reader.onerror = () => fail(new Error('Could not read ' + doc.file!.name + '.'));
    reader.onload = () => ok(String(reader.result).split(',')[1]);
    reader.readAsDataURL(doc.file!);
  });
  const cr12 = doc.kind === 'CR12_OWNERSHIP';
  await apiFetch('/crm/kyc/documents', {
    method: 'POST',
    body: JSON.stringify({
      subjectType: 'SME', subjectId: smeId, docType: doc.kind, fileName: doc.file!.name, contentBase64,
      title: doc.title?.trim() || (cr12 ? 'CR12 · issued ' + doc.issued : COMPANY_DOCUMENTS[doc.kind]),
      expiryDate: cr12 ? cr12Expiry(doc.issued!) : doc.expiry || undefined,
    }),
  });
}
