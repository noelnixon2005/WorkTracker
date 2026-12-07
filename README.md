# WorkTracker

![React](https://img.shields.io/badge/React-Frontend-087EA4?style=flat-square) ![TypeScript](https://img.shields.io/badge/TypeScript-Application-3178C6?style=flat-square) ![Cloudflare](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square) ![D1](https://img.shields.io/badge/D1-SQLite-475569?style=flat-square)

A workforce and earnings management application designed to help users track shifts, estimated pay and working hours across multiple employers.

## Overview

WorkTracker began as a personal productivity project in August 2026. It combines shift scheduling, payroll estimation, calendar synchronisation and budgeting in a responsive progressive web application.

## Features

- Multi-employer shift tracking, active and inactive jobs, and shift history
- Weekly and fortnightly hours, configurable work-limit reference and study-period indicators
- Estimated payroll, loadings, pay cycles and budgeting calculator
- iCalendar import and synchronisation, including cancellation handling
- Push notification scheduling and home-screen PWA support
- Cloud-backed profile and shift synchronisation

## Architecture

| Layer | Technology |
| --- | --- |
| Frontend | React, TypeScript, Next.js-compatible Vinext, CSS |
| Backend | Cloudflare Workers |
| Storage | Cloudflare D1, SQLite, Drizzle ORM |
| Calendar | ical.js |
| Notifications | OneSignal |
| Build and testing | Vite, Node.js test runner |

### System overview

```mermaid
flowchart TD
    U["User / browser"] --> A["React + TypeScript PWA"]
    A --> P["Payroll and budgeting logic"]
    A --> R["Worker API routes"]
    R --> S["Authenticated state sync"]
    S --> D[("D1: versioned user state")]
    R --> C["Calendar parsing and sync"]
    R --> N["Notification planning"]
    N --> O["OneSignal"]
    R --> F["FX endpoint"]
```

The diagram describes the exported application at a high level; it is not a production deployment diagram.

### Repository guide

| Path | Responsibility |
| --- | --- |
| `app/page.tsx`, `app/globals.css` | Application UI and styling |
| `app/payroll.ts` | Earnings calculation logic |
| `app/api/` | Sync, calendar, FX and notification endpoints |
| `app/calendar/`, `app/notifications/` | Integration and reminder logic |
| `db/`, `drizzle/` | Database schema and migrations |
| `worker/`, `build/`, `scripts/` | Hosting and build integration |
| `public/` | PWA assets |
| `tests/` | Calendar, notifications and rendered HTML tests |

### State synchronisation

The sync API stores a JSON state payload per authenticated user in D1. A version counter supports optimistic concurrency: conflicting updates return HTTP 409 rather than silently overwriting newer state. See [sync route](app/api/sync/route.ts) and [schema](db/schema.ts).

## Source and setup status

This repository contains the version 63 source export. See [MIGRATION.md](MIGRATION.md) and [HOSTING.md](HOSTING.md) for environment setup and original hosting documentation.

The original application was hosted behind a private authentication gateway. A standalone deployment requires equivalent server-verified authentication, maintenance-route authorization, a fresh database, and private integration configuration. Do not deploy the exported Worker directly to the public internet.

For a local development environment, the export specifies Node.js 22.13+ on Linux (or WSL), with locked dependencies. Follow the [migration notes](MIGRATION.md) and [hosting requirements](HOSTING.md) before attempting a build.

```bash
npm ci
node --test tests/calendar.test.mjs tests/notifications.test.mjs
```

These are documented commands, not a claim that the current repository has passed CI. Standalone authentication, bindings and deployment still require engineering work.

Payroll and work-limit calculations are estimates and do not constitute tax or immigration advice.

## Privacy

No production shift records, payroll records, calendar subscription links, API credentials or database contents should be committed. Demo data must be fictional.

## Author

Noel Nixon — [GitHub profile](https://github.com/noelnixon2005)
