import { describe, expect, it } from "vitest";

import type { SystemPromptPart } from "../contracts.ts";
import { afterCompaction, heldAtLaunch, instructionChanges, instructionParts, launchSystemText, withChanges, withInstructionsNote } from "./held-instructions.ts";

const part = (id: string, text: string, volatile = false): SystemPromptPart => ({ id, label: id[0]!.toUpperCase() + id.slice(1), text, volatile });

describe("held instructions", () => {
  const persona = part("persona", "You are Testy.");
  const memory = part("memory", "Likes tea.", true);
  const plan = part("plan", "Use the browser.", true);

  it("sends every volatile part once at launch, in the launch form", () => {
    const held = heldAtLaunch("You are Testy.", [persona, memory, plan]);
    const changes = instructionChanges(held, [persona, memory, plan]);
    expect(changes.changed.map((p) => p.id)).toEqual(["memory", "plan"]);
    const text = withInstructionsNote("hi", held, changes);
    expect(text).toMatch(/^<system-reminder>\nThis part of your instructions changes from turn to turn/);
    expect(text).toContain('<part name="Memory">\nLikes tea.\n</part>');
    expect(text.endsWith("\n\nhi")).toBe(true);
  });

  it("sends only the part that changed once the conversation holds the rest", () => {
    const launched = heldAtLaunch("You are Testy.", [persona, memory, plan]);
    const held = withChanges(launched, instructionChanges(launched, [persona, memory, plan]));
    const busier = part("plan", "Use the computer.", true);
    const changes = instructionChanges(held, [persona, memory, busier]);
    expect(changes.changed).toEqual([busier]);
    const text = withInstructionsNote("next", held, changes);
    expect(text).toMatch(/^<system-reminder>\nThese parts of your instructions changed/);
    expect(text).not.toContain("Likes tea.");
    expect(withInstructionsNote("same", withChanges(held, changes), instructionChanges(withChanges(held, changes), [persona, memory, busier]))).toBe("same");
  });

  it("names a part that is gone and forgets it", () => {
    const held = heldAtLaunch("x", [persona, plan]);
    const sent = withChanges(held, instructionChanges(held, [persona, plan]));
    const changes = instructionChanges(sent, [persona]);
    expect(changes.removed).toEqual([plan]);
    expect(withInstructionsNote("", sent, changes)).toContain('<part name="Plan">\nThis part no longer applies.\n</part>');
    expect(withChanges(sent, changes).holds.has("plan")).toBe(false);
  });

  it("forgets the volatile parts after a compaction, so the next message carries them again", () => {
    const held = heldAtLaunch("x", [persona, memory]);
    const sent = withChanges(held, instructionChanges(held, [persona, memory]));
    expect(instructionChanges(sent, [persona, memory]).changed).toEqual([]);
    expect(instructionChanges(afterCompaction(sent), [persona, memory]).changed).toEqual([memory]);
  });

  it("re-sends the mentions part on a tagged turn even when unchanged", () => {
    const mentions = part("mentions", "The user named Ana.", true);
    const held = heldAtLaunch("x", [persona, mentions]);
    const sent = withChanges(held, instructionChanges(held, [persona, mentions]));
    expect(instructionChanges(sent, [persona, mentions]).changed).toEqual([]);
    expect(instructionChanges(sent, [persona, mentions], true).changed).toEqual([mentions]);
  });

  it("keeps the earlier note wording for a turn that only splits its prompt in two", () => {
    const parts = instructionParts({ systemStable: "You are Testy.", systemVolatile: "Your memory:\nlikes tea" })!;
    const held = heldAtLaunch("You are Testy.", parts);
    const launch = withInstructionsNote("one", held, instructionChanges(held, parts));
    expect(launch).toMatch(/^<system-reminder>\nThis part of your instructions changes from turn to turn, so it arrives here instead of in the system prompt\. It replaces any earlier copy:\n\nYour memory:\nlikes tea\n<\/system-reminder>\n\none$/);
    const sent = withChanges(held, instructionChanges(held, parts));
    const later = instructionParts({ systemStable: "You are Testy.", systemVolatile: "Your memory:\nlikes coffee" })!;
    expect(withInstructionsNote("two", sent, instructionChanges(sent, later))).toMatch(/^<system-reminder>\nThis part of your instructions changed since this session started\. It replaces the earlier copy:\n\nYour memory:\nlikes coffee/);
  });

  it("launches with the stable parts named, or with the stable half as it is for a turn without named parts", () => {
    expect(launchSystemText([persona, memory, part("setup", "Set yourself up.")], "unused")).toBe('<part name="Persona">\nYou are Testy.\n</part>\n\n<part name="Setup">\nSet yourself up.\n</part>');
    expect(launchSystemText(instructionParts({ systemStable: "You are Testy.", systemVolatile: "x" }), "You are Testy.")).toBe("You are Testy.");
    expect(launchSystemText(null, "Plain.")).toBe("Plain.");
  });

  it("has no parts for a turn that does not split its prompt", () => {
    expect(instructionParts({})).toBeNull();
  });
});
