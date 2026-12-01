// Which machine is this? The technician photographs the maker plate (or the model label), the
// main model reads what is printed and names one machine from the list the technician may
// choose from, and the code accepts only an id that is on that list. The photo is not kept.
import fs from "node:fs";
import path from "node:path";
import type { ModelClient } from "../llm";

export type MachineChoice = { id: string; name: string; documents: string[] };
export type PlateRead = { kbId: string | null; printed: string };

let files: { prompt: string; schema: Record<string, unknown> } | undefined;
function job() {
  const dir = path.join(/*turbopackIgnore: true*/ process.cwd(), "jobs", "plate");
  return (files ??= { prompt: fs.readFileSync(path.join(dir, "prompt.md"), "utf8"), schema: JSON.parse(fs.readFileSync(path.join(dir, "schema.json"), "utf8")) });
}

const plain = (text: string, max: number) => text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);

// Only an id from the list passes; anything else is "not recognised".
export function checkedPlate(raw: unknown, machines: MachineChoice[]): PlateRead {
  const r = (raw ?? {}) as { printed?: unknown; machine?: unknown };
  const id = typeof r.machine === "string" ? r.machine.trim() : "";
  return { kbId: machines.some((m) => m.id === id) ? id : null, printed: typeof r.printed === "string" ? plain(r.printed, 120) : "" };
}

export async function readPlate(client: ModelClient, image: { mediaType: "image/jpeg" | "image/png" | "image/webp"; data: string }, machines: MachineChoice[]): Promise<PlateRead> {
  const { prompt, schema } = job();
  const list = machines.map((m) => `<machine id="${m.id}">${plain(m.name, 120)}${m.documents.length ? ` | documents: ${m.documents.map((d) => plain(d, 80)).join("; ")}` : ""}</machine>`).join("\n");
  try {
    const response = await client.complete({ system: prompt, schema, direct: true, content: [{ type: "image", mediaType: image.mediaType, data: image.data }, { type: "text", text: `<machines>\n${list}\n</machines>` }] });
    return checkedPlate(JSON.parse(response.text ?? ""), machines);
  } catch {
    return { kbId: null, printed: "" };
  }
}
