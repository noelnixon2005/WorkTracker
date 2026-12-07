import ICAL from "ical.js";
import { type Shift, type CloudPayload } from "../payroll";

export type CalendarShift = { key: string; date: string; start: string; end: string; note: string; cancelled: boolean };
export function normalizeCalendarURL(input: string) {
  const url = new URL(input.trim().replace(/^webcal:/i, "https:"));
  if (url.protocol !== "https:" || !/^p\d+-caldav\.icloud\.com$/.test(url.hostname) || !url.pathname.startsWith("/published/") || url.username || url.password || url.port || url.search || url.hash) throw new Error("Use an iCloud published calendar link.");
  return url.toString();
}
export function calendarDate(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  return ["year", "month", "day"].map((k) => parts.find((p) => p.type === k)!.value).join("-");
}
function wallTime(time: ICAL.Time) {
  if (time.zone.tzid === "floating") return { date: time.toString().slice(0, 10), clock: time.toString().slice(11, 16) };
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(time.toJSDate());
  const part = (k: string) => parts.find((p) => p.type === k)!.value;
  return { date: `${part("year")}-${part("month")}-${part("day")}`, clock: `${part("hour")}:${part("minute")}` };
}
export function parseCalendar(raw: string, from: string, until: string): CalendarShift[] {
  if (!raw.includes("BEGIN:VCALENDAR") || !raw.includes("END:VCALENDAR")) throw new Error("The calendar feed is invalid. Your saved shifts were kept.");
  const calendar = new ICAL.Component(ICAL.parse(raw));
  for (const zone of calendar.getAllSubcomponents("vtimezone")) ICAL.TimezoneService.register(new ICAL.Timezone(zone));
  const events = calendar.getAllSubcomponents("vevent");
  const output = new Map<string, CalendarShift>();
  let steps = 0;
  const add = (event: ICAL.Event, start: ICAL.Time, end: ICAL.Time, key: string) => {
    if (start.isDate || end.isDate) return; // Holidays/time away are not paid shifts.
    const s = wallTime(start), e = wallTime(end);
    if (s.date < from || s.date > until) return;
    const duration = end.subtractDateTz(start).toSeconds();
    if (duration <= 0 || duration > 86400) throw new Error("A calendar shift has unsupported times. Your saved shifts were kept.");
    const status = String(event.component.getFirstPropertyValue("status") || "").toUpperCase();
    if (status === "TENTATIVE") return;
    output.set(key, { key, date: s.date, start: s.clock, end: e.clock, note: [event.summary, event.location].filter(Boolean).join(" · "), cancelled: status === "CANCELLED" });
  };
  const masters = events.filter((e) => !e.hasProperty("recurrence-id"));
  for (const component of masters) {
    const event = new ICAL.Event(component);
    if (!event.uid || !event.startDate) throw new Error("A calendar entry is missing its identity or time.");
    const exceptions = events.filter((e) => e.hasProperty("recurrence-id") && e.getFirstPropertyValue("uid") === event.uid);
    for (const exception of exceptions) event.relateException(new ICAL.Event(exception));
    if (event.isRecurring()) {
      const iterator = event.iterator();
      for (let next = iterator.next(); next; next = iterator.next()) {
        if (++steps > 50000) throw new Error("This calendar is too large to safely expand.");
        if (next.toString().slice(0, 10) > until) break;
        const occurrence = event.getOccurrenceDetails(next);
        add(occurrence.item, occurrence.startDate, occurrence.endDate, `${event.uid}|${next.toString()}`);
      }
    } else add(event, event.startDate, event.endDate, event.uid);
  }
  // Detached exceptions may survive after their series master was removed.
  for (const component of events.filter((e) => e.hasProperty("recurrence-id") && !masters.some((m) => m.getFirstPropertyValue("uid") === e.getFirstPropertyValue("uid")))) {
    const event = new ICAL.Event(component);
    add(event, event.startDate, event.endDate, `${event.uid}|${event.recurrenceId.toString()}`);
  }
  return [...output.values()].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
}

export function mergeCalendar(payload: CloudPayload, events: CalendarShift[], jobId: string, from: string, until: string, today: string) {
  const shifts: Shift[] = payload.shifts.map((s) => ({ ...s }));
  let added = 0, updated = 0, matched = 0, cancelled = 0;
  const seen = new Set<string>();
  for (const event of events) {
    seen.add(event.key);
    // An owner's opt-out wins over feed changes, including reactivation.
    // Keys include recurrence identity, so other occurrences still import.
    if (shifts.some((s) => s.jobId === jobId && s.calendarSource?.key === event.key && s.calendarIgnored)) continue;
    let index = shifts.findIndex((s) => s.jobId === jobId && s.calendarSource?.key === event.key);
    if (index < 0 && !event.cancelled) {
      const candidates = shifts.map((s, i) => ({ s, i })).filter(({ s }) => s.jobId === jobId && !s.calendarSource && !s.calendarCancelled && s.date === event.date);
      const exact = candidates.filter(({ s }) => s.start === event.start && s.end === event.end);
      const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
      const interval = (start: string, end: string) => { const a = minutes(start), b = minutes(end); return [a, b <= a ? b + 1440 : b]; };
      const [eventStart, eventEnd] = interval(event.start, event.end);
      // Match a single substantially overlapping manual record with small
      // clock-on/off corrections. Ambiguous matches require review.
      const matches = exact.length ? exact : candidates.filter(({ s }) => {
        const [start, end] = interval(s.start, s.end);
        const overlap = Math.max(0, Math.min(end, eventEnd) - Math.max(start, eventStart));
        return Math.abs(start - eventStart) <= 60 && Math.abs(end - eventEnd) <= 120 && overlap >= Math.min(end - start, eventEnd - eventStart) * 0.75;
      });
      if (matches.length > 1) throw new Error("Multiple saved shifts match one Dayforce shift. Resolve those duplicates before syncing.");
      if (matches.length === 1) { index = matches[0].i; matched++; }
    }
    const source = { key: event.key, date: event.date, start: event.start, end: event.end };
    if (index < 0) {
      if (event.cancelled) continue;
      shifts.push({ id: crypto.randomUUID(), jobId, date: event.date, start: event.start, end: event.end, breakMinutes: 0, note: event.note, calendarSource: source, calendarCancelled: false });
      added++;
    } else {
      const original = shifts[index];
      const prior = original.calendarSource;
      // Preserve a manually corrected clock-on/off time; edits are actuals.
      const manualTimes = prior ? original.start !== prior.start || original.end !== prior.end || original.date !== prior.date : original.start !== event.start || original.end !== event.end;
      const next = { ...original, ...(!manualTimes ? { date: event.date, start: event.start, end: event.end } : {}), calendarSource: source, calendarCancelled: event.cancelled && original.date >= today };
      if (JSON.stringify(original) !== JSON.stringify(next)) { shifts[index] = next; updated++; }
      if (next.calendarCancelled && !original.calendarCancelled) cancelled++;
    }
  }
  // Soft cancellation preserves history and applies only to linked future shifts.
  // An empty feed never cancels everything: it may be a temporary iCloud export.
  if (events.length) for (let i = 0; i < shifts.length; i++) {
    const s = shifts[i];
    if (s.jobId === jobId && s.calendarSource && s.date >= today && s.date >= from && s.date <= until && !seen.has(s.calendarSource.key) && !s.calendarCancelled) {
      shifts[i] = { ...s, calendarCancelled: true }; cancelled++;
    }
  }
  return { payload: { ...payload, shifts }, counts: { added, updated, matched, cancelled } };
}
