// Shared payroll rules: dashboard and background reminders use the same calculations.
export type Job = {
  id: string;
  name: string;
  color: string;
  baseRate: number;
  weekdayLoading: number;
  eveningLoading: number;
  eveningWeekdaysOnly: boolean;
  saturdayMultiplier: number;
  sundayMultiplier: number;
  payCycle: "weekly" | "fortnightly" | "invoice";
  active?: boolean;
  startedOn?: string;
  deactivatedOn?: string;
  scapePayRevision?: number;
};

export type CalculatorWeek = { personalAllowance: number; motherAllowance: number };
export type StudyPeriod = { id: string; kind: "stuvac" | "vacation"; start: string; end: string; officialVacation: boolean };
export type Profile = { name: string; limit: number; jobs: Job[]; avatarDataUrl?: string; calculatorWeeks?: Record<string, CalculatorWeek>; studyPeriods?: StudyPeriod[]; notificationPreferences?: { shiftReminderHours: number[] } };
export type VipLevel = "L1" | "L2" | "L3" | "L4";
export type Shift = {
  id: string;
  jobId: string;
  date: string;
  start: string;
  end: string;
  breakMinutes: number;
  note?: string;
  vipLevel?: VipLevel;
  uniformLaundry?: boolean;
  earlyStartIncrement?: boolean;
  calendarSource?: { key: string; start: string; end: string; date: string };
  invoiceSent?: string;
  calendarCancelled?: boolean;
  // Durable per-event opt-out, kept in cloud state even when hidden from lists.
  calendarIgnored?: boolean;
};
export type CloudPayload = { dataVersion: number; profile: Profile; shifts: Shift[]; onboarded: boolean };
export const VIP_LEVEL_RATES: Record<VipLevel, number> = { L1: 24, L2: 25, L3: 26, L4: 27 };
// Correct the app's former Scape preset from example pay settings.
// Migrate once, preserve custom rates and every non-pay field, and use this
// same resolver for older cloud payloads consumed by background reminders.
export function currentPayJob(job: Job): Job {
  if (!(job.id === "scape" || job.name.toLowerCase() === "scape") || (job.scapePayRevision || 0) >= 1) return job;
  const legacyBase = Math.abs(job.baseRate - 18) < 0.0001;
  return { ...job, scapePayRevision: 1,
    baseRate: legacyBase ? 20 : job.baseRate,
    eveningLoading: legacyBase && Math.abs(job.eveningLoading - 1) < 0.0001 ? 2 : job.eveningLoading,
  };
}
export function currentPayProfile(profile: Profile): Profile {
  return { ...profile, jobs: profile.jobs.map(currentPayJob) };
}
// deactivatedOn is the inclusive last working date, editable in Settings.
// Raw shift records remain intact; only report/notification eligibility changes.
export function shiftWithinEmployment(shift: Shift, job?: Job, fallback = localISO(new Date())) {
  return Boolean(!shift.calendarIgnored && !shift.calendarCancelled && job && shift.jobId === job.id && (!job.startedOn || shift.date >= job.startedOn) && (job.active !== false || shift.date <= (job.deactivatedOn || fallback)));
}
export function jobVisibleInPeriod(job: Job, shifts: Shift[], start: Date, end: Date, fallback = localISO(new Date())) {
  if (job.startedOn && localISO(end) < job.startedOn) return false;
  if (job.active !== false) return true;
  const from = localISO(start), until = localISO(end);
  return from <= (job.deactivatedOn || fallback) && shifts.some((shift) => shift.date >= from && shift.date <= until && shiftWithinEmployment(shift, job, fallback));
}
export function localISO(d: Date) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function invoiceReceipts(job: Job, shifts: Shift[], from: Date, to: Date) {
  const groups = new Map<string, Shift[]>();
  for (const s of shifts) {
    if (!shiftWithinEmployment(s, job) || !s.invoiceSent) continue;
    const day = localISO(addDays(parseDate(s.invoiceSent), 2));
    if (day < localISO(from) || day > localISO(to)) continue;
    groups.set(day, [...(groups.get(day) || []), s]);
  }
  return [...groups].sort(([a],[b]) => a.localeCompare(b)).map(([day, items]) => {
    const dates = items.map(s => s.date).sort();
    const gross = grossPayForShifts(items, job), tax = estimatedPayPeriodTax(gross, job.payCycle);
    return {job, shifts: items, payday: parseDate(day), start: parseDate(dates[0]), end: parseDate(dates[dates.length-1]), gross, tax, net: Math.max(0, gross-tax)};
  });
}

