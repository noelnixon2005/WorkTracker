# WorkTracker source export

Source: WorkTracker Sites version 63, commit c0307892accd6b332169f684a5d054d3423ce953. All 71 tracked file paths are included, without Git history or runtime storage. The snapshot includes the UI, Worker, calendar parser and sync, payroll and reminders, D1 schema and migrations, icons, manifest, fonts, service worker, tests, dependency manifests and lockfile. Installed packages are not vendored.

## Start a new repository

Extract the ZIP into an empty folder. Use Node.js 22.13 or newer on Linux. Run `npm ci` to install locked dependencies; see README.md for the original build scripts. Run `node --test tests/calendar.test.mjs tests/notifications.test.mjs` for calendar, payroll and reminder tests. Initialize a fresh Git repository in this folder and review the files before your first commit.

## Before deploying anywhere

- This is source for a Sites-hosted Worker, not a preconfigured standalone deployment. The original owner-only gateway authenticates users and protects maintenance routes. Do not expose this Worker directly: supply equivalent server-verified user authentication and separate authorization for maintenance. Never trust visitor-supplied identity headers.
- Provision a fresh D1 binding named DB, initialize the schema (see drizzle/, db/, and the runtime table creation in the server modules), and configure Worker asset/image bindings. Do not point the new app at the original database.
- Configure a fresh server-only NOTIFICATION_ENCRYPTION_KEY (see .env.example). Connect a new calendar and notification account privately after authentication is ready. No calendar URLs, saved keys, device registrations or scheduled jobs were transferred.
- The copy contains inert placeholders for the Sites project ID, OneSignal app ID (client and server) and notification destination URL. Replace them with your own before enabling integrations. If leaving Sites, adapt the hosting setup to your provider. GitHub alone does not host the backend or run the original schedules.
- Rent and payslip-derived rates, owner-specific labels, and test fixtures were neutralized in the export only. Example pay figures are not your pay settings. Review the calculator and payroll presets before use. Cached font references were made relative. No live shifts, earnings, browser storage, database contents, deployment credentials or Git history are included.
