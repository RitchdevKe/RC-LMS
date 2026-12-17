import { staffSetup } from './staffSetup.js';
import { resolveDarajaConfig } from '../domain/mpesaStk.js';
import { tililUssd } from './tililUssd.js';
import { Router } from 'express';
import { getDb } from '../db/index.js';
import { authRouter } from './auth.js';
import { dashboardRouter } from './dashboard.js';
import { crmRouter } from './crm.js';
import { creditRouter } from './credit.js';
import { smeRouter } from './sme.js';
import { employeeRouter } from './employee.js';
import { affiliateRouter } from './affiliate.js';
import { financeRouter } from './finance.js';
import { operationsRouter } from './operations.js';
import { clientSmartRouter } from './clientSmart.js';
import { clientTeamRouter } from './clientTeam.js';
import { mpesaRouter } from './mpesa.js';

export const apiRouter = Router();

apiRouter.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'ritch-capital-api', timezone: 'Africa/Nairobi', currency: 'KES' });
});

/**
 * Public read-only invoice lookup by cryptographic share_token
 * Enables shared Email / WhatsApp / SMS / direct invoice links to render a branded MKASH statement.
 */
apiRouter.get('/public/invoices/:token', (req, res) => {
  const token = String(req.params.token || '').trim();
  if (!token) {
    res.status(400).json({ error: 'Invalid invoice share token' });
    return;
  }
  const db = getDb();
  const inv = db
    .prepare(
      `SELECT i.id, i.invoice_no, i.facility_id, f.facility_no, i.obligor_name, i.product_family,
              i.billing_period, i.issue_date, i.due_date, i.principal_due_cents, i.interest_due_cents,
              i.processing_fee_cents, i.access_fee_cents, i.maintenance_fee_cents,
              i.total_amount_cents, i.paid_amount_cents, i.status, i.notes,
              i.recipient_email, i.recipient_phone, i.line_items_json, i.share_token
       FROM invoices i
       LEFT JOIN facilities f ON f.id = i.facility_id
       WHERE i.share_token = ? AND i.status NOT IN ('DRAFT', 'VOID')`
    )
    .get(token) as any;

  if (!inv) {
    res.status(404).json({ error: 'Shared invoice link not found, unpublished, voided, or expired.' });
    return;
  }

  res.json({
    invoice: {
      ...inv,
      line_items: inv.line_items_json ? JSON.parse(inv.line_items_json) : [],
    },
    paymentInstructions: {
      companyName: 'MKASH Limited',
      mpesaPaybill: resolveDarajaConfig(db).shortcode,
      mpesaAccount: inv.invoice_no,
      bankName: 'KCB Bank Kenya',
      bankAccountName: 'MKASH Settlement Account',
      bankAccountNumber: '1102998811',
      bankBranch: 'Upper Hill, Nairobi',
      swiftCode: 'KCBLKENX',
    },
  });
});

apiRouter.get('/ussd/tilil', tililUssd);
apiRouter.use('/staff-setup', staffSetup);
apiRouter.use('/auth', authRouter);
apiRouter.use('/dashboard', dashboardRouter);
apiRouter.use('/crm', crmRouter);
apiRouter.use('/credit', creditRouter);
apiRouter.use('/sme', smeRouter);
apiRouter.use('/employee', employeeRouter);
apiRouter.use('/affiliate', affiliateRouter);
apiRouter.use('/finance', financeRouter);
apiRouter.use('/operations', operationsRouter);
apiRouter.use('/client-smart', clientSmartRouter);
apiRouter.use('/client-team', clientTeamRouter);
apiRouter.use('/mpesa', mpesaRouter);
