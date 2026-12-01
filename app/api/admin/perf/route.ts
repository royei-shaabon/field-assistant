import { forbidden, isAdmin } from "@/lib/server/admin-auth";
import { currentEnvId } from "@/lib/server/env";
import { PERF_BUCKETS, readPerf } from "@/lib/server/perf";
import { lastDays } from "@/lib/store/activity";

// Where the time goes: every stage of work, how often it ran, how long it took, which part is slow.
export async function GET(request: Request) {
  if (!(await isAdmin())) return forbidden();
  const days = Math.min(14, Math.max(1, Number(new URL(request.url).searchParams.get("days")) || 2));
  const perf = await readPerf(await currentEnvId(), lastDays(days));
  return Response.json({ days, buckets: PERF_BUCKETS, perf }, { headers: { "Cache-Control": "no-store" } });
}
