/** Cloudflare Worker entry point for the vinext-starter template. */
import { handleImageOptimization, DEFAULT_DEVICE_SIZES, DEFAULT_IMAGE_SIZES } from "vinext/server/image-optimization";
import handler from "vinext/server/app-router-entry";
import { reconcileNotifications, maintainNotifications } from "../app/notifications/server";
import { calendarMaintenance, syncCalendar } from "../app/calendar/server";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  NOTIFICATION_ENCRYPTION_KEY?: string;
  IMAGES: {
    input(stream: ReadableStream): {
      transform(options: Record<string, unknown>): {
        output(options: { format: string; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Make the platform-injected D1 binding available to server routes without
    // importing the runtime-only `cloudflare:workers` module. The DB binding is
    // identical for every request handled by this Worker isolate.
    (globalThis as typeof globalThis & { __WORKTRACKER_DB__?: unknown }).__WORKTRACKER_DB__ = env.DB;
    (globalThis as typeof globalThis & { __NOTIFICATION_KEY__?: string }).__NOTIFICATION_KEY__ = env.NOTIFICATION_ENCRYPTION_KEY;
    const url = new URL(request.url);
    if (url.pathname === "/api/calendar-maintenance") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      try {
        const body = await request.json() as { connection?: { url: string } };
        return Response.json(await calendarMaintenance(body.connection), { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        const message = error instanceof Error && /^(Calendar setup needs|No active Scape|Select your active Scape|Sync your WorkTracker|Use an iCloud|iCloud could|The calendar feed|This calendar|A calendar entry|A calendar shift)/.test(error.message) ? error.message : "Calendar maintenance could not complete.";
        return Response.json({ error: message }, { status: 400 });
      }
    }
    // Owner-private Site boundary protects this server-to-server operation.
    // It returns scheduling counts only, never keys or payroll records.
    if (url.pathname === "/api/notification-maintenance") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      return Response.json(await maintainNotifications(), { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/_vinext/image") {
      const allowedWidths = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES];
      return handleImageOptimization(request, {
        fetchAsset: (path) => env.ASSETS.fetch(new Request(new URL(path, request.url))),
        transformImage: async (body, { width, format, quality }) => {
          const result = await env.IMAGES.input(body).transform(width > 0 ? { width } : {}).output({ format, quality });
          return result.response();
        },
      }, allowedWidths);
    }

    const response = await handler.fetch(request, env, ctx);
    if (url.pathname === "/api/sync" && ["GET", "PUT"].includes(request.method) && response.ok) {
      const email = request.headers.get("oai-authenticated-user-email");
      if (email) ctx.waitUntil(syncCalendar(email.toLowerCase()).then(() => reconcileNotifications(email.toLowerCase())).catch(() => {}));
    }
    // A cached HTML shell can point to hashed scripts from an older deploy.
    // Always obtain a fresh document; hashed assets retain their own caching.
    if (response.headers.get("Content-Type")?.includes("text/html")) {
      const fresh = new Response(response.body, response);
      fresh.headers.set("Cache-Control", "no-store, max-age=0");
      return fresh;
    }
    return response;
  },
};

export default worker;
