import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { allowsDemoData, newId, runInTx } from '../db/index.js';
import { formatKes, nowNairobiISO, todayNairobiISO, validateKenyanPhone } from './money.js';

export type MenuReply = {
  type: 'CON' | 'END'; screen: string; stage?: string; status?: number; sessionId?: string; quoteId?: string;
};

export type Caller = {
  portal:'EMPLOYEE'|'CLIENT'|'SME'; owner:string; user:string; role:string; name:string;
  sme:string|null; source:string; internal?:boolean;
};

export const welcomeScreen = ():MenuReply=>({
  type:'CON',stage:'IDENTITY',screen:'Welcome to MKASH\nEnter your National ID Number:'
});

export function services(name:string,sessionId:string,handset=true):MenuReply {
  const first=name.trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'-]/gu,'').slice(0,22);
  return {type:'CON',stage:'SERVICES',sessionId,
    screen:`Welcome, ${first || 'MKASH customer'}!\n1. Access salary advance\n${handset?'2. Working Capital\n3. Payroll financing':'2. Repay Working Capital\n3. Request payroll overdraft'}\n0. Exit`};
}

// Cache compiled SQL only. Each dial and each subsequent step reads current records.
const plans=new WeakMap<DatabaseSync,Map<string,ReturnType<DatabaseSync['prepare']>>>();
function lookup(db:DatabaseSync,sql:string){
  let pool=plans.get(db);
  if(!pool){pool=new Map();plans.set(db,pool);}
  let stmt=pool.get(sql);
  if(!stmt){stmt=db.prepare(sql);pool.set(sql,stmt);}
  return stmt;
}

export function pendingPayrollMessage(db:DatabaseSync,sme:string|null) {
  const employer=lookup(db,'SELECT status,kyb_status,salary_advance_enabled FROM smes WHERE id=?').get(sme);
  if(employer?.status!=='ACTIVE'||employer.kyb_status!=='VERIFIED'||!employer.salary_advance_enabled)
    return 'Your employer is not fully enrolled for salary advances. Please contact HR. Help: 0722 592 592.';
  const today=todayNairobiISO(),period=today.slice(0,7),day=Number(today.slice(-2));
  if(day<15||day>20)return 'Salary advances are available from the 15th to the 20th. Help: 0722 592 592.';
  const latest=lookup(db,'SELECT state FROM monthly_roll_calls WHERE sme_id=? AND period=? ORDER BY revision DESC LIMIT 1').get(sme,period);
  const state=latest?.state;
  if(state==='SUBMITTED')return 'Your employer submitted payroll for '+period+'. Waiting for MKASH approval. Help: 0722 592 592.';
  if(state==='RETURNED')return 'Payroll for '+period+' was returned to HR for corrections. Please contact HR. Help: 0722 592 592.';
  if(state==='APPROVED')return 'Your details are missing from the approved payroll for '+period+'. Please contact HR. Help: 0722 592 592.';
  return 'Payroll for '+period+' is pending HR submission. Ask HR to submit it for MKASH approval by the 20th. Help: 0722 592 592.';
}

export function registrationHint(db:DatabaseSync,phone:string,id:string){
  const staff=lookup(db,`SELECT r.verified_at,r.expires_ms,r.delivery_id,c.user_id,cl.revoked_at
    FROM staff_registrations r JOIN internal_staff i ON i.id=r.staff_id AND i.phone=r.phone AND i.email=r.email
    JOIN smes s ON s.id=r.sme_id AND s.status IN ('ACTIVE','ONBOARDING')
    LEFT JOIN verified_staff_contacts c ON c.staff_id=i.id
    LEFT JOIN internal_staff_ussd_clearances cl ON cl.registration_id=r.id
    WHERE r.phone=? AND i.national_id=? AND i.status IN ('ONBOARDING','ACTIVE')
      AND NOT EXISTS(SELECT 1 FROM sme_employees e WHERE e.sme_id=r.sme_id AND e.national_id=i.national_id)`).get(phone,id);
  if(!staff||staff.revoked_at)return;
  if(!staff.verified_at && staff.delivery_id) return Number(staff.expires_ms)>Date.now()?
    'Finish Staff setup using your email invitation and SMS code. Then dial again. Help: 0722 592 592.':
    'Your Staff invitation has expired. Call MKASH on 0722 592 592 for a new link.';
  if(staff.user_id)return 'Staff setup complete. USSD access is pending. Call MKASH on 0722 592 592.';
}

