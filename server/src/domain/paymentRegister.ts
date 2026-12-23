import type {DatabaseSync} from 'node:sqlite';

type Row=Record<string,any>;
type Movement={id:string;direction:string;date:string;reference:string;channel:string;party:string;amount:number;account:string;source:string;match:string;journal?:string;posted:boolean};
export function paymentRegister(db:DatabaseSync){
 const lines=db.prepare(`SELECT l.id,l.subledger_ref,l.account_code,l.debit_cents,l.credit_cents,j.source_event_id event,j.source_module module,
  j.description,j.journal_no,j.posting_date,j.created_at,j.id jid,
  (SELECT x.subledger_ref FROM journal_lines x WHERE x.journal_id=j.id AND x.subledger_ref LIKE 'FAC:%' LIMIT 1) facref
  FROM journals j JOIN journal_lines l ON j.id=l.journal_id
  WHERE j.status='POSTED' AND j.source_event_id NOT LIKE 'OPENING_CAPITAL%' AND j.source_module<>'REVERSAL' AND l.account_code IN ('1010','1020','1021') AND (l.debit_cents>0 OR l.credit_cents>0) ORDER BY j.created_at DESC`).all() as Row[];
 const receipts=db.prepare(`SELECT r.*,a.account_no,f.facility_no,c.id c2b FROM payment_receipts r JOIN facilities f ON f.id=r.facility_id
   JOIN facility_payment_accounts a ON a.facility_id=f.id LEFT JOIN mpesa_c2b_transactions c ON c.receipt_id=r.id WHERE r.clearing_status='CLEARED'`).all() as Row[];
 const instructions=db.prepare(`SELECT p.*,coalesce(sa.account_no,a.account_no) account_no,b.id batch_id FROM payment_instructions p
   LEFT JOIN payroll_lines pl ON p.source_type='PAYROLL_LINE' AND pl.id=p.source_id
   LEFT JOIN payroll_batches b ON b.id=COALESCE(pl.batch_id,CASE WHEN p.source_type='PAYROLL_BATCH' THEN p.source_id END)
   LEFT JOIN facility_drawdowns d ON p.source_type='FACILITY_DRAWDOWN' AND d.id=p.source_id
   LEFT JOIN facility_payment_accounts a ON a.facility_id=COALESCE(d.facility_id,b.facility_id,p.source_id)
   LEFT JOIN salary_loan_accounts sa ON sa.advance_id=p.source_id
   WHERE p.status IN ('SUCCESS','CLEARED') AND p.channel<>'INTERNAL_NETTING'`).all() as Row[];
 const rec=db.prepare('SELECT * FROM reconciliation_entries').all() as Row[];
 const splits=db.prepare(`SELECT x.journal_id,'C2B_SUSP_'||max(c.id) paybill,group_concat(DISTINCT a.account_no) accounts,s.legal_name FROM advance_payment_allocations x
   JOIN salary_payment_accounts a ON a.advance_id=x.advance_id JOIN salary_advances sa ON sa.id=x.advance_id JOIN smes s ON s.id=sa.sme_id
   LEFT JOIN mpesa_c2b_transactions c ON c.reconciliation_id=x.statement_id GROUP BY x.journal_id`).all() as Row[];
 const invoices=db.prepare(`SELECT j.id,i.invoice_no,i.obligor_name,a.account_no FROM journals j JOIN audit_events e ON e.id=j.source_event_id
   JOIN invoices i ON i.id=e.entity_id LEFT JOIN salary_payment_accounts a ON a.advance_id=i.salary_advance_id WHERE j.source_module='INVOICE_SETTLEMENT'`).all() as Row[];
 const loans=new Map(db.prepare('SELECT a.account_no,f.id,f.obligor_name,f.facility_no FROM facility_payment_accounts a JOIN facilities f ON f.id=a.facility_id').all().map(f=>[f.id,f]));
 const batches=new Map(db.prepare('SELECT id,payroll_batch_id FROM facility_drawdowns').all().map(d=>[d.id,d.payroll_batch_id]));
 const out:Movement[]=[];
 const used=new Set<string>(),linked=new Set<string>();
 const key=(s:unknown)=>String(s||'').trim().toUpperCase();
 const same=(x:any,y:any)=>!!key(x)&&key(x)===key(y);
 const cash=(s:string)=>s.startsWith('MPESA')?'MPESA':s==='CHEQUE'?'BANK_TRANSFER':s;
 function add(m:Movement,entity?:string){
   const evidence=rec.filter(e=>e.direction===m.direction&&cash(e.channel)===cash(m.channel)&&e.amount_cents===m.amount&&
     (same(e.statement_ref,m.reference)||(entity&&e.matched_entity_id===entity)));
   const e=evidence.find(r=>r.match_status==='MATCHED')||evidence[0];
   if(e){
     evidence.forEach(r=>linked.add(r.id));
     if(e.match_status==='MATCHED'&&e.matched_entity_id)m.match='Matched';
     if(e.counterparty&&!m.party)m.party=e.counterparty;
     if(!m.account&&e.matched_ref&&e.match_status==='MATCHED')m.account=e.matched_ref;
   }
   out.push(m);
 }
 for(const l of lines){
   const inbound=l.debit_cents>0,direction=inbound?'INBOUND':'OUTBOUND';
   const amount=l.debit_cents||l.credit_cents,channel=l.account_code==='1021'?'AIRTEL':l.account_code==='1020'?'MPESA':'BANK_TRANSFER';
   const [facId,drawId]=String(l.facref||'').replace('FAC:','').split('|DRW:');
   const loan=loans.get(facId);
   const batch=l.module==='PAYROLL_FINANCING'?l.event:batches.get(drawId);
   if(!inbound&&batch){
     const group=instructions.filter(p=>p.batch_id===batch&&cash(p.channel)===channel&&!used.has(p.id));
     if(group.reduce((n,p)=>n+p.amount_cents,0)===amount){
       for(const i of group){
         used.add(i.id);
         add({id:i.id,direction,date:l.posting_date,reference:i.provider_ref||i.id,amount:i.amount_cents,channel:i.channel,
           party:i.counterparty_name,account:i.account_no||'',source:i.source_type,match:'Matched',journal:l.journal_no,posted:true},i.id);
       }
       continue;
     }
   }
   const r=inbound?receipts.find(r=>!used.has(r.id)&&r.amount_cents===amount&&(l.event==='RCP_CLEARED_'+r.id.toUpperCase()||cash(r.channel)===channel&&
      (l.event===r.id||l.event==='CLR-'+r.id||l.event==='C2B_'+r.c2b||same(r.external_ref,l.subledger_ref)))):undefined;
   const p=instructions.find(p=>p.direction===direction&&p.amount_cents===amount&&cash(p.channel)===channel&&!used.has(p.id)&&
     ((p.source_type==='FACILITY_DISBURSEMENT'&&p.source_id===facId&&l.module==='LOANS_CORE')||p.source_id===l.event||p.id===l.event||same(p.provider_ref,l.subledger_ref)));
   const split=splits.find(s=>s.journal_id===l.jid||s.paybill===l.event),inv=invoices.find(i=>i.id===l.jid);
   const item=r||p;
   if(item)used.add(item.id);
   const account=item?.account_no||split?.accounts||inv?.account_no||inv?.invoice_no||loan?.account_no||'';
   const suspense=l.event.startsWith('C2B_')&&!r&&!split;
   add({id:l.id,direction,date:l.posting_date,reference:r?.external_ref||p?.provider_ref||l.subledger_ref||l.journal_no,amount,
     channel:item?.channel||channel,party:r?.obligor_name||p?.counterparty_name||split?.legal_name||inv?.obligor_name||loan?.obligor_name||'',
     account,source:r?.receipt_no||p?.source_type||inv?.invoice_no||l.description,
     match:suspense?'Pending matching':account?'Matched':'Pending matching',journal:l.journal_no,posted:true},item?.id||l.jid);
 }
 for(const x of [...receipts,...instructions]){
   if(used.has(x.id))continue;
   add({id:x.id,direction:x.direction||'INBOUND',date:x.value_date||x.updated_at.slice(0,10),reference:x.external_ref||x.provider_ref||x.receipt_no||x.id,
    channel:x.channel,party:x.obligor_name||x.counterparty_name,amount:x.amount_cents,account:x.account_no||'',source:x.receipt_no||x.source_type,
    match:x.account_no?'Matched':'Pending matching',posted:true},x.id);
 }
 for(const e of rec){
   if(linked.has(e.id))continue;
   const linkedReceipt=receipts.find(r=>r.id===e.matched_entity_id);
   out.push({id:e.id,direction:e.direction,date:e.value_date,reference:e.statement_ref,channel:e.channel,party:e.counterparty,amount:e.amount_cents,
     account:linkedReceipt?.account_no||(e.match_status==='MATCHED'?e.matched_ref:'')||'',source:'Statement · '+e.match_status,posted:false,
     match:e.match_status==='MATCHED'&&e.matched_entity_id?'Matched':'Pending matching'});
 }
 return out.sort((a,b)=>b.date.localeCompare(a.date));
}
