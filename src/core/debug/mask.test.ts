import { beforeAll, afterEach, describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { homePattern, maskText, maskValue, namePattern, setMaskHome, setMaskName, setRedact } from "./mask";

beforeAll(async () => {
  // The engine module hands cli-funnel's redact over as it loads, as it does in the app.
  const { redact } = await import("../engine/funnel");
  setRedact(redact);
});

afterEach(() => {
  setMaskName(null);
  setMaskHome(homedir());
});

describe("log masking", () => {
  it("removes API keys, tokens, cookies and auth headers", () => {
    const out = maskText(
      [
        '{"api_key":"abc123","token":"t-999","note":"kept"}',
        "OPENAI_API_KEY=sk-live-abcdefghijklmnop",
        "Authorization: Bearer eyJhbGciOi.payload.sig",
        "x-api-key: plain-key-value",
        "Cookie: session=s3cr3t-cookie; theme=dark",
        "set-cookie: id=another-cookie",
      ].join("\n"),
    );
    for (const secret of ["abc123", "t-999", "sk-live", "eyJhbGciOi", "s3cr3t-cookie", "another-cookie", "plain-key-value"]) expect(out).not.toContain(secret);
    expect(out).toContain('"note":"kept"');
  });

  it("masks a field named like a secret whole, and everything under env and headers", () => {
    expect(maskValue({ password: "p", env: { PATH: "/bin" }, headers: { accept: "json" }, model: "sonnet" })).toEqual({
      password: "[redacted]",
      env: { PATH: "[redacted]" },
      headers: { accept: "[redacted]" },
      model: "sonnet",
    });
  });

  it("masks email addresses and keeps package names and versions", () => {
    const out = maskText("from anna.rossi@studenti.polito.it about @types/node and react@19.1.0");
    expect(out).not.toContain("anna.rossi");
    expect(out).toContain("[email]");
    expect(out).toContain("@types/node");
    expect(out).toContain("react@19.1.0");
  });

  it("writes the home folder as ~, with either slash and inside JSON, but not a longer folder name", () => {
    setMaskHome("/home/anna");
    expect(maskText("open /home/anna/Pyxis/logs")).toBe("open ~/Pyxis/logs");
    expect(maskText("/home/annabella/x")).toBe("/home/annabella/x");
    setMaskHome("C:\\Users\\anna");
    expect(maskText(JSON.stringify({ path: "C:\\Users\\anna\\Documents" }))).toBe('{"path":"~\\\\Documents"}');
    expect(maskText("C:/Users/anna/Documents")).toBe("~/Documents");
  });

  it("masks the profile's name as a whole word, each word of it too, and leaves Pyxis and PoliTost readable", () => {
    setMaskName("Anna Maria Bianchi");
    const out = maskText("Ciao Anna Maria Bianchi! Bianchi wrote to Annalisa in PoliTost Pyxis");
    expect(out).toBe("Ciao [name]! [name] wrote to Annalisa in PoliTost Pyxis");
    setMaskName("Pyxis");
    expect(maskText("Pyxis 0.5")).toBe("Pyxis 0.5");
    setMaskName("Tost");
    expect(maskText("PoliTost Pyxis, by Tost")).toBe("PoliTost Pyxis, by [name]");
  });

  it("leaves a name too short to mask alone", () => {
    expect(namePattern("Al")).toBeNull();
    expect(homePattern("/")).toBeNull();
  });

  it("masks keys before cli-funnel's redact is handed over", async () => {
    const { setRedact: set } = await import("./mask");
    const { redact } = await import("../engine/funnel");
    set(null as unknown as typeof redact);
    try {
      expect(maskText("key sk-ant-api03-abcdefghijklmnop here")).not.toContain("abcdefghijklmnop");
    } finally {
      set(redact);
    }
  });
});
