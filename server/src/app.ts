import { withProvenanceActor } from './db/provenance.js';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { apiRouter } from './routes/index.js';
import { allowsDemoData, getDb } from './db/index.js';
import { seedDatabase } from './db/seed.js';

export function createApp(options?: { skipSeed?: boolean }) {
  const db = getDb();
  if (!options?.skipSeed && allowsDemoData(db)) {
    withProvenanceActor('SYSTEM:seed', () => seedDatabase(db));
  }

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '20mb' }));

  app.use('/api', (_req, _res, next) => withProvenanceActor('SERVICE:unauthenticated-request', next), apiRouter);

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