// Match the caller supplied by the gateway, never an OTP alias, payout
// destination, linked admin grant or number typed into the menu.
export function registeredCaller(db:DatabaseSync,phone:string,nationalId?:string,userId?:string) {
  if (!nationalId && !userId) return;
  const month=todayNairobiISO().slice(0,7);
  const rows=lookup(db,`
    SELECT 'EMPLOYEE' portal,e.id owner,COALESCE(u.id,'ROSTER:'||e.id) user,COALESCE(u.role,'EMPLOYEE_BENEFICIARY') role,e.full_name name,e.sme_id sme,
      e.phone,e.national_id,n.id source,NULL login_phone
    FROM sme_employees e LEFT JOIN users u ON u.portal='EMPLOYEE' AND u.employee_id=e.id AND u.sme_id=e.sme_id
    JOIN smes s ON s.id=e.sme_id AND s.status='ACTIVE'
    JOIN net_salary_snapshots n ON n.id=(
      SELECT ns.id FROM net_salary_snapshots ns JOIN employee_roster_periods r
        ON r.id=ns.roster_period_id AND r.sme_id=ns.sme_id AND r.period_label=ns.period_label
        AND r.status='CONFIRMED' AND r.confirmed_at IS NOT NULL AND r.approved_by IS NOT NULL
      WHERE ns.employee_id=e.id AND ns.sme_id=e.sme_id AND ns.period_label<=?
        AND ((ns.period_label=? AND ns.id IN (SELECT id FROM approved_salary_sources))
           OR (?=1 AND ns.roster_period_id IN ('rst_sme1_202611','rst_sme2_202611')
             AND NOT EXISTS (SELECT 1 FROM monthly_roll_calls WHERE sme_id=ns.sme_id AND state='APPROVED')))
        AND ns.period_label GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(ns.period_label,6) BETWEEN '01' AND '12'
      ORDER BY ns.period_label DESC,ns.created_at DESC,ns.rowid DESC LIMIT 1)
    JOIN ussd_roster_contacts contact ON contact.snapshot_id=n.id AND contact.phone=e.phone
    WHERE (u.status='ACTIVE' OR (u.id IS NULL AND n.id IN (SELECT id FROM approved_salary_sources))) AND e.status='ACTIVE' AND n.employee_status='ACTIVE'
      AND e.effective_period=n.period_label AND (e.national_id=? OR u.id=?)
    UNION ALL
    SELECT 'CLIENT',i.id,u.id,u.role,i.full_name,NULL,i.phone,i.national_id,i.id,u.phone
    FROM individual_customers i JOIN users u ON u.individual_id=i.id
    WHERE u.portal='CLIENT' AND u.status='ACTIVE' AND i.status='ACTIVE' AND i.kyc_status='VERIFIED'
      AND (i.national_id=? OR u.id=?)
    UNION ALL
    SELECT 'SME',s.id,u.id,u.role,d.full_name,s.id,d.phone,d.national_id,d.id,u.phone
    FROM directors_signatories d JOIN smes s ON s.id=d.sme_id JOIN users u ON u.sme_id=s.id
    WHERE u.portal='SME' AND u.status='ACTIVE' AND d.verified=1 AND d.status='ACTIVE'
      AND ((s.status='ACTIVE' AND s.kyb_status='VERIFIED') OR
        (s.status IN ('ONBOARDING','ACTIVE') AND s.kyb_status IN ('PENDING','VERIFIED')
          AND u.role IN ('PRIMARY_OWNER','DIRECTOR','PAYROLL_APPROVER'))) AND d.capacity IN ('DIRECTOR','SIGNATORY')
      AND (d.national_id=? OR u.id=?)`)
    .all(month,month,Number(allowsDemoData(db)),nationalId??null,userId??null,nationalId??null,userId??null,nationalId??null,userId??null)
    .filter(row=>validateKenyanPhone(String(row.phone))===phone &&
      (row.portal==='EMPLOYEE'||validateKenyanPhone(String(row.login_phone))===phone));
  if (!rows.length && nationalId) {
    // Only an independently verified internal profile with explicit clearance can
    // see the menu while waiting for payroll. Never rely on a login or SMS alias.
    const internal=lookup(db,`SELECT 'EMPLOYEE' portal,i.id owner,u.id user,u.role,i.full_name name,
        i.national_id,c.sme_id sme,cl.approval_event_id source
      FROM internal_staff i JOIN verified_staff_contacts c ON c.staff_id=i.id
      JOIN users u ON u.id=c.user_id AND u.status='ACTIVE'
      JOIN staff_portal_access a ON a.user_id=u.id
      JOIN internal_staff_ussd_clearances cl ON cl.staff_id=i.id AND cl.registration_id=a.registration_id AND cl.revoked_at IS NULL
      JOIN smes s ON s.id=c.sme_id AND s.status IN ('ONBOARDING','ACTIVE')
      WHERE i.national_id=? AND c.phone=? AND i.status IN ('ONBOARDING','ACTIVE')
        AND NOT EXISTS (SELECT 1 FROM sme_employees e WHERE e.sme_id=c.sme_id AND e.national_id=i.national_id)`).all(nationalId,phone);
    if (internal.length===1) return {...internal[0],internal:true} as unknown as Caller & {national_id:string};
  }
  if (rows.length!==1) return;
  const caller=rows[0] as unknown as Caller & {national_id:string};
  if (!allowsDemoData(db) && !hasLiveRegistration(db,caller)) return;
  return caller;
}

