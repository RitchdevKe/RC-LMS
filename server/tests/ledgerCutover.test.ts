import test from 'node:test';
import assert from 'node:assert/strict';
import {resetDbForTests} from '../src/db/index.js';
import {ensureChartOfAccounts,postJournal} from '../src/domain/ledgerEngine.js';

test('Journal numbering continues after the highest retained number across cutover gaps',()=>{
  const db=resetDbForTests(':memory:');
  ensureChartOfAccounts(db);
  const post=(sourceEventId:string)=>postJournal(db,{sourceEventId,sourceModule:'TREASURY',postedBy:'SYSTEM:test',
    description:'Numbering check',lines:[{accountCode:'1010',debitCents:100},{accountCode:'3010',creditCents:100}]});
  post('first');
  db.exec("UPDATE journals SET journal_no='JRN-000012'");
  post('next');
  assert.deepEqual(db.prepare('SELECT journal_no FROM journals ORDER BY journal_no').all().map(r=>r.journal_no),['JRN-000012','JRN-000013']);
});
