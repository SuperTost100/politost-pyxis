import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { SOURCE_EXTENSIONS } from "@shared/source-types";
import { invoke } from "./ipc";

/** `wrong`: the picked file is not the one the exam was made from. `failed` carries the message to show. */
export type AddedFile = { outcome: "added" | "wrong" | "cancelled" } | { outcome: "failed"; messageKey: string };

const picked = new Set<string>();
/** Whether the student gave Pyxis this source's file since the window opened, for a row that then says it is being read. */
export const wasPicked = (sourceId: string): boolean => picked.has(sourceId);

/**
 * Lets the student pick the file a shared exam came without, and gives it to that source. The row and the reader both
 * offer it, and everything that shows the source reads it again.
 */
export function useAddSharedFile(): (sourceId: string) => Promise<AddedFile> {
  const { t } = useTranslation();
  const client = useQueryClient();
  const busy = useRef(false);
  return useCallback(
    async (sourceId) => {
      if (busy.current) return { outcome: "cancelled" };
      busy.current = true;
      try {
        const paths = await window.pyxis.showOpenDialog({
          properties: ["openFile"],
          filters: [{ name: t("exams.sources"), extensions: [...SOURCE_EXTENSIONS] }],
        });
        const path = paths?.[0];
        if (!path) return { outcome: "cancelled" };
        const { added } = await invoke("sources.addShared", { sourceId, path });
        if (!added) return { outcome: "wrong" };
        picked.add(sourceId);
        await Promise.all(
          ["sources", "source-details", "source-panel", "source-panel-text", "source-panel-page", "plan", "plans"].map((key) =>
            client.invalidateQueries({ queryKey: [key] }),
          ),
        );
        return { outcome: "added" };
      } catch (error) {
        const key = error && typeof error === "object" && "messageKey" in error ? String(error.messageKey) : "sources.importFailed";
        return { outcome: "failed", messageKey: key };
      } finally {
        busy.current = false;
      }
    },
    [client, t],
  );
}