// Historical demo records can be marked VERIFIED and linked to a new login.
// Require the underlying profile to originate in an attributable registration.
function hasLiveRegistration(db:DatabaseSync,caller:Caller) {
  const inserted=lookup(db,`SELECT p.actor, u.portal FROM record_provenance p
    LEFT JOIN users u ON u.id=p.actor
    WHERE p.record_table=? AND p.record_key=? AND p.operation='insert'
    ORDER BY p.sequence DESC LIMIT 1`);
  function registered(table:string,id:string) {
    if (/^(?:sme|ind|dir|emp)_\d+$|(?:^|_)(?:qa|demo|test|seed|training)(?:_|$)/i.test(id)) return false;
    const creator=inserted.get(table,id);
    if (creator?.actor==='SYSTEM:owner-authorized-ussd' && table==='sme_employees')
      return !!lookup(db,'SELECT 1 FROM ussd_salary_permits p JOIN net_salary_snapshots n ON n.id=p.snapshot_id WHERE n.employee_id=?').get(id);
    if (creator?.actor==='SYSTEM:owner-authorized-ussd' && table==='net_salary_snapshots')
      return !!lookup(db,'SELECT 1 FROM ussd_permitted_sources WHERE id=?').get(id);
    return creator?.portal==='ADMIN' || creator?.portal==='SME';
  }
  if (caller.portal==='CLIENT') return registered('individual_customers',caller.owner);
  if (!caller.sme || !liveEmployer(db,caller.sme)) return false;
  if (caller.portal==='SME') return registered('directors_signatories',caller.source);
  return registered('sme_employees',caller.owner) && registered('net_salary_snapshots',caller.source);
}

export function liveEmployer(db:DatabaseSync,id:string) {
  if (/^sme_\d+$|(?:^|_)(?:qa|demo|test|seed|training)(?:_|$)/i.test(id)) return false;
  return !!lookup(db,`SELECT 1 FROM smes s JOIN record_provenance p ON p.record_table='smes'
    AND p.record_key=s.id AND p.operation='insert'
    LEFT JOIN users u ON u.id=p.actor LEFT JOIN users v ON v.id=s.verified_by
    WHERE s.id=? AND (u.portal IN ('ADMIN','SME') OR (p.actor='SYSTEM:staff-onboarding' AND v.portal='ADMIN'))`).get(id);
}

