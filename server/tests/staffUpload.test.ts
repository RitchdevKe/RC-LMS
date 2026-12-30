import test from 'node:test';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import assert from 'node:assert/strict';
import { columns, NO_VALUE, staffFromTable, TOO_LONG, type Member } from '../../client/src/portals/sme/rollCallRows.js';

const table = (...rows: string[][]) => rows.map((cells, i) => ({ line: i + 1, cells }));
const person = (p: Partial<Member> = {}): Member => ({ revision: 'v1', id: 'emp_a', name: 'Test One', idNo: '11111111', phone: '+254700000001', salary: '30000.00', email: 'one@example.test', status: '', channel: 'BANK', account: '0123456', bank: 'KCB', ...p });
const head = ['No.', 'Employee Name', 'ID Number', 'Phone No.', 'Gross Salary', 'Net Pay'];

test('Staff upload reads an employer\'s own Excel layout, and keeps what the file does not mention', () => {
  const read = staffFromTable(table(['ACME LTD'], ['Payroll January', '', ''], head,
    ['1', 'Test One', '11111111', '700000001', '50000', '41,250.50'],
    ['2', 'Test Two', '02222222', '254700000002', '60000', '28499.666666667'],
    ['', 'TOTAL', '', '', '110000', '69750.17']), [person(), person({ id: 'emp_b', idNo: '33333333' })], true);
  assert.deepEqual([read.added, read.updated, read.rows.length, read.salaryHeading], [1, 1, 3, 'Net Pay']);
  assert.deepEqual(read.rows[0], person({ phone: '0700000001', salary: '41250.50' }), 'bank details, email and status stay');
  assert.deepEqual([read.rows[2].idNo, read.rows[2].salary, read.rows[2].channel, read.rows[2].status], ['02222222', '28499.67', 'MPESA', '']);
});

test('Staff upload reads its own template back unchanged, and bank or Airtel details', () => {
  const p = person({ status: 'ACTIVE' });
  assert.deepEqual(staffFromTable(table(columns, [p.name, p.idNo, p.phone, '30000', p.email, 'ACTIVE', p.id, 'BANK', 'KCB', '0123456']), [p], true).rows, [p]);
  const names = ['First Name', 'Surname', 'National ID', 'Mobile', 'Net Salary (KES)', 'Payment Method', 'Bank', 'Account No'];
  const { rows } = staffFromTable(table(names, ['Ann', 'Test', '44444444', '0700000004', 'KES 20,000', 'Bank Transfer', 'Equity', '00 123-456'],
    ['Ben', 'Test', '55555555', '0700000005', '20000', 'Airtel Money', '', '730000005'], ['Cy', 'Test', '66666666', '0700000006', '20000', 'M-Pesa', '', '']), [], true);
  assert.deepEqual(rows.map((r) => [r.name, r.salary, r.channel, r.bank, r.account]), [['Ann Test', '20000.00', 'BANK', 'Equity', '00123456'], ['Ben Test', '20000.00', 'AIRTEL', '', '0730000005'], ['Cy Test', '20000.00', 'MPESA', '', '']]);
  // The older CSV layout still works.
  assert.equal(staffFromTable(table(['FullName', 'NationalID', 'Phone', 'NetSalaryKES', 'Channel', 'Account'], ['D Test', '77777777', '0700000007', '9000', 'MPESA', '0700000007']), [], true).added, 1);
});

test('Staff upload explains what is wrong and never guesses', () => {
  const good = ['1', 'Test Two', '22222222', '0700000002', '1', '20000'];
  const fails = (why: RegExp, rows: string[][], existing: Member[] = [], canAdd = true) => assert.throws(() => staffFromTable(table(...rows), existing, canAdd), why);
  fails(/net salary/, [['Name', 'ID No', 'Phone', 'Gross Salary'], ['A', '22222222', '0700000002', '1']]);
  fails(/Two columns look the same/, [['Name', 'ID No', 'Phone', 'Mobile', 'Net Pay'], good]);
  fails(/Row 3 - repeated National ID/, [head, good, good]);
  fails(/Row 2 - enter the National ID/, [head, ['1', 'Test Two', '', '0700000002', '1', '20000']]);
  fails(/below zero/, [head, ['1', 'Test Two', '22222222', '0700000002', '1', '-5']]);
  fails(/positive net salary/, [head, ['1', 'Test Two', '22222222', '0700000002', '1', '0']]);
  fails(/formula/, [head, ['1', 'Test Two', '22222222', '0700000002', '1', NO_VALUE]]);
  fails(/cannot add/, [head, good], [], false);
  fails(/another employee/, [[...head, 'Employee ref'], [...good, 'emp_a']], [person(), person({ id: 'emp_b', idNo: '22222222' })]);
  fails(/rounded/, [[...head, 'Bank', 'Account Number'], [...good, 'KCB', TOO_LONG]]);
  fails(/payment method/, [[...head, 'Payment Method'], [...good, 'Cowries']]);
  // Everything wrong is listed together, and one phone can never collect several salaries.
  const marked = [...head, 'Status'], on = (r: string[]) => [...r, 'ACTIVE'];
  fails(/3 problems[\s\S]*Rows 2, 3 have the same M-Pesa number[\s\S]*Row 4 - the net salary is below zero[\s\S]*Row 5 - enter the National ID/, [marked, on(good), on(['', 'B', '33333333', '0700000002', '', '100']), ['', 'C', '44444444', '0700000004', '', '-12900'], ['', 'D', 'x', '0700000005', '', '5']]);
  fails(/unknown employee reference/, [[...head, 'Employee ref'], [...good, 'emp_gone']]);
  const pair = [good, ['', 'B', '33333333', '0700000002', '', '100']];
  assert.match(staffFromTable(table(head, ...pair), [], true).warning, /Rows 2, 3 have the same/);
  fails(/Rows 2, 3 have the same/, [[...head, 'Status'], ...pair.map((r) => [...r, 'Active'])]);
  // A company's own staff numbers are not our references.
  const own = staffFromTable(table([...head, 'Employee ref'], [...good, 'TT001']), [person({ idNo: '22222222' })], true);
  assert.deepEqual([own.updated, own.ownRefs, own.rows[0].id], [1, 1, 'emp_a']);
  fails(/No employees/, [head, ['', 'Total', '', '', '', '20000']]);
});

test('The signed-in user carries their own company name, and Main users carry none', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const me = async (id: string) => (await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/auth/me`, { headers: { Authorization: 'Bearer ' + createSessionForUser(id) } })).json() as any).user;
  try {
    const own = db.prepare("SELECT s.trading_name n FROM users u JOIN smes s ON s.id=u.sme_id WHERE u.id='usr_sme1_app'").get()!.n;
    assert.ok(own);
    assert.equal((await me('usr_sme1_app')).companyName, own);
    assert.equal((await me('usr_admin_1')).companyName, null);
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});
