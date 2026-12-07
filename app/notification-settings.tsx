"use client";

import { Component, useEffect, useState, type ReactNode } from "react";

type PushSDK = {
  init: (options: Record<string, unknown>) => Promise<void>;
  Notifications: { isPushSupported: () => boolean; permission: boolean; addEventListener: (name: string, callback: () => void) => void; removeEventListener: (name: string, callback: () => void) => void };
  User: { PushSubscription: { id?: string; optedIn: boolean; optIn: () => Promise<void>; optOut: () => Promise<void>; addEventListener: (name: string, callback: () => void) => void; removeEventListener: (name: string, callback: () => void) => void } };
};
type ServerStatus = { connected: boolean; devices: number; queued: number; deferred?: number; nextAt: number | null; error?: string | null; lastChecked?: number };

declare global {
  interface Window {
    OneSignalDeferred?: Array<(sdk: PushSDK) => void>;
    workTrackerPush?: Promise<PushSDK>;
  }
}

function loadPush() {
  if (window.workTrackerPush) return window.workTrackerPush;
  window.workTrackerPush = new Promise<PushSDK>((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error("OneSignal did not respond. Check your connection or content blocker, then retry.")), 20000);
    window.OneSignalDeferred = window.OneSignalDeferred || [];
    window.OneSignalDeferred.push(async (sdk) => {
      try {
        await sdk.init({
          appId: "00000000-0000-0000-0000-000000000000",
          safari_web_id: "web.onesignal.auto.215a98b6-2876-4938-a894-401760de5038",
          serviceWorkerPath: "OneSignalSDKWorker.js",
          serviceWorkerParam: { scope: "/" },
          notifyButton: { enable: false },
          welcomeNotification: { disable: true },
          promptOptions: { slidedown: { prompts: [{ type: "push", autoPrompt: false }] } },
        });
        window.clearTimeout(timeout);
        resolve(sdk);
      } catch (error) { window.clearTimeout(timeout); reject(error); }
    });
    const script = document.createElement("script");
    script.src = "https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js";
    script.async = true;
    script.onerror = () => { window.clearTimeout(timeout); reject(new Error("OneSignal could not load. Check your connection or content blocker.")); };
    document.head.appendChild(script);
  });
  return window.workTrackerPush;
}

class NotificationBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (this.state.failed) return <article className="page-card settings-notifications"><p className="eyebrow">NOTIFICATIONS</p><h3>Notification setup needs attention</h3><p>Your shifts and settings are still available. Close and reopen WorkTracker to retry the notification connection.</p></article>;
    return this.props.children;
  }
}

export default function NotificationSettings({ shiftReminderHours }: { shiftReminderHours: number[] }) {
  return <NotificationBoundary><NotificationPanel shiftReminderHours={shiftReminderHours} /></NotificationBoundary>;
}

