import {payrollEmployees} from '../domain/payrollDestinations.js';
import {capabilityIn} from '../domain/rbac.js';
import {salaryAdvanceFeeBps} from '../domain/advanceFee.js';
import { Router } from 'express';
import { ApprovalError,authorizeStep,reviewState } from '../domain/approvalRules.js';
import { liveEmployer } from '../domain/ussdServices.js';
import { allowsDemoData,getDb,newId,runInTx } from '../db/index.js';
import { type AuthContext,requirePortal,requireSubmodule,resolveScopedSmeId,requireCapability } from '../middleware/auth.js';
import { kesToCents,nowNairobiISO,validateKenyanPhone,getNairobiDateParts } from '../domain/money.js';
import { validMailbox } from '../domain/loginMfa.js';
import { updateEmployeeStatusWithObligorProtection } from '../domain/salaryAdvance.js';

export const monthlyRosterRouter=Router();
type DB=ReturnType<typeof getDb>;
type Member={revision?:string;id:string;name:string;idNo:string;phone:string;salary:string;email:string;status:string;channel:string;account:string;bank:string};
const managers=['PRIMARY_OWNER','HR_MANAGER','PAYROLL_PREPARER','PAYROLL_APPROVER','DIRECTOR'];
function periodInfo(requestLate=false){
  const t=getNairobiDateParts();
  const current=t.isoDate.slice(0,7);
  const lateAvailable=t.day>=15&&t.day<=20;
  const late=lateAvailable&&requestLate;
  const period=t.day<15||late ? current : new Date(Date.UTC(t.year,t.month,1)).toISOString().slice(0,7);
  return {current,period,late,lateAvailable,canDecide:current===period};
}
// Configuring a prefill never approves it. HR submission and every configured
// Main signature are prerequisites. Only a final approval activates the configured terms.
function handsetOffer(db:DB,sme:string,period:string) {
  if(process.env.MKASH_USSD_B2C_PERMITS!=='true'||!process.env.MKASH_USSD_B2C_PREFILL||
      process.env.DARAJA_B2C_ENV!=='production'||process.env.DARAJA_B2C_SHORTCODE!=='4201785')return;
  return db.prepare("SELECT * FROM monthly_roster_prefills WHERE id=? AND sme_id=? AND period=?")
    .get(process.env.MKASH_USSD_B2C_PREFILL,sme,period);
}
function published(db:DB,sme:string,period:string){
  return !!db.prepare("SELECT 1 FROM monthly_roll_calls WHERE sme_id=? AND period=? AND state='APPROVED'").get(sme,period);
}
function sameOperator(db:DB,maker:unknown,checker:string) {
  return maker===checker || !!db.prepare('SELECT 1 FROM payroll_operator_links WHERE payroll_user_id=? AND admin_user_id=?')
    .get(String(maker),checker);
}
// Only advertise the active submission. A draft for next month may already exist.
// authorizeStep checks the current policy without signing until commit() is called.
export function pendingRosterReviews(db:DB,actor:AuthContext){
  const pending=new Map<string,{period:string;revision:number;late:boolean;canApprove:boolean;activeCount:number;netCents:number}>();
  const clock=periodInfo(true);
  if(!clock.canDecide || actor.portal!=='ADMIN')return pending;
  const submissions=db.prepare(`SELECT r.* FROM monthly_roll_calls r
    WHERE r.period=? AND r.state='SUBMITTED' AND NOT EXISTS (
      SELECT 1 FROM monthly_roll_calls newer WHERE newer.sme_id=r.sme_id AND newer.period=r.period
        AND newer.revision>r.revision)`).all(clock.period);
  for(const row of submissions){
    const sme=String(row.sme_id);
    if(clock.late&&published(db,sme,clock.period))continue;
    const active=(JSON.parse(String(row.rows_json)) as Member[]).filter(member=>member.status==='ACTIVE');
    const info={period:clock.period,revision:Number(row.revision),late:clock.late,canApprove:false,
      activeCount:active.length,netCents:active.reduce((total,member)=>total+kesToCents(member.salary),0)};
    pending.set(sme,info);
    if(!capabilityIn(actor.access,'canApprove','payroll:rosters')||actor.isPreview||actor.profileUserId||sameOperator(db,row.submitted_by,actor.userId)||preparedHere(db,sme,clock.period,actor.userId))continue;
    try {
      const step=authorizeStep(db,actor,clock.late?'LATE':'MONTHLY','roster',String(row.id),String(row.submitted_by),row);
      info.canApprove=!step.final||!clock.late||!handsetOffer(db,sme,clock.period)||capabilityIn(actor.access,'canPay','payroll:rosters');
    }catch(e){
      if(!(e instanceof ApprovalError))throw e;
    }
  }
  return pending;
}

