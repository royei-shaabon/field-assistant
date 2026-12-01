// The performance book: every timed stage of work (see `span` in log.ts) is kept, per
// environment and per day, so the implementer can see on a screen where the time goes without
// reading server logs: how many times each stage ran, how long it usually takes and at worst,
// which part inside it is the slow one, and the slowest single runs with their parts.
// Stages are buffered in memory and written every few seconds; a stage is never slowed by it.
// Only numbers and stage names are kept: never a question, an answer or a picture.
import { activity } from "../store";
import { dayOf } from "../store/activity";

// Upper edges of the time buckets, in milliseconds. The last bucket is everything above.
export const PERF_BUCKETS = [500, 1000, 2000, 4000, 8000, 15000];
const SLOWEST = 40;
const FLUSH_MS = 8000;

export type StagePerf = { n: number; failed: number; sumMs: number; maxMs: number; buckets: number[]; parts: Record<string, number> };
export type SlowRun = { at: string; event: string; ms: number; parts: Record<string, number>; kb?: string; note?: string; failed?: true };
export type DayPerf = { date: string; stages: Record<string, StagePerf>; slow: SlowRun[]; starts: string[] };

export const emptyPerf = (date: string): DayPerf => ({ date, stages: {}, slow: [], starts: [] });

// Adds one finished stage to a day. Pure: the same code adds to the day in memory and merges days for the screen.
export function addRun(day: DayPerf, run: SlowRun): void {
  const stage = (day.stages[run.event] ??= { n: 0, failed: 0, sumMs: 0, maxMs: 0, buckets: PERF_BUCKETS.map(() => 0).concat(0), parts: {} });
  stage.n++;
  if (run.failed) stage.failed++;
  stage.sumMs += run.ms;
  stage.maxMs = Math.max(stage.maxMs, run.ms);
  const bucket = PERF_BUCKETS.findIndex((edge) => run.ms < edge);
  stage.buckets[bucket < 0 ? PERF_BUCKETS.length : bucket]++;
  for (const [name, ms] of Object.entries(run.parts)) stage.parts[name] = (stage.parts[name] ?? 0) + ms;
  day.slow.push(run);
  day.slow.sort((a, b) => b.ms - a.ms);
  day.slow.length = Math.min(day.slow.length, SLOWEST);
}

export function mergePerf(days: DayPerf[]): DayPerf {
  const all = emptyPerf(days.map((d) => d.date).sort().at(-1) ?? "");
  for (const d of days) {
    for (const [event, s] of Object.entries(d.stages)) {
      const into = (all.stages[event] ??= { n: 0, failed: 0, sumMs: 0, maxMs: 0, buckets: s.buckets.map(() => 0), parts: {} });
      into.n += s.n;
      into.failed += s.failed;
      into.sumMs += s.sumMs;
      into.maxMs = Math.max(into.maxMs, s.maxMs);
      s.buckets.forEach((count, i) => (into.buckets[i] = (into.buckets[i] ?? 0) + count));
      for (const [name, ms] of Object.entries(s.parts)) into.parts[name] = (into.parts[name] ?? 0) + ms;
    }
    all.slow.push(...d.slow);
    all.starts.push(...d.starts);
  }
  all.slow.sort((a, b) => b.ms - a.ms);
  all.slow.length = Math.min(all.slow.length, SLOWEST);
  all.starts.sort();
  return all;
}

// The time below which most runs finished, read off the buckets (the bucket's upper edge).
export function about(stage: StagePerf, share: number): number {
  let seen = 0;
  for (let i = 0; i < stage.buckets.length; i++) {
    seen += stage.buckets[i];
    if (seen >= stage.n * share) return PERF_BUCKETS[i] ?? stage.maxMs;
  }
  return stage.maxMs;
}

// --- what waits in memory to be written ------------------------------------------------------

// On the process, not in this module: the startup code and each route are built separately, and
// all of them must write to (and read from) the same waiting list.
type Waiting = { runs: Map<string, SlowRun[]>; starts: Map<string, string[]>; timer?: ReturnType<typeof setTimeout> };
const holder = globalThis as { __riddPerf?: Waiting };
const state: Waiting = (holder.__riddPerf ??= { runs: new Map(), starts: new Map() });
const waiting = state.runs;
const starts = state.starts;

const clean = (parts: Record<string, unknown> | undefined): Record<string, number> =>
  Object.fromEntries(Object.entries(parts ?? {}).flatMap(([k, v]) => (typeof v === "number" && Number.isFinite(v) ? [[k.slice(0, 40), Math.round(v)]] : [])));

// Called by every stage when it ends. `fields` are the stage's own log fields: only a few plain ones are kept.
export function notePerf(event: string, ms: number, parts: Record<string, unknown>, fields: Record<string, unknown>, failed = false): void {
  const env = typeof fields.env === "string" && fields.env ? fields.env : "main";
  // A measuring run is counted too, and says so: it is how the numbers are checked.
  const note = [fields.channel, fields.kind, fields.outcome, fields.mode, fields.measuring ? "measuring" : "", fields.cached ? "cached" : ""].filter((v): v is string => typeof v === "string" && v.length > 0).join(" ");
  const run: SlowRun = { at: new Date().toISOString(), event: event.slice(0, 40), ms: Math.round(ms), parts: clean(parts), ...(typeof fields.kb === "string" ? { kb: fields.kb.slice(0, 60) } : {}), ...(note ? { note: note.slice(0, 80) } : {}), ...(failed ? { failed: true as const } : {}) };
  (waiting.get(env) ?? waiting.set(env, []).get(env)!).push(run);
  state.timer ??= setTimeout(() => void flushPerf(), FLUSH_MS);
}

// The server process began: a question that arrives while it starts waits for it, so every start is on record.
export function noteStart(env = "main"): void {
  (starts.get(env) ?? starts.set(env, []).get(env)!).push(new Date().toISOString());
  state.timer ??= setTimeout(() => void flushPerf(), FLUSH_MS);
}

export async function flushPerf(): Promise<void> {
  state.timer = undefined;
  const envs = new Set([...waiting.keys(), ...starts.keys()]);
  for (const env of envs) {
    const runs = waiting.get(env) ?? [];
    const began = starts.get(env) ?? [];
    waiting.delete(env);
    starts.delete(env);
    const byDay = new Map<string, { runs: SlowRun[]; starts: string[] }>();
    for (const r of runs) (byDay.get(r.at.slice(0, 10)) ?? byDay.set(r.at.slice(0, 10), { runs: [], starts: [] }).get(r.at.slice(0, 10))!).runs.push(r);
    for (const s of began) (byDay.get(s.slice(0, 10)) ?? byDay.set(s.slice(0, 10), { runs: [], starts: [] }).get(s.slice(0, 10))!).starts.push(s);
    for (const [date, add] of byDay) {
      await activity(env)
        .perf<DayPerf>(date, (day) => {
          for (const r of add.runs) addRun(day, r);
          day.starts.push(...add.starts);
          day.starts = day.starts.slice(-200);
        })
        .catch(() => {});
    }
  }
}

// What the screen shows: the stored days, with what still waits in memory.
export async function readPerf(env: string, dates: string[]): Promise<DayPerf> {
  const book = activity(env);
  const days = await Promise.all(dates.map((d) => book.perfDay<DayPerf>(d)));
  const live = emptyPerf(dayOf(new Date()));
  for (const r of waiting.get(env) ?? []) addRun(live, r);
  live.starts.push(...(starts.get(env) ?? []));
  return mergePerf([...days, live]);
}
