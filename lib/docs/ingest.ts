// Turns an uploaded file into numbered passages. A PDF keeps its real page numbers, so a source
// chip can say "page 52"; a presentation keeps its slide numbers. A picture is one page with no
// text of its own: it is read from the picture, like a scanned page. Captions of a video (.srt,
// .vtt) become parts that say which minutes of the video they cover. Everything else is cut into
// parts at paragraph boundaries.
import path from "node:path";
import type { DocMeta, Passage } from "../store/types";

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const PART_CHARS = 1800;
// Limits that keep one bad upload from exhausting the server.
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_BYTES = 25 * 1024 * 1024;
const MAX_PDF_PAGES = 3000;
const MAX_PPTX_BYTES = 150 * 1024 * 1024;
const MAX_SLIDES = 600;
const MAX_SLIDE_XML = 3 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export class UnsupportedFile extends Error {}

type Kind = "pdf" | "docx" | "pptx" | "image" | "captions" | "text" | "html";

const KINDS: Record<string, { kind: Kind; mime: string }> = {
  ".pdf": { kind: "pdf", mime: "application/pdf" },
  ".docx": { kind: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  ".pptx": { kind: "pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
  ".jpg": { kind: "image", mime: "image/jpeg" },
  ".jpeg": { kind: "image", mime: "image/jpeg" },
  ".png": { kind: "image", mime: "image/png" },
  ".webp": { kind: "image", mime: "image/webp" },
  ".srt": { kind: "captions", mime: "text/plain; charset=utf-8" },
  ".vtt": { kind: "captions", mime: "text/vtt; charset=utf-8" },
  ".txt": { kind: "text", mime: "text/plain; charset=utf-8" },
  ".md": { kind: "text", mime: "text/markdown; charset=utf-8" },
  ".csv": { kind: "text", mime: "text/csv; charset=utf-8" },
  ".json": { kind: "text", mime: "application/json; charset=utf-8" },
  ".html": { kind: "html", mime: "text/html; charset=utf-8" },
  ".htm": { kind: "html", mime: "text/html; charset=utf-8" },
};

export const ACCEPTED_EXTENSIONS = Object.keys(KINDS);
export const isPicture = (ext: string) => KINDS[ext]?.kind === "image";

const clean = (text: string) =>
  text
    .replace(/\u0000/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

// Cuts long text into parts of about PART_CHARS, never in the middle of a paragraph when a
// paragraph fits.
export function splitIntoParts(text: string, size = PART_CHARS): string[] {
  const parts: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) parts.push(current.trim());
    current = "";
  };
  for (const paragraph of clean(text).split(/\n{2,}/)) {
    if (current && current.length + paragraph.length + 2 > size) push();
    if (paragraph.length <= size) {
      current += (current ? "\n\n" : "") + paragraph;
      continue;
    }
    // A single huge paragraph (a CSV, a wall of text): cut at line or sentence ends.
    for (const piece of paragraph.split(/(?<=\n)|(?<=[.!?]) /)) {
      if (current.length + piece.length > size) push();
      current += piece;
    }
  }
  push();
  return parts;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article)>|<br\s*\/?>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function pdfPages(data: Buffer): Promise<string[]> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(data));
  if (pdf.numPages > MAX_PDF_PAGES) throw new UnsupportedFile("too many pages");
  const { text } = await extractText(pdf, { mergePages: false });
  return text.map(clean);
}

async function docxText(data: Buffer): Promise<string> {
  const mammoth = await import("mammoth");
  return (await mammoth.extractRawText({ buffer: data })).value;
}

const xmlText = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
const runs = (xml: string) => [...xml.replace(/<a:br[^>]*\/>/g, "<a:t> </a:t>").matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((m) => xmlText(m[1])).join("");
const paragraphs = (xml: string) => xml.split(/<\/a:p>/).map((p) => runs(p).replace(/\s+/g, " ").trim()).filter(Boolean);

// The text of one slide, in the order it is written: paragraphs as lines, a table as one line per row.
export function slideText(xml: string): string {
  const out: string[] = [];
  let rest = xml;
  for (;;) {
    const at = rest.indexOf("<a:tbl>");
    const end = at < 0 ? -1 : rest.indexOf("</a:tbl>", at);
    if (end < 0) break;
    out.push(...paragraphs(rest.slice(0, at)));
    for (const row of rest.slice(at, end).split(/<\/a:tr>/)) {
      const cells = row.split(/<\/a:tc>/).slice(0, -1).map((c) => paragraphs(c).join(" "));
      if (cells.some(Boolean)) out.push(cells.join(" | "));
    }
    rest = rest.slice(end + 8);
  }
  out.push(...paragraphs(rest));
  return out.join("\n");
}

// The slides of a presentation in the order they are shown, each with its speaker notes.
async function pptxSlides(data: Buffer): Promise<string[]> {
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(data);
  const read = async (name: string): Promise<string> => {
    const file = zip.file(name);
    if (!file) return "";
    // A slide is a small file. One that unpacks to megabytes is not a slide.
    const size = (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    if (size > MAX_SLIDE_XML) throw new UnsupportedFile("too large");
    return file.async("string");
  };
  const numbered = Object.keys(zip.files)
    .flatMap((name) => { const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name); return m ? [{ name, n: Number(m[1]) }] : []; })
    .sort((a, b) => a.n - b.n)
    .map((s) => s.name);
  if (numbered.length === 0) throw new UnsupportedFile("no slides");
  if (numbered.length > MAX_SLIDES) throw new UnsupportedFile("too many slides");
  // The order on screen is the presentation's own list, not the files' numbers.
  const rels = new Map([...(await read("ppt/_rels/presentation.xml.rels")).matchAll(/<Relationship\b[^>]*>/g)].map((m) => [/\bId="([^"]+)"/.exec(m[0])?.[1] ?? "", /\bTarget="([^"]+)"/.exec(m[0])?.[1] ?? ""]));
  const listed = [...(await read("ppt/presentation.xml")).matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)].map((m) => `ppt/${(rels.get(m[1]) ?? "").replace(/^\/?(ppt\/)?/, "")}`).filter((name) => numbered.includes(name));
  const order = listed.length === numbered.length ? listed : numbered;
  return Promise.all(
    order.map(async (name) => {
      const text = slideText(await read(name));
      const notesFile = /Target="\.\.\/notesSlides\/([^"]+)"/.exec(await read(name.replace("slides/", "slides/_rels/") + ".rels"))?.[1];
      // The notes page repeats the slide's number as a field of its own: a line of digits is not a note.
      const notes = notesFile ? slideText(await read(`ppt/notesSlides/${notesFile}`)).split("\n").filter((l) => !/^\d+$/.test(l)).join("\n") : "";
      return clean(notes ? `${text}\n\n${notes}` : text);
    }),
  );
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const CUE = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,]\d{1,3}\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,]\d{1,3}/;
const CAPTION_CHARS = 900;
const CAPTION_SECONDS = 90;

