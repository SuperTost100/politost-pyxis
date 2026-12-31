import { IpcError } from "../../shared/ipc";
import { sourceErrorKey } from "../../shared/source-errors";

/** Raises what a source request failed with as an error the window can show. */
export function sourceError(err: unknown): never {
  const message = err instanceof Error ? err.message : "";
  if (message === "encrypted-smartbook" || message === "licensed-smartbook") {
    throw new IpcError("unsupported", "sources.encrypted");
  }
  throw new IpcError("invalid-output", sourceErrorKey(message) ?? "sources.importFailed", {}, message);
}
