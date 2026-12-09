# Ritch Capital — Integrated Financing Platform

Full-stack TypeScript implementation of the **Ritch Capital Master Software Architecture & Developer Functional Requirements** (Siscom Capital redevelopment), supporting all five stakeholder portals, four financing product families, double-entry accounting, and the official brand colour system.

## Brand Colour Palette
- **Primary Colour 1 – Purple**: Deep Royal Purple (`#310264`), Vibrant Purple (`#9403AC`)
- **Primary Colour 2 – Orange**: Golden Orange (`#FE9A02`), Rich Orange (`#F86805`)
- **Transition Colour – Magenta**: Deep Magenta (`#A30653`)

## Architecture & Portals
- **Backend (`server/`)**: Node.js + Express 5 + TypeScript + built-in SQLite (`node:sqlite`), integer-cent KES financial arithmetic, `Africa/Nairobi` timestamps, strict RBAC & SME tenant isolation, idempotent financial mutations, and balanced double-entry General Ledger.
- **Frontend (`client/`)**: React 19 + Vite + TypeScript + Tailwind CSS v4, preserving the Global Top Header, Collapsible Deep Royal Purple Left Sidebar (20-module Section 5 registry), and 4-tier Dashboard Overview.
- **Five Portals**: Admin Command Portal (20 modules incl. Testing Hub), Client Portal, SME Employer Portal, Employee Salary Advance Portal (+ interactive USSD `*658*3#` simulator), and Affiliate Portal.

## Quick Start
```bash
npm install
npm run build
npm test
npm run dev
```
- **API**: `http://localhost:4000/api/health`
- **Web App (dev)**: `http://localhost:5173`
- **Production single-server**: `npm run build && npm start` (serves built React app from `http://localhost:4000`)

### Staff USSD provider handoff

The signed-in staff simulator for `*658*3#` starts with the National ID prompt. The server matches the ID to the signed-in employee’s roster record before displaying salary information. It enforces the 15th through the 20th inclusive in Africa/Nairobi for production advance requests. Confirmation creates a queued payment instruction. Reconciled outbound evidence is required for disbursement and ledger posting.

Carrier connectivity is pending. To implement the gateway adapter, obtain the provider’s sandbox endpoint, authentication or signature scheme, session and caller-number fields, request and response examples, and retry/timeout rules. Map the authenticated provider caller to exactly one employee before applying the same ID and eligibility checks. Store provider credentials in the service secret environment and omit national IDs from gateway logs.
