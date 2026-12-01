// A video becomes text: what is said in it and what it shows, cut into timed segments, so it can
// be searched and quoted like a manual. The video goes to Google's Gemini API with the key the
// live calls already use (it never leaves the server), a light model watches it at low picture
// resolution (about 100 tokens for a second of video), and the uploaded file is deleted when the
// text is back. A public YouTube link is passed as it is, with nothing uploaded.
import fs from "node:fs";
import path from "node:path";

const API = "https://generativelanguage.googleapis.com";
// The lightest model that takes video. Set GEMINI_VIDEO_MODEL to change it.
export const VIDEO_MODEL = () => process.env.GEMINI_VIDEO_MODEL || "gemini-3.5-flash-lite";
const REVISION = "2026-05-20";

export type VideoSegment = { from: number; to: number; said: string; shown: string };
export type VideoText = { language: string; segments: VideoSegment[]; model: string; tokens?: { input?: number; output?: number } };
export class VideoError extends Error {}

const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };
export const videoMime = (ext: string): string | undefined => VIDEO_TYPES[ext.toLowerCase()];
export const VIDEO_EXTENSIONS = Object.keys(VIDEO_TYPES);

// Only a YouTube watch link is passed on: the model's provider fetches it, so it must not be a
// way to make that provider fetch an arbitrary address.
export function youtubeLink(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:") return null;
    const host = url.hostname.replace(/^(www|m)\./, "");
    const id = host === "youtu.be" ? url.pathname.slice(1) : host === "youtube.com" ? (url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(shorts|embed|live)\/([\w-]+)/.exec(url.pathname)?.[2]) : null;
    return id && /^[\w-]{6,20}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
  } catch {
    return null;
  }
}

let files: { prompt: string; schema: Record<string, unknown> } | undefined;
function job() {
  const dir = path.join(/*turbopackIgnore: true*/ process.cwd(), "jobs", "video");
  return (files ??= { prompt: fs.readFileSync(path.join(dir, "prompt.md"), "utf8"), schema: JSON.parse(fs.readFileSync(path.join(dir, "schema.json"), "utf8")) });
}

const seconds = (stamp: unknown): number => {
  const parts = String(stamp ?? "").trim().split(":").map(Number);
  return parts.length >= 2 && parts.length <= 3 && parts.every((n) => Number.isFinite(n) && n >= 0) ? parts.reduce((total, n) => total * 60 + n, 0) : NaN;
};
const line = (text: unknown, max: number) => (typeof text === "string" ? text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max) : "");

// Only the known shape passes: timed segments in order, each with something said or shown.
export function cleanSegments(raw: unknown): VideoSegment[] {
  const out: VideoSegment[] = [];
  for (const s of Array.isArray(raw) ? raw.slice(0, 600) : []) {
    const from = seconds((s as { from?: unknown })?.from);
    const to = seconds((s as { to?: unknown })?.to);
    const said = line((s as { said?: unknown })?.said, 1500);
    const shown = line((s as { shown?: unknown })?.shown, 800);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || (!said && !shown)) continue;
    if (out.length && from < out.at(-1)!.from) continue;
    out.push({ from, to, said, shown });
  }
  return out;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
// One part of the document for each segment: when it is in the video, what is said, what is shown.
export const segmentText = (s: VideoSegment): string => [`[${clock(s.from)}-${clock(s.to)}]`, s.said && `Said: ${s.said}`, s.shown && `Shown: ${s.shown}`].filter(Boolean).join("\n");

const headers = (key: string) => ({ "x-goog-api-key": key });
const fail = async (what: string, res: Response): Promise<never> => {
  // The provider's message, never the key.
  throw new VideoError(`${what}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
};

// Uploads the video to the provider's file store and waits until it can be watched.
export async function uploadVideo(key: string, data: Buffer, mime: string, budgetMs = 120_000): Promise<{ name: string; uri: string }> {
  const start = await fetch(`${API}/upload/v1beta/files`, {
    method: "POST",
    headers: { ...headers(key), "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start", "X-Goog-Upload-Header-Content-Length": String(data.length), "X-Goog-Upload-Header-Content-Type": mime, "Content-Type": "application/json" },
    body: JSON.stringify({ file: { display_name: "video" } }),
  });
  const target = start.headers.get("x-goog-upload-url");
  if (!start.ok || !target) return fail("upload start", start);
  const sent = await fetch(target, { method: "POST", headers: { "Content-Length": String(data.length), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" }, body: new Uint8Array(data) });
  if (!sent.ok) return fail("upload", sent);
  let file = ((await sent.json()) as { file?: { name?: string; uri?: string; state?: string } }).file;
  const until = Date.now() + budgetMs;
  while (file?.name && file.state !== "ACTIVE") {
    if (file.state === "FAILED") throw new VideoError("the provider could not process the video");
    if (Date.now() > until) throw new VideoError("the provider is still processing the video");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const check = await fetch(`${API}/v1beta/${file.name}`, { headers: headers(key) });
    if (!check.ok) return fail("upload status", check);
    file = (await check.json()) as typeof file;
  }
  if (!file?.name || !file.uri) throw new VideoError("upload gave no file");
  return { name: file.name, uri: file.uri };
}

export async function deleteVideo(key: string, name: string): Promise<void> {
  await fetch(`${API}/v1beta/${name}`, { method: "DELETE", headers: headers(key) }).catch(() => {});
}

type Reply = { output_text?: unknown; steps?: { content?: { text?: unknown }[] }[]; usage?: { total_input_tokens?: number; total_output_tokens?: number } };

// Asks the model to write the video down. `video` is a file the provider holds, or a YouTube link.
export async function watchVideo(key: string, video: { uri: string; mime?: string }): Promise<VideoText> {
  const { prompt, schema } = job();
  const model = VIDEO_MODEL();
  const res = await fetch(`${API}/v1beta/interactions`, {
    method: "POST",
    headers: { ...headers(key), "Content-Type": "application/json", "Api-Revision": REVISION },
    body: JSON.stringify({
      model,
      // The video first, then what to do with it. Low resolution: a tenth of the cost, and a service video's on-screen text is large.
      input: [{ type: "video", uri: video.uri, ...(video.mime ? { mime_type: video.mime } : {}), resolution: "low" }, { type: "text", text: prompt }],
      response_format: { type: "text", mime_type: "application/json", schema },
    }),
  });
  if (!res.ok) return fail("watch", res);
  const reply = (await res.json()) as Reply;
  const text = typeof reply.output_text === "string" ? reply.output_text : (reply.steps ?? []).flatMap((s) => s.content ?? []).map((c) => (typeof c.text === "string" ? c.text : "")).join("");
  let parsed: { language?: unknown; segments?: unknown };
  try {
    parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new VideoError("the model's reply was not readable");
  }
  return { language: line(parsed.language, 30) || "unknown", segments: cleanSegments(parsed.segments), model, tokens: { input: reply.usage?.total_input_tokens, output: reply.usage?.total_output_tokens } };
}
