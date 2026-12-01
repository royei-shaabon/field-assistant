import { needsCode, technicianAllowed } from "@/lib/server/access";
import { currentEnvId } from "@/lib/server/env";
import { notePerf } from "@/lib/server/perf";
import { allow, clientKey, LIMITS, tooLarge, tooMany } from "@/lib/server/rate-limit";

const EVENTS = ["first", "whole", "failed"] as const;

// What the technician felt in the written chat: from pressing send until the first words of the
// answer were on the phone, and until the whole answer was. The server measures its own work;
// this adds the network and a server that was still starting. Numbers only, no content.
export async function POST(request: Request) {
  if (!(await technicianAllowed())) return needsCode();
  if (!allow(`felt:${clientKey(request)}`, LIMITS.ask)) return tooMany();
  if (tooLarge(request, 500)) return Response.json({ error: "too large" }, { status: 413 });
  const body = (await request.json().catch(() => null)) as { event?: unknown; ms?: unknown; kbId?: unknown; picture?: unknown } | null;
  const event = EVENTS.find((e) => e === body?.event);
  const ms = typeof body?.ms === "number" && Number.isFinite(body.ms) ? Math.min(Math.max(0, body.ms), 180_000) : null;
  if (!event || ms === null) return Response.json({ error: "bad request" }, { status: 400 });
  const kb = typeof body?.kbId === "string" && /^[a-z0-9-]{1,60}$/.test(body.kbId) ? body.kbId : undefined;
  notePerf(`phone.chat.${event}`, ms, {}, { env: await currentEnvId(), kb, mode: body?.picture === true ? "with picture" : "" }, event === "failed");
  return Response.json({ ok: true });
}
