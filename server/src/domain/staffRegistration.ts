import { createHash,randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { newId,runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { calculateKenyaPayroll } from './kenyaPayroll.js';
import { nowNairobiISO,validateKenyanPhone } from './money.js';
import { emailEnabled,validMailbox } from './loginMfa.js';

const importer='SYSTEM:staff-onboarding';
export const invitationDigest=(token:string)=>createHash('sha256').update(token).digest('hex');

export function recordRegistration(db:DatabaseSync,actor:string,action:string,entity:string,id:string,sme:string,details:object) {
  const employee=actor.startsWith('registration:');
  db.prepare(`INSERT INTO audit_events
    (id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(newId('aud'),id,actor,employee?'APPLICANT':'SYSTEM',employee?'EMPLOYEE':'ADMIN',
      sme,action,entity,id,JSON.stringify(details),'Staff registration. No payroll or payment action.',nowNairobiISO());
}

type Hire={name:string;email:string;phone:string;nationalId:string;department:string;title:string;grossCents:number};

// Explicit operator import only. Never run from startup, migrations or a public request.
export function stageEmployer(db:DatabaseSync,legal:string,trading:string,people:Hire[]) {
  return withProvenanceActor(importer,()=>runInTx(db,()=>{
    if (!legal.trim() || !trading.trim() || !people.length || db.prepare(
      'SELECT 1 FROM smes WHERE lower(trim(legal_name))=lower(?) OR lower(trim(trading_name))=lower(?)'
    ).get(legal,trading)) throw Error('Review employer before import');
    const sme=newId('sme'), now=nowNairobiISO(), contact=people[0];
    // Empty identifiers and dates are unverified. Zero means no payday selected.
    db.prepare(`INSERT INTO smes(id,legal_name,trading_name,registration_number,kra_pin,sector,county,address,
      primary_contact_name,primary_contact_phone,primary_contact_email,payroll_day_of_month,next_payroll_date,
      salary_advance_enabled,payroll_financing_enabled,kyb_status,risk_grade,created_by,status,created_at)
      VALUES(?,?,?,'','','','','',?,?,?,0,'',0,0,'PENDING','',?,'ONBOARDING',?)`)
      .run(sme,legal,trading,contact.name,validateKenyanPhone(contact.phone),contact.email,importer,now);
    recordRegistration(db,importer,'SME_ONBOARDING_STARTED','SME',sme,sme,{status:'ONBOARDING',kyb:'PENDING'});
    const registrations=[];
    for (const h of people) {
      const phone=validateKenyanPhone(h.phone),email=h.email.trim().toLowerCase();
      if (!phone || !validMailbox(email) || !/^\d{5,12}$/.test(h.nationalId) ||
          !h.department.trim() || !h.title.trim() || !h.name.trim() || !Number.isSafeInteger(h.grossCents) || h.grossCents<100000)
        throw Error('Invalid staff data');
      if (db.prepare(`SELECT 1 FROM internal_staff WHERE lower(trim(email))=? OR trim(national_id)=? OR substr(phone,-9)=?
          UNION ALL SELECT 1 FROM sme_employees WHERE trim(national_id)=? OR substr(phone,-9)=?`)
          .get(email,h.nationalId,phone.slice(-9),h.nationalId,phone.slice(-9))) throw Error('Review duplicate employee');
      const next=db.prepare("SELECT COALESCE(MAX(CAST(substr(staff_no,8) AS INTEGER)),0)+1 AS n FROM internal_staff WHERE staff_no LIKE 'RC-INT-%'").get()!;
      const staffNo='RC-INT-'+String(next.n).padStart(3,'0'),staff=newId('stf'),id=newId('reg');
      const c=calculateKenyaPayroll(h.grossCents);
      db.prepare(`INSERT INTO internal_staff(id,staff_no,full_name,email,phone,national_id,department,job_title,
        payout_channel,gross_salary_cents,paye_cents,nssf_cents,shif_cents,ahl_cents,statutory_deductions_cents,
        net_salary_cents,status) VALUES(?,?,?,?,?,?,?,?,'PENDING',?,?,?,?,?,?,?,'ONBOARDING')`)
        .run(staff,staffNo,h.name,email,phone,h.nationalId,h.department,h.title,c.grossCents,c.payeCents,c.nssfCents,
          c.shifCents,c.ahlCents,c.totalStatutoryCents,c.netSalaryCents);
      db.prepare('INSERT INTO staff_registrations(id,staff_id,sme_id,email,phone,created_at) VALUES(?,?,?,?,?,?)')
        .run(id,staff,sme,email,phone,now);
      recordRegistration(db,importer,'INTERNAL_STAFF_CREATED','INTERNAL_STAFF',staff,sme,
        {staffNo,registrationId:id,status:'ONBOARDING',grossCents:h.grossCents});
      registrations.push({id,staffNo});
    }
    return {sme,registrations};
  }));
}

export const pendingStaff=`SELECT r.*,s.legal_name FROM staff_registrations r
  JOIN smes s ON s.id=r.sme_id AND s.status IN ('ONBOARDING','ACTIVE')
  JOIN internal_staff st ON st.id=r.staff_id AND st.status='ONBOARDING' AND st.email=r.email AND st.phone=r.phone
  WHERE r.verified_at IS NULL AND r.password_hash IS NULL`;

export async function inviteStaff(db:DatabaseSync,id:string) {
  if(!emailEnabled()) throw Error('Email unavailable');
  const row=db.prepare(pendingStaff+' AND r.id=?').get(id);
  if(!row || !validMailbox(String(row.email))) throw Error('Registration unavailable');
  const token=randomBytes(32).toString('hex'),digest=invitationDigest(token);
  const expires=Date.now()+24*3600000;
  const changed=withProvenanceActor(importer,()=>db.prepare(`UPDATE staff_registrations SET token_hash=?,expires_ms=?,delivery_id=NULL
    WHERE id=? AND verified_at IS NULL AND (token_hash IS NULL OR expires_ms<=?)`).run(digest,expires,id,Date.now()));
  if(!changed.changes) throw Error('Invitation already issued');
  const response=await fetch('https://api.resend.com/emails',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.RESEND_API_KEY,'Idempotency-Key':'staff-'+digest},
    body:JSON.stringify({from:'MKASH <signin@noreply.mkash.co.ke>',to:[row.email],
      subject:'Set up your MKASH Staff password',
      text:['You have been invited to join '+row.legal_name+' on the MKASH Staff portal.',
        'Open this private link within 24 hours to verify your mobile number and set your first password.',
        'https://staff.mkash.co.ke/staff-setup#'+token,
        'Once you verify your mobile and set a password, you can sign in to Staff immediately. Salary advance eligibility is checked separately.',
        'Do not share this link or any verification code. If you were not expecting this email, ignore it and call MKASH Customer Care on 0722 592 592.'].join('\n\n')})
  });
  if(!response.ok) {
    if(response.status>=400 && response.status<500)
      db.prepare('UPDATE staff_registrations SET token_hash=NULL,expires_ms=NULL WHERE id=? AND token_hash=?').run(id,digest);
    throw Error('Invitation rejected by email provider: '+response.status);
  }
  const delivery=(await response.json()).id;
  if(typeof delivery!=='string'||!delivery) throw Error('Missing provider receipt');
  withProvenanceActor(importer,()=>runInTx(db,()=>{
    db.prepare('UPDATE staff_registrations SET delivery_id=? WHERE id=?').run(delivery,id);
    recordRegistration(db,importer,'STAFF_INVITATION_SENT','STAFF_REGISTRATION',id,String(row.sme_id),
      {delivery,staffId:row.staff_id,expires});
  }));
  return {id,delivery,expires};
}

// The real mailbox stays on the registration. users.email is globally unique
// and may already identify another portal or a legacy account.
export function activateVerifiedStaff(db:DatabaseSync,id:string,digest:string|null=null) {
  const actor='registration:'+id;
  return withProvenanceActor(actor,()=>runInTx(db,()=>{
    const row=db.prepare(`SELECT r.*,i.full_name,i.department FROM staff_registrations r
      JOIN internal_staff i ON i.id=r.staff_id AND i.phone=r.phone AND i.email=r.email
      WHERE r.id=? AND r.verified_at IS NOT NULL AND i.status IN ('ONBOARDING','ACTIVE','ON_LEAVE')
      AND NOT EXISTS (SELECT 1 FROM staff_portal_access WHERE registration_id=r.id)`).get(id);
    if(!row || !/^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/.test(String(row.password_hash)))return false;
    const uid=newId('usr'),now=nowNairobiISO();
    db.prepare(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,employee_id,sme_id,department,
      mfa_enabled,status,created_at,must_change_password) VALUES(?,?,?,?,?,'EMPLOYEE','EMPLOYEE_BENEFICIARY',?,?,?,1,'ACTIVE',?,1)`)
      .run(uid,'staff:'+id,row.phone,row.full_name,row.password_hash,row.staff_id,row.sme_id,row.department,now);
    // The password came from the owner after email and SMS verification.
    db.prepare('UPDATE users SET must_change_password=0 WHERE id=?').run(uid);
    db.prepare('INSERT INTO staff_portal_access(registration_id,user_id,consumed_digest,activated_at) VALUES(?,?,?,?)')
      .run(id,uid,digest,now);
    db.prepare("UPDATE staff_registrations SET password_hash='TRANSFERRED' WHERE id=?").run(id);
    recordRegistration(db,actor,'STAFF_ACCESS_ACTIVATED','USER',uid,String(row.sme_id),{registrationId:id,staffId:row.staff_id});
    return true;
  }));
}

export function activateExistingStaff(db:DatabaseSync) {
  const verified=db.prepare(`SELECT r.id FROM staff_registrations r LEFT JOIN staff_portal_access a
    ON a.registration_id=r.id WHERE r.verified_at IS NOT NULL AND a.user_id IS NULL`).all();
  for(const row of verified) activateVerifiedStaff(db,String(row.id));
}
