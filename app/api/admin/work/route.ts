import { forbidden, isAdmin } from "@/lib/server/admin-auth";
import { envActivity } from "@/lib/server/env";
import { lastDays } from "@/lib/store/activity";
import { outcomes } from "@/lib/work";

// The job summaries technicians saved, and the outcome numbers counted from them.
export async function GET(request: Request) {
  if (!(await isAdmin())) return forbidden();
  const days = Math.min(90, Math.max(1, Number(new URL(request.url).searchParams.get("days")) || 30));
  const records = await (await envActivity()).work(lastDays(days));
  return Response.json({ days, outcomes: outcomes(records), work: records.slice(0, 200) }, { headers: { "Cache-Control": "no-store" } });
}
