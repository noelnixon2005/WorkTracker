"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import NotificationSettings from "./notification-settings";
import CalendarSettings from "./calendar-settings";
import { invoiceReceipts, shiftWithinEmployment, jobVisibleInPeriod, currentPayProfile } from "./payroll";
import { Job, CalculatorWeek, StudyPeriod, Profile, VipLevel, Shift, CloudPayload, VIP_LEVEL_RATES, localISO, parseDate, mondayOf, addDays, formatShort, vipPaydayForWeek, scapePayPeriodForWeek, scapePayPeriodPaidInWeek, scapePayPeriodPaidBetween, rentDateOnOrAfter, isVipJob, shiftMath, laundryAllowance, grossPayForShifts, laundryForShift, hoursLabel, estimatedAnnualTax, estimatedPayPeriodTax, studyWindow } from "./payroll";

type SyncStatus = "connecting" | "syncing" | "synced" | "offline" | "waiting";
type PayBreakdown = { job: Job; shifts: Shift[]; start: Date; end: Date; payday: Date; gross: number; tax: number; net: number };

const STORAGE_KEY = "worktracker-v1";
const FX_CACHE_KEY = "worktracker-aud-aed-v1";
const DATA_VERSION = 4;
const DEFAULT_JOBS: Job[] = [
  { id: "vip", name: "VIPeople", color: "#142F63", baseRate: 24, weekdayLoading: 0, eveningLoading: 0, eveningWeekdaysOnly: false, saturdayMultiplier: 1, sundayMultiplier: 1, payCycle: "weekly", active: true },
  { id: "scape", name: "Scape", color: "#E8468B", baseRate: 20, weekdayLoading: 0.25, eveningLoading: 2, eveningWeekdaysOnly: true, saturdayMultiplier: 1.5, sundayMultiplier: 1.75, payCycle: "fortnightly", active: true, scapePayRevision: 1 },
];
const SUPER_GUARANTEE_RATE = 0.12;

const money = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });
const aedMoney = new Intl.NumberFormat("en-AE", { style: "currency", currency: "AED", maximumFractionDigits: 2 });
const makeId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
const taxMoney = (value: number) => value > 0.004 ? `−${money.format(value)}` : money.format(0);

function WorkTrackerMark({ small = false }: { small?: boolean }) {
  return <div className={`brand-mark${small ? " small" : ""}`} aria-hidden="true">
    <svg viewBox="0 0 28 28">
      <rect x="4" y="6" width="3" height="15" rx="1.5" />
      <rect x="12.5" y="10" width="3" height="11" rx="1.5" />
      <rect x="21" y="3" width="3" height="18" rx="1.5" />
      <path d="M4.8 7.5 9 20l5-8 5 8 4.2-15.5" />
      <circle cx="23" cy="4.5" r="2.2" />
    </svg>
  </div>;
}

function financialYearEarnings(jobs: Job[], shifts: Shift[], start: Date, end: Date, inactiveCutoff: Date) {
  let gross = 0;
  let tax = 0;
  for (const job of jobs) {
    const jobShifts = shifts.filter((shift) => shiftWithinEmployment(shift, job, localISO(inactiveCutoff)));
    const included = jobShifts.filter((shift) => parseDate(shift.date) >= start && parseDate(shift.date) <= end);
    gross += grossPayForShifts(included, job);
    const periods = new Map<string, { start: Date; end: Date; shifts: Shift[] }>();
    for (const shift of included) {
      const weekStart = mondayOf(parseDate(shift.date));
      const period = job.payCycle === "fortnightly" ? scapePayPeriodForWeek(weekStart) : { start: weekStart, end: addDays(weekStart, 6) };
      const key = localISO(period.start);
      const group = periods.get(key) || { start: period.start, end: period.end, shifts: [] };
      group.shifts.push(shift);
      periods.set(key, group);
    }
    for (const period of periods.values()) {
      const fullPeriod = jobShifts.filter((shift) => parseDate(shift.date) >= period.start && parseDate(shift.date) <= period.end);
      const periodGross = grossPayForShifts(fullPeriod, job);
      // Keep the card's existing shift-date basis. For a payroll straddling
      // 1 July, allocate its withholding to the earnings included in this FY.
      if (periodGross > 0) tax += estimatedPayPeriodTax(periodGross, job.payCycle) * grossPayForShifts(period.shifts, job) / periodGross;
    }
  }
  const displayedTax = Math.round(tax * 100) / 100;
  return { gross, tax: displayedTax, net: Math.max(0, Math.round(gross * 100) / 100 - displayedTax) };
}

