import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { newId,runInTx } from '../db/index.js';
import { reviewMenu,type Caller,type MenuReply } from './ussdServices.js';
import { con,end,inviteFinance } from './emailLinks.js';
import { canSettleStk,dispatchDarajaStkPush,resolveDarajaConfig,StkRejected } from './mpesaStk.js';
import { drawdownPaymentError } from './drawdownSettlement.js';
import { formatKes,nowNairobiISO } from './money.js';
import { resolveUserAccess } from './rbac.js';
import { limited } from './loginMfa.js';

const invalid=end('Invalid selection. Please dial again.');
const cancel=end('Request cancelled.');
const unavailable=end('M-PESA repayment is unavailable. No prompt was sent. Please call MKASH on 0722 592 592.');
const changed=end('Your balance or selection changed. Please dial again.');
const proof=(...v:unknown[])=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
type Debt={id:string;draw:string|null;ref:string;facility_no:string;obligor_type:string;obligor_id:string;obligor_name:string;balance:number};

function debts(db:DatabaseSync,row:Caller){
  return db.prepare(`WITH owned AS (SELECT id,facility_no,obligor_type,obligor_id,obligor_name,outstanding_principal_cents
    FROM facilities WHERE product_family='WORKING_CAPITAL' AND status IN ('ACTIVE','OVERDUE','RESTRUCTURED')
    AND obligor_type=? AND obligor_id=? AND outstanding_principal_cents>0)
    SELECT * FROM (
      SELECT f.id,NULL draw,facility_no ref,facility_no,obligor_type,obligor_id,obligor_name,
        outstanding_principal_cents-COALESCE((SELECT SUM(outstanding_cents) FROM facility_drawdowns WHERE facility_id=f.id),0) balance FROM owned f
      UNION ALL SELECT f.id,d.id,d.drawdown_no,f.facility_no,f.obligor_type,f.obligor_id,f.obligor_name,d.outstanding_cents
        FROM owned f JOIN facility_drawdowns d ON d.facility_id=f.id WHERE d.status!='SETTLED' AND d.outstanding_cents<=f.outstanding_principal_cents)
    WHERE balance>=100 ORDER BY ref,id,draw`).all(row.portal==='CLIENT'?'INDIVIDUAL':'SME',row.owner) as unknown as Debt[];
}

