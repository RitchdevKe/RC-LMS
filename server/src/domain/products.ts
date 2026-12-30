import type { DatabaseSync } from 'node:sqlite';
import { kesToCents } from './money.js';

type Row = Record<string, any>;
type Terms = Partial<Record<'feeBps' | 'accessFeeBps' | 'maintenanceFeeBps' | 'interestRateBps' | 'minAmountKes' | 'maxAmountKes', number>>;
export interface ProductChanges extends Terms {
  action?: 'CREATE' | 'DELETE';
  status?: 'ACTIVE' | 'PAUSED';
  name?: string;
  structure?: string;
  isDefault?: boolean;
  code?: string;
  family?: string;
}

/** Companies may apply for any amount, so these loan types have a maximum but no minimum. */
export const NO_MINIMUM = new Set(['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE']);

/** Newest-first order that always puts the standard product of a loan type on top. */
export const STANDARD_FIRST = 'is_default DESC, version DESC, id';

// The loan type decides accounting and repayment rules, so a product can only offer what its type supports.
export const FAMILY_RULES: Record<string, { audience: string; structures: string[]; rules: Row }> = {
  SALARY_ADVANCE: { audience: 'SME Employees (Pre-Approved Roster)', structures: ['ADVANCE'],
    rules: { capRule: 'FIXED_NET_PAY_BANDS', windowDays: [15, 20], obligor: 'EMPLOYER', autoApprove: true } },
  PAYROLL_FINANCING: { audience: 'SMEs & Employers', structures: ['REVOLVING'],
    rules: { maturityRule: 'EARLIEST_OF_30D_24TH_NEXT_PAYROLL', manualRepaymentOnly: true, statutoryCalc: false } },
  WORKING_CAPITAL: { audience: 'SMEs, ISPs & Telecom Operators', structures: ['TERM', 'REVOLVING', 'TERM_OR_REVOLVING'],
    rules: { supportsDrrMrrArr: true, arrCoverageCeilingPct: 70 } },
  DIGITAL_INFRASTRUCTURE: { audience: 'ISPs, Data Centres & Telecom Operators', structures: ['TERM', 'REVOLVING', 'TERM_OR_REVOLVING'], rules: {} },
  INDIVIDUAL_LOAN: { audience: 'INDIVIDUAL', structures: ['TERM'], rules: { months: [1, 2, 3], interest: 'UPFRONT' } },
};

export function familyProduct(db: DatabaseSync, family: string): Row | undefined {
  return db.prepare(`SELECT * FROM products WHERE family=? ORDER BY ${STANDARD_FIRST} LIMIT 1`).get(family) as Row | undefined;
}

export function applicationProduct(db: DatabaseSync, app: { product_id?: string | null; product_family: string }): Row | undefined {
  const own = app.product_id ? db.prepare('SELECT * FROM products WHERE id=?').get(app.product_id) as Row | undefined : undefined;
  return own ?? familyProduct(db, app.product_family);
}

/** Loans ever booked on the product, settled ones included: their history still refers to it. */
export function productLoanCount(db: DatabaseSync, product: Row): number {
  const count = (sql: string, value: string) => Number(db.prepare(sql).get(value)!.n);
  const facilities = count('SELECT count(*) n FROM facilities WHERE product_id=?', product.id);
  // Only one salary advance product can exist, so every advance belongs to it.
  return facilities + (product.family === 'SALARY_ADVANCE'
    ? count("SELECT count(*) n FROM salary_advances WHERE status<>'FAILED' AND 'SALARY_ADVANCE'=?", product.family) : 0);
}

/** Why the product cannot be deleted, or null when nothing is attached to it. */
export function deleteBlocker(db: DatabaseSync, product: Row): string | null {
  const loans = productLoanCount(db, product);
  if (loans) return `${product.name} has ${loans} loan${loans === 1 ? '' : 's'} attached and cannot be deleted. Pause it instead.`;
  const open = Number(db.prepare(`SELECT count(*) n FROM credit_applications WHERE product_id=?
    AND status NOT IN ('DECLINED')`).get(product.id)!.n);
  if (open) return `${product.name} has ${open} open application${open === 1 ? '' : 's'}. Decide ${open === 1 ? 'it' : 'them'} before deleting the product.`;
  if (db.prepare("SELECT 1 FROM employer_limit_requests WHERE product_id=? AND status='PENDING'").get(product.id))
    return `${product.name} has a credit limit request waiting for approval.`;
  return null;
}