export default function Home() {
  const [ready, setReady] = useState(false);
  const [profile, setProfile] = useState<Profile>({ name: "WorkTracker User", limit: 48, jobs: DEFAULT_JOBS });
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [onboarded, setOnboarded] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [monthOffset, setMonthOffset] = useState(0);
  const [fortnightOffset, setFortnightOffset] = useState(0);
  const [weekOffset, setWeekOffset] = useState(0);
  const [calculatorWeekOffset, setCalculatorWeekOffset] = useState(0);
  const [tab, setTab] = useState<"overview" | "shifts" | "calculator" | "settings">("overview");
  const [showAdd, setShowAdd] = useState(false);
  const [paySelection, setPaySelection] = useState<{ jobId: string; day?: string; source: "earned" | "paid" } | null>(null);
  const [calendarDate, setCalendarDate] = useState<string | null>(null);
  const [editingShiftId, setEditingShiftId] = useState<string | null>(null);
  const [copyingShift, setCopyingShift] = useState(false);
  const [shiftDraft, setShiftDraft] = useState({ invoiceSent: "", jobId: "vip", date: localISO(new Date()), start: "09:00", end: "17:00", breakMinutes: 0, note: "", vipLevel: "L1" as VipLevel, uniformLaundry: false, earlyStartIncrement: false });
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("connecting");
  const [aedFx, setAedFx] = useState<{ rate: number; date: string; fresh: boolean } | null>(null);
  const cloudVersion = useRef<number | null>(null);
  const cloudReady = useRef(false);
  const applyingCloud = useRef(false);
  const migrationPayload = useRef<CloudPayload | null>(null);
  const pendingCloudPayload = useRef<CloudPayload | null>(null);
  const syncInFlight = useRef(false);

  /* eslint-disable react-hooks/set-state-in-effect -- one-time client hydration restores the existing browser copy before cloud migration. */
  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        let restoredProfile: Profile = { name: "WorkTracker User", limit: 48, jobs: DEFAULT_JOBS };
        if (saved.profile) {
          const needsMigration = Number(saved.dataVersion || 1) < DATA_VERSION;
          const migratedJobs = (saved.profile.jobs || DEFAULT_JOBS).map((job: Job) => {
            if (needsMigration && (job.id === "scape" || job.name?.toLowerCase() === "scape")) {
              return { ...job, baseRate: 18, weekdayLoading: 0.25, eveningLoading: 1, eveningWeekdaysOnly: true, saturdayMultiplier: 1.5, sundayMultiplier: 1.75, payCycle: "fortnightly" as const, active: job.active !== false };
            }
            return { ...job, weekdayLoading: job.weekdayLoading || 0, eveningWeekdaysOnly: job.eveningWeekdaysOnly || false, payCycle: job.payCycle || "weekly", active: job.active !== false };
          });
          restoredProfile = currentPayProfile({ ...saved.profile, jobs: migratedJobs });
          setProfile(restoredProfile);
        }
        const restoredShifts: Shift[] = Array.isArray(saved.shifts) ? saved.shifts : [];
        if (Array.isArray(saved.shifts)) setShifts(restoredShifts);
        const restoredOnboarded = Boolean(saved.onboarded);
        setOnboarded(restoredOnboarded);
        if (saved.theme === "dark" || saved.theme === "light") setTheme(saved.theme);
        if (restoredOnboarded || restoredShifts.length > 0) {
          migrationPayload.current = { dataVersion: DATA_VERSION, profile: restoredProfile, shifts: restoredShifts, onboarded: restoredOnboarded };
        }
      }
    } catch { /* keep safe defaults */ }
    setReady(true);
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (!ready) return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ dataVersion: DATA_VERSION, profile, shifts, onboarded, theme }));
  }, [profile, shifts, onboarded, theme, ready]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    try {
      const cached = JSON.parse(localStorage.getItem(FX_CACHE_KEY) || "null") as { rate?: number; date?: string } | null;
      if (cached && Number.isFinite(cached.rate) && cached.date) setAedFx({ rate: Number(cached.rate), date: cached.date, fresh: false });
    } catch { /* wait for the live rate */ }

    void fetch("/api/fx", { cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error("Rate unavailable");
      return response.json() as Promise<{ rate: number; date: string }>;
    }).then((result) => {
      if (cancelled || !Number.isFinite(result.rate)) return;
      const next = { rate: result.rate, date: result.date, fresh: true };
      setAedFx(next);
      localStorage.setItem(FX_CACHE_KEY, JSON.stringify({ rate: result.rate, date: result.date }));
    }).catch(() => { /* retain the last successful daily rate */ });
    return () => { cancelled = true; };
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;

    function applyCloudPayload(payload: CloudPayload, version: number) {
      if (cancelled) return;
      applyingCloud.current = true;
      cloudVersion.current = version;
      setProfile(currentPayProfile(payload.profile));
      setShifts(payload.shifts);
      setOnboarded(payload.onboarded);
      setSyncStatus("synced");
    }

    async function connectCloud() {
      setSyncStatus("connecting");
      try {
        const response = await fetch("/api/sync", { cache: "no-store" });
        if (!response.ok) {
          if (!cancelled) setSyncStatus("offline");
          return;
        }
        const cloud = await response.json();
        if (cloud.exists) {
          applyCloudPayload(cloud.payload as CloudPayload, Number(cloud.version));
          return;
        }

        const legacy = migrationPayload.current;
        if (!legacy) {
          if (!cancelled) setSyncStatus("waiting");
          return;
        }

        if (!cancelled) setSyncStatus("syncing");
        const migration = await fetch("/api/sync", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ payload: legacy, baseVersion: null }),
        });
        const result = await migration.json();
        if (migration.ok) {
          cloudVersion.current = Number(result.version);
          if (!cancelled) setSyncStatus("synced");
        } else if (migration.status === 409 && result.current?.exists) {
          applyCloudPayload(result.current.payload as CloudPayload, Number(result.current.version));
        } else if (!cancelled) {
          setSyncStatus("offline");
        }
      } catch {
        if (!cancelled) setSyncStatus("offline");
      } finally {
        cloudReady.current = true;
      }
    }

    void connectCloud();
    return () => { cancelled = true; };
  }, [ready]);

  useEffect(() => {
    if (!ready || !cloudReady.current) return;
    if (applyingCloud.current) {
      applyingCloud.current = false;
      return;
    }
    if (cloudVersion.current === null) return;
    pendingCloudPayload.current = { dataVersion: DATA_VERSION, profile, shifts, onboarded };
    const timer = window.setTimeout(() => { void flushCloudSave(); }, 500);
    return () => window.clearTimeout(timer);
  }, [profile, shifts, onboarded, ready]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    return () => { delete document.documentElement.dataset.theme; };
  }, [theme]);

  async function flushCloudSave() {
    if (syncInFlight.current || cloudVersion.current === null || !pendingCloudPayload.current) return;
    const payload = pendingCloudPayload.current;
    pendingCloudPayload.current = null;
    syncInFlight.current = true;
    setSyncStatus("syncing");
    try {
      const response = await fetch("/api/sync", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload, baseVersion: cloudVersion.current }),
      });
      const result = await response.json();
      if (response.ok) {
        cloudVersion.current = Number(result.version);
        setSyncStatus("synced");
      } else if (response.status === 409 && result.current?.exists) {
        applyingCloud.current = true;
        cloudVersion.current = Number(result.current.version);
        setProfile(currentPayProfile(result.current.payload.profile));
        setShifts(result.current.payload.shifts);
        setOnboarded(Boolean(result.current.payload.onboarded));
        setSyncStatus("synced");
      } else {
        pendingCloudPayload.current = payload;
        setSyncStatus("offline");
      }
    } catch {
      pendingCloudPayload.current = payload;
      setSyncStatus("offline");
    } finally {
      syncInFlight.current = false;
    }
  }

  useEffect(() => {
    const retry = () => { if (pendingCloudPayload.current) void flushCloudSave(); };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, []);

  async function pullLatestCloud() {
    if (!cloudReady.current || syncInFlight.current || pendingCloudPayload.current) return;
    try {
      const response = await fetch("/api/sync", { cache: "no-store" });
      if (!response.ok) return;
      const cloud = await response.json();
      if (!cloud.exists) return;
      const nextVersion = Number(cloud.version);
      if (cloudVersion.current !== null && nextVersion <= cloudVersion.current) return;
      applyingCloud.current = true;
      cloudVersion.current = nextVersion;
      setProfile(currentPayProfile(cloud.payload.profile));
      setShifts(cloud.payload.shifts);
      setOnboarded(Boolean(cloud.payload.onboarded));
      setSyncStatus("synced");
    } catch { /* keep the local copy and retry on the next focus/poll */ }
  }

  useEffect(() => {
    if (!ready) return;
    const onFocus = () => { void pullLatestCloud(); };
    const onVisibility = () => { if (document.visibilityState === "visible") void pullLatestCloud(); };
    const poll = window.setInterval(() => { if (document.visibilityState === "visible") void pullLatestCloud(); }, 20000);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ready]);

  useEffect(() => {
    if (!ready || !profile.jobs.some((job) => job.active === false && !job.deactivatedOn)) return;
    // Older synced profiles did not record when a job was deactivated.
    // Establish a fixed cutoff once so scheduled earnings cannot reappear later.
    setProfile((current) => ({ ...current, jobs: current.jobs.map((job) =>
      job.active === false && !job.deactivatedOn ? { ...job, deactivatedOn: localISO(new Date()) } : job
    ) }));
  }, [ready, profile.jobs]);

  useEffect(() => {
    if (!ready || profile.notificationPreferences) return;
    setProfile((current) => current.notificationPreferences ? current : {
      ...current, notificationPreferences: { shiftReminderHours: [24, 12] },
    });
  }, [ready, profile.notificationPreferences]);

  const today = new Date();
  const currentMonday = mondayOf(today);
  const activeJobs = profile.jobs.filter((job) => job.active !== false);
  const reportShifts = useMemo(() => shifts.filter((shift) => shiftWithinEmployment(shift, profile.jobs.find((job) => job.id === shift.jobId), localISO(today))), [shifts, profile.jobs, today]);
  const viewedMonday = addDays(currentMonday, fortnightOffset * 7);
  const priorMonday = addDays(viewedMonday, -7);
  const fortnightEnd = addDays(viewedMonday, 6);
  const currentFortnightShifts = useMemo(() => reportShifts.filter((s) => {
    const d = parseDate(s.date);
    return d >= priorMonday && d <= fortnightEnd;
  }), [reportShifts, priorMonday, fortnightEnd]);

  const totals = useMemo(() => ({
    hours: currentFortnightShifts.reduce((sum, shift) => sum + shiftMath(shift, profile.jobs.find((job) => job.id === shift.jobId)).hours, 0),
  }), [currentFortnightShifts, profile.jobs]);

  const fortnightWeeks = useMemo(() => [priorMonday, viewedMonday].map((start) => {
    const end = addDays(start, 6);
    const weekShifts = currentFortnightShifts.filter((shift) => {
      const date = parseDate(shift.date);
      return date >= start && date <= end;
    }).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
    const hours = weekShifts.reduce((sum, shift) => {
      const job = profile.jobs.find((item) => item.id === shift.jobId);
      return sum + shiftMath(shift, job).hours;
    }, 0);
    return { start, end, shifts: weekShifts, hours };
  }), [currentFortnightShifts, profile.jobs, priorMonday, viewedMonday]);

  const remaining = Math.max(0, profile.limit - totals.hours);
  const percent = Math.min(100, (totals.hours / profile.limit) * 100);
  const fortnightStudy = studyWindow(profile.studyPeriods || [], priorMonday, fortnightEnd);
  const status = fortnightStudy.unlimited ? "safe" : totals.hours > profile.limit ? "exceeded" : totals.hours >= profile.limit - 3 ? "critical" : totals.hours >= profile.limit - 8 ? "close" : "safe";

  const weekStart = addDays(currentMonday, weekOffset * 7);
  const weekEnd = addDays(weekStart, 6);
  const weekStudy = studyWindow(profile.studyPeriods || [], weekStart, weekEnd);
  const weeklyJobs = profile.jobs.filter((job) => jobVisibleInPeriod(job, reportShifts, weekStart, weekEnd, localISO(today)));
  const weeklyShifts = useMemo(() => reportShifts.filter((shift) => {
    const date = parseDate(shift.date);
    return date >= weekStart && date <= weekEnd;
  }).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start)), [reportShifts, weekStart, weekEnd]);
  const vipPayday = vipPaydayForWeek(weekStart);
  const scapePayPeriod = scapePayPeriodForWeek(weekStart);
  const weeklyByJob = useMemo(() => weeklyJobs.map((job) => {
    const jobShifts = weeklyShifts.filter((shift) => shift.jobId === job.id);
    const isScape = job.payCycle === "fortnightly";
    const paydayShifts = isScape ? reportShifts.filter((shift) => {
      const date = parseDate(shift.date);
      return shift.jobId === job.id && date >= scapePayPeriod.start && date <= scapePayPeriod.end;
    }) : jobShifts;
    const paydayGross = grossPayForShifts(paydayShifts, job);
    const paydayTax = estimatedPayPeriodTax(paydayGross, job.payCycle);
    return {
      job,
      hours: jobShifts.reduce((sum, shift) => sum + shiftMath(shift, job).hours, 0),
      gross: grossPayForShifts(jobShifts, job),
      paydayGross,
      paydayTax,
      paydayNet: Math.max(0, paydayGross - paydayTax),
      paydayShifts,
      payPeriodStart: isScape ? scapePayPeriod.start : weekStart,
      payPeriodEnd: isScape ? scapePayPeriod.end : weekEnd,
      payday: isScape ? scapePayPeriod.payday : vipPayday,
      laundry: laundryAllowance(jobShifts, job),
    };
  }), [weeklyJobs, weeklyShifts, reportShifts, scapePayPeriod.start, scapePayPeriod.end, scapePayPeriod.payday, weekStart, weekEnd, vipPayday]);
  const weeklyHours = weeklyByJob.reduce((sum, item) => sum + item.hours, 0);
  const weeklySuperByJob = weeklyByJob.map(({ job, gross, laundry }) => ({
    job,
    contribution: Math.max(0, gross - laundry) * SUPER_GUARANTEE_RATE,
  }));
  const weeklySuper = weeklySuperByJob.reduce((sum, item) => sum + item.contribution, 0);
  const scapePaidPeriod = scapePayPeriodPaidInWeek(weekStart);
  const paidThisWeek = useMemo(() => profile.jobs.flatMap((job) => {
    if (job.payCycle === "invoice") return invoiceReceipts(job, reportShifts, weekStart, weekEnd);
    const period = job.payCycle === "fortnightly"
      ? scapePaidPeriod
      : { start: addDays(weekStart, -7), end: addDays(weekStart, -1), payday: addDays(weekStart, 2) };
    if (!period) return [];
    const periodShifts = reportShifts.filter((shift) => {
      const date = parseDate(shift.date);
      return shift.jobId === job.id && date >= period.start && date <= period.end;
    });
    const gross = grossPayForShifts(periodShifts, job);
    if (gross <= 0) return [];
    const tax = estimatedPayPeriodTax(gross, job.payCycle);
    return [{ job, gross, tax, net: Math.max(0, gross - tax), shifts: periodShifts, ...period }];
  }), [profile.jobs, reportShifts, weekStart, scapePaidPeriod]);
  const selectedEarnedPay = weeklyByJob.find((item) => item.job.id === paySelection?.jobId);
  const selectedPay: PayBreakdown | undefined = paySelection?.source === "paid"
    ? paidThisWeek.find((item) => item.job.id === paySelection.jobId && localISO(item.payday) === paySelection.day)
    : paySelection && selectedEarnedPay ? {
      job: selectedEarnedPay.job, shifts: selectedEarnedPay.paydayShifts,
      start: selectedEarnedPay.payPeriodStart, end: selectedEarnedPay.payPeriodEnd,
      payday: selectedEarnedPay.payday, gross: selectedEarnedPay.paydayGross,
      tax: selectedEarnedPay.paydayTax, net: selectedEarnedPay.paydayNet,
    } : undefined;
  const paidThisWeekGross = paidThisWeek.reduce((sum, item) => sum + item.gross, 0);
  const paidThisWeekTax = paidThisWeek.reduce((sum, item) => sum + item.tax, 0);
  const paidThisWeekNet = paidThisWeek.reduce((sum, item) => sum + item.net, 0);
  const paidThisWeekNote = paidThisWeek.length === 0
    ? "No recorded pay is expected to land in this week."
    : paidThisWeek.length > 1
      ? `This week includes ${paidThisWeek.map((item) => `${item.job.name}’s ${item.job.payCycle} pay`).join(" and ")}.`
      : `${paidThisWeek[0].job.name}’s ${paidThisWeek[0].job.payCycle} pay lands this week.`;
  const weeklyReference = 24;
  const weeklyPercent = Math.min(100, (weeklyHours / weeklyReference) * 100);
  const weeklyRemaining = Math.max(0, weeklyReference - weeklyHours);
  const weeklyStatus = weekStudy.unlimited ? "safe" : weeklyHours > weeklyReference ? "exceeded" : weeklyHours >= 21 ? "critical" : weeklyHours >= 18 ? "close" : "safe";

  const calculatorWeekStart = addDays(currentMonday, calculatorWeekOffset * 7);
  const calculatorTuesday = addDays(calculatorWeekStart, 1);
  const calculatorWindowStart = addDays(calculatorTuesday, -6);
  const calculatorJobs = profile.jobs;
  const calculatorScapePeriod = scapePayPeriodPaidBetween(calculatorWindowStart, calculatorTuesday);
  const calculatorReceipts = useMemo(() => calculatorJobs.flatMap((job) => {
    if (job.payCycle === "invoice") return invoiceReceipts(job, reportShifts, calculatorWindowStart, calculatorTuesday);
    const period = job.payCycle === "fortnightly"
      ? calculatorScapePeriod
      : { start: addDays(calculatorWeekStart, -7), end: addDays(calculatorWeekStart, -1), payday: addDays(calculatorWeekStart, -5) };
    if (!period) return [];
    const periodShifts = reportShifts.filter((shift) => {
      const date = parseDate(shift.date);
      return shift.jobId === job.id && date >= period.start && date <= period.end;
    });
    const gross = grossPayForShifts(periodShifts, job);
    if (gross <= 0) return [];
    const tax = estimatedPayPeriodTax(gross, job.payCycle);
    return [{ job, payday: period.payday, gross, tax, net: Math.max(0, gross - tax) }];
  }), [calculatorJobs, calculatorScapePeriod, calculatorWeekStart, reportShifts]);
  const calculatorWeekKey = localISO(calculatorWeekStart);
  const calculatorInputs = profile.calculatorWeeks?.[calculatorWeekKey] || { personalAllowance: 0, motherAllowance: 0 };
  const calculatorWorkIncome = calculatorReceipts.reduce((sum, receipt) => sum + receipt.net, 0);
  const calculatorAvailable = calculatorWorkIncome + calculatorInputs.motherAllowance;
  const weeklyRentReserve = 0;
  const fortnightRent = 0;
  const calculatorBalance = calculatorAvailable - weeklyRentReserve - calculatorInputs.personalAllowance;
  const nextRentDate = rentDateOnOrAfter(calculatorTuesday);
  const rentDueThisTuesday = localISO(nextRentDate) === localISO(calculatorTuesday);

  function updateCalculatorInputs(patch: Partial<CalculatorWeek>) {
    setProfile((current) => ({
      ...current,
      calculatorWeeks: {
        ...(current.calculatorWeeks || {}),
        [calculatorWeekKey]: { ...calculatorInputs, ...patch },
      },
    }));
  }

  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth() + monthOffset, 1);
  const monthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + monthOffset + 1, 0);
  // Keep recorded historical earnings, but exclude inactive jobs' future shifts
  // even after a forecast month rolls over into the current month.
  const monthlyByJob = useMemo(() => profile.jobs.filter((job) => jobVisibleInPeriod(job, reportShifts, monthStart, monthEnd, localISO(today))).map((job) => {
    const jobShifts = reportShifts.filter((shift) => {
      const date = parseDate(shift.date);
      return shift.jobId === job.id && date >= monthStart && date <= monthEnd;
    });
    return {
      job,
      gross: grossPayForShifts(jobShifts, job),
      hours: jobShifts.reduce((sum, shift) => sum + shiftMath(shift, job).hours, 0),
    };
  }), [profile.jobs, reportShifts, monthStart, monthEnd, today]);
  const monthlyGross = monthlyByJob.reduce((sum, item) => sum + item.gross, 0);
  const monthLabel = monthStart.toLocaleDateString("en-AU", { month: "long", year: "numeric" });
  const calendarStart = addDays(monthStart, -((monthStart.getDay() + 6) % 7));
  const monthCalendar = Array.from({ length: 42 }, (_, index) => {
    const date = addDays(calendarStart, index);
    const dateKey = localISO(date);
    const dayShifts = reportShifts.filter((shift) => shift.date === dateKey).sort((a, b) => a.start.localeCompare(b.start));
    const shiftJobIds = new Set(dayShifts.map((shift) => shift.jobId));
    const jobs = profile.jobs.filter((job) => shiftJobIds.has(job.id));
    const dots = dayShifts.map((shift) => ({ id: shift.id, color: profile.jobs.find((job) => job.id === shift.jobId)?.color || "#999" }));
    return { date, dateKey, jobs, dots, inMonth: date.getMonth() === monthStart.getMonth(), isToday: dateKey === localISO(today) };
  });
  const financialYearStartYear = today.getMonth() >= 6 ? today.getFullYear() : today.getFullYear() - 1;
  const financialYearStart = new Date(financialYearStartYear, 6, 1);
  const financialYearEnd = new Date(financialYearStartYear + 1, 5, 30);
  const inactiveEarningsCutoff = today;
  const financialYearPay = useMemo(() => financialYearEarnings(profile.jobs, shifts, financialYearStart, financialYearEnd, inactiveEarningsCutoff), [profile.jobs, shifts, financialYearStart, financialYearEnd, inactiveEarningsCutoff]);
  const financialYearGross = financialYearPay.gross;
  const financialYearLabel = `FY ${financialYearStartYear}–${String(financialYearStartYear + 1).slice(-2)}`;

  const weekData = useMemo(() => Array.from({ length: 6 }, (_, i) => {
    const weekStart = addDays(viewedMonday, (i - 5) * 7);
    const weekEnd = addDays(weekStart, 6);
    const byJob = profile.jobs.filter((job) => jobVisibleInPeriod(job, reportShifts, weekStart, weekEnd, localISO(today))).map((job) => ({
      job,
      hours: reportShifts.filter((s) => {
        const d = parseDate(s.date);
        return s.jobId === job.id && d >= weekStart && d <= weekEnd;
      }).reduce((sum, s) => sum + shiftMath(s, job).hours, 0),
    }));
    return { weekStart, weekEnd, byJob, total: byJob.reduce((sum, x) => sum + x.hours, 0) };
  }), [reportShifts, profile.jobs, viewedMonday, today]);
  const chartJobs = profile.jobs.filter((job) => weekData.some((week) => week.byJob.some((item) => item.job.id === job.id && (job.active !== false || item.hours > 0))));

  function saveProfile() {
    if (!profile.name.trim() || !profile.jobs.length || profile.jobs.some((j) => !j.name.trim())) return;
    setOnboarded(true);
  }

  function addCompany() {
    setProfile((p) => ({ ...p, jobs: [...p.jobs, { id: makeId(), name: "New company", color: "#6D5BD0", baseRate: 0, weekdayLoading: 0, eveningLoading: 0, eveningWeekdaysOnly: false, saturdayMultiplier: 1, sundayMultiplier: 1, payCycle: "weekly", active: true, startedOn: localISO(new Date()) }] }));
  }

  function updateJob(id: string, patch: Partial<Job>) {
    setProfile((p) => ({ ...p, jobs: p.jobs.map((j) => j.id === id ? {
      ...j, ...patch,
      ...(patch.active === false ? { deactivatedOn: localISO(new Date()) } : patch.active === true ? { deactivatedOn: undefined } : {}),
    } : j) }));
  }

  async function updateProfilePhoto(file: File) {
    if (!file.type.startsWith("image/")) return;
    const objectUrl = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      const size = Math.min(image.naturalWidth, image.naturalHeight);
      const sourceX = (image.naturalWidth - size) / 2;
      const sourceY = (image.naturalHeight - size) / 2;
      const canvas = document.createElement("canvas");
      canvas.width = 180;
      canvas.height = 180;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image, sourceX, sourceY, size, size, 0, 0, 180, 180);
      const avatarDataUrl = canvas.toDataURL("image/jpeg", 0.82);
      setProfile((current) => ({ ...current, avatarDataUrl }));
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  function openNewShift() {
    if (!activeJobs.length) return;
    setEditingShiftId(null);
    setCopyingShift(false);
    const suggestedDate = fortnightOffset > 0 ? viewedMonday : new Date();
    setShiftDraft({ invoiceSent: "", jobId: activeJobs[0]?.id || "", date: localISO(suggestedDate), start: "09:00", end: "17:00", breakMinutes: 0, note: "", vipLevel: "L1", uniformLaundry: false, earlyStartIncrement: false });
    setShowAdd(true);
  }

  function openEditShift(shift: Shift) {
    setEditingShiftId(shift.id);
    setCopyingShift(false);
    setShiftDraft({ invoiceSent: shift.invoiceSent || "", jobId: shift.jobId, date: shift.date, start: shift.start, end: shift.end, breakMinutes: shift.breakMinutes, note: shift.note || "", vipLevel: shift.vipLevel || "L1", uniformLaundry: Boolean(shift.uniformLaundry), earlyStartIncrement: Boolean(shift.earlyStartIncrement) });
    setShowAdd(true);
  }

  function openCopyShift(shift: Shift) {
    const sourceJob = profile.jobs.find((job) => job.id === shift.jobId);
    const copyJobId = sourceJob?.active !== false ? shift.jobId : activeJobs[0]?.id || "";
    if (!copyJobId) return;
    setEditingShiftId(null);
    setCopyingShift(true);
    setShiftDraft({ invoiceSent: "", jobId: copyJobId, date: shift.date, start: shift.start, end: shift.end, breakMinutes: shift.breakMinutes, note: shift.note || "", vipLevel: shift.vipLevel || "L1", uniformLaundry: Boolean(shift.uniformLaundry), earlyStartIncrement: Boolean(shift.earlyStartIncrement) });
    setShowAdd(true);
  }

  function saveShift() {
    if (!shiftDraft.jobId || !shiftDraft.date || !shiftDraft.start || !shiftDraft.end) return;
    if (editingShiftId) {
      setShifts((items) => items.map((s) => s.id === editingShiftId ? { ...s, ...shiftDraft, breakMinutes: Number(shiftDraft.breakMinutes) || 0 } : s));
    } else {
      setShifts((items) => [{ id: makeId(), ...shiftDraft, breakMinutes: Number(shiftDraft.breakMinutes) || 0 }, ...items]);
    }
    setShowAdd(false);
    setEditingShiftId(null);
    setCopyingShift(false);
    setShiftDraft((d) => ({ ...d, date: localISO(new Date()), note: "", uniformLaundry: false, earlyStartIncrement: false }));
  }

  function removeShift(id: string) {
    const shift = shifts.find((s) => s.id === id);
    if (shift?.calendarSource) {
      if (!window.confirm("Ignore this imported shift? It will stop counting toward hours, earnings and reminders, and calendar sync will not bring it back. You can restore it in Settings → Ignored shifts.")) return;
      setShifts((items) => items.map((s) => s.jobId === shift.jobId && s.calendarSource?.key === shift.calendarSource?.key ? { ...s, calendarIgnored: true } : s));
    } else {
      setShifts((items) => items.filter((s) => s.id !== id));
    }
  }

  function exportData() {
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), profile, shifts }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `worktracker-backup-${localISO(new Date())}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (!ready) return <main className="loading-screen">Loading WorkTracker…</main>;

  if (!onboarded) {
    return (
      <main className="onboarding-shell">
        <div className="onboarding-card">
          <WorkTrackerMark />
          <p className="eyebrow">WORKTRACKER</p>
          <h1>Set up your work week.</h1>
          <p className="lede">Track every shift across your jobs and keep your rolling fortnight under control.</p>

          <label className="field-label">Your name
            <input value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} placeholder="Your name" />
          </label>

          <div className="setup-heading"><span>Your companies</span><button className="text-button" onClick={addCompany}>+ Add company</button></div>
          <div className="setup-jobs">
            {profile.jobs.map((job) => (
              <div className="setup-job" key={job.id}>
                <input className="color-input" aria-label={`${job.name} colour`} type="color" value={job.color} onChange={(e) => updateJob(job.id, { color: e.target.value })} />
                <input className="job-name-input" value={job.name} onChange={(e) => updateJob(job.id, { name: e.target.value })} />
                <label className="rate-input"><span>$</span><input type="number" step="0.01" value={job.baseRate} onChange={(e) => updateJob(job.id, { baseRate: Number(e.target.value) })} /><small>/hr</small></label>
              </div>
            ))}
          </div>
          <div className="limit-note"><span>48</span><div><strong>hours per rolling fortnight</strong><small>We’ll warn you as you get close.</small></div></div>
          <button className="primary-button full" onClick={saveProfile}>Start tracking <span>→</span></button>
          <p className="local-note">Your work data syncs securely across your signed-in devices.</p>
        </div>
      </main>
    );
  }

  const draftJob = profile.jobs.find((j) => j.id === shiftDraft.jobId);
  const draftCalc = shiftMath({ id: "draft", ...shiftDraft, breakMinutes: Number(shiftDraft.breakMinutes) }, draftJob);
  const draftLaundry = isVipJob(draftJob) && shiftDraft.uniformLaundry ? 1.36 : 0;

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="logo-row"><WorkTrackerMark small /><span className="brand-copy"><strong>WorkTracker</strong><small>for {profile.name.trim() || "you"}</small></span></div>
        <nav>
          <button className={tab === "overview" ? "active" : ""} onClick={() => setTab("overview")}><span>◫</span> Overview</button>
          <button className={tab === "shifts" ? "active" : ""} onClick={() => setTab("shifts")}><span>◷</span> Shifts</button>
          <button className={tab === "calculator" ? "active" : ""} onClick={() => setTab("calculator")}><span>✦</span> Smart calculator</button>
          <button className={tab === "settings" ? "active" : ""} onClick={() => setTab("settings")}><span>⚙</span> Settings</button>
        </nav>
        <div className="sidebar-jobs">
          <p>YOUR JOBS</p>
          {activeJobs.map((j) => <div key={j.id}><i style={{ background: j.color }} />{j.name}</div>)}
        </div>
        <div className="sidebar-profile"><div className={`avatar ${profile.avatarDataUrl ? "has-photo" : ""}`}>{profile.avatarDataUrl ? <img src={profile.avatarDataUrl} alt="" /> : profile.name.charAt(0).toUpperCase()}</div><div><strong>{profile.name}</strong><small>{syncStatus === "synced" ? "✓ Cloud synced" : syncStatus === "syncing" ? "↻ Syncing…" : syncStatus === "connecting" ? "Connecting…" : syncStatus === "waiting" ? "Waiting for first sync" : "Offline · saved locally"}</small></div></div>
      </aside>

      <section className="main-panel">
        <header className="topbar">
          <div><p>{tab === "overview" ? `Good ${new Date().getHours() < 12 ? "morning" : new Date().getHours() < 18 ? "afternoon" : "evening"}, sir.` : tab === "shifts" ? "Your shifts" : tab === "calculator" ? "Smart calculator" : "Settings"}</p><small>{tab === "overview" ? "Here’s where your work hours stand." : tab === "shifts" ? "Every hour, in one place." : tab === "calculator" ? "Plan what to spend, save and set aside." : "Keep WorkTracker accurate for you."}</small></div>
          <div className="topbar-actions">
            <span className={`sync-pill ${syncStatus}`} title="WorkTracker cloud sync status"><i />{syncStatus === "synced" ? "Synced" : syncStatus === "syncing" ? "Syncing" : syncStatus === "connecting" ? "Connecting" : syncStatus === "waiting" ? "First sync" : "Offline"}</span>
            <button className="theme-toggle" aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`} title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}><span aria-hidden="true">{theme === "dark" ? "☀" : "◐"}</span><span className="theme-label">{theme === "dark" ? "Light" : "Dark"}</span></button>
            {tab !== "settings" && <button className="primary-button" disabled={!activeJobs.length} title={!activeJobs.length ? "Reactivate a job in Settings to add shifts" : "Add shift"} onClick={openNewShift}>+ Add shift</button>}
          </div>
        </header>

        {tab === "overview" && <>
          <section className="month-card month-card-first">
            <div className="month-total">
              <div className="month-heading"><p className="eyebrow">MONTHLY EARNINGS</p><div className="month-navigator"><button aria-label="Previous month" title="Previous month" onClick={() => setMonthOffset((value) => value - 1)}>‹</button><div><h3>{monthLabel}</h3><small>{monthOffset === 0 ? "This month" : monthOffset === 1 ? "Next month" : monthOffset === -1 ? "Previous month" : monthOffset > 1 ? `${monthOffset} months ahead` : `${Math.abs(monthOffset)} months back`}</small></div><button aria-label="Next month" title="Next month" onClick={() => setMonthOffset((value) => value + 1)}>›</button>{monthOffset !== 0 && <button className="month-reset" onClick={() => setMonthOffset(0)}>This month</button>}</div><small className="month-description">{monthOffset > 0 ? "Forecast from active jobs only" : "Gross earnings from all recorded shifts"}</small></div>
              <strong>{money.format(monthlyGross)}</strong>
            </div>
            <div className="month-breakdown">
              {monthlyByJob.map(({ job, gross, hours }) => <div className="month-job" key={job.id}>
                <span className="month-job-name"><i style={{ background: job.color }} />{job.name}</span>
                <span><strong>{money.format(gross)}</strong><small>{hours.toFixed(1)}h</small></span>
              </div>)}
            </div>
            <div className="financial-year-strip">
              <div className="financial-year-heading"><strong>Total earnings this financial year</strong><small>{financialYearLabel} · 1 Jul {financialYearStartYear}–30 Jun {financialYearStartYear + 1}</small></div>
              <div className="financial-year-summary">
                <div className="financial-year-gross">
                  <b className="financial-year-amount" aria-label={`Total gross earnings ${money.format(financialYearGross)}`}>{money.format(financialYearGross)}</b>
                  <span className="aed-earning">{aedFx ? aedMoney.format(financialYearGross * aedFx.rate) : "AED rate loading…"}</span>
                  <span className="financial-year-taxline" title="AUD estimates for the recorded shifts included above, calculated separately for each employer and pay period. Payrolls spanning 1 July are apportioned by gross earnings. These are estimates, not actual payslip withholding or final annual income tax.">Including <b>{money.format(financialYearPay.tax)}</b> est. tax withheld</span>
                </div>
                <div className="financial-year-takehome"><b className="financial-year-amount">{money.format(financialYearPay.net)}</b><span>Est. take-home</span></div>
                {aedFx && <small className="financial-year-fx">1 AUD = {aedFx.rate.toFixed(4)} AED · {aedFx.fresh ? "daily rate" : "last saved rate"} {formatShort(parseDate(aedFx.date))}</small>}
              </div>
            </div>
            <section className="shift-calendar" aria-label={`Shift calendar for ${monthLabel}`}>
              <div className="shift-calendar-head">
                <div><p className="eyebrow">SHIFT CALENDAR</p><h3>{monthLabel}</h3></div>
              </div>
              <div className="calendar-weekdays" aria-hidden="true">{["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => <span key={day}>{day}</span>)}</div>
              <div className="calendar-grid">{monthCalendar.map(({ date, dateKey, jobs, dots, inMonth, isToday }) => {
                const jobNames = jobs.map((job) => job.name).join(" and ");
                const content = <><span>{date.getDate()}</span><div className="calendar-dots" aria-hidden="true">{dots.map((dot) => <i key={dot.id} style={{ background: dot.color }} />)}</div></>;
                const label = `${date.toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}${dots.length ? `: ${dots.length} shift${dots.length > 1 ? "s" : ""}${jobNames ? ` at ${jobNames}` : ""}. View details` : ": no shift"}`;
                return dots.length
                  ? <button type="button" className={`calendar-day has-shift ${inMonth ? "" : "outside-month"} ${isToday ? "today" : ""}`} key={dateKey} aria-label={label} aria-haspopup="dialog" onClick={() => setCalendarDate(dateKey)}>{content}</button>
                  : <div className={`calendar-day ${inMonth ? "" : "outside-month"} ${isToday ? "today" : ""}`} key={dateKey} aria-label={label}>{content}</div>;
              })}</div>
            </section>
          </section>

          <section className="fortnight-card">
            <div className="fortnight-top">
              <div><p className="eyebrow">ROLLING FORTNIGHT</p><div className="period-navigator"><button aria-label="Previous rolling fortnight" title="Previous rolling fortnight" onClick={() => setFortnightOffset((value) => value - 1)}>‹</button><div><h2>{formatShort(priorMonday)} — {formatShort(fortnightEnd)}</h2><small>{fortnightOffset === 0 ? "Current rolling fortnight" : fortnightOffset === 1 ? "Next rolling fortnight" : fortnightOffset === -1 ? "Previous rolling fortnight" : fortnightOffset > 1 ? `${fortnightOffset} weeks ahead` : `${Math.abs(fortnightOffset)} weeks back`}</small></div><button aria-label="Next rolling fortnight" title="Next rolling fortnight" onClick={() => setFortnightOffset((value) => value + 1)}>›</button>{fortnightOffset !== 0 && <button className="today-period" onClick={() => setFortnightOffset(0)}>Today</button>}</div></div>
              <div className={`status-pill ${status}`}>{fortnightStudy.unlimited ? "Unlimited · Vacation" : fortnightStudy.mixed ? "Study / vacation boundary" : status === "safe" ? "On track" : status === "close" ? "Getting close" : status === "critical" ? "Nearly exhausted" : "Limit exceeded"}</div>
            </div>
            <div className="hours-hero"><strong>{totals.hours.toFixed(1)}</strong><span>{fortnightStudy.unlimited ? "hours worked · unlimited" : `/ ${profile.limit} hours`}</span></div>
            {!fortnightStudy.unlimited && <><div className="progress-track"><div className={`progress-fill ${status}`} style={{ width: `${percent}%` }} /></div>
            <div className="progress-labels"><span>{remaining.toFixed(1)} hours remaining</span><span>{Math.round(percent)}% used</span></div></>}
            {(fortnightStudy.unlimited || fortnightStudy.mixed || fortnightStudy.stuvac) && <p className="study-dashboard-note">{fortnightStudy.unlimited ? "Official vacation covers this fortnight. The in-session hours cap is paused; all shifts and earnings are still counted." : fortnightStudy.mixed ? "This fortnight crosses a vacation boundary. The full-hours reference remains visible; check UTS guidance before accepting extra work." : "Stuvac falls in this fortnight. The course is still in session, so the work limit remains."}</p>}
            {status !== "safe" && <div className={`warning-box ${status}`}><strong>{fortnightStudy.mixed ? "Check work rights for this boundary period." : status === "exceeded" ? `You’re ${(totals.hours - profile.limit).toFixed(1)}h over the limit.` : `Only ${remaining.toFixed(1)}h left in this rolling fortnight.`}</strong><span>{fortnightStudy.mixed ? "The displayed 48h reference includes all recorded hours; it does not determine your allowance across a course break." : status === "exceeded" ? "Review your recorded shifts before taking on more hours." : "Keep this in mind before accepting another shift."}</span></div>}
            <div className="fortnight-weeks">
              {fortnightWeeks.map((week, index) => <article className="fortnight-week" key={localISO(week.start)}>
                <div className="fortnight-week-head">
                  <div><small>WEEK {index + 1}</small><strong>{formatShort(week.start)} — {formatShort(week.end)}</strong></div>
                  <span>{week.hours.toFixed(1)}h{studyWindow(profile.studyPeriods || [], week.start, week.end).unlimited ? " · Unlimited" : studyWindow(profile.studyPeriods || [], week.start, week.end).stuvac ? " · Stuvac" : ""}</span>
                </div>
                {week.shifts.length ? <div className="fortnight-shift-list">{week.shifts.map((shift) => {
                  const job = profile.jobs.find((item) => item.id === shift.jobId);
                  const calc = shiftMath(shift, job);
                  return <div className="fortnight-shift-row" key={shift.id}>
                    <i style={{ background: job?.color || "#999" }} />
                    <div><strong>{job?.name || "Unknown company"}{isVipJob(job) ? ` · ${shift.vipLevel || "L1"}` : ""}</strong><span>{parseDate(shift.date).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}</span></div>
                    <div><strong>{shift.start}–{shift.end}</strong><span>{shift.breakMinutes ? `${shift.breakMinutes}m break` : "No break"}</span></div>
                    <strong className="fortnight-shift-hours">{hoursLabel(calc.hours)}</strong>
                  </div>;
                })}</div> : <p className="fortnight-shifts-empty">No shifts recorded in this week.</p>}
              </article>)}
            </div>
          </section>

          <section className="week-card">
            <div className="week-top">
              <div><p className="eyebrow">SINGLE WEEK</p><div className="period-navigator week-navigator"><button aria-label="Previous week" title="Previous week" onClick={() => setWeekOffset((value) => value - 1)}>‹</button><div><h3>{formatShort(weekStart)} — {formatShort(weekEnd)}</h3><small>{weekOffset === 0 ? "This week" : weekOffset === 1 ? "Next week" : weekOffset === -1 ? "Previous week" : weekOffset > 1 ? `${weekOffset} weeks ahead` : `${Math.abs(weekOffset)} weeks back`}</small></div><button aria-label="Next week" title="Next week" onClick={() => setWeekOffset((value) => value + 1)}>›</button>{weekOffset !== 0 && <button className="today-period" onClick={() => setWeekOffset(0)}>This week</button>}</div></div>
              <span className={`week-reference ${weeklyStatus}`}>{weekStudy.unlimited ? `${weeklyHours.toFixed(1)}h · Unlimited` : `${weeklyHours.toFixed(1)} / ${weeklyReference}h`}</span>
            </div>
            {!weekStudy.unlimited && <><div className="week-progress-track"><div className={`week-progress-fill ${weeklyStatus}`} style={{ width: `${weeklyPercent}%` }} /></div>
            <div className="week-progress-labels"><span>{weeklyHours > weeklyReference ? `${(weeklyHours - weeklyReference).toFixed(1)}h over the reference` : `${weeklyRemaining.toFixed(1)}h to the 24h reference`}</span><span>{Math.round(weeklyPercent)}% used</span></div></>}
            {(weekStudy.unlimited || weekStudy.mixed || weekStudy.stuvac) && <p className="study-dashboard-note">{weekStudy.unlimited ? "Official vacation · no weekly hours reference applies. Check the fortnight view for periods crossing the break." : weekStudy.mixed ? "Part of this week is an official vacation. The 24h reference remains; check the fortnight and break dates." : "Stuvac · in-session work restrictions still apply."}</p>}
            <div className="week-job-grid">
              {weeklyByJob.map(({ job, hours, gross, paydayGross, paydayTax, paydayNet, payPeriodStart, payPeriodEnd, payday, laundry }) => {
                const isVip = job.id === "vip" || job.name.toLowerCase().includes("vipeople");
                return <article className="week-job" key={job.id}>
                  <button type="button" className="week-job-open" aria-haspopup="dialog" aria-label={`View ${job.name} pay breakdown`} onClick={() => setPaySelection({ jobId: job.id, source: "earned" })}><span>View shifts &amp; pay breakdown ↗</span></button>
                  <div className="week-job-name"><i style={{ background: job.color }} /><span>{job.name}</span></div>
                  <strong>{money.format(gross)}</strong>
                  <small>{hours.toFixed(1)}h · earned in the selected week</small>
                  <div className="pay-cycle-block">
                    <div className="pay-cycle-head"><span>{job.payCycle === "invoice" ? "INVOICE" : job.payCycle === "fortnightly" ? "FORTNIGHTLY PAY" : "WEEKLY PAY"}</span><strong>{job.payCycle === "invoice" ? "Due 2 days after invoicing" : `Paid ${formatShort(payday)}`}</strong></div>
                    <div className="pay-cycle-values">
                      <span><small>Gross</small><strong>{money.format(paydayGross)}</strong></span>
                      <span><small>Est. tax</small><strong className="tax-loss">{taxMoney(paydayTax)}</strong></span>
                      <span><small>After tax</small><strong className="pay-cycle-net">{money.format(paydayNet)}</strong></span>
                    </div>
                    <p>{formatShort(payPeriodStart)}–{formatShort(payPeriodEnd)} · calculated separately for {job.name}{isVip && laundry > 0 ? ` · includes ${money.format(laundry)} laundry` : ""}</p>
                  </div>
                </article>;
              })}
            </div>
            <div className="week-super-summary">
              <div className="week-super-copy"><span className="week-super-icon" aria-hidden="true">S</span><div><strong>This week’s contribution to HOSTPLUS</strong><small>Estimated at 12% of qualifying earnings · paid on top of wages</small></div></div>
              <div className="week-super-value"><strong>{money.format(weeklySuper)}</strong><span>{weeklySuperByJob.filter((item) => item.contribution > 0).map((item) => `${item.job.name} ${money.format(item.contribution)}`).join(" · ") || "No contribution estimated"}</span></div>
            </div>
            <div className="week-payout-summary">
              <div className="week-payout-head">
                <div><p className="eyebrow">PAID THIS WEEK</p><h4>Full payday total</h4></div>
                <div className="week-payout-jobs">{paidThisWeek.map(({ job, payday }) => <button type="button" key={job.id + localISO(payday)} aria-haspopup="dialog" aria-label={`View ${job.name} payment landing this week`} onClick={() => setPaySelection({ jobId: job.id, source: "paid", day: localISO(payday) })}><i style={{ background: job.color }} />{job.name} {formatShort(payday)} ↗</button>)}</div>
              </div>
              <div className="week-payout-values">
                <span><small>Total gross</small><strong>{money.format(paidThisWeekGross)}</strong></span>
                <span><small>Est. tax</small><strong className="tax-loss">{taxMoney(paidThisWeekTax)}</strong></span>
                <span><small>Total after tax</small><strong className="pay-cycle-net">{money.format(paidThisWeekNet)}</strong></span>
              </div>
              <p>{paidThisWeekNote}</p>
            </div>
            <p className="week-note">VIPeople tax uses only its weekly gross. Scape tax uses only its fortnightly gross. Each employer receives its own annualised tax-free threshold in this estimate; their incomes are never combined. Rough estimate only—excludes Medicare levy, offsets, deductions and payroll rounding.</p>
          </section>

          <section className="analytics-card">
            <div className="section-heading"><div><p className="eyebrow">WEEKLY HOURS</p><h3>{fortnightOffset === 0 ? "Last 6 weeks" : `6 weeks ending ${formatShort(addDays(viewedMonday, 6))}`}</h3></div><div className="legend">{chartJobs.map((j) => <span key={j.id}><i style={{ background: j.color }} />{j.name}</span>)}</div></div>
            <div className="bar-chart">
              {weekData.map((week, idx) => <div className="bar-column" key={localISO(week.weekStart)}>
                <div className="bar-value">{week.total ? week.total.toFixed(1) : ""}</div>
                <div className="bar-stack">
                  {week.byJob.map(({ job, hours }) => <div key={job.id} title={`${job.name}: ${hours.toFixed(1)}h`} style={{ height: `${Math.min(100, hours / 30 * 100)}%`, background: job.color }} />)}
                </div>
                <span>{idx === 5 && fortnightOffset === 0 ? "This week" : formatShort(week.weekStart)}</span>
              </div>)}
            </div>
          </section>

          <section className="recent-card">
            <div className="section-heading"><div><p className="eyebrow">RECENT</p><h3>Latest shifts</h3></div><button className="text-button" onClick={() => setTab("shifts")}>View all →</button></div>
            <ShiftList shifts={shifts.filter((s) => !s.calendarIgnored).sort((a,b) => b.date.localeCompare(a.date)).slice(0, 4)} allShifts={shifts} jobs={profile.jobs} onEdit={openEditShift} onCopy={openCopyShift} onDelete={removeShift} emptyText="No shifts yet. Add your first shift to start tracking." />
          </section>
        </>}

        {tab === "shifts" && <ShiftHistory shifts={shifts.filter((s) => !s.calendarIgnored)} jobs={profile.jobs} onEdit={openEditShift} onCopy={openCopyShift} onDelete={removeShift} />}

        {tab === "calculator" && <section className="page-card calculator-page">
          <div className="calculator-heading">
            <div><p className="eyebrow">SMART CALCULATOR</p><h2>Money available by Tuesday</h2><small>Counts pay deposited after the previous Tuesday and before this Tuesday.</small></div>
            <div className="period-navigator calculator-navigator"><button aria-label="Previous Tuesday cycle" onClick={() => setCalculatorWeekOffset((value) => value - 1)}>‹</button><div><strong>{formatShort(calculatorWindowStart)} — {formatShort(calculatorTuesday)}</strong><small>Tuesday cash window</small></div><button aria-label="Next Tuesday cycle" onClick={() => setCalculatorWeekOffset((value) => value + 1)}>›</button>{calculatorWeekOffset !== 0 && <button className="today-period" onClick={() => setCalculatorWeekOffset(0)}>Current</button>}</div>
          </div>

          <div className="calculator-hero-grid">
            <article className="calculator-available"><span>AVAILABLE BY TUE {formatShort(calculatorTuesday).toUpperCase()}</span><strong>{money.format(calculatorAvailable)}</strong><small>{money.format(calculatorWorkIncome)} work pay after tax + {money.format(calculatorInputs.motherAllowance)} from Mum</small></article>
            <article className={`calculator-rent-status ${rentDueThisTuesday ? "due" : "saving"}`}><span>{rentDueThisTuesday ? "RENT DUE THIS TUESDAY" : "NEXT RENT PAYMENT"}</span><strong>{money.format(fortnightRent)}</strong><small>{rentDueThisTuesday ? `${formatShort(calculatorTuesday)} · add this week’s $0 to the previous reserve` : `${formatShort(nextRentDate)} · reserve $0 this week`}</small></article>
          </div>

          <div className="calculator-grid">
            <article className="calculator-panel">
              <div className="calculator-panel-heading"><div><p className="eyebrow">MONEY IN</p><h3>Received before Tuesday</h3></div></div>
              <div className="calculator-source-list">
                {calculatorReceipts.map(({ job, payday, gross, tax, net }) => <div className="calculator-source" key={job.id + localISO(payday)}><i style={{ background: job.color }} /><div><strong>{job.name}</strong><small>Paid {formatShort(payday)} · {money.format(gross)} gross · {taxMoney(tax)} tax</small></div><b>{money.format(net)}</b></div>)}
                {calculatorInputs.motherAllowance > 0 && <div className="calculator-source mother-source"><i>♥</i><div><strong>Mum’s allowance</strong><small>AUD contribution available for rent and spending</small></div><b>{money.format(calculatorInputs.motherAllowance)}</b></div>}
                {!calculatorReceipts.length && calculatorInputs.motherAllowance <= 0 && <p className="calculator-empty">No recorded money is available in this Tuesday window yet.</p>}
              </div>
            </article>

            <article className="calculator-panel calculator-input-panel">
              <div className="calculator-panel-heading"><div><p className="eyebrow">YOUR INPUTS</p><h3>Set this week’s plan</h3></div></div>
              <label>Personal allowance for the week<div className="calculator-money-input"><span>$</span><input type="number" min="0" step="10" value={calculatorInputs.personalAllowance || ""} placeholder="0" onChange={(event) => updateCalculatorInputs({ personalAllowance: Math.max(0, Number(event.target.value) || 0) })} /></div><small>What you want available for food, travel and yourself.</small></label>
              <label>Allowance from Mum in AUD<div className="calculator-money-input"><span>$</span><input type="number" min="0" step="10" value={calculatorInputs.motherAllowance || ""} placeholder="0" onChange={(event) => updateCalculatorInputs({ motherAllowance: Math.max(0, Number(event.target.value) || 0) })} /></div><small>Added to the same pool and can help cover both goals.</small></label>
            </article>
          </div>

          <article className={`calculator-plan ${calculatorBalance < 0 ? "short" : "safe"}`}>
            <div className="calculator-plan-heading"><div><p className="eyebrow">SMART SPLIT</p><h3>Your plan for this Tuesday</h3></div><span>{calculatorBalance < 0 ? "Needs attention" : "Both goals covered"}</span></div>
            <div className="calculator-plan-values">
              <div><small>Keep aside for rent</small><strong>{money.format(weeklyRentReserve)}</strong><span>{rentDueThisTuesday ? "Second half of the $0 payment" : "First half of the next $0 payment"}</span></div>
              <div><small>Keep for yourself</small><strong>{money.format(calculatorInputs.personalAllowance)}</strong><span>Your chosen weekly allowance</span></div>
              <div className={calculatorBalance < 0 ? "plan-shortfall" : "plan-surplus"}><small>{calculatorBalance < 0 ? "Still needed" : "Left after both"}</small><strong>{money.format(Math.abs(calculatorBalance))}</strong><span>{calculatorBalance < 0 ? "Reduce the allowance or add more funds" : "Safe extra buffer after rent and allowance"}</span></div>
            </div>
            <p>{calculatorBalance < 0 ? `You have ${money.format(calculatorAvailable)} available, but rent savings plus your allowance need ${money.format(weeklyRentReserve + calculatorInputs.personalAllowance)}.` : `Set aside ${money.format(weeklyRentReserve)} for rent and keep ${money.format(calculatorInputs.personalAllowance)} for yourself. You will still have ${money.format(calculatorBalance)} left.`}</p>
          </article>
        </section>}

        {tab === "settings" && <section className="settings-grid">
          <div className="settings-intro"><p className="eyebrow">SETTINGS</p><h2>Your WorkTracker</h2><p>Profile, study dates and company pay rules. Changes save and sync automatically.</p></div>
          <article className="page-card">
            <p className="eyebrow">PROFILE</p><h3>Your details</h3>
            <div className="profile-photo-setting">
              <div className={`avatar profile-photo-preview ${profile.avatarDataUrl ? "has-photo" : ""}`}>{profile.avatarDataUrl ? <img src={profile.avatarDataUrl} alt="Your profile" /> : profile.name.charAt(0).toUpperCase()}</div>
              <div className="profile-photo-copy"><strong>Profile photo</strong><small>Shown beside your name and synced across your devices.</small><div className="profile-photo-actions"><label className="secondary-button photo-upload-button">{profile.avatarDataUrl ? "Change photo" : "Upload photo"}<input type="file" accept="image/*" onChange={(event) => { const file = event.target.files?.[0]; if (file) void updateProfilePhoto(file); event.currentTarget.value = ""; }} /></label>{profile.avatarDataUrl && <button className="text-button photo-remove-button" onClick={() => setProfile((current) => ({ ...current, avatarDataUrl: undefined }))}>Remove</button>}</div></div>
            </div>
            <label className="field-label">Name<input value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} /></label>
            <label className="field-label">Rolling two-week limit<input type="number" value={profile.limit} onChange={(e) => setProfile({ ...profile, limit: Number(e.target.value) || 48 })} /></label>
          </article>
          <article className="page-card settings-study">
            <p className="eyebrow">STUDY CALENDAR</p><h3>Breaks & vacations</h3>
            <p className="settings-calendar-help">Save inclusive start and end dates. Stuvac remains in session. Only official course vacations without enrolled subjects or placements qualify for unlimited hours. <a href="https://www.uts.edu.au/for-students/international/life-in-sydney/working-in-sydney" target="_blank" rel="noreferrer">UTS work rules ↗</a></p>
            <div className="study-sections">{(["stuvac", "vacation"] as const).map((kind) => <StudyPeriodSettings key={kind} kind={kind} periods={profile.studyPeriods || []} onSave={(period) => setProfile((current) => ({ ...current, studyPeriods: [...(current.studyPeriods || []).filter((item) => item.id !== period.id), period] }))} onRemove={(id) => setProfile((current) => ({ ...current, studyPeriods: (current.studyPeriods || []).filter((item) => item.id !== id) }))} />)}</div>
          </article>
          <NotificationSettings shiftReminderHours={profile.notificationPreferences?.shiftReminderHours || [24, 12]} />
          <CalendarSettings jobs={profile.jobs} beforeSync={async () => { await flushCloudSave(); return !pendingCloudPayload.current && !syncInFlight.current; }} onSynced={pullLatestCloud} />
          <article className="page-card calendar-settings">
            <p className="eyebrow">CALENDAR EXCLUSIONS</p><h3>Ignored shifts</h3>
            <p className="settings-calendar-help">Deleting an imported shift ignores that specific calendar event across devices once cloud-synced. It stays out of hours, earnings and reminders even if Dayforce still lists it. Other shifts keep syncing normally.</p>
            {shifts.some((s) => s.calendarIgnored) ? shifts.filter((s) => s.calendarIgnored).sort((a, b) => b.date.localeCompare(a.date)).map((s) => <div key={s.id} className="calendar-sync-actions">
              <span>{profile.jobs.find((j) => j.id === s.jobId)?.name || "Scape"} · {formatShort(parseDate(s.date))} · {s.start}–{s.end}</span>
              <button type="button" className="secondary-button" onClick={() => setShifts((items) => items.map((item) => item.id === s.id ? { ...item, calendarIgnored: false } : item))}>Restore shift</button>
            </div>) : <p className="settings-calendar-help">No ignored shifts.</p>}
            <p className="settings-calendar-help">Restoring keeps your saved breaks and actual times and allows calendar updates again. A shift cancelled in the feed remains excluded until the feed reactivates it.</p>
          </article>
          <article className="page-card settings-jobs">
            <div className="section-heading"><div><p className="eyebrow">PAY RULES</p><h3>Companies</h3></div><button className="text-button" onClick={addCompany}>+ Add company</button></div>
            {profile.jobs.map((job) => <div className={`job-settings ${job.active === false ? "inactive" : ""}`} key={job.id}>
              <div className="job-settings-head"><div className="job-title"><input type="color" value={job.color} onChange={(e) => updateJob(job.id, { color: e.target.value })}/><input value={job.name} onChange={(e) => updateJob(job.id, { name: e.target.value })}/></div><label><input type="checkbox" checked={job.active !== false} onChange={(e) => updateJob(job.id, { active: e.target.checked })}/> Currently working here</label></div>
              <p className="job-status-help">{job.active === false ? "Hidden from new shifts. Reports include recorded shifts through your last working day; final payments can still appear on their payday." : "Available when adding new shifts."}</p>
              <label className="field-label job-end-date">Job start date<input type="date" max={job.active === false ? job.deactivatedOn || localISO(today) : localISO(today)} value={job.startedOn || ""} onChange={(e) => { if (e.target.validity.valid) updateJob(job.id, { startedOn: e.target.value || undefined }); }}/><small>Pay reports exclude periods before this date.</small></label>
              {job.active === false && <label className="field-label job-end-date">Job ended on<input type="date" min={job.startedOn} max={localISO(today)} value={job.deactivatedOn || localISO(today)} onChange={(event) => { if (event.target.value && event.target.validity.valid) updateJob(job.id, { deactivatedOn: event.target.value }); }} /><small>Includes this final working day. Older shifts remain saved in your history.</small></label>}
              <details className="settings-pay-details"><summary>Pay rates & payroll cycle</summary><div className="rule-grid">
                <label>Base $/hr<input type="number" step="0.01" value={job.baseRate} onChange={(e) => updateJob(job.id, { baseRate: Number(e.target.value) })}/></label>
                <label>Weekday loading %<input type="number" step="1" value={job.weekdayLoading * 100} onChange={(e) => updateJob(job.id, { weekdayLoading: Number(e.target.value) / 100 })}/></label>
                <label>Night +$/hr<input type="number" step="0.01" value={job.eveningLoading} onChange={(e) => updateJob(job.id, { eveningLoading: Number(e.target.value) })}/></label>
                <label>Saturday × base<input type="number" step="0.05" value={job.saturdayMultiplier} onChange={(e) => updateJob(job.id, { saturdayMultiplier: Number(e.target.value) })}/></label>
                <label>Sunday × base<input type="number" step="0.05" value={job.sundayMultiplier} onChange={(e) => updateJob(job.id, { sundayMultiplier: Number(e.target.value) })}/></label>
                <label>Pay cycle<select value={job.payCycle} onChange={(e) => updateJob(job.id, { payCycle: e.target.value as Job["payCycle"] })}><option value="weekly">Weekly</option><option value="fortnightly">Fortnightly</option><option value="invoice">Invoice · 2 days after sending</option></select></label>
              </div></details>
            </div>)}
            <p className="settings-help">Scape uses example pay settings: $20 base + 25% on weekdays ($25.00/hr), 1.5× base Saturday ($30.00/hr) and 1.75× base Sunday ($35.00/hr). Its $2 night loading is applied to weekday hours after 6pm as an estimate; weekend penalties take precedence. These rates recalculate recorded and upcoming shift estimates, not actual payslips.</p>
          </article>
          <article className="page-card data-card">
            <p className="eyebrow">YOUR DATA</p><h3>Cloud synced</h3><p>Your profile and shifts sync across devices signed into your WorkTracker access. This browser also keeps a local copy. Export a backup whenever you want an extra copy.</p>
            <div className={`settings-sync ${syncStatus}`}><i /><span>{syncStatus === "synced" ? "Everything is synced" : syncStatus === "syncing" ? "Saving your latest changes…" : syncStatus === "connecting" ? "Connecting to your cloud data…" : syncStatus === "waiting" ? "Open this upgraded WorkTracker on your laptop first to import its existing shifts." : "Cloud unavailable right now. Your current browser copy is still safe."}</span></div>
            <button className="secondary-button" onClick={exportData}>Download backup</button>
          </article>
        </section>}
      </section>

      {selectedPay && <PayBreakdownDialog pay={selectedPay} onClose={() => setPaySelection(null)} />}
      {calendarDate && <CalendarDayDialog dateKey={calendarDate} shifts={reportShifts.filter((shift) => shift.date === calendarDate)} allShifts={reportShifts} jobs={profile.jobs} onClose={() => setCalendarDate(null)} onEdit={(shift) => { setCalendarDate(null); openEditShift(shift); }} />}
      {showAdd && <div className="modal-backdrop" onMouseDown={() => { setShowAdd(false); setEditingShiftId(null); setCopyingShift(false); }}>
        <div className="shift-modal" onMouseDown={(e) => e.stopPropagation()}>
          <div className="modal-header"><div><p className="eyebrow">{editingShiftId ? "EDIT SHIFT" : copyingShift ? "COPY SHIFT" : "NEW SHIFT"}</p><h2>{editingShiftId ? "Update your shift" : copyingShift ? "Copy these hours" : "Log your hours"}</h2></div><button className="close-button" onClick={() => { setShowAdd(false); setEditingShiftId(null); setCopyingShift(false); }}>×</button></div>
          <div className="job-picker">{profile.jobs.filter((job) => job.active !== false || (editingShiftId && job.id === shiftDraft.jobId)).map((j) => <button key={j.id} className={shiftDraft.jobId === j.id ? "selected" : ""} style={{ "--job-color": j.color } as CSSProperties} onClick={() => setShiftDraft({ ...shiftDraft, jobId: j.id })}><i style={{ background: j.color }}/>{j.name}{j.active === false ? " (inactive)" : ""}</button>)}</div>
          {isVipJob(draftJob) && <div className="vip-shift-options">
            <label className="field-label vip-level-field">Spark pay level<select value={shiftDraft.vipLevel} onChange={(e) => setShiftDraft({ ...shiftDraft, vipLevel: e.target.value as VipLevel })}>{(Object.keys(VIP_LEVEL_RATES) as VipLevel[]).map((level) => <option key={level} value={level}>{level} — {money.format(VIP_LEVEL_RATES[level])}/hr</option>)}</select><small>L1 is the default · 3-hour minimum call applies to pay</small></label>
            <label className="allowance-toggle"><input type="checkbox" checked={shiftDraft.uniformLaundry} onChange={(e) => setShiftDraft({ ...shiftDraft, uniformLaundry: e.target.checked })}/><span><strong>Uniform worn</strong><small>Add $1.36 laundry allowance for this day</small></span></label>
          </div>}
          {draftJob?.payCycle === "invoice" && <label className="field-label">Invoice sent date<input type="date" value={shiftDraft.invoiceSent} onChange={e => setShiftDraft({...shiftDraft, invoiceSent:e.target.value})}/><small>{shiftDraft.invoiceSent ? `Expected payday: ${formatShort(addDays(parseDate(shiftDraft.invoiceSent), 2))}` : "Leave blank until sent. Use the same date for all shifts on this invoice."}</small></label>}
          <label className="field-label">Date<input type="date" value={shiftDraft.date} onChange={(e) => setShiftDraft({ ...shiftDraft, date: e.target.value })}/></label>
          <div className="time-grid"><label className="field-label">Start time<input type="time" value={shiftDraft.start} onChange={(e) => setShiftDraft({ ...shiftDraft, start: e.target.value })}/></label><label className="field-label">End time<input type="time" value={shiftDraft.end} onChange={(e) => setShiftDraft({ ...shiftDraft, end: e.target.value })}/></label></div>
          {isVipJob(draftJob) && <label className="allowance-toggle"><input type="checkbox" checked={shiftDraft.earlyStartIncrement} disabled={!shiftDraft.start || shiftDraft.start >= "04:59"} onChange={(e) => setShiftDraft({ ...shiftDraft, earlyStartIncrement: e.target.checked })}/><span><strong>Qualifies for $10/hr early-start allowance</strong><small>{shiftDraft.start && shiftDraft.start < "04:59" ? "Add $10 per paid hour across this shift, including the minimum call" : "Available for shifts starting before 4:59 AM"}</small></span></label>}
          <label className="field-label">Unpaid break <span className="optional">optional</span><div className="input-suffix"><input type="number" min="0" step="5" value={shiftDraft.breakMinutes} onChange={(e) => setShiftDraft({ ...shiftDraft, breakMinutes: Number(e.target.value) })}/><span>minutes</span></div></label>
          <label className="field-label">Note <span className="optional">optional</span><input value={shiftDraft.note} onChange={(e) => setShiftDraft({ ...shiftDraft, note: e.target.value })} placeholder="e.g. ICC Sydney" /></label>
          <div className="shift-preview"><div><span>Worked</span><strong>{draftCalc.hours.toFixed(1)}h</strong>{draftCalc.minimumCallApplied && <small>3h minimum used for pay</small>}</div><div><span>Est. gross pay</span><strong>{money.format(draftCalc.pay + draftLaundry)}</strong>{draftCalc.earlyStartPay > 0 && <small>Includes {money.format(draftCalc.earlyStartPay)} early-start allowance</small>}{draftLaundry > 0 && <small>Includes $1.36 laundry</small>}</div></div>
          <button className="primary-button full" onClick={saveShift}>{editingShiftId ? "Save changes" : copyingShift ? "Save copy" : "Save shift"}</button>
        </div>
      </div>}
    </main>
  );
}

