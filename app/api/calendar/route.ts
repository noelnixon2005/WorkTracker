import { NextResponse } from "next/server";
import { getChatGPTUser } from "../../chatgpt-auth";
import { calendarStatus, connectCalendar, disconnectCalendar, syncCalendar } from "../../calendar/server";
export const dynamic = "force-dynamic";
export async function GET() {
  const user = await getChatGPTUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  return NextResponse.json(await calendarStatus(user.email.toLowerCase()));
}
export async function POST(request: Request) {
  const user = await getChatGPTUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  if (request.headers.get("origin") !== new URL(request.url).origin) return NextResponse.json({ error: "Open WorkTracker to update calendar sync." }, { status: 403 });
  const email = user.email.toLowerCase();
  try {
    const body = await request.json();
    if (body.action === "disconnect") return NextResponse.json(await disconnectCalendar(email));
    if (body.action === "connect" && typeof body.url === "string" && typeof body.jobId === "string") return NextResponse.json(await connectCalendar(email, body.url, body.jobId));
    if (body.action === "sync") return NextResponse.json(await syncCalendar(email, true));
    return NextResponse.json({ error: "Unknown calendar action." }, { status: 400 });
  } catch { return NextResponse.json({ error: "Could not connect. Check the iCloud calendar link and try again." }, { status: 400 }); }
}
