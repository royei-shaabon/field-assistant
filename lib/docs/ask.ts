// Answers a technician's question from the documents of one knowledge base.
// The model can act only through its tools (lib/docs/agent-tools.ts), and it only
// drafts; the code decides what reaches the technician:
// every step must cite a passage that was really retrieved and quote text that is really in
// it, and an answer on a hazard topic always carries a warning the model cannot remove.
import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import { imageBlock, type AgentMessage, type ModelClient, type SkillContent } from "../llm";
import { HAZARD_TOPICS } from "../safety";
import type { DocMeta } from "../store/types";
import { chatChapters } from "../skills/registry";
import { chatTools, cleanQueries, runSearch } from "./agent-tools";
import type { Embedder } from "./embed";
import { vectorModel } from "./chunk";
import { imageSize, type Size } from "./image-size";
import type { Hit, SearchIndex } from "./search";

export const MAX_TURNS = 5;
export const MAX_STEPS = 6;
// A question may search this many times in total, whatever the model asks for.
const MAX_SEARCHES = 6;
const PASSAGE_CHARS = 6000;
// Pages of the first search that the model also gets as pictures, so it can point at a drawing.
const PAGES_AS_IMAGES = 2;
// Passages of the first search handed to the main model. Fewer passages, faster first step.
const FIRST_PASSAGES = 6;
const MAX_FIGURES = 2;
// Checks suggested from the model's own professional knowledge, shown apart from the manual's steps.
export const MAX_IDEAS = 4;

// "maker": the manufacturer's own warning stands on a page the answer cites. It is what a
// qualified audience is shown, as one quiet line, in place of the topic warnings.
export type HazardTopic = "brakes" | "fuel" | "hot_coolant" | "running_engine" | "other" | "maker";

// Who reads the answers. "general": a warning whenever the question or the answer touches a
// hazard topic. "qualified": trained technicians, who are warned only where the manual itself
// warns. Either way a hazard topic with no verified step is a stop, never an improvised answer.
export type Audience = "qualified" | "general";

// The manufacturer's notice as manuals print it: the word alone, in capitals (or its Hebrew form
// at the start of a line). Extraction often glues the notice's symbol to it ("3WARNING"), so
// anything but a letter may stand before it.
const MAKER_NOTICE = /(?<![A-Za-z])(WARNING|CAUTION|DANGER)(?![A-Za-z])|(^|\n)\s*(אזהרה|זהירות|סכנה)\s*[:!\n]/;
export const hasMakerNotice = (pageText: string) => MAKER_NOTICE.test(pageText);

// The warning an answer with verified steps is shown under.
function answerCaution(audience: Audience, topic: HazardTopic | null, kept: { notice: boolean }[]): HazardTopic | null {
  if (audience === "general") return topic;
  return kept.some((k) => k.notice) ? "maker" : null;
}

export type SourceView = { docId: string; docName: string; origin: DocMeta["origin"]; unit: DocMeta["unit"]; n: number; years?: string; read?: true };
export type Box = { x: number; y: number; w: number; h: number };
// A drawing cut out of a manual page: `box` in thousandths of the page, `aspect` = page width / height.
// A part named in the manual's drawing. `name` is in the technician's language; `printed` is the
// label as the drawing prints it (kept only when the page really carries it); `asked` puts a mark
// on the drawing, for the part the technician is asking about.
export type FigurePart = { name: string; printed?: string; box: Box; asked?: true };
export type DocFigure = { source: SourceView; caption: string; box: Box; aspect: number; parts?: FigurePart[] };
const MAX_PARTS = 6;
const MAX_ASKED = 2;
export type DocMark = { frame: number; step: number; label: string; box: { x: number; y: number; w: number; h: number } };
// A careful second look at one attached picture for one named part: the box in thousandths, or
// null when the part is not there for certain. When it is given, a mark is drawn only where it found the part.
// `passages`: what the manual says where the answer talks about this part (the page of the step the
// mark belongs to), so the look knows the machine and not only the picture.
export type MarkPassage = { source: string; text: string };
export type MarkLook = (frame: number, label: string, english: string, passages?: MarkPassage[]) => Promise<Box | null>;
const MAX_MARKS = 4;

export type Likelihood = "high" | "medium" | "low";
// A place to check that is NOT from the documents: the model's general professional knowledge.
// `minutes` is how long the check takes. Shown apart from the verified steps; on a hazard topic,
// under the same warning as the steps.
export type DocIdea = { text: string; why: string; likelihood: Likelihood; minutes: number };

// What is stored in the conversation and shown. `quote` is the manual's own wording, shown
// when the technician opens a source.
export type DocResult =
  // `caution`: the answer touches a hazard topic and is shown under a warning.
  // `unmarked`: parts the answer wanted to show on the technician's picture and the careful look would
  // not mark. The screen says so in its own words, whatever the steps claim about the picture.
  | { kind: "answer"; title: string; steps: { text: string; quote: string; source: SourceView }[]; marks: DocMark[]; unmarked?: string[]; figures?: DocFigure[]; caution?: HazardTopic; ideas?: DocIdea[] }
  // Nothing in the documents, only suggested checks from general knowledge.
  | { kind: "ideas"; ideas: DocIdea[]; caution?: HazardTopic }
  // `marks`: parts recognised in a picture that came with no question.
  | { kind: "ask"; question: string; options: string[]; marks?: DocMark[] }
  | { kind: "not_found" }
  | { kind: "hazard"; topic: HazardTopic; sources: SourceView[] }
  | { kind: "error" };