function progress(db:DB,late:boolean,prev:any){
  if(!prev||prev.state!=='SUBMITTED')return null;
  const {steps,votes,next}=reviewState(db,late?'LATE':'MONTHLY','roster',prev.id,prev);
  return {steps,votes,next};
}

function baseline(db:DB,sme:string){
  return db.prepare(`SELECT e.id,e.full_name AS name,e.national_id AS idNo,e.phone,
      printf('%.2f',e.net_salary_cents/100.0) salary,COALESCE((
        SELECT m.email FROM monthly_roster_members m JOIN net_salary_snapshots n ON n.id=m.snapshot_id
        WHERE n.employee_id=e.id AND n.sme_id=e.sme_id ORDER BY n.rowid DESC LIMIT 1),'') email,
      e.status,e.salary_channel channel,e.salary_account account,COALESCE(e.salary_bank,'') bank,COALESCE(e.preference_id,'') revision FROM ${payrollEmployees} e WHERE e.sme_id=? ORDER BY e.full_name,e.id`).all(sme) as Member[];
}
function latest(db:DB,sme:string,period:string){
  return db.prepare('SELECT * FROM monthly_roll_calls WHERE sme_id=? AND period=? ORDER BY revision DESC LIMIT 1').get(sme,period);
}
class Invalid extends Error {}
const bad=(s:string):never=>{throw new Invalid(s);};
const norm=(v:unknown)=>typeof v==='string'?v.trim():'';
function validate(input:unknown,base:Member[],ready:boolean){
  if(!Array.isArray(input)||!input.length||input.length>10000)throw new Invalid('Provide 1 to 10,000 employees.');
  const members=new Map(base.map(r=>[r.id,r]));
  const originalIds=new Map(base.map(r=>[r.idNo,r.id]));
  const seen=new Set<string>(),phones=new Set<string>();
  const rows=input.map((raw,index):Member=>{
    const line='Row '+(index+1)+' - ';
    const id=norm(raw?.id),old=members.get(id);
    const name=norm(raw?.name),idNo=norm(raw?.idNo),phone=validateKenyanPhone(norm(raw?.phone));
    const salary=norm(raw?.salary),email=norm(raw?.email).toLowerCase(),status=norm(raw?.status);
    if(id && !old)bad(line+'employee changed or belongs to another roster. Reload the roll call.');
    if(!name || name.length>140 || /[\r\n]/.test(name))bad(line+'enter a full name.');
    if(!/^\d{5,12}$/.test(idNo) && !(old?.idNo===idNo && status!=='ACTIVE'))bad(line+'enter the National ID as digits.');
    if(seen.has(idNo)||originalIds.has(idNo)&&originalIds.get(idNo)!==id)bad(line+'duplicate National ID.');
    if(!phone)throw new Invalid(line+'enter a valid Kenyan M-Pesa number.');
    if(status==='ACTIVE'&&phones.has(phone))bad(line+'this M-Pesa number is already active on the roster.');
    if(email&&!validMailbox(email))bad(line+'correct the email or leave it blank.');
    if(!/^\d{1,10}(?:\.\d{1,2})?$/.test(salary)||Number(salary)<=0)bad(line+'enter positive net salary in KES with up to two decimals.');
    if(!['ACTIVE','LEFT','SUSPENDED','DEACTIVATED','FIRED',''].includes(status)||ready&&!status)
      bad(line+'mark this employee active or choose a departure status.');
    if(old && old.idNo!==idNo && getDb().prepare('SELECT 1 FROM users WHERE employee_id=? UNION ALL SELECT 1 FROM salary_advances WHERE employee_id=?').get(id,id))
      bad(line+'this ID is linked to a login or advance. Contact MKASH to correct the identity.');
    const channel=norm(raw?.channel)||old?.channel||'MPESA';
    if(!['BANK','MPESA','AIRTEL'].includes(channel))bad(line+'choose bank, Airtel Money or M-Pesa.');
    if(old&&(old.revision||'')!==norm(raw?.revision))bad(line+'payment details changed. Reload the latest workforce details and review this employee.');
    const bank=channel==='BANK'?norm(raw?.bank):'';
    const account=channel==='BANK'?norm(raw?.account):channel==='AIRTEL'?
      validateKenyanPhone(norm(raw?.account))||bad(line+'enter a Kenyan Airtel Money number.'):
      old?.channel==='MPESA'&&(old.revision||phone===old.phone)?old.account:phone;
    if(channel==='BANK'&&(!bank||bank.length>100||!/^\p{L}[^\r\n]*$/u.test(bank)||!/^\d{4,34}$/.test(account)))bad(line+'enter bank and account details.');
    members.delete(id);seen.add(idNo);if(status==='ACTIVE')phones.add(phone);
    return {id,name,idNo,phone,salary:Number(salary).toFixed(2),email,status,channel,account,bank,revision:old?.revision||''};
  });
  if(members.size)bad('Include every current employee. Mark departures as Left instead of deleting rows.');
  return rows;
}

