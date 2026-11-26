// The volatile half of a bot's instructions rides in a new session's first
// user message (prompt-split.ts withVolatileNote, launch form) so the system
// prompt file stays the same for every session of the bot, and in a warm
// session's next message when it changed. Fakes fold it back into "the system
// prompt" they record and drop it from "the prompt", so a test reads both as
// the model receives them.
const LAUNCH_NOTE = /^<system-reminder>\nThis part of your instructions changes from turn to turn, so it arrives here instead of in the system prompt\. It replaces any earlier copy:\n\n([\s\S]*?)\n<\/system-reminder>(?:\n\n)?/;
const CHANGED_NOTE = /^<system-reminder>\n(?:This part of your instructions changed since this session started\. It replaces the earlier copy|These parts of your instructions changed since this session started\. Each one replaces the part with the same name; a part not listed here is unchanged):\n\n([\s\S]*?)\n<\/system-reminder>(?:\n\n)?/;
const ANY_NOTE = /<system-reminder>\n(This part of your instructions changes from turn to turn|This part of your instructions changed since this session started|These parts of your instructions changed since this session started)[^\n]*:\n\n([\s\S]*?)\n<\/system-reminder>/;
const PART = /<part name="([^"]*)">\n([\s\S]*?)\n<\/part>/g;
const PART_REMOVED = "This part no longer applies.";

/** What the notes a conversation received so far say about its instructions, part by part after `held`: a part's text,
 * PART_REMOVED for a part that no longer applies, "" for a note's whole body when it names no parts. Null when `text`
 * carries no instructions note. */
export function foldInstructionsNote(held: ReadonlyMap<string, string>, text: string): Map<string, string> | null {
  const note = ANY_NOTE.exec(text);
  if (!note) return null;
  const next = new Map(held);
  const parts = [...note[2]!.matchAll(PART)];
  if (!parts.length) return next.set("", note[2]!);
  for (const [, name, body] of parts) next.set(name!, body!);
  return next;
}

/** The instructions as the model reads them: a system prompt file of named parts with every note applied, or the file
 * followed by the latest notes when it names no parts. */
export function effectiveInstructions(file: string, notes: ReadonlyMap<string, string>): string {
  const parts = new Map([...file.matchAll(PART)].map(([, name, body]) => [name!, body!]));
  const noted = [...notes].filter(([, body]) => body !== PART_REMOVED);
  if (!parts.size) return noted.length ? `${file}\n\n${noted.map(([, body]) => body).join("\n\n")}` : file;
  for (const [name, body] of notes) {
    if (body === PART_REMOVED) parts.delete(name);
    else parts.set(name, body);
  }
  return [...parts.values()].reduce((text, body) => !text || /^\s/.test(body) ? text + body : `${text}\n\n${body}`, "");
}

/** The text a user message carries, its text blocks joined. */
export function promptText(prompt: unknown): string {
  const content = (prompt as { message?: { content?: unknown } } | null)?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
}

function splitNote<T>(pattern: RegExp, prompt: T): { note: string | null; prompt: T } {
  const message = (prompt as { message?: { content?: unknown } } | null)?.message;
  const content = message?.content;
  const strip = (text: string) => {
    const match = pattern.exec(text);
    return match ? { note: match[1]!, text: text.slice(match[0].length) } : null;
  };
  if (typeof content === "string") {
    const split = strip(content);
    if (split) return { note: split.note, prompt: { ...prompt, message: { ...message, content: split.text } } as T };
  } else if (Array.isArray(content)) {
    const at = content.findIndex((block: { type?: unknown; text?: unknown }) => block?.type === "text" && typeof block.text === "string");
    const split = at >= 0 ? strip(String(content[at].text)) : null;
    if (split) {
      const next = content.map((block, i) => (i === at ? { ...block, text: split.text } : block)).filter((_block, i) => i !== at || split.text);
      return { note: split.note, prompt: { ...prompt, message: { ...message, content: next } } as T };
    }
  }
  return { note: null, prompt };
}

export function splitLaunchNote<T>(prompt: T): { note: string | null; prompt: T } {
  return splitNote(LAUNCH_NOTE, prompt);
}

export function splitChangedNote<T>(prompt: T): { note: string | null; prompt: T } {
  return splitNote(CHANGED_NOTE, prompt);
}
