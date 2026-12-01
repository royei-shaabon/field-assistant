import { readPlate } from "@/lib/docs/plate";
import { AnthropicModelClient } from "@/lib/llm";
import { needsCode, technicianAllowed } from "@/lib/server/access";
import { currentEnvId, envStore } from "@/lib/server/env";
import { listKbSummaries } from "@/lib/server/kbs";
import { span } from "@/lib/server/log";
import { allow, clientKey, LIMITS, tooLarge, tooMany } from "@/lib/server/rate-limit";

let client: AnthropicModelClient | undefined;

// Picks the machine from a photo of its maker plate. The photo is read once and not kept.
export async function POST(request: Request) {
  if (!(await technicianAllowed())) return needsCode();
  // A call to the main model: bounded per phone, and by the service's daily cap like a question.
  if (!allow(`machine:${clientKey(request)}`, LIMITS.ask) || !allow("ask:all", LIMITS.askDaily)) return tooMany();
  if (tooLarge(request, 3_000_000)) return Response.json({ error: "too large" }, { status: 413 });
  const body = (await request.json().catch(() => null)) as { image?: unknown } | null;
  const image = typeof body?.image === "string" ? /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.image) : null;
  if (!image) return Response.json({ error: "bad request" }, { status: 400 });
  const stage = span("machine.plate", { env: await currentEnvId(), bytes: Math.round((image[2].length * 3) / 4) });
  try {
    const store = await envStore();
    // The machines this technician can choose from: the ones that answer from documents.
    const kbs = (await listKbSummaries()).filter((k) => k.kind === "documents");
    const machines = await Promise.all(kbs.map(async (k) => ({ id: k.id, name: k.name, documents: (await store.listDocs(k.id)).map((d) => `${d.name}${d.years ? ` (${d.years})` : ""}`).slice(0, 12) })));
    stage.part("load");
    client ??= new AnthropicModelClient();
    const read = await readPlate(client, { mediaType: image[1] as "image/jpeg", data: image[2] }, machines);
    stage.part("model");
    stage.end({ outcome: read.kbId ? "recognised" : read.printed ? "no_match" : "unreadable", machines: machines.length });
    return Response.json(read, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    stage.fail(e);
    return Response.json({ kbId: null, printed: "" });
  }
}
