/**
 * The engine of the last model call each job and chat made, so the app log can name the model of a job's attempt and
 * of a chat turn without the turn or the runner passing it along.
 */
export type LastCall = { provider: string; model: string; effort?: string };

const calls = new Map<string, LastCall>();
/** A job or chat that never ends (a crash mid-turn) must not grow the map without bound. */
const KEEP = 200;

export function noteCall(id: string | undefined, call: LastCall): void {
  if (!id) return;
  calls.delete(id);
  calls.set(id, { provider: call.provider, model: call.model, ...(call.effort ? { effort: call.effort } : {}) });
  if (calls.size > KEEP) calls.delete(calls.keys().next().value!);
}

/** The engine of the id's last call, and forgets it. */
export function takeCall(id: string): LastCall | undefined {
  const call = calls.get(id);
  calls.delete(id);
  return call;
}
