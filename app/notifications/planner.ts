import { type CloudPayload, addDays, localISO, mondayOf, parseDate, shiftMath, grossPayForShifts, estimatedPayPeriodTax, scapePayPeriodForWeek, studyWindow, shiftWithinEmployment } from "../payroll";

export type Reminder = { key: string; at: number; title: string; body: string };
const dollars = (n: number) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(n);
export function notificationDate(date: string) {
  const day = Number(date.slice(8, 10));
  const suffix = day % 100 >= 11 && day % 100 <= 13 ? "th" : day % 10 === 1 ? "st" : day % 10 === 2 ? "nd" : day % 10 === 3 ? "rd" : "th";
  const month = new Intl.DateTimeFormat("en-AU", { month: "long" }).format(parseDate(date));
  return `${day}${suffix} ${month} ${date.slice(0, 4)}`;
}
export function notificationTime(time: string) {
  const [hour, minute] = time.split(":").map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")}${hour >= 12 ? "PM" : "AM"}`;
}
export function sydneyDate(now: number) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  return ["year", "month", "day"].map((name) => parts.find((p) => p.type === name)!.value).join("-");
}
// Convert wall-clock time through IANA timezone data, including DST changes.
export function sydneyInstant(date: string, time: string) {
  const wall = Date.parse(`${date}T${time}:00Z`);
  let instant = wall;
  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(instant);
    const p = (name: string) => parts.find((part) => part.type === name)!.value;
    const represented = Date.parse(`${p("year")}-${p("month")}-${p("day")}T${p("hour")}:${p("minute")}:${p("second")}Z`);
    instant += wall - represented;
  }
  return instant;
}

export function planReminders(payload: CloudPayload, now = Date.now()): Reminder[] {
  const { profile, shifts } = payload;
  const jobs = profile.jobs;
  const today = sydneyDate(now);
  const currentMonday = mondayOf(parseDate(today));
  const reminders: Reminder[] = [];
  const eligible = shifts.filter((shift) => {
    const job = jobs.find((j) => j.id === shift.jobId);
    return shiftWithinEmployment(shift, job, today);
  });
  // Queue all entered future shifts, without requiring the website to stay open.
  for (const shift of eligible) {
    const job = jobs.find((j) => j.id === shift.jobId)!;
    const start = sydneyInstant(shift.date, shift.start);
    const endDate = shift.end <= shift.start ? localISO(addDays(parseDate(shift.date), 1)) : shift.date;
    const details = `${notificationDate(shift.date)} · ${notificationTime(shift.start)}–${notificationTime(shift.end)}${endDate !== shift.date ? ` on ${notificationDate(endDate)}` : ""}.`;
    for (const hours of [24, 12, 0.5]) {
      const at = start - hours * 3600000;
      const countdown = hours < 1 ? `${hours * 60} minutes` : `${hours} hours`;
      const body = `Your scheduled shift starts in ${countdown}. ${details}`;
      if (at > now) reminders.push({ key: `shift:${shift.id}:${hours}`, at, title: `Hello Sir! · ${job.name}`, body });
    }
    const endingAt = sydneyInstant(endDate, shift.end) - 10 * 60000;
    // An end reminder can still be queued after a shift has started. For a
    // shift shorter than ten minutes, do not send it before the shift begins.
    if (endingAt > now && endingAt >= start) reminders.push({ key: `shift-end:${shift.id}:10`, at: endingAt, title: "Hello Sir!", body: `Your shift ends in 10 minutes at ${notificationTime(shift.end)}. Remember to clock off when you finish.` });
  }
  // Only payroll periods containing recorded shifts have a known estimate.
  const payrolls = new Map<string, { job: typeof jobs[number]; start: Date; end: Date; payday: Date }>();
  for (const shift of eligible) {
    const job = jobs.find((j) => j.id === shift.jobId)!;
    const monday = mondayOf(parseDate(shift.date));
    if (job.payCycle === "invoice" && !shift.invoiceSent) continue;
    const period = job.payCycle === "invoice" ? {start:parseDate(shift.invoiceSent!), end:parseDate(shift.invoiceSent!), payday:addDays(parseDate(shift.invoiceSent!),2)} : job.payCycle === "fortnightly" ? scapePayPeriodForWeek(monday) : { start: monday, end: addDays(monday, 6), payday: addDays(monday, 9) };
    payrolls.set(`${job.id}:${localISO(period.payday)}`, { job, ...period });
  }
  for (const [key, { job, start, end, payday }] of payrolls) {
    const at = sydneyInstant(localISO(addDays(payday, -1)), "09:00");
    if (at <= now) continue;
    const periodShifts = eligible.filter((s) => s.jobId === job.id && (job.payCycle === "invoice" ? s.invoiceSent === localISO(start) : s.date >= localISO(start) && s.date <= localISO(end)));
    const gross = grossPayForShifts(periodShifts, job);
    const tax = estimatedPayPeriodTax(gross, job.payCycle);
    reminders.push({ key: `payday:${key}`, at, title: `${job.name} · payday tomorrow`, body: `Estimated take-home ${dollars(gross - tax)} tomorrow (${dollars(gross)} gross, ${dollars(tax)} estimated tax). Based on recorded shifts for ${localISO(start)}–${localISO(end)}.` });
  }
  // Use the same Monday–Sunday rolling-fortnight window as the Overview.
  const weeks = new Map<string, Date>([[localISO(currentMonday), currentMonday]]);
  for (const shift of eligible) {
    const monday = mondayOf(parseDate(shift.date));
    for (const week of [monday, addDays(monday, 7)]) if (week >= currentMonday) weeks.set(localISO(week), week);
  }
  for (const [key, monday] of weeks) {
    const start = addDays(monday, -7), end = addDays(monday, 6);
    if (studyWindow(profile.studyPeriods || [], start, end).unlimited) continue;
    const hours = eligible.filter((s) => s.date >= localISO(start) && s.date <= localISO(end)).reduce((sum, s) => sum + shiftMath(s, jobs.find((j) => j.id === s.jobId)).hours, 0);
    const limit = profile.limit || 48;
    if (hours < limit - 3) continue;
    const at = key === localISO(currentMonday) ? now + 10000 : sydneyInstant(key, "09:00");
    reminders.push({ key: `limit:${key}`, at, title: hours > limit ? "Work limit · review your shifts" : "Work limit · getting close", body: `${hours.toFixed(1)}h recorded for ${localISO(start)}–${localISO(end)}. ${hours > limit ? `${(hours - limit).toFixed(1)}h over` : `${(limit - hours).toFixed(1)}h left against`} your ${limit}h reference. Includes scheduled shifts; review before accepting more work.` });
  }
  return reminders.sort((a, b) => a.at - b.at);
}
