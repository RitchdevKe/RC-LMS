import { bankSlip } from '../domain/bankSlip.js';
import { Router,type Request,type Response,type RequestHandler } from 'express';
import { getDb,newId,runInTx } from '../db/index.js';
import { nowNairobiISO } from '../domain/money.js';
import { capabilityIn,hasCapability,isSubmoduleAllowed } from '../domain/rbac.js';
import { REPAYMENT_TABS } from '../domain/approvalTasks.js';
import type { AuthContext } from '../middleware/auth.js';

type Kind='LOAN'|'ADVANCES'|'INVOICE'|'PROMISE';
type Summary={
  reference:string;channel:string;amount:number;borrowerId:string;borrower:string;family:string;
  date:string;items:{ref:string;name:string;amount:number;balance:number}[];
  slip?:{ext:string;bytes:number;sha256:string};
  instalment?:{clears?:boolean;expected:number;interest:number;principal:number};
  statement?:string;invoice?:string;drawdown?:string;promise?:string;
};
type Stored={id:string;kind:Kind;record_id:string;reference:string;channel:string;family:string;maker:string;summary_json:string;payload_json:string;status:string};
type Action=(req:Request,res:Response,hold:(summary:Summary)=>boolean,review?:string)=>void;
const actions=new Map<Kind|'C2B',Action>();
const tabs=REPAYMENT_TABS;
function visible(a:AuthContext,family:string){
  return isSubmoduleAllowed(a.access,'payments:inbound','loans:register',tabs[family]||'loans:register');
}
function approves(a:AuthContext,family:string){
  return capabilityIn(a.access,'canApprove','payments:inbound','loans:register',tabs[family]||'loans:register');
}
function audit(a:AuthContext,id:string,action:string,summary:Summary,note:string){
  getDb().prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
    VALUES(?,?,?,?,'ADMIN',?,?,'MANUAL_REPAYMENT',?,?,?,?)`).run(newId('aud'),summary.reference,a.userId,a.role,summary.family==='INDIVIDUAL_LOAN'?null:summary.borrowerId,
    'REPAYMENT_'+action,id,JSON.stringify(summary),note,nowNairobiISO());
}

// The checkpoint runs after validation but before writing receipts, balances or journals.
// Only the decision route can resume an action, using the stored request, never a client approval flag.
export function manualPayment(kind:Kind,action:Action,source?:'C2B'):RequestHandler{
  actions.set(source||kind,action);
  return (req,res)=>{
    const a=req.auth!;
    if(a.isPreview)return void res.status(403).json({error:'Preview cannot submit repayments.'});
    action(req,res,summary=>{
      const db=getDb();
      const id=runInTx(db,()=>{
        if(db.prepare("SELECT id FROM manual_repayments WHERE reference=? AND channel=? AND status IN ('PENDING','APPROVED')").get(summary.reference,summary.channel)){
          return;
        }
        const id=newId('repay');
        db.prepare(`INSERT INTO manual_repayments(id,kind,record_id,reference,channel,amount_cents,borrower_id,family,summary_json,payload_json,maker,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,kind,source?source+':'+req.params.id:String(req.params.id||''),summary.reference,summary.channel,summary.amount,summary.borrowerId,summary.family,
          JSON.stringify(summary),JSON.stringify(req.body),a.userId,nowNairobiISO());
        audit(a,id,'SUBMITTED',summary,'Awaiting independent approval');
        return id;
      });
      if(id)res.status(202).json({pendingApproval:true,id,message:'Submitted for approval. A different staff member must approve before balances change.'});
      else res.status(409).json({error:'This payment is already pending or approved. Check repayment history.'});
      return true;
    });
  };
}

