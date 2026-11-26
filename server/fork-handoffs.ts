// Routine and deep hand-offs: each bot may have a cheaper routine model beside its own (deep) one, and the Chief picks
// the depth of each hand-off (coordinate_bots `depth`). The routine choice lives in the fork's own fork-bots.json, so
// an upstream update never touches it.
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ModelSelection } from "./contracts.ts";

export type HandoffDepth = "routine" | "deep";
export const HANDOFF_DEPTHS: readonly HandoffDepth[] = ["routine", "deep"];

export interface RoutineChoice {
  model: string;
  effort?: string;
  variant?: string;
}

const KEPT_DEPTHS = 5_000;
const depthScope = new AsyncLocalStorage<HandoffDepth>();
const depths = new Map<string, HandoffDepth>();

/** Runs `send` so every hand-off it creates is recorded at `depth`. */
export function withHandoffDepth<T>(depth: HandoffDepth | undefined, send: () => T): T {
  return depth ? depthScope.run(depth, send) : send();
}

/** Called where a hand-off is created: it keeps the depth of the coordinate_bots call that made it. */
export function noteHandoffCreated(id: string): void {
  const depth = depthScope.getStore();
  if (!depth) return;
  depths.set(id, depth);
  if (depths.size > KEPT_DEPTHS) depths.delete(depths.keys().next().value!);
}

export function handoffDepth(id: string | undefined): HandoffDepth {
  return (id && depths.get(id)) || "deep";
}

const file = (dataDir: string) => join(dataDir, "fork-bots.json");

function readAll(dataDir: string): Record<string, { routine?: RoutineChoice }> {
  if (!existsSync(file(dataDir))) return {};
  try {
    const parsed = JSON.parse(readFileSync(file(dataDir), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, { routine?: RoutineChoice }> : {};
  } catch {
    return {};
  }
}

export function routineChoice(dataDir: string, botId: string): RoutineChoice | null {
  const routine = readAll(dataDir)[botId]?.routine;
  return routine && typeof routine.model === "string" && routine.model ? routine : null;
}

export function routineChoices(dataDir: string): Record<string, RoutineChoice> {
  return Object.fromEntries(Object.entries(readAll(dataDir)).flatMap(([botId, entry]) => entry.routine?.model ? [[botId, entry.routine]] : []));
}

export function setRoutineChoice(dataDir: string, botId: string, routine: RoutineChoice | null): void {
  const all = readAll(dataDir);
  if (routine) all[botId] = { ...all[botId], routine };
  else if (all[botId]) delete all[botId].routine;
  mkdirSync(dirname(file(dataDir)), { recursive: true });
  const temp = `${file(dataDir)}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file(dataDir));
}

/** The bot as one hand-off runs it: on its routine model when the Chief asked for routine work and the bot has one.
 * The routine model is one of the same engine's models, so the thread's session carries on. */
export function withHandoffModel<T extends { id: string; modelSelection: ModelSelection }>(
  bot: T | null | undefined, handoffId: string | undefined, dataDir: string,
  offers: (instanceId: string, model: string, effort?: string) => boolean,
): T | null | undefined {
  if (!bot || handoffDepth(handoffId) !== "routine") return bot;
  const routine = routineChoice(dataDir, bot.id);
  if (!routine || !offers(bot.modelSelection.instanceId, routine.model, routine.effort)) return bot;
  const modelSelection: ModelSelection = {
    instanceId: bot.modelSelection.instanceId, model: routine.model,
    ...(routine.effort ? { effort: routine.effort as ModelSelection["effort"] } : {}),
    ...(routine.variant ? { variant: routine.variant } : {}),
  };
  return { ...bot, modelSelection };
}

interface ReaderBot { id: string; name: string; threadId: string; modelSelection: ModelSelection }
interface ReaderInstance {
  instanceId: string;
  driverKind: string;
  generateText?(prompt: string, options?: { model?: string; timeoutMs?: number; onUsage?: (usage: ReaderUsage) => void }): Promise<string>;
}
interface ReaderUsage { model: string; input?: number; output?: number; cachedInput?: number; costUsd?: number }

export const READER_TIMEOUT_MS = 180_000;

/** read_document's engine side: the bot's own engine, on its routine model when it has one, else the engine's own
 * quick-call model. Usage is booked to the bot like any other helper call. */
export function createForkReader(deps: {
  dataDir: string;
  bot(botId: string): ReaderBot | null | undefined;
  instance(instanceId: string): ReaderInstance | null | undefined;
  book(row: Record<string, unknown>, complete: boolean, threadId: string): void;
  assertWithinBudget(): void;
}) {
  return {
    async read(botId: string, prompt: string): Promise<{ text: string } | { error: string }> {
      const bot = deps.bot(botId);
      const instance = bot ? deps.instance(bot.modelSelection.instanceId) : undefined;
      if (!bot || !instance?.generateText) {
        return { error: "This bot's engine has no cheaper one-shot model, so read_document is not available here. Read the file yourself." };
      }
      try {
        deps.assertWithinBudget();
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
      const routine = routineChoice(deps.dataDir, botId);
      try {
        const text = await instance.generateText(prompt, {
          ...(routine ? { model: routine.model } : {}),
          timeoutMs: READER_TIMEOUT_MS,
          onUsage: (usage) => deps.book({
            botId: bot.id, botName: bot.name, threadId: `reader-${bot.id}`, instanceId: instance.instanceId, driverKind: instance.driverKind,
            model: usage.model, input: usage.input ?? 0, output: usage.output ?? 0,
            ...(usage.cachedInput !== undefined ? { cachedInput: usage.cachedInput } : {}),
            costUsd: usage.costUsd ?? null, trigger: { kind: "bot", botId: bot.id },
          }, usage.input !== undefined && usage.output !== undefined, bot.threadId),
        });
        return text.trim() ? { text } : { error: "The reader returned nothing. Read the file yourself." };
      } catch (error) {
        return { error: `The reader could not finish (${error instanceof Error ? error.message : String(error)}). Read the file yourself.` };
      }
    },
  };
}
