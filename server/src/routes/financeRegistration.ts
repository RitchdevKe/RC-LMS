import type { RequestHandler } from 'express';
import { getDb,newId,runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { acceptance,recordConsent } from '../domain/emailLinks.js';
import { portalHost } from '../domain/loginMfa.js';
import { nowNairobiISO } from '../domain/money.js';
import { invitationDigest } from '../domain/staffRegistration.js';
import { registeredCaller } from '../domain/ussdServices.js';

const invalid={error:'This link is invalid, expired or already used. Request a new link via *658*3#.'};

export const registerFinancing:RequestHandler=(req,res)=>{
  const host=portalHost(req);
  const purpose=host==='SME'?'PAYROLL':host==='CLIENT'?'WORKING_CAPITAL':null;
  const token=req.body?.token;
  if(!purpose||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))return void res.status(410).json(invalid);
  const db=getDb();
  const row=db.prepare(`SELECT * FROM financing_registrations WHERE token_hash=? AND purpose=?
    AND delivery_id IS NOT NULL AND expires_ms>? AND accepted_at IS NULL`).get(invitationDigest(token),purpose,Date.now());
  if(!row)return void res.status(410).json(invalid);
  // Resolve against the current roster, including callers without a Staff login.
  // Never return a caller's name, phone, ID or employer to the holder of a link.
  let nationalId:string|undefined;
  if(row.caller_portal==='EMPLOYEE'){
    const person=db.prepare(`SELECT national_id FROM sme_employees WHERE id=? AND sme_id=?
      UNION ALL SELECT national_id FROM internal_staff WHERE id=?`).get(row.owner_id,row.employer_id,row.owner_id);
    if(!person)return void res.status(410).json(invalid);
    nationalId=String(person.national_id);
  }
  const caller=registeredCaller(db,String(row.phone),nationalId,nationalId?undefined:String(row.caller_id));
  if(!caller||caller.user!==row.caller_id||caller.owner!==row.owner_id||caller.portal!==row.caller_portal||
     caller.source!==row.caller_source||caller.sme!==row.employer_id)return void res.status(410).json(invalid);
  const payroll=purpose==='PAYROLL';
  const employer=payroll?db.prepare("SELECT legal_name FROM smes WHERE id=? AND status IN ('ONBOARDING','ACTIVE')").get(caller.sme):undefined;
  if(payroll&&!employer)return void res.status(410).json(invalid);
  if(req.body.check===true)return void res.json({purpose});
  const docs=acceptance(req.body);
  if(!docs)return void res.status(400).json({error:'Review and accept both current policies to register.'});
  const name=typeof req.body.name==='string'?req.body.name.trim():'';
  const business=payroll?String(employer!.legal_name):typeof req.body.business==='string'?req.body.business.trim():'';
  if([name,business].some(v=>v.length<2||v.length>160||/[\x00-\x1f\x7f]/.test(v)))
    return void res.status(400).json({error:payroll?'Enter your full name.':'Enter your full name and business name.'});

  // Record a request for Main. Mailbox ownership does not establish company authority.
  const actor='EMAIL:'+row.id;
  withProvenanceActor(actor,()=>runInTx(db,()=>{
    const lead=newId('lead'),now=nowNairobiISO();
    db.prepare(`INSERT INTO leads(id,lead_type,business_or_name,contact_name,phone,email,product_interest,source,status,notes,created_at)
      VALUES(?,?,?,?,?,?,?,'USSD','NEW',?,?)`).run(lead,payroll?'EMPLOYER':'SME',business,name,row.phone,row.email,
        payroll?'PAYROLL_FINANCING':purpose,'USSD registration '+row.id+'. Verify contact and authority before granting portal access.',now);
    db.prepare('UPDATE financing_registrations SET accepted_at=?,token_hash=NULL,lead_id=? WHERE id=?').run(now,lead,row.id);
    recordConsent(db,actor,purpose,String(row.id),docs);
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,reason,created_at)
      VALUES(?,?,?,'EMAIL_RECIPIENT',?,'LEAD_CAPTURED','LEAD',?,?,'USSD financing registration',?)`)
      .run(newId('audit'),row.id,actor,host,lead,JSON.stringify({purpose,registration:row.id,source:row.caller_source,caller:caller.user}),now);
  }));
  res.status(201).json({registered:true});
};
