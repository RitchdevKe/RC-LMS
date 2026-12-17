import { createHash,randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { newId,runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { getNairobiDateParts,formatKes,percentOfCents,nowNairobiISO } from './money.js';
import { ADVANCE_TIERS_CENTS,getConfigNumber } from './salaryAdvance.js';
import type { MenuReply } from './ussdServices.js';

const identity=(registration:string,phone:string,id:string)=>createHash('sha256')
  .update(JSON.stringify([registration,phone,id])).digest('hex');
const testLimit=1_000_000; // Simulated KES 10,000. Never use unconfirmed salaries.
const tiers=ADVANCE_TIERS_CENTS.filter(c=>c<=testLimit);
const windowPeriod=()=>{
  const date=getNairobiDateParts();
  return date.day>=15 && date.day<=20 ? date.isoDate.slice(0,7) : null;
};

// Operator-only provisioning. There is no public enrolment endpoint.
export function enableTrial(db:DatabaseSync,registration:string,phone:string,id:string){
  const period=windowPeriod();
  if(!period || process.env.TILIL_USSD_REVIEW_ONLY!=='true'||process.env.TILIL_USSD_INPUT!=='cumulative')
    throw Error('Requires the active review-only USSD window');
  const operator='SYSTEM:owner-authorized-ussd-test';
  return withProvenanceActor(operator,()=>runInTx(db,()=>{
    const target=db.prepare(`SELECT r.sme_id,i.id FROM staff_registrations r
      JOIN internal_staff i ON i.id=r.staff_id AND i.phone=r.phone AND i.status='ONBOARDING'
      JOIN smes s ON s.id=r.sme_id AND s.status='ONBOARDING' AND s.salary_advance_enabled=0
      WHERE r.id=? AND r.phone=? AND i.national_id=?`).get(registration,phone,id);
    if(!target)throw Error('Test registration mismatch');
    const access=newId('trial'), now=nowNairobiISO();
    db.prepare('INSERT INTO ussd_test_access(id,registration_id,period,identity_hash,enabled_at) VALUES(?,?,?,?,?)')
      .run(access,registration,period,identity(registration,phone,id),now);
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
      VALUES(?,?,?,'SYSTEM','ADMIN',?,'USSD_TEST_ENABLED','INTERNAL_STAFF',?,?,?,?)`)
      .run(newId('aud'),access,operator,target.sme_id,target.id,JSON.stringify({registration,period,throughDay:20,testLimit,payout:false}),
        'Owner requested a temporary salary advance simulation only. No payroll or employer approval.',now);
    return access;
  }));
}

export function trialCaller(db:DatabaseSync,phone:string,id:string){
  const period=windowPeriod();
  if(!period||process.env.TILIL_USSD_REVIEW_ONLY!=='true'||process.env.TILIL_USSD_INPUT!=='cumulative')return;
  const row=db.prepare(`SELECT t.id access,t.registration_id registration,t.identity_hash,i.full_name name,
      i.id owner,s.id sme,s.trading_name employer
    FROM ussd_test_access t JOIN staff_registrations r ON r.id=t.registration_id
    JOIN internal_staff i ON i.id=r.staff_id AND i.phone=r.phone AND i.status='ONBOARDING'
    JOIN smes s ON s.id=r.sme_id AND s.status='ONBOARDING' AND s.salary_advance_enabled=0
    WHERE t.period=? AND t.revoked_at IS NULL AND t.enabled_at<=? AND r.phone=? AND i.national_id=?
    AND NOT EXISTS (SELECT 1 FROM sme_employees e WHERE e.national_id=i.national_id AND e.sme_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM internal_staff_ussd_clearances c WHERE c.staff_id=i.id AND c.revoked_at IS NOT NULL)`)
    .get(period,nowNairobiISO(),phone,id) as {access:string;registration:string;identity_hash:string;name:string;owner:string;sme:string;employer:string}|undefined;
  if(!row||row.identity_hash!==identity(row.registration,phone,id))return;
  return {...row,user:'USSD_TEST:'+row.owner,national_id:id,source:row.access,portal:'EMPLOYEE' as const,role:'TESTER'};
}

type Tester=NonNullable<ReturnType<typeof trialCaller>>;

// Deliberately terminal path. No support queue, credit application, ledger or payment calls.
export function trialMenu(db:DatabaseSync,person:Tester,sequence:string,key:string,quoteId?:string):MenuReply {
  const end=(screen:string):MenuReply=>({type:'END',screen:'TEST - '+screen});
  const con=(screen:string):MenuReply=>({type:'CON',screen:'TEST - '+screen});
  const first=person.name.trim().split(/\s+/)[0].slice(0,18);
  if(!sequence)return {...con('Welcome, '+first+'! No funds.\n1. Access salary advance\n2. Repay Working Capital\n3. Request payroll overdraft\n0. Exit'),sessionId:randomUUID()};
  if(sequence==='0'||sequence==='1*3'||sequence==='1*1*0')return end('Session ended.');
  if(sequence==='2'||sequence==='3')return end('Only salary advances are simulated. No request created.');
  if(sequence==='1')return con(person.employer.slice(0,22)+'\nLimit: '+formatKes(testLimit)+'\n1. Request Salary Advance\n2. View Loan Status\n3. Exit');
  if(sequence==='1*2'){
    const last=db.prepare('SELECT * FROM ussd_test_confirmations WHERE access_id=? ORDER BY rowid DESC LIMIT 1').get(person.access);
    return end(last?last.reference+' '+formatKes(Number(last.amount_cents))+'\nSimulated review only. No funds sent.':'No test requests yet.');
  }
  if(sequence==='1*1')return con(['Choose an advance amount:',...tiers.map((v,i)=>(i+1)+'. '+formatKes(v)),'0. Exit'].join('\n'));
  const match=/^1\*1\*([1-9])(?:\*([12]))?$/.exec(sequence);
  const amount=match&&tiers[Number(match[1])-1];
  if(!match||!amount)return end('Invalid selection. Dial again.');
  if(match[2]==='2')return end('Cancelled. No funds sent.');
  const bps=getConfigNumber(db,'SA_PROCESSING_FEE_BPS',1000);
  if(!Number.isInteger(bps)||bps<0||bps>=10000)return end('Fee unavailable.');
  const fee=percentOfCents(amount,bps);
  const quote=[person.access,key,amount,bps].join(':');
  if(!match[2])return {...con(['Requested: '+formatKes(amount),'Fee: '+formatKes(fee),'Net: '+formatKes(amount-fee),
    'Repay: '+formatKes(amount),'1. Confirm test','2. Cancel'].join('\n')),quoteId:quote};
  if(quoteId!==quote)return end('Quote changed. Dial again.');
  return runInTx(db,()=>{
    const previous=db.prepare('SELECT reference FROM ussd_test_confirmations WHERE session_key=?').get(key);
    const ref=String(previous?.reference||'QA-'+randomUUID().slice(0,8).toUpperCase());
    if(!previous){
      const now=nowNairobiISO();
      db.prepare(`INSERT INTO ussd_test_confirmations(reference,access_id,session_key,amount_cents,fee_cents,confirmed_at)
        VALUES(?,?,?,?,?,?)`).run(ref,person.access,key,amount,fee,now);
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES(?,?,?,'TESTER','EMPLOYEE',?,'USSD_TEST_CONFIRMED','INTERNAL_STAFF',?,?,?,?)`)
        .run(newId('aud'),person.access,person.user,person.sme,person.owner,JSON.stringify({ref,amountCents:amount,feeCents:fee,payout:false}),
          'Simulated salary advance confirmation. No loan, approval or transfer.',now);
    }
    return end(formatKes(amount)+' submitted for simulated review.\nRef: '+ref+'\nNo loan created or funds sent.');
  });
}
