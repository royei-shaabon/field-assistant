import { recordOf } from "@/lib/docs/conversation";
import { draftWork } from "@/lib/docs/work-summary";
import { AnthropicModelClient } from "@/lib/llm";
import { needsCode, technicianAllowed } from "@/lib/server/access";
import { currentEnvId, envActivity, envStore } from "@/lib/server/env";
import { loadDocKb } from "@/lib/server/kbs";
import { span } from "@/lib/server/log";
import { allow, clientKey, LIMITS, tooLarge, tooMany } from "@/lib/server/rate-limit";
import { knownTechnician } from "@/lib/store";
import { isMeasuring } from "@/lib/store/activity";
import { LIVE_LANGUAGES, liveLanguage } from "@/lib/voice/live";
import { cleanUnit, cleanWork, unitKey } from "@/lib/work";

let client: AnthropicModelClient | undefined;

// The job summary of a conversation. "draft": the main model proposes one from the conversation's
// record, and nothing is stored. "save": what the technician read and corrected is kept, and
// joins the history of the machine they named.
export async function POST(request: Request) {
  if (!(await technicianAllowed())) return needsCode();
  if (!allow(`summary:${clientKey(request)}`, LIMITS.ask)) return tooMany();
  if (tooLarge(request, 400_000)) return Response.json({ error: "too large" }, { status: 413 });
  const body = (await request.json().catch(() => null)) as { action?: unknown; kbId?: unknown; events?: unknown; conversationId?: unknown; work?: unknown; unit?: unknown; who?: unknown } | null;
  const kb = typeof body?.kbId === "string" ? await loadDocKb(body.kbId) : null;
  if (!kb) return Response.json({ error: "unknown knowledge base" }, { status: 400 });
  const envId = await currentEnvId();
  const conversationId = typeof body?.conversationId === "string" ? body.conversationId : undefined;

  if (body?.action === "save") {
    const settings = await (await envStore()).getSettings().catch(() => ({}));
    // A measuring script's summary is checked like any other, but not kept.
    if (isMeasuring(conversationId)) return cleanWork(body.work) ? Response.json({ ok: true }) : Response.json({ error: "empty" }, { status: 400 });
    const saved = await (await envActivity()).saveWork({ kbId: kb.meta.id, kbName: kb.meta.name, conversationId, who: knownTechnician(settings, body.who), unit: body.unit, work: body.work });
    return saved ? Response.json({ ok: true, unit: saved.unit ?? "" }) : Response.json({ error: "empty" }, { status: 400 });
  }

  // The draft is a call to the main model: it counts toward the service's daily cap like a question.
  if (!allow("ask:all", LIMITS.askDaily)) return tooMany();
  const stage = span("summary", { env: envId, kb: kb.meta.id });
  try {
    const settings = await (await envStore()).getSettings().catch(() => ({ language: undefined }));
    // What the phone sends is only read as text for the model, bounded, and never trusted further.
    const record = recordOf(body?.events, 6000);
    stage.part("load");
    client ??= new AnthropicModelClient();
    const draft = await draftWork(client, kb.meta.name, record, LIVE_LANGUAGES[liveLanguage(settings.language)].name);
    stage.part("model");
    stage.end({ outcome: draft ? "drafted" : "none", recordChars: record.length });
    // No draft is not an error: the technician fills the summary in by hand.
    return Response.json({ draft: draft ?? { checked: [], replaced: [], open: [], solved: "unknown" } });
  } catch (e) {
    stage.fail(e);
    return Response.json({ draft: { checked: [], replaced: [], open: [], solved: "unknown" } });
  }
}

// What was done before on the machine the technician named: its last few summaries.
export async function GET(request: Request) {
  if (!(await technicianAllowed())) return needsCode();
  if (!allow(`summary:${clientKey(request)}`, LIMITS.ask)) return tooMany();
  const url = new URL(request.url);
  const kb = await loadDocKb(url.searchParams.get("kbId") ?? "");
  const key = unitKey(cleanUnit(url.searchParams.get("unit")));
  if (!kb || !key) return Response.json({ history: [] });
  const history = await (await envActivity()).unitWork(kb.meta.id, key, 5);
  // Other technicians' names stay with the implementer.
  return Response.json({ history: history.map((h) => ({ at: h.at, checked: h.checked, replaced: h.replaced, open: h.open, solved: h.solved })) }, { headers: { "Cache-Control": "no-store" } });
}