function CalendarDayDialog({ dateKey, shifts, allShifts, jobs, onClose, onEdit }: { dateKey: string; shifts: Shift[]; allShifts: Shift[]; jobs: Job[]; onClose: () => void; onEdit: (shift: Shift) => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    dialog?.showModal();
    document.body.style.overflow = "hidden";
    return () => { dialog?.close(); document.body.style.overflow = overflow; trigger?.focus(); };
  }, []);
  const rows = [...shifts].sort((a, b) => a.start.localeCompare(b.start));
  const totalHours = rows.reduce((sum, shift) => sum + shiftMath(shift, jobs.find((job) => job.id === shift.jobId)).hours, 0);
  const totalGross = rows.reduce((sum, shift) => {
    const job = jobs.find((item) => item.id === shift.jobId);
    return sum + shiftMath(shift, job).pay + laundryForShift(shift, allShifts, job);
  }, 0);
  const dateLabel = parseDate(dateKey).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return <dialog ref={dialogRef} className="pay-breakdown-dialog calendar-day-dialog" aria-labelledby="calendar-day-title" onCancel={onClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="pay-breakdown-content">
      <div className="modal-header"><div><p className="eyebrow">SHIFT DETAILS</p><h2 id="calendar-day-title">{dateLabel}</h2></div><button type="button" autoFocus className="close-button" aria-label="Close shift details" onClick={onClose}>×</button></div>
      <div className="pay-breakdown-count"><strong>{rows.length} {rows.length === 1 ? "shift" : "shifts"}</strong><span>{hoursLabel(totalHours)} worked</span></div>
      <div className="pay-breakdown-shifts">{rows.map((shift) => {
        const job = jobs.find((item) => item.id === shift.jobId);
        const calc = shiftMath(shift, job);
        const allowance = laundryForShift(shift, allShifts, job);
        const day = parseDate(shift.date).getDay();
        const multiplier = day === 6 ? job?.saturdayMultiplier || 1 : day === 0 ? job?.sundayMultiplier || 1 : 1 + (job?.weekdayLoading || 0);
        const baseRate = isVipJob(job) ? VIP_LEVEL_RATES[shift.vipLevel || "L1"] : job?.baseRate || 0;
        const rate = baseRate * multiplier;
        const paidHours = calc.minimumCallApplied ? 3 : calc.hours;
        return <article key={shift.id} className="pay-breakdown-shift calendar-shift-detail">
          <div className="pay-breakdown-shift-head"><strong className="calendar-shift-job"><i style={{ background: job?.color || "#999" }} />{job?.name || "Unknown company"}{isVipJob(job) ? ` · ${shift.vipLevel || "L1"}` : ""}</strong><div className="calendar-shift-head-actions"><strong>{money.format(calc.pay + allowance)}</strong><button type="button" className="calendar-shift-edit secondary-button" aria-label={`Edit ${job?.name || "shift"} ${shift.start} to ${shift.end}`} onClick={() => onEdit(shift)}>Edit</button></div></div>
          <p>{shift.start}–{shift.end}{shift.end <= shift.start ? " (+1 day)" : ""} · {shift.breakMinutes || 0}m unpaid break · {hoursLabel(calc.hours)} worked</p>
          {shift.note && <p className="pay-breakdown-shift-note">{shift.note}</p>}
          <div className="pay-breakdown-equation"><span>{hoursLabel(paidHours)} paid × {money.format(rate)}/hr{day === 6 ? " · Saturday" : day === 0 ? " · Sunday" : calc.minimumCallApplied ? " · 3h minimum" : ""}</span><span>{money.format(paidHours * rate)}</span></div>
          {calc.eveningHours > 0 && (job?.eveningLoading || 0) > 0 && <div className="pay-breakdown-equation"><span>Evening loading · {hoursLabel(calc.eveningHours)} × {money.format(job?.eveningLoading || 0)}</span><span>+{money.format(calc.eveningHours * (job?.eveningLoading || 0))}</span></div>}
          {calc.earlyStartPay > 0 && <div className="pay-breakdown-equation"><span>Early-start allowance · {hoursLabel(paidHours)} × $10/hr</span><span>+{money.format(calc.earlyStartPay)}</span></div>}
          {allowance > 0 && <div className="pay-breakdown-equation"><span>Laundry allowance</span><span>+{money.format(allowance)}</span></div>}
        </article>;
      })}</div>
      <dl className="pay-breakdown-totals calendar-day-total"><div><dt>Total hours</dt><dd>{hoursLabel(totalHours)}</dd></div><div className="pay-breakdown-gross"><dt>Estimated gross pay</dt><dd>{money.format(totalGross)}</dd></div></dl>
      <p className="pay-breakdown-hint">Tax is calculated across each employer’s full pay period, so this daily view shows gross pay only.</p>
    </div>
  </dialog>;
}

