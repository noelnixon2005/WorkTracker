import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { DatabaseSync } from "node:sqlite";

const folder = await mkdtemp(join(tmpdir(), "worktracker-calendar-"));
for (const [name, file] of [["parser", "app/calendar/parser.ts"], ["calendar-server", "app/calendar/server.ts"], ["payroll", "app/payroll.ts"], ["db", "db/index.ts"], ["server", "app/notifications/server.ts"], ["planner", "app/notifications/planner.ts"]]) {
  const source = (await readFile(new URL(`../${file}`, import.meta.url), "utf8"))
    .replaceAll('"ical.js"', JSON.stringify(import.meta.resolve("ical.js")))
    .replaceAll('"../../db"', '"./db.mjs"').replaceAll('"../payroll"', '"./payroll.mjs"').replaceAll('"../notifications/server"', '"./server.mjs"').replaceAll('"./planner"', '"./planner.mjs"').replaceAll('"./parser"', '"./parser.mjs"');
  await writeFile(join(folder, `${name}.mjs`), ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText);
}
const { parseCalendar, mergeCalendar, normalizeCalendarURL } = await import(pathToFileURL(join(folder, "parser.mjs")));
const { connectCalendar, syncCalendar, disconnectCalendar } = await import(pathToFileURL(join(folder, "calendar-server.mjs")));
const { shiftWithinEmployment, shiftMath } = await import(pathToFileURL(join(folder, "payroll.mjs")));
const { planReminders } = await import(pathToFileURL(join(folder, "planner.mjs")));
process.on("exit", () => { void rm(folder, { recursive: true, force: true }); });
const wrap = (events) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${events}\r\nEND:VCALENDAR`;
const event = (extra = "", id = "scape-a") => `BEGIN:VEVENT\r\nUID:${id}\r\nDTSTART:20821027T220000Z\r\nDTEND:20821028T020000Z\r\nSUMMARY:Student Ambassador\r\nLOCATION:Example Venue\r\n${extra}\r\nEND:VEVENT`;
const from = "2082-10-27", until = "2083-01-01";
const job = { id: "scape", name: "Scape", active: true, baseRate: 22, weekdayLoading: 0, eveningLoading: 0, saturdayMultiplier: 1.5, sundayMultiplier: 1.75, payCycle: "fortnightly" };
const payload = { dataVersion: 4, onboarded: true, profile: { name: "Sample User", jobs: [job], limit: 48 }, shifts: [] };
test("iCloud links are restricted to published HTTPS calendar feeds", () => {
  assert.equal(normalizeCalendarURL("webcal://p120-caldav.icloud.com/published/2/example"), "https://p120-caldav.icloud.com/published/2/example");
  for (const url of ["https://127.0.0.1/published/a", "https://evil.com/published/a", "https://p120-caldav.icloud.com/private", "http://p120-caldav.icloud.com/published/a"]) assert.throws(() => normalizeCalendarURL(url));
});
test("UTC, Sydney recurring shifts, exceptions and all-day events import correctly", () => {
  const single = parseCalendar(wrap(event()), from, until);
  assert.equal(single[0].date, "2082-10-28"); assert.equal(single[0].start, "09:00"); assert.equal(single[0].end, "13:00");
  const series = event("RRULE:FREQ=WEEKLY;COUNT=3\r\nEXDATE:20821103T220000Z", "series");
  const exception = `BEGIN:VEVENT\r\nUID:series\r\nRECURRENCE-ID:20821110T220000Z\r\nDTSTART:20821110T230000Z\r\nDTEND:20821111T030000Z\r\nSUMMARY:Changed shift\r\nEND:VEVENT`;
  const rows = parseCalendar(wrap(series + "\r\n" + exception), from, until);
  assert.equal(rows.length, 2); assert.equal(rows[1].date, "2082-11-11"); assert.equal(rows[1].start, "10:00");
  const local = event().replace("DTSTART:20821027T220000Z", "DTSTART;TZID=Australia/Sydney:20821028T090000").replace("DTEND:20821028T020000Z", "DTEND;TZID=Australia/Sydney:20821028T130000");
  assert.equal(parseCalendar(wrap(local), from, until)[0].start, "09:00");
  assert.equal(parseCalendar(wrap("BEGIN:VEVENT\r\nUID:holiday\r\nDTSTART;VALUE=DATE:20821028\r\nDTEND;VALUE=DATE:20821029\r\nEND:VEVENT"), from, until).length, 0);
  assert.throws(() => parseCalendar("temporary failure", from, until));
});
test("merging deduplicates manual shifts, preserves actuals and handles cancellation without losing records", () => {
  const events = parseCalendar(wrap(event()), from, until);
  const manual = { id: "manual", jobId: "scape", date: "2082-10-28", start: "09:00", end: "13:00", breakMinutes: 30, note: "Actual event note" };
  const first = mergeCalendar({ ...payload, shifts: [manual] }, events, "scape", from, until, from);
  assert.equal(first.counts.matched, 1); assert.equal(first.payload.shifts.length, 1);
  assert.equal(first.payload.shifts[0].breakMinutes, 30); assert.equal(first.payload.shifts[0].note, "Actual event note");
  const second = mergeCalendar(first.payload, events, "scape", from, until, from);
  assert.deepEqual(second.payload, first.payload);
  const actuals = { ...first.payload, shifts: [{ ...first.payload.shifts[0], end: "13:16" }] };
  assert.equal(mergeCalendar(actuals, [{ ...events[0], end: "14:00" }], "scape", from, until, from).payload.shifts[0].end, "13:16");
  const moved = mergeCalendar(first.payload, [{ ...events[0], start: "10:00", end: "14:00" }], "scape", from, until, from);
  assert.equal(moved.payload.shifts[0].start, "10:00");
  const adjustedManual = mergeCalendar({ ...payload, shifts: [{ ...manual, end: "13:16" }] }, events, "scape", from, until, from);
  assert.equal(adjustedManual.payload.shifts.length, 1); assert.equal(adjustedManual.counts.matched, 1);
  assert.equal(adjustedManual.payload.shifts[0].end, "13:16");
  const cancelled = mergeCalendar(first.payload, [{ ...events[0], cancelled: true }], "scape", from, until, from);
  assert.equal(cancelled.payload.shifts.length, 1); assert.equal(shiftWithinEmployment(cancelled.payload.shifts[0], job), false);
  assert.equal(shiftMath(cancelled.payload.shifts[0], job).pay, 0);
  assert.equal(mergeCalendar(first.payload, [], "scape", from, until, from).counts.cancelled, 0);
});
test("ignored imported events survive repeated sync, feed changes and restoration", () => {
  const events = parseCalendar(wrap(event()), from, until);
  const imported = mergeCalendar(payload, events, "scape", from, until, from).payload;
  const saved = { ...imported.shifts[0], breakMinutes: 25, end: "13:16", note: "Actuals kept", calendarIgnored: true };
  // JSON round-trip models persistence and loading on another device.
  let state = JSON.parse(JSON.stringify({ ...imported, shifts: [saved] }));
  for (const cancelled of [false, true, false]) {
    const merged = mergeCalendar(state, [{ ...events[0], start: "10:00", end: "14:00", cancelled }], "scape", from, until, from);
    assert.deepEqual(merged.counts, { added: 0, updated: 0, matched: 0, cancelled: 0 });
    assert.deepEqual(merged.payload.shifts, [saved]);
    state = merged.payload;
  }
  assert.equal(shiftWithinEmployment(saved, job), false);
  assert.equal(shiftMath(saved, job).hours, 0);
  assert.equal(shiftMath(saved, job).pay, 0);
  const now = Date.parse("2082-10-27T00:00:00Z");
  assert.ok(planReminders(imported, now).some((r) => r.key.includes(saved.id)));
  assert.equal(planReminders(state, now).some((r) => r.key.includes(saved.id)), false);
  const other = { ...events[0], key: "another-occurrence", date: "2082-10-29" };
  assert.equal(mergeCalendar(state, [...events, other], "scape", from, until, from).counts.added, 1);
  const restored = mergeCalendar({ ...state, shifts: [{ ...saved, calendarIgnored: false }] }, events, "scape", from, until, from);
  assert.equal(restored.counts.added, 0);
  assert.equal(restored.payload.shifts.length, 1);
  assert.equal(restored.payload.shifts[0].breakMinutes, 25);
  assert.equal(restored.payload.shifts[0].end, "13:16");
  assert.equal(restored.payload.shifts[0].note, "Actuals kept");
  assert.ok(shiftMath(restored.payload.shifts[0], job).pay > 0);
  assert.ok(planReminders(restored.payload, now).some((r) => r.key.includes(saved.id)));
});
test("server stores encrypted feeds and persists idempotent, versioned sync without changing prior history", async () => {
  const sqlite = new DatabaseSync(":memory:");
  globalThis.__WORKTRACKER_DB__ = { prepare(sql) { let values = []; return { bind(...args) { values = args; return this; }, async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }; }, async first() { return sqlite.prepare(sql).get(...values) || null; }, async all() { return { results: sqlite.prepare(sql).all(...values) }; } }; } };
  globalThis.__NOTIFICATION_KEY__ = "ab".repeat(32);
  sqlite.exec("CREATE TABLE worktracker_state (user_email TEXT PRIMARY KEY, payload TEXT, version INTEGER, updated_at INTEGER)");
  sqlite.prepare("INSERT INTO worktracker_state VALUES (?, ?, 1, 0)").run("test@example.com", JSON.stringify(payload));
  const originalFetch = globalThis.fetch;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(new Date());
  const nextDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10).replaceAll("-", "");
  const raw = wrap(event().replaceAll("20821027", nextDate).replaceAll("20821028", nextDate).replace("T020000Z", "T230000Z"));
  globalThis.fetch = async () => new Response(raw);
  try {
    const result = await connectCalendar("test@example.com", "webcal://p120-caldav.icloud.com/published/2/example", "scape");
    assert.equal(result.error, null); assert.ok(result.lastChecked); assert.equal(result.counts.added, 1);
    assert.ok(!sqlite.prepare("SELECT encrypted_url FROM calendar_connections").get().encrypted_url.includes("icloud"));
    const once = sqlite.prepare("SELECT payload, version FROM worktracker_state").get();
    await syncCalendar("test@example.com", true);
    assert.deepEqual(sqlite.prepare("SELECT payload, version FROM worktracker_state").get(), once);
    globalThis.fetch = async () => new Response("invalid", { status: 503 });
    const failed = await syncCalendar("test@example.com", true);
    assert.ok(failed.error); assert.equal(sqlite.prepare("SELECT payload FROM worktracker_state").get().payload, once.payload);
    await disconnectCalendar("test@example.com");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_connections").get().n, 0);
    assert.equal(sqlite.prepare("SELECT payload FROM worktracker_state").get().payload, once.payload);
  } finally { globalThis.fetch = originalFetch; sqlite.close(); }
});
