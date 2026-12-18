import type { RequestHandler } from 'express';
import { ApprovalError,authorizeStep,policy,reviewState } from '../domain/approvalRules.js';
import { getDb,runInTx } from '../db/index.js';
import { requireCapability, requireSubmodule } from './auth.js';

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

export function approvalAccess(kind: keyof typeof sources, capability: 'canEdit' | 'canApprove' | null, ...tabs: string[]): RequestHandler {
  return (req, res, proceed) => {
    const next=()=>queueGate(kind)(req,res,proceed);
    if (req.body?.approvalInbox !== true) {
      return requireSubmodule(...tabs)(req, res, () => capability ? requireCapability(capability)(req, res, next) : next());
    }
    return requireSubmodule('operations:approvals')(req, res, () => requireCapability('canApprove')(req, res, () => {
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
      if (source.maker === req.auth!.userId || source.maker === req.auth!.fullName) {
        res.status(403).json({ error: 'An independent checker must decide this record.' });
        return;
      }
      next();
    }));
  };
}

type Kind=keyof typeof sources;
const tables:Record<Kind,string>={batch:'payroll_batches',cheque:'payment_receipts',credit:'credit_applications',
  commission:'commission_accruals',referral:'affiliate_referrals',kyc:'documents',risk:'credit_score_documents'};

function proposalFor(kind:Kind,b:any){
  switch(kind){
    case 'batch':return {release:true};
    case 'cheque':return b.action==='CLEAR'?{action:'CLEAR',invoiceId:b.invoiceId||null}:null;
    case 'credit':return ['APPROVE','CONDITIONALLY_APPROVE'].includes(b.decision)?
      {decision:b.decision,rationale:b.rationale,conditions:b.conditions||[],disburseImmediately:b.disburseImmediately!==false,statementRef:b.statementRef||''}:null;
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
    const proposal=proposalFor(kind,b);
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
      return void res.status(409).json({error:'Use the Operations inbox and matching statement evidence for immediate disbursement.'});
    if(kind==='credit'&&(!String(b.rationale||'').trim()||typeof b.disburseImmediately!=='boolean'||
      (b.disburseImmediately&&!String(b.statementRef||'').trim())))
      return void res.status(400).json({error:'Give a rationale and choose whether to disburse. Immediate payment requires a bank statement reference.'});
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