export const repaymentReview=Router();
repaymentReview.get('/:id/slip',(req,res)=>{
  const a=req.auth!;
  if(a.isPreview || !hasCapability(a.access,'canView'))return void res.sendStatus(403);
  const row=getDb().prepare("SELECT * FROM manual_repayments WHERE id=? AND kind IN ('ADVANCES','LOAN') AND channel='BANK_TRANSFER'").get(req.params.id) as Stored|undefined;
  if(!row || !visible(a,row.family) || (a.userId!==row.maker&&!approves(a,row.family)))return void res.sendStatus(403);
  const slip=bankSlip(JSON.parse(row.payload_json).bankSlip);
  if(!slip||slip.meta.sha256!==JSON.parse(row.summary_json).slip?.sha256)return void res.sendStatus(404);
  res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Type':'application/octet-stream',
    'Content-Disposition':'attachment; filename="bank-slip.'+slip.meta.ext+'"'}).send(slip.data);
});
repaymentReview.get('/',(req,res)=>{
  const a=req.auth!;
  if(!hasCapability(a.access,'canView'))return void res.sendStatus(403);
  const rows=getDb().prepare(`SELECT p.id,p.family,p.summary_json,p.status,p.maker,p.created_at,p.decided_at,p.note,
    u.full_name submitted_by,c.full_name decided_by FROM manual_repayments p JOIN users u ON u.id=p.maker
    LEFT JOIN users c ON c.id=p.checker ORDER BY p.status='PENDING' DESC,p.rowid DESC`).all();
  const db=getDb();
  const canSee=Object.values(tabs).some(t=>isSubmoduleAllowed(a.access,t,'payments:inbound'));
  if(!canSee)return void res.sendStatus(403);
  const companies=db.prepare(`SELECT (SELECT salary_account FROM employer_loan_accounts WHERE sme_id=s.id) salary_account,(SELECT payroll_account FROM employer_loan_accounts WHERE sme_id=s.id) payroll_account,s.id,s.legal_name,s.trading_name,s.county,s.registration_number,s.kyb_status,
    s.risk_grade,s.salary_advance_enabled,s.payroll_financing_enabled,s.next_payroll_date,s.relationship_manager,
    (SELECT count(*) FROM sme_employees e WHERE e.sme_id=s.id AND e.status='ACTIVE') AS staff
    FROM smes s ORDER BY s.legal_name`).all();
  const statements=!a.isPreview&&capabilityIn(a.access,'canPay','payments:inbound',...Object.values(tabs))?db.prepare(`SELECT r.id,r.counterparty,r.channel,r.statement_ref,r.amount_cents,r.value_date
    FROM reconciliation_entries r WHERE r.direction='INBOUND' AND r.channel IN ('MPESA','BANK_TRANSFER','CHEQUE') AND r.match_status='UNMATCHED'
      AND r.matched_entity_id IS NULL AND NOT EXISTS(SELECT 1 FROM manual_repayments p WHERE p.reference=r.statement_ref COLLATE NOCASE AND p.channel=r.channel AND p.status='PENDING')
      ORDER BY r.value_date DESC`).all():[];
  const facilities=db.prepare('SELECT id,obligor_id,obligor_name,product_family FROM facilities').all()
    .filter(f=>visible(a,String(f.product_family)));
  const ids=new Set(facilities.map(f=>f.id));
  const owners=new Set(facilities.map(f=>f.obligor_id));
  if(visible(a,'SALARY_ADVANCE'))for(const row of db.prepare('SELECT DISTINCT sme_id FROM salary_advances').all())owners.add(row.sme_id);
  const scoped=companies.filter(c=>owners.has(c.id)||(visible(a,'SALARY_ADVANCE')&&c.salary_advance_enabled)||(visible(a,'PAYROLL_FINANCING')&&c.payroll_financing_enabled));
  const names=new Set([...scoped.flatMap(c=>[c.legal_name,c.trading_name]),...facilities.map(f=>f.obligor_name)]
    .filter(Boolean).map(v=>String(v).trim().toLowerCase()));
  const invoices=db.prepare(`SELECT id,facility_id,invoice_no,total_amount_cents,paid_amount_cents FROM invoices WHERE facility_id IS NOT NULL AND status IN ('ISSUED','PARTIALLY_PAID','OVERDUE')`).all().filter(i=>ids.has(i.facility_id));
  const revisable= !a.isPreview && visible(a,'SALARY_ADVANCE') && capabilityIn(a.access,'canEdit','payroll:batches')
    ? db.prepare(`SELECT b.batch_no FROM payroll_batches b WHERE b.status='PREPARED' AND b.locked_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM manual_repayments p JOIN json_each(p.summary_json,'$.revisions') c
         WHERE p.status='PENDING' AND p.borrower_id=b.sme_id AND json_extract(c.value,'$.batch')=b.batch_no)`).all().map(b=>b.batch_no):[];
  res.json({revisable,companies:scoped,statements:statements.filter(s=>names.has(String(s.counterparty).trim().toLowerCase())),invoices,requests:rows.filter(r=>visible(a,String(r.family))).map(({summary_json,maker,...r})=>({
    ...r,summary:JSON.parse(String(summary_json)),mine:maker===a.userId,canReview:!a.isPreview&&maker!==a.userId&&approves(a,String(r.family))
  }))});
});
repaymentReview.post('/:id',(req,res)=>{
  const db=getDb(),a=req.auth!,{decision,note}=req.body??{};
  if(a.isPreview||!['APPROVE','REJECT','WITHDRAW'].includes(decision)||typeof note!=='string'||!note.trim()||note.length>500)
    return void res.status(400).json({error:'Choose a decision and enter a review note.'});
  // Keep the financial posting and its decision atomic, including when the handler fails.
  let code=200,output:unknown;
  const reply={
    status(n:number){code=n;return this},
    json(body:unknown){output=body;return this},
    sendStatus(n:number){code=n;output={error:'Payment unavailable.'};return this},
    get writableEnded(){return output!==undefined}
  } as unknown as Response;
  const declined=new Error('Payment validation failed');
  try{runInTx(db,()=>{
    const r=db.prepare("SELECT * FROM manual_repayments WHERE id=? AND status='PENDING'").get(String(req.params.id)) as Stored|undefined;
    if(!r)return void res.status(409).json({error:'Payment is no longer pending.'});
    const withdraw=decision==='WITHDRAW';
    if(!visible(a,r.family)||(withdraw?r.maker!==a.userId:r.maker===a.userId||!approves(a,r.family)))
      return void res.status(403).json({error:'Another authorised staff member must decide this payment.'});
    const summary=JSON.parse(r.summary_json) as Summary;
    const status=withdraw?'WITHDRAWN':decision==='REJECT'?'REJECTED':'APPROVED';
    if(status==='APPROVED'){
      const isC2b=r.kind==='LOAN'&&r.record_id.startsWith('C2B:');
      const handler=actions.get(isC2b?'C2B':r.kind);
      if(!handler)throw new Error('Payment handler unavailable');
      req.body=JSON.parse(r.payload_json);
      req.params.id=isC2b?r.record_id.slice(4):r.record_id;
      let checked=false;
      handler(req,reply,current=>{
        // The bank line may be imported while the payment waits for approval. It is matched, not a change.
        if(!summary.statement&&r.channel==='BANK_TRANSFER')delete current.statement;
        if(JSON.stringify(current)!==r.summary_json){
          reply.status(409).json({error:'Balances or payment details changed. Reject and submit a fresh payment.'});return true;
        }
        checked=true;
        return false;
      },r.maker);
      if(code>=400)throw declined;
      if(!checked||!reply.writableEnded)throw new Error('Payment was not verified.');
    }
    db.prepare('UPDATE manual_repayments SET status=?,checker=?,note=?,decided_at=? WHERE id=?').run(status,a.userId,note.trim(),nowNairobiISO(),r.id);
    audit(a,r.id,status,summary,note.trim());
    output??={status};
  })}catch(err){if(err!==declined)throw err}
  if(!res.writableEnded)res.status(code).json(output);
});
