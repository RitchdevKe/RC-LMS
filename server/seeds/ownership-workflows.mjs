// Run against a new training database only. Financial workflows use the application engines.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openSync, closeSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { getDb } from '../dist/db/index.js';
import { createApp } from '../dist/app.js';
import { createSessionForUser } from '../dist/middleware/auth.js';
import { requestSalaryAdvance, settleSalaryAdvance } from '../dist/domain/salaryAdvance.js';
import { preparePayrollBatch, approvePayrollBatchBySme, releasePayrollBatch } from '../dist/domain/payrollEngine.js';
import { todayNairobiISO } from '../dist/domain/money.js';

if (!process.argv[2]) throw Error('Supply a new training database path');
const file = resolve(process.argv[2]);
closeSync(openSync(file, 'wx', 0o600));
const db = getDb(file);
const server = createServer(createApp());
db.exec('CREATE TABLE training_source_files (filename TEXT PRIMARY KEY, contents TEXT NOT NULL, sha256 TEXT NOT NULL)');
function sourceFile(filename, payload) {
  const contents=JSON.stringify(payload,null,2);
  const sha256=createHash('sha256').update(contents).digest('hex');
  db.prepare('INSERT INTO training_source_files VALUES(?,?,?)').run(filename,contents,sha256);
  return {filename,sha256};
}
const traces = [];
const one = (sql, ...args) => {
  const rows = db.prepare(sql).all(...args);
  assert.equal(rows.length, 1, sql);
  return rows[0];
};
const trace = (historical, workflow, evidence) => traces.push({historical, workflow, evidence});
const admin = 'usr_admin_1';
const token = createSessionForUser(admin);
await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
async function api(path, body, method='POST') {
  const response = await fetch('http://127.0.0.1:'+server.address().port+'/api'+path, {
    method, headers:{Authorization:'Bearer '+token, 'Content-Type':'application/json'}, body:JSON.stringify(body)
  });
  const result = await response.json();
  assert.ok(response.ok, path+' '+JSON.stringify(result.error));
  return result;
}
function event(action,id) {
  return one('SELECT a.id,a.actor_user_id FROM audit_events a JOIN users u ON u.id=a.actor_user_id WHERE action=? AND entity_id=?',action,id);
}
try {
  for (const [i,historical] of ['cmp_0367de60bb2c','cmp_bacc45d7db52'].entries()) {
    const {campaign} = await api('/crm/campaigns',{name:'Training ownership campaign '+(i+1),channel:'LINKEDIN_B2B',budgetKes:10000});
    const audit = event('CAMPAIGN_CREATED',campaign.id);
    assert.equal(audit.actor_user_id,admin);
    trace(historical,'Campaign creation',{campaign:campaign.id, creation:audit.id, owner:audit.actor_user_id});
  }
  for (const [historical,owner,status] of [['stsk_seed_1','usr_credit_1','IN_PROGRESS'],['stsk_seed_4','usr_finance_1','COMPLETED']]) {
    const {caseItem} = await api('/operations/support-cases',{subject:'Training ownership '+historical,description:'Seed case for assignment verification',
      category:'BILLING_QUERY',priority:'HIGH',portal:'SME',requesterType:'SME',requesterId:'sme_1',requesterName:'Savanna Fiber Ltd'});
    const {task} = await api('/operations/support-tasks',{title:'Training task '+historical,linkedCaseId:caseItem.id,assignedTo:owner});
    await api('/operations/support-tasks/'+task.id,{status:'IN_PROGRESS'},'PATCH');
    if(status==='COMPLETED') await api('/operations/support-tasks/'+task.id,{status},'PATCH');
    const row=one(`SELECT c.id AS source_case,c.requester_id,t.id AS task,t.status,u.id AS owner FROM support_tasks t
      JOIN support_cases c ON c.id=t.linked_case_id JOIN users u ON u.id=t.assigned_user_id WHERE t.id=?`,task.id);
    assert.deepEqual([row.source_case,row.requester_id,row.owner,row.status],[caseItem.id,'sme_1',owner,status]);
    trace(historical,'Support assignment',row);
  }
  for (const [historical,borrower,type,family] of [
    ['app_pending_1','sme_1','SME','DIGITAL_INFRASTRUCTURE'],['app_pending_2','sme_2','SME','DIGITAL_INFRASTRUCTURE'],
    ['app_pending_3','ind_1','INDIVIDUAL','WORKING_CAPITAL'],['app_3f203e1c2408','sme_1','SME','DIGITAL_INFRASTRUCTURE']]) {
    const packet=sourceFile(historical+'.txt',{kind:'Synthetic KYC verification',subjectType:type,subjectId:borrower,issuer:'Training registry',reference:'TRAINING-'+historical});
    const {document} = await api('/crm/kyc/documents',{subjectType:type,subjectId:borrower,docType:'TRAINING_KYC',
      title:'Training evidence '+historical,fileName:packet.filename});
    await api('/crm/kyc/documents/'+document.id+'/verify',{status:'VERIFIED',notes:'Synthetic training evidence for '+borrower});
    let application, origin;
    if(historical==='app_3f203e1c2408'){
      const {opportunity}=await api('/crm/opportunities',{smeId:borrower,title:'Training credit conversion',productFamily:family,proposedAmountKes:500000});
      ({application}=await api('/crm/opportunities/'+opportunity.id+'/convert',{}));
      const audit=one("SELECT id FROM audit_events WHERE entity_id=? AND action='OPPORTUNITY_CONVERTED' AND json_extract(after_json,'$.appId')=? AND actor_user_id=?",opportunity.id,application.id,admin);
      origin={opportunity:opportunity.id,event:audit.id};
    } else {
      ({application}=await api('/credit/applications',{borrowerType:type,borrowerId:borrower,productFamily:family,requestedAmountKes:500000,purpose:'Training ownership '+historical}));
      origin={event:event('CREDIT_APPLICATION_SUBMITTED',application.id).id};
    }
    const snapshot=one('SELECT * FROM application_submission_sources WHERE application_id=?',application.id);
    const product=one('SELECT * FROM products WHERE id=?',snapshot.product_id);
    assert.deepEqual([snapshot.borrower_id,snapshot.borrower_type,product.family,snapshot.product_version,snapshot.interest_rate_bps],
      [borrower,type,family,product.version,product.interest_rate_bps]);
    assert.ok(JSON.parse(snapshot.documents_json).some(d=>d.id===document.id && d.version===document.version && d.status==='VERIFIED'));
    assert.equal(one('SELECT subject_id FROM documents WHERE id=?',document.id).subject_id,borrower);
    trace(historical,'Credit submission',{...origin,application:application.id,owner:borrower,packet,document:document.id,documentVersion:document.version,
      product:product.id,productVersion:product.version,interestBps:snapshot.interest_rate_bps,interestPeriod:snapshot.interest_period});
  }
  const day=todayNairobiISO();
  const advance=requestSalaryAdvance(db,{employeeId:'emp_1',requestedAmountCents:100000,channel:'EMPLOYEE_PORTAL',actorUserId:'usr_emp_1',overrideDayOfMonth:16});
  const instruction=one("SELECT * FROM payment_instructions WHERE source_type='SALARY_ADVANCE' AND source_id=?",advance.id);
  const ref='TRAINING-OWNERSHIP-STATEMENT-01';
  const statement={statementRef:ref,channel:'MPESA',direction:'OUTBOUND',valueDate:day,counterparty:'+254714556677',amountKes:925,notes:'Training provider statement'};
  const statementFile=sourceFile('provider-statement.json',statement);
  await api('/finance/reconciliations/import',statement);
  settleSalaryAdvance(db,instruction.id,ref,'usr_finance_1');
  const payout=one(`SELECT a.id AS advance,a.employee_id AS employee,r.sme_id AS employer,r.id AS roster,r.approved_by AS roster_approver,
    n.id AS salary_snapshot,p.id AS instruction,e.statement_ref AS statement,e.amount_cents AS net_cents,j.id AS journal
    FROM salary_advances a JOIN net_salary_snapshots n ON n.id=a.snapshot_id AND n.employee_id=a.employee_id
    JOIN employee_roster_periods r ON r.id=n.roster_period_id AND r.sme_id=a.sme_id AND r.status='CONFIRMED'
    JOIN payment_instructions p ON p.source_id=a.id AND p.source_type='SALARY_ADVANCE' AND p.status='SUCCESS'
    JOIN reconciliation_entries e ON e.matched_entity_id=p.id AND e.match_status='MATCHED' AND e.amount_cents=p.amount_cents
    JOIN journals j ON j.source_event_id=a.id AND j.source_module='SALARY_ADVANCE' AND j.status='POSTED' WHERE a.id=?`,advance.id);
  assert.deepEqual([payout.employee,payout.employer,payout.net_cents,payout.statement],['emp_1','sme_1',92500,ref]);
  trace('sa_seed_1','Salary advance settlement',{...payout,statementFile});
  const salaries=db.prepare("SELECT employee_id AS employeeId,net_salary_cents AS netSalaryCents FROM net_salary_snapshots WHERE sme_id='sme_1' AND period_label='2026-11' ORDER BY employee_id").all();
  assert.equal(salaries.length,5);
  const input=[60000,48000,75000,42000,90000].map((kes,i)=>({employeeId:'emp_'+(i+1),netSalaryCents:kes*100}));
  const payrollFile=sourceFile('employer-payroll.json',{employer:'sme_1',period:'2026-11',rows:input});
  assert.deepEqual(salaries.map(row=>({...row})),input);
  const {batch}=preparePayrollBatch(db,{smeId:'sme_1',facilityId:'fac_pf_1',periodLabel:'2026-11',preparedBy:'usr_sme1_prep',lines:input});
  approvePayrollBatchBySme(db,{smeId:'sme_1',batchId:batch.id,approverUserId:'usr_sme1_app'});
  releasePayrollBatch(db,{batchId:batch.id,siscomApproverUserId:admin,disbursementDateISO:day});
  const posted=one("SELECT * FROM payroll_batches WHERE id=? AND status='DISBURSED'",batch.id);
  const lines=db.prepare(`SELECT l.id,l.employee_id,l.net_salary_cents,l.sa_deduction_cents,l.net_payout_cents FROM payroll_lines l
    JOIN sme_employees e ON e.id=l.employee_id AND e.sme_id=? WHERE l.batch_id=? AND l.payout_status='PAID' ORDER BY e.id`).all(posted.sme_id,batch.id);
  assert.equal(lines.length,5);
  for(const [i,line] of lines.entries()){
    assert.deepEqual([line.employee_id,line.net_salary_cents],[salaries[i].employeeId,salaries[i].netSalaryCents]);
    assert.equal(line.net_payout_cents,line.net_salary_cents-line.sa_deduction_cents);
  }
  assert.equal(lines.reduce((a,l)=>a+l.net_payout_cents,0),posted.total_payout_cents);
  const journal=one("SELECT id FROM journals WHERE source_module='PAYROLL_FINANCING' AND source_event_id=? AND status='POSTED'",batch.id);
  trace('pb_seed_1','Payroll release',{payrollFile,batch:batch.id,employer:posted.sme_id,preparedBy:posted.prepared_by,approvedBy:posted.approved_by_sme,
    releasedBy:posted.approved_by_siscom,lines,payoutCents:posted.total_payout_cents,journal:journal.id});
  for(const [historical,type,id] of [['com_1','PAYROLL_JOURNAL',journal.id],['com_3','SALARY_ADVANCE',advance.id]]){
    const commission=one(`SELECT c.id,c.source_type,c.source_id,c.disbursement_date,c.commission_base_cents,c.rate_bps,c.commission_amount_cents,
      r.id AS referral,r.sme_id AS employer,a.id AS owner FROM commission_accruals c JOIN affiliate_referrals r ON r.id=c.referral_id
      AND r.attribution_status='APPROVED' AND r.sme_id=c.sme_id JOIN affiliates a ON a.id=r.affiliate_id AND a.id=c.affiliate_id
      WHERE c.source_type=? AND c.source_id=?`,type,id);
    const principal=type==='SALARY_ADVANCE'?advance.requested_amount_cents:one("SELECT SUM(debit_cents) AS cents FROM journal_lines WHERE journal_id=? AND account_code='1220'",id).cents;
    assert.deepEqual([commission.commission_base_cents,commission.employer,commission.owner,commission.disbursement_date],[principal,'sme_1','aff_1',day]);
    assert.equal(commission.commission_amount_cents,Math.round(principal*commission.rate_bps/10000));
    trace(historical,'Commission attribution',commission);
  }
  assert.equal(new Set(traces.map(t=>t.historical)).size,12);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(one('PRAGMA integrity_check').integrity_check,'ok');
  db.prepare('DELETE FROM sessions WHERE token=?').run(token);
  writeFileSync(file+'.json',JSON.stringify({dataset:'ownership-training-v1',verifiedAt:new Date().toISOString(),traces},null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Verified 12 ownership workflows.');
} finally {
  await new Promise(ok=>server.close(ok));
  db.close();
}
