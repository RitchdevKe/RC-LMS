import { manualSalaryLimit, salaryLimitCents } from '../domain/salaryBands.js';
import { confirmedNetPayroll } from '../domain/employerLimits.js';
import {payrollCeiling} from '../domain/payrollBilling.js';
import { Router, type Request, type Response } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requirePortal, requireCapability, requireSubmodule, type AuthContext } from '../middleware/auth.js';
import { capabilityIn } from '../domain/rbac.js';
import { nowNairobiISO, todayNairobiISO } from '../domain/money.js';
import { approvalControl, approvalSignatures, canSignApproval, clearApprovalSignatures, gateDecision } from '../domain/approvalControls.js';
import { advanceUsage, approvedLimit, payrollCapacity, type LimitKind } from '../domain/employerLimits.js';
import { checkSalaryAdvanceEligibility } from '../domain/salaryAdvance.js';

export const employerLimits=Router();
const key='EMPLOYER_LIMIT';
type Db=ReturnType<typeof getDb>;
type Row=Record<string,any>;
class Invalid extends Error {constructor(message:string,public status=400){super(message);}}
function writable(a:AuthContext,review=false){
  return !a.isPreview && capabilityIn(a.access,review?'canApprove':'canAdd',review?'credit:decisions':'credit:applications');
}
employerLimits.use(requireAuth,requirePortal('ADMIN'),requireSubmodule('registration:smes','registration:customer360','payroll:rosters'),requireCapability('canView'));
function product(db:Db,payroll:boolean):Row|undefined{
  return db.prepare('SELECT * FROM products WHERE family=? ORDER BY is_default DESC, version DESC, id LIMIT 1').get(payroll?'PAYROLL_FINANCING':'SALARY_ADVANCE');
}
function limits(db:Db,s:Row){
  const today=todayNairobiISO();
  const employees=db.prepare("SELECT id,full_name,employee_code,net_salary_cents FROM sme_employees WHERE sme_id=? AND status='ACTIVE' ORDER BY full_name").all(s.id);
  const rows:Row[]=[];
  const facilities=db.prepare("SELECT id,facility_no,fee_bps FROM facilities WHERE obligor_id=? AND obligor_type='SME' AND product_family='PAYROLL_FINANCING' AND status NOT IN ('SETTLED','WRITTEN_OFF') AND NOT EXISTS (SELECT 1 FROM payroll_application_intents i WHERE i.application_id=facilities.application_id AND i.kind='LOAN')").all(s.id);
  const pf=product(db,true);
  const net=confirmedNetPayroll(db,String(s.id)).cents;
  // A new employer may get its limit before its first staff list is approved. No salary can be paid
  // until then, and once a list is approved the limit follows confirmed payroll.
  const rosterPending=!db.prepare("SELECT 1 FROM employee_roster_periods WHERE sme_id=? AND status='CONFIRMED'").get(s.id);
  for(const f of facilities.length?facilities:[{id:'NEW',facility_no:'',fee_bps:pf?.fee_bps}]){
    const target=String(f.id),c=target==='NEW'?undefined:payrollCapacity(db,target);
    const last=approvedLimit(db,s.id,'PAYROLL',target);
    rows.push({kind:'PAYROLL',target,label:'Payroll financing'+(c?' / '+f.facility_no:''),cap:c?.cap??null,
      used:c?.used??0,reserved:c?.reserved??0,free:c?.available??0,review:last?.review_on,expiry:last?.expires_on,
      rosterPending,min:1,max:rosterPending?Number(pf?.max_amount_cents||0):Math.min(Number(pf?.max_amount_cents||0),payrollCeiling(net,Number(f.fee_bps??300))),enabled:!!s.payroll_financing_enabled&&(!c||c.status==='ACTIVE')});
  }
  const aggregate=approvedLimit(db,s.id,'AGGREGATE',s.id),used=advanceUsage(db,s.id);
  const people=employees.map(e=>{
    const target=String(e.id),last=approvedLimit(db,s.id,'EMPLOYEE',target);
    const eligibility=checkSalaryAdvanceEligibility(db,target,undefined,true);
    const net=eligibility.netSalaryCents;
    const manual=manualSalaryLimit(net);
    const policy=manual?Number(product(db,false)?.max_amount_cents||0):salaryLimitCents(net);
    return {kind:'EMPLOYEE',manual,policy:eligibility.salaryLimitCents,target,label:e.full_name+' / '+e.employee_code,cap:last?.amount_cents??null,
      used:advanceUsage(db,s.id,target),free:eligibility.availableLimitCents,review:last?.review_on,
      expiry:last?.expires_on,max:policy,enabled:!!s.salary_advance_enabled && !!eligibility.snapshotId && policy>0};
  });
  const pool=people.reduce((sum,e)=>sum+e.free,0);
  rows.push({kind:'AGGREGATE',target:s.id,label:'Salary advances / all employees',cap:aggregate?.amount_cents??null,
    used,free:aggregate?aggregate.expires_on<today?0:Math.max(0,Math.min(pool,aggregate.amount_cents-used)):pool,
    review:aggregate?.review_on,expiry:aggregate?.expires_on,enabled:!!s.salary_advance_enabled},...people);
  return rows;
}
employerLimits.get('/:sme',(req,res)=>{
  const db=getDb(),a=req.auth!;
  const s=db.prepare('SELECT * FROM smes WHERE id=?').get(req.params.sme);
  if(!s)return void res.status(404).json({error:'Employer not found.'});
  const requests=db.prepare(`SELECT r.id,r.kind,r.target_id,r.amount_cents,r.previous_cents,r.reason,r.expires_on,r.review_on,
    r.status,r.requested_by,r.created_at,r.decision_note,r.decided_at,u.full_name maker,v.full_name checker,f.facility_no,e.full_name employee
    FROM employer_limit_requests r JOIN users u ON r.requested_by=u.id LEFT JOIN users v ON r.decided_by=v.id
    LEFT JOIN facilities f ON r.facility_id=f.id LEFT JOIN sme_employees e ON r.kind='EMPLOYEE' AND e.id=r.target_id
    WHERE r.sme_id=? ORDER BY r.rowid DESC`).all(s.id).map((row:Row)=>({
      ...row,signed:approvalSignatures(db,key,row.id).length,withdraw:writable(a)&&row.requested_by===a.userId,
      decide:writable(a,true)&&canSignApproval(db,key,row.id,a.userId,row.requested_by,a.fullName)
    }));
  res.json({rows:limits(db,s),requests,today:todayNairobiISO(),required:approvalControl(db,key).approvers,
    canRequest:writable(a),verified:s.status==='ACTIVE'&&s.kyb_status==='VERIFIED'});
});