function publish(db:DB,sme:string,period:string,maker:string,checker:string,base:Member[],rows:Member[],now:string) {
  const roster=newId('rst');
  const originals=new Map(base.map(r=>[r.id,r]));
  const changed=rows.filter(r=>r.id&&JSON.stringify(originals.get(r.id))!==JSON.stringify(r)).length;
  const active=rows.filter(r=>r.status==='ACTIVE');
  const total=active.reduce((n,r)=>n+Math.round(Number(r.salary)*100),0);
  if(!Number.isSafeInteger(total))bad('The combined salary exceeds the supported range.');
  db.prepare(`INSERT INTO employee_roster_periods(id,sme_id,period_label,uploaded_by,approved_by,status,total_employees,
    new_count,amended_count,inactive_count,total_net_salary_cents,created_at,confirmed_at)
    VALUES(?,?,?,?,?,'CONFIRMED',?,?,?,?,?,?,?)`).run(roster,sme,period,maker,checker,rows.length,
      rows.filter(r=>!r.id).length,changed,rows.length-active.length,total,now,now);
  for(const row of rows){
    const id=row.id||newId('emp'), salary=Math.round(Number(row.salary)*100),isActive=row.status==='ACTIVE';
    if(!row.id){
      db.prepare(`INSERT INTO sme_employees (id,sme_id,employee_code,full_name,national_id,phone,payout_channel,payout_account,bank_name,
        net_salary_cents,pre_approved_salary_advance,status,effective_period,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,sme,'EMP-'+id.slice(4).toUpperCase(),row.name,row.idNo,row.phone,'MPESA',row.phone,null,
          salary,isActive?1:0,row.status,period,now);
      row.id=id;
    }else{
      const prev=originals.get(id)!;
      if(prev.status!==row.status||Number(prev.salary)!==Number(row.salary))
        updateEmployeeStatusWithObligorProtection(db,{smeId:sme,employeeId:id,newStatus:row.status as 'ACTIVE'|'LEFT'|'SUSPENDED'|'DEACTIVATED'|'FIRED',
          newNetSalaryCents:salary,actorUserId:checker,reason:'Approved monthly roll call '+period});
      db.prepare(`UPDATE sme_employees SET full_name=?,national_id=?,phone=?,payout_account=CASE WHEN payout_channel='MPESA' AND payout_account=phone THEN ? ELSE payout_account END,
        pre_approved_salary_advance=?,effective_period=?,updated_at=? WHERE id=? AND sme_id=?`)
        .run(row.name,row.idNo,row.phone,row.phone,isActive?1:0,period,now,id,sme);
    }
    const saved=originals.get(id);
    if(saved ? saved.channel!==row.channel||saved.account!==row.account||saved.bank!==row.bank : row.channel!=='MPESA'){
      db.prepare(`INSERT INTO employee_payroll_destinations(id,sme_id,employee_id,channel,account,bank_name,changed_by,changed_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(newId('dest'),sme,id,row.channel,row.account,row.bank||null,checker,now);
    }
    const snapshot=newId('snp');
    db.prepare(`INSERT INTO net_salary_snapshots(id,sme_id,employee_id,roster_period_id,period_label,net_salary_cents,
      employee_status,effective_date,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(snapshot,sme,id,roster,period,salary,row.status,now.slice(0,10),checker,now);
    db.prepare('INSERT INTO monthly_roster_members VALUES(?,?,?,?,?)').run(snapshot,row.idNo,row.name,row.phone,row.email||null);
    if(isActive)db.prepare('INSERT INTO ussd_roster_contacts(snapshot_id,phone) VALUES(?,?)').run(snapshot,row.phone);
  }
  return roster;
}

// Assisted entry can only append to HR's draft. HR still signs and a separate Main user reviews.
function canAssist(a:AuthContext){
 return a.portal==='ADMIN'&&!a.isPreview&&!a.profileUserId&&capabilityIn(a.access,'canAdd','payroll:rosters')&&capabilityIn(a.access,'canEdit','payroll:rosters');
}
function preparedHere(db:DB,sme:string,period:string,id:string){
 return !!db.prepare(`SELECT 1 FROM monthly_roll_calls m JOIN users u ON u.id=m.actor_id
    WHERE m.sme_id=? AND m.period=? AND m.actor_id=? AND m.state='DRAFT' AND u.portal='ADMIN'
    AND m.revision>coalesce((SELECT max(revision) FROM monthly_roll_calls WHERE sme_id=m.sme_id AND period=m.period AND state='APPROVED'),0)`).get(sme,period,id);
}
monthlyRosterRouter.use(requirePortal('SME','ADMIN'),requireSubmodule('payroll:rosters'),requireCapability('canView'));
monthlyRosterRouter.get('/',(req,res)=>{
  const sme=resolveScopedSmeId(req,res,req.query.smeId as string);
  if(!sme)return;
  const db=getDb(),clock=periodInfo(req.query.late==='1'),prev=latest(db,sme,clock.period),base=baseline(db,sme);
  // An import is a starting point only. Never replace a saved draft or omit existing employees.
  const prefill=!prev && !base.length && db.prepare('SELECT id,rows_json,created_at FROM monthly_roster_prefills WHERE sme_id=? AND period=?')
    .get(sme,clock.period);
  const rows=prev ? JSON.parse(String(prev.rows_json)):prefill ? validate(JSON.parse(String(prefill.rows_json)),base,false):base.map(r=>({...r,status:r.status==='ACTIVE'?'':r.status}));
  if(prev&&prev.state!=='SUBMITTED'&&prev.state!=='APPROVED'){
    for(const row of rows as Member[]){
      const current=base.find(e=>e.id===row.id);
      if(current&&current.revision!==(row.revision||''))Object.assign(row,{
        account:current.account,channel:current.channel,bank:current.bank,revision:current.revision
      });
    }
  }
  const timeline=db.prepare(`SELECT r.state,r.created_at,r.note,r.revision,u.full_name actor FROM monthly_roll_calls r
     JOIN users u ON u.id=r.actor_id WHERE r.sme_id=? AND period=? ORDER BY revision DESC LIMIT 15`).all(sme,clock.period);
  const a=req.auth!;
  const edit=a.portal==='SME' && managers.includes(a.role) && a.access.capabilities.canEdit && !a.isPreview;
  const assisted=req.query.assist==='1'&&canAssist(a)&&!['SUBMITTED','APPROVED'].includes(String(prev?.state));
  const closed=clock.late&&published(db,sme,clock.period);
  const offer=clock.late&&!closed&&!!handsetOffer(db,sme,clock.period);
  res.json({...clock,closed,automaticUssd:offer,advanceFeeBps:salaryAdvanceFeeBps(db,sme),canSignTerms:offer&&a.portal==='ADMIN'&&a.access.capabilities.canPay,prefilled:!!prefill,progress:progress(db,clock.late,prev),rows,base,timeline,state:prev?.state||'DRAFT',revision:prev?.revision||0,
    assisted,canEdit:(edit||assisted)&&!closed&&prev?.state!=='SUBMITTED',canAdd:assisted||edit&&a.access.capabilities.canAdd,
    canReview:clock.canDecide&&!closed&&a.portal==='ADMIN'&&a.access.capabilities.canApprove&&!a.isPreview&&prev?.state==='SUBMITTED'&&!sameOperator(db,prev.submitted_by,a.userId)&&!preparedHere(db,sme,clock.period,a.userId)});
});
monthlyRosterRouter.post('/',(req,res)=>{
  const a=req.auth!,b=req.body||{},sme=resolveScopedSmeId(req,res,b.smeId);
  if(!sme)return;
  const decision=['APPROVED','RETURNED'].includes(b.action);
  if(a.profileUserId&&b.action!=='DRAFT')return void res.status(403).json({error:'Sign in as the employer or MKASH approver directly to sign a payroll.'});
  if(a.isPreview)return void res.status(403).json({error:'Preview cannot change payroll.'});
  const assisted=b.action==='DRAFT'&&b.assist===true&&canAssist(a);
  if(!assisted && (decision ? a.portal!=='ADMIN'||!a.access.capabilities.canApprove :
      a.portal!=='SME'||!managers.includes(a.role)||!a.access.capabilities.canEdit||!['DRAFT','SUBMITTED'].includes(b.action)))
    return void res.status(403).json({error:'Employer HR prepares payroll. Only MKASH approvers can approve or return it.'});
  const db=getDb();
  try {
    const state=runInTx(db,()=>{
      if('handsetPayout' in b && b.action==='APPROVED')bad('Reload payroll to review the current automatic USSD payout terms.');
      const clock=periodInfo(b.late===true),period=clock.period;
      if(b.late===true&&!clock.late)bad('Late approval is available only from the 15th through the 20th, Nairobi time.');
      if(clock.late && published(db,sme,period))bad('Payroll is already approved for this month. A late approval cannot replace it.');
      if(period!==b.period || !clock.canDecide && b.action!=='DRAFT')bad('Submission and approval are open on the 1st through 14th, Nairobi time. Reload the current roll call.');
      const prev=latest(db,sme,period);
      if((prev?.revision||0)!==b.revision)bad('The roster changed. Reload and review the latest revision.');
      if(decision && (prev?.state!=='SUBMITTED'||sameOperator(db,prev.submitted_by,a.userId)))bad('A different MKASH approver must review a submitted roster.');
      if(!decision && prev?.state==='SUBMITTED')bad('Ask MKASH to return the submitted roster before editing.');
      const note=norm(b.note);
      if(clock.late&&b.action!=='DRAFT'&&note.length<10)bad('Explain the late payroll decision in at least 10 characters.');
      if(note.length>500||b.action==='RETURNED'&&!note)bad('Provide a return reason of up to 500 characters.');
      const emp=db.prepare('SELECT status,kyb_status FROM smes WHERE id=?').get(sme);
      if(!emp || !['ACTIVE','ONBOARDING'].includes(String(emp.status)))bad('Employer is not active.');
      const base=baseline(db,sme);
      // A stale submission must be returnable for correction. Only approval publishes data.
      if(decision&&preparedHere(db,sme,period,a.userId))bad('A different MKASH user must review a roster you helped prepare.');
      if(assisted){
        if(prev?.state==='APPROVED')bad('This payroll has already been approved.');
        const prefill=!base.length&&db.prepare('SELECT rows_json FROM monthly_roster_prefills WHERE sme_id=? AND period=?').get(sme,period);
        const original=prev?JSON.parse(String(prev.rows_json)):prefill?JSON.parse(String(prefill.rows_json)):base.map(row=>({...row,status:row.status==='ACTIVE'?'':row.status}));
        if(!Array.isArray(b.additions)||!b.additions.length||b.additions.some((item:Member)=>!item||item.id)||b.rows!==undefined)bad('Only new employee entries may be added to the draft.');
        b.rows=[...original,...b.additions];
      }
      const submitted=decision ? JSON.parse(String(prev!.rows_json)) as Member[] : undefined;
      const rows=b.action==='RETURNED'?submitted!:validate(submitted??b.rows,base,b.action!=='DRAFT');
      if(!decision && !assisted && rows.some(r=>!r.id)&&!a.access.capabilities.canAdd)bad('Your payroll role cannot add employees.');
      const maker=decision?String(prev!.submitted_by):a.userId,now=nowNairobiISO();
      let roster:string|null=null;
      if(b.action==='APPROVED'){
        if(emp!.status!=='ACTIVE'||emp!.kyb_status!=='VERIFIED')bad('Complete employer verification before approving this payroll.');
        if(!allowsDemoData(db)&&!liveEmployer(db,sme))bad('MKASH must verify the original employer registration before payroll approval.');
        // A verified internal Staff login must not be displaced by a different M-Pesa number or identity.
        const contacts=db.prepare(`SELECT i.full_name,i.national_id,c.phone FROM verified_staff_contacts c
          JOIN internal_staff i ON i.id=c.staff_id WHERE c.sme_id=?`).all(sme);
        for(const contact of contacts){
          if(rows.some(row=>row.status==='ACTIVE' && (row.idNo===contact.national_id||row.phone===contact.phone) &&
            (row.idNo!==contact.national_id||row.phone!==contact.phone||row.name.trim().toLowerCase()!==String(contact.full_name).trim().toLowerCase())))
            bad('An active employee does not match the verified internal Staff name, National ID and M-Pesa number. Return to HR for correction.');
        }
        if(!rows.some(r=>r.status==='ACTIVE')&&clock.late)bad('A late enrolment must include an active employee.');
        const vote=authorizeStep(db,a,clock.late?'LATE':'MONTHLY','roster',String(prev!.id),maker,prev);
        vote.commit();
        if(!vote.final){
          if(note)db.prepare('UPDATE approval_votes SET proposal=? WHERE fingerprint=? AND actor=?')
            .run(JSON.stringify({note}),vote.fingerprint,a.userId);
          return 'PARTIAL';
        }
        roster=publish(db,sme,period,maker,a.userId,base,rows,now);
      }
      const id=newId('roll');
      db.prepare(`INSERT INTO monthly_roll_calls(id,sme_id,period,revision,state,actor_id,submitted_by,rows_json,note,created_at,roster_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id,sme,period,b.revision+1,b.action,a.userId,maker,JSON.stringify(rows),note,now,roster);
      if(roster&&clock.late)db.prepare('INSERT INTO late_payroll_approvals VALUES(?,?,?,?,?,?,?)')
        .run(id,sme,period,prev!.id,note,a.userId,now);
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES(?,?,?,?,?,?,?,'ROSTER_PERIOD',?,?,?,?)`).run(newId('aud'),id,a.userId,a.role,a.portal,sme,'MONTHLY_ROSTER_'+b.action,roster||id,
          JSON.stringify({period,revision:b.revision+1,employees:rows.length,late:clock.late,assisted,added:assisted?b.additions.length:undefined,submittedBy:maker,rosterId:roster}),note||'Monthly roll call',now);
      // A draft, a submission, a return or a partial vote cannot publish a roster.
      // The signed payroll authorizes eligibility only. No money moves here.
      const offer=roster && clock.late && handsetOffer(db,sme,period);
      if(offer && roster) {
        if(!a.access.capabilities.canPay)
          throw new Invalid('This payroll enables automatic USSD advances. The final MKASH approver needs payment authority.');
        const imported=validate(JSON.parse(String(offer.rows_json)),[],true);
        if(imported.length!==2||rows.length!==2||base.length!==0)bad('This offer requires the two original verified entries.');
        for(const member of rows){
          if(!imported.some(m=>m.name===member.name&&m.phone===member.phone&&m.idNo===member.idNo&&m.salary===member.salary&&
              m.status===member.status&&m.channel==='MPESA'&&member.channel==='MPESA'))bad('The signed payroll does not match the authorized import.');
          const target=db.prepare(`SELECT n.id,c.user_id FROM net_salary_snapshots n JOIN sme_employees e ON e.id=n.employee_id
            JOIN verified_staff_contacts c ON c.sme_id=e.sme_id AND c.phone=e.phone
            JOIN internal_staff i ON i.id=c.staff_id AND i.national_id=e.national_id AND i.full_name=e.full_name
            WHERE n.roster_period_id=? AND n.employee_id=? AND n.sme_id=?`).get(roster,member.id,sme);
          if(!target)throw new Invalid('Verified staff identity required for a handset payout.');
          const event=newId('aud');
          const terms={shortcode:'4201785',maxCents:750000,feeBps:salaryAdvanceFeeBps(db,sme),tiers:[1000,2000,3000,4000,5000,6000,7000],expiresOn:period+'-20',
            staffUserId:target.user_id,prefillId:offer.id,submission:prev!.id,roster};
          db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
              VALUES(?,?,?,?,?,?,'USSD_PAYOUT_TERMS_APPROVED','NET_SALARY_SNAPSHOT',?,?,?,?)`)
            .run(event,id,a.userId,a.role,a.portal,sme,target.id,JSON.stringify(terms),note,now);
          db.prepare(`INSERT INTO ussd_salary_permits(snapshot_id,prefill_id,staff_user_id,event_id,shortcode,max_cents,expires_on)
            VALUES(?,?,?,?,?,?,?)`).run(target.id,offer.id,target.user_id,event,terms.shortcode,terms.maxCents,terms.expiresOn);
          if(!db.prepare('SELECT 1 FROM ussd_permitted_sources WHERE id=?').get(target.id))
            bad('Unable to verify signed payroll and handset payout terms. No changes were applied.');
        }
      }
      return b.action;
    });
    res.json({state});
  }catch(e){
    if(e instanceof Invalid||e instanceof ApprovalError)return void res.status(409).json({error:e.message});
    throw e;
  }
});
