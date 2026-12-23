import { describe, expect, it } from "vitest";
import { chatPlace, keepChatPlace, readingAt } from "./chatPlace";

describe("the place in a chat to come back to", () => {
  it("is kept for one history entry and one chat, and forgotten at the chat's end", () => {
    const place = { chat: "c1", from: 4, message: "m7", top: -120 };
    keepChatPlace("k1", place);
    expect(chatPlace("k1", "c1")).toEqual(place);
    expect(chatPlace("k2", "c1")).toBeNull();
    expect(chatPlace("k1", "c2")).toBeNull();
    expect(chatPlace("k1", undefined)).toBeNull();
    keepChatPlace("k1", null);
    expect(chatPlace("k1", "c1")).toBeNull();
  });

  it("is the message that crosses the window's top", () => {
    const rows = [
      { id: "a", top: -900 },
      { id: "b", top: -200 },
      { id: "c", top: 340 },
    ];
    expect(readingAt(rows)?.id).toBe("b");
    expect(readingAt([{ id: "a", top: 80 }, { id: "b", top: 400 }])?.id).toBe("a");
    expect(readingAt([])).toBeNull();
  });
});
