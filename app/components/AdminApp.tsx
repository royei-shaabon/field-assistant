// The implementer's area: set up a knowledge base per customer or machine and load documents
// into it. Technicians never see this screen; they ask against the knowledge base chosen here.
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DocMeta, DocOrigin, KbMeta, Note, Usage } from "@/lib/store/types";
import { T } from "@/lib/ui-text";
import { BRAND } from "@/lib/brand";
import { CheckIcon, CloseIcon, DocIcon, LockIcon, PlusIcon, WarningIcon } from "./icons";
import { Logo } from "./Logo";
import { CallTraces, Conversations, Dashboard, Environments, Gaps, Performance, TryQuestion, Work } from "./AdminDash";
import { envBase } from "@/lib/client/env";
import type { EnvView } from "@/lib/store/envs";
import { SILENCE } from "@/lib/client/voice";

// `indexed` of `sections`: how much of the document can be searched by meaning.
type Doc = DocMeta & { indexed?: number; sections?: number };
type Kb = KbMeta & { docs: Doc[]; usage: Usage };
// `part`: how far a large file has got, while it is still on its way to the server.
type Upload = { id: number; name: string; state: "working" | "done" | "error"; message?: string; part?: { done: number; total: number } };

// One request to the service carries at most 32MB, so a larger file goes up in parts of this
// size and is joined on the server (lib/server/upload-parts.ts).
const PART_BYTES = 8 * 1024 * 1024;

// Sends a large file part by part. A part that fails is tried twice more before giving up.
async function uploadInParts(kbId: string, file: File, name: string, origin: string, onPart: (done: number, total: number) => void): Promise<Response | null> {
  const total = Math.ceil(file.size / PART_BYTES);
  const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  const url = `/api/admin/kbs/${kbId}/docs/parts?id=${id}&total=${total}`;
  for (let index = 0; index < total; index++) {
    onPart(index, total);
    const body = file.slice(index * PART_BYTES, (index + 1) * PART_BYTES);
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3 && !res?.ok; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
      res = await fetch(`${url}&index=${index}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body }).catch(() => null);
      // A refusal (not signed in, too many requests) will not change on a second try.
      if (res && !res.ok && res.status < 500) return res;
    }
    if (!res?.ok) return res;
  }
  onPart(total, total);
  return fetch(`${url}&finish=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileName: file.name, name, origin, bytes: file.size }) }).catch(() => null);
}

const A = T.admin;
// "envs" is the main administrator's only.
const PAGES = ["overview", "envs", "kbs", "conversations", "quality", "work", "performance", "system"] as const;
type Page = (typeof PAGES)[number];
const ACCEPT = ".pdf,.docx,.pptx,.jpg,.jpeg,.png,.webp,.srt,.vtt,.mp4,.m4v,.mov,.webm,.txt,.md,.csv,.json,.html,.htm";

function size(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function Login({ closed, onDone }: { closed: boolean; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const res = await fetch("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) }).catch(() => null);
    setBusy(false);
    if (res?.ok) onDone();
    else setWrong(true);
  };
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-5 px-5">
      <Logo size={40} tagline />
      <h1 className="pt-2 text-2xl font-semibold">{A.login.title}</h1>
      {closed ? (
        <p className="rounded-xl bg-mist px-3.5 py-3 text-[15px] leading-6">{A.login.closed}</p>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-3">
          <label htmlFor="admin-password" className="text-sm font-medium text-graphite">
            {A.login.password}
          </label>
          <input
            id="admin-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => (setPassword(e.target.value), setWrong(false))}
            className="h-12 rounded-[14px] border border-edge bg-paper px-3.5 text-base focus:border-primary"
          />
          {wrong && (
            <p role="alert" className="text-base text-danger-ink">
              {A.login.wrong}
            </p>
          )}
          <button disabled={busy || !password} className="h-12 rounded-[14px] bg-primary text-base font-medium text-white disabled:opacity-40">
            {A.login.submit}
          </button>
        </form>
      )}
    </main>
  );
}

// The suggested name of a manual: the file's name without its ending, as the server would name it.
const titleOf = (fileName: string) => {
  const dot = fileName.lastIndexOf(".");
  return (dot > 0 ? fileName.slice(0, dot) : fileName).replace(/_+/g, " ").trim();
};

function KbForm({ initial, submit, onSubmit, onCancel }: { initial?: { name: string; description: string; ideas?: boolean; starters?: string[] }; submit: string; onSubmit: (v: { name: string; description: string; ideas: boolean; starters?: string[] }) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [ideas, setIdeas] = useState(initial?.ideas !== false);
  const [starters, setStarters] = useState<string[]>([0, 1, 2].map((i) => initial?.starters?.[i] ?? ""));
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        await onSubmit({ name, description, ideas, ...(initial ? { starters } : {}) });
        setBusy(false);
      }}
      className="flex flex-col gap-3 rounded-[18px] border border-rule p-4"
    >
      <label className="flex flex-col gap-1.5 text-sm font-medium text-graphite">
        <span>{A.kbName}</span>
        <input autoFocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={A.kbNamePlaceholder} className="h-11 rounded-xl border border-edge bg-paper px-3 text-base font-normal text-ink focus:border-primary" />
      </label>
      <label className="flex flex-col gap-1.5 text-sm font-medium text-graphite">
        <span>{A.kbDescription}</span>
        <input value={description} maxLength={400} onChange={(e) => setDescription(e.target.value)} className="h-11 rounded-xl border border-edge bg-paper px-3 text-base font-normal text-ink focus:border-primary" />
      </label>
      {initial && (
        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium text-graphite">{A.starters}</legend>
          <p className="pb-1 text-sm text-graphite">{A.startersHint}</p>
          {starters.map((value, i) => (
            <input
              key={i}
              value={value}
              maxLength={60}
              dir="auto"
              aria-label={`${A.starterLabel} ${i + 1}`}
              onChange={(e) => setStarters((now) => now.map((q, j) => (j === i ? e.target.value : q)))}
              className="h-11 rounded-xl border border-edge bg-paper px-3 text-base font-normal text-ink focus:border-primary"
            />
          ))}
        </fieldset>
      )}
      {initial && (
        <label className="flex items-start gap-2.5 text-[15px] text-ink">
          <input type="checkbox" checked={ideas} onChange={(e) => setIdeas(e.target.checked)} className="mt-1 h-5 w-5 shrink-0 accent-primary" />
          <span className="flex flex-col gap-0.5">
            <span className="font-medium">{A.ideasToggle}</span>
            <span className="text-sm text-graphite">{A.ideasToggleHint}</span>
          </span>
        </label>
      )}
      <div className="flex gap-2">
        <button disabled={busy || !name.trim()} className="h-11 rounded-xl bg-primary px-5 text-[15px] font-medium text-white disabled:opacity-40">
          {submit}
        </button>
        <button type="button" onClick={onCancel} className="h-11 rounded-xl px-4 text-[15px] text-graphite active:bg-mist">
          {A.cancel}
        </button>
      </div>
    </form>
  );
}

