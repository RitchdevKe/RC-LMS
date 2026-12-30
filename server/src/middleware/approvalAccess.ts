import type { RequestHandler } from 'express';
import { LOAN_TERMS } from '../domain/loanTerms.js';
import { ApprovalError,authorizeStep,policy,reviewState } from '../domain/approvalRules.js';
import { getDb,runInTx } from '../db/index.js';
import { requireCapability, requireSubmodule } from './auth.js';
import { featureRefused } from '../domain/rbac.js';
import { evaluateApproval, clearApprovalSignatures, type ApprovalActionKey } from '../domain/approvalControls.js';

const sources = {
  batch:"SELECT prepared_by maker FROM payroll_batches WHERE id=? AND status IN ('SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')",
  cheque: "SELECT recorded_by AS maker FROM payment_receipts WHERE id=? AND channel='CHEQUE' AND clearing_status='PENDING_CLEARING'",
  credit: `SELECT (SELECT actor_user_id FROM audit_events WHERE entity_type='CREDIT_APPLICATION'
    AND entity_id=a.id AND action IN ('CREDIT_APPLICATION_SUBMITTED','APPLICATION_SUBMITTED')
    ORDER BY created_at, id LIMIT 1) AS maker FROM credit_applications a
    WHERE a.id=? AND a.status IN ('SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED')`,
  referral: `SELECT (SELECT actor_user_id FROM audit_events WHERE entity_type='REFERRAL'
    AND entity_id=r.id AND action='AFFILIATE_REFERRAL_LOGGED' ORDER BY created_at,id LIMIT 1) AS maker
    FROM affiliate_referrals r WHERE id=? AND attribution_status='PENDING'`,
  commission: `SELECT COALESCE((SELECT posted_by FROM journals WHERE source_module='AFFILIATE' AND source_event_id=c.id LIMIT 1),
    (SELECT actor_user_id FROM audit_events WHERE action='COMMISSION_ACCRUED' AND entity_id=c.id LIMIT 1)) AS maker
    FROM commission_accruals c WHERE id=? AND status='ACCRUED'`,
  kyc: "SELECT uploaded_by AS maker FROM documents WHERE id=? AND status='PENDING'",
  risk: `SELECT COALESCE((SELECT actor_user_id FROM audit_events WHERE action='RISK_DOCUMENT_UPLOADED' AND correlation_id=d.id LIMIT 1),
    uploaded_by) AS maker FROM credit_score_documents d WHERE id=? AND review_status='PENDING_REVIEW'`,
};

// Which body values count as approving (rather than returning, rejecting or holding) for each kind.
const approving: Record<keyof typeof sources, (body: Record<string, unknown>) => boolean> = {
  batch: () => false, // releasePayrollBatch refuses the preparer and the employer approver itself
  cheque: (b) => b.action === 'CLEAR',
  credit: (b) => b.decision === 'APPROVE' || b.decision === 'CONDITIONALLY_APPROVE',
  referral: (b) => b.attributionStatus === 'APPROVED',
  commission: (b) => b.status === 'APPROVED' || b.status === 'PAID',
  kyc: (b) => b.status === 'VERIFIED',
  risk: (b) => b.reviewStatus === 'VERIFIED',
};

// Settings → Approval Rules key for each inbox kind.
const controlKey: Record<keyof typeof sources, ApprovalActionKey> = {
  batch: 'PAYROLL_BATCH_RELEASE', cheque: 'CHEQUE_CLEAR', credit: 'CREDIT_DECISION', referral: 'REFERRAL_APPROVAL',
  commission: 'COMMISSION_APPROVAL', kyc: 'KYC_VERIFY', risk: 'RISK_DOC_VERIFY',
};

/**
 * Applies the configured approver count and initiator rule to an approving decision.
 * Short of the count, the signature is recorded and the request answers 202 without running the handler.
 * The final signature runs the handler; signatures clear only if it succeeds.
 */
