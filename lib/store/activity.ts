// What happened in an environment: every question and its answer (text only: no pictures, no
// sound), and the day's numbers. This is what the implementer's "conversations" page and the
// dashboard read. Kept per environment:
//   log/<yyyy-mm-dd>/<time>-<id>.json   one question and its answer
//   log/removed/<conversationId>.json   the technician removed that conversation from their list
//   metrics/<yyyy-mm-dd>.json           the day's counters and timings
//   work/<yyyy-mm-dd>/<time>-<id>.json  a job summary the technician saved (lib/work.ts)
//   units/<kbId>/<unitKey>.json         the summaries of one machine at the customer, newest first
import { randomBytes } from "node:crypto";
import type { BlobDriver } from "./types";
import { cleanUnit, cleanWork, unitKey, type WorkRecord } from "../work";

export type Channel = "chat" | "voice" | "video";

export type QaRecord = {
  id: string;
  at: string;
  kbId: string;
  kbName?: string;
  // The conversation on the technician's phone this belongs to.
  conversationId?: string;
  channel: Channel;
  // Which technician asked, when the environment keeps a list of names and the phone picked one.
  who?: string;
  question: string;
  // How it ended: answer, ask, not_found, ideas, hazard, error, or "voice" for a spoken answer
  // (the live model spoke from the passages; the checked answer is a separate record).
  kind: string;
  title?: string;
  steps?: string[];
  ideas?: string[];
  sources?: string[];
  ms?: number;
  firstStepMs?: number;
  // kind "survey": what the technician answered after a call.
  survey?: { solved?: string; improve?: string; again?: string };
  // Filled when read: the technician removed the conversation from their list (soft delete).
  removedAt?: string;
};

export type DayMetrics = {
  date: string;
  questions: number;
  byKind: Record<string, number>;
  byChannel: Record<string, number>;
  // Checked answers: how long they took, and how many took longer than 15 seconds.
  timed: number;
  totalMs: number;
  firstStepMs: number;
  slow: number;
  // The live call's fast search.
  lookups: number;
  lookupMs: number;
  calls: number;
  errors: number;
  helpful: number;
  unhelpful: number;
  // The short survey after a call: was the problem solved, and what should be better.
  surveys?: number;
  solved?: Record<string, number>;
  improve?: Record<string, number>;
  // Careful looks at a picture in a video call.
  looks?: number;
  lookMs?: number;
  lookOutcome?: Record<string, number>;
};

// One line of a call's record. `t`: milliseconds since the call started.
export type CallEvent = { t: number; type: string; name?: string; text?: string; ms?: number };
export type CallTrace = { id: string; at: string; kbId: string; kind: string; conversationId?: string; events: CallEvent[] };

export const emptyDay = (date: string): DayMetrics => ({ date, questions: 0, byKind: {}, byChannel: {}, timed: 0, totalMs: 0, firstStepMs: 0, slow: 0, lookups: 0, lookupMs: 0, calls: 0, errors: 0, helpful: 0, unhelpful: 0 });

export const SLOW_MS = 15_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CONVERSATION = /^[a-z0-9-]{4,40}$/;
const CALL = /^[a-z0-9-]{6,40}$/;
const KB = /^[a-z0-9-]{1,60}$/;
const UNIT_KEPT = 50;
const clip = (text: unknown, max: number) => (typeof text === "string" ? text.slice(0, max) : "");

// A question asked by a measuring script (npm run rag-eval), not by a technician: it is answered
// like any other, but it is not written to the log, not counted, and not shown.
export const isMeasuring = (conversationId?: string) => Boolean(conversationId?.startsWith("eval-"));

export const dayOf = (at: Date) => at.toISOString().slice(0, 10);

export function lastDays(n: number, now = new Date()): string[] {
  return Array.from({ length: n }, (_, i) => dayOf(new Date(now.getTime() - (n - 1 - i) * 86_400_000)));
}

// One writer at a time per file: the service runs as a single instance, so this is enough to
// keep two answers that finish together from losing a count.
const queues = new Map<string, Promise<unknown>>();
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(work, work);
  queues.set(key, next.catch(() => {}));
  return next;
}

export class Activity {
  constructor(
    private driver: BlobDriver,
    // Names the queue: two environments never wait for each other.
    private scope = "",
  ) {}