function validate(db:Db,r:Row){
  const s=db.prepare('SELECT * FROM smes WHERE id=?').get(r.sme_id);
  if(!s||s.status!=='ACTIVE'||s.kyb_status!=='VERIFIED')throw new Invalid('Verify KYB and activate this employer first.');
  const today=todayNairobiISO();
  for(const date of [r.review_on,r.expires_on]){
    if(typeof date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date||date<today)
      throw new Invalid('Use valid review and expiry dates from today onwards.');
  }
  if(r.review_on>r.expires_on)throw new Invalid('Review must be on or before expiry.');
  if(!Number.isSafeInteger(r.amount_cents)||r.amount_cents<0)throw new Invalid('Enter a non-negative limit in cents.');
  const row=limits(db,s).find(x=>x.kind===r.kind&&x.target===r.target_id);
  if(!row||!row.enabled)throw new Invalid('This facility, programme or employee is no longer available.',409);
  if(r.amount_cents<row.used+(row.reserved??0))throw new Invalid('The limit cannot be less than the amount used and reserved.',409);
  if(r.amount_cents<(row.min??0)||r.amount_cents>(row.max??Number.MAX_SAFE_INTEGER))throw new Invalid(r.kind==='PAYROLL'&&!row.max?'No active employees on the approved staff list. Update the monthly roll call first.':'Limit outside the product or salary range.');
  const p=product(db,r.kind==='PAYROLL');
  if(!p||p.status!=='ACTIVE')throw new Invalid('Activate this product first.');
  if(r.kind==='PAYROLL'&&r.target_id==='NEW'){
    if(!['REVOLVING','TERM_OR_REVOLVING'].includes(p.structure))throw new Invalid('A revolving payroll product is required.');
    if(db.prepare("SELECT 1 FROM credit_applications WHERE borrower_type='SME' AND borrower_id=? AND product_family='PAYROLL_FINANCING' AND status IN ('SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED')").get(s.id))
      throw new Invalid('Resolve the open payroll credit application first.',409);
  }
  return {s,row,p};
}

