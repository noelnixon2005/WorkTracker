import { getD1 } from "../../db";
import { type CloudPayload } from "../payroll";
import { planReminders, type Reminder } from "./planner";

const APP_ID = "00000000-0000-0000-0000-000000000000";
const API = "https://api.onesignal.com/notifications";
export const QUEUE_HORIZON_MS = 29 * 86400000;
type Connection = { user_email: string; encrypted_key: string | null; subscriptions: string; last_error: string | null; last_checked: number | null };
type Queued = { event_key: string; fingerprint: string; message_id: string | null; send_at: number; idempotency: string; status: string; request_body: string };

export async function ensureNotifications() {
  const db = getD1();
  await db.prepare(`CREATE TABLE IF NOT EXISTS notification_connections (user_email TEXT PRIMARY KEY, encrypted_key TEXT, subscriptions TEXT NOT NULL DEFAULT '[]', last_error TEXT, last_checked INTEGER, lock_until INTEGER NOT NULL DEFAULT 0, lock_token TEXT, dirty INTEGER NOT NULL DEFAULT 0)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS notification_queue (user_email TEXT NOT NULL, event_key TEXT NOT NULL, fingerprint TEXT NOT NULL, message_id TEXT, send_at INTEGER NOT NULL, idempotency TEXT NOT NULL, status TEXT NOT NULL, request_body TEXT NOT NULL, PRIMARY KEY(user_email,event_key))`).run();
  return db;
}
function bytes64(bytes: Uint8Array) { return btoa(String.fromCharCode(...bytes)); }
function from64(s: string) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
async function encryptionKey() {
  const secret = (globalThis as typeof globalThis & { __NOTIFICATION_KEY__?: string }).__NOTIFICATION_KEY__;
  if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw new Error("Secure notification storage is not configured.");
  return crypto.subtle.importKey("raw", Uint8Array.from(secret.match(/../g)!, (v) => parseInt(v, 16)), "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function sealKey(value: string, owner: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(owner) }, await encryptionKey(), new TextEncoder().encode(value));
  return `${bytes64(iv)}.${bytes64(new Uint8Array(encrypted))}`;
}
export async function openKey(value: string, owner: string) {
  const [iv, data] = value.split(".");
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: from64(iv), additionalData: new TextEncoder().encode(owner) }, await encryptionKey(), from64(data)));
}
export async function connectionFor(email: string) {
  const db = await ensureNotifications();
  return db.prepare("SELECT * FROM notification_connections WHERE user_email = ?").bind(email).first<Connection>();
}
async function apiRequest(key: string, path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${API}${path}`, { method, headers: { Authorization: `Key ${key}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  // Never forward provider responses: credentials and unrelated subscriptions
  // must not leak into browser errors or Worker logs.
  if (!response.ok) {
    const detail = await response.text();
    const message = response.status === 401 || response.status === 403 ? "OneSignal rejected the key. Check that it belongs to WorkTracker." : response.status === 429 ? "OneSignal is busy. Retry scheduling shortly." : /so far in the future|30 days|future.*limit/i.test(detail) ? "OneSignal only accepts reminders within 30 days. Later reminders will be queued closer to their date." : /scheduled in the past/i.test(detail) ? "OneSignal rejected an expired reminder time. Refresh reminders to update the queue." : `OneSignal could not complete scheduling (HTTP ${response.status}). Retry shortly.`;
    throw new Error(message);
  }
  return response.json() as Promise<{ id?: string; success?: boolean }>;
}
export async function validateKey(key: string) {
  await apiRequest(key, `?app_id=${APP_ID}&limit=1`);
}
export async function sendServerTest(email: string, id: string) {
  const connection = await connectionFor(email);
  if (!connection?.encrypted_key || !(JSON.parse(connection.subscriptions) as string[]).includes(id)) throw new Error("OneSignal needs a connected key and this device's subscription first.");
  const key = await openKey(connection.encrypted_key, email);
  const result = await apiRequest(key, "", "POST", { app_id: APP_ID, target_channel: "push", include_subscription_ids: [id], headings: { en: "WorkTracker · Connected" }, contents: { en: "Hello, sir! This test was sent by WorkTracker’s server through OneSignal." }, url: "https://worktracker.invalid", ttl: 300, idempotency_key: crypto.randomUUID() });
  if (!result.id) throw new Error("OneSignal found no subscribed device. Enable notifications and retry.");
}
export async function notificationStatus(email: string) {
  const db = await ensureNotifications();
  const connection = await connectionFor(email);
  const row = await db.prepare("SELECT COUNT(*) AS count, MIN(send_at) AS next FROM notification_queue WHERE user_email = ? AND status = 'queued' AND send_at > ?").bind(email, Date.now()).first<{ count: number; next: number | null }>();
  const state = connection?.encrypted_key ? await db.prepare("SELECT payload FROM worktracker_state WHERE user_email = ?").bind(email).first<{ payload: string }>() : null;
  const deferred = state ? planReminders(JSON.parse(state.payload), Date.now()).filter((event) => event.at > Date.now() + QUEUE_HORIZON_MS).length : 0;
  return { connected: Boolean(connection?.encrypted_key), devices: connection ? JSON.parse(connection.subscriptions).length : 0, queued: row?.count || 0, deferred, nextAt: row?.next || null, lastChecked: connection?.last_checked, error: connection?.last_error || null };
}
export async function registerDevice(email: string, id: string, enabled: boolean) {
  const db = await ensureNotifications();
  const connection = await connectionFor(email);
  const ids = new Set<string>(connection ? JSON.parse(connection.subscriptions) : []);
  if (enabled) ids.add(id); else ids.delete(id);
  if (ids.size > 10) throw new Error("Remove an old device before adding another.");
  await db.prepare("INSERT INTO notification_connections (user_email, subscriptions) VALUES (?, ?) ON CONFLICT(user_email) DO UPDATE SET subscriptions = excluded.subscriptions").bind(email, JSON.stringify([...ids])).run();
}
async function fingerprint(value: unknown) {
  return bytes64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)))));
}
export async function reconcileNotifications(email: string) {
  const db = await ensureNotifications();
  const connection = await connectionFor(email);
  if (!connection?.encrypted_key) return;
  await db.prepare("UPDATE notification_connections SET dirty = 1 WHERE user_email = ?").bind(email).run();
  const token = crypto.randomUUID();
  const locked = await db.prepare("UPDATE notification_connections SET lock_until = ?, lock_token = ? WHERE user_email = ? AND lock_until < ?").bind(Date.now() + 120000, token, email, Date.now()).run();
  if (!locked.meta.changes) return;
  try {
    for (let pass = 0; pass < 5; pass++) {
    await db.prepare("UPDATE notification_connections SET dirty = 0, lock_until = ? WHERE user_email = ? AND lock_token = ?").bind(Date.now() + 120000, email, token).run();
    const freshConnection = (await connectionFor(email))!;
    const key = await openKey(freshConnection.encrypted_key!, email);
    const row = await db.prepare("SELECT payload FROM worktracker_state WHERE user_email = ?").bind(email).first<{ payload: string }>();
    if (!row) throw new Error("Sync your shifts before activating reminders.");
    const ids: string[] = JSON.parse(freshConnection.subscriptions);
    const now = Date.now();
    const plan = ids.length ? planReminders(JSON.parse(row.payload) as CloudPayload, now).filter((event) => event.at <= now + QUEUE_HORIZON_MS) : [];
    const wanted = new Map<string, { event: Reminder; hash: string }>();
    for (const event of plan) {
      // Work-limit alerts fire once per window; ordinary alerts track edits.
      const hash = await fingerprint([ids.slice().sort(), event.key.startsWith("limit:") ? event.key : event]);
      wanted.set(event.key, { event, hash });
    }
    const existing = (await db.prepare("SELECT * FROM notification_queue WHERE user_email = ?").bind(email).all<Queued>()).results;
    for (const item of existing) {
      // A previous version attempted requests beyond OneSignal's 30-day
      // maximum. These could not be accepted; defer them without replaying.
      if (item.status === "pending" && !item.message_id && item.send_at > now + 30 * 86400000) {
        await db.prepare("DELETE FROM notification_queue WHERE user_email = ? AND event_key = ?").bind(email, item.event_key).run();
        continue;
      }
      if (item.status === "pending" && item.send_at > now) {
        // Recover an accepted-but-unacknowledged request before changing it.
        const recovered = await apiRequest(key, "", "POST", JSON.parse(item.request_body));
        if (!recovered.id) throw new Error("OneSignal found no subscribed device. Enable notifications and retry.");
        item.message_id = recovered.id;
        item.status = "queued";
        await db.prepare("UPDATE notification_queue SET message_id = ?, status = 'queued' WHERE user_email = ? AND event_key = ?").bind(recovered.id, email, item.event_key).run();
      }
      const desired = wanted.get(item.event_key);
      if (desired?.hash === item.fingerprint && item.status === "queued") { wanted.delete(item.event_key); continue; }
      if (item.send_at <= now && item.status === "queued") {
        // Do not repeat a work-limit alert when reopening Settings.
        if (item.event_key.startsWith("limit:")) wanted.delete(item.event_key);
        continue;
      }
      if (item.message_id) {
        try { await apiRequest(key, `/${encodeURIComponent(item.message_id)}?app_id=${APP_ID}`, "DELETE"); }
        catch (error) { if (item.send_at > now) throw error; }
      }
      if (desired?.hash === item.fingerprint && item.status === "pending") continue;
      await db.prepare("DELETE FROM notification_queue WHERE user_email = ? AND event_key = ?").bind(email, item.event_key).run();
    }
    // Persist the idempotency token BEFORE calling the provider, so a retry
    // after a network interruption cannot schedule a duplicate notification.
    for (const [eventKey, { event, hash }] of wanted) {
      let pending = await db.prepare("SELECT * FROM notification_queue WHERE user_email = ? AND event_key = ?").bind(email, eventKey).first<Queued>();
      if (!pending) {
        const id = crypto.randomUUID();
        const body = JSON.stringify({ app_id: APP_ID, include_subscription_ids: ids, target_channel: "push", headings: { en: event.title }, contents: { en: event.body }, ...(event.key.startsWith("limit:") && event.at < Date.now() + 60000 ? {} : { send_after: new Date(event.at).toISOString() }), idempotency_key: id, url: "https://worktracker.invalid", ttl: 3600 });
        await db.prepare("INSERT INTO notification_queue (user_email,event_key,fingerprint,send_at,idempotency,status,request_body) VALUES (?,?,?,?,?,'pending',?)").bind(email, eventKey, hash, event.at, id, body).run();
        pending = { event_key: eventKey, fingerprint: hash, send_at: event.at, idempotency: id, status: "pending", message_id: null, request_body: body };
      }
      const result = await apiRequest(key, "", "POST", JSON.parse(pending.request_body));
      if (!result.id) throw new Error("OneSignal found no subscribed device. Enable notifications on your iPhone and retry.");
      await db.prepare("UPDATE notification_queue SET message_id = ?, status = 'queued' WHERE user_email = ? AND event_key = ?").bind(result.id, email, eventKey).run();
    }
    await db.prepare("UPDATE notification_connections SET last_checked = ?, last_error = NULL WHERE user_email = ?").bind(Date.now(), email).run();
    const released = await db.prepare("UPDATE notification_connections SET lock_until = 0, lock_token = NULL WHERE user_email = ? AND lock_token = ? AND dirty = 0").bind(email, token).run();
    if (released.meta.changes) return;
    }
    throw new Error("Scheduling did not finish. Tap Refresh reminders to retry.");
  } catch (error) {
    const safe = error instanceof Error && /^(OneSignal|Sync your|Secure notification)/.test(error.message) ? error.message : "Scheduling did not finish. Tap Refresh reminders to retry.";
    await db.prepare("UPDATE notification_connections SET last_error = ? WHERE user_email = ?").bind(safe, email).run();
    throw new Error(safe);
  } finally {
    await db.prepare("UPDATE notification_connections SET lock_until = 0, lock_token = NULL WHERE user_email = ? AND lock_token = ?").bind(email, token).run();
  }
}

// This shared maintenance operation is hosted only on an owner-private
// Site. Sites service access supplies the access boundary; it does not act
// as a signed-in visitor. Only already connected, opted-in accounts are used.
export async function maintainNotifications() {
  const db = await ensureNotifications();
  const rows = (await db.prepare("SELECT user_email FROM notification_connections WHERE encrypted_key IS NOT NULL").all<{ user_email: string }>()).results;
  const results = [];
  for (const row of rows) {
    try { await reconcileNotifications(row.user_email); }
    catch { /* Error is persisted and included in the bounded readback. */ }
    const status = await notificationStatus(row.user_email);
    results.push({ queued: status.queued, deferred: status.deferred, error: status.error, lastChecked: status.lastChecked });
  }
  return { checkedAt: Date.now(), accounts: results };
}
