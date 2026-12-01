// A job summary: what the technician did on one machine in one conversation. The model drafts
// it from the conversation's record; the technician reads it, corrects it and saves it, and only
// what they saved is kept. Summaries of the same machine at the customer (a serial number or a
// place the technician names) are that machine's history, and the outcome numbers of the
// implementer's "work" page are counted from them.
export const SOLVED = ["yes", "no", "unknown"] as const;
export type Solved = (typeof SOLVED)[number];

export type WorkDraft = { checked: string[]; replaced: string[]; open: string[]; solved: Solved };

export type WorkRecord = WorkDraft & {
  id: string;
  at: string;
  kbId: string;
  kbName?: string;
  conversationId?: string;
  // The machine at the customer, as the technician named it, and the key its history is kept under.
  unit?: string;
  unitKey?: string;
  // Which technician, when the environment keeps a list of names.
  who?: string;
};

export const MAX_LINES = 8;
export const MAX_LINE = 200;
export const MAX_UNIT = 60;

const lines = (raw: unknown): string[] =>
  (Array.isArray(raw) ? raw : [])
    .map((l) => (typeof l === "string" ? l.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_LINE) : ""))
    .filter(Boolean)
    .slice(0, MAX_LINES);

// Only the known shape passes, from the model and from the phone alike. Null when it says nothing.
export function cleanWork(raw: unknown): WorkDraft | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  const draft: WorkDraft = { checked: lines(r.checked), replaced: lines(r.replaced), open: lines(r.open), solved: SOLVED.find((s) => s === r.solved) ?? "unknown" };
  return draft.checked.length || draft.replaced.length || draft.open.length || draft.solved !== "unknown" ? draft : null;
}

export const cleanUnit = (raw: unknown): string => (typeof raw === "string" ? raw.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_UNIT) : "");

// "SN 12-345 ", "sn12345" and "SN-12345" are the same machine: letters and digits only, lower case.
export const unitKey = (unit: string): string => unit.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").slice(0, MAX_UNIT);

export type Outcomes = {
  jobs: number;
  solved: Record<Solved, number>;
  // Machines with a name, how many of them were fixed on the first visit (the first summary says
  // solved, and nobody came back within the window), and visits that came back to a machine.
  units: number;
  firstVisitFixed: number;
  repeatVisits: number;
  byTechnician: { who: string; jobs: number; solved: number }[];
};

export const REPEAT_DAYS = 30;

// The outcome numbers, from the saved summaries. Oldest or newest first: the order does not matter.
export function outcomes(records: WorkRecord[], repeatDays = REPEAT_DAYS): Outcomes {
  const out: Outcomes = { jobs: records.length, solved: { yes: 0, no: 0, unknown: 0 }, units: 0, firstVisitFixed: 0, repeatVisits: 0, byTechnician: [] };
  const byUnit = new Map<string, WorkRecord[]>();
  const people = new Map<string, { who: string; jobs: number; solved: number }>();
  for (const r of records) {
    out.solved[r.solved]++;
    if (r.unitKey) byUnit.set(`${r.kbId}/${r.unitKey}`, [...(byUnit.get(`${r.kbId}/${r.unitKey}`) ?? []), r]);
    if (r.who) {
      const p = people.get(r.who) ?? { who: r.who, jobs: 0, solved: 0 };
      p.jobs++;
      if (r.solved === "yes") p.solved++;
      people.set(r.who, p);
    }
  }
  const windowMs = repeatDays * 24 * 60 * 60_000;
  for (const visits of byUnit.values()) {
    visits.sort((a, b) => a.at.localeCompare(b.at));
    out.units++;
    const cameBack = visits.slice(1).filter((v, i) => Date.parse(v.at) - Date.parse(visits[i].at) <= windowMs).length;
    out.repeatVisits += cameBack;
    const second = visits[1];
    if (visits[0].solved === "yes" && !(second && Date.parse(second.at) - Date.parse(visits[0].at) <= windowMs)) out.firstVisitFixed++;
  }
  out.byTechnician = [...people.values()].sort((a, b) => b.jobs - a.jobs);
  return out;
}
