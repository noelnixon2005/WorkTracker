"use client";
import { useEffect, useState } from "react";
import type { Job } from "./payroll";
type Status = { connected: boolean; jobId?: string; lastChecked?: number; fromDate?: string; error?: string; counts?: { added?: number; updated?: number; cancelled?: number; matched?: number; events?: number } };
export default function CalendarSettings({ jobs, beforeSync, onSynced }: { jobs: Job[]; beforeSync: () => Promise<boolean>; onSynced: () => Promise<void> }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [url, setURL] = useState("");
  const scape = jobs.find((j) => /scape/i.test(j.name) && j.active !== false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => { void fetch("/api/calendar", { cache: "no-store" }).then((r) => r.ok ? r.json() : null).then(setStatus).catch(() => setMessage("Calendar status is unavailable. Retry shortly.")); }, []);
  async function act(action: string) {
    setBusy(true); setMessage("");
    try {
      if (!await beforeSync()) { setMessage("Wait for your latest changes to finish cloud syncing, then retry."); return; }
      const response = await fetch("/api/calendar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...(action === "connect" ? { url, jobId: scape?.id } : {}) }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not sync calendar.");
      setStatus(result); setURL(""); await onSynced();
      setMessage(result.error || (action === "disconnect" ? "Disconnected. Your imported shift records remain saved." : "Calendar checked. Your earnings and reminders use the latest synced shifts."));
    } catch (error) { setMessage(error instanceof Error ? error.message : "Calendar sync failed. Retry shortly."); }
    finally { setBusy(false); }
  }
  return <article className="page-card calendar-settings">
    <p className="eyebrow">DAYFORCE CONNECTION</p><h3>Scape shift calendar</h3>
    <p className="settings-calendar-help">Import scheduled shifts from your dedicated iCloud calendar. WorkTracker checks while open and supports background checks. Dayforce must sync its latest roster into Apple Calendar first.</p>
    {status?.connected ? <>
      <p><strong>Connected to {jobs.find((j) => j.id === status.jobId)?.name || "Scape"}</strong></p>
      <p className="settings-calendar-help">{status.lastChecked ? `Last checked ${new Date(status.lastChecked).toLocaleString("en-AU", { timeZone: "Australia/Sydney", dateStyle: "medium", timeStyle: "short" })} · Sydney time` : "Waiting for first sync"}{status.counts?.events !== undefined ? ` · ${status.counts.events} scheduled shifts in feed` : ""}</p>
      {status.error && <p role="alert">{status.error}</p>}
      <div className="calendar-sync-actions"><button type="button" className="secondary-button" disabled={busy} onClick={() => void act("sync")}>{busy ? "Syncing…" : "Sync now"}</button><button type="button" className="text-button" disabled={busy} onClick={() => void act("disconnect")}>Disconnect</button></div>
    </> : <>
      <label className="field-label">iCloud calendar link<input type="password" autoComplete="off" value={url} onChange={(e) => setURL(e.target.value)} placeholder="Paste webcal:// link" /></label>
      <button type="button" className="secondary-button" disabled={busy || !url.trim() || !scape} onClick={() => void act("connect")}>{busy ? "Connecting…" : "Connect Scape calendar"}</button>
    </>}
    <p className="settings-calendar-help">Imports start from the day you connect. Matching shifts keep your breaks and notes. New imports default to no unpaid break—check them if your roster includes one. Your corrected start/end times are preserved. Cancelled imported shifts stay in history but stop counting toward pay and hours.</p>
    {message && <p role="status">{message}</p>}
  </article>;
}
