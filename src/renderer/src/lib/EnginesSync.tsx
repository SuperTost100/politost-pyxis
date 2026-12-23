import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { syncEngines } from "./engineSync";
import { onBroadcast } from "./ipc";

/** The app's one listener for `engine.auto` (`syncEngines`), mounted once beside the jobs' listener. */
export function EnginesSync() {
  const client = useQueryClient();
  useEffect(() => syncEngines(client, onBroadcast), [client]);
  return null;
}
