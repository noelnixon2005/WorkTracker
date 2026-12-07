# WorkTracker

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

## Source and setup status

The version 63 source export has been recovered. Full source import is pending. Once imported, consult `MIGRATION.md` and the original hosting documentation for environment setup.

The original application was hosted behind a private authentication gateway. A standalone deployment requires equivalent server-verified authentication, maintenance-route authorization, a fresh database, and private integration configuration. Do not deploy the exported Worker directly to the public internet.

Payroll and work-limit calculations are estimates and do not constitute tax or immigration advice.

## Privacy

No production shift records, payroll records, calendar subscription links, API credentials or database contents should be committed. Demo data must be fictional.

## Author

Noel Nixon — [GitHub profile](https://github.com/noelnixon2005)