export async function financeMenu(db:DatabaseSync,row:Caller,sequence:string,phone:string,key:string,session:string,quote?:string):Promise<MenuReply>{
  const [option,action,...answers]=sequence.split('*');
  if(action==='0')return cancel;
  const director=row.portal==='SME' && ['DIRECTOR','PRIMARY_OWNER','PAYROLL_APPROVER'].includes(row.role);
  const active=row.portal!=='SME'||(director && db.prepare("SELECT 1 FROM smes WHERE id=? AND status='ACTIVE' AND kyb_status='VERIFIED'").get(row.owner));
  if(option==='3'){
    if(!action)return con('Payroll financing\nEnter your email for a Payroll activation link.'+(active?'\nOr Enter amount in KES for overdraft review.':'')+'\n0. Cancel');
    if(!/^\d+$/.test(action))return answers.length?invalid:inviteFinance(db,row,'PAYROLL',action,phone);
    return active?reviewMenu(db,row,session,sequence,quote):invalid;
  }
  if(option!=='2')return invalid;
  if(!action)return con('Working Capital\n1. Apply for Working Capital\n2. Repay Working Capital\n0. Exit');
  if(action==='1'){
    if(!answers.length)return con('Apply for Working Capital\nEnter your email for an SME activation link:\n0. Cancel');
    return answers.length!==1?invalid:answers[0]==='0'?cancel:inviteFinance(db,row,'WORKING_CAPITAL',answers[0],phone);
  }
  if(action!=='2')return invalid;
  if(!active)return end('Complete company verification through Payroll financing first. Call 0722 592 592 for help.');
  if(row.portal!=='CLIENT'&&!director)return end('Use the registered borrower number and ID. Employee access does not include employer loan balances.');
  const user=db.prepare("SELECT id,role,role_id,portal FROM users WHERE id=? AND status='ACTIVE'").get(row.user);
  if(!user || !resolveUserAccess(db,user as {id:string;portal:string;role:string;role_id:string|null}).capabilities.canPay)
    return end('Your account does not have payment permission. Call MKASH on 0722 592 592.');
  const list=debts(db,row);
  if(!list.length)return end('No outstanding Working Capital principal available for repayment. Help: 0722 592 592.');
  const binding=proof(key,row.user,row.source,list);
  // Page selections are part of the cumulative Tilil transcript. A changed list invalidates the quote.
  let offset=0;
  while(answers[0]==='98'){offset+=3;answers.shift();}
  if(offset>=list.length)return invalid;
  const [choice,amount,confirm,...extra]=answers;
  if(!choice){
    if(offset && binding!==quote)return changed;
    const lines=list.slice(offset,offset+3).map((d,i)=>(i+1)+'. '+d.ref.slice(-15)+' '+formatKes(d.balance));
    return {...con(['Repay principal',...lines,...(offset+3<list.length?['98. More']:[]),'0. Cancel'].join('\n')),quoteId:binding};
  }
  if(choice==='0'||amount==='0'||confirm==='2')return cancel;
  if(!/^[1-3]$/.test(choice)||extra.length)return invalid;
  const debt=list[offset+Number(choice)-1];
  if(!debt)return invalid;
  const selection=proof(binding,debt.id,debt.draw);
  if(!amount)return quote===binding?{...con(debt.ref.slice(-24)+'\nEnter whole KES up to '+Math.floor(debt.balance/100)+'\n0. Cancel'),quoteId:selection}:changed;
  const cents=Number(amount)*100;
  if(!/^[1-9]\d{0,8}$/.test(amount)||cents>debt.balance||drawdownPaymentError(db,debt.id,debt.draw,cents))
    return end('Invalid amount. Use whole KES within your outstanding balance.');
  const confirmation=proof(selection,phone,cents);
  if(!confirm)return quote===selection?{...con('Repay '+formatKes(cents)+' to '+debt.ref.slice(-24)+' via M-PESA on ***'+phone.slice(-4)+'?\n1. Send prompt\n2. Cancel'),quoteId:confirmation}:changed;
  if(confirm!=='1'||confirmation!==quote)return changed;
  const cfg=resolveDarajaConfig(db);
  if(!cfg.isLiveConfigured||cfg.baseUrl!=='https://api.safaricom.co.ke'||cfg.shortcode!=='4201785'||
    !canSettleStk(cfg,'FACILITY_REPAYMENT')||cfg.webhookSecret.length<32||
    cfg.callbackUrl!=='https://app.mkash.co.ke/api/mpesa/stk/callback?token='+encodeURIComponent(cfg.webhookSecret))return unavailable;
  const id=newId('us'),now=nowNairobiISO();
  const claimed=runInTx(db,()=>{
    if(db.prepare(`SELECT 1 FROM ussd_stk_dispatch WHERE session_hash=? OR (facility_id=? AND state IN ('SENDING','UNKNOWN'))
      UNION ALL SELECT 1 FROM mpesa_stk_requests WHERE facility_id=? AND status='PENDING'`).get(key,debt.id,debt.id))return false;
    if(limited(db,'ussd-stk:'+row.user,3,900000))return false;
    db.prepare(`INSERT INTO ussd_stk_dispatch(id,session_hash,actor,source,facility_id,drawdown_id,amount_cents,created_at,state)
      VALUES(?,?,?,?,?,?,?,?,'SENDING')`).run(id,key,row.user,row.source,debt.id,debt.draw,cents,now);
    return true;
  });
  if(!claimed)return end('Check your last request before retrying. No new prompt sent. Help: 0722 592 592.');
  try{
    const msisdn=phone.slice(1);
    const p=await dispatchDarajaStkPush(cfg,{phoneMsisdn:msisdn,amountKes:cents/100,accountReference:debt.facility_no,transactionDesc:'Repay '+debt.ref});
    if(p.darajaMode!=='LIVE_DARAJA'||!p.checkoutRequestId||!p.merchantRequestId)throw Error('Missing confirmation');
    runInTx(db,()=>{
      const stk=newId('stk');
      db.prepare(`INSERT INTO mpesa_stk_requests(id,checkout_request_id,merchant_request_id,portal,payment_purpose,
        obligor_type,obligor_id,obligor_name,facility_id,drawdown_id,phone_msisdn,account_reference,amount_cents,daraja_mode,status,initiated_by,created_at)
        VALUES(?,?,?,?,'FACILITY_REPAYMENT',?,?,?,?,?,?,?,?,'LIVE_DARAJA','PENDING',?,?)`)
        .run(stk,p.checkoutRequestId,p.merchantRequestId,row.portal,debt.obligor_type,debt.obligor_id,debt.obligor_name,debt.id,debt.draw,msisdn,debt.facility_no,cents,row.user,now);
      db.prepare("UPDATE ussd_stk_dispatch SET state='SUBMITTED',stk_id=? WHERE id=?").run(stk,id);
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,created_at)
        VALUES(?,?,?,?,?,?,'USSD_STK_REQUESTED','MPESA_STK',?,'Working Capital repayment prompt requested',?)`)
        .run(newId('aud'),id,row.user,row.role,row.portal,row.sme,stk,now);
    });
    return end('Check your M-PESA prompt for '+formatKes(cents)+'. Enter your PIN only in M-PESA. Await the receipt.');
  }catch(err){
    const rejected=err instanceof StkRejected;
    db.prepare('UPDATE ussd_stk_dispatch SET state=? WHERE id=?').run(rejected?'REJECTED':'UNKNOWN',id);
    return rejected?unavailable:end('Prompt status unknown. Do not pay again. Call 0722 592 592 with ref '+id+'.');
  }
}