// "sequential": the small model writes queries, then everything is embedded and searched.
// "parallel": the technician's question is embedded while the small model writes its queries;
//   the queries are then searched by keywords only. Same sources, less waiting.
// "meaning": no small model at all; the question is searched by meaning alone.
export type FirstSearchMode = "sequential" | "parallel" | "meaning";

export type AskProgress = { stage: "looking" | "searching" | "reading" | "writing" | "checking"; detail?: string };

// The answer while it is still being written: only steps that already passed verification.
export type PartialAnswer = { title: string; steps: { text: string; quote: string; source: SourceView }[]; caution?: HazardTopic };

export type PageShot = { data: string; mediaType: "image/png"; width: number; height: number };

export type AskInput = {
  kbName: string;
  docs: DocMeta[];
  question?: string;
  images: Extract<SkillContent, { type: "image" }>[];
  media?: "photo" | "video";
  // Earlier turns, oldest first.
  history: { said?: string; result: DocResult }[];
  // The conversation so far as plain text, calls included (see conversationSoFar): what was
  // said aloud is part of what this question may refer to.
  earlier?: string;
  // The pictures are the ones the technician sent earlier in this conversation, attached again by the phone.
  again?: boolean;
  // Renders a page of a document as a picture. Absent in tests and for non-PDF documents.
  pageImage?: (hit: Hit) => Promise<PageShot | null>;
  // The careful look that places every mark on an attached picture. Absent in tests: the model's own boxes are used.
  look?: MarkLook;
  // False when this knowledge base answers from its documents only. Default: suggestions allowed.
  ideas?: boolean;
  // Who reads the answers (see Audience). Default: a general audience, warned on every hazard topic.
  audience?: Audience;
  // Search by meaning next to keywords, when configured and the documents have a meaning index.
  embedder?: Embedder | null;
  // How the first search is run when search by meaning is available (see `firstSearch`).
  firstSearch?: FirstSearchMode;
};

type Draft = {
  kind: "answer" | "ask" | "not_found";
  title: string;
  steps: { text: string; ref: string; quote: string }[];
  checks?: DocIdea[];
  question: string;
  options: string[];
  marks: DocMark[];
  // The technician's message tells what solved a fault (the model only classifies; the words kept are the technician's).
  reports_fix?: boolean;
  figures: { ref: string; caption: string; box: Box; parts?: { name: string; printed: string; asked: boolean; box: Box }[] }[];
  hazard: "none" | HazardTopic;
};

const SKILL_DIR = path.resolve("jobs", "ask");
let files: { prompt: string; schema: Record<string, unknown> } | undefined;
// The chat agent's brief: the frame in jobs/ask/prompt.md (who it is, the answer's format) with
// one chapter per skill of the chat agent (skills/<name>/chat.md) in the place of {{skills}}.
export function chatBrief(): string {
  return fs.readFileSync(path.join(/*turbopackIgnore: true*/ SKILL_DIR, "prompt.md"), "utf8").replace("{{skills}}", chatChapters());
}
function skill() {
  files ??= {
    prompt: chatBrief(),
    schema: JSON.parse(fs.readFileSync(path.join(/*turbopackIgnore: true*/ SKILL_DIR, "schema.json"), "utf8")),
  };
  return files;
}

// --- grounding -----------------------------------------------------------------------------

const norm = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");

// True when the quote is really in the passage: as a contiguous run of words, or, to forgive
// PDF line-break noise, with at least 90% of its words found in order.
export function quoteInPassage(quote: string, passage: string): boolean {
  const q = norm(quote);
  const words = q.split(" ").filter(Boolean);
  if (words.length < 3) return false;
  const p = norm(passage);
  if (p.includes(q)) return true;
  const passageWords = p.split(" ");
  let at = 0;
  let found = 0;
  for (const w of words) {
    const i = passageWords.indexOf(w, at);
    if (i >= 0 && i - at < 12) {
      found++;
      at = i + 1;
    }
  }
  return words.length >= 5 && found / words.length >= 0.9;
}

// English wording of the fixed hazard topics, matched against the question and the cited quotes.
// Narrow on purpose: "fuel gauge" or "coolant temperature indicator" is not work on the system.
const HAZARD_EN: { topic: HazardTopic; pattern: RegExp }[] = [
  { topic: "brakes", pattern: /\bbrakes?\b|\babs\b/i },
  { topic: "fuel", pattern: /\bfuel (system|line|hose|pump|filter|injector|tank|leak)|\b(gasoline|petrol)\b/i },
  // An overheating engine is the moment someone opens the cooling system hot.
  { topic: "hot_coolant", pattern: /\bradiator cap\b|\bcoolant\b[^.]*\bhot\b|\bhot\b[^.]*\bcoolant\b|\bhigh coolant temperature\b|\bengine\b[^.]*\boverheat|\boverheat[^.]*\bengine\b/i },
  { topic: "running_engine", pattern: /\bengine (is )?running\b|\bwith the engine (running|on)\b/i },
];
const HEBREW_TOPIC: Record<string, HazardTopic> = { brakes: "brakes", fuel: "fuel", coolant: "hot_coolant", "running-engine": "running_engine" };

// A number on the display is not work on the fuel system: "צריכת דלק" (fuel consumption) and
// "מד הדלק" (the fuel gauge) name read-outs. They are taken out before the Hebrew topics are
// looked for, so resetting a trip meter does not come with a fuel warning.
const READOUTS = /(?:צריכת|תצרוכת|מד|מחוון|חיווי|חיסכון ב)\s*ה?דלק/g;
const withoutReadouts = (text: string) => text.replace(READOUTS, " ");

