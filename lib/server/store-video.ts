// A video becomes a document: the provider's model writes down what it says and shows
// (lib/video/gemini.ts), each timed segment is one part, and the write-up is what is stored,
// searched and quoted. The video itself is not kept. Every part is marked as written by a model,
// so the technician sees that it did not come from a printed manual.
import { envStore } from "@/lib/server/env";
import { span } from "@/lib/server/log";
import { docTitle, NotFound } from "@/lib/store";
import { deleteVideo, segmentText, uploadVideo, VideoError, watchVideo } from "@/lib/video/gemini";

export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

export async function storeVideo(input: { envId: string; kbId: string; origin: "manufacturer" | "customer"; given?: string; file?: { name: string; data: Buffer; mime: string }; link?: string }): Promise<Response> {
  const { envId, kbId, file, link } = input;
  const key = process.env.GEMINI_API_KEY;
  // Without the provider's key there is nobody to watch the video.
  if (!key) return Response.json({ error: "video_off" }, { status: 409 });
  if (!file && !link) return Response.json({ error: "bad request" }, { status: 400 });
  if (file && file.data.length > MAX_VIDEO_BYTES) return Response.json({ error: "too_large" }, { status: 413 });
  const stage = span("video", { env: envId, kb: kbId, bytes: file?.data.length ?? 0, source: file ? "file" : "link" });
  let held: string | undefined;
  try {
    const store = await envStore();
    if (!(await store.getKb(kbId))) throw new NotFound("kb");
    const source = file?.name ?? link!;
    const existing = await store.listDocs(kbId).catch(() => []);
    if (existing.some((d) => d.file === source && d.bytes === (file?.data.length ?? 0))) {
      stage.end({ outcome: "duplicate" });
      return Response.json({ error: "duplicate" }, { status: 409 });
    }
    stage.part("load");
    let video: { uri: string; mime?: string };
    if (file) {
      const uploaded = await uploadVideo(key, file.data, file.mime);
      held = uploaded.name;
      video = { uri: uploaded.uri, mime: file.mime };
      stage.part("upload");
    } else video = { uri: link! };
    const text = await watchVideo(key, video);
    stage.part("model");
    if (text.segments.length === 0) {
      stage.end({ outcome: "no_text", model: text.model });
      return Response.json({ error: "no_text" }, { status: 422 });
    }
    // `own: 0`: nothing in a part is the file's own text; all of it was written by the model.
    const passages = text.segments.map((s, i) => ({ n: i + 1, text: segmentText(s), own: 0 }));
    const written = `Video: ${source}\nWritten down by a model (${text.model}); spoken language: ${text.language}.\n\n${passages.map((p) => p.text).join("\n\n")}\n`;
    const fallback = (file?.name ?? "סרטון").replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim().slice(0, 120) || "סרטון";
    const meta = await store.addDoc(
      kbId,
      { name: docTitle(input.given ?? "", fallback), file: source, unit: "clip", mime: "text/plain; charset=utf-8", ext: ".txt", bytes: file?.data.length ?? 0, passages: passages.length, empty: 0, chars: passages.reduce((n, p) => n + p.text.length, 0), origin: input.origin },
      passages,
      Buffer.from(written, "utf8"),
    );
    stage.part("store");
    const last = text.segments.at(-1)!.to;
    stage.end({ outcome: "stored", doc: meta.id, passages: meta.passages, seconds: last, model: text.model, inputTokens: text.tokens?.input ?? null, outputTokens: text.tokens?.output ?? null });
    return Response.json({ doc: meta, video: { seconds: last, segments: passages.length, model: text.model, tokens: text.tokens } });
  } catch (e) {
    if (e instanceof NotFound) {
      stage.end({ outcome: "not_found" });
      return Response.json({ error: "not found" }, { status: 404 });
    }
    stage.fail(e);
    // The provider's own message helps the implementer; it never holds the key.
    return Response.json({ error: "video_failed", ...(e instanceof VideoError ? { detail: e.message.slice(0, 300) } : {}) }, { status: 502 });
  } finally {
    if (held) await deleteVideo(key, held);
  }
}
