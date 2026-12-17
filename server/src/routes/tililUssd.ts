import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { applyB2cCallback, initiateB2cDisbursement } from '../domain/mpesaDaraja.js';
import { seedDatabase } from '../db/seed.js';
import { getDb, openIsolatedDatabase, isIsolatedDatabase } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { limited } from '../domain/loginMfa.js';
import { validateKenyanPhone } from '../domain/money.js';
import { advanceMenu, welcomeScreen, type MenuReply } from './employee.js';

type Session = {
  expires: number; caller: string; identity?: string; employee?: string; user?: string;
  sessionId?: string; quoteId?: string; sequence: string; last: string; reply: MenuReply;
};
// One application process serves all four ports. Restarting requires a fresh dial.
const sessions = new Map<string, Session>();
const expired = 'END Session expired. Please dial again.';
const denied = 'END Unable to verify your identity. Please dial again.';

// The QA number only selects a synthetic fixture. It is never proof of identity.
// Neither the payment dispatcher nor the portals can access this private handle.
const qaToken = randomBytes(32).toString('hex');
const qaPhone = '+254714556677';
const qaId = '90000001';
let rehearsal: ReturnType<typeof openIsolatedDatabase> | undefined;
function rehearsalDb() {
  if (!rehearsal) {
    const db = openIsolatedDatabase();
    try {
      withProvenanceActor('SYSTEM:ussd-rehearsal', () => {
        seedDatabase(db);
        db.prepare("UPDATE sme_employees SET national_id=?, payout_account='+254700000000' WHERE id='emp_1'").run(qaId);
      });
      rehearsal = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return rehearsal;
}

function roster(db: ReturnType<typeof getDb>, phone: string) {
  const rows = db.prepare(`
    SELECT e.id, e.national_id, u.id AS user_id FROM sme_employees e
    JOIN users u ON u.employee_id=e.id AND u.sme_id=e.sme_id
    WHERE e.status='ACTIVE' AND u.status='ACTIVE' AND u.portal='EMPLOYEE'
      AND e.phone IN (?,?,?)
    LIMIT 2`).all(phone,phone.slice(1),'0'+phone.slice(4));
  return rows.length===1 ? rows[0] : undefined;
}

async function simulatePayout(db: ReturnType<typeof openIsolatedDatabase>, quote: string) {
  if (!isIsolatedDatabase(db)) throw new Error('Requires an isolated database.');
  const row = db.prepare(`SELECT a.* FROM ussd_advance_quotes q JOIN salary_advances a ON a.id=q.advance_id
    WHERE q.id=? AND a.status='REQUESTED' AND a.channel='USSD'`).get(quote)!;
  const {transaction} = await initiateB2cDisbursement(db,{
    sourceType:'SALARY_ADVANCE', sourceId:String(row.id), commandId:'SalaryPayment',
    actorUserId:'usr_finance_1', actorRole:'FINANCE_TREASURY', recipientName:String(row.employee_name),
    amountKes:Number(row.net_payout_cents)/100, phone:'+254700000000'
  });
  const receipt='TEST'+String(row.advance_no).slice(-6);
  applyB2cCallback(db,{conversationId:transaction.conversation_id,originatorConversationId:transaction.originator_conversation_id,
    amountKes:transaction.amount_cents/100, resultCode:0,resultDesc:'Isolated rehearsal',mpesaReceiptNo:receipt});
  return receipt;
}

// Main's Nginx replaces X-Real-IP with the connection peer. Do not
// trust any forwarded address on direct connections to the Node ports.
const gateways = new Map([
  ['185.240.51.122', 'tilil-1'],
  ['185.240.51.50', 'tilil-2'],
  ['197.248.122.31', 'tilil-3'],
]);
export function tililGateway(peer?: string, realIp?: string) {
  if (peer !== '127.0.0.1' && peer !== '::ffff:127.0.0.1' && peer !== '::1') return;
  return gateways.get(realIp ?? '');
}

export const tililUssd: RequestHandler = async (req,res) => {
  res.type('text/plain').set('Cache-Control','no-store');
  // All portals share the API router. Only Main receives Tilil callbacks.
  if (req.hostname?.toLowerCase() !== 'app.mkash.co.ke') {
    res.status(404).send('END Service unavailable.');
    return;
  }
  if (process.env.NODE_ENV === 'production' || process.env.ENABLE_PORTAL_PORTS === 'true') {
    const gateway = tililGateway(req.socket.remoteAddress, req.get('X-Real-IP'));
    // Hidden by Nginx and recorded only as a label in the private callback log.
    res.set('X-Mkash-Gateway', gateway ?? 'blocked');
    if (!gateway) {
      res.status(403).send('END Service unavailable.');
      return;
    }
  }
  const {SESSIONID, USSDCODE, NETWORK, MSISDN, INPUT: raw} = req.query;
  const shared = USSDCODE === '*658#';
  const phone = typeof MSISDN==='string' && validateKenyanPhone(MSISDN);
  if (req.method!=='GET' || (!shared && USSDCODE!=='*658*3#') || !phone ||
      typeof SESSIONID!=='string' || !/^[\w.:-]{1,128}$/.test(SESSIONID) ||
      typeof NETWORK!=='string' || !/^[\w-]{1,32}$/.test(NETWORK) ||
      typeof raw!=='string' || !/^[\d.*]{0,66}$/.test(raw)) {
    res.status(400).send('END Invalid request.');
    return;
  }
  // Tilil sends the shared root and service selection separately.
  const start = shared ? raw === '3' : raw === '';
  const mode = process.env.TILIL_USSD_INPUT;
  const checkOnly = process.env.TILIL_USSD_CHECK_ONLY === 'true';
  const qaNumber = process.env.TILIL_USSD_QA_PHONE;
  const qa = checkOnly && !!qaNumber && validateKenyanPhone(qaNumber) === phone &&
    Date.parse(process.env.TILIL_USSD_QA_UNTIL || '') > Date.now() && mode === 'cumulative' && shared;
  if (checkOnly && !qa) {
    if (start) res.send('CON MKASH Salary Advance\nConnection test only. Advances unavailable.\n0. Exit');
    else if (raw==='0' || (shared && raw==='3*0')) res.send('END MKASH connection test complete.');
    else res.send('END Service unavailable.');
    return;
  }
  const token = qa ? qaToken : process.env.TILIL_USSD_TOKEN;
  if (!token || token.trim().length < 32 || !['single','cumulative'].includes(mode || '') ||
      (!qa && (qaNumber || process.env.TILIL_USSD_ENABLED !== 'true' || process.env.TILIL_USSD_RESPONSE !== 'plain'))) {
    res.status(503).send('END Service unavailable.');
    return;
  }
  if (!qa) {
    const auth = Buffer.from(req.get('authorization') || '');
    const expected = Buffer.from('Bearer '+token);
    if (auth.length!==expected.length || !timingSafeEqual(auth,expected)) {
      res.status(401).send('END Unauthorized.');
      return;
    }
  }
  if (shared && mode==='cumulative' && !start && !/^3\*[0-9]/.test(raw)) {
    res.send(expired);
    return;
  }
  const INPUT = start ? '' : shared && mode==='cumulative' && raw.startsWith('3*') ? raw.slice(2) : raw;
  const hash = (v:string) => createHmac('sha256',token).update(v).digest('hex');
  const key = hash('session:'+USSDCODE+':'+SESSIONID);
  const caller = hash(NETWORK+':'+phone);
  const last = hash('input:'+INPUT);
  const now = Date.now();
  const render = (r:MenuReply) => {
    const screen = qa ? 'TEST - no funds\n'+r.screen.replace('Net payout pending:', 'Simulated net:') : r.screen;
    return r.type+' '+screen;
  };
  try {
    for (const [id,s] of sessions) if (s.expires<=now) sessions.delete(id);
    const s = sessions.get(key);
    const db = qa ? rehearsalDb() : getDb();
    if (!s) {
      if (!start || sessions.size>=5000 || limited(db,'ussd:'+phone,10,300000)) {
        res.send(expired);
        return;
      }
      const reply = welcomeScreen();
      if (qa) reply.screen = 'MKASH Salary Advance\nEnter test ID '+qaId+' only.\n0. Exit';
      sessions.set(key,{expires:now+300000,caller,sequence:'',last,reply});
      res.send(render(reply));
      return;
    }
    if (s.caller!==caller) { res.send(expired); return; }
    if (s.reply.type==='END') { res.send(s.last===last ? render(s.reply) : expired); return; }
    const stop = (message:string) => { sessions.delete(key); res.send(message); };
    if (!s.sessionId && INPUT==='0') return stop('END Session ended.');
    if (s.last===last && !s.sessionId) { res.send(render(s.reply)); return; }
    const row = roster(db, qa ? qaPhone : phone);
    if (!row || (s.employee && (row.id!==s.employee || row.user_id!==s.user ||
        hash('id:'+row.national_id)!==s.identity))) return stop(denied);
    if (s.last===last) { res.send(render(s.reply)); return; }
    const user = String(row.user_id);
    const employee = String(row.id);
    let nationalId: string|undefined;
    if (!s.sessionId) {
      if (!/^\d{1,20}$/.test(INPUT) || INPUT!==row.national_id) return stop(denied);
      nationalId=INPUT;
      s.identity=hash('id:'+INPUT);
      s.employee=employee;
      s.user=user;
    } else {
      let input=INPUT;
      if (mode==='cumulative') {
        const previous = String(row.national_id)+(s.sequence?'*'+s.sequence:'')+'*';
        if (!INPUT.startsWith(previous)) return stop(expired);
        input=INPUT.slice(previous.length);
      }
      if (!input || input.includes('*')) return stop(expired);
      s.sequence=s.sequence ? s.sequence+'*'+input : input;
    }
    const reply = withProvenanceActor(user,()=>advanceMenu(employee,user,{
      inputSequence:s.sequence,nationalId,sessionId:s.sessionId,quoteId:s.quoteId
    },db,true));
    if (reply.status || reply.screen.startsWith('Declined:')) return stop('END Request unavailable. Contact support.');
    if (qa && s.quoteId && reply.screen.startsWith('REQUEST RECEIVED')) {
      const receipt = await simulatePayout(db,s.quoteId);
      reply.screen += '\nSimulated B2C: '+receipt;
    }
    s.sessionId=reply.sessionId || s.sessionId;
    s.quoteId=reply.quoteId || s.quoteId;
    s.last=last;
    s.reply=reply;
    res.send(render(reply));
  } catch {
    sessions.delete(key);
    res.status(503).send('END Service unavailable. Check history before retrying.');
  }
};
