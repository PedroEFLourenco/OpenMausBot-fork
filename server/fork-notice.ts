/** How much of a brief's wording may repeat the notice a bot received before sending it reads as passing that notice on. */
export const REPEAT_SHARE = 0.6;

const words = (text: string): Set<string> =>
  new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3));

/** Whether `brief` repeats `notice`: the share of their distinct words (three letters or more) the two have in common. */
export function repeatsNotice(notice: string, brief: string): boolean {
  const a = words(notice), b = words(brief);
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared / (a.size + b.size - shared) >= REPEAT_SHARE;
}
