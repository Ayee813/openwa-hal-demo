/** Runs once when the server starts (not while building). */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { resumeQueued } = await import("@/lib/notify");
  // Not awaited: sending takes minutes and the site must answer meanwhile.
  void resumeQueued().catch((e: unknown) => console.error("[notify] could not resume the queue", e));
}
