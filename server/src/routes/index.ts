import { employerLimits } from './employerLimits.js';
import { registerFinancing } from './financeRegistration.js';
import { staffSetup } from './staffSetup.js';
import { passwordSetupRouter } from './passwordSetup.js';
import { resolveDarajaConfig } from '../domain/mpesaStk.js';
import { tililUssd } from './tililUssd.js';
import { approvalRules } from './approvalRules.js';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { portalHost } from '../domain/loginMfa.js';
import { nowNairobiISO } from '../domain/money.js';
import { invitationDigest } from '../domain/staffRegistration.js';
import { policies,acceptance,recordConsent } from '../domain/emailLinks.js';
import { getDb,runInTx } from '../db/index.js';
import { authRouter, clientIp } from './auth.js';
import { enquiriesRouter, registerCompany, REGISTRATION_POLICY_VERSION } from './enquiries.js';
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
import { facilityRequestsRouter } from './facilityRequests.js';
import { mpesaRouter, paybillRouter } from './mpesa.js';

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
      `SELECT i.invoice_no, (SELECT account_no FROM invoice_payment_accounts WHERE id=i.id) loan_account, f.facility_no, i.obligor_name, i.product_family,
              i.billing_period, i.issue_date, i.due_date, i.principal_due_cents, i.interest_due_cents,
              i.processing_fee_cents, i.access_fee_cents, i.maintenance_fee_cents,
              i.total_amount_cents, i.paid_amount_cents, i.status, i.notes,
              i.recipient_email, i.recipient_phone, i.line_items_json
       FROM invoices i
       LEFT JOIN facilities f ON f.id = i.facility_id
       WHERE i.share_token = ? AND i.status NOT IN ('DRAFT', 'VOID')`
    )
    .get(token) as any;

  if (!inv) {
    res.status(404).json({ error: 'Shared invoice link not found, unpublished, voided, or expired.' });
    return;
  }

  // Anyone holding the link sees this, so return only what the page shows and keep it out of shared caches.
  const { line_items_json: _items, ...publicFields } = inv;
  res.set('Cache-Control', 'private, no-store').json({
    invoice: {
      ...publicFields,
      line_items: inv.line_items_json ? JSON.parse(inv.line_items_json) : [],
    },
    paymentInstructions: {
      companyName: 'MKASH Limited',
      mpesaPaybill: resolveDarajaConfig(db).shortcode,
      mpesaAccount: inv.loan_account,
      bankName: 'KCB Bank Kenya',
      bankAccountName: 'MKASH Settlement Account',
      bankAccountNumber: '1102998811',
      bankBranch: 'Upper Hill, Nairobi',
      swiftCode: 'KCBLKENX',
    },
  });
});

apiRouter.post('/public/finance-registration',registerFinancing);
apiRouter.get('/public/register',(_req,res)=>{res.json({version:REGISTRATION_POLICY_VERSION});});
apiRouter.post('/public/register',registerCompany(clientIp));
apiRouter.get('/public/policies',(_req,res)=>{res.set('Cache-Control','no-store').json({documents:policies()});});
const consentError={error:'Review and accept the current Terms and Conditions and Data Policy.'};
apiRouter.post('/public/email-invoice',(req,res)=>{
  const db=getDb(),doc=acceptance(req.body);
  if(!doc)return void res.status(400).json(consentError);
  const token=req.body.token;
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))return void res.sendStatus(404);
  const row=db.prepare(`SELECT i.id,i.share_token,l.share_digest FROM invoice_email_links l JOIN invoices i ON i.id=l.invoice_id
    WHERE l.token_hash=? AND i.status NOT IN ('VOID','DRAFT')`).get(invitationDigest(token));
  if(!row?.share_token||invitationDigest(String(row.share_token))!==row.share_digest)
    return void res.status(410).json({error:'This invoice link is no longer available.'});
  recordConsent(db,'GUEST','INVOICE',String(row.id),doc);
  res.set('Cache-Control','no-store').json({invoice:row.share_token});
});

apiRouter.post('/email-links/accept',requireAuth,(req,res)=>{
  const a=req.auth!, db=getDb(),doc=acceptance(req.body);
  if(!doc)return void res.status(400).json(consentError);
  if(a.isPreview||a.profileUserId||!['SME','CLIENT'].includes(a.portal)||portalHost(req)!==a.portal)
    return void res.status(403).json({error:'Sign in with the account that received the email.'});
  if(req.body.reminder===true && a.portal==='SME'&&a.smeId){
    recordConsent(db,a.userId,'PAYROLL_REMINDER',a.smeId,doc);
    return void res.json({nav:'sme:roster-upload'});
  }
  const token=req.body.token;
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))return void res.status(400).json({error:'Reopen your link from your email.'});
  const nav=runInTx(db,()=>{
    const row=db.prepare(`SELECT i.id,i.purpose FROM financing_invitations i JOIN users u ON u.id=i.user_id AND u.portal=i.portal
      AND u.status='ACTIVE' AND lower(u.email)=i.email WHERE i.user_id=? AND i.portal=? AND i.owner_id=? AND i.token_hash=?
      AND i.expires_ms>? AND i.accepted_at IS NULL AND i.delivery_id IS NOT NULL
      AND ((i.portal='CLIENT' AND i.owner_id=u.individual_id AND i.purpose='WORKING_CAPITAL'
        AND EXISTS(SELECT 1 FROM individual_customers WHERE id=i.owner_id AND status='ACTIVE' AND kyc_status='VERIFIED'))
        OR (i.portal='SME' AND i.owner_id=u.sme_id AND u.role IN ('PRIMARY_OWNER','DIRECTOR','PAYROLL_APPROVER')
        AND EXISTS(SELECT 1 FROM smes WHERE id=i.owner_id AND status IN ('ACTIVE','ONBOARDING'))
        AND EXISTS(SELECT 1 FROM directors_signatories WHERE id=i.caller_source AND sme_id=i.owner_id AND status='ACTIVE' AND verified=1)))`)
      .get(a.userId,a.portal,a.portal==='SME'?a.smeId:a.individualId,invitationDigest(token),Date.now());
    if(!row)return;
    db.prepare('UPDATE financing_invitations SET accepted_at=?,token_hash=NULL WHERE id=?').run(nowNairobiISO(),row.id);
    recordConsent(db,a.userId,String(row.purpose),String(row.id),doc);
    return row.purpose==='PAYROLL'?'sme:kyb':a.portal==='SME'?'sme:apply':'client:apply';
  });
  if(!nav)return void res.status(410).json({error:'Use the newest link with the registered account. Links expire after 24 hours or one use.'});
  res.json({nav});
});

apiRouter.get('/ussd/tilil', tililUssd);
apiRouter.use('/staff-setup', staffSetup);
apiRouter.use('/password-setup', passwordSetupRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/dashboard', dashboardRouter);
apiRouter.use('/employer-limits', employerLimits);
apiRouter.use('/enquiries', enquiriesRouter);
apiRouter.use('/crm', crmRouter);
apiRouter.use('/credit', creditRouter);
apiRouter.use('/sme', smeRouter);
apiRouter.use('/employee', employeeRouter);
apiRouter.use('/affiliate', affiliateRouter);
apiRouter.use('/finance', financeRouter);
apiRouter.use('/approval-rules',approvalRules);
apiRouter.use('/operations', operationsRouter);
apiRouter.use('/client-smart', clientSmartRouter);
apiRouter.use('/client-team', clientTeamRouter);
apiRouter.use('/facility-requests', facilityRequestsRouter);
apiRouter.use('/paybill', paybillRouter);
apiRouter.use('/mpesa', mpesaRouter);