// The hazard decision is made here, not by the model: the model's flag can only add a warning.
export function hazardTopic(question: string | undefined, draft: Pick<Draft, "hazard" | "steps"> & { checks?: { text: string; why?: string }[] }): HazardTopic | null {
  if (draft.hazard !== "none") return draft.hazard;
  const q = question ?? "";
  // The Hebrew topics are checked on the question and on everything the technician would read.
  const hebrewText = [q, ...draft.steps.map((s) => s.text), ...(draft.checks ?? []).flatMap((c) => [c.text, c.why ?? ""])].join("\n");
  const hebrew = HAZARD_TOPICS.find((t) => t.pattern.test(withoutReadouts(hebrewText)));
  if (hebrew) return HEBREW_TOPIC[hebrew.topic] ?? "other";
  const text = [q, ...draft.steps.map((s) => s.quote)].join("\n");
  return HAZARD_EN.find((t) => t.pattern.test(text))?.topic ?? null;
}

const sourceOf = (h: Omit<Hit, "score">): SourceView => ({ docId: h.docId, docName: h.docName, origin: h.origin, unit: h.unit, n: h.n, ...(h.years ? { years: h.years } : {}) });

// The model gives boxes in the pixels of the picture it was shown. This turns one into
// thousandths of the picture's width and height, which is how boxes are stored and drawn.
export function toThousandths(box: Box, size: Size | null | undefined): Box | null {
  if (!size || !(size.width > 0) || !(size.height > 0)) return null;
  const clamp = (v: number) => Math.max(0, Math.min(1000, Math.round(v)));
  const x = clamp((box.x / size.width) * 1000);
  const y = clamp((box.y / size.height) * 1000);
  return { x, y, w: Math.min(1000 - x, clamp((box.w / size.width) * 1000)), h: Math.min(1000 - y, clamp((box.h / size.height) * 1000)) };
}

export function validDocMarks(marks: DocMark[], frames: number, steps: number): DocMark[] {
  const inRange = (v: number) => Number.isInteger(v) && v >= 0 && v <= 1000;
  return marks
    .filter(({ frame, step, label, box: { x, y, w, h } }) => {
      return (
        Number.isInteger(frame) && frame >= 0 && frame < frames && Number.isInteger(step) && step >= 0 && step < steps &&
        label.trim().length > 0 && [x, y, w, h].every(inRange) && w > 0 && h > 0 && x + w <= 1000 && y + h <= 1000
      );
    })
    .slice(0, 6)
    // Only what a mark is: anything else the model added (the part's English name) stays out of the log.
    .map((m) => ({ frame: m.frame, step: m.step, label: m.label.trim().slice(0, 40), box: m.box }));
}

const inRange = (v: number) => Number.isInteger(v) && v >= 0 && v <= 1000;
// Letters and digits only, lower case: how a label printed in a drawing is looked for in the page's text.
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// The parts of one drawing, checked: a box must be a real box inside the drawing, a printed label
// is kept only when the page's own text carries it, and at most two parts are marked.
export function checkedParts(parts: unknown, figure: Box, size: Size, pageText: string): FigurePart[] {
  if (!Array.isArray(parts)) return [];
  const page = ` ${plain(pageText)} `;
  let asked = 0;
  const out: FigurePart[] = [];
  for (const raw of parts as { name?: unknown; printed?: unknown; asked?: unknown; box?: Box }[]) {
    const name = String(raw?.name ?? "").trim().slice(0, 40);
    const box = raw?.box ? toThousandths(raw.box, size) : null;
    if (!name || !box || box.w < 8 || box.h < 8) continue;
    const inside = box.x + box.w / 2 >= figure.x && box.x + box.w / 2 <= figure.x + figure.w && box.y + box.h / 2 >= figure.y && box.y + box.h / 2 <= figure.y + figure.h;
    if (!inside) continue;
    const printed = String(raw.printed ?? "").trim().slice(0, 60);
    const real = printed && plain(printed) && page.includes(` ${plain(printed)} `) ? printed : "";
    const mark = raw.asked === true && asked < MAX_ASKED;
    // A part that is neither marked nor a label the page really prints has nothing to show.
    if (!mark && !real) continue;
    if (mark) asked++;
    out.push({ name, box, ...(real ? { printed: real } : {}), ...(mark ? { asked: true as const } : {}) });
    if (out.length >= MAX_PARTS) break;
  }
  return out;
}

const validBox = ({ x, y, w, h }: Box) => [x, y, w, h].every(inRange) && w >= 60 && h >= 60 && x + w <= 1000 && y + h <= 1000;