// How technicians used this knowledge base. "Not found" is the list of documents still missing.
function UsageTiles({ usage }: { usage: Usage }) {
  const tile = (label: string, value: number, tone = "") => (
    <div className="flex flex-col gap-0.5 rounded-[14px] bg-mist px-3.5 py-3">
      <span className={`font-mono text-2xl font-medium ${tone}`}>{value}</span>
      <span className="text-[13px] text-graphite">{label}</span>
    </div>
  );
  return (
    <section className="flex flex-col gap-2.5">
      <h3 className="text-[17px] font-semibold">{A.usage.title}</h3>
      {usage.questions === 0 ? (
        <p className="text-[15px] text-stone">{A.usage.none}</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {tile(A.usage.questions, usage.questions)}
            {tile(A.usage.answer, usage.answer, "text-ok")}
            {tile(A.usage.ask, usage.ask)}
            {tile(A.usage.not_found, usage.not_found + usage.ideas)}
          </div>
          <p className="flex flex-wrap gap-x-5 gap-y-1 text-[15px] text-graphite">
            <span>
              <span>{A.usage.ideas}:</span> <span className="font-mono text-ink">{usage.ideas}</span>
            </span>
            <span>
              <span>{A.usage.hazard}:</span> <span className="font-mono text-ink">{usage.hazard}</span>
            </span>
            <span>
              <span>{A.usage.helpful}:</span> <span className="font-mono text-ok">{usage.helpful}</span>
            </span>
            <span>
              <span>{A.usage.unhelpful}:</span> <span className="font-mono text-ink">{usage.unhelpful}</span>
            </span>
          </p>
          <p className="flex flex-wrap gap-x-3 text-[13px] text-stone">
            {usage.lastAt && (
              <span>
                <span>{A.usage.last}</span> <span className="font-mono">{new Date(usage.lastAt).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}</span>
              </span>
            )}
            {usage.error > 0 && (
              <span className="text-danger-ink">
                <span>{A.usage.error}:</span> <span className="font-mono">{usage.error}</span>
              </span>
            )}
          </p>
        </>
      )}
    </section>
  );
}

type LiveVoices = { enabled: boolean; current: string; language: string; languages: { code: string; name: string }[]; voices: { name: string; label: string; gender: "male" | "female"; style: string }[] };

// The live call's voice: every voice has a Hebrew name, a play button and a choose button.
// The sample is the live model itself, so what is heard here is what a technician hears.
// The names technicians pick from on first entry: who asked, who reported a fix. Not a login.
function TechnicianNames() {
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let stop = false;
    void fetch("/api/admin/technicians")
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => !stop && b && setText((b.technicians as string[]).join("\n")))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, []);
  const save = async () => {
    const res = await fetch("/api/admin/technicians", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ technicians: (text ?? "").split("\n") }) }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { technicians?: string[] } | null;
    if (res?.ok && body?.technicians) {
      setText(body.technicians.join("\n"));
      setSaved(true);
    }
  };
  if (text === null) return null;
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[15px] font-bold">{A.technicians.title}</span>
      <span className="text-[13px] text-stone">{A.technicians.hint}</span>
      <textarea value={text} rows={5} dir="auto" onChange={(e) => (setText(e.target.value), setSaved(false))} className="mt-1 w-80 max-w-full rounded-[8px] border border-edge bg-paper px-2.5 py-2 text-[15px] focus:border-primary" />
      <span className="flex items-center gap-3">
        <button type="button" onClick={() => void save()} className="h-11 rounded-xl border border-edge px-4 text-[15px] font-medium text-primary">
          {A.technicians.save}
        </button>
        <span role="status" className="text-[13px] text-graphite">{saved ? A.technicians.saved : ""}</span>
      </span>
    </label>
  );
}

// Who the answers are for, which decides how much the assistant warns.
function AudiencePicker() {
  const [audience, setAudience] = useState<"qualified" | "general" | null>(null);
  useEffect(() => {
    let stop = false;
    void fetch("/api/admin/audience")
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => !stop && b && setAudience(b.audience))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, []);
  const choose = async (next: "qualified" | "general") => {
    const res = await fetch("/api/admin/audience", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ audience: next }) }).catch(() => null);
    if (res?.ok) setAudience(next);
  };
  if (!audience) return null;
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[15px] font-bold">{A.audience.title}</span>
      <span className="text-[13px] text-stone">{A.audience.hint}</span>
      <select value={audience} onChange={(e) => void choose(e.target.value === "general" ? "general" : "qualified")} className="mt-1 h-11 w-80 max-w-full rounded-[8px] border border-edge bg-paper px-2.5 text-[15px]">
        <option value="qualified">{A.audience.qualified}</option>
        <option value="general">{A.audience.general}</option>
      </select>
    </label>
  );
}

