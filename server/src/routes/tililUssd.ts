import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { getDb } from '../db/index.js';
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

function roster(phone: string) {
  const rows = getDb().prepare(`
    SELECT e.id, e.national_id, u.id AS user_id FROM sme_employees e
    JOIN users u ON u.employee_id=e.id AND u.sme_id=e.sme_id
    WHERE e.status='ACTIVE' AND u.status='ACTIVE' AND u.portal='EMPLOYEE'
      AND e.phone IN (?,?,?)
    LIMIT 2`).all(phone,phone.slice(1),'0'+phone.slice(4));
  return rows.length===1 ? rows[0] : undefined;
}

export const tililUssd: RequestHandler = (req,res) => {
  res.type('text/plain').set('Cache-Control','no-store');
  // All portals share the API router. Only Main receives Tilil callbacks.
  if (req.hostname?.toLowerCase() !== 'app.mkash.co.ke') {
    res.status(404).send('END Service unavailable.');
    return;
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
  // Connection checks never access payroll, start identity sessions or create instructions.
  if (process.env.TILIL_USSD_CHECK_ONLY === 'true') {
    if (start) res.send('CON MKASH Salary Advance\nConnection test only. Advances unavailable.\n0. Exit');
    else if (raw==='0' || (shared && raw==='3*0')) res.send('END MKASH connection test complete.');
    else res.send('END Service unavailable.');
    return;
  }
  const token = process.env.TILIL_USSD_TOKEN;
  const mode = process.env.TILIL_USSD_INPUT;
  if (process.env.TILIL_USSD_ENABLED !== 'true' || !token || token.trim().length < 32 ||
      !['single','cumulative'].includes(mode || '') || process.env.TILIL_USSD_RESPONSE !== 'plain') {
    res.status(503).send('END Service unavailable.');
    return;
  }
  const auth = Buffer.from(req.get('authorization') || '');
  const expected = Buffer.from('Bearer '+token);
  if (auth.length!==expected.length || !timingSafeEqual(auth,expected)) {
    res.status(401).send('END Unauthorized.');
    return;
  }
  const INPUT = start ? '' : shared && mode==='cumulative' && raw.startsWith('3*') ? raw.slice(2) : raw;
  const hash = (v:string) => createHmac('sha256',token).update(v).digest('hex');
  const key = hash('session:'+USSDCODE+':'+SESSIONID);
  const caller = hash(NETWORK+':'+phone);
  const last = hash('input:'+INPUT);
  const now = Date.now();
  const render = (r:MenuReply) => r.type+' '+r.screen;
  try {
    for (const [id,s] of sessions) if (s.expires<=now) sessions.delete(id);
    const s = sessions.get(key);
    if (!s) {
      if (!start || sessions.size>=5000 || limited(getDb(),'ussd:'+phone,10,300000)) {
        res.send(expired);
        return;
      }
      const reply = welcomeScreen();
      sessions.set(key,{expires:now+300000,caller,sequence:'',last,reply});
      res.send(render(reply));
      return;
    }
    if (s.caller!==caller) { res.send(expired); return; }
    if (s.reply.type==='END') { res.send(s.last===last ? render(s.reply) : expired); return; }
    const stop = (message:string) => { sessions.delete(key); res.send(message); };
    const row = roster(phone);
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
    }));
    if (reply.status || reply.screen.startsWith('Declined:')) return stop('END Request unavailable. Contact support.');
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