// The order is decided here, not by the model: how likely the cause is, divided by how long the
// check takes. A one-minute check of an unlikely cause comes before a long check of a likely one.
const LIKELIHOOD: Record<Likelihood, number> = { high: 0.6, medium: 0.3, low: 0.1 };
export function rankIdeas(checks: unknown): DocIdea[] {
  if (!Array.isArray(checks)) return [];
  return checks
    .flatMap((c: Partial<DocIdea> | null) => {
      const text = typeof c?.text === "string" ? c.text.trim().slice(0, 300) : "";
      if (!text || !c || !(c.likelihood! in LIKELIHOOD)) return [];
      const minutes = Math.max(1, Math.min(240, Math.round(Number(c.minutes)) || 1));
      return [{ text, why: typeof c.why === "string" ? c.why.trim().slice(0, 300) : "", likelihood: c.likelihood as Likelihood, minutes }];
    })
    .map((idea, i) => ({ idea, i, score: LIKELIHOOD[idea.likelihood] / idea.minutes }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, MAX_IDEAS)
    .map((x) => x.idea);
}

type KeptStep = { text: string; quote: string; source: SourceView; from: number; notice: boolean };

// The numbers a step states that the page it cites does not carry. A value of the machine (a
// torque, a quantity, an interval) comes only from the documents, so a number the page does not
// print is the model's own. Counts and ordinals below ten are left alone ("both sides", "step 2"),
// and a thousand-fold difference is the same number in another unit of the same page ("1.0" in a
// column headed x1,000 km).
function numbersIn(text: string): number[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((raw) => Number(/^\d{1,3}(,\d{3})+$/.test(raw) ? raw.replace(/,/g, "") : raw.replace(/,/g, "."))).filter((n) => Number.isFinite(n));
}
export function unbackedNumbers(text: string, page: string): number[] {
  const printed = new Set(numbersIn(page).flatMap((n) => [n, n * 1000, n / 1000]).map((n) => n.toFixed(4)));
  return numbersIn(text).filter((n) => (n >= 10 || !Number.isInteger(n)) && !printed.has(n.toFixed(4)));
}

// A part number or a code a step states ("15410-MFJ-D02") that the page does not print, compared
// without spaces and hyphens: one wrong character orders the wrong part.
const CODE = /[A-Z0-9]+(?:-[A-Z0-9]+)+/g;
const bare = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]+/g, "");
export function unbackedCodes(text: string, page: string): string[] {
  const printed = bare(page);
  return (text.match(CODE) ?? []).filter((code) => /\d/.test(code) && /[A-Z]/.test(code) && bare(code).length >= 7 && !printed.includes(bare(code)));
}
// Everything a step states as a value of the machine that its page does not carry.
export const unbacked = (text: string, page: string): string[] => [...unbackedNumbers(text, page).map(String), ...unbackedCodes(text, page)];

// A step is kept only when it cites a passage that was retrieved in this turn and quotes text
// that is really in it. With NUMBER_CHECK=drop, also only when every number it states is on that page.
function keepSteps(steps: Draft["steps"], seen: Map<string, Hit>): KeptStep[] {
  const kept: KeptStep[] = [];
  steps.slice(0, MAX_STEPS).forEach((s, from) => {
    const hit = seen.get(String(s.ref ?? "").trim());
    if (hit && typeof s.text === "string" && s.text.trim() && typeof s.quote === "string" && quoteInPassage(s.quote, hit.text)) {
      if (process.env.NUMBER_CHECK === "drop" && unbacked(s.text, hit.text).length) return;
      // A quote that the file's own text does not carry was read from the page's picture by a model.
      const read = hit.own !== undefined && !quoteInPassage(s.quote, hit.text.slice(0, hit.own));
      kept.push({ text: s.text.trim().slice(0, 600), quote: s.quote.trim().slice(0, 400), source: { ...sourceOf(hit), ...(read ? { read: true as const } : {}) }, from, notice: hasMakerNotice(hit.text) });
    }
  });
  return kept;
}

// Turns the model's draft into what may be shown. `seen` holds every passage the skills
// returned in this turn; `shots` the pages the model was shown as pictures.
export function verifyDraft(
  draft: Draft,
  seen: Map<string, Hit>,
  question: string | undefined,
  // The pixel size of each picture the technician attached (null when it could not be read).
  frameSizes: (Size | null)[],
  shots: Map<string, PageShot> = new Map(),
  // False when the knowledge base answers from its documents only.
  allowIdeas = true,
  audience: Audience = "general",
): DocResult {
  if (draft.kind === "ask") {
    const question2 = draft.question.trim();
    const options = draft.options.map((o) => o.trim()).filter(Boolean).slice(0, 4);
    // A picture that came with no question: the parts recognised in it, all under "step" 0.
    const seenParts = validDocMarks(
      (draft.marks ?? []).flatMap((m) => {
        const box = toThousandths(m.box, frameSizes[m.frame]);
        return box ? [{ ...m, box, step: 0 }] : [];
      }),
      frameSizes.length,
      1,
    ).slice(0, MAX_MARKS);
    return question2 ? { kind: "ask", question: question2.slice(0, 300), options, ...(seenParts.length ? { marks: seenParts } : {}) } : { kind: "not_found" };
  }

  const kept = keepSteps(draft.steps, seen);

  // A hazard topic with nothing to show at all: a stop, so nobody improvises.
  const topic = hazardTopic(question, draft);
  // Suggestions from general knowledge. On a hazard topic they are shown under the warning.
  const ideas = allowIdeas ? rankIdeas(draft.checks) : [];
  if (draft.kind === "not_found" || kept.length === 0) {
    // Suggested checks stand under the topic warning for a general audience only.
    if (ideas.length) return { kind: "ideas", ideas, ...(topic && audience === "general" ? { caution: topic } : {}) };
    return topic ? { kind: "hazard", topic, sources: [] } : { kind: "not_found" };
  }

  // Marks point at steps by index; re-point them after dropped steps.
  const index = new Map(kept.map((k, i) => [k.from, i]));
  const marks = validDocMarks(
    draft.marks
      .filter((m) => index.has(m.step))
      .flatMap((m) => {
        const box = toThousandths(m.box, frameSizes[m.frame]);
        return box ? [{ ...m, box, step: index.get(m.step)! }] : [];
      }),
    frameSizes.length,
    kept.length,
  );
  // A drawing is shown only from a page the model really saw, and only from a page the answer cites.
  const cited = new Set(kept.map((k) => `${k.source.docId}:${k.source.n}`));
  const caution = answerCaution(audience, topic, kept);
  const figures: DocFigure[] = (draft.figures ?? [])
    .flatMap((f) => {
      const shot = shots.get(f.ref);
      const box = shot && cited.has(f.ref) && seen.has(f.ref) ? toThousandths(f.box, shot) : null;
      if (!box || !validBox(box)) return [];
      const parts = checkedParts(f.parts, box, shot!, seen.get(f.ref)!.text);
      return [{ source: sourceOf(seen.get(f.ref)!), caption: String(f.caption ?? "").trim().slice(0, 80), box, aspect: shot!.width / shot!.height, ...(parts.length ? { parts } : {}) }];
    })
    .slice(0, MAX_FIGURES);
  return {
    kind: "answer",
    title: draft.title.trim().slice(0, 80),
    steps: kept.map(({ text, quote, source }) => ({ text, quote, source })),
    marks,
    ...(figures.length ? { figures } : {}),
    ...(caution ? { caution } : {}),
    ...(ideas.length ? { ideas } : {}),
  };
}