function originate(db:Db,r:Row,p:Row,s:Row,a:AuthContext,note:string,now:string){
  const app=newId('app'),id=newId('fac'),suffix=r.id.slice(-12).toUpperCase();
  const tenor=Math.max(1,(Date.parse(r.expires_on)-Date.parse(todayNairobiISO()))/86400000);
  db.prepare(`INSERT INTO credit_applications(id,application_no,product_family,structure,borrower_type,borrower_id,borrower_name,
    requested_amount_cents,tenor_days,purpose,risk_score,risk_grade,affordability_status,assigned_officer,status,decision_rationale,decided_by,decided_at,created_at)
    VALUES (?,?,'PAYROLL_FINANCING','REVOLVING','SME',?,?,?,?,?,NULL,NULL,'FULLY_SECURED',?,'APPROVED',?,?,?,?)`)
    .run(app,'APP-PF-'+suffix,s.id,s.legal_name,r.amount_cents,tenor,r.reason,r.requested_by,note,a.userId,now,r.created_at);
  db.prepare(`INSERT INTO facilities(id,facility_no,application_id,product_family,structure,obligor_type,obligor_id,obligor_name,
    approved_limit_cents,interest_rate_bps,interest_period,fee_bps,access_fee_bps,maintenance_fee_bps,product_version,repayment_mode,agreement_ref,created_at)
    VALUES (?,?,?,'PAYROLL_FINANCING','REVOLVING','SME',?,?,?,?,?,?,?,?,?,'MANUAL_BANK_MPESA_CHEQUE',?,?)`)
    .run(id,'PF-'+suffix,app,s.id,s.legal_name,r.amount_cents,p.interest_rate_bps,p.interest_period,p.fee_bps,p.access_fee_bps,p.maintenance_fee_bps,p.version,r.id,now);
  return id;
}