function signOrRun(kind: keyof typeof sources, req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1], maker: string | null | undefined, next: () => void, recordId?: string) {
  const db = getDb();
  const id = recordId ?? String(req.params.docId ?? req.params.id);
  const key = controlKey[kind];
  const b = req.body || {};
  const proposal = kind==='batch' && req.path.endsWith('/disburse-mpesa') ? {rail:'MPESA_B2C',...b} : kind==='batch' && req.path.endsWith('/record-payout') ? {rail:'RECORDED',...b} : { decision: b.action ?? b.status ?? b.attributionStatus ?? b.reviewStatus ?? b.decision ?? null, invoiceId: b.invoiceId ?? null, smeId: b.smeId ?? null, ...(kind==='credit' && b.decision==='APPROVE' ? loanTerms(b) : {}) };
  const outcome = evaluateApproval(db, key, id, req.auth!, maker, proposal);
  if (outcome.kind === 'forbidden') return void res.status(403).json({ error: 'An independent checker must decide this record. ' + outcome.error });
  if (outcome.kind === 'conflict') {
    const first = kind==='credit' && db.prepare('SELECT actor_name, terms FROM approval_signatures WHERE action_key=? AND record_id=? AND terms IS NOT NULL ORDER BY signed_at, rowid').get(key, id);
    return void res.status(409).json({ error: first ? `${first.actor_name} approved these terms: ${first.terms}. Enter the same terms to approve, or decline the application.` : outcome.error });
  }
  if (outcome.kind === 'pending') {
    runInTx(db, () => {
      outcome.commit();
      if (kind==='credit' && b.decision==='APPROVE') db.prepare('UPDATE approval_signatures SET terms=? WHERE action_key=? AND record_id=? AND actor=?').run(describeTerms(b), key, id, req.auth!.userId);
    });
    return void res.status(202).json({ approvalPending: true, signed: outcome.signed, required: outcome.required, message: outcome.message });
  }
  runInTx(db, () => {
    next();
    if (res.writableEnded && res.statusCode >= 200 && res.statusCode < 300) clearApprovalSignatures(db, key, id);
  });
}

export function approvalAccess(kind: keyof typeof sources, capability: 'canEdit' | 'canApprove' | null, ...tabs: string[]): RequestHandler {
  return (req, res, proceed) => {
    const next=()=>queueGate(kind)(req,res,proceed);
    if (req.body?.approvalInbox !== true) {
      // Four eyes apply on every screen, not only in the approval inbox: the maker cannot approve their own record.
      const independent = () => {
        if (approving[kind](req.body || {})) {
          const source = getDb().prepare(sources[kind]).get(String(req.params.docId ?? req.params.id)) as { maker?: string | null } | undefined;
          if (source) return signOrRun(kind, req, res, source.maker, next);
        }
        next();
      };
      return requireSubmodule(...tabs)(req, res, () => capability ? requireCapability(capability)(req, res, independent) : independent());
    }
    return requireSubmodule('operations:approvals')(req, res, () => requireCapability('canApprove')(req, res, () => {
      if (featureRefused(req.auth!.access, 'canApprove', ...tabs)) {
        res.status(403).json({ error: 'Approving these records is switched off for you in Settings → Widgets.' });
        return;
      }
      if ((kind === 'commission' && !['APPROVED','HELD'].includes(req.body.status))
        || (kind === 'referral' && !['APPROVED','REJECTED'].includes(req.body.attributionStatus))
        || (kind === 'risk' && !['VERIFIED','FLAGGED_INTEGRITY'].includes(req.body.reviewStatus))
        || (kind === 'kyc' && !['VERIFIED','REJECTED'].includes(req.body.status))) {
        res.status(400).json({ error: 'Decision is unavailable in the approval inbox.' });
        return;
      }
      const source = getDb().prepare(sources[kind]).get(String(req.params.docId ?? req.params.id));
      if (!source) {
        res.status(409).json({ error: 'This record is no longer pending. Refresh the inbox.' });
        return;
      }
      if (!source.maker) {
        res.status(409).json({ error: 'Source maker is unavailable. Verify the originating record before approval.' });
        return;
      }
      if (approving[kind](req.body || {})) return signOrRun(kind, req, res, String(source.maker), next);
      if (source.maker === req.auth!.userId || source.maker === req.auth!.fullName) {
        res.status(403).json({ error: 'An independent checker must decide this record.' });
        return;
      }
      next();
    }));
  };
}

