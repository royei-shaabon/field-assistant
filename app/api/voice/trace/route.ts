import { needsCode, technicianAllowed } from "@/lib/server/access";
import { currentEnvId, envActivity } from "@/lib/server/env";
import { notePerf } from "@/lib/server/perf";
import { allow, clientKey, LIMITS, tooLarge, tooMany } from "@/lib/server/rate-limit";
import type { CallEvent } from "@/lib/store/activity";

// A piece of a live call's record, sent by the phone every few seconds: what was heard and
// said (as text), each tool call and what it returned. No sound and no pictures.
export async function POST(request: Request) {
  if (!(await technicianAllowed())) return needsCode();
  if (!allow(`trace:${clientKey(request)}`, LIMITS.trace)) return tooMany();
  if (tooLarge(request, 200_000)) return Response.json({ error: "too large" }, { status: 413 });
  const body = (await request.json().catch(() => null)) as { callId?: unknown; kbId?: unknown; kind?: unknown; conversationId?: unknown; events?: unknown } | null;
  if (typeof body?.callId !== "string" || typeof body.kbId !== "string" || !Array.isArray(body.events)) return Response.json({ error: "bad request" }, { status: 400 });
  const events = body.events.filter((e): e is CallEvent => typeof e === "object" && e !== null && typeof (e as CallEvent).type === "string");
  // The delays the technician felt go into the performance book too: from their last word to the
  // first sound back, each tool the call waited for, and a call that could not go live.
  const env = await currentEnvId();
  for (const e of events.slice(0, 200)) {
    const fields = { env, kb: body.kbId, channel: body.kind === "video" ? "video" : "voice" };
    if (e.type === "response" && typeof e.ms === "number") notePerf("call.response", e.ms, { tools: Number(/tools (\d+)ms/.exec(e.text ?? "")?.[1] ?? 0) }, fields);
    else if (e.type === "tool_result" && typeof e.ms === "number") notePerf(`call.tool.${String(e.name ?? "tool").slice(0, 24)}`, e.ms, {}, fields);
    else if (e.type === "error") notePerf(/^classic call/.test(e.text ?? "") ? "call.fallback" : "call.error", 0, {}, { ...fields, outcome: String(e.text ?? "").slice(0, 60) }, true);
  }
  const ok = await (await envActivity()).trace(body.callId, { kbId: body.kbId, kind: body.kind === "video" ? "video" : "voice", conversationId: typeof body.conversationId === "string" ? body.conversationId : undefined }, events);
  return ok ? Response.json({ ok: true }) : Response.json({ error: "bad request" }, { status: 400 });
}