// --- reading the answer while it is being written -------------------------------------------

const jsonString = (text: string, key: string): string | undefined => {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`));
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]) as string;
  } catch {
    return undefined;
  }
};

// The step objects that are already complete in a partly written answer.
function completeSteps(text: string): Draft["steps"] {
  const start = text.search(/"steps"\s*:\s*\[/);
  if (start < 0) return [];
  const out: Draft["steps"] = [];
  let depth = 0;
  let inString = false;
  let objectStart = -1;
  for (let i = text.indexOf("[", start) + 1; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") {
      if (depth++ === 0) objectStart = i;
    } else if (c === "}") {
      if (--depth === 0) {
        try {
          out.push(JSON.parse(text.slice(objectStart, i + 1)));
        } catch {
          return out;
        }
      }
    } else if (c === "]" && depth === 0) break;
  }
  return out;
}

// What can already be shown from a partly written answer: verified steps only, and the
// warning as soon as anything calls for it.
export function partialAnswer(text: string, seen: Map<string, Hit>, question: string | undefined, audience: Audience = "general"): PartialAnswer | null {
  if (jsonString(text, "kind") !== "answer") return null;
  const title = jsonString(text, "title");
  if (title === undefined) return null;
  const steps = completeSteps(text);
  const kept = keepSteps(steps, seen);
  if (!kept.length) return null;
  const flagged = jsonString(text, "hazard");
  const hazard = flagged && flagged !== "none" ? (flagged as HazardTopic) : "none";
  const topic = answerCaution(audience, hazardTopic(question, { hazard, steps }), kept);
  return { title: title.trim().slice(0, 80), steps: kept.map(({ text: t, quote, source }) => ({ text: t, quote, source })), ...(topic ? { caution: topic } : {}) };
}

// The title of an answer that is being written, once it is whole (the steps have begun after it).
// A title is a heading, never an instruction: no step is shown before it is verified.
export function answerTitle(text: string): string | null {
  if (jsonString(text, "kind") !== "answer" || !/"steps"\s*:\s*\[\s*\{/.test(text)) return null;
  const title = jsonString(text, "title")?.trim().slice(0, 80);
  return title || null;
}

// Every mark on an attached picture is placed by the careful look, not by the model that wrote
// the answer: it looks at the whole picture for that one part, and a part it is not sure of gets
// no mark. The looks run together and are bounded in time; a look that fails is a mark not drawn.
const LOOK_MS = 9000;
const MARK_PASSAGE = 1500;
export async function placedMarks(result: DocResult, draft: Draft, look: MarkLook | undefined, seen?: Map<string, Hit>): Promise<DocResult> {
  if (!look || (result.kind !== "answer" && result.kind !== "ask") || !result.marks?.length) return result;
  // The manual on the part: the passage the mark's own step was written from (the section that
  // matched the question when there is one). A picture with no question has no step, and no passage.
  const about = (step: number): MarkPassage[] => {
    const source = result.kind === "answer" ? result.steps[step]?.source : undefined;
    const hit = source && seen?.get(`${source.docId}:${source.n}`);
    return hit ? [{ source: `${hit.docName}, ${hit.unit} ${hit.n}`, text: (hit.focus ?? hit.text).slice(0, MARK_PASSAGE) }] : [];
  };
  const english = new Map((draft.marks ?? []).map((m) => [`${m.frame}:${String(m.label ?? "").trim().slice(0, 40)}`, String((m as { english?: unknown }).english ?? "")]));
  const wanted = result.marks.slice(0, MAX_MARKS);
  const boxes = await Promise.all(
    wanted.map((m) => Promise.race([look(m.frame, m.label, english.get(`${m.frame}:${m.label}`) ?? "", about(m.step)).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), LOOK_MS))])),
  );
  const marks = wanted.flatMap((m, i) => (boxes[i] ? [{ ...m, box: boxes[i]! }] : []));
  if (result.kind === "ask") {
    const { marks: _dropped, ...rest } = result;
    void _dropped;
    return { ...rest, ...(marks.length ? { marks } : {}) };
  }
  // What was asked to be shown and is not: named, so the technician is not left looking for a mark.
  const drawn = new Set(marks.map((m) => m.label));
  const unmarked = [...new Set(wanted.map((m) => m.label).filter((label) => !drawn.has(label)))];
  return { ...result, marks, ...(unmarked.length ? { unmarked } : {}) };
}

// --- the first search ---------------------------------------------------------------------

const PLAN_SYSTEM = `A field technician asks a question in Hebrew about a machine. Their knowledge base holds the documents listed in the input.
Each document in the input states its language. Write 2 to 4 short keyword search queries in that language (for an English manual, English queries, whatever language the question is in) that would find the passages answering the question: the direct term, a synonym, and where a manual would put it (for example "tire pressure", "specifications tires").
The list says what each document covers. When the technician's word could mean parts that different documents describe (the same everyday word for two components of the machine), write a query in the terms of each of those documents.
When the message is a fault, an alarm or a message on a controller, it names a system of the machine: besides the query for the fault itself, write one for the check of that system in the document that covers it (an oil pressure alarm on a controller: the engine manual's oil level check).
When the question asks for a value (a tightening torque, a resistance, a clearance, a capacity, a part number), one of the queries names the table a manual keeps such values in (specifications, technical data, fasteners and torques, parts list), with the part's name.
When the question asks when or how often something is done, one of the queries names the maintenance or service schedule (the interval table), because intervals are printed there and not in the procedure itself.
If photos are attached, use what they show (an indicator, a part) to choose the terms.
If the question only makes sense with the conversation history, use the history to complete it.
Return an empty list when the message is not a question about the machine or its documents.`;

const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["queries"],
  properties: { queries: { type: "array", items: { type: "string" } } },
};

// A small fast model writes the first queries, so the main model starts with the passages in
// hand and usually answers in one call. Any failure here just means no head start.
async function firstSearch(client: ModelClient, index: SearchIndex, context: string, input: AskInput, timing: AskTiming): Promise<{ queries: string[]; hits: Hit[] } | null> {
  const embedder = input.embedder;
  const byMeaning = Boolean(embedder && input.question && index.hasVectors(vectorModel(embedder.model)));
  const mode: FirstSearchMode = byMeaning ? (input.firstSearch ?? "parallel") : "sequential";
  if (mode === "meaning") {
    const searchStarted = Date.now();
    const hits = await runSearch(index, [], { embedder, also: input.question });
    timing.search = Date.now() - searchStarted;
    return hits.length ? { queries: [input.question!], hits } : null;
  }
  // Asked for now, used after the small model answers. A failure here just means keywords only.
  const alsoVector = mode === "parallel" ? embedder!.embed([input.question!], "query").then((v) => v[0] ?? null, () => null) : undefined;
  let queries: string[];
  const planStarted = Date.now();
  try {
    const reply = await client.complete({ system: PLAN_SYSTEM, content: [...input.images, { type: "text", text: context }], schema: PLAN_SCHEMA, fast: true });
    queries = cleanQueries((JSON.parse(reply.text ?? "{}") as { queries?: unknown }).queries);
    timing.plan = Date.now() - planStarted;
    // No queries: the small model judged that this is not a question about the machine.
    if (!queries.length) return null;
  } catch {
    timing.plan = Date.now() - planStarted;
    // Without the small model there are no keyword queries, but the question itself can still
    // be searched by meaning.
    queries = [];
  }
  // The technician's own words are searched by meaning as well, whatever language they are in.
  const searchStarted = Date.now();
  const hits = await runSearch(index, queries, { embedder, also: input.question, ...(alsoVector ? { alsoVector, embedQueries: false } : {}) });
  timing.search = Date.now() - searchStarted;
  return hits.length || queries.length ? { queries: queries.length ? queries : [input.question ?? ""], hits } : null;
}

// --- the tool loop -------------------------------------------------------------------------

function describeResult(r: DocResult): string {
  if (r.kind === "answer") return `Answered "${r.title}": ${r.steps.map((s) => s.text).join(" / ")}${r.ideas?.length ? ` Also suggested checks (not from the documents): ${r.ideas.map((i) => i.text).join(" / ")}` : ""}`;
  if (r.kind === "ideas") return `Said it is not in the documents, and suggested checks from general knowledge: ${r.ideas.map((i) => i.text).join(" / ")}`;
  if (r.kind === "ask") return `Asked the technician: ${r.question} (options: ${r.options.join(", ")})`;
  if (r.kind === "hazard") return "Stopped: hazard topic with nothing in the documents to show.";
  if (r.kind === "not_found") return "Said it is not in the documents.";
  return "No answer (technical error).";
}

function contextOf(input: AskInput, index: SearchIndex, frameSizes: (Size | null)[]): string {
  const context = {
    knowledge_base: input.kbName,
    // Who reads the answer: the environment's audience (see Audience).
    reader: input.audience === "qualified" ? "service technician" : "general user",
    documents: input.docs.map((d) => ({ name: d.name, language: index.language(d.id), from: d.origin, pages: d.passages, ...(d.about ? { about: d.about } : {}), ...(d.years ? { model_years: d.years } : {}) })),
    attached_pictures: frameSizes.map((s, frame) => ({ frame, pixels: s ? `${s.width} x ${s.height}` : "unknown" })),
    history: input.history.slice(-4).map((h) => ({ technician: h.said ?? "(sent media)", assistant: describeResult(h.result) })),
    ...(input.earlier && /\(in a (voice|video) call\)/.test(input.earlier) ? { said_in_calls_and_chat_so_far: input.earlier } : {}),
    attached: input.images.length
      ? `${input.images.length} ${input.media === "video" ? "video frames" : "photo(s)"}${input.again ? ", sent earlier in this conversation and attached again by the phone (not new)" : ""}`
      : "nothing",
    technician: input.question ?? "(no text, only the attached media)",
    search: input.embedder && index.hasVectors(vectorModel(input.embedder.model)) ? "keywords and meaning" : "keywords",
    suggested_checks: input.ideas === false ? "off: this knowledge base answers from its documents only, return an empty `checks` list" : "allowed",
  };
  return JSON.stringify(context, null, 1);
}

function searchResultText(hits: Hit[]): string {
  if (!hits.length) return "No passages matched. Try different keywords.";
  return hits
    .map((h) => `<passage ref="${h.ref}" document="${h.docName.replace(/["<>]/g, "")}"${h.years ? ` model_years="${h.years}"` : ""} ${h.unit}="${h.n}">\n${h.text.slice(0, PASSAGE_CHARS).replace(/<\/?passage/gi, "")}\n</passage>`)
    .join("\n\n");
}