function LiveVoicePicker() {
  const [list, setList] = useState<LiveVoices | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void fetch("/api/admin/voice/live")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => alive && setList(data as LiveVoices | null))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const play = async (voice: string) => {
    // Created and started inside the tap: a phone refuses a sound that starts after a network wait.
    const audio = new Audio(SILENCE);
    void audio.play().catch(() => {});
    setBusy(voice);
    setProblem(null);
    const res = await fetch("/api/admin/voice/live", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ voice, text: A.liveVoice.sample }) }).catch(() => null);
    if (res?.ok) {
      const url = URL.createObjectURL(await res.blob());
      audio.onended = () => URL.revokeObjectURL(url);
      audio.src = url;
      await audio.play().catch((e: Error) => setProblem(`${A.liveVoice.failed} ${e.name}`));
    } else {
      const body = (await res?.json().catch(() => null)) as { detail?: string } | null;
      setProblem(body?.detail ? `${A.liveVoice.failed} ${body.detail}` : A.liveVoice.failed);
    }
    setBusy(null);
  };
  const choose = async (voice: string) => {
    const res = await fetch("/api/admin/voice/live", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ voice }) }).catch(() => null);
    if (res?.ok) setList((l) => l && { ...l, current: voice });
    else setProblem(A.errors.generic);
  };
  const setLanguage = async (language: string) => {
    const res = await fetch("/api/admin/voice/live", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ language }) }).catch(() => null);
    if (res?.ok) setList((l) => l && { ...l, language });
    else setProblem(A.errors.generic);
  };
  if (!list) return null;
  return (
    <section className="flex flex-col gap-3">
      <label className="flex flex-col gap-1.5 rounded-[10px] border border-rule bg-paper px-4 py-3">
        <span className="text-[15px] font-bold">{A.liveVoice.language}</span>
        <span className="text-[13px] text-stone">{A.liveVoice.languageHint}</span>
        <select value={list.language} onChange={(e) => void setLanguage(e.target.value)} className="mt-1 h-11 w-56 rounded-[8px] border border-edge bg-paper px-2.5 text-[15px]">
          {list.languages.map((l) => (
            <option key={l.code} value={l.code}>
              {l.name}
            </option>
          ))}
        </select>
      </label>
      <div>
        <h2 className="text-[17px] font-bold">{A.liveVoice.title}</h2>
        <p className="text-[14px] text-stone">{list.enabled ? A.liveVoice.lead : A.liveVoice.off}</p>
      </div>
      {busy && (
        <p role="status" className="text-[14px] text-graphite">
          {A.liveVoice.preparing}
        </p>
      )}
      {problem && (
        <p role="alert" dir="auto" className="text-[14px] text-danger-ink">
          {problem}
        </p>
      )}
      <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {list.voices.map((v) => {
          const on = v.name === list.current;
          return (
            <li key={v.name} className={`flex items-center gap-3 rounded-[10px] border bg-paper px-3.5 py-3 ${on ? "border-primary shadow-[0_0_0_1px_var(--color-primary)]" : "border-rule"}`}>
              <div className="min-w-0 flex-1">
                <p className="text-[16px] font-semibold">{v.label}</p>
                <p className="text-[13px] text-stone">
                  <span>{A.liveVoice[v.gender]}</span> · <span>{v.style}</span>
                </p>
              </div>
              <button onClick={() => play(v.name)} disabled={!list.enabled || busy !== null} className="h-10 rounded-[8px] border border-edge px-3 text-[14px] font-medium hover:bg-mist disabled:opacity-40">
                {A.liveVoice.play}
              </button>
              {on ? (
                <span className="flex h-10 items-center gap-1 px-1 text-[14px] font-medium text-ok">
                  <CheckIcon className="h-4 w-4" />
                  {A.liveVoice.chosen}
                </span>
              ) : (
                <button onClick={() => choose(v.name)} className="h-10 rounded-[8px] bg-primary px-3 text-[14px] font-medium text-white hover:bg-primary-strong">
                  {A.liveVoice.choose}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

type VoiceList = { enabled: boolean; current: string; voices: { name: string; gender: string; provider: string }[]; error?: string };
const PROVIDER: Record<string, string> = { gemini: "Google Gemini", google: "Google", azure: "Microsoft", eleven: "ElevenLabs" };

// The implementer listens to the Hebrew voices the account offers and picks the one the
// assistant speaks with in a call.
function VoicePicker() {
  const [list, setList] = useState<VoiceList | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // What the "play" buttons say. Editable, so any sentence that sounds wrong can be tried.
  const [text, setText] = useState<string>(A.voice.sample);
  const load = async () => {
    setBusy("load");
    const res = await fetch("/api/admin/voice").catch(() => null);
    setList(res?.ok ? ((await res.json()) as VoiceList) : { enabled: true, current: "", voices: [], error: A.errors.generic });
    setBusy(null);
  };
  const [heardIn, setHeardIn] = useState<string | null>(null);
  const play = async (voice: string) => {
    // Created and started inside the tap: a phone (an iPhone above all) refuses to play a sound
    // that only starts after the network wait.
    const audio = new Audio(SILENCE);
    void audio.play().catch(() => {});
    setBusy(voice);
    setProblem(null);
    setHeardIn(null);
    const res = await fetch("/api/voice/speak", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, voice }) }).catch(() => null);
    if (res?.ok) {
      const url = URL.createObjectURL(await res.blob());
      const ms = Number(res.headers.get("X-Voice-Ms"));
      setHeardIn(ms > 0 ? `${voice.replace(/^[a-z]+:/, "")} · ${(ms / 1000).toFixed(1)}s` : null);
      audio.onended = () => URL.revokeObjectURL(url);
      audio.src = url;
      await audio.play().catch((e: Error) => setProblem(`${A.voice.failed} ${e.name}`));
    } else {
      const body = (await res?.json().catch(() => null)) as { detail?: string } | null;
      setProblem(body?.detail ? `${A.voice.failed} ${body.detail}` : A.voice.failed);
    }
    setBusy(null);
  };
  const choose = async (voice: string) => {
    setBusy(voice);
    const res = await fetch("/api/admin/voice", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ voice }) }).catch(() => null);
    if (res?.ok) setList((l) => l && { ...l, current: voice });
    setBusy(null);
  };
  return (
    <section className="flex flex-col gap-2.5">
      <h4 className="text-[15px] font-semibold">{A.voice.title}</h4>
      {!list ? (
        <button onClick={load} disabled={busy !== null} className="h-10 self-start rounded-xl border border-rule px-4 text-[15px] font-medium active:bg-mist disabled:opacity-50">
          {A.voice.load}
        </button>
      ) : !list.enabled ? (
        <p className="text-[15px] text-graphite">{A.voice.off}</p>
      ) : (
        <>
          <p className="text-[15px] text-graphite">{A.voice.lead}</p>
          <label className="flex flex-col gap-1.5 text-sm font-medium text-graphite">
            <span>{A.voice.text}</span>
            <textarea value={text} maxLength={600} rows={2} onChange={(e) => setText(e.target.value)} className="rounded-xl border border-edge bg-paper px-3 py-2 text-base font-normal text-ink focus:border-primary" />
          </label>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => setText(A.voice.sample)} className="h-9 rounded-lg border border-edge px-3 text-sm font-medium">
              {A.voice.plain}
            </button>
            <button onClick={() => setText(A.voice.samplePointed)} className="h-9 rounded-lg border border-edge px-3 text-sm font-medium">
              {A.voice.pointed}
            </button>
          </div>
          {list.error && (
            <p role="alert" dir="ltr" className="break-words text-start font-mono text-xs text-danger-ink">
              {list.error}
            </p>
          )}
          {list.voices.length === 0 && !list.error && <p className="text-[15px] text-stone">{A.voice.none}</p>}
          <ul className="flex flex-col divide-y divide-rule-soft rounded-[14px] border border-rule">
            {list.voices.map((v) =>
              v.provider.endsWith("-error") ? (
                <li key={v.provider} role="alert" className="px-3 py-2 text-sm text-danger-ink">
                  <span className="font-medium">{PROVIDER[v.provider.replace("-error", "")] ?? v.provider}:</span>{" "}
                  <span dir="ltr" className="break-words font-mono text-xs">
                    {v.gender}
                  </span>
                </li>
              ) : (
              <li key={v.name} className="flex items-center gap-2 px-3 py-2">
                <span className="w-24 shrink-0 text-sm text-graphite">{PROVIDER[v.provider] ?? v.provider}</span>
                <span dir="ltr" className="min-w-0 flex-1 truncate text-start font-mono text-sm" title={v.gender}>
                  {v.provider === "eleven" ? v.gender : v.name.replace(/^[a-z]+:/, "")}
                </span>
                {list.current === v.name && <span className="text-sm font-medium text-ok">{A.voice.chosen}</span>}
                <button onClick={() => play(v.name)} disabled={busy !== null || !text.trim()} className="h-9 rounded-lg border border-edge px-3 text-sm font-medium disabled:opacity-50">
                  {A.voice.play}
                </button>
                {list.current !== v.name && (
                  <button onClick={() => choose(v.name)} disabled={busy !== null} className="h-9 rounded-lg bg-primary px-3 text-sm font-medium text-white disabled:opacity-50">
                    {A.voice.choose}
                  </button>
                )}
              </li>
              ),
            )}
          </ul>
          {busy && busy !== "load" && (
            <p role="status" className="text-sm text-graphite">
              {A.voice.preparing}
            </p>
          )}
          {heardIn && !busy && (
            <p role="status" dir="ltr" className="text-start font-mono text-xs text-stone">
              {heardIn}
            </p>
          )}
          {problem && (
            <p role="alert" dir="auto" className="break-words text-sm text-danger-ink">
              {problem}
            </p>
          )}
        </>
      )}
    </section>
  );
}

type DiagnoseCheck = { name: "key_and_model" | "question_answering" | "fast_search" | "embeddings" | "live_call"; ok: boolean; ms: number; detail?: string };