  async record(entry: Omit<QaRecord, "id" | "at" | "removedAt">, now = new Date()): Promise<QaRecord> {
    const record: QaRecord = {
      ...entry,
      id: `${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`,
      at: now.toISOString(),
      question: clip(entry.question, 600),
      who: entry.who && clip(entry.who, 60),
      title: entry.title && clip(entry.title, 200),
      steps: entry.steps?.slice(0, 12).map((s) => clip(s, 500)),
      ideas: entry.ideas?.slice(0, 6).map((s) => clip(s, 300)),
      sources: entry.sources?.slice(0, 6).map((s) => clip(s, 120)),
      conversationId: entry.conversationId && CONVERSATION.test(entry.conversationId) ? entry.conversationId : undefined,
    };
    await this.driver.write(`log/${dayOf(now)}/${String(now.getTime()).padStart(14, "0")}-${record.id}.json`, Buffer.from(JSON.stringify(record)));
    return record;
  }

  // Soft delete: the conversation stays in the log, marked as removed by the technician.
  async markRemoved(conversationId: string, now = new Date()): Promise<boolean> {
    if (!CONVERSATION.test(conversationId)) return false;
    await this.driver.write(`log/removed/${conversationId}.json`, Buffer.from(JSON.stringify({ at: now.toISOString() })));
    return true;
  }

  // The newest records first, from the given days (newest day first).
  async recent(days: string[], limit = 100): Promise<QaRecord[]> {
    const out: QaRecord[] = [];
    const removed = new Map<string, string>();
    for (const key of await this.driver.list("log/removed")) {
      try {
        removed.set(key.split("/").at(-1)!.replace(/\.json$/, ""), JSON.parse((await this.driver.read(key))!.toString("utf8")).at);
      } catch {
        // A damaged marker is ignored.
      }
    }
    for (const day of [...days].reverse()) {
      if (!DAY.test(day) || out.length >= limit) continue;
      const keys = (await this.driver.list(`log/${day}`)).sort().reverse();
      for (const key of keys) {
        if (out.length >= limit) break;
        try {
          const record = JSON.parse((await this.driver.read(key))!.toString("utf8")) as QaRecord;
          if (isMeasuring(record.conversationId)) continue;
          const gone = record.conversationId && removed.get(record.conversationId);
          out.push(gone ? { ...record, removedAt: gone } : record);
        } catch {
          // A damaged record is skipped.
        }
      }
    }
    return out;
  }

  // The record of one call (what was heard and said, every tool call and its result), kept
  // in pieces as the phone sends them:  trace/<day>/<callId>/<time>.json
  async trace(callId: string, meta: { kbId: string; kind: string; conversationId?: string }, events: CallEvent[], now = new Date()): Promise<boolean> {
    if (!CALL.test(callId) || !events.length) return false;
    const clean = events.slice(0, 200).map((e) => ({ t: Math.max(0, Math.round(Number(e.t) || 0)), type: clip(e.type, 20), ...(e.name ? { name: clip(e.name, 40) } : {}), ...(e.text ? { text: clip(e.text, 1500) } : {}), ...(Number.isFinite(e.ms) ? { ms: Math.round(e.ms!) } : {}) }));
    await this.driver.write(`trace/${dayOf(now)}/${callId}/${String(now.getTime()).padStart(14, "0")}.json`, Buffer.from(JSON.stringify({ at: now.toISOString(), kbId: clip(meta.kbId, 60), kind: clip(meta.kind, 10), conversationId: meta.conversationId && CONVERSATION.test(meta.conversationId) ? meta.conversationId : undefined, events: clean })));
    return true;
  }

