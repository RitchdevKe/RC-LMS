import type { DatabaseSync } from 'node:sqlite';
import { emailEnabled,validMailbox } from './loginMfa.js';
import { getNairobiDateParts } from './money.js';
import { liveEmployer } from './ussdServices.js';

export async function sendRosterReminders(db:DatabaseSync,now=new Date()) {
  const t=getNairobiDateParts(now);
  if(t.day!==12 || t.isoTimestamp.slice(11,13)<'08' || !emailEnabled()) return;
  const period=t.isoDate.slice(0,7);
  const eligible=db.prepare(`SELECT id,primary_contact_email email FROM smes s
    WHERE s.status='ACTIVE' AND kyb_status='VERIFIED' AND salary_advance_enabled=1
      AND NOT EXISTS (SELECT 1 FROM monthly_roster_reminders WHERE sme_id=s.id AND period=? AND receipt IS NOT NULL)
      AND COALESCE((SELECT state FROM monthly_roll_calls WHERE sme_id=s.id AND period=? ORDER BY revision DESC LIMIT 1),'') NOT IN ('SUBMITTED','APPROVED')`).all(period,period);
  for(const {id,email} of eligible){
    if(typeof email!=='string'||!validMailbox(email)||!liveEmployer(db,String(id)))continue;
    const claim=db.prepare(`INSERT INTO monthly_roster_reminders(sme_id,period,requested_at,last_attempt) VALUES(?,?,?,?)
      ON CONFLICT(sme_id,period) DO UPDATE SET last_attempt=excluded.last_attempt
      WHERE receipt IS NULL AND last_attempt<=excluded.last_attempt-900000`).run(id,period,t.isoTimestamp,now.getTime());
    if(!claim.changes)continue;
    try{
      const response=await fetch('https://api.resend.com/emails',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.RESEND_API_KEY,'Idempotency-Key':'roll-'+id+'-'+period},
        body:JSON.stringify({from:'MKASH <signin@noreply.mkash.co.ke>',to:[email],
          subject:'MKASH payroll roll call for '+period,
          text:['Please complete your monthly payroll roll call and allow time for MKASH review before the 15th.',
            'Sign in at https://payroll.mkash.co.ke/payroll-reminder and open Workforce > Monthly roll call.',
            'Mark active staff and departures, check M-Pesa numbers and net salaries, and submit for approval.',
            'Do not email payroll records. For help, call MKASH on 0722 592 592.'].join('\n\n')})
      });
      const receipt=response.ok && (await response.json() as {id?:string}).id;
      if(!receipt)throw Error('No receipt');
      db.prepare('UPDATE monthly_roster_reminders SET receipt=? WHERE sme_id=? AND period=?').run(receipt,id,period);
    }catch{console.error('Payroll reminder failed for employer',id,period);}
  }
}