// Asks the server to try the model: first the key, then one full question on a sample page.
// On failure the provider's own message is shown, so the implementer knows what to fix.
function Diagnose() {
  const [busy, setBusy] = useState(false);
  const [checks, setChecks] = useState<DiagnoseCheck[] | null>(null);
  const run = async () => {
    setBusy(true);
    const res = await fetch("/api/admin/diagnose", { method: "POST" }).catch(() => null);
    const data = res?.ok ? ((await res.json()) as { checks: DiagnoseCheck[] }) : null;
    setChecks(data?.checks ?? [{ name: "key_and_model", ok: false, ms: 0, detail: A.errors.generic }]);
    setBusy(false);
  };
  return (
    <section className="flex flex-col gap-2.5">
      <button onClick={run} disabled={busy} className="h-10 self-start rounded-xl border border-rule px-4 text-[15px] font-medium active:bg-mist disabled:opacity-50">
        {busy ? A.diagnose.running : A.diagnose.run}
      </button>
      {checks && (
        <ul aria-live="polite" className="flex flex-col gap-1.5">
          {checks.map((c) => (
            <li key={c.name} className="flex flex-col gap-0.5 rounded-xl bg-mist px-3.5 py-2.5 text-sm">
              <span className="flex items-center gap-2">
                {c.ok ? <CheckIcon className="h-4 w-4 text-ok" /> : <WarningIcon className="h-4 w-4 text-danger" />}
                <span className="font-medium">{A.diagnose[c.name]}</span>
                <span className={c.ok ? "text-ok" : "text-danger-ink"}>{c.ok ? A.diagnose.ok : A.diagnose.failed}</span>
                <span className="font-mono text-xs text-stone">{(c.ms / 1000).toFixed(1)}s</span>
              </span>
              {c.detail && (
                <span dir="ltr" className="break-words text-start font-mono text-xs text-graphite">
                  {c.detail}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// What a document is and when the assistant should lean on it, with the model years it covers.
// The model writes a draft; nothing is saved until the implementer reads it and presses "save".
function DocAbout({ kbId, doc, suggest, onSaved }: { kbId: string; doc: Doc; suggest: boolean; onSaved: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [about, setAbout] = useState(doc.about ?? "");
  const [years, setYears] = useState(doc.years ?? "");
  const [busy, setBusy] = useState<"draft" | "save" | null>(null);
  const [note, setNote] = useState<"drafted" | "failed" | null>(null);

  const draft = useCallback(async () => {
    setOpen(true);
    setBusy("draft");
    setNote(null);
    const res = await fetch(`/api/admin/kbs/${kbId}/docs/${doc.id}/about`, { method: "POST" }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { draft?: { about: string; years: string } } | null;
    if (res?.ok && body?.draft) {
      setAbout(body.draft.about);
      setYears(body.draft.years);
      setNote("drafted");
    } else setNote("failed");
    setBusy(null);
  }, [kbId, doc.id]);

  // A document that has just been uploaded gets its draft without being asked.
  useEffect(() => {
    if (!suggest || doc.about) return;
    const t = setTimeout(() => void draft(), 0);
    return () => clearTimeout(t);
  }, [suggest, doc.about, draft]);

  const save = async () => {
    setBusy("save");
    const res = await fetch(`/api/admin/kbs/${kbId}/docs/${doc.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ about, years }) }).catch(() => null);
    setBusy(null);
    if (!res?.ok) return setNote("failed");
    setOpen(false);
    setNote(null);
    await onSaved();
  };

  if (!open) {
    return (
      <p className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] text-graphite">
        {doc.years && (
          <span className="rounded bg-mist px-1.5">
            <span>{A.about.yearsShort}</span> <span className="font-mono">{doc.years}</span>
          </span>
        )}
        <span dir="auto" className="min-w-0">{doc.about || A.about.none}</span>
        <button onClick={() => (doc.about ? setOpen(true) : void draft())} className="rounded-lg border border-edge px-2.5 py-1 text-[13px] font-medium text-primary">
          {doc.about ? A.about.edit : A.about.suggest}
        </button>
      </p>
    );
  }
  return (
    <div className="mt-2 flex flex-col gap-2 rounded-xl border border-edge bg-mist/60 p-3">
      <label className="flex flex-col gap-1 text-[13px] font-medium text-graphite">
        <span>{A.about.label}</span>
        <textarea value={about} maxLength={400} rows={3} disabled={busy === "draft"} onChange={(e) => setAbout(e.target.value)} className="rounded-xl border border-edge bg-paper px-3 py-2 text-[15px] font-normal text-ink focus:border-primary" />
      </label>
      <label className="flex flex-col gap-1 text-[13px] font-medium text-graphite">
        <span>{A.about.years}</span>
        <input value={years} maxLength={40} dir="ltr" disabled={busy === "draft"} onChange={(e) => setYears(e.target.value)} placeholder="2017-2018" className="h-11 w-44 rounded-xl border border-edge bg-paper px-3 text-start font-mono text-[15px] font-normal text-ink focus:border-primary" />
      </label>
      <p role="status" className="text-[13px] text-graphite">{busy === "draft" ? A.about.drafting : note === "drafted" ? A.about.drafted : ""}</p>
      {note === "failed" && (
        <p role="alert" className="text-[13px] text-danger-ink">
          {A.about.failed}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button onClick={save} disabled={Boolean(busy)} className="h-11 rounded-xl bg-primary px-4 text-[15px] font-medium text-white disabled:opacity-40">
          {A.about.save}
        </button>
        <button onClick={() => void draft()} disabled={Boolean(busy)} className="h-11 rounded-xl border border-edge px-4 text-[15px] font-medium text-primary disabled:opacity-40">
          {A.about.again}
        </button>
        <button onClick={() => setOpen(false)} disabled={Boolean(busy)} className="h-11 rounded-xl px-4 text-[15px] text-graphite disabled:opacity-40">
          {A.cancel}
        </button>
      </div>
    </div>
  );
}

// Pages that text extraction could not read (scanned pages, tables of symbols): the implementer
// starts the reading, the main model reads each page from its picture, and the screen asks
// again until none is left. Then the meaning index is built for what was added.
function DocRead({ kbId, doc, onDone }: { kbId: string; doc: Doc; onDone: () => Promise<void> }) {
  const [waiting, setWaiting] = useState<{ empty: number; tables: number; read: number } | null>(null);
  const [state, setState] = useState<{ left: number } | "failed" | null>(null);
  const url = `/api/admin/kbs/${kbId}/docs/${doc.id}/read`;

  useEffect(() => {
    if (doc.unit !== "page") return;
    let stop = false;
    void fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((w) => !stop && setWaiting(w))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [url, doc.unit, doc.pictured?.length]);

  const run = async () => {
    let left = (waiting?.empty ?? 0) + (waiting?.tables ?? 0);
    setState({ left });
    for (let misses = 0; left > 0 && misses < 2; ) {
      const res = await fetch(url, { method: "POST" }).catch(() => null);
      const body = (await res?.json().catch(() => null)) as { read?: number; left?: number } | null;
      if (!res?.ok || !body) return setState("failed");
      if (!body.read) misses++;
      left = body.left ?? 0;
      setState({ left });
    }
    setState(null);
    await onDone();
  };

  const total = (waiting?.empty ?? 0) + (waiting?.tables ?? 0);
  if (!waiting || (!total && !waiting.read)) return null;
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-graphite">
      {waiting.read > 0 && (
        <span>
          <span>{A.read.done}</span> <span className="font-mono">{waiting.read}</span>
        </span>
      )}
      {state && state !== "failed" ? (
        <span role="status">
          <span>{A.read.working}</span> <span className="font-mono">{state.left}</span>
        </span>
      ) : total > 0 ? (
        <>
          <span>{A.read.waiting(waiting.empty, waiting.tables)}</span>
          <button onClick={() => void run()} className="rounded-lg border border-edge px-2.5 py-1 text-[13px] font-medium text-primary">
            {A.read.start}
          </button>
        </>
      ) : null}
      {state === "failed" && (
        <span role="alert" className="text-danger-ink">
          {A.read.failed}
        </span>
      )}
    </p>
  );
}

// What the team learned in the field. A technician's note (or one found in an imported chat)
// waits here until the implementer reads it; only an approved note is searched and quoted.
function TeamNotes({ kbId, onChanged }: { kbId: string; onChanged: () => Promise<void> }) {
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [text, setText] = useState("");
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const url = `/api/admin/kbs/${kbId}/notes`;

  const load = useCallback(async () => {
    const res = await fetch(url).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { notes?: Note[] } | null;
    if (body?.notes) setNotes(body.notes);
  }, [url]);
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);

  const call = async (method: "POST" | "PATCH", body: object) => {
    setBusy(true);
    setFailed(false);
    const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    if (!res?.ok) return setFailed(true);
    await load();
    await onChanged();
  };

  // A chat exported from a group: the server removes names and numbers, a model picks out
  // faults with their fixes, and each one lands here as a waiting note.
  const importChat = async (file: File) => {
    setImporting(A.notes.importing);
    setFailed(false);
    const { readChatExport } = await import("@/lib/client/chat-export");
    const exported = await readChatExport(file).catch(() => null);
    if (!exported?.chat.trim()) {
      setImporting(null);
      return setFailed(true);
    }
    const res = await fetch(`${url}/import`, exported.pictures.length ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(exported) } : { method: "POST", headers: { "Content-Type": "text/plain; charset=utf-8" }, body: exported.chat }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { added?: number; messages?: number; pictures?: number } | null;
    setImporting(res?.ok && body ? A.notes.imported(body.added ?? 0, body.messages ?? 0, body.pictures ?? 0) : null);
    if (!res?.ok) setFailed(true);
    await load();
  };

  const pending = (notes ?? []).filter((n) => n.status === "pending");
  const approved = (notes ?? []).filter((n) => n.status === "approved");
  return (
    <section aria-labelledby="notes-title" className="flex flex-col gap-3">
      <div>
        <h3 id="notes-title" className="text-lg font-bold tracking-[-0.01em]">
          {A.notes.title}
        </h3>
        <p className="text-[14px] text-graphite">{A.notes.lead}</p>
      </div>

      {pending.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={A.notes.waiting}>
          {pending.map((n) => (
            <li key={n.id} className="flex flex-col gap-2 rounded-xl border border-edge bg-paper p-3">
              <p className="text-[13px] text-graphite">
                <span className={n.f !== undefined && !n.held ? "font-medium text-warn" : ""}>{n.f !== undefined && !n.held ? A.notes.shownNow : n.held ? A.notes.heldNow : A.notes.waiting}</span> · <span>{A.notes.from[n.from]}</span> · <span className="font-mono">{n.createdAt.slice(0, 10)}</span>
                {n.by && (
                  <>
                    {" "}
                    · <span>{A.technicians.by}</span> <bdi>{n.by}</bdi>
                  </>
                )}
              </p>
              <textarea dir="auto" aria-label={A.notes.text} value={edits[n.id] ?? n.text} maxLength={1200} rows={3} onChange={(e) => setEdits((now) => ({ ...now, [n.id]: e.target.value }))} className="rounded-xl border border-edge bg-white px-3 py-2 text-[15px] text-ink focus:border-primary" />
              <div className="flex flex-wrap gap-2">
                <button disabled={busy} onClick={() => void call("PATCH", { id: n.id, status: "approved", text: edits[n.id] ?? n.text })} className="h-11 rounded-xl bg-primary px-4 text-[15px] font-medium text-white disabled:opacity-40">
                  {A.notes.approve}
                </button>
                <button disabled={busy} onClick={() => void call("PATCH", { id: n.id, status: "rejected" })} className="h-11 rounded-xl border border-edge px-4 text-[15px] text-graphite disabled:opacity-40">
                  {A.notes.reject}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {notes && pending.length === 0 && <p className="text-[14px] text-stone">{A.notes.noneWaiting}</p>}

      {approved.length > 0 && (
        <details className="rounded-xl border border-edge bg-paper px-3 py-2">
          <summary className="cursor-pointer text-[15px] font-medium">
            <span>{A.notes.approved}</span> <span className="font-mono">{approved.length}</span>
          </summary>
          <ul className="flex flex-col gap-2 pt-2">
            {approved.map((n) => (
              <li key={n.id} className="flex items-start gap-2 border-t border-edge pt-2 text-[15px]">
                <span className="font-mono text-[13px] text-stone">{n.n}</span>
                <p dir="auto" className="min-w-0 flex-1 whitespace-pre-wrap">
                  {n.text}
                </p>
                <button disabled={busy} onClick={() => void call("PATCH", { id: n.id, status: "rejected" })} className="rounded-lg px-2.5 py-1.5 text-sm text-danger-ink active:bg-mist disabled:opacity-40">
                  {A.notes.remove}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      <label className="flex flex-col gap-1 text-[13px] font-medium text-graphite">
        <span>{A.notes.add}</span>
        <textarea dir="auto" value={text} maxLength={1200} rows={2} onChange={(e) => setText(e.target.value)} placeholder={T.share.example} className="rounded-xl border border-edge bg-paper px-3 py-2 text-[15px] font-normal text-ink focus:border-primary" />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button disabled={busy || text.trim().length < 10} onClick={() => void call("POST", { text }).then(() => setText(""))} className="h-11 rounded-xl border border-edge px-4 text-[15px] font-medium text-primary disabled:opacity-40">
          {A.notes.save}
        </button>
        <label className="flex h-11 cursor-pointer items-center rounded-xl border border-edge px-4 text-[15px] font-medium text-primary focus-within:border-primary">
          <span>{A.notes.importChat}</span>
          <input type="file" accept=".txt,.zip,text/plain,application/zip" className="sr-only" onChange={(e) => (e.target.files?.[0] ? void importChat(e.target.files[0]) : undefined)} />
        </label>
      </div>
      <p className="text-[13px] text-stone">{A.notes.importHint}</p>
      {importing && <p role="status" className="text-[14px] text-graphite">{importing}</p>}
      {failed && (
        <p role="alert" className="text-[14px] text-danger-ink">
          {A.notes.failed}
        </p>
      )}
    </section>
  );
}

function Documents({ kb, embeddings, onChanged }: { kb: Kb; embeddings: string | null; onChanged: () => Promise<void> }) {
  const [origin, setOrigin] = useState<DocOrigin>("manufacturer");
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [over, setOver] = useState(false);
  const counter = useRef(0);
  // The document whose meaning index is being built, or the provider's message when it failed.
  const [indexing, setIndexing] = useState<{ docId: string; error?: string } | null>(null);

  // Each call indexes for a bounded time; repeat until the document is done.
  const buildIndex = async (docs: Doc[]) => {
    for (const d of docs) {
      setIndexing({ docId: d.id });
      for (;;) {
        const res = await fetch(`/api/admin/kbs/${kb.id}/docs/${d.id}/index`, { method: "POST" }).catch(() => null);
        const body = (await res?.json().catch(() => null)) as { done?: boolean; detail?: string; error?: string } | null;
        await onChanged();
        if (!res?.ok) return setIndexing({ docId: d.id, error: body?.detail ?? body?.error ?? A.errors.generic });
        if (body?.done) break;
      }
    }
    setIndexing(null);
  };

  // Documents whose meaning index is missing or was made for an older way of cutting pages are
  // indexed again by themselves when the screen opens: nobody has to press anything.
  const started = useRef(false);
  useEffect(() => {
    const stale = kb.docs.filter((d) => (d.indexed ?? 0) < (d.sections ?? 0));
    if (!embeddings || started.current || !stale.length) return;
    started.current = true;
    const t = setTimeout(() => void buildIndex(stale), 0);
    return () => clearTimeout(t);
    // Once per screen; `buildIndex` reads the current knowledge base.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embeddings, kb.docs]);

  // Files that were chosen and wait for their names: nothing is uploaded until the implementer says so.
  const [staged, setStaged] = useState<{ id: number; file: File; name: string }[]>([]);
  const stage = (files: File[]) => setStaged((now) => [...now, ...files.map((file) => ({ id: ++counter.current, file, name: titleOf(file.name) }))]);

  // Documents uploaded on this screen just now: each gets a draft of its description.
  const [fresh, setFresh] = useState<string[]>([]);

  const upload = async (items: { file: File; name: string }[]) => {
    setStaged([]);
    for (const { file, name } of items) {
      const id = ++counter.current;
      setUploads((u) => [...u, { id, name: name.trim() || file.name, state: "working" }]);
      let res: Response | null;
      if (file.size > PART_BYTES) {
        res = await uploadInParts(kb.id, file, name, origin, (done, total) => setUploads((u) => u.map((x) => (x.id === id ? { ...x, part: done < total ? { done, total } : undefined } : x))));
      } else {
        const form = new FormData();
        form.set("file", file);
        form.set("name", name);
        form.set("origin", origin);
        res = await fetch(`/api/admin/kbs/${kb.id}/docs`, { method: "POST", body: form }).catch(() => null);
      }
      const body = (await res?.json().catch(() => null)) as { error?: keyof typeof A.errors; doc?: Doc } | null;
      const message = res?.ok ? undefined : (A.errors[body?.error ?? "generic"] ?? A.errors.generic);
      setUploads((u) => u.map((x) => (x.id === id ? { ...x, state: res?.ok ? "done" : "error", message } : x)));
      if (res?.ok && body?.doc) setFresh((ids) => [...ids, body.doc!.id]);
      if (res?.ok) await onChanged();
      if (res?.ok && embeddings && body?.doc) await buildIndex([body.doc]);
    }
  };

  // A video by its YouTube link: the provider's model watches it there and writes it down as timed parts.
  const [videoLink, setVideoLink] = useState("");
  const addVideo = async () => {
    const link = videoLink.trim();
    if (!link) return;
    setVideoLink("");
    const id = ++counter.current;
    setUploads((u) => [...u, { id, name: link, state: "working" }]);
    const res = await fetch(`/api/admin/kbs/${kb.id}/docs/video`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ link, origin }) }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { error?: keyof typeof A.errors; doc?: Doc } | null;
    setUploads((u) => u.map((x) => (x.id === id ? { ...x, state: res?.ok ? "done" : "error", message: res?.ok ? undefined : (A.errors[body?.error ?? "generic"] ?? A.errors.generic) } : x)));
    if (res?.ok) await onChanged();
    if (res?.ok && embeddings && body?.doc) await buildIndex([body.doc]);
  };

  const remove = async (doc: DocMeta) => {
    if (!window.confirm(A.confirmDeleteDoc)) return;
    await fetch(`/api/admin/kbs/${kb.id}/docs/${doc.id}`, { method: "DELETE" });
    await onChanged();
  };

  const rename = async (doc: DocMeta) => {
    const name = window.prompt(A.renameDocPrompt, doc.name)?.trim();
    if (!name || name === doc.name) return;
    await fetch(`/api/admin/kbs/${kb.id}/docs/${doc.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    await onChanged();
  };

  const originButton = (value: DocOrigin, label: string) => (
    <button
      type="button"
      onClick={() => setOrigin(value)}
      aria-pressed={origin === value}
      className={`h-9 rounded-lg px-3.5 text-sm ${origin === value ? "bg-primary font-medium text-white" : "text-graphite active:bg-rule"}`}
    >
      {label}
    </button>
  );

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-[17px] font-semibold">{A.upload}</h3>
        <div className="flex items-center gap-2 text-sm text-graphite">
          <span>{A.originLabel}</span>
          <span className="flex rounded-[10px] bg-mist p-0.5">
            {originButton("manufacturer", T.doc.manufacturer)}
            {originButton("customer", T.doc.customer)}
          </span>
        </div>
      </div>

      <label
        onDragOver={(e) => (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          stage([...e.dataTransfer.files]);
        }}
        className={`flex cursor-pointer flex-col items-center gap-1.5 rounded-[18px] border-2 border-dashed px-4 py-8 text-center ${over ? "border-primary bg-primary-soft" : "border-rule"}`}
      >
        <span className="grid h-11 w-11 place-items-center rounded-full bg-primary text-white">
          <PlusIcon />
        </span>
        <span className="text-base font-medium">{A.drop}</span>
        <span className="text-[13px] text-stone">{A.uploadHint}</span>
        <input
          type="file"
          multiple
          accept={ACCEPT}
          className="sr-only"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            stage(files);
          }}
        />
      </label>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void addVideo();
        }}
        className="flex flex-wrap items-end gap-2"
      >
        <label className="flex min-w-[240px] flex-1 flex-col gap-1.5 text-sm font-medium text-graphite">
          <span>{A.videoLink}</span>
          <input value={videoLink} onChange={(e) => setVideoLink(e.target.value)} dir="ltr" inputMode="url" placeholder="https://www.youtube.com/watch?v=" className="h-11 rounded-xl border border-edge bg-paper px-3 text-base font-normal text-ink focus:border-primary" />
        </label>
        <button type="submit" disabled={!videoLink.trim()} className="h-11 rounded-xl border border-edge px-4 text-[15px] font-medium disabled:opacity-40">
          {A.videoAdd}
        </button>
        <p className="basis-full text-[13px] text-stone">{A.videoHint}</p>
      </form>

      {staged.length > 0 && (
        // Each chosen file with the name technicians will see as the source; the file's own name is the suggestion.
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void upload(staged);
          }}
          className="flex flex-col gap-3 rounded-[14px] border border-rule bg-paper p-4"
        >
          <p className="text-sm text-graphite">{A.docNameHint}</p>
          <ul className="flex flex-col gap-3">
            {staged.map((item) => (
              <li key={item.id} className="flex flex-col gap-1.5">
                <label className="flex flex-col gap-1.5 text-sm font-medium text-graphite">
                  <span>{A.docName}</span>
                  <input
                    value={item.name}
                    maxLength={120}
                    dir="auto"
                    onChange={(e) => setStaged((now) => now.map((x) => (x.id === item.id ? { ...x, name: e.target.value } : x)))}
                    className="h-11 rounded-xl border border-edge bg-paper px-3 text-base font-normal text-ink focus:border-primary"
                  />
                </label>
                <p className="flex items-center gap-2 text-[13px] text-stone">
                  <bdi className="min-w-0 flex-1 truncate">{item.file.name}</bdi>
                  <button type="button" onClick={() => setStaged((now) => now.filter((x) => x.id !== item.id))} className="rounded-lg px-2 py-1 text-[13px] text-graphite active:bg-mist">
                    {A.removeStaged}
                  </button>
                </p>
              </li>
            ))}
          </ul>
          <button className="h-11 self-start rounded-xl bg-primary px-5 text-[15px] font-medium text-white">{A.uploadNow}</button>
        </form>
      )}

      {uploads.length > 0 && (
        <ul aria-live="polite" className="flex flex-col gap-1.5">
          {uploads.map((u) => (
            <li key={u.id} className="flex items-center gap-2.5 rounded-xl bg-mist px-3 py-2.5 text-sm">
              {u.state === "working" ? (
                <svg aria-hidden className="anim-spin h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" strokeWidth="2.5">
                  <circle cx="12" cy="12" r="9" stroke="var(--color-rule)" />
                  <path d="M12 3a9 9 0 0 1 9 9" stroke="var(--color-ink)" strokeLinecap="round" />
                </svg>
              ) : u.state === "done" ? (
                <CheckIcon className="h-4 w-4 shrink-0 text-ok" />
              ) : (
                <WarningIcon className="h-4 w-4 shrink-0 text-danger" />
              )}
              <span dir="auto" className="min-w-0 flex-1 truncate">
                {u.name}
              </span>
              <span className={u.state === "error" ? "text-danger-ink" : "text-stone"}>{u.state === "working" ? (u.part ? A.uploadingPart(u.part.done, u.part.total) : A.uploading) : u.state === "done" ? A.uploaded : u.message}</span>
            </li>
          ))}
        </ul>
      )}

      <h3 className="pt-2 text-[17px] font-semibold">
        <span>{T.doc.documents}</span> <span className="font-mono text-sm font-normal text-stone">{kb.docs.length}</span>
      </h3>
      {kb.docs.length === 0 ? (
        <p className="text-[15px] text-stone">{A.noDocs}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-rule-soft rounded-[18px] border border-rule">
          {kb.docs.map((d) => (
            <li key={d.id} className="flex items-start gap-3 px-3.5 py-3">
              <DocIcon className="mt-1 h-5 w-5 shrink-0 text-graphite" />
              <div className="min-w-0 flex-1">
                <p dir="auto" className="truncate text-[15px] font-medium">
                  {d.name}
                </p>
                <p className="flex flex-wrap gap-x-2 text-[13px] text-stone">
                  <span className="rounded bg-mist px-1.5 text-graphite">{d.origin === "customer" ? T.doc.customer : d.origin === "team" ? T.doc.team : d.origin === "field" ? T.doc.field : T.doc.manufacturer}</span>
                  <span>
                    <span className="font-mono">{d.passages}</span> <span>{d.unit === "page" ? A.pages : d.unit === "slide" ? A.slides : d.unit === "clip" ? A.clips : A.parts}</span>
                  </span>
                  <span className="font-mono">{size(d.bytes)}</span>
                  <span className="font-mono uppercase">{d.ext.slice(1)}</span>
                </p>
                <DocAbout key={`${d.id}:${d.about ?? ""}:${d.years ?? ""}`} kbId={kb.id} doc={d} suggest={fresh.includes(d.id)} onSaved={onChanged} />
                <DocRead kbId={kb.id} doc={d} onDone={onChanged} />
                {embeddings && (
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-graphite">
                    {indexing?.docId === d.id && !indexing.error ? (
                      <span role="status">
                        <span>{A.semantic.working}</span> <span className="font-mono">{d.indexed ?? 0}/{d.sections ?? d.passages}</span>
                      </span>
                    ) : (d.indexed ?? 0) >= (d.sections ?? d.passages) ? (
                      <span>{A.semantic.ready}</span>
                    ) : (
                      <>
                        <span>
                          <span>{A.semantic.partial}</span> <span className="font-mono">{d.indexed ?? 0}/{d.sections ?? d.passages}</span>
                        </span>
                        <button disabled={Boolean(indexing && !indexing.error)} onClick={() => buildIndex([d])} className="rounded-lg border border-edge px-2.5 py-1 text-[13px] font-medium text-primary disabled:opacity-40">
                          {A.semantic.build}
                        </button>
                      </>
                    )}
                    {indexing?.docId === d.id && indexing.error && (
                      <span role="alert" className="text-danger-ink">
                        <span>{A.semantic.failed}</span> <span dir="auto">{indexing.error}</span>
                      </span>
                    )}
                  </p>
                )}
                {d.empty > 0 && (
                  <p className="mt-1 flex items-center gap-1.5 text-[13px] text-danger-ink">
                    <WarningIcon className="h-3.5 w-3.5 shrink-0" />
                    <span className="font-mono">{d.empty}</span>
                    <span>{A.emptyPages}</span>
                  </p>
                )}
              </div>
              <a href={`/api/kbs/${kb.id}/docs/${d.id}/file`} target="_blank" rel="noopener" className="rounded-lg px-2.5 py-1.5 text-sm text-graphite active:bg-mist">
                {A.open}
              </a>
              <button onClick={() => rename(d)} className="rounded-lg px-2.5 py-1.5 text-sm text-graphite active:bg-mist">
                {A.renameDoc}
              </button>
              <button onClick={() => remove(d)} className="rounded-lg px-2.5 py-1.5 text-sm text-danger-ink active:bg-mist">
                {A.remove}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AdminApp() {
  const [state, setState] = useState<"loading" | "login" | "closed" | "ready">("loading");
  const [kbs, setKbs] = useState<Kb[]>([]);
  const [ai, setAi] = useState(true);
  const [accessCode, setAccessCode] = useState(true);
  const [embeddings, setEmbeddings] = useState<string | null>(null);
  const [selected, setSelected] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const [page, setPage] = useState<Page>("overview");
  const [env, setEnv] = useState<EnvView | null>(null);
  // The main administrator, on the main environment: sees every environment.
  const [master, setMaster] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/kbs").catch(() => null);
    if (!res) return setError(true);
    if (res.status === 401) {
      // Without a configured password the server refuses in production.
      const probe = await fetch("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => null);
      return setState(probe?.status === 503 ? "closed" : "login");
    }
    const data = (await res.json()) as { kbs: Kb[]; ai: boolean; accessCode: boolean; embeddings: string | null; env: EnvView; master: boolean };
    setEnv(data.env);
    setMaster(data.master);
    setKbs(data.kbs);
    setAi(data.ai);
    setAccessCode(data.accessCode);
    setEmbeddings(data.embeddings);
    setSelected((s) => (data.kbs.some((k) => k.id === s) ? s : (data.kbs[0]?.id ?? "")));
    setState("ready");
  }, []);

  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);

  if (state === "loading") return <main className="grid min-h-dvh place-items-center text-stone">{T.doc.loading}</main>;
  if (state !== "ready") return <Login closed={state === "closed"} onDone={load} />;

  const kb = kbs.find((k) => k.id === selected);
  const base = envBase();
  const link = kb && typeof window !== "undefined" ? `${window.location.origin}${base}/?kb=${kb.id}` : "";

  const signOut = async () => {
    await fetch("/api/admin/login", { method: "DELETE" }).catch(() => {});
    window.location.reload();
  };

  const call = async (url: string, method: string, body?: object) => {
    setError(false);
    const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
    if (!res?.ok) setError(true);
    return res?.ok ? ((await res.json()) as { kb?: Kb }) : null;
  };

  const go = (to: Page) => (setPage(to), setCreating(false), setEditing(false));

  const kbPicker = kbs.length > 1 && (
    <label className="flex items-center gap-2 text-[14px] text-graphite">
      <span>{A.switchKb}</span>
      <select value={selected} onChange={(e) => (setSelected(e.target.value), setCreating(false), setEditing(false))} className="h-10 rounded-[8px] border border-edge bg-paper px-2.5 text-[15px] text-ink">
        {kbs.map((k) => (
          <option key={k.id} value={k.id}>
            {k.name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="flex min-h-dvh flex-col bg-side md:flex-row">
      <aside className="flex shrink-0 flex-col border-b border-rule bg-side md:sticky md:top-0 md:h-dvh md:w-[248px] md:border-b-0 md:border-e">
        <div className="flex items-center justify-between gap-3 px-5 pb-3 pt-5">
          <div className="flex flex-col gap-1.5">
            <Logo size={30} />
            <span className="text-[13px] text-stone">{env && !env.main ? <bdi>{env.name}</bdi> : A.workspace}</span>
          </div>
        </div>
        <nav aria-label={A.workspace} className="flex gap-1 overflow-x-auto px-3 pb-3 md:flex-col md:pb-0">
          {PAGES.filter((p) => p !== "envs" || master).map((p) => (
            <button
              key={p}
              onClick={() => go(p)}
              aria-current={page === p ? "page" : undefined}
              className={`h-11 shrink-0 rounded-[8px] px-3 text-start text-[15px] md:rounded-s-none md:border-s-[3px] ${page === p ? "bg-side-on font-semibold text-ink md:border-primary" : "text-graphite hover:bg-side-on/60 md:border-transparent"}`}
            >
              {A.nav[p]}
            </button>
          ))}
        </nav>
        <div className="mt-auto hidden flex-col gap-1 border-t border-rule p-4 md:flex">
          <p dir="ltr" className="text-end font-mono text-[13px] text-stone">
            {BRAND.name} Workspace
          </p>
          <a href={kb ? `${base}/?kb=${kb.id}` : `${base}/`} className="rounded-[8px] px-2 py-2 text-[14px] text-graphite hover:bg-side-on">
            {A.toChat}
          </a>
          <button onClick={signOut} className="rounded-[8px] px-2 py-2 text-start text-[14px] text-graphite hover:bg-side-on">
            {A.signOut}
          </button>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col gap-6 bg-canvas px-5 pb-12 pt-7 md:px-10">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-rule pb-5">
          <div>
            <h1 className="text-[28px] font-extrabold leading-[34px] tracking-[-0.035em]">{A.nav[page]}</h1>
            <p className="pt-1 text-[15px] text-stone">{A.sub[page]}</p>
          </div>
          {page === "kbs" && !creating && (
            <button onClick={() => setCreating(true)} className="flex h-11 items-center gap-2 rounded-[9px] bg-primary px-4 text-[15px] font-medium text-white hover:bg-primary-strong">
              <PlusIcon className="h-5 w-5" />
              <span>{A.newKb}</span>
            </button>
          )}
          <div className="flex gap-1 md:hidden">
            <a href={kb ? `${base}/?kb=${kb.id}` : `${base}/`} className="rounded-[8px] px-3 py-2 text-[14px] text-graphite">
              {A.toChat}
            </a>
            <button onClick={signOut} className="rounded-[8px] px-3 py-2 text-[14px] text-graphite">
              {A.signOut}
            </button>
          </div>
        </div>

        {!ai && (
          <p className="flex items-start gap-2.5 rounded-[10px] border border-signal bg-signal-soft px-3.5 py-3 text-[15px] leading-6">
            <WarningIcon className="mt-0.5 h-5 w-5 shrink-0 text-warn" />
            <span>{A.noAi}</span>
          </p>
        )}
        {error && (
          <p role="alert" className="rounded-[10px] border border-danger px-3.5 py-3 text-[15px] text-danger-ink">
            {A.errors.generic}
          </p>
        )}

        {page === "overview" && (
          <>
            <Dashboard />
            <section className="flex flex-col gap-2">
              <h2 className="text-[17px] font-bold">{A.activeKbs}</h2>
              <ul className="overflow-hidden rounded-[12px] border border-rule bg-paper">
                {kbs.map((k) => (
                  <li key={k.id} className="flex items-center gap-3 border-b border-rule-soft px-4 py-3 last:border-b-0">
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[8px] bg-primary-soft text-primary">
                      <DocIcon className="h-5 w-5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <bdi className="block truncate text-[15px] font-semibold">{k.name}</bdi>
                      <span className="block text-[13px] text-stone">
                        <span className="font-mono">{k.docs.length}</span> <span>{T.doc.documents}</span> · <span className="font-mono">{k.usage.questions}</span> <span>{A.totals.questions}</span>
                      </span>
                    </span>
                    <button onClick={() => (setSelected(k.id), go("kbs"))} className="h-10 rounded-[8px] border border-edge px-3.5 text-[14px] font-medium hover:bg-mist">
                      {A.openKb}
                    </button>
                  </li>
                ))}
                {kbs.length === 0 && <li className="px-4 py-4 text-[15px] text-stone">{A.noDocs}</li>}
              </ul>
            </section>
          </>
        )}

        {page === "kbs" &&
          (creating ? (
            <KbForm
              submit={A.create}
              onCancel={() => setCreating(false)}
              onSubmit={async (v) => {
                const res = await call("/api/admin/kbs", "POST", v);
                if (res?.kb) {
                  await load();
                  setSelected(res.kb.id);
                  setCreating(false);
                }
              }}
            />
          ) : kb ? (
            <>
              {editing ? (
                <KbForm
                  initial={kb}
                  submit={A.save}
                  onCancel={() => setEditing(false)}
                  onSubmit={async (v) => {
                    if (await call(`/api/admin/kbs/${kb.id}`, "PATCH", v)) {
                      await load();
                      setEditing(false);
                    }
                  }}
                />
              ) : (
                <section className="flex flex-col gap-4 rounded-[12px] border border-rule bg-paper p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[13px] text-stone">{T.doc.kb}</p>
                      <h2 className="text-[22px] font-bold leading-8 tracking-[-0.02em]">
                        <bdi>{kb.name}</bdi>
                      </h2>
                      {kb.description && <p className="text-[15px] text-graphite">{kb.description}</p>}
                      {kb.ideas === false && <p className="text-sm text-graphite">{A.ideasOff}</p>}
                    </div>
                    {kbPicker}
                  </div>
                  <div className="flex items-center gap-2 rounded-[10px] border border-rule bg-mist py-1.5 pe-1.5 ps-3.5">
                    <span className="shrink-0 text-[13px] font-medium text-graphite">{A.technicianLink}</span>
                    <span dir="ltr" className="min-w-0 flex-1 truncate text-start font-mono text-[13px]">
                      {link}
                    </span>
                    <button
                      onClick={async () => {
                        await navigator.clipboard?.writeText(link).catch(() => {});
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      }}
                      className="h-9 shrink-0 rounded-[8px] border border-edge bg-paper px-3.5 text-sm font-medium"
                    >
                      {copied ? A.copied : A.copy}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <button onClick={() => setEditing(true)} className="h-10 rounded-[8px] border border-edge px-3.5 text-sm font-medium hover:bg-mist">
                      {A.rename}
                    </button>
                    <button
                      onClick={async () => {
                        if (!window.confirm(A.confirmDeleteKb)) return;
                        if (await call(`/api/admin/kbs/${kb.id}`, "DELETE")) await load();
                      }}
                      className="flex h-10 items-center gap-1 rounded-[8px] px-3 text-sm text-danger-ink hover:bg-mist"
                    >
                      <CloseIcon className="h-4 w-4" />
                      <span>{A.deleteKb}</span>
                    </button>
                  </div>
                </section>
              )}
              {!accessCode && <p className="text-[13px] leading-5 text-stone">{A.openAccess}</p>}
              <p className="text-[13px] leading-5 text-stone">{embeddings ? <><span>{A.semantic.on}</span> <span dir="ltr" className="font-mono">{embeddings}</span></> : A.semantic.off}</p>
              <Documents key={kb.id} kb={kb} embeddings={embeddings} onChanged={load} />
              <TeamNotes key={`notes-${kb.id}`} kbId={kb.id} onChanged={load} />
              {kb.docs.length > 0 && <TryQuestion key={`try-${kb.id}`} kbId={kb.id} />}
            </>
          ) : (
            <p className="text-[15px] text-stone">{A.noDocs}</p>
          ))}

        {page === "envs" && master && <Environments />}

        {page === "conversations" && (
          <>
            <CallTraces />
            <Conversations />
          </>
        )}

        {page === "quality" && (
          <>
            {kbPicker}
            {kb && <UsageTiles usage={kb.usage} />}
            {kb && <Gaps kbId={kb.id} />}
            <p className="flex items-start gap-2.5 rounded-[10px] border border-rule bg-paper px-4 py-3 text-[14px] leading-[21px] text-graphite">
              <LockIcon className="mt-0.5 h-5 w-5 shrink-0 text-stone" />
              <span>{A.privacy}</span>
            </p>
          </>
        )}

        {page === "work" && <Work />}
        {page === "performance" && <Performance />}

        {page === "system" && (
          <section className="flex flex-col gap-6">
            <Diagnose />
            <AudiencePicker />
            <TechnicianNames />
            <LiveVoicePicker />
            <VoicePicker />
          </section>
        )}
      </main>
    </div>
  );
}
