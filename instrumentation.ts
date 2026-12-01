// Runs once when the server process starts: finished stages are kept for the performance
// screen, and the start itself is put on record (a request that arrives during it waits for it).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { setPerfSink, log } = await import("./lib/server/log");
  const { notePerf, noteStart } = await import("./lib/server/perf");
  setPerfSink(notePerf);
  noteStart();
  log.info("instance.start", {});
}
