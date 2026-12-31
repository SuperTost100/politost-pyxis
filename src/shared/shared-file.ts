import { z } from "zod";

/**
 * What a shared exam's file still lacks. `missing`: the file didn't come, so there are only the passages the exam cites.
 * `partial`: the file is here, and its text is still only those passages.
 */
export const SharedFileSchema = z.object({
  state: z.enum(["missing", "partial"]),
  /** How many passages there are to read now. */
  passages: z.number().int().nonnegative(),
  /** Where the reading that brings the rest is. Null when none is waiting, running or stopped. */
  reading: z.enum(["queued", "extracting", "failed", "cancelled", "interrupted"]).nullable(),
});

export type SharedFile = z.infer<typeof SharedFileSchema>;