function StudyPeriodSettings({ kind, periods, onSave, onRemove }: { kind: StudyPeriod["kind"]; periods: StudyPeriod[]; onSave: (period: StudyPeriod) => void; onRemove: (id: string) => void }) {
  const [draft, setDraft] = useState({ start: "", end: "", officialVacation: false });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const title = kind === "stuvac" ? "Stuvac" : "Vacation";
  const reset = () => { setDraft({ start: "", end: "", officialVacation: false }); setEditingId(null); setError(""); };
  return <section className="study-subsection" aria-label={`${title} dates`}>
    <div className="study-subsection-heading"><h4>{title}</h4><span>{kind === "stuvac" ? "48h limit applies" : "Official breaks can be unlimited"}</span></div>
    <div className="study-period-list">{periods.filter((period) => period.kind === kind).sort((a, b) => a.start.localeCompare(b.start)).map((period) => <div className="study-period-row" key={period.id}>
      <div><strong>{formatShort(parseDate(period.start))} — {formatShort(parseDate(period.end))}</strong><small>{period.start.slice(0, 4)}{period.end.slice(0, 4) !== period.start.slice(0, 4) ? `–${period.end.slice(0, 4)}` : ""} · {kind === "stuvac" ? "In session" : period.officialVacation ? "Official vacation · unlimited" : "Personal vacation · limit applies"}</small></div>
      <div className="study-period-actions"><button type="button" onClick={() => { setEditingId(period.id); setDraft({ start: period.start, end: period.end, officialVacation: period.officialVacation }); setError(""); }}>Edit</button><button type="button" aria-label={`Remove ${title} ${period.start} to ${period.end}`} onClick={() => { onRemove(period.id); if (editingId === period.id) reset(); }}>Remove</button></div>
    </div>)}</div>
    {!periods.some((period) => period.kind === kind) && <p className="study-empty">No {title.toLowerCase()} dates added.</p>}
    <form className="study-date-form" onSubmit={(event) => { event.preventDefault(); if (!draft.start || !draft.end || draft.end < draft.start) { setError("Choose an end date on or after the start date."); return; } onSave({ id: editingId || makeId(), kind, ...draft, officialVacation: kind === "vacation" && draft.officialVacation }); reset(); }}>
      <div className="study-date-inputs"><label>Start date<input type="date" required value={draft.start} onChange={(event) => setDraft({ ...draft, start: event.target.value })} /></label><label>End date<input type="date" required min={draft.start || undefined} value={draft.end} onChange={(event) => setDraft({ ...draft, end: event.target.value })} /></label></div>
      {kind === "vacation" && <label className="study-confirm"><input type="checkbox" checked={draft.officialVacation} onChange={(event) => setDraft({ ...draft, officialVacation: event.target.checked })} /><span>Official course vacation, with no enrolled subjects or placements during these dates</span></label>}
      {error && <p className="study-error" role="alert">{error}</p>}
      <div className="study-form-actions"><button className="secondary-button" type="submit">{editingId ? "Save dates" : `+ Add ${title.toLowerCase()}`}</button>{editingId && <button className="text-button" type="button" onClick={reset}>Cancel</button>}</div>
    </form>
  </section>;
}

