import { embedder } from "@/lib/docs/embed";
import { pageImage } from "@/lib/docs/page-image";
import { AnthropicModelClient } from "@/lib/llm";
import { needsCode, technicianAllowed } from "@/lib/server/access";
import { measuringRun } from "@/lib/server/admin-auth";
import { currentEnvId, envStore } from "@/lib/server/env";
import { LIVE_LANGUAGES, liveLanguage } from "@/lib/voice/live";
import { loadDocKb } from "@/lib/server/kbs";
import { log, span } from "@/lib/server/log";
import { allow, clientKey, LIMITS, tooLarge, tooMany } from "@/lib/server/rate-limit";
import { activity } from "@/lib/store";
import { bump } from "@/lib/store/activity";
import { liveLookup } from "@/lib/voice/lookup";
import { lookAtPicture } from "@/lib/voice/look";

let client: AnthropicModelClient | undefined;

// The video call's eyes: finds a named part in the picture the phone sends, or the part a
// finger points at, or answers a question about what the picture shows (lib/voice/look.ts).
export async function POST(request: Request) {
  if (!(await technicianAllowed())) return needsCode();
  // A measuring run (the header together with an implementer's session) is not counted, like the searches.
  if (!(await measuringRun(request)) && !allow(`look:${clientKey(request)}`, LIMITS.look)) return tooMany();
  if (tooLarge(request, 2_500_000)) return Response.json({ error: "too large" }, { status: 413 });
  const body = (await request.json().catch(() => null)) as { kbId?: unknown; image?: unknown; find?: unknown; english?: unknown; pointing?: unknown; question?: unknown; ring?: unknown } | null;
  const image = typeof body?.image === "string" ? /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.image) : null;
  const find = typeof body?.find === "string" ? body.find.trim().slice(0, 80) : "";
  const question = typeof body?.question === "string" ? body.question.trim().slice(0, 300) : "";
  const pointing = body?.pointing === true;
  const envId = await currentEnvId();
  const mode = pointing ? "pointing" : find ? "find" : "question";
  const stage = span("live.look", { env: envId, kb: typeof body?.kbId === "string" ? body.kbId.slice(0, 60) : "", mode, ring: body?.ring === true, bytes: image ? Math.round((image[2].length * 3) / 4) : 0 });
  const kb = typeof body?.kbId === "string" ? await loadDocKb(body.kbId) : null;
  stage.part("load");
  if (!kb || !image || (!find && !question && !pointing)) {
    stage.end({ outcome: "bad_request" });
    return Response.json({ error: kb ? "bad request" : "unknown knowledge base" }, { status: 400 });
  }
  try {
    client ??= new AnthropicModelClient();
    // What the manual says about the part or the question (where it sits, what it is next to,
    // which indicator is which): the look knows the machine, not just the picture.
    const english = typeof body?.english === "string" ? body.english.trim().slice(0, 80) : "";
    const about = question || find;
    const manual = about ? await liveLookup(kb.index, about, embedder(), english || undefined).catch(() => null) : null;
    const passages = manual?.passages.slice(0, 3);
    stage.part("manual");
    // The manual's own page for the part, as a picture: a button with only a symbol on it, or one
    // lamp in a row, is recognised by how the manual draws it. Only when finding a part, and only
    // when switched on (LOOK_PAGE=on, or the header for measuring): measured on 2/12 it did not
    // raise the number of right marks and cost about a third of a second.
    const first = find && !pointing ? manual?.refs?.find((r) => r.unit === "page") : undefined;
    const store = await envStore();
    const shown = first && (request.headers.get("x-look-page") ?? process.env.LOOK_PAGE) === "on" ? await pageImage(kb.meta.id, first.docId, first.n, store, envId).catch(() => null) : null;
    stage.part("page");
    const language = LIVE_LANGUAGES[liveLanguage((await (await envStore()).getSettings()).language)].name;
    stage.part("settings");
    // An experiment, off unless switched on (LOOK_SURE=shape, or the header for measuring): the look is
    // also told what makes a part certain: shape, place and connections in a photograph (no label
    // needed), how to tell a part from its twin on the other side, and that a number in a drawing is
    // not a name. Measured on 2/12 on 163 parts: no wrong marks and more right ones on photographs of
    // generators, but it stopped marking one of two identical parts (a rear shock absorber, a mirror)
    // and numbered drawings. Waits for a decision; see docs/backlog.xlsx.
    const sure = (request.headers.get("x-look-sure") ?? process.env.LOOK_SURE) === "shape";
    const look = await lookAtPicture(client, { sure, image: { mediaType: image[1] as "image/jpeg", data: image[2] }, find: find || undefined, english: english || undefined, pointing, question: question || undefined, ring: body?.ring === true, language, passages, ...(shown ? { page: { data: shown.png.toString("base64"), mediaType: "image/png" as const } } : {}) });
    stage.part("model");
    const ms = stage.end({ visible: look.visible, quality: look.quality });
    if (ms > 6000) log.warn("live.look_slow", { env: envId, kb: kb.meta.id, ms });
    await activity(envId)
      .measure((day) => {
        day.looks = (day.looks ?? 0) + 1;
        day.lookMs = (day.lookMs ?? 0) + ms;
        // How the looks ended: found, not found, and why (dark, far, blurry).
        bump((day.lookOutcome ??= {}), look.visible ? "found" : look.quality === "ok" ? "not_found" : look.quality);
      })
      .catch(() => {});
    return Response.json(look, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    stage.fail(e);
    return Response.json({ error: "look_failed" }, { status: 502 });
  }
}
