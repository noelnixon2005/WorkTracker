import { NextResponse } from "next/server";
import { getChatGPTUser } from "../../chatgpt-auth";
import { getD1 } from "../../../db";

export const dynamic = "force-dynamic";

type SyncPayload = {
  dataVersion: number;
  profile: unknown;
  shifts: unknown[];
  onboarded: boolean;
};

async function ensureTable() {
  const d1 = getD1();
  await d1.prepare(`
    CREATE TABLE IF NOT EXISTS worktracker_state (
      user_email TEXT PRIMARY KEY NOT NULL,
      payload TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    )
  `).run();
  return d1;
}

function validPayload(value: unknown): value is SyncPayload {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.dataVersion === "number" &&
    item.profile !== null && typeof item.profile === "object" &&
    Array.isArray(item.shifts) &&
    typeof item.onboarded === "boolean";
}

async function readState(email: string) {
  const d1 = await ensureTable();
  return d1.prepare("SELECT payload, version, updated_at FROM worktracker_state WHERE user_email = ?")
    .bind(email.toLowerCase()).first<{ payload: string; version: number; updated_at: number }>();
}

function responseFromRow(row: { payload: string; version: number; updated_at: number } | null) {
  if (!row) return { exists: false as const };
  return {
    exists: true as const,
    payload: JSON.parse(row.payload),
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export async function GET() {
  const user = await getChatGPTUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const row = await readState(user.email);
  return NextResponse.json(responseFromRow(row));
}

export async function PUT(request: Request) {
  const user = await getChatGPTUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  let body: { payload?: unknown; baseVersion?: number | null };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
  if (!validPayload(body.payload)) {
    return NextResponse.json({ error: "Invalid WorkTracker data" }, { status: 400 });
  }

  const d1 = await ensureTable();
  const email = user.email.toLowerCase();
  const now = Date.now();
  const payload = JSON.stringify(body.payload);
  const baseVersion = typeof body.baseVersion === "number" ? body.baseVersion : null;

  if (baseVersion === null) {
    const inserted = await d1.prepare(
      "INSERT INTO worktracker_state (user_email, payload, version, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(user_email) DO NOTHING"
    ).bind(email, payload, now).run();
    if ((inserted.meta.changes || 0) > 0) {
      return NextResponse.json({ ok: true, version: 1, updatedAt: now, migrated: true });
    }
  } else {
    const nextVersion = baseVersion + 1;
    const updated = await d1.prepare(
      "UPDATE worktracker_state SET payload = ?, version = ?, updated_at = ? WHERE user_email = ? AND version = ?"
    ).bind(payload, nextVersion, now, email, baseVersion).run();
    if ((updated.meta.changes || 0) > 0) {
      return NextResponse.json({ ok: true, version: nextVersion, updatedAt: now });
    }
  }

  const current = await readState(email);
  return NextResponse.json({ error: "Newer cloud data exists", current: responseFromRow(current) }, { status: 409 });
}
