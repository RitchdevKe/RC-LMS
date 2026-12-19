import { createHash,randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { newId,runInTx } from '../db/index.js';
import { nowNairobiISO,todayNairobiISO } from './money.js';
import { emailEnabled,limited,validMailbox } from './loginMfa.js';
import { invitationDigest } from './staffRegistration.js';
import type { Caller,MenuReply } from './ussdServices.js';

export function policies(){
  const terms=process.env.MKASH_TERMS_URL||'',policy=process.env.MKASH_DATA_POLICY_URL||'';
  const version=process.env.MKASH_POLICY_VERSION||'';
  if(!version||terms===policy||![terms,policy].every(link=>{
    try{const u=new URL(link);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}
  }))return null;
  return {terms,policy,version};
}
export function acceptance(body:any){
  const docs=policies();
  return docs && body?.terms===true && body?.policy===true && body?.version===docs.version ? docs : null;
}
export function recordConsent(db:DatabaseSync,actor:string,purpose:string,source:string,docs:NonNullable<ReturnType<typeof policies>>){
  db.prepare('INSERT INTO email_link_consents VALUES(?,?,?,?,?,?,?,?)')
    .run(newId('consent'),actor,purpose,source,docs.terms,docs.policy,docs.version,nowNairobiISO());
}
async function mail(to:string,subject:string,text:string,key:string){
  const r=await fetch('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.RESEND_API_KEY,'Idempotency-Key':key},
    body:JSON.stringify({from:'MKASH <signin@noreply.mkash.co.ke>',to:[to],subject,text})});
  if(!r.ok)throw Error('Email unavailable');
  const id=(await r.json()).id;
  if(typeof id!=='string'||!id)throw Error('Missing provider receipt');
  return id;
}
export const end=(screen:string):MenuReply=>({type:'END',screen});
export const con=(screen:string):MenuReply=>({type:'CON',screen});
export async function inviteFinance(db:DatabaseSync,actor:Caller,purpose:'PAYROLL'|'WORKING_CAPITAL',input:string,phone:string){
  const email=input.trim().toLowerCase();
  if(!validMailbox(email)||email.includes('..')||email.startsWith('.')||email.includes('.@')||
    email.split('@')[1].split('.').some(label=>label.startsWith('-')||label.endsWith('-')||label.length>63))
    return end('Invalid email address. Dial again and enter your email.');
  const payroll=purpose==='PAYROLL';
  if(payroll&&!actor.sme)return end('Payroll financing requires an existing MKASH employer. Call 0722 592 592.');
  if(!emailEnabled())return end('Email is unavailable. Please try later.');
  if(limited(db,'finance-invite:'+actor.user,3,900000))return end('Please wait 15 minutes before trying again.');
  if(limited(db,'finance-mail:'+purpose+':'+email,1,60000))return end('Check your inbox or retry in one minute.');

  // Only an exact, authorised match may deep-link into an existing account.
  // All other addresses receive a separate registration form with no account access.
  const account=payroll && actor.portal==='SME'?
    db.prepare(`SELECT id FROM users WHERE id=? AND portal='SME' AND status='ACTIVE' AND sme_id=?
      AND role IN ('PRIMARY_OWNER','DIRECTOR','PAYROLL_APPROVER') AND lower(email)=?`).get(actor.user,actor.sme,email):
    !payroll && actor.portal==='CLIENT'?
    db.prepare(`SELECT id FROM users WHERE id=? AND portal='CLIENT' AND status='ACTIVE'
      AND individual_id=? AND lower(email)=?`).get(actor.user,actor.owner,email):undefined;
  const raw=randomBytes(32).toString('hex'),id=newId('finlink');
  const base=payroll?'https://payroll.mkash.co.ke':'https://sme.mkash.co.ke';
  const product=payroll?'Payroll Financing':'Working Capital';
  const portal=payroll?'Payroll':'SME';
  const link=base+(account?'/financing#':'/register-financing#')+raw;
  const details=[email,invitationDigest(raw),Date.now()+86400000,nowNairobiISO()];
  if(account){
    db.prepare(`INSERT INTO financing_invitations(id,purpose,user_id,portal,owner_id,caller_id,caller_source,email,token_hash,expires_ms,requested_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id,purpose,actor.user,actor.portal,actor.owner,actor.user,actor.source,...details);
  }else{
    db.prepare(`INSERT INTO financing_registrations(id,purpose,caller_id,caller_source,caller_portal,owner_id,employer_id,phone,email,token_hash,expires_ms,requested_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,purpose,actor.user,actor.source,actor.portal,actor.owner,actor.sme,phone,...details);
  }
  const table=account?'financing_invitations':'financing_registrations';
  try{
    const receipt=await mail(email,'MKASH '+portal+' activation link for '+product,
      ['You requested '+product+' via *658*3#.',
       'Open the secure '+portal+' portal link below within 24 hours.',link,
       account?(payroll?'Sign in, accept both policies and upload your company KYB documents.':'Sign in, accept both policies and complete your Working Capital application.'):
         'Complete the registration form and accept both policies. MKASH will review your registration and contact you about completing your application.',
       ...(!policies()?['The Terms and Conditions and Data Policy are pending publication. If your link expires before they are available, request a new one via *658*3#.']:[]),
       'Do not forward this link. If you did not request it, ignore this email or call MKASH on 0722 592 592.'].join('\n\n'),id);
    runInTx(db,()=>{
      db.prepare('UPDATE '+table+' SET delivery_id=? WHERE id=?').run(receipt,id);
      db.prepare('UPDATE '+table+' SET token_hash=NULL WHERE caller_id=? AND purpose=? AND email=? AND id<>? AND accepted_at IS NULL')
        .run(actor.user,purpose,email,id);
    });
    return end('An activation email has been sent. Open the link to the '+portal+' portal and follow the steps to apply for '+product+'.');
  }catch{
    db.prepare('UPDATE '+table+' SET token_hash=NULL WHERE id=?').run(id);
    return end('Email delivery could not be confirmed. Please try later.');
  }
}

export function currentKyb(db:DatabaseSync,sme:string){
  return ['BUSINESS_CERTIFICATE','CR12_OWNERSHIP','OWNER_ID'].every(kind=>{
    const doc=db.prepare(`SELECT d.status,d.expiry_date,f.content,f.sha256 FROM documents d
      LEFT JOIN kyc_document_files f ON f.document_id=d.id WHERE d.subject_type='SME'
      AND d.subject_id=? AND d.doc_type=? ORDER BY d.version DESC,d.rowid DESC LIMIT 1`).get(sme,kind);
    return doc?.status==='VERIFIED' && doc.content instanceof Uint8Array &&
      (doc.expiry_date?String(doc.expiry_date)>=todayNairobiISO():kind!=='CR12_OWNERSHIP') &&
      createHash('sha256').update(doc.content).digest('hex')===doc.sha256;
  });
}

export function approveRegistration(db:DatabaseSync,sme:string,actor:string){
  const latest=db.prepare(`SELECT id,user_id FROM financing_invitations WHERE purpose='PAYROLL' AND owner_id=?
    AND accepted_at IS NOT NULL ORDER BY accepted_at DESC,rowid DESC LIMIT 1`).get(sme);
  if(!latest || latest.user_id===actor)return; // No applicant may approve their own filing.
  const now=nowNairobiISO();
  const claim=db.prepare('UPDATE financing_invitations SET approved_by=?,approved_at=? WHERE id=? AND approved_at IS NULL').run(actor,now,latest.id);
  if(claim.changes)db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,created_at)
    VALUES(?,?,?,'APPROVER','ADMIN',?,'PAYROLL_KYB_APPROVED','SME',?,'Approved for physical due diligence only',?)`)
    .run(newId('aud'),latest.id,actor,sme,sme,now);
}

export async function deliverApprovals(db:DatabaseSync){
  if(!emailEnabled())return;
  const pending=db.prepare(`SELECT i.id,i.email,i.owner_id FROM financing_invitations i JOIN smes s ON s.id=i.owner_id
    JOIN users u ON u.id=i.user_id AND u.sme_id=s.id AND lower(u.email)=i.email AND u.status='ACTIVE' AND u.portal='SME'
    WHERE i.purpose='PAYROLL' AND u.role IN ('PRIMARY_OWNER','DIRECTOR','PAYROLL_APPROVER') AND i.approved_at IS NOT NULL AND i.notice_id IS NULL
    AND s.kyb_status='VERIFIED' AND s.status IN ('ACTIVE','ONBOARDING')
    AND COALESCE(i.last_attempt,0)<? ORDER BY i.approved_at LIMIT 10`).all(Date.now()-900000);
  for(const row of pending){
    if(!currentKyb(db,String(row.owner_id))||!db.prepare(`UPDATE financing_invitations SET last_attempt=? WHERE id=?
      AND notice_id IS NULL AND COALESCE(last_attempt,0)<?`).run(Date.now(),row.id,Date.now()-900000).changes)continue;
    try{
      const receipt=await mail(String(row.email),'MKASH payroll financing | Company documents approved',
        'MKASH has approved your company KYB documents. We will contact you to arrange a physical due diligence visit. This is not a financing approval.\n\nMKASH Customer Care 0722 592 592','kyb-'+row.id);
      db.prepare('UPDATE financing_invitations SET notice_id=? WHERE id=?').run(receipt,row.id);
    }catch{console.error('KYB email pending',row.id);}
  }
}
