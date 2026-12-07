import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const folder = await mkdtemp(join(tmpdir(), "worktracker-notifications-"));
for (const [name, source] of [["db", "db/index.ts"], ["payroll", "app/payroll.ts"], ["planner", "app/notifications/planner.ts"], ["server", "app/notifications/server.ts"], ["connection-key", "app/notifications/connection-key.ts"]]) {
  const input = (await readFile(new URL(`../${source}`, import.meta.url), "utf8")).replaceAll('"../../db"', '"./db.mjs"').replaceAll('"../payroll"', '"./payroll.mjs"').replaceAll('"./planner"', '"./planner.mjs"');
  await writeFile(join(folder, `${name}.mjs`), ts.transpileModule(input, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText);
}
const { planReminders, sydneyInstant, notificationDate, notificationTime } = await import(pathToFileURL(join(folder, "planner.mjs")));
const { shiftWithinEmployment, jobVisibleInPeriod, parseDate, shiftMath, grossPayForShifts, currentPayJob, currentPayProfile } = await import(pathToFileURL(join(folder, "payroll.mjs")));
const { normalizeConnectionKey } = await import(pathToFileURL(join(folder, "connection-key.mjs")));
const { sealKey, reconcileNotifications, ensureNotifications, registerDevice, notificationStatus, maintainNotifications } = await import(pathToFileURL(join(folder, "server.mjs")));
process.on("exit", () => { void rm(folder, { recursive: true, force: true }); });
const vip = { id: "vip", name: "VIPeople", baseRate: 24, weekdayLoading: 0, eveningLoading: 0, saturdayMultiplier: 1, sundayMultiplier: 1, payCycle: "weekly", active: true };
const scape = { ...vip, id: "scape", name: "Scape", payCycle: "fortnightly" };
const shift = (id, date, jobId = "vip") => ({ id, date, jobId, start: "09:00", end: "17:00", breakMinutes: 0 });
const payload = (shifts, jobs = [vip, scape], studyPeriods = []) => ({ dataVersion: 4, onboarded: true, profile: { name: "Sample User", limit: 48, jobs, studyPeriods }, shifts });

test("Scape October rates migrate old saved presets and all shared pay estimates", () => {
  const old = { ...scape, baseRate: 18, weekdayLoading: 0.25, eveningLoading: 1, eveningWeekdaysOnly: true, saturdayMultiplier: 1.5, sundayMultiplier: 1.75, active: false, deactivatedOn: "2082-11-30" };
  const updated = currentPayJob(old);
  assert.equal(updated.baseRate, 20);
  assert.equal(updated.eveningLoading, 2);
  assert.equal(updated.active, false);
  assert.equal(updated.deactivatedOn, old.deactivatedOn);
  assert.deepEqual(currentPayJob(updated), updated);
  assert.equal(old.baseRate, 18); // no mutation of saved input
  const custom = { ...old, baseRate: 40, eveningLoading: 5 };
  assert.equal(currentPayJob(custom).baseRate, 40);
  assert.equal(currentPayJob(custom).eveningLoading, 5);
  assert.equal(currentPayJob({ ...updated, baseRate: 18 }).baseRate, 18); // later manual edits remain editable
  assert.equal(currentPayProfile(payload([], [old, vip]).profile).jobs[0].baseRate, 20);
  assert.equal(currentPayJob(vip), vip);
  const hourly = (date, start = "09:00", end = "10:00") => ({ ...shift("rate", date, "scape"), start, end });
  assert.equal(shiftMath(hourly("2082-10-23"), old).pay.toFixed(2), "25.00");
  assert.equal(shiftMath(hourly("2082-10-24"), old).pay.toFixed(2), "30.00");
  assert.equal(shiftMath(hourly("2082-10-25"), old).pay.toFixed(2), "35.00");
  assert.equal(shiftMath(hourly("2082-10-23", "18:00", "19:00"), old).pay.toFixed(2), "27.00");
  assert.equal(shiftMath(hourly("2082-10-24", "18:00", "19:00"), old).pay.toFixed(2), "30.00");
  const unpaid = { ...hourly("2082-10-23", "17:00", "20:00"), breakMinutes: 30 };
  assert.equal(shiftMath(unpaid, old).hours, 2.5);
  assert.ok(Math.abs(shiftMath(unpaid, old).pay - 66.5) < 0.000001);
  assert.equal(shiftMath({ ...unpaid, calendarCancelled: true }, old).pay, 0);
  const shifts = [hourly("2082-10-23"), hourly("2082-10-24"), hourly("2082-10-25")];
  assert.equal(grossPayForShifts(shifts, old).toFixed(2), "90.00");
  const reminder = planReminders(payload(shifts, [{ ...old, active: true }]), sydneyInstant("2082-10-26", "08:00")).find((r) => r.key.startsWith("payday:"));
  assert.match(reminder.body, /\$90\.00 gross/);
});

test("Spark early-start allowance adds $10 per paid hour for opted-in shifts before 04:59", () => {
  const spark = { ...vip, id: "spark", name: "Spark Event Group" };
  const early = { ...shift("early", "2082-10-19", "spark"), start: "04:58", end: "12:58", breakMinutes: 30, earlyStartIncrement: true };
  assert.equal(shiftMath(early, spark).hours, 7.5);
  assert.equal(shiftMath(early, spark).earlyStartPay, 75);
  assert.equal(shiftMath(early, spark).pay, 7.5 * 24 + 75);
  assert.equal(shiftMath({ ...early, earlyStartIncrement: false }, spark).earlyStartPay, 0);
  assert.equal(shiftMath({ ...early, earlyStartIncrement: undefined }, spark).earlyStartPay, 0);
  assert.equal(shiftMath({ ...early, start: "04:59" }, spark).earlyStartPay, 0);
  assert.equal(shiftMath({ ...early, start: "05:00" }, spark).earlyStartPay, 0);
  assert.equal(shiftMath({ ...early, start: "23:00", end: "04:00" }, spark).earlyStartPay, 0);
  assert.equal(shiftMath(early, scape).earlyStartPay, 0);
  const minimum = { ...early, start: "04:00", end: "06:00", breakMinutes: 0, vipLevel: "L2" };
  assert.equal(shiftMath(minimum, spark).earlyStartPay, 30);
  assert.equal(shiftMath(minimum, spark).pay, 3 * 25 + 30);
  const weekend = shiftMath({ ...early, date: "2082-10-24" }, { ...spark, saturdayMultiplier: 1.5 });
  assert.equal(weekend.earlyStartPay, 75);
  assert.equal(weekend.pay, 7.5 * 24 * 1.5 + 75);
  const actual = shiftMath({ ...early, date: "2082-10-24", start: "04:15", end: "09:00", breakMinutes: 0 }, spark);
  assert.equal(actual.hours, 4.75);
  assert.equal(actual.earlyStartPay, 47.5);
  assert.equal(actual.pay, 4.75 * 24 + 47.5);
  assert.equal(grossPayForShifts([early], spark), shiftMath(early, spark).pay);
  assert.match(planReminders(payload([early], [spark]), sydneyInstant("2082-10-18", "08:00")).find((r) => r.key.startsWith("payday:")).body, /\$255\.00 gross/);
});

test("pasted credentials accept wrapped phone clipboard text without assuming a token alphabet", () => {
  const example = `os_v2_app_${"aB09+/=_-".repeat(8)}`;
  assert.equal(normalizeConnectionKey(` \n${example.slice(0, 40)}\n${example.slice(40)}\t `), example);
  assert.equal(normalizeConnectionKey("legacy-token-with-plus+/equals=="), "legacy-token-with-plus+/equals==");
  assert.equal(normalizeConnectionKey("short"), null);
  assert.equal(normalizeConnectionKey(undefined), null);
  assert.equal(normalizeConnectionKey("a".repeat(1025)), null);
  assert.equal(normalizeConnectionKey("a".repeat(40) + "\u0000"), null);
});

test("Sydney times follow summer and winter offsets; shifts get all three start alerts", () => {
  assert.equal(new Date(sydneyInstant("2082-10-18", "09:00")).toISOString(), "2082-10-17T22:00:00.000Z");
  assert.equal(new Date(sydneyInstant("2082-07-18", "09:00")).toISOString(), "2082-07-17T23:00:00.000Z");
  const plan = planReminders(payload([shift("a", "2082-10-18")]), Date.parse("2082-10-16T04:00:00Z"));
  const alerts = plan.filter((e) => e.key.startsWith("shift:"));
  assert.equal(alerts.length, 3);
  assert.equal(alerts[1].at - alerts[0].at, 12 * 3600000);
  assert.equal(alerts[2].at, sydneyInstant("2082-10-18", "08:30"));
  assert.equal(alerts[2].title, "Hello Sir! · VIPeople");
  assert.match(alerts[0].body, /^Your scheduled shift starts in 24 hours\./);
  assert.match(alerts[1].body, /^Your scheduled shift starts in 12 hours\./);
  assert.match(alerts[2].body, /^Your scheduled shift starts in 30 minutes\./);
  assert.equal(planReminders(payload([shift("a", "2082-10-18")]), sydneyInstant("2082-10-18", "08:45")).filter((e) => e.key.startsWith("shift:")).length, 0);
});

test("shift notification copy matches the requested greeting, written date and 12-hour times", () => {
  const original = { ...shift("copy", "2082-10-17"), start: "09:30", end: "16:30" };
  const alert = planReminders(payload([original]), sydneyInstant("2082-10-15", "08:00")).find((e) => e.key === "shift:copy:12");
  assert.equal(alert.title, "Hello Sir! · VIPeople");
  const scapePlan = planReminders(payload([{ ...original, jobId: "scape" }]), sydneyInstant("2082-10-15", "08:00"));
  assert.ok(scapePlan.filter((e) => e.key.startsWith("shift:")).every((e) => e.title === "Hello Sir! · Scape"));
  assert.equal(scapePlan.find((e) => e.key === "shift-end:copy:10").title, "Hello Sir!");
  assert.equal(alert.body, "Your scheduled shift starts in 12 hours. 17th October 2082 · 9:30AM–4:30PM.");
  for (const [day, suffix] of [[1, "st"], [2, "nd"], [3, "rd"], [11, "th"], [12, "th"], [13, "th"], [21, "st"], [22, "nd"], [23, "rd"], [31, "st"]]) assert.equal(notificationDate(`2082-10-${String(day).padStart(2, "0")}`), `${day}${suffix} October 2082`);
  assert.equal(notificationTime("00:00"), "12:00AM");
  assert.equal(notificationTime("12:05"), "12:05PM");
  const overnight = { ...original, start: "22:00", end: "02:00" };
  assert.match(planReminders(payload([overnight]), sydneyInstant("2082-10-15", "08:00")).find((e) => e.key === "shift:copy:12").body, /10:00PM–2:00AM on 18th October 2082/);
});

test("an inactive job includes its final working day and appears only in periods with eligible shifts", () => {
  const job = { ...vip, active: false, deactivatedOn: "2082-09-30" };
  const shifts = [shift("last", "2082-09-30"), shift("invalid-future", "2082-10-02")];
  assert.equal(shiftWithinEmployment(shifts[0], job), true);
  assert.equal(shiftWithinEmployment(shifts[1], job), false);
  assert.equal(jobVisibleInPeriod(job, shifts, parseDate("2082-09-28"), parseDate("2082-10-04")), true);
  assert.equal(jobVisibleInPeriod(job, shifts, parseDate("2082-10-05"), parseDate("2082-10-11")), false);
  assert.equal(jobVisibleInPeriod(job, shifts, parseDate("2082-09-21"), parseDate("2082-09-27")), false);
  assert.equal(jobVisibleInPeriod({ ...job, active: true }, shifts, parseDate("2082-10-05"), parseDate("2082-10-11")), true);
  const reminders = planReminders(payload(shifts, [job]), sydneyInstant("2082-09-29", "08:00"));
  assert.ok(reminders.some((e) => e.key === "shift:last:0.5"));
  assert.ok(!reminders.some((e) => e.key.includes("invalid-future")));
  // Final pay remains due after the employment end, exactly once for its period.
  assert.ok(reminders.some((e) => e.key === "payday:vip:2082-10-07"));
});

test("clock-off alerts follow scheduled ends, overnight dates and in-progress shifts", () => {
  const day = shift("day", "2082-10-18");
  const night = { ...shift("night", "2082-10-18"), start: "22:00", end: "02:00" };
  const now = sydneyInstant("2082-10-18", "12:00");
  const reminders = planReminders(payload([day, night]), now);
  const endOfDay = reminders.find((e) => e.key === "shift-end:day:10");
  assert.equal(endOfDay.at, sydneyInstant("2082-10-18", "16:50"));
  assert.match(endOfDay.body, /clock off when you finish/);
  assert.equal(reminders.find((e) => e.key === "shift-end:night:10").at, sydneyInstant("2082-10-19", "01:50"));
  assert.ok(!planReminders(payload([day]), sydneyInstant("2082-10-18", "16:55")).some((e) => e.key === "shift-end:day:10"));
  const short = { ...day, id: "short", start: "12:30", end: "12:35" };
  assert.ok(!planReminders(payload([short]), now).some((e) => e.key === "shift-end:short:10"));
});

test("payday reminders use independent weekly and fortnightly payrolls", () => {
  const plan = planReminders(payload([shift("a", "2082-10-07"), shift("b", "2082-10-09", "scape")]), Date.parse("2082-10-10T00:00:00Z"));
  const vipPay = plan.find((e) => e.key === "payday:vip:2082-10-14");
  const scapePay = plan.find((e) => e.key === "payday:scape:2082-10-15");
  assert.ok(vipPay); assert.ok(scapePay);
  assert.equal(vipPay.at, sydneyInstant("2082-10-13", "09:00"));
  assert.equal(scapePay.at, sydneyInstant("2082-10-14", "09:00"));
  assert.match(vipPay.body, /2082-10-05–2082-10-11/);
  assert.match(scapePay.body, /2082-09-28–2082-10-11/);
  const disabled = planReminders(payload([shift("b", "2082-10-18", "scape")], [vip, { ...scape, active: false, deactivatedOn: "2082-10-16" }]), Date.parse("2082-10-16T00:00:00Z"));
  assert.equal(disabled.length, 0);
});

test("work-limit warnings use the dashboard window and pause for full official vacations", () => {
  const shifts = Array.from({ length: 6 }, (_, i) => shift(`${i}`, `2082-10-${12 + i}`));
  const now = Date.parse("2082-10-16T04:00:00Z");
  assert.ok(planReminders(payload(shifts), now).some((e) => e.key === "limit:2082-10-12"));
  assert.ok(!planReminders(payload(shifts, [vip, scape], [{ id: "v", kind: "vacation", start: "2082-10-01", end: "2082-10-31", officialVacation: true }]), now).some((e) => e.key.startsWith("limit:")));
});

test("server encrypts keys, deduplicates retries, and cancels obsolete reminders", async () => {
  const sqlite = new DatabaseSync(":memory:");
  globalThis.__WORKTRACKER_DB__ = { prepare(sql) { let values = []; return { bind(...args) { values = args; return this; }, async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }; }, async first() { return sqlite.prepare(sql).get(...values) || null; }, async all() { return { results: sqlite.prepare(sql).all(...values) }; } }; } };
  globalThis.__NOTIFICATION_KEY__ = "a".repeat(64);
  const db = await ensureNotifications();
  sqlite.exec("CREATE TABLE worktracker_state (user_email TEXT PRIMARY KEY, payload TEXT)");
  const date = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  let data = payload([shift("future", date)]);
  sqlite.prepare("INSERT INTO worktracker_state VALUES (?, ?)").run("owner@test", JSON.stringify(data));
  const encrypted = await sealKey("private-test-key", "owner@test");
  assert.ok(!encrypted.includes("private-test-key"));
  await db.prepare("INSERT INTO notification_connections (user_email,encrypted_key) VALUES (?,?)").bind("owner@test", encrypted).run();
  await registerDevice("owner@test", "device-id", true);
  const originalFetch = globalThis.fetch;
  const messages = new Map(); const cancelled = []; let dropped = false;
  globalThis.fetch = async (url, options) => {
    assert.equal(options.headers.Authorization, "Key private-test-key");
    if (options.method === "DELETE") { cancelled.push(url); return Response.json({ success: true }); }
    const body = JSON.parse(options.body);
    if (body.send_after) assert.ok(Date.parse(body.send_after) <= Date.now() + 30 * 86400000, "never submit beyond the provider's maximum");
    let id = messages.get(body.idempotency_key);
    if (!id) { id = `message-${messages.size}`; messages.set(body.idempotency_key, id); }
    if (!dropped) { dropped = true; throw new Error("Simulated response lost after provider accepted"); }
    return Response.json({ id });
  };
  try {
    await assert.rejects(reconcileNotifications("owner@test"));
    await reconcileNotifications("owner@test");
    const count = messages.size;
    assert.ok(count >= 2);
    await reconcileNotifications("owner@test");
    assert.equal(messages.size, count);
    assert.equal((await notificationStatus("owner@test")).error, null);
    data = payload([]);
    sqlite.prepare("UPDATE worktracker_state SET payload = ?").run(JSON.stringify(data));
    await reconcileNotifications("owner@test");
    assert.equal(cancelled.length, count);
    assert.equal((await notificationStatus("owner@test")).queued, 0);
    // Regress the production failure: an old rejected request beyond 30 days
    // must not be replayed, and must enter the queue on a later daily top-up.
    const farDate = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
    data = payload([shift("far-future", farDate)]);
    sqlite.prepare("UPDATE worktracker_state SET payload = ?").run(JSON.stringify(data));
    sqlite.prepare("INSERT INTO notification_queue (user_email,event_key,fingerprint,send_at,idempotency,status,request_body) VALUES (?,?,?,?,?,'pending',?)").run("owner@test", "old-failed-future", "hash", Date.now() + 40 * 86400000, "old-id", "{}");
    const before = messages.size;
    const maintenance = await maintainNotifications();
    assert.equal(maintenance.accounts[0].error, null);
    assert.equal(maintenance.accounts[0].queued, 0);
    assert.ok(maintenance.accounts[0].deferred >= 2);
    assert.equal(messages.size, before);
    const realNow = Date.now;
    const advanced = realNow() + 20 * 86400000;
    Date.now = () => advanced;
    try {
      const later = await maintainNotifications();
      assert.equal(later.accounts[0].error, null);
      assert.ok(later.accounts[0].queued >= 2);
    } finally { Date.now = realNow; }
  } finally { globalThis.fetch = originalFetch; sqlite.close(); }
});
test("employment dates bound weekly and monthly reports without losing a final invoice payday", async () => {
  const { invoiceReceipts } = await import(pathToFileURL(join(folder, "payroll.mjs")));
  const job = { ...vip, payCycle: "invoice", startedOn: "2082-11-15" };
  const rows = ["2082-11-14", "2082-11-15", "2082-11-30", "2082-12-01"].map(date => ({ ...shift(date, date, job.id), invoiceSent: date }));
  const ended = { ...job, active: false, deactivatedOn: "2082-11-30" };
  assert.deepEqual(rows.map(s => shiftWithinEmployment(s, ended)), [false,true,true,false]);
  for (const [a,b,visible] of [["2082-10-01","2082-10-31",false],["2082-11-02","2082-11-08",false],["2082-11-09","2082-11-15",true]]) {
    assert.equal(jobVisibleInPeriod(job, rows, parseDate(a), parseDate(b)), visible);
  }
  assert.equal(invoiceReceipts(ended, rows, parseDate("2082-12-01"), parseDate("2082-12-07")).length, 1);
});
