import { describe, expect, it, vi } from "vitest";
import { coreRequests } from "./core-requests";

type Sent = { kind: string; id: string; name?: string };

function core() {
  const sent: Sent[] = [];
  return { sent, postMessage: (message: unknown) => void sent.push(message as Sent), names: () => sent.map((message) => message.name ?? message.kind) };
}

function setup() {
  const requests = coreRequests((message) => message.name?.startsWith("read") === true);
  const first = core();
  requests.connect(first);
  const outcome = (result: Promise<unknown>) => {
    const seen = vi.fn();
    result.then((value) => seen("ok", value), (error: { code: string; messageKey: string }) => seen(error.code, error.messageKey));
    return seen;
  };
  const answer = (port: ReturnType<typeof core>, name: string) => {
    const message = port.sent.find((entry) => entry.name === name)!;
    requests.answer(message.id, true, name, undefined);
  };
  return { requests, first, outcome, answer };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("requests to core", () => {
  it("sends what was asked before the first core was there", () => {
    const requests = coreRequests(() => false);
    void requests.send("write", {});
    const port = core();
    expect(requests.connect(port)).toBe(false);
    expect(port.names()).toEqual(["write"]);
  });

  it("after a crash sends the reads again and fails the writes, which could run twice", async () => {
    const { requests, outcome, answer } = setup();
    const read = outcome(requests.send("read", {}).result);
    const write = outcome(requests.send("write", {}).result);
    const next = core();
    expect(requests.connect(next)).toBe(true);
    expect(next.names()).toEqual(["read"]);
    answer(next, "read");
    await settled();
    expect(read).toHaveBeenCalledWith("ok", "read");
    expect(write).toHaveBeenCalledWith("core-restarted", "errors.coreRestarted");
  });

  it("holds every request while core is paused, writes too, and sends each one once", async () => {
    const { requests, first, outcome, answer } = setup();
    requests.pause("backup");
    const read = outcome(requests.send("read", {}).result);
    const write = outcome(requests.send("write", {}).result);
    expect(first.names()).toEqual([]);
    const next = core();
    expect(requests.connect(next)).toBe(false);
    expect(next.names()).toEqual(["read", "write"]);
    answer(next, "read");
    answer(next, "write");
    await settled();
    expect(read).toHaveBeenCalledWith("ok", "read");
    expect(write).toHaveBeenCalledWith("ok", "write");
  });

  it("a pause never reads as a crash: a write it cut short fails with its own error", async () => {
    const { requests, outcome } = setup();
    const write = outcome(requests.send("write", {}).result);
    const read = requests.send("read", {});
    requests.pause("backup");
    const next = core();
    expect(requests.connect(next)).toBe(false);
    expect(next.sent.map((message) => message.id)).toEqual([read.id]);
    await settled();
    expect(write).toHaveBeenCalledWith("core-paused", "errors.corePaused");
  });

  it.each(["restore", "wipe"] as const)("a change held during a %s does not reach the data that replaced it", async (why) => {
    const { requests, outcome } = setup();
    requests.pause(why);
    void requests.send("read", {});
    const write = outcome(requests.send("write", {}).result);
    const next = core();
    expect(requests.connect(next)).toBe(false);
    expect(next.names()).toEqual(["read"]);
    await settled();
    expect(write).toHaveBeenCalledWith("core-paused", "errors.corePaused");
  });

  it("a crash after a pause is a crash again", async () => {
    const { requests, outcome } = setup();
    requests.pause("backup");
    requests.connect(core());
    const write = outcome(requests.send("write", {}).result);
    expect(requests.connect(core())).toBe(true);
    await settled();
    expect(write).toHaveBeenCalledWith("core-restarted", "errors.coreRestarted");
  });

  it("goes on with the same core when it was not stopped after all", () => {
    const { requests, first } = setup();
    requests.pause("move");
    void requests.send("write", {});
    requests.resume();
    expect(first.names()).toEqual(["write"]);
  });

  it("a request cancelled while it waited is not sent", async () => {
    const { requests, outcome } = setup();
    requests.pause("backup");
    const { id, result } = requests.send("write", {}, () => undefined);
    const seen = outcome(result);
    requests.cancel(id);
    const next = core();
    requests.connect(next);
    expect(next.names()).toEqual([]);
    await settled();
    expect(seen).toHaveBeenCalledWith("aborted", "errors.aborted");
  });

  it("a core that cannot start fails what waits, and a later one gets none of it", async () => {
    const { requests, outcome } = setup();
    requests.pause("backup");
    const write = outcome(requests.send("write", {}).result);
    requests.unavailable();
    const next = core();
    expect(requests.connect(next)).toBe(false);
    expect(next.names()).toEqual([]);
    await settled();
    expect(write).toHaveBeenCalledWith("core-restarted", "errors.coreRestarted");
  });

  it("says that the page waits only while something does", () => {
    const { requests } = setup();
    const heard = vi.fn();
    requests.onWaiting(heard);
    requests.pause("backup");
    expect(heard.mock.calls).toEqual([[null]]);
    void requests.send("read", {}).result;
    expect(heard).toHaveBeenLastCalledWith("backup");
    requests.connect(core());
    expect(heard).toHaveBeenLastCalledWith(null);
  });
});
