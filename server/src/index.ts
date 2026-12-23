import {deliverPaymentNotices} from './domain/paymentNotices.js';
import { deliverApprovals } from './domain/emailLinks.js';
import { sendRosterReminders } from './domain/rosterReminder.js';
import { startPageReviews } from './domain/pageReviewQueue.js';
import { withProvenanceActor } from './db/provenance.js';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './db/index.js';
import { runDueReportSchedules } from './routes/operations.js';
import { createApp,securityHeaders } from './app.js';

const PORT = Number(process.env.PORT || 4000);
const app = createApp();
startPageReviews(getDb());

const server = app.listen(PORT, () => {
  console.log(`MKASH API & Main Portal listening on http://localhost:${PORT}`);
});

const runReportJobs = () => {
  withProvenanceActor('SYSTEM_PAYMENT_NOTICE',()=>deliverPaymentNotices(getDb()))
    .catch(()=>console.error('Payment notice pending'));
  withProvenanceActor('SYSTEM_PAYROLL_KYB',()=>deliverApprovals(getDb()))
    .catch(()=>console.error('Payroll approval notice pending'));
  withProvenanceActor('SYSTEM_PAYROLL_REMINDER',()=>sendRosterReminders(getDb()))
    .catch(()=>console.error('Payroll reminder check failed'));
  try { withProvenanceActor('SYSTEM_REPORT_SCHEDULER', () => runDueReportSchedules(getDb())); }
  catch (error) { console.error('Report scheduler check failed', error); }
};
server.once('listening', runReportJobs);
const reportTimer = setInterval(runReportJobs, 60_000);
reportTimer.unref();
server.once('close', () => clearInterval(reportTimer));

// When running built production bundle (ENABLE_PORTAL_PORTS=true), also serve the 3 dedicated portals on 4001, 4002, 4003
if (process.env.ENABLE_PORTAL_PORTS === 'true') {
  const clientDist = path.resolve(process.cwd(), '../client/dist');
  const altClientDist = path.resolve(process.cwd(), 'client/dist');
  const distDir = fs.existsSync(clientDist) ? clientDist : fs.existsSync(altClientDist) ? altClientDist : null;

  const portalPorts: Array<{ port: number; mode: 'SME' | 'EMPLOYEE' | 'CLIENT' }> = [
    { port: 4001, mode: 'SME' },
    { port: 4002, mode: 'EMPLOYEE' },
    { port: 4003, mode: 'CLIENT' },
  ];

  for (const cfg of portalPorts) {
    const portalApp = express();
    portalApp.disable('x-powered-by');
    portalApp.use(securityHeaders);
    // Forward /api to the same Express API router via app
    portalApp.use('/api', (req, res, next) => {
      req.url = `/api${req.url}`;
      app(req, res, next);
    });
    if (distDir) {
      portalApp.use(
        express.static(distDir, {
          index: false,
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
      portalApp.get(/^(?!\/api).*/, (_req, res) => {
        const html = fs
          .readFileSync(path.join(distDir, 'index.html'), 'utf8')
          .replace(
            '<head>',
            `<head><script>window.__RITCH_PORTAL_MODE__='${cfg.mode}';</script>`
          );
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.type('html').send(html);
      });
    }
    portalApp.listen(cfg.port, () => {
      console.log(`MKASH ${cfg.mode} Portal listening on http://localhost:${cfg.port}`);
    });
  }
}
