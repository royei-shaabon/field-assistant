// One uploaded file becomes a document: read into passages, checked against what the knowledge
// base already holds, and stored with the original. Used by the upload in one request and by
// the upload in parts.
import { ingest, isPicture, UnsupportedFile } from "@/lib/docs/ingest";
import { pageImage } from "@/lib/docs/page-image";
import { readPages } from "@/lib/docs/read-pages";
import { AnthropicModelClient } from "@/lib/llm";
import { envStore } from "@/lib/server/env";
import { span } from "@/lib/server/log";
import { docTitle, NotFound } from "@/lib/store";
import { videoMime } from "@/lib/video/gemini";
import { storeVideo } from "./store-video";

let client: AnthropicModelClient | undefined;

export async function storeUpload(input: { envId: string; kbId: string; fileName: string; data: Buffer; origin: "manufacturer" | "customer"; given?: string; parts?: number }): Promise<Response> {
  const { envId, kbId, fileName, data, origin } = input;
  // A video has no text to extract: the provider's model watches it and writes it down.
  const video = videoMime(fileName.slice(fileName.lastIndexOf(".")));
  if (video) return storeVideo({ envId, kbId, origin, given: input.given, file: { name: fileName.slice(0, 200), data, mime: video } });
  const stage = span("upload", { env: envId, kb: kbId, bytes: data.length, chunks: input.parts ?? 1, ext: fileName.slice(fileName.lastIndexOf(".")).toLowerCase().slice(0, 8) });
  stage.part("read");
  try {
    const { doc, passages } = await ingest(fileName, data);
    stage.part("extract");
    // A picture, or a PDF that is all scans, has pages and no text yet: it is read from the pictures.
    if (passages.length === 0 && !(doc.unit === "page" && doc.passages > 0)) {
      stage.end({ outcome: "no_text" });
      return Response.json({ error: "no_text" }, { status: 422 });
    }
    // The same file again would only make search return every page twice.
    const existing = await (await envStore()).listDocs(kbId).catch(() => []);
    stage.part("duplicate_check");
    if (existing.some((d) => (d.file ?? d.name) === doc.name && d.bytes === doc.bytes)) {
      stage.end({ outcome: "duplicate" });
      return Response.json({ error: "duplicate" }, { status: 409 });
    }
    // The manual's name: what the implementer wrote, or the file's name without its ending.
    const name = docTitle(input.given ?? "", doc.name);
    const meta = await (await envStore()).addDoc(kbId, { ...doc, name, file: doc.name, origin }, passages, data);
    stage.part("store");
    // A picture is useless until it is read, and it is one page: read it now rather than leave it waiting.
    if (isPicture(meta.ext)) {
      const store = await envStore();
      client ??= new AnthropicModelClient();
      const read = await readPages(store, client, kbId, meta.id, async (n) => {
        const image = await pageImage(kbId, meta.id, n, store, envId);
        return image && { data: image.png.toString("base64"), mediaType: "image/png" as const };
      }, 25_000).catch(() => null);
      stage.part("read_picture");
      const after = (await store.listDocs(kbId).catch(() => [])).find((d) => d.id === meta.id) ?? meta;
      stage.end({ outcome: "stored", doc: meta.id, passages: meta.passages, picture: read?.read ? "read" : "waiting", chars: after.chars });
      return Response.json({ doc: after });
    }
    stage.end({ outcome: "stored", doc: meta.id, passages: meta.passages, empty: meta.empty, chars: meta.chars });
    return Response.json({ doc: meta });
  } catch (e) {
    if (e instanceof UnsupportedFile || e instanceof NotFound) {
      stage.end({ outcome: e instanceof NotFound ? "not_found" : "unsupported" });
      return e instanceof NotFound ? Response.json({ error: "not found" }, { status: 404 }) : Response.json({ error: "unsupported" }, { status: 415 });
    }
    stage.fail(e);
    return Response.json({ error: "unreadable" }, { status: 422 });
  }
}
