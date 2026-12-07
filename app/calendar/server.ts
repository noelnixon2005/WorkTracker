import { getD1 } from "../../db";
import { type CloudPayload } from "../payroll";
import { sealKey, openKey, reconcileNotifications } from "../notifications/server";
import { normalizeCalendarURL, parseCalendar, mergeCalendar, calendarDate } from "./parser";

type Connection = { user_email: string; encrypted_url: string; job_id: string; from_date: string; last_checked: number | null; last_error: string | null; counts: string; lock_until: number };
export async function ensureCalendars() {
  const db = getD1();
  await db.prepare("CREATE TABLE IF NOT EXISTS calendar_connections (user_email TEXT PRIMARY KEY, encrypted_url TEXT NOT NULL, job_id TEXT NOT NULL, from_date TEXT NOT NULL, last_checked INTEGER, last_error TEXT, counts TEXT NOT NULL DEFAULT '{}', lock_until INTEGER NOT NULL DEFAULT 0)").run();
  return db;
}
export async function calendarStatus(email: string) {
  const db = await ensureCalendars();
  const row = await db.prepare("SELECT * FROM calendar_connections WHERE user_email = ?").bind(email).first<Connection>();
  return { connected: !!row, jobId: row?.job_id, fromDate: row?.from_date, lastChecked: row?.last_checked, error: row?.last_error || null, counts: JSON.parse(row?.counts || "{}") };
}
async function readFeed(url: string) {
  let response: Response | undefined;
  let target = normalizeCalendarURL(url);
  try {
    for (let redirects = 0; redirects < 4; redirects++) {
      response = await fetch(target, { redirect: "manual", signal: AbortSignal.timeout(20000), headers: { Accept: "text/calendar" } });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      if (!location) break;
      target = normalizeCalendarURL(new URL(location, target).toString());
    }
  }
  catch (error) { throw new Error(`iCloud could not provide your calendar (${error instanceof Error ? error.name : "connection error"}). Retry sync shortly.`); }
  if (!response) throw new Error("iCloud could not provide your calendar. Retry sync shortly.");
  if (!response.ok) throw new Error(`iCloud could not provide your calendar (HTTP ${response.status}). Retry sync shortly.`);
  if (Number(response.headers.get("content-length")) > 2000000) throw new Error("The calendar feed is too large.");
  const raw = await response.text();
  if (raw.length > 2000000) throw new Error("The calendar feed is too large.");
  return raw;
}
export async function connectCalendar(email: string, input: string, jobId: string) {
  const db = await ensureCalendars();
  const state = await db.prepare("SELECT payload FROM worktracker_state WHERE user_email = ?").bind(email).first<{ payload: string }>();
  if (!state) throw new Error("Sync your WorkTracker profile first.");
  const payload = JSON.parse(state.payload) as CloudPayload;
  const job = payload.profile.jobs.find((j) => j.id === jobId);
  if (!job || !/scape/i.test(job.name) || job.active === false) throw new Error("Select your active Scape company.");
  const url = normalizeCalendarURL(input);
  const today = calendarDate();
  parseCalendar(await readFeed(url), today, calendarDate(Date.now() + 180 * 86400000));
  const encrypted = await sealKey(url, `calendar:${email}`);
  // Replacing the link keeps the original start date and event identities.
  await db.prepare("INSERT INTO calendar_connections (user_email, encrypted_url, job_id, from_date) VALUES (?, ?, ?, ?) ON CONFLICT(user_email) DO UPDATE SET encrypted_url = excluded.encrypted_url, job_id = excluded.job_id, last_error = NULL").bind(email, encrypted, jobId, today).run();
  return syncCalendar(email, true);
}
export async function disconnectCalendar(email: string) {
  const db = await ensureCalendars();
  await db.prepare("DELETE FROM calendar_connections WHERE user_email = ?").bind(email).run();
  return { connected: false };
}
export async function syncCalendar(email: string, force = false) {
  const db = await ensureCalendars();
  const row = await db.prepare("SELECT * FROM calendar_connections WHERE user_email = ?").bind(email).first<Connection>();
  if (!row || (!force && row.last_checked && row.last_checked > Date.now() - 15 * 60000)) return calendarStatus(email);
  const now = Date.now();
  const lease = await db.prepare("UPDATE calendar_connections SET lock_until = ? WHERE user_email = ? AND lock_until < ?").bind(now + 120000, email, now).run();
  if (!lease.meta.changes) return calendarStatus(email);
  try {
    const raw = await readFeed(await openKey(row.encrypted_url, `calendar:${email}`));
    const today = calendarDate(), until = calendarDate(now + 180 * 86400000);
    const events = parseCalendar(raw, row.from_date, until);
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = await db.prepare("SELECT payload, version FROM worktracker_state WHERE user_email = ?").bind(email).first<{ payload: string; version: number }>();
      if (!state) throw new Error("Your cloud profile is unavailable.");
      const payload = JSON.parse(state.payload) as CloudPayload;
      const job = payload.profile.jobs.find((j) => j.id === row.job_id);
      if (!job || job.active === false) throw new Error("Scape is inactive. Reactivate it or disconnect calendar sync.");
      const merged = mergeCalendar(payload, events, row.job_id, row.from_date, until, today);
      const serialized = JSON.stringify(merged.payload);
      if (serialized !== state.payload) {
        const saved = await db.prepare("UPDATE worktracker_state SET payload = ?, version = version + 1, updated_at = ? WHERE user_email = ? AND version = ?").bind(serialized, Date.now(), email, state.version).run();
        if (!saved.meta.changes) continue;
      }
      await db.prepare("UPDATE calendar_connections SET last_checked = ?, last_error = NULL, counts = ? WHERE user_email = ?").bind(Date.now(), JSON.stringify({ ...merged.counts, events: events.length }), email).run();
      await reconcileNotifications(email).catch(() => {});
      return calendarStatus(email);
    }
    throw new Error("Your shifts changed during sync. Retry shortly.");
  } catch (error) {
    const message = error instanceof Error && /^(Use an iCloud|iCloud could|The calendar|This calendar|A calendar|Multiple saved|Your |Scape is)/.test(error.message) ? error.message : "Calendar sync could not complete. Your saved shifts were kept; retry shortly.";
    await db.prepare("UPDATE calendar_connections SET last_error = ? WHERE user_email = ?").bind(message, email).run();
    return calendarStatus(email);
  } finally {
    await db.prepare("UPDATE calendar_connections SET lock_until = 0 WHERE user_email = ?").bind(email).run();
  }
}
// The Site is owner-private. Service access is consumed by Sites dispatch;
// never manufacture visitor headers. Bootstrap only a single existing account.
export async function calendarMaintenance(connection?: { url: string }) {
  const db = await ensureCalendars();
  if (connection) {
    const owners = await db.prepare("SELECT user_email, payload FROM worktracker_state LIMIT 2").all<{ user_email: string; payload: string }>();
    if (owners.results.length !== 1) throw new Error("Calendar setup needs a single owner profile.");
    const owner = owners.results[0];
    const job = (JSON.parse(owner.payload) as CloudPayload).profile.jobs.find((j) => /scape/i.test(j.name) && j.active !== false);
    if (!job) throw new Error("No active Scape company found.");
    await connectCalendar(owner.user_email, connection.url, job.id);
  }
  const connections = await db.prepare("SELECT user_email FROM calendar_connections").all<{ user_email: string }>();
  const accounts = [];
  for (const row of connections.results) accounts.push(await syncCalendar(row.user_email));
  return { checkedAt: Date.now(), accounts };
}
