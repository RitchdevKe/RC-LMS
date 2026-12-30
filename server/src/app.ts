import { MAX_UPLOAD_MB, UPLOAD_BODY_LIMIT, UPLOAD_PATHS } from './domain/uploadLimit.js';
import { requireAuth } from './middleware/auth.js';
import { activateExistingStaff } from './domain/staffRegistration.js';
import { withProvenanceActor } from './db/provenance.js';
import express, {type RequestHandler} from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { apiRouter } from './routes/index.js';
import { allowsDemoData, getDb } from './db/index.js';
import { seedDatabase } from './db/seed.js';

// Scripts may only come from this site: no inline or third-party script can run in a portal.
// Styles allow inline attributes and Google Fonts; files and previews use blob: and data: URLs.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self' blob:",
  "worker-src 'self' blob:",
  "media-src 'self' blob:",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

export const securityHeaders:RequestHandler=(req,res,next)=>{
  res.set('X-Content-Type-Options','nosniff');
  res.set('Referrer-Policy','no-referrer');
  res.set('Content-Security-Policy',CONTENT_SECURITY_POLICY + (process.env.NODE_ENV==='production' ? '; upgrade-insecure-requests' : ''));
  if (req.path.startsWith('/api/')) res.set('Cache-Control','private, no-store');
  next();
};

export function createApp(options?: { skipSeed?: boolean }) {
  const db = getDb();
  activateExistingStaff(db);
  if (!options?.skipSeed && allowsDemoData(db)) {
    withProvenanceActor('SYSTEM:seed', () => seedDatabase(db));
  }

  const app = express();
  app.disable('x-powered-by');
  if (process.env.NODE_ENV !== 'production') {
    app.use(cors({origin:/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/}));
  }
  app.use(securityHeaders);
  const readJson = express.json({ limit: '20mb' });
  const readUpload = express.json({ limit: UPLOAD_BODY_LIMIT });
  app.use((req, res, next) => {
    if (!UPLOAD_PATHS.test(req.path)) return readJson(req, res, next);
    // Nobody signed out can make the server read a file this large.
    requireAuth(req, res, () => readUpload(req, res, next));
  });

  app.use('/api', (_req, _res, next) => withProvenanceActor('SERVICE:unauthenticated-request', next), apiRouter);

  // Never return stack traces or SQL messages: Express's default handler prints them unless NODE_ENV=production.
  app.use('/api', (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    const status = Number(err?.status || err?.statusCode);
    if (status >= 400 && status < 500) {
      res.status(status).json({ error: status !== 413 ? 'The request could not be read.' : UPLOAD_PATHS.test(req.originalUrl.split('?')[0]) ? `Choose a file of up to ${MAX_UPLOAD_MB} MB.` : 'Request is too large.' });
      return;
    }
    const constraint = /UNIQUE constraint failed/i.test(String(err?.message || ''));
    console.error('API request failed', err);
    res.status(constraint ? 409 : 500).json({ error: constraint ? 'This record already exists.' : 'Something went wrong. Please try again.' });
  });

  // Serve built frontend in production if available
  const clientDist = path.resolve(process.cwd(), '../client/dist');
  const altClientDist = path.resolve(process.cwd(), 'client/dist');
  const distDir = fs.existsSync(clientDist) ? clientDist : fs.existsSync(altClientDist) ? altClientDist : null;

  if (distDir) {
    app.use(
      express.static(distDir, {
        setHeaders(res, filePath) {
          const normalized = filePath.replace(/\\/g, '/');
          if (normalized.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (normalized.endsWith('/index.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          }
        },
      })
    );
    app.get(/^(?!\/api).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}