function PayBreakdownDialog({ pay, onClose }: { pay: PayBreakdown; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    dialog?.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      dialog?.close();
      document.body.style.overflow = overflow;
      trigger?.focus();
    };
  }, []);
  const { job } = pay;
  const rows = [...pay.shifts].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  const wages = rows.reduce((sum, shift) => sum + shiftMath(shift, job).pay, 0);
  const laundry = laundryAllowance(rows, job);
  const hours = rows.reduce((sum, shift) => sum + shiftMath(shift, job).hours, 0);
  const dateLabel = (date: Date) => date.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
  return <dialog ref={dialogRef} className="pay-breakdown-dialog" aria-labelledby="pay-breakdown-title" aria-describedby="pay-breakdown-period" onCancel={onClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="pay-breakdown-content">
      <div className="modal-header"><div><p className="eyebrow">{job.payCycle === "invoice" ? "INVOICE" : job.payCycle === "fortnightly" ? "FORTNIGHTLY" : "WEEKLY"} PAY BREAKDOWN</p><h2 id="pay-breakdown-title"><i style={{ background: job.color }} />{job.name}</h2></div><button type="button" autoFocus className="close-button" aria-label="Close pay breakdown" onClick={onClose}>×</button></div>
      <p id="pay-breakdown-period" className="pay-breakdown-period">{dateLabel(pay.start)} – {dateLabel(pay.end)}<br /><strong>{job.payCycle === "invoice" ? [...new Set(pay.shifts.map(s => s.invoiceSent ? `Due ${dateLabel(addDays(parseDate(s.invoiceSent),2))}` : "Not yet invoiced"))].join(" · ") : `Expected payday: ${dateLabel(pay.payday)}`}</strong></p>
      <div className="pay-breakdown-count"><strong>{rows.length} {rows.length === 1 ? "shift" : "shifts"}</strong><span>{hoursLabel(hours)} worked in this pay period</span></div>
      {job.payCycle === "fortnightly" && <p className="pay-breakdown-hint">Includes both weeks of this payroll period, even when you are viewing a single week.</p>}
      <div className="pay-breakdown-shifts">{rows.length === 0 ? <p className="pay-breakdown-hint">No recorded shifts in this pay period. All totals are $0.00.</p> : rows.map((shift) => {
        const calc = shiftMath(shift, job);
        const allowance = laundryForShift(shift, rows, job);
        const day = parseDate(shift.date).getDay();
        const multiplier = day === 6 ? job.saturdayMultiplier : day === 0 ? job.sundayMultiplier : 1 + (job.weekdayLoading || 0);
        const rate = (isVipJob(job) ? VIP_LEVEL_RATES[shift.vipLevel || "L1"] : job.baseRate) * multiplier;
        const paidHours = calc.minimumCallApplied ? 3 : calc.hours;
        return <article key={shift.id} className="pay-breakdown-shift">
          <div className="pay-breakdown-shift-head"><strong>{parseDate(shift.date).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}{isVipJob(job) ? ` · ${shift.vipLevel || "L1"}` : ""}</strong><strong>{money.format(calc.pay + allowance)}</strong></div>
          <p>{shift.start}–{shift.end}{shift.end <= shift.start ? " (+1 day)" : ""} · {shift.breakMinutes || 0}m unpaid break · {hoursLabel(calc.hours)} worked</p>
          {shift.note && <p className="pay-breakdown-shift-note">{shift.note}</p>}
          <div className="pay-breakdown-equation"><span>{hoursLabel(paidHours)} × {money.format(rate)}/hr{day === 6 ? " · Saturday rate" : day === 0 ? " · Sunday rate" : ""}{calc.minimumCallApplied ? " · 3h minimum call" : ""}</span><span>{money.format(paidHours * rate)}</span></div>
          {calc.eveningHours > 0 && job.eveningLoading > 0 && <div className="pay-breakdown-equation"><span>Evening loading · {hoursLabel(calc.eveningHours)} × {money.format(job.eveningLoading)}</span><span>+{money.format(calc.eveningHours * job.eveningLoading)}</span></div>}
          {calc.earlyStartPay > 0 && <div className="pay-breakdown-equation"><span>Early-start allowance · {hoursLabel(paidHours)} × $10/hr</span><span>+{money.format(calc.earlyStartPay)}</span></div>}
          {allowance > 0 && <div className="pay-breakdown-equation"><span>Laundry allowance</span><span>+{money.format(allowance)}</span></div>}
          {shift.uniformLaundry && isVipJob(job) && allowance === 0 && <p>Laundry already counted for this day, or the weekly cap has been reached.</p>}
        </article>;
      })}</div>
      <dl className="pay-breakdown-totals">
        <div><dt>Shift earnings</dt><dd>{money.format(wages)}</dd></div>
        {isVipJob(job) && <div><dt>Laundry allowance<small>$1.36 per eligible day · max $6.80/week</small></dt><dd>+{money.format(laundry)}</dd></div>}
        <div className="pay-breakdown-gross"><dt>Total gross</dt><dd>{money.format(pay.gross)}</dd></div>
        <div><dt>Estimated tax<small>Calculated for {job.name} only</small></dt><dd className="tax-loss">{taxMoney(pay.tax)}</dd></div>
        <div className="pay-breakdown-net"><dt>Estimated take-home</dt><dd>{money.format(pay.net)}</dd></div>
      </dl>
      <p className="pay-breakdown-hint">Gross {money.format(pay.gross)} − estimated tax {money.format(pay.tax)} = after tax {money.format(pay.net)}.</p>
      <p className="pay-breakdown-hint">Uses your existing {job.payCycle} tax estimate with this employer’s own tax-free threshold. Tax is calculated on the full pay period, not deducted from individual shifts. Excludes Medicare levy, offsets, deductions and payroll rounding; your actual payslip may differ. Rates and amounts are displayed rounded; totals use full precision.</p>
    </div>
  </dialog>;
}