// Where the time of one answer went, in milliseconds. Measured only; nothing depends on it.
export type AskTiming = {
  // The small model writing the first queries, then the first search itself (with the query embedding).
  plan: number;
  search: number;
  // Rendering the found pages as pictures for the main model.
  images: number;
  // One entry per call to the main model: until its first text, its whole length, and whether it asked for a tool.
  turns: { firstText: number | null; total: number; tool: boolean; usage?: { cached: number; written: number; fresh: number; output: number } }[];
  // Tools the agent asked for during the loop.
  tools: number;
  // From the start until the first verified step was sent to the phone.
  firstStep: number | null;
  // When the answer's title reached the phone: the first thing the technician sees being written.
  firstTitle?: number | null;
  // Steps the model wrote in its final draft. More than were shown means some failed the source check.
  written?: number;
  // Of those, the steps that state a number, and the ones stating a number their page does not print.
  // Placing marks on the technician's own picture: one careful look per part, after the answer is written.
  marks?: number;
  numbered?: number;
  numbersOff?: number;
  total: number;
};

export type AskRun = { result: DocResult; searches: string[][]; errors: string[]; timing: AskTiming; reported?: boolean };

export async function askDocuments(
  client: ModelClient,
  index: SearchIndex,
  input: AskInput,
  progress: (p: AskProgress) => void = () => {},
  // Aborted when the technician's phone disconnects: no more model calls are made.
  signal?: AbortSignal,
  // Called as the answer is written, with the steps verified so far.
  onPartial: (p: PartialAnswer) => void = () => {},
): Promise<AskRun> {
  const { prompt, schema } = skill();
  const tools = chatTools();
  const validate = new Ajv().compile<Draft>(schema);
  const seen = new Map<string, Hit>();
  const shots = new Map<string, PageShot>();
  const searches: string[][] = [];
  const errors: string[] = [];
  const started = Date.now();
  const timing: AskTiming = { plan: 0, search: 0, images: 0, turns: [], tools: 0, firstStep: null, total: 0 };
  const done = (result: DocResult): AskRun => ({ result, searches, errors, timing: { ...timing, total: Date.now() - started } });
  const frameSizes = input.images.map((i) => imageSize(i.data, i.mediaType));
  const context = contextOf(input, index, frameSizes);
  progress({ stage: input.images.length ? "looking" : "searching" });

  const content: AgentMessage["content"] = [...input.images.map(imageBlock)];
  const head = await firstSearch(client, index, context, input, timing);
  let found = "";
  if (head) {
    searches.push(head.queries);
    head.hits = head.hits.slice(0, FIRST_PASSAGES);
    for (const h of head.hits) seen.set(h.ref, h);
    progress({ stage: "searching", detail: head.queries[0] });
    if (head.hits.length) progress({ stage: "reading", detail: `${head.hits[0].docName} · ${head.hits.slice(0, 3).map((h) => h.n).join(", ")}` });
    found = `\n\nA first search was already run for you with the queries ${JSON.stringify(head.queries)}. Its results:\n\n${searchResultText(head.hits)}\n\nAnswer from these passages when they are enough. Search again only if they lack what the answer needs.`;
    // The best pages also go in as pictures, so the answer can show the manual's own drawing.
    if (input.pageImage) {
      const pages = head.hits.filter((h) => h.unit === "page").slice(0, PAGES_AS_IMAGES);
      const imagesStarted = Date.now();
      const rendered = await Promise.all(pages.map((h) => input.pageImage!(h).catch(() => null)));
      timing.images = Date.now() - imagesStarted;
      pages.forEach((h, i) => {
        const shot = rendered[i];
        if (!shot) return;
        shots.set(h.ref, shot);
        content.push({ type: "text", text: `Picture of the page with ref ${h.ref} (${shot.width} x ${shot.height} pixels):` }, imageBlock({ type: "image", mediaType: shot.mediaType, data: shot.data }));
      });
    }
    progress({ stage: "writing" });
  }
  content.push({ type: "text", text: context + found });
  const messages: AgentMessage[] = [{ role: "user", content }];

  const audience: Audience = input.audience ?? "general";
  let shown = 0;
  let titled = false;
  let turnStarted = started;
  let turnFirstText: number | null = null;
  const onText = (snapshot: string) => {
    turnFirstText ??= Date.now() - turnStarted;
    // The title goes out as soon as the model has written it and moved on to the steps: the
    // technician sees the answer begin a second or two before its first step is verified.
    if (!titled && !shown) {
      const title = answerTitle(snapshot);
      if (title) {
        titled = true;
        timing.firstTitle = Date.now() - started;
        // The warning goes with the title: on a hazard topic nothing is shown without it.
        const flagged = jsonString(snapshot, "hazard");
        // (A qualified audience is warned only where the manual warns, which a step will show.)
        const topic = audience === "general" ? hazardTopic(input.question, { hazard: flagged && flagged !== "none" ? (flagged as HazardTopic) : "none", steps: [] }) : null;
        onPartial({ title, steps: [], ...(topic ? { caution: topic } : {}) });
      }
    }
    const partial = partialAnswer(snapshot, seen, input.question, audience);
    if (partial && partial.steps.length > shown) {
      shown = partial.steps.length;
      timing.firstStep ??= Date.now() - started;
      onPartial(partial);
    }
  };

  try {
    let sentBack = false;
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (signal?.aborted) {
        errors.push("client disconnected");
        break;
      }
      turnStarted = Date.now();
      turnFirstText = null;
      const reply = await client.turn({ system: prompt, messages, tools: tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })), schema }, onText);
      timing.turns.push({ firstText: turnFirstText, total: Date.now() - turnStarted, tool: reply.toolCalls.length > 0, ...(reply.usage ? { usage: reply.usage } : {}) });

      if (reply.toolCalls.length) {
        messages.push(reply.assistant);
        const results = [];
        for (const call of reply.toolCalls) {
          // The agent can only use a tool one of its skills gives it. Anything else is refused, and nothing runs.
          const used = tools.find((s) => s.name === call.name);
          if (!used) {
            results.push({ type: "tool_result" as const, tool_use_id: call.id, is_error: true, content: `There is no tool named "${call.name}". Your tools: ${tools.map((s) => s.name).join(", ")}.` });
            continue;
          }
          if (searches.length >= MAX_SEARCHES) {
            results.push({ type: "tool_result" as const, tool_use_id: call.id, content: "Tool limit reached. Answer from the passages you already have." });
            continue;
          }
          const skillStarted = Date.now();
          const outcome = await used.run({ index, seen, embedder: input.embedder }, call.input);
          timing.tools += Date.now() - skillStarted;
          searches.push(cleanQueries((call.input as { queries?: unknown })?.queries));
          progress({ stage: "searching", detail: outcome.label });
          for (const h of outcome.hits) seen.set(h.ref, h);
          if (outcome.hits.length) progress({ stage: "reading", detail: `${outcome.hits[0].docName} · ${outcome.hits.slice(0, 3).map((h) => h.n).join(", ")}` });
          results.push({ type: "tool_result" as const, tool_use_id: call.id, content: outcome.note ?? searchResultText(outcome.hits) });
        }
        // One turn is left: it has to be the answer. Running out of turns while still searching
        // used to end as an error with nothing shown (seen on 2/12 as "too many turns").
        const last = turn === MAX_TURNS - 2;
        messages.push({ role: "user", content: last ? [...results, { type: "text" as const, text: "That was your last search. Write the final answer now from the passages you have: the steps they support, or not_found." }] : results });
        continue;
      }

      if (reply.text === null) {
        errors.push(`no output (stop_reason: ${reply.stopReason})`);
        break;
      }
      progress({ stage: "checking" });
      let draft: unknown;
      try {
        draft = JSON.parse(reply.text);
      } catch {
        errors.push("output is not JSON");
        break;
      }
      if (!validate(draft)) {
        errors.push(`schema: ${new Ajv().errorsText(validate.errors)}`);
        break;
      }
      // "Not in the documents" after reading only the first search's passages, without one search
      // of its own, is too quick: the first queries are a small model's guess. Once, the agent is
      // sent back to search in other words before the technician is told there is nothing. A message
      // that only reports what fixed a fault is not a question, and is not sent back.
      if (draft.kind === "not_found" && draft.reports_fix !== true && !sentBack && seen.size > 0 && searches.length === (head ? 1 : 0)) {
        sentBack = true;
        messages.push(reply.assistant);
        messages.push({ role: "user", content: [{ type: "text", text: "Before you conclude that the documents do not cover this: search once yourself with other terms (a synonym, the name a manual would give the part or the fault, the section a manual would put it in). If that finds nothing that answers, return not_found again." }] });
        continue;
      }
      timing.written = draft.steps.length;
      const stated = draft.steps.flatMap((s) => {
        const hit = seen.get(String(s.ref ?? "").trim());
        return hit && typeof s.text === "string" && numbersIn(s.text).some((n) => n >= 10 || !Number.isInteger(n)) ? [unbacked(s.text, hit.text).length] : [];
      });
      timing.numbered = stated.length;
      timing.numbersOff = stated.filter(Boolean).length;
      const verified = verifyDraft(draft, seen, input.question, frameSizes, shots, input.ideas !== false, audience);
      const marking = Date.now();
      const checked = await placedMarks(verified, draft, input.look, seen);
      timing.marks = Date.now() - marking;
      return { ...done(checked), ...(draft.reports_fix === true && input.question ? { reported: true } : {}) };
    }
    if (!errors.length) errors.push("too many turns");
  } catch (e) {
    const status = (e as { status?: number }).status;
    errors.push(`${status ? `HTTP ${status}: ` : ""}${(e as Error).message}`);
  }
  return done({ kind: "error" });
}
