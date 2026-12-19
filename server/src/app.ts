import { activateExistingStaff } from './domain/staffRegistration.js';
import { withProvenanceActor } from './db/provenance.js';
import express, {type RequestHandler} from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { apiRouter } from './routes/index.js';
import { allowsDemoData, getDb } from './db/index.js';
import { seedDatabase } from './db/seed.js';

export const securityHeaders:RequestHandler=(req,res,next)=>{
  res.set('X-Content-Type-Options','nosniff');
  res.set('Referrer-Policy','no-referrer');
  res.set('Content-Security-Policy',"frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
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
  app.use(express.json({ limit: '20mb' }));

  app.use('/api', (_req, _res, next) => withProvenanceActor('SERVICE:unauthenticated-request', next), apiRouter);

  // Never return stack traces or SQL messages: Express's default handler prints them unless NODE_ENV=production.
  app.use('/api', (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    const status = Number(err?.status || err?.statusCode);
    if (status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? 'Request is too large.' : 'The request could not be read.' });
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