// Captions of a video as parts: each says which stretch of the video it covers ("[2:10-3:05]"),
// so an answer can send the technician to the right minute.
export function captionParts(raw: string): string[] {
  const cues: { from: number; to: number; text: string }[] = [];
  for (const block of raw.replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => CUE.test(l));
    if (at < 0) continue;
    const m = CUE.exec(lines[at])!;
    const text = lines.slice(at + 1).join(" ").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    // Rolling captions repeat the line before; once is enough.
    if (text && text !== cues.at(-1)?.text) cues.push({ from: Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), to: Number(m[4] ?? 0) * 3600 + Number(m[5]) * 60 + Number(m[6]), text });
  }
  const parts: string[] = [];
  let open: { from: number; to: number; text: string } | undefined;
  const push = () => { if (open) parts.push(`[${clock(open.from)}-${clock(open.to)}]\n${open.text}`); open = undefined; };
  for (const cue of cues) {
    if (open && (open.text.length + cue.text.length > CAPTION_CHARS || cue.to - open.from > CAPTION_SECONDS)) push();
    open = open ? { from: open.from, to: cue.to, text: `${open.text} ${cue.text}` } : { ...cue };
  }
  push();
  return parts;
}

export type Ingested = { doc: Omit<DocMeta, "id" | "kbId" | "uploadedAt" | "origin">; passages: Passage[] };

export async function ingest(fileName: string, data: Buffer): Promise<Ingested> {
  const ext = path.extname(fileName).toLowerCase();
  const type = KINDS[ext];
  if (!type) throw new UnsupportedFile(ext || fileName);
  if (data.length > MAX_UPLOAD_BYTES) throw new UnsupportedFile("too large");
  if (type.kind === "docx" && data.length > MAX_DOCX_BYTES) throw new UnsupportedFile("too large");
  if ((type.kind === "text" || type.kind === "html" || type.kind === "captions") && data.length > MAX_TEXT_BYTES) throw new UnsupportedFile("too large");
  if (type.kind === "pptx" && data.length > MAX_PPTX_BYTES) throw new UnsupportedFile("too large");
  if (type.kind === "image" && data.length > MAX_IMAGE_BYTES) throw new UnsupportedFile("too large");

  let passages: Passage[];
  let unit: DocMeta["unit"] = "part";
  let total: number;
  if (type.kind === "pdf") {
    unit = "page";
    const pages = await pdfPages(data);
    total = pages.length;
    passages = pages.map((text, i) => ({ n: i + 1, text })).filter((p) => p.text.length > 0);
  } else if (type.kind === "pptx") {
    unit = "slide";
    const slides = await pptxSlides(data);
    total = slides.length;
    passages = slides.map((text, i) => ({ n: i + 1, text })).filter((p) => p.text.length > 0);
  } else if (type.kind === "image") {
    // One page whose text is read from the picture itself (lib/docs/read-pages.ts).
    unit = "page";
    total = 1;
    passages = [];
  } else if (type.kind === "captions") {
    unit = "clip";
    passages = captionParts(data.toString("utf8")).map((text, i) => ({ n: i + 1, text }));
    total = passages.length;
  } else {
    const raw = type.kind === "docx" ? await docxText(data) : data.toString("utf8");
    passages = splitIntoParts(type.kind === "html" ? htmlToText(raw) : raw).map((text, i) => ({ n: i + 1, text }));
    total = passages.length;
  }

  const name = path.basename(fileName, path.extname(fileName)).replace(/[_]+/g, " ").trim().slice(0, 120) || "מסמך";
  return {
    doc: {
      name,
      unit,
      mime: type.mime,
      ext,
      bytes: data.length,
      passages: total,
      empty: total - passages.length,
      chars: passages.reduce((n, p) => n + p.text.length, 0),
    },
    passages,
  };
}