/** Loan terms chosen at approval. Every approver must sign the same ones. */
const loanTerms = (b: any) => ({ disburse: b.disburseImmediately !== false, loanDate: b.loanDate || null, rates: LOAN_TERMS.map((t) => b[t.field] ?? null), day: b.repaymentDay ?? null });
function describeTerms(b: any) {
  const t = loanTerms(b);
  return [t.disburse ? 'paid out on approval' : 'not paid out on approval', t.loanDate ? `starts ${t.loanDate}` : 'starts on the approval date',
    ...LOAN_TERMS.flatMap((x, i) => (t.rates[i] === null ? [] : [`${x.label.toLowerCase()} ${Number(t.rates[i]) / 100}%`])), t.day ? `repayment date ${t.day} of each month` : 'no set repayment date'].join(', ');
}

type Kind=keyof typeof sources;
const tables:Record<Kind,string>={batch:'payroll_batches',cheque:'payment_receipts',credit:'credit_applications',
  commission:'commission_accruals',referral:'affiliate_referrals',kyc:'documents',risk:'credit_score_documents'};

function proposalFor(kind:Kind,b:any){
  switch(kind){
    case 'batch':return {release:true};
    case 'cheque':return b.action==='CLEAR'?{action:'CLEAR',invoiceId:b.invoiceId||null}:null;
    case 'credit':return ['APPROVE','CONDITIONALLY_APPROVE'].includes(b.decision)?
      {decision:b.decision,rationale:b.rationale,conditions:b.conditions||[],disburseImmediately:b.disburseImmediately!==false,statementRef:b.statementRef||'',...(b.loanDate?{loanDate:b.loanDate}:{}),
        ...Object.fromEntries(LOAN_TERMS.filter(t=>b[t.field]!=null).map(t=>[t.field,b[t.field]])),...(b.repaymentDay!=null?{repaymentDay:b.repaymentDay}:{})}:null;
    case 'referral':return b.attributionStatus==='APPROVED'?{smeId:b.smeId,activationDate:b.activationDate||null}:null;
    case 'kyc':return b.status==='VERIFIED'?{status:'VERIFIED'}:null;
    case 'commission':return b.status==='APPROVED'?{status:'APPROVED'}:null;
    case 'risk':return b.reviewStatus==='VERIFIED'?{reviewStatus:'VERIFIED'}:null;
  }
}

function queueRecord(kind:Kind,id:string){
  const db=getDb();
  const row=db.prepare('SELECT * FROM '+tables[kind]+' WHERE id=?').get(id);
  const lines=kind==='batch'?db.prepare('SELECT * FROM payroll_lines WHERE batch_id=? ORDER BY id').all(id):[];
  return {row,lines};
}

