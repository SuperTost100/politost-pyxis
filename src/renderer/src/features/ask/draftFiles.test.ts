import { describe, expect, it } from "vitest";
import type { AttachmentView } from "../../../../shared/ipc";
import { createAttachQueue, createDraftFiles, mergeFiles, newChatDrafts, syncFiles } from "./draftFiles";

function store(entries: Record<string, string> = {}) {
  const data = new Map(Object.entries(entries));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

/** Core stand-in: each attach waits for the test to let it go, and answers with a ready file. */
function core() {
  const waiting: Array<{ path: string; draft: string; done: () => void; fail: (error: unknown) => void }> = [];
  let next = 0;
  const attachInCore = (path: string, draft: string) =>
    new Promise<AttachmentView>((resolve, reject) => {
      const id = `f${(next += 1)}`;
      waiting.push({
        path,
        draft,
        done: () => resolve({ id, name: path.split("/").pop()!, kind: "document", size: 1, state: "ready" }),
        fail: reject,
      });
    });
  /** Lets every attach that is waiting, or that comes next, finish. */
  const flush = async () => {
    for (let round = 0; round < 50; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      while (waiting.length) waiting.shift()!.done();
    }
  };
  return { attachInCore, waiting, flush };
}

describe("an attach result applies only to the draft that started it", () => {
  it("lands in the first chat's draft when the student has moved to another chat meanwhile", async () => {
    const session = store();
    const drafts = createDraftFiles(session);
    const { attachInCore, waiting, flush } = core();
    const queue = createAttachQueue(drafts, attachInCore);
    const started = queue.attach("chat-a", ["/x/appunti.pdf"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The student switches to chat B and picks nothing there. The request is still in flight.
    expect(drafts.files.get("chat-b")).toEqual([]);
    waiting[0]!.done();
    await started;
    expect(drafts.files.get("chat-a").map((file) => file.name)).toEqual(["appunti.pdf"]);
    expect(drafts.files.get("chat-b")).toEqual([]);
    // It is kept for the draft in the session too, whether or not any page shows it.
    expect(JSON.parse(session.getItem("pyxis-files:chat-a")!)).toEqual([expect.objectContaining({ name: "appunti.pdf" })]);
    expect(session.getItem("pyxis-files:chat-b")).toBeNull();
    void flush;
  });

  it("keeps a new chat's draft apart from a chat's", async () => {
    const drafts = createDraftFiles(store());
    const { attachInCore, flush } = core();
    const queue = createAttachQueue(drafts, attachInCore);
    const first = queue.attach("", ["/x/uno.pdf"]);
    const second = queue.attach("chat-a", ["/x/due.pdf"]);
    await flush();
    await Promise.all([first, second]);
    expect(drafts.files.get("").map((file) => file.name)).toEqual(["uno.pdf"]);
    expect(drafts.files.get("chat-a").map((file) => file.name)).toEqual(["due.pdf"]);
  });
});

describe("a draft's batches run one after the other", () => {
  it("marks the ninth file as over the limit when it is picked, even from two overlapping batches", async () => {
    const drafts = createDraftFiles(store());
    const { attachInCore, flush } = core();
    const queue = createAttachQueue(drafts, attachInCore);
    const paths = (from: number, count: number) => Array.from({ length: count }, (_, at) => `/x/f${from + at}.pdf`);
    const first = queue.attach("", paths(1, 5));
    const second = queue.attach("", paths(6, 5));
    await flush();
    await Promise.all([first, second]);
    const files = drafts.files.get("");
    const views = drafts.views.get();
    const held = files.filter((file) => !file.id.startsWith("local-"));
    const refused = files.filter((file) => file.id.startsWith("local-"));
    expect(held.map((file) => file.name)).toEqual(Array.from({ length: 8 }, (_, at) => `f${at + 1}.pdf`));
    expect(refused.map((file) => file.name)).toEqual(["f9.pdf", "f10.pdf"]);
    expect(refused.map((file) => views[file.id])).toEqual([
      expect.objectContaining({ state: "failed", error: "too-many" }),
      expect.objectContaining({ state: "failed", error: "too-many" }),
    ]);
  });

  it("does not attach a file that is already in the draft, and does not count a refused chip against the limit", async () => {
    const drafts = createDraftFiles(store());
    const { attachInCore, flush } = core();
    const queue = createAttachQueue(drafts, async (path, draft) => {
      if (path.includes("enorme")) throw { code: "source-too-big" };
      return attachInCore(path, draft);
    });
    const batch = queue.attach("", ["/x/uno.pdf", "/x/uno.pdf", "/x/enorme.pdf"]);
    await flush();
    await batch;
    const files = drafts.files.get("");
    expect(files.map((file) => file.name)).toEqual(["uno.pdf", "enorme.pdf"]);
    expect(drafts.views.get()[files[1]!.id]).toMatchObject({ state: "failed", error: "too-large" });
    // Seven more fit: the refused chip is not one of the eight.
    const more = queue.attach("", Array.from({ length: 7 }, (_, at) => `/x/g${at}.pdf`));
    await flush();
    await more;
    expect(drafts.files.get("").filter((file) => !file.id.startsWith("local-"))).toHaveLength(8);
  });
});

describe("a send waits for the draft's pending registrations", () => {
  it("resolves idle only when every file picked so far has been applied", async () => {
    const drafts = createDraftFiles(store());
    const { attachInCore, waiting } = core();
    const queue = createAttachQueue(drafts, attachInCore);
    void queue.attach("", ["/x/uno.pdf", "/x/due.pdf", "/x/tre.pdf"]);
    expect(queue.busy("")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let idle = false;
    void queue.idle("").then(() => (idle = true));
    // Enter is pressed while the first file is registered and the others are still to come.
    waiting.shift()!.done();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(idle).toBe(false);
    expect(drafts.files.get("")).toHaveLength(1);
    waiting.shift()!.done();
    await new Promise((resolve) => setTimeout(resolve, 5));
    waiting.shift()!.done();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(idle).toBe(true);
    expect(drafts.files.get("").map((file) => file.name)).toEqual(["uno.pdf", "due.pdf", "tre.pdf"]);
    expect(queue.busy("")).toBe(false);
  });

  it("is idle at once for a draft with nothing queued", async () => {
    const queue = createAttachQueue(createDraftFiles(store()), async () => {
      throw new Error("never");
    });
    await queue.idle("chat-a");
  });
});

describe("a draft's pending picks can be cancelled", () => {
  it("stops the files still to come and takes off the one core registered meanwhile, as when its chat is deleted", async () => {
    const drafts = createDraftFiles(store());
    const { attachInCore, waiting } = core();
    const detached: string[] = [];
    const queue = createAttachQueue(drafts, attachInCore, (id) => detached.push(id));
    void queue.attach("chat-a", ["/x/uno.pdf", "/x/due.pdf", "/x/tre.pdf"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    waiting.shift()!.done();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(drafts.files.get("chat-a")).toHaveLength(1);
    // The chat is deleted while the second file is being registered.
    queue.cancel("chat-a");
    waiting.shift()!.done();
    await queue.idle("chat-a");
    expect(waiting).toEqual([]);
    expect(detached).toEqual(["f2"]);
    expect(drafts.files.get("chat-a").map((file) => file.name)).toEqual(["uno.pdf"]);
  });
});

describe("a fresh pick replaces a refused chip", () => {
  it("attaches a file again after it was refused for the limit and a held one was removed", async () => {
    const drafts = createDraftFiles(store());
    const { attachInCore, flush } = core();
    const queue = createAttachQueue(drafts, attachInCore);
    const first = queue.attach("", Array.from({ length: 9 }, (_, at) => `/x/f${at + 1}.pdf`));
    await flush();
    await first;
    const refused = drafts.files.get("").find((file) => file.id.startsWith("local-"))!;
    expect(refused.name).toBe("f9.pdf");
    // One held file is taken off, and the ninth is picked again: it is attached, and the refused chip is gone.
    drafts.files.set("", (list) => list.filter((file) => file.name !== "f1.pdf"));
    const again = queue.attach("", ["/x/f9.pdf"]);
    await flush();
    await again;
    const files = drafts.files.get("");
    expect(files.filter((file) => file.name === "f9.pdf").map((file) => file.id.startsWith("local-"))).toEqual([false]);
    expect(files.filter((file) => !file.id.startsWith("local-"))).toHaveLength(8);
  });
});

describe("a batch queued before a cancel is cancelled with it", () => {
  it("does not attach a file whose batch was waiting behind another when its draft's picks were cancelled", async () => {
    const drafts = createDraftFiles(store());
    const { attachInCore, waiting } = core();
    const detached: string[] = [];
    const queue = createAttachQueue(drafts, attachInCore, (id) => detached.push(id));
    void queue.attach("chat-a", ["/x/uno.pdf"]);
    void queue.attach("chat-a", ["/x/due.pdf"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(waiting).toHaveLength(1);
    // The chat is deleted while the first file is being registered and the second batch waits behind it.
    queue.cancel("chat-a");
    waiting.shift()!.done();
    await queue.idle("chat-a");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(waiting).toEqual([]);
    expect(detached).toEqual(["f1"]);
    expect(drafts.files.get("chat-a")).toEqual([]);
    // A pick made after the cancel is a new one and goes through.
    const later = queue.attach("chat-a", ["/x/tre.pdf"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    waiting.shift()!.done();
    await later;
    expect(drafts.files.get("chat-a").map((file) => file.name)).toEqual(["tre.pdf"]);
  });
});

describe("asking core which files it holds", () => {
  it("drops only the files it was asked about, and keeps one attached while the question was in flight", async () => {
    const drafts = createDraftFiles(store());
    drafts.files.set("", [
      { id: "a", name: "a.pdf" },
      { id: "gone", name: "gone.pdf" },
      { id: "local-1", name: "refused.pdf" },
    ]);
    let answer!: (views: AttachmentView[]) => void;
    const sync = syncFiles(drafts, (ids) => {
      expect(ids).toEqual(["a", "gone"]);
      return new Promise<AttachmentView[]>((resolve) => (answer = resolve));
    });
    const done = sync("");
    // A file is attached while the question is on its way: core was not asked about it.
    drafts.files.set("", (now) => [...now, { id: "b", name: "b.pdf" }]);
    answer([{ id: "a", name: "a.pdf", kind: "document", size: 1, state: "ready" }]);
    await done;
    expect(drafts.files.get("").map((file) => file.id)).toEqual(["a", "local-1", "b"]);
    expect(drafts.views.get().a).toMatchObject({ state: "ready" });
  });
});

describe("putting a question's files back", () => {
  it("keeps the files that went with it and the ones dropped meanwhile, once each", () => {
    const sent = [
      { id: "a", name: "a.pdf" },
      { id: "b", name: "b.pdf" },
    ];
    const dropped = [
      { id: "c", name: "c.pdf" },
      { id: "b", name: "b.pdf" },
    ];
    expect(mergeFiles(sent, dropped).map((file) => file.id)).toEqual(["a", "b", "c"]);
    expect(mergeFiles([], sent)).toEqual(sent);
  });
});

describe("a file that is read before core's answer to its attach reaches the window", () => {
  const view = (state: AttachmentView["state"]): AttachmentView => ({ id: "f1", name: "esercizio.jpg", kind: "photo", size: 559_000, state });

  it("keeps the state core announced: the answer to the attach is older than the announcement and never takes its place", async () => {
    const drafts = createDraftFiles(store());
    // A small photo is fitted in the same turn of the event loop: core announces it ready (`chats.attachment`), and only
    // then does the answer to the attach arrive, still carrying the reading it was made with.
    const queue = createAttachQueue(drafts, async () => {
      drafts.views.put(view("ready"));
      return view("reading");
    });
    await queue.attach("", ["/x/esercizio.jpg"]);
    expect(drafts.views.get()["f1"]).toMatchObject({ state: "ready" });
  });

  it("takes the answer when nothing was announced, which is how every file gets its first view", async () => {
    const drafts = createDraftFiles(store());
    const queue = createAttachQueue(drafts, async () => view("reading"));
    await queue.attach("", ["/x/esercizio.jpg"]);
    expect(drafts.views.get()["f1"]).toMatchObject({ state: "reading" });
  });
});

describe("the new chat's draft when another new chat is asked for over it", () => {
  const file = (id: string) => ({ id, name: `${id}.pdf`, path: `/tmp/${id}.pdf` });
  const setup = () => {
    const s = store();
    const drafts = createDraftFiles(s);
    return { s, drafts, chats: newChatDrafts(drafts, s, () => false) };
  };

  it("goes with the entry it was written at, so the new one starts empty and Back finds it", () => {
    const { s, drafts, chats } = setup();
    chats.show("a");
    s.setItem("pyxis-draft", "Bozza");
    s.setItem("pyxis-subject", JSON.stringify({ kind: "subject", name: "Analisi 1" }));
    drafts.files.set("", [file("f1"), file("f2")]);
    expect(chats.holds()).toBe(true);
    chats.park("a");
    chats.show("b", true);
    expect(s.getItem("pyxis-draft")).toBeNull();
    expect(s.getItem("pyxis-subject")).toBeNull();
    expect(drafts.files.get("")).toEqual([]);
    expect(chats.holds()).toBe(false);
    // Typed in the second new chat, then Back to the first: each finds its own.
    s.setItem("pyxis-draft", "Seconda");
    chats.show("a");
    expect(s.getItem("pyxis-draft")).toBe("Bozza");
    expect(JSON.parse(s.getItem("pyxis-subject")!)).toEqual({ kind: "subject", name: "Analisi 1" });
    expect(drafts.files.get("").map((item) => item.id)).toEqual(["f1", "f2"]);
    // Forward again.
    chats.show("b", true);
    expect(s.getItem("pyxis-draft")).toBe("Seconda");
    expect(drafts.files.get("")).toEqual([]);
    // The second one emptied, Back and Forward again: it stays empty.
    s.removeItem("pyxis-draft");
    chats.show("a");
    expect(s.getItem("pyxis-draft")).toBe("Bozza");
    chats.show("b", true);
    expect(s.getItem("pyxis-draft")).toBeNull();
    expect(drafts.files.get("")).toEqual([]);
  });

  it("follows the student to the new chat page from anywhere else, as before, and parks nothing that is empty", () => {
    const { s, drafts, chats } = setup();
    chats.show("a");
    drafts.files.set("", [file("f1")]);
    // From the Library, Nuova chat opens another entry: no draft waits there, so the one in the composer stays.
    chats.show("c");
    expect(drafts.files.get("").map((item) => item.id)).toEqual(["f1"]);
    drafts.files.set("", []);
    chats.park("c");
    expect([...s.data.keys()].filter((key) => key.includes("new@"))).toEqual([]);
  });

  it("counts files still being attached as something the composer holds", () => {
    const s = store();
    const drafts = createDraftFiles(s);
    expect(newChatDrafts(drafts, s, () => true).holds()).toBe(true);
  });
});
