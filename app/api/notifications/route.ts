import { NextResponse } from "next/server";
import { getChatGPTUser } from "../../chatgpt-auth";
import { normalizeConnectionKey } from "../../notifications/connection-key";
import { ensureNotifications, notificationStatus, reconcileNotifications, registerDevice, sealKey, validateKey, sendServerTest } from "../../notifications/server";

export const dynamic = "force-dynamic";
const respond = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
export async function GET() {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "Sign in required" }, 401);
  return respond(await notificationStatus(user.email.toLowerCase()));
}
export async function POST(request: Request) {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "Sign in required" }, 401);
  const origin = request.headers.get("origin");
  if (origin !== new URL(request.url).origin) return respond({ error: "Open WorkTracker to connect notifications." }, 403);
  const email = user.email.toLowerCase();
  try {
    const body = await request.json();
    if (body.action === "test") {
      if (typeof body.id !== "string") return respond({ error: "Enable this device first." }, 400);
      await sendServerTest(email, body.id);
      return respond({ ok: true });
    } else if (body.action === "connect") {
      const key = normalizeConnectionKey(body.key);
      if (!key) return respond({ error: "The pasted value is incomplete. Copy the full App API key from OneSignal and paste it here." }, 400);
      await validateKey(key);
      const encrypted = await sealKey(key, email);
      const db = await ensureNotifications();
      await db.prepare("INSERT INTO notification_connections (user_email,encrypted_key) VALUES (?,?) ON CONFLICT(user_email) DO UPDATE SET encrypted_key = excluded.encrypted_key").bind(email, encrypted).run();
    } else if (body.action === "device") {
      if (typeof body.id !== "string" || !/^[a-f0-9-]{36}$/i.test(body.id) || typeof body.enabled !== "boolean") return respond({ error: "A valid device subscription is required." }, 400);
      await registerDevice(email, body.id, body.enabled);
    } else if (body.action !== "refresh") return respond({ error: "Invalid action" }, 400);
    await reconcileNotifications(email);
    return respond(await notificationStatus(email));
  } catch (error) {
    const message = error instanceof Error && /^(OneSignal|Sync your|Secure notification|Reminders are|Remove an old|Scheduling did not)/.test(error.message) ? error.message : "Could not connect notifications. Please retry.";
    return respond({ error: message }, 400);
  }
}
