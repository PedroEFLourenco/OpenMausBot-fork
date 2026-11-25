import type { SendTurnInput, SystemPromptPart } from "../contracts.ts";
import { keyedStable, withRosterNote, withVolatileNote } from "./prompt-split.ts";

/** What one Claude process holds of its instructions: the parts its system prompt was launched with and, part by part,
 * what its conversation holds now. While the process lives, a changed part rides the next message alone, so the
 * provider's cached prefix stays valid. */
export interface HeldInstructions {
  key: string | null;
  launched: ReadonlyMap<string, SystemPromptPart>;
  holds: ReadonlyMap<string, SystemPromptPart>;
}

export interface InstructionChanges {
  changed: SystemPromptPart[];
  removed: SystemPromptPart[];
}

const DERIVED_STABLE = "stable";
const DERIVED_ROSTER = "roster";
const DERIVED_VOLATILE = "volatile";
const MENTIONS = "mentions";

/** The turn's instructions as parts, or null for a turn that does not split its system prompt. */
export function instructionParts(turn: Pick<SendTurnInput, "systemParts" | "systemStable" | "systemVolatile" | "systemRoster">): SystemPromptPart[] | null {
  if (turn.systemParts) return turn.systemParts.filter((part) => part.text.trim());
  if (typeof turn.systemStable !== "string") return null;
  const stable = keyedStable(turn) ?? "";
  return [
    { id: DERIVED_STABLE, label: "Standing instructions", text: stable, volatile: false },
    { id: DERIVED_ROSTER, label: "Team roster", text: turn.systemRoster ?? "", volatile: false },
    { id: DERIVED_VOLATILE, label: "Context", text: turn.systemVolatile ?? "", volatile: true },
  ].filter((part) => part.text.trim());
}

export function heldAtLaunch(key: string | null, parts: readonly SystemPromptPart[]): HeldInstructions {
  const launched = new Map(parts.filter((part) => !part.volatile).map((part) => [part.id, part]));
  return { key, launched, holds: launched };
}

/** Only the system prompt survives a compaction. */
export function afterCompaction(held: HeldInstructions): HeldInstructions {
  return { ...held, holds: held.launched };
}

export function instructionChanges(held: HeldInstructions, parts: readonly SystemPromptPart[], mentionTurn = false): InstructionChanges {
  const now = new Set(parts.map((part) => part.id));
  const forced = (part: SystemPromptPart) => mentionTurn && part.volatile && (part.id === MENTIONS || part.id === DERIVED_VOLATILE);
  return {
    changed: parts.filter((part) => held.holds.get(part.id)?.text !== part.text || forced(part)),
    removed: [...held.holds.values()].filter((part) => !now.has(part.id)),
  };
}

export function withChanges(held: HeldInstructions, changes: InstructionChanges): HeldInstructions {
  const holds = new Map(held.holds);
  for (const part of changes.removed) holds.delete(part.id);
  for (const part of changes.changed) holds.set(part.id, part);
  return { ...held, holds };
}

/** The text of a turn's message to a process that holds `held`, and what the process holds once it takes the message.
 * Null for a turn that does not split its system prompt. */
export function turnInstructions(held: HeldInstructions | null | undefined, parts: readonly SystemPromptPart[] | null, text: string, mentionTurn?: boolean): { text: string; holds: HeldInstructions } | null {
  if (!held || !parts) return null;
  const changes = instructionChanges(held, parts, mentionTurn);
  return { text: withInstructionsNote(text, held, changes), holds: withChanges(held, changes) };
}

/** What each recent Claude session holds, by session id; the least recently remembered session goes first past `max`. */
export function heldStore(max = 500) {
  const held = new Map<string, HeldInstructions>();
  const remember = (sessionId: string | null | undefined, value: HeldInstructions | null | undefined) => {
    if (!sessionId || !value) return;
    held.delete(sessionId);
    held.set(sessionId, value);
    if (held.size > max) held.delete(held.keys().next().value!);
  };
  return {
    get: (sessionId: string | null | undefined) => (sessionId ? held.get(sessionId) : undefined),
    remember,
    compacted: (sessionId: string | null | undefined) => {
      const value = sessionId ? held.get(sessionId) : undefined;
      if (value) remember(sessionId, afterCompaction(value));
    },
  };
}

const derived = (part: SystemPromptPart) => part.id === DERIVED_STABLE || part.id === DERIVED_ROSTER || part.id === DERIVED_VOLATILE;

export const PART_REMOVED = "This part no longer applies.";

function partBlock(part: SystemPromptPart, removed = false): string {
  return `<part name="${part.label.replace(/"/g, "'")}">\n${removed ? PART_REMOVED : part.text}\n</part>`;
}

/** The system prompt a new process launches with: the stable parts, each named, so a later note can say which one it
 * replaces. A turn that only splits its prompt in two launches with `fallback`, its stable half as it is. */
export function launchSystemText(parts: readonly SystemPromptPart[] | null, fallback: string | undefined): string | undefined {
  if (!parts || parts.every(derived)) return fallback;
  return parts.filter((part) => !part.volatile).map((part) => partBlock(part)).join("\n\n");
}

/** `text` with a note of the instruction changes in front, or `text` alone when nothing changed. */
export function withInstructionsNote(text: string, held: HeldInstructions, changes: InstructionChanges): string {
  const { changed, removed } = changes;
  if (!changed.length && !removed.length) return text;
  const holdsContext = [...held.holds.values()].some((part) => part.volatile);
  if ([...changed, ...removed].every(derived) && !changed.some((part) => part.id === DERIVED_STABLE) && !removed.some((part) => part.id === DERIVED_STABLE)) {
    const volatile = changed.find((part) => part.id === DERIVED_VOLATILE);
    const cleared = removed.some((part) => part.id === DERIVED_VOLATILE);
    const withContext = volatile ? withVolatileNote(text, volatile.text, !holdsContext) : cleared ? withVolatileNote(text, "") : text;
    const roster = changed.find((part) => part.id === DERIVED_ROSTER);
    const rosterGone = removed.some((part) => part.id === DERIVED_ROSTER);
    return roster || rosterGone ? withRosterNote(withContext, roster?.text ?? "", held.holds.get(DERIVED_ROSTER)?.text ?? "") : withContext;
  }
  const launch = !removed.length && changed.every((part) => part.volatile) && !holdsContext;
  const header = launch
    ? "This part of your instructions changes from turn to turn, so it arrives here instead of in the system prompt. It replaces any earlier copy:"
    : "These parts of your instructions changed since this session started. Each one replaces the part with the same name; a part not listed here is unchanged:";
  const body = [...changed.map((part) => partBlock(part)), ...removed.map((part) => partBlock(part, true))].join("\n\n");
  const note = `<system-reminder>\n${header}\n\n${body}\n</system-reminder>`;
  return text ? `${note}\n\n${text}` : note;
}