export function parseDate(value: string) {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function mondayOf(date: Date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay() || 7;
  d.setDate(d.getDate() - day + 1);
  return d;
}

export function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function formatShort(date: Date) {
  return date.toLocaleDateString("en-AU", { day: "numeric", month: "short" });
}

export function vipPaydayForWeek(weekStart: Date) {
  return addDays(weekStart, 9);
}

export function scapePayPeriodForWeek(weekStart: Date) {
  const anchorStart = new Date(2026, 7, 3);
  const daysFromAnchor = Math.round((Date.UTC(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate()) - Date.UTC(2026, 7, 3)) / 86400000);
  const cycle = Math.floor(daysFromAnchor / 14);
  const start = addDays(anchorStart, cycle * 14);
  return { start, end: addDays(start, 13), payday: addDays(start, 17) };
}

export function scapePayPeriodPaidInWeek(weekStart: Date) {
  const weekEnd = addDays(weekStart, 6);
  const anchorPayday = new Date(2026, 7, 20);
  const daysFromAnchor = Math.round((Date.UTC(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate()) - Date.UTC(2026, 7, 20)) / 86400000);
  const payday = addDays(anchorPayday, Math.ceil(daysFromAnchor / 14) * 14);
  if (payday > weekEnd) return null;
  const end = addDays(payday, -4);
  return { start: addDays(end, -13), end, payday };
}

export function scapePayPeriodPaidBetween(startDate: Date, endDate: Date) {
  const anchorPayday = new Date(2026, 7, 20);
  const daysFromAnchor = Math.round((Date.UTC(startDate.getFullYear(), startDate.getMonth(), startDate.getDate()) - Date.UTC(2026, 7, 20)) / 86400000);
  const payday = addDays(anchorPayday, Math.ceil(daysFromAnchor / 14) * 14);
  if (payday > endDate) return null;
  const end = addDays(payday, -4);
  return { start: addDays(end, -13), end, payday };
}

export function rentDateOnOrAfter(date: Date) {
  const anchor = new Date(2026, 8, 8);
  const daysFromAnchor = Math.round((Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(2026, 8, 8)) / 86400000);
  return addDays(anchor, Math.ceil(daysFromAnchor / 14) * 14);
}

export function isVipJob(job?: Job) {
  return Boolean(job && (job.id === "vip" || /vipeople|spark/i.test(job.name)));
}

export function shiftMath(shift: Shift, job?: Job) {
  if (!job || shift.calendarIgnored || shift.calendarCancelled) return { hours: 0, pay: 0, eveningHours: 0, minimumCallApplied: false, earlyStartPay: 0 };
  job = currentPayJob(job);
  const [sh, sm] = shift.start.split(":").map(Number);
  const [eh, em] = shift.end.split(":").map(Number);
  const startMin = sh * 60 + sm;
  let endMin = eh * 60 + em;
  if (endMin <= startMin) endMin += 24 * 60;
  const scheduled = Math.max(0, endMin - startMin);
  const workedMin = Math.max(0, scheduled - Number(shift.breakMinutes || 0));
  const hours = workedMin / 60;
  const date = parseDate(shift.date);
  const day = date.getDay();
  const multiplier = day === 6 ? job.saturdayMultiplier : day === 0 ? job.sundayMultiplier : 1 + (job.weekdayLoading || 0);
  const vipShift = isVipJob(job);
  const baseRate = vipShift ? VIP_LEVEL_RATES[shift.vipLevel || "L1"] : job.baseRate;
  const paidHours = vipShift ? Math.max(hours, 3) : hours;

  // Evening loading applies to worked time falling after 6pm. For an overnight
  // shift the interval continues beyond midnight. Without a break timestamp we
  // conservatively cap loaded minutes to total worked minutes.
  const eveningScheduled = job.eveningWeekdaysOnly && (day === 0 || day === 6) ? 0 : Math.max(0, endMin - Math.max(startMin, 18 * 60));
  const eveningMinutes = Math.min(workedMin, eveningScheduled);
  const eveningHours = eveningMinutes / 60;
  // Add $10 per paid hour across a qualifying shift, selected by the user.
  // This addition is separate from weekend multipliers.
  const earlyStartPay = vipShift && shift.earlyStartIncrement && startMin < 4 * 60 + 59 ? paidHours * 10 : 0;
  const pay = paidHours * baseRate * multiplier + eveningHours * job.eveningLoading + earlyStartPay;
  return { hours, pay, eveningHours, minimumCallApplied: vipShift && hours < 3, earlyStartPay };
}

export function laundryAllowance(shifts: Shift[], job?: Job) {
  if (!isVipJob(job)) return 0;
  const daysByWeek = new Map<string, Set<string>>();
  shifts.filter((shift) => !shift.calendarIgnored && !shift.calendarCancelled && shift.jobId === job?.id && shift.uniformLaundry).forEach((shift) => {
    const weekKey = localISO(mondayOf(parseDate(shift.date)));
    const days = daysByWeek.get(weekKey) || new Set<string>();
    days.add(shift.date);
    daysByWeek.set(weekKey, days);
  });
  return Array.from(daysByWeek.values()).reduce((sum, days) => sum + Math.min(days.size * 1.36, 6.8), 0);
}

export function grossPayForShifts(shifts: Shift[], job?: Job) {
  return shifts.reduce((sum, shift) => sum + shiftMath(shift, job).pay, 0) + laundryAllowance(shifts, job);
}

export function laundryForShift(shift: Shift, allShifts: Shift[], job?: Job) {
  if (shift.calendarIgnored || shift.calendarCancelled || !shift.uniformLaundry || !isVipJob(job)) return 0;
  const weekStart = mondayOf(parseDate(shift.date));
  const weekEnd = addDays(weekStart, 6);
  const eligible = allShifts.filter((item) => item.jobId === shift.jobId && item.uniformLaundry && parseDate(item.date) >= weekStart && parseDate(item.date) <= weekEnd)
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  const firstByDate = eligible.filter((item, index) => eligible.findIndex((candidate) => candidate.date === item.date) === index).slice(0, 5);
  return firstByDate.some((item) => item.id === shift.id) ? 1.36 : 0;
}

export function hoursLabel(hours: number) {
  return `${hours.toFixed(hours % 1 === 0 ? 0 : 1)}h`;
}

// Rough 2026–27 Australian resident income-tax estimate. This intentionally
// excludes Medicare levy, offsets and deductions; each job/week is annualised
// independently to mirror the user's payroll outlook.
export function estimatedAnnualTax(income: number) {
  if (income <= 18200) return 0;
  if (income <= 45000) return (income - 18200) * 0.15;
  if (income <= 135000) return 4020 + (income - 45000) * 0.30;
  if (income <= 190000) return 31020 + (income - 135000) * 0.37;
  return 51370 + (income - 190000) * 0.45;
}

export function estimatedPayPeriodTax(gross: number, payCycle: Job["payCycle"]) {
  const periods = payCycle === "fortnightly" ? 26 : 52;
  return estimatedAnnualTax(gross * periods) / periods;
}

export function studyWindow(periods: StudyPeriod[], start: Date, end: Date) {
  const dates: string[] = [];
  for (let day = new Date(start); day <= end; day = addDays(day, 1)) dates.push(localISO(day));
  const valid = periods.filter((period) => period.start && period.end && period.start <= period.end);
  const vacations = valid.filter((period) => period.kind === "vacation" && period.officialVacation);
  const covered = dates.filter((date) => vacations.some((period) => date >= period.start && date <= period.end) && !valid.some((period) => period.kind === "stuvac" && date >= period.start && date <= period.end)).length;
  return { unlimited: dates.length > 0 && covered === dates.length, mixed: covered > 0 && covered < dates.length,
    stuvac: valid.some((period) => period.kind === "stuvac" && period.start <= localISO(end) && period.end >= localISO(start)) };
}

