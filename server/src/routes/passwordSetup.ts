import { Router, type Request } from 'express';
import { getDb } from '../db/index.js';
import { limited, portalHost } from '../domain/loginMfa.js';
import { completePasswordSetup, pendingSetup, sendPasswordSetupLink, setupSite } from '../domain/passwordSetup.js';
import { requireAuth, requirePortal } from '../middleware/auth.js';

export const passwordSetupRouter = Router();

// A link opens only on its own portal's site (any local site outside production).
function rightSite(req: Request, portal: string) {
  const host = portalHost(req);
  if (portal === 'AFFILIATE') return host ? host === 'ADMIN' : process.env.NODE_ENV !== 'production';
  return host ? host === portal : process.env.NODE_ENV !== 'production';
}

const gone = 'This setup link is invalid, expired or already used. Ask MKASH to send a new one.';

passwordSetupRouter.post('/send', requireAuth, requirePortal('ADMIN'), async (req, res) => {
  if (req.auth!.role !== 'SUPER_ADMIN' || req.auth!.isPreview)
    return void res.status(403).json({ error: 'Only a Super Admin can send password setup links.' });
  const userId = req.body?.userId;
  if (typeof userId !== 'string' || userId.length > 64) return void res.status(400).json({ error: 'Choose a login.' });
  const db = getDb();
  if (limited(db, 'setup-send:' + userId, 3, 900000))
    return void res.status(429).json({ error: 'Three links were already sent in 15 minutes. Try again later.' });
  try {
    const sent = await sendPasswordSetupLink(db, userId, { id: req.auth!.userId, role: req.auth!.role });
    res.json({ sent: true, email: sent.email });
  } catch (error) {
    res.status(error instanceof Error && /not found|Staff/.test(error.message) ? 400 : 503)
      .json({ error: error instanceof Error && /not found|Staff/.test(error.message) ? error.message : 'The setup email could not be sent. Try again in a few minutes.' });
  }
});

passwordSetupRouter.post('/check', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const db = getDb();
  if (limited(db, 'setup-check:' + req.ip, 30, 900000)) return void res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const row = pendingSetup(db, req.body?.token);
  if (!row || !rightSite(req, row.portal)) return void res.status(410).json({ error: gone });
  res.json({ email: row.email, portal: setupSite(row.portal)?.name || row.portal });
});

passwordSetupRouter.post('/complete', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const db = getDb();
  if (limited(db, 'setup-complete:' + req.ip, 20, 900000)) return void res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const row = pendingSetup(db, req.body?.token);
  if (!row || !rightSite(req, row.portal)) return void res.status(410).json({ error: gone });
  const result = completePasswordSetup(db, req.body.token, req.body?.password, req.body?.confirm);
  if (result.status !== 200) return void res.status(result.status).json({ error: result.error });
  res.json({ status: 'ACTIVE', email: result.email });
});
