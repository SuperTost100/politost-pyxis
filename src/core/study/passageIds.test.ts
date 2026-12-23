import { describe, expect, it } from "vitest";
import { snapPassageIds } from "./passageIds";

describe("passage ids in a model reply", () => {
  it("reads a passage id the model miscopied by a character or two as the id it was given", () => {
    // Passage ids are UUIDv7s that share their first characters; at low effort the model now and then writes 6aa6 for 6ab6.
    const ids = ["01a2a09c-6ab6-74df-87ec-2b2bbe4550e4", "01a2a09c-6aba-7d99-ad8e-dcbf90a15e06"];
    const reply = { questions: [{ passageIds: ["01a2a09c-6aa6-74df-87ec-2b2bbe4550e4", "01a2a09c-6a a6-74df-87ec-2b2bbe4550e4", ids[1]] }] };
    const snapped = snapPassageIds({ text: JSON.stringify(reply), structured: reply }, ids);
    const expected = { questions: [{ passageIds: [ids[0], ids[0], ids[1]] }] };
    expect(snapped.structured).toEqual(expected);
    expect(JSON.parse(snapped.text)).toEqual(expected);
    // An id far from every given one, or as close to two of them, stays as written, so the schema still refuses it.
    const far = { questions: [{ passageIds: ["01a2a09c-6a_placeholder", "01a2a09c-6abX-74df-87ec-2b2bbe4550e4"] }] };
    const twins = ["01a2a09c-6ab6-74df-87ec-2b2bbe4550e4", "01a2a09c-6ab7-74df-87ec-2b2bbe4550e4"];
    const near = { questions: [{ passageIds: ["01a2a09c-6ab8-74df-87ec-2b2bbe4550e4"] }] };
    expect(snapPassageIds({ text: "", structured: far }, ids).structured).toEqual({
      questions: [{ passageIds: ["01a2a09c-6a_placeholder", ids[0]] }],
    });
    expect(snapPassageIds({ text: "", structured: near }, twins).structured).toEqual(near);
  });

});