/** Checks a new or edited product's terms. `current` is the product being edited. */
export function termsError(family: string, c: ProductChanges, current?: Row): string | null {
  for (const key of ['feeBps', 'accessFeeBps', 'maintenanceFeeBps', 'interestRateBps'] as const) {
    const v = c[key];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10000)) return `${key} must be between 0 and 10000 bps`;
    if (v !== undefined && c.action === 'CREATE' && !Number.isInteger(v)) return `${key} must be a whole number of bps`;
  }
  for (const key of ['minAmountKes', 'maxAmountKes'] as const) {
    const v = c[key];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) return `${key} must be a positive number`;
  }
  if (c.status !== undefined && !['ACTIVE', 'PAUSED'].includes(c.status)) return "status must be 'ACTIVE' or 'PAUSED'";
  if (c.isDefault !== undefined && typeof c.isDefault !== 'boolean') return 'isDefault must be true or false';
  if (c.name !== undefined && (typeof c.name !== 'string' || !c.name.trim() || c.name.trim().length > 80)) return 'Give the product a name of up to 80 characters.';
  if (c.structure !== undefined && !FAMILY_RULES[family]?.structures.includes(c.structure)) return 'This loan type does not support that repayment structure.';
  if (family === 'INDIVIDUAL_LOAN' && ((c.interestRateBps !== undefined && (!Number.isInteger(c.interestRateBps) || c.interestRateBps * 3 >= 10000)) ||
      c.feeBps || c.accessFeeBps || c.maintenanceFeeBps))
    return 'Individual Loans use monthly interest only. Three months must leave a positive payout.';
  const min = c.minAmountKes !== undefined ? kesToCents(c.minAmountKes) : Number(current?.min_amount_cents ?? 0);
  const max = c.maxAmountKes !== undefined ? kesToCents(c.maxAmountKes) : Number(current?.max_amount_cents ?? 0);
  return !NO_MINIMUM.has(family) && min > max ? 'Minimum amount cannot exceed maximum amount' : null;
}

/** A new product's own checks, repeated when it is approved because another product may have been added meanwhile. */
export function createError(db: DatabaseSync, c: ProductChanges): string | null {
  if (!c.family || !Object.hasOwn(FAMILY_RULES, c.family)) return 'Choose a loan type.';
  if (typeof c.code !== 'string' || !/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(c.code)) return 'Product code must be 2 to 20 capital letters, numbers or dashes.';
  if (c.name === undefined || c.structure === undefined || c.interestRateBps === undefined || (c.minAmountKes === undefined && !NO_MINIMUM.has(c.family)) || c.maxAmountKes === undefined)
    return 'Name, repayment structure, interest rate and limits are required.';
  if (c.family === 'DIGITAL_INFRASTRUCTURE') return 'Digital infrastructure is closed to new applications. Register a Working Capital product instead.';
  const issue = termsError(c.family, c);
  if (issue) return issue;
  if (db.prepare('SELECT 1 FROM products WHERE code=?').get(c.code)) return `Product code ${c.code} is already in use.`;
  if (c.family === 'SALARY_ADVANCE' && familyProduct(db, c.family))
    return 'Salary advances use one product for every employer. Edit the existing one instead.';
  return null;
}

export function makeStandard(db: DatabaseSync, id: string, family: string) {
  db.prepare('UPDATE products SET is_default=0 WHERE family=? AND is_default=1').run(family);
  db.prepare('UPDATE products SET is_default=1 WHERE id=?').run(id);
}

/** Links applications and loans to their exact product and keeps one standard product per loan type. */
export function installProductLinks(db: DatabaseSync) {
  const add = (table: string, column: string, type: string) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  add('products', 'is_default', 'INTEGER NOT NULL DEFAULT 0');
  add('credit_applications', 'product_id', 'TEXT');
  add('facilities', 'product_id', 'TEXT');
  const standard = (family: string) => `(SELECT id FROM products WHERE family=${family} ORDER BY ${STANDARD_FIRST} LIMIT 1)`;
  db.exec(`
    UPDATE products SET is_default=1 WHERE id IN (
      SELECT (SELECT v.id FROM products v WHERE v.family=f.family ORDER BY v.version DESC,v.id LIMIT 1)
      FROM (SELECT family FROM products GROUP BY family HAVING MAX(is_default)=0) f);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_standard_product ON products(family) WHERE is_default=1;
    CREATE TRIGGER IF NOT EXISTS first_product_is_standard AFTER INSERT ON products
      WHEN NOT EXISTS (SELECT 1 FROM products WHERE family=NEW.family AND is_default=1)
      BEGIN UPDATE products SET is_default=1 WHERE id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS replace_deleted_standard AFTER DELETE ON products WHEN OLD.is_default=1
      BEGIN UPDATE products SET is_default=1 WHERE id=(SELECT id FROM products WHERE family=OLD.family
        ORDER BY status='ACTIVE' DESC, version DESC, id LIMIT 1); END;
    UPDATE credit_applications SET product_id=COALESCE(
      (SELECT product_id FROM application_submission_sources s WHERE s.application_id=credit_applications.id),
      ${standard('credit_applications.product_family')}) WHERE product_id IS NULL;
    UPDATE facilities SET product_id=COALESCE(
      (SELECT product_id FROM credit_applications a WHERE a.id=facilities.application_id),
      ${standard('facilities.product_family')}) WHERE product_id IS NULL;
    CREATE TRIGGER IF NOT EXISTS facility_product AFTER INSERT ON facilities WHEN NEW.product_id IS NULL
      BEGIN UPDATE facilities SET product_id=COALESCE((SELECT product_id FROM credit_applications a WHERE a.id=NEW.application_id),
        ${standard('NEW.product_family')}) WHERE id=NEW.id; END;`);
}