function ShiftList({ shifts, allShifts, jobs, onEdit, onCopy, onDelete, emptyText }: { shifts: Shift[]; allShifts: Shift[]; jobs: Job[]; onEdit: (shift: Shift) => void; onCopy: (shift: Shift) => void; onDelete: (id: string) => void; emptyText: string }) {
  if (!shifts.length) return <div className="empty-state"><span>◷</span><p>{emptyText}</p></div>;
  return <div className="shift-list">{shifts.map((s) => {
    const job = jobs.find((j) => j.id === s.jobId);
    const calc = shiftMath(s, job);
    const shiftLaundry = laundryForShift(s, allShifts, job);
    return <div className="shift-row" key={s.id}>
      <div className="shift-color" style={{ background: job?.color || "#999" }}/>
      <div className="shift-main"><strong>{job?.name || "Unknown company"}{isVipJob(job) ? ` · ${s.vipLevel || "L1"}` : ""}</strong><span>{parseDate(s.date).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}{s.note ? ` · ${s.note}` : ""}{shiftLaundry > 0 ? " · Laundry allowance" : ""}</span></div>
      <div className="shift-time"><strong>{s.start}–{s.end}</strong><span>{s.breakMinutes ? `${s.breakMinutes}m unpaid break` : "No break"}</span></div>
      <div className="shift-hours"><strong>{hoursLabel(calc.hours)}</strong><span>{money.format(calc.pay + shiftLaundry)}</span></div>
      <div className="shift-actions"><button className="copy-button" disabled={job?.active === false} title={job?.active === false ? "Reactivate this job to copy its shifts" : "Copy shift"} aria-label={`Copy ${job?.name || "shift"}`} onClick={() => onCopy(s)}>Copy</button><button className="edit-button" aria-label={`Edit ${job?.name || "shift"}`} onClick={() => onEdit(s)}>Edit</button><button className="delete-button" title={s.calendarSource ? "Ignore imported shift" : "Delete shift"} aria-label={s.calendarSource ? "Ignore imported shift" : "Delete shift"} onClick={() => onDelete(s.id)}>×</button></div>
    </div>;
  })}</div>;
}

