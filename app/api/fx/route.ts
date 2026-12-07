import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const response = await fetch("https://open.er-api.com/v6/latest/AUD", {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error("Exchange-rate service unavailable");
    const data = await response.json() as { result?: string; time_last_update_unix?: number; rates?: Record<string, number> };
    const rate = Number(data.rates?.AED);
    if (data.result !== "success" || !Number.isFinite(rate) || rate <= 0) throw new Error("Invalid exchange rate");
    const date = new Date(Number(data.time_last_update_unix || Date.now() / 1000) * 1000).toISOString().slice(0, 10);
    return NextResponse.json({ base: "AUD", quote: "AED", rate, date }, {
      headers: { "Cache-Control": "public, max-age=3600, s-maxage=21600" },
    });
  } catch {
    return NextResponse.json({ error: "AED rate unavailable" }, { status: 502 });
  }
}
