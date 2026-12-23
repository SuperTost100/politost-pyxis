import { describe, expect, it } from "vitest";
import { newCard, review } from "../../../../core/study/schedule";
import { LEARN_AHEAD_MS, nextLearningDue, trackLearning } from "./learningCards";

const now = Date.UTC(2026, 9, 12, 10);

describe("cards still in learning", () => {
  it("keeps a card rated Again in the session until it is due again", () => {
    const again = review(newCard(now), "again", now);
    expect(again.dueAt - now).toBeLessThanOrEqual(LEARN_AHEAD_MS);
    let pending = trackLearning({}, "a", again, now);
    expect(nextLearningDue(pending)).toBe(again.dueAt);
    // A card that graduates to days leaves the wait list.
    pending = trackLearning(pending, "a", { intervalDays: 1, dueAt: now + 86_400_000 }, now);
    expect(nextLearningDue(pending)).toBeNull();
  });

  it("ends the session for a card due tomorrow, even when tomorrow starts in a few minutes", () => {
    // The exam is tomorrow, so the review is due at midnight, a quarter of an hour after the rating.
    const late = new Date(2026, 9, 12, 23, 45).getTime();
    const easy = review(newCard(late), "easy", late, new Date(2026, 9, 13).getTime());
    expect(easy.dueAt - late).toBe(15 * 60_000);
    expect(trackLearning({}, "a", easy, late)).toEqual({});
  });

  it("waits for the earliest of several learning cards", () => {
    let pending = trackLearning({}, "a", { intervalDays: 0, dueAt: now + 10 * 60_000 }, now);
    pending = trackLearning(pending, "b", { intervalDays: 0, dueAt: now + 60_000 }, now);
    expect(nextLearningDue(pending)).toBe(now + 60_000);
  });
});