const secret=randomBytes(32);
const sign=(...values:unknown[])=>createHmac('sha256',secret).update(JSON.stringify(values)).digest('hex');
const titles=['','Salary advance','Working capital repayment','Payroll overdraft'];

export function submitReview(db:DatabaseSync,actor:Caller,session:string,option:1|2|3,cents:number,
    channel:'USSD'|'STAFF_PORTAL',terms?:{feeBps:number;snapshotId:string}):MenuReply {
  // One case per verified session. Neither phone nor ID belongs in the case or audit payload.
  const id='cas_ussd_'+sign('case',session).slice(0,24);
  const subject='USSD - '+titles[option];
  const now=nowNairobiISO();
  return runInTx(db,()=>{
    const previous=db.prepare('SELECT case_no FROM support_cases WHERE id=?').get(id);
    if (previous) return {type:'END',screen:'Already submitted for review. Ref: '+previous.case_no};
    const caseNo='CASE-USSD-'+newId('r').slice(2).toUpperCase();
    const messageId=newId('cmsg');
    const description=titles[option]+' request for '+formatKes(cents)+'. Verify eligibility, authority and account details before taking action. No money moved or credit approved.';
    const category=option===2?'REPAYMENT':'CREDIT';
    const ownerType=actor.portal==='CLIENT'?'INDIVIDUAL':actor.portal;
    db.prepare(`INSERT INTO support_cases (id,case_no,portal,requester_type,requester_id,requester_name,category,
      subject,description,priority,status,assigned_to,updated_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,'MEDIUM','OPEN','Support Desk',?,?)`)
      .run(id,caseNo,actor.portal,ownerType,actor.owner,actor.name,category,subject,description,now,now);
    db.prepare(`INSERT INTO support_case_messages(id,case_id,sender_name,sender_role,is_internal,channel,body,created_at)
      VALUES(?,?,?,?,0,?,?,?)`).run(messageId,id,actor.name,actor.role,channel,description,now);
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
      VALUES(?,?,?,?,?,?,'SUPPORT_CASE_CREATED','SUPPORT_CASE',?,?,?,?)`)
      .run(newId('aud'),caseNo,actor.user,actor.role,actor.portal,actor.sme,id,
        JSON.stringify({caseNo,channel,requesterType:ownerType,requesterId:actor.owner,sourceId:actor.source,
          messageId,option,amountCents:cents,terms,status:'OPEN',reviewOnly:true}),subject,now);
    return {type:'END',screen:`Submitted for review.\nRef: ${caseNo}\nNo payment or approval has been made.`};
  });
}

export function reviewMenu(db:DatabaseSync,actor:Caller,session:string,sequence:string,quoteId?:string,
    channel:'USSD'|'STAFF_PORTAL'='USSD'):MenuReply {
  const [choice,amount,decision,...extra]=sequence.split('*');
  const invalid:MenuReply={type:'END',screen:'Invalid menu selection. Please dial again.'};
  if ((choice!=='2' && choice!=='3') || extra.length) return invalid;
  const option=choice==='2'?2:3;
  if (amount===undefined) return {type:'CON',screen:titles[option]+'\nEnter amount in whole KES for review:\n0. Cancel'};
  if (amount==='0'||decision==='2') return {type:'END',screen:'Request cancelled.'};
  if (!/^[1-9]\d{0,8}$/.test(amount)) return {type:'END',screen:'Invalid amount. Enter whole shillings above zero.'};
  const cents=Number(amount)*100;
  const proof=sign('review',session,actor.user,actor.owner,actor.source,option,cents,channel);
  if (decision===undefined) return {type:'CON',quoteId:proof,
    screen:`${titles[option]}\n${formatKes(cents)}\nSubmit for manual review only?\n1. Confirm\n2. Cancel`};
  if (decision!=='1' || proof!==quoteId) return invalid;
  return submitReview(db,actor,session,option,cents,channel);
}