function ShiftHistory({ shifts, jobs, onEdit, onCopy, onDelete }: { shifts: Shift[]; jobs: Job[]; onEdit: (shift: Shift) => void; onCopy: (shift: Shift) => void; onDelete: (id: string) => void }) {
  const [weekOffset, setWeekOffset] = useState(0);
  const [jobFilter, setJobFilter] = useState("all");
  const [openActions, setOpenActions] = useState<string | null>(null);
  const weekStart = addDays(mondayOf(new Date()), weekOffset * 7);
  const weekEnd = addDays(weekStart, 6);
  const weekShifts = shifts.filter((shift) => {
    const date = parseDate(shift.date);
    return date >= weekStart && date <= weekEnd && (jobFilter === "all" || shift.jobId === jobFilter);
  }).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  const totalHours = weekShifts.reduce((sum, shift) => sum + shiftMath(shift, jobs.find((job) => job.id === shift.jobId)).hours, 0);
  const totalGross = jobs.reduce((sum, job) => sum + grossPayForShifts(weekShifts.filter((shift) => shift.jobId === job.id), job), 0);
  const groupedShifts = weekShifts.reduce((groups, shift) => {
    const current = groups.get(shift.date) || [];
    current.push(shift);
    groups.set(shift.date, current);
    return groups;
  }, new Map<string, Shift[]>());

  function changeWeek(direction: number) {
    setWeekOffset((value) => value + direction);
    setOpenActions(null);
  }

  function selectJob(id: string) {
    setJobFilter(id);
    setOpenActions(null);
  }

  function formatClock(value: string) {
    const [hour, minute] = value.split(":").map(Number);
    return new Date(2000, 0, 1, hour, minute).toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" }).toLowerCase();
  }

  function payRule(shift: Shift, job: Job | undefined, eveningHours: number, laundry: number) {
    const day = parseDate(shift.date).getDay();
    if (shift.calendarCancelled) return "Cancelled in Dayforce · excluded from totals";
    if (isVipJob(job)) return [shiftMath(shift, job).earlyStartPay > 0 ? "+$10/hr early-start allowance" : "", laundry > 0 ? "Laundry allowance included" : ""].filter(Boolean).join(" · ") || "Standard shift";
    if (day === 6) return `Saturday ${job?.saturdayMultiplier || 1}×`;
    if (day === 0) return `Sunday ${job?.sundayMultiplier || 1}×`;
    return eveningHours > 0 ? "Night loading included" : "Weekday rate";
  }

  return <section className="shifts-page">
    <div className="history-heading">
      <div><p className="eyebrow">SHIFT HISTORY</p><h2>Your shifts</h2><span>Everything recorded, grouped by day.</span></div>
    </div>

    <div className="history-toolbar">
      <div className="history-week-nav">
        <button aria-label="Previous week" title="Previous week" onClick={() => changeWeek(-1)}>‹</button>
        <div><strong>{formatShort(weekStart)} — {formatShort(weekEnd)}</strong><small>{weekOffset === 0 ? "This week" : weekOffset === 1 ? "Next week" : weekOffset === -1 ? "Previous week" : weekOffset > 1 ? `${weekOffset} weeks ahead` : `${Math.abs(weekOffset)} weeks back`}</small></div>
        <button aria-label="Next week" title="Next week" onClick={() => changeWeek(1)}>›</button>
        {weekOffset !== 0 && <button className="history-today" onClick={() => { setWeekOffset(0); setOpenActions(null); }}>This week</button>}
      </div>
      <div className="history-filters" aria-label="Filter shifts by company">
        <button className={jobFilter === "all" ? "selected" : ""} aria-pressed={jobFilter === "all"} onClick={() => selectJob("all")}>All</button>
        {jobs.map((job) => <button key={job.id} className={jobFilter === job.id ? "selected" : ""} aria-pressed={jobFilter === job.id} onClick={() => selectJob(job.id)}><i style={{ background: job.color }} />{job.name}</button>)}
      </div>
    </div>

    <div className="history-summary" aria-label="Selected week summary"><strong>{weekShifts.length} {weekShifts.length === 1 ? "shift" : "shifts"}</strong><i /><span>{totalHours.toFixed(1)} hours</span><i /><span>{money.format(totalGross)} gross</span></div>

    {weekShifts.length ? <div className="history-groups">{Array.from(groupedShifts.entries()).map(([date, dateShifts]) => {
      const dateHours = dateShifts.reduce((sum, shift) => sum + shiftMath(shift, jobs.find((job) => job.id === shift.jobId)).hours, 0);
      return <section className="history-date-group" key={date}>
        <div className="history-date-head"><strong>{parseDate(date).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" })}</strong><span>{hoursLabel(dateHours)}</span></div>
        {dateShifts.map((shift) => {
          const job = jobs.find((item) => item.id === shift.jobId);
          const calc = shiftMath(shift, job);
          const laundry = laundryForShift(shift, shifts, job);
          const expanded = openActions === shift.id;
          return <article className="history-shift" key={shift.id} style={{ "--shift-color": job?.color || "#8993a3" } as CSSProperties}>
            <i className="history-shift-bar" />
            <div className="history-shift-content">
              <div className="history-shift-line">
                <div className="history-shift-main"><i /><div><strong>{job?.name || "Unknown company"}{isVipJob(job) ? ` · ${shift.vipLevel || "L1"}` : ""}</strong><span>{formatClock(shift.start)} – {formatClock(shift.end)} · {payRule(shift, job, calc.eveningHours, laundry)}{shift.note ? ` · ${shift.note}` : ""}</span></div></div>
                <div className="history-shift-pay"><span>{hoursLabel(calc.hours)}</span><strong>{money.format(calc.pay + laundry)}</strong></div>
                <button className="history-more" aria-label={`Actions for ${job?.name || "shift"} on ${date}`} aria-expanded={expanded} onClick={() => setOpenActions(expanded ? null : shift.id)}>•••</button>
              </div>
              {expanded && <div className="history-actions"><button className="edit-button" onClick={() => onEdit(shift)}>Edit</button><button className="copy-button" disabled={job?.active === false} title={job?.active === false ? "Reactivate this job to copy its shifts" : "Copy shift"} onClick={() => onCopy(shift)}>Copy</button><button className="history-delete" onClick={() => onDelete(shift.id)}>{shift.calendarSource ? "Ignore shift" : "Delete"}</button></div>}
            </div>
          </article>;
        })}
      </section>;
    })}</div> : <div className="history-empty"><span>◷</span><strong>No shifts in this week</strong><p>{jobFilter === "all" ? "Use the arrows to check another week or add a new shift." : `No ${jobs.find((job) => job.id === jobFilter)?.name || "company"} shifts recorded here.`}</p></div>}
  </section>;
}