// Use the same rule from the inbox and the underlying module. Existing checks run first.
export function queueGate(kind:Kind):RequestHandler{
  return (req,res,next)=>{
    const db=getDb(),current=policy(db,'QUEUE'),a=req.auth!,b=req.body||{};
    if(current.id==='default')return next();
    const id=String(req.params.docId??req.params.batchId??req.params.id);
    const proposal=kind==='batch' && req.path.endsWith('/disburse-mpesa') ? {release:true,rail:'MPESA_B2C',...b} : kind==='batch' && req.path.endsWith('/record-payout') ? {release:true,rail:'RECORDED',...b} : proposalFor(kind,b);
    if(kind==='commission'&&b.status==='PAID'&&db.prepare('SELECT status FROM commission_accruals WHERE id=?').get(id)?.status!=='APPROVED')
      return void res.status(409).json({error:'Approve this commission before attempting payment.'});
    if(!proposal)return next();
    const record=queueRecord(kind,id);
    const maker=db.prepare(sources[kind]).get(id)?.maker;
    if(!maker||!record.row||kind==='risk'&&record.row.application_id!==req.params.id)
      return void res.status(409).json({error:'This item needs a pending record with a verified maker.'});
    if(kind==='batch'&&(record.row.approved_by_sme===a.userId || record.row.approved_by_sme===a.fullName||b.simulateFailEmployeeIds||b.disbursementDateISO))
      return void res.status(403).json({error:'An independent approver and original payroll evidence are required.'});
    if(kind==='credit' && b.disburseImmediately===true && b.approvalInbox!==true)
      return void res.status(409).json({error:'Use Operations → Approvals to approve and pay out this loan.'});
    if(kind==='credit'&&(!String(b.rationale||'').trim()||typeof b.disburseImmediately!=='boolean'))
      return void res.status(400).json({error:'Give a rationale and choose whether to disburse.'});
    if(kind==='referral'&&(!b.smeId||!db.prepare('SELECT 1 FROM smes WHERE id=?').get(String(b.smeId))))
      return void res.status(400).json({error:'Select the employer for this referral.'});
    const prior=db.prepare('SELECT proposal,fingerprint FROM approval_votes WHERE policy_id=? AND kind=? AND source=? ORDER BY rowid DESC LIMIT 1')
      .get(current.id,kind,id);
    if(prior&&prior.proposal!==JSON.stringify(proposal)&&reviewState(db,'QUEUE',kind,id,record,JSON.parse(String(prior.proposal))).fingerprint===prior.fingerprint)
      return void res.status(409).json({error:'The proposal differs from the signed version. Review the pending proposal in Operations.'});
    try{
      const vote=authorizeStep(db,a,'QUEUE',kind,id,String(maker),record,proposal);
      if(!vote.final){
        runInTx(db,vote.commit);
        return void res.status(202).json({approvalPending:true,message:vote.message});
      }
      // These route handlers are synchronous. A failed settlement or validation must never consume a final signature.
      runInTx(db,()=>{
        next();
        if(res.writableEnded&&res.statusCode>=200&&res.statusCode<300)vote.commit();
      });
    }catch(e){
      if(e instanceof ApprovalError)return void res.status(403).json({error:e.message});
      throw e;
    }
  };
}

export function queueProgress(groups:Record<Kind,any[]>){
  const db=getDb(),current=policy(db,'QUEUE');
  if(current.id==='default')return [];
  const result=[];
  const query=db.prepare('SELECT proposal FROM approval_votes WHERE policy_id=? AND kind=? AND source=? ORDER BY rowid DESC LIMIT 1');
  for(const kind of Object.keys(groups) as Kind[])for(const item of groups[kind]){
    const saved=query.get(current.id,kind,item.id);
    if(!saved)continue;
    const proposal=JSON.parse(String(saved.proposal));
    const {votes,next,steps}=reviewState(db,'QUEUE',kind,item.id,queueRecord(kind,item.id),proposal,current);
    if(votes.length&&votes.length<steps.length)result.push({id:item.id,kind,proposal,votes,next,total:steps.length,
      label:item.batch_no||item.application_no||item.receipt_no||item.title||item.id});
  }
  return result;
}

/** Approver count for routes that do their own four-eyes checks (payroll batch release). */
export function approvalCount(kind: keyof typeof sources): RequestHandler {
  return (req, res, next) => {
    if (req.body?.exceptionRetry === true) return next();
    const source = getDb().prepare(sources[kind]).get(String(req.params.batchId ?? req.params.docId ?? req.params.id)) as { maker?: string | null } | undefined;
    if (!source) return next();
    signOrRun(kind, req, res, source.maker, next, String(req.params.batchId ?? req.params.id));
  };
}