function change(req:Request,res:Response,fn:(db:Db,a:AuthContext,now:string)=>{status:number;body:Row}){
  try{
    const db=getDb();
    const result=runInTx(db,()=>fn(db,req.auth!,nowNairobiISO()));
    res.status(result.status).json(result.body);
  }catch(e){
    if(e instanceof Invalid)return void res.status(e.status).json({error:e.message});
    throw e;
  }
}
function audit(db:Db,r:Row,a:AuthContext,status:string,note:string,now:string,details:Row={}){
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,before_json,after_json,reason,created_at)
    VALUES (?,?,?,?,'ADMIN',?,?,'EMPLOYER_LIMIT',?,?,?,?,?)`).run(newId('aud'),r.id,a.userId,a.role,r.sme_id,'EMPLOYER_LIMIT_'+status,r.id,
    JSON.stringify({previous:r.previous_cents}),JSON.stringify({kind:r.kind,target:r.target_id,requested:r.amount_cents,expiry:r.expires_on,review:r.review_on,status,...details}),note,now);
}
function reason(note:unknown){
  if(typeof note!=='string'||!note.trim()||note.length>1000)throw new Invalid('Enter a reason of up to 1,000 characters.');
  return note.trim();
}
employerLimits.post('/:sme',(req,res)=>change(req,res,(db,a,now)=>{
  if(!writable(a))throw new Invalid('Credit application access required.',403);
  const b=req.body??{};
  const r:Row={id:newId('lim'),sme_id:req.params.sme,kind:b.kind,target_id:b.target,amount_cents:b.amountCents,
    expires_on:b.expiry,review_on:b.review,reason:reason(b.reason)};
  const {row,p}=validate(db,r);
  r.previous_cents=row.cap;
  if(db.prepare("SELECT 1 FROM employer_limit_requests WHERE sme_id=? AND kind=? AND target_id=? AND status='PENDING'").get(r.sme_id,r.kind,r.target_id))
    throw new Invalid('There is already a request pending for this limit.',409);
  db.prepare(`INSERT INTO employer_limit_requests(id,sme_id,kind,target_id,previous_cents,amount_cents,expires_on,review_on,reason,requested_by,created_at,product_id,product_version,product_snapshot)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(r.id,r.sme_id,r.kind,r.target_id,row.cap,r.amount_cents,r.expires_on,r.review_on,r.reason,a.userId,now,p.id,p.version,JSON.stringify(p));
  audit(db,r,a,'REQUESTED',r.reason,now);
  return {status:201,body:{id:r.id,message:'Limit request submitted for approval.'}};
}));
employerLimits.post('/:sme/:id',(req,res)=>change(req,res,(db,a,now)=>{
  const r:Row|undefined=db.prepare("SELECT * FROM employer_limit_requests WHERE sme_id=? AND id=? AND status='PENDING'").get(String(req.params.sme),String(req.params.id));
  if(!r)throw new Invalid('This request is no longer pending.',409);
  const decision=req.body?.decision,note=reason(req.body?.reason);
  let facility:string|null=null, signers:string[]=[];
  if(decision==='WITHDRAW'){
    if(!writable(a)||a.userId!==r.requested_by)throw new Invalid('Only the requester can withdraw this change.',403);
    clearApprovalSignatures(db,key,r.id);
  }else{
    if(!writable(a,true))throw new Invalid('Credit approval rights required.',403);
    if(decision!=='APPROVE'&&decision!=='REJECT')throw new Invalid('Choose Approve or Reject.');
    const gate=gateDecision(db,key,r.id,a,r.requested_by,decision,{id:r.id,amount:r.amount_cents});
    if('respond' in gate)return gate.respond;
    signers=gate.signers;
    if(decision==='APPROVE'){
      const {s,row,p}=validate(db,r);
      if(row.cap!==r.previous_cents||JSON.stringify(p)!==r.product_snapshot)throw new Invalid('Pricing or the current limit changed. Withdraw and resubmit.',409);
      if(r.kind==='PAYROLL'){
        if(r.target_id==='NEW')facility=originate(db,r,p,s,a,note,now);
        else{
          facility=r.target_id;
          db.prepare('UPDATE facilities SET approved_limit_cents=? WHERE id=?').run(r.amount_cents,r.target_id);
        }
      }
    }
    gate.proceed();
  }
  const status=decision==='APPROVE'?'APPROVED':decision==='WITHDRAW'?'WITHDRAWN':'REJECTED';
  db.prepare('UPDATE employer_limit_requests SET status=?,decided_at=?,decided_by=?,decision_note=?,facility_id=?,target_id=? WHERE id=?')
    .run(status,now,a.userId,note,facility,facility??r.target_id,r.id);
  audit(db,r,a,status,note,now,{facility,signers});
  return {status:200,body:{facilityId:facility,message:'Limit request '+status.toLowerCase()+'.'}};
}));