  // The calls of the given days, newest first, each with its events in order.
  async calls(days: string[], limit = 20): Promise<CallTrace[]> {
    const out: CallTrace[] = [];
    for (const day of [...days].reverse()) {
      if (!DAY.test(day)) continue;
      const byCall = new Map<string, string[]>();
      for (const key of (await this.driver.list(`trace/${day}`)).sort()) {
        const id = key.split("/").at(-2)!;
        byCall.set(id, [...(byCall.get(id) ?? []), key]);
      }
      const today: CallTrace[] = [];
      for (const [id, keys] of byCall) {
        const call: CallTrace = { id, at: "", kbId: "", kind: "", events: [] };
        for (const key of keys) {
          try {
            const piece = JSON.parse((await this.driver.read(key))!.toString("utf8")) as { at: string; kbId: string; kind: string; conversationId?: string; events: CallEvent[] };
            call.at ||= piece.at;
            call.kbId ||= piece.kbId;
            call.kind ||= piece.kind;
            call.conversationId ??= piece.conversationId;
            call.events.push(...piece.events);
          } catch {
            // A damaged piece is skipped.
          }
        }
        call.events.sort((a, b) => a.t - b.t);
        today.push(call);
      }
      out.push(...today.sort((a, b) => b.at.localeCompare(a.at)));
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  }

  async day(date: string): Promise<DayMetrics> {
    if (!DAY.test(date)) return emptyDay(date);
    try {
      return { ...emptyDay(date), ...JSON.parse((await this.driver.read(`metrics/${date}.json`))!.toString("utf8")) };
    } catch {
      return emptyDay(date);
    }
  }

  days(dates: string[]): Promise<DayMetrics[]> {
    return Promise.all(dates.map((d) => this.day(d)));
  }

  // A job summary the technician read and saved. Null when it says nothing.
  async saveWork(entry: { kbId: string; kbName?: string; conversationId?: string; who?: string; unit?: unknown; work: unknown }, now = new Date()): Promise<WorkRecord | null> {
    const work = cleanWork(entry.work);
    if (!work || !KB.test(entry.kbId)) return null;
    const unit = cleanUnit(entry.unit);
    const key = unitKey(unit);
    const record: WorkRecord = {
      ...work,
      id: `${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`,
      at: now.toISOString(),
      kbId: entry.kbId,
      ...(entry.kbName ? { kbName: clip(entry.kbName, 120) } : {}),
      ...(entry.conversationId && CONVERSATION.test(entry.conversationId) ? { conversationId: entry.conversationId } : {}),
      ...(entry.who ? { who: clip(entry.who, 60) } : {}),
      ...(key ? { unit, unitKey: key } : {}),
    };
    await this.driver.write(`work/${dayOf(now)}/${String(now.getTime()).padStart(14, "0")}-${record.id}.json`, Buffer.from(JSON.stringify(record)));
    if (key) {
      await inTurn(`${this.scope}/units/${entry.kbId}/${key}`, async () => {
        const before = await this.unitWork(entry.kbId, key, UNIT_KEPT);
        await this.driver.write(`units/${entry.kbId}/${key}.json`, Buffer.from(JSON.stringify([record, ...before].slice(0, UNIT_KEPT))));
      });
    }
    return record;
  }

  // The history of one machine at the customer, newest first.
  async unitWork(kbId: string, key: string, limit = 5): Promise<WorkRecord[]> {
    if (!KB.test(kbId) || !key || key !== unitKey(key)) return [];
    try {
      const raw = await this.driver.read(`units/${kbId}/${key}.json`);
      return raw ? (JSON.parse(raw.toString("utf8")) as WorkRecord[]).slice(0, limit) : [];
    } catch {
      return [];
    }
  }

  // Saved summaries of the given days, newest first.
  async work(days: string[], limit = 500): Promise<WorkRecord[]> {
    const out: WorkRecord[] = [];
    for (const day of days.filter((d) => DAY.test(d)).sort().reverse()) {
      const keys = (await this.driver.list(`work/${day}`)).sort().reverse();
      for (const key of keys) {
        if (out.length >= limit) return out;
        try {
          out.push(JSON.parse((await this.driver.read(key))!.toString("utf8")) as WorkRecord);
        } catch {
          // A record that cannot be read is skipped.
        }
      }
    }
    return out;
  }

  // The performance book of one day (lib/server/perf.ts): how long each stage of work took.
  async perfDay<T extends { date: string }>(date: string): Promise<T> {
    const empty = { date, stages: {}, slow: [], starts: [] } as unknown as T;
    try {
      const raw = await this.driver.read(`perf/${date}.json`);
      return raw ? { ...empty, ...(JSON.parse(raw.toString("utf8")) as T) } : empty;
    } catch {
      return empty;
    }
  }

  perf<T extends { date: string }>(date: string, change: (day: T) => void): Promise<void> {
    return inTurn(`${this.scope}/perf/${date}`, async () => {
      const day = await this.perfDay<T>(date);
      change(day);
      await this.driver.write(`perf/${date}.json`, Buffer.from(JSON.stringify(day)));
    });
  }

  // Changes today's numbers. `change` gets the day and edits it in place.
  measure(change: (day: DayMetrics) => void, now = new Date()): Promise<void> {
    const date = dayOf(now);
    return inTurn(`${this.scope}/${date}`, async () => {
      const day = await this.day(date);
      change(day);
      await this.driver.write(`metrics/${date}.json`, Buffer.from(JSON.stringify(day)));
    });
  }
}

export const bump = (map: Record<string, number>, key: string) => {
  map[key] = (map[key] ?? 0) + 1;
};