function NotificationPanel({ shiftReminderHours }: { shiftReminderHours: number[] }) {
  const [sdk, setSDK] = useState<PushSDK | null>(null);
  const [status, setStatus] = useState("Checking this device…");
  const [subscribed, setSubscribed] = useState(false);
  const [subscriptionId, setSubscriptionId] = useState("");
  const [error, setError] = useState("");
  const [homeScreenRequired, setHomeScreenRequired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [supported, setSupported] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState("");
  const [server, setServer] = useState<ServerStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [connecting, setConnecting] = useState(false);

  async function serverAction(body: Record<string, unknown>) {
    const response = await fetch("/api/notifications", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not update reminders.");
    if (body.action !== "test") setServer(result);
  }

  useEffect(() => {
    let disposed = false;
    void fetch("/api/notifications", { cache: "no-store" }).then(async (r) => { if (r.ok && !disposed) setServer(await r.json()); }).catch(() => { if (!disposed) setError("Could not check automatic reminders. Retry shortly."); });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (!subscriptionId) return;
    void serverAction({ action: "device", id: subscriptionId, enabled: subscribed }).catch((reason) => setError(reason instanceof Error ? reason.message : "Could not save this device."));
  }, [subscriptionId, subscribed]);

  async function connectServer() {
    setConnecting(true); setError("");
    const key = apiKey.trim();
    try { await serverAction({ action: "connect", key }); setApiKey(""); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not connect OneSignal."); }
    finally { setConnecting(false); }
  }

  async function refreshReminders() {
    setConnecting(true); setError("");
    try { await serverAction({ action: "refresh" }); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not refresh reminders."); }
    finally { setConnecting(false); }
  }

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone;
    if (ios && !standalone) { setHomeScreenRequired(true); setStatus("Open from your Home Screen"); return; }
    if (!("serviceWorker" in navigator) || !("Notification" in window)) { setStatus("Push notifications are unavailable in this browser."); return; }
    void loadPush().then((client) => {
      if (disposed) return;
      // The SDK can be a class/function. Passing it directly makes React call
      // it as a state updater, which crashes the settings screen.
      setSDK(() => client);
      setSupported(client.Notifications.isPushSupported());
      const refresh = () => {
        if (disposed) return;
        const subscription = client.User.PushSubscription;
        const enabled = Boolean(client.Notifications.permission && subscription.optedIn && subscription.id);
        setSubscribed(enabled);
        setSubscriptionId(subscription.id || "");
        setStatus(enabled ? "This device is subscribed" : Notification.permission === "denied" ? "Notification permission is blocked" : client.Notifications.isPushSupported() ? "Ready to enable on this device" : "Push notifications are unavailable in this browser.");
      };
      refresh();
      client.User.PushSubscription.addEventListener("change", refresh);
      client.Notifications.addEventListener("permissionChange", refresh);
      cleanup = () => { client.User.PushSubscription.removeEventListener("change", refresh); client.Notifications.removeEventListener("permissionChange", refresh); };
    }).catch((reason) => { if (!disposed) { setStatus("Connection needs attention"); setError(reason instanceof Error ? reason.message : "Could not connect to OneSignal."); } });
    return () => { disposed = true; cleanup(); };
  }, []);

  async function toggle() {
    if (!sdk) return;
    setBusy(true); setError("");
    try {
      if (subscribed) await sdk.User.PushSubscription.optOut();
      else await sdk.User.PushSubscription.optIn();
      const subscription = sdk.User.PushSubscription;
      const enabled = Boolean(sdk.Notifications.permission && subscription.optedIn && subscription.id);
      setSubscribed(enabled); setSubscriptionId(subscription.id || "");
      setStatus(enabled ? "This device is subscribed" : Notification.permission === "denied" ? "Notification permission is blocked" : "Notifications are off on this device");
    } catch { setError("Could not change the subscription. Check phone permissions and try again."); }
    finally { setBusy(false); }
  }

  async function sendDemo() {
    setTesting(true); setTestResult(""); setError("");
    try {
      if (server?.connected && subscriptionId) {
        await serverAction({ action: "test", id: subscriptionId });
        setTestResult("OneSignal accepted the server test. Check your iPhone’s Notification Centre.");
        return;
      }
      if (!("Notification" in window) || Notification.permission !== "granted") throw new Error("Enable notifications on this device first.");
      const registration = await navigator.serviceWorker.getRegistration("/");
      if (!registration?.active) throw new Error("The notification worker is not ready. Reopen WorkTracker and retry.");
      await registration.showNotification("WorkTracker · Test notification", {
        body: "Hello, sir! This is a demo of how your WorkTracker reminders will appear.",
        tag: "worktracker-device-demo",
      });
      setTestResult("Test requested. Check your notification banner or Notification Centre. This tests this device’s display, not background delivery.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not display the test notification."); }
    finally { setTesting(false); }
  }

  return <article className="page-card settings-notifications">
    <p className="eyebrow">NOTIFICATIONS</p><h3>Reminders on your iPhone</h3>
    <p className="notification-status" role="status">{status}</p>
    {homeScreenRequired ? <p>Open the WorkTracker icon already saved on your iPhone Home Screen, then return to Settings here. If adding it again: Share → Add to Home Screen → Open as Web App.</p> : <button className="secondary-button" type="button" disabled={!sdk || busy || !supported} onClick={() => void toggle()}>{busy ? "Updating…" : subscribed ? "Turn off on this device" : "Enable notifications"}</button>}
    {subscribed && <button className="secondary-button notification-demo-button" type="button" disabled={testing} onClick={() => void sendDemo()}>{testing ? "Requesting…" : "Send test notification"}</button>}
    {testResult && <p role="status">{testResult}</p>}
    {error && <p className="notification-error" role="alert">{error}</p>}
    <p>When asked, choose Allow. If permission is blocked, check iPhone Settings → Notifications → WorkTracker.</p>
    {subscriptionId && <details className="notification-device"><summary>Device subscription</summary><code>{subscriptionId}</code></details>}
    <div className="notification-setup-note">
      <strong>{server?.connected ? server.error ? "Automatic reminders need attention" : server.devices ? "Automatic sending connected" : "Sending connected · enable your device" : "Connect automatic reminders"}</strong>
      <p>Shift alerts {shiftReminderHours.map((hours) => `${hours} hours before`).join(" and ")}, plus 30 minutes before starting. A clock-off reminder arrives 10 minutes before the scheduled finish. Payday estimates arrive at 9am the day before (Sydney time); work-limit warnings start from 3 hours remaining. Official vacation rules follow Overview.</p>
      {server?.connected && <><p>{server.queued} upcoming reminders queued with OneSignal.{server.nextAt ? ` Next: ${new Date(server.nextAt).toLocaleString("en-AU", { timeZone: "Australia/Sydney", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })} Sydney time.` : " Add and sync upcoming shifts to schedule reminders."}</p><button type="button" className="secondary-button" disabled={connecting} onClick={() => void refreshReminders()}>{connecting ? "Updating…" : "Refresh reminders"}</button></>}
      {server?.error && <p className="notification-error" role="alert">{server.error}</p>}
      {Boolean(server?.deferred) && <p>{server?.deferred} later reminders are saved for the rolling queue. OneSignal accepts up to 30 days ahead; these will be added as their dates approach.</p>}
      <details className="notification-key-setup" open={server ? !server.connected : false}>
        <summary>{server?.connected ? "Replace OneSignal connection key" : "Enter private connection key"}</summary>
        <p>Paste the replacement App API key here. It is encrypted on the server and excluded from your profile, backups and browser storage.</p>
        <form onSubmit={(event) => { event.preventDefault(); void connectServer(); }}>
          <label className="field-label">OneSignal App API key<input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="Paste key privately" required /></label>
          <button type="submit" className="primary-button" disabled={connecting || !apiKey.trim()}>{connecting ? "Connecting…" : "Connect & schedule reminders"}</button>
        </form>
      </details>
      <p>Alerts use synced shifts and estimated payroll. Edits update queued alerts after cloud sync; notifications already sent cannot be recalled. Past reminder times are skipped. Payday amounts are estimates from recorded shifts.</p>
    </div>
  </article>;
}
