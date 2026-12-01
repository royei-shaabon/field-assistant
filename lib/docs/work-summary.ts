// The draft of a job summary (lib/work.ts): one call to the main model over the conversation's
// record. The model only proposes; what is kept is what the technician saved.
import fs from "node:fs";
import path from "node:path";
import type { ModelClient } from "../llm";
import { cleanWork, type WorkDraft } from "../work";

let files: { prompt: string; schema: Record<string, unknown> } | undefined;
function job() {
  const dir = path.join(/*turbopackIgnore: true*/ process.cwd(), "jobs", "summary");
  return (files ??= { prompt: fs.readFileSync(path.join(dir, "prompt.md"), "utf8"), schema: JSON.parse(fs.readFileSync(path.join(dir, "schema.json"), "utf8")) });
}

// Null when the model could not be asked or found no work in the record: the technician writes it.
export async function draftWork(client: ModelClient, machine: string, record: string, language: string): Promise<WorkDraft | null> {
  const { prompt, schema } = job();
  if (!record.trim()) return null;
  try {
    const text = `Machine: ${machine.replace(/[<>]/g, "")}\n\n<record>\n${record.replace(/<\/?record>/gi, "")}\n</record>`;
    const response = await client.complete({ system: prompt.replace("{{language}}", language), schema, content: [{ type: "text", text }] });
    return cleanWork(JSON.parse(response.text ?? ""));
  } catch {
    return null;
  }
}
