// Export and import of bots and departments as one local file, with no network. The file holds the template folder
// the app already shares (bot.md or team.md, skills, pictures: server/share.ts) plus each bot's setup: its model,
// voice, habits, tools and permissions, and which skills and routines were on. Import adds the template through
// /api/share/import, then applies each bot's setup through the routes the bot's own settings page uses, so every value
// is checked as if the person had set it by hand. No key, token, password or path on this computer is written.
import { api } from "@/state/api";

export const EXPORT_FORMAT = "openmaus.fork-export";
export const EXPORT_VERSION = 1;
export const EXPORT_EXTENSION = ".ombot.json";
const MAX_FILE_BYTES = 12 * 1024 * 1024;

/** Settings that shape how a bot works and never widen what it may do. */
export const SETTING_FIELDS = [
  "memoryEnabled", "memoryUpkeep", "parkDirectMessages", "cacheKeepWarm", "recordBrowserSteps", "checkWork",
  "voiceNotes", "voiceNoteEveryReply", "liveVoice", "toolsOff",
] as const;
/** Settings on the bot's profile route. */
export const PROFILE_FIELDS = ["voice", "speakReplies", "replyStyle", "notifications"] as const;
/** Settings that decide what a bot may do without asking. Applied only when the person says so on import. */
export const PERMISSION_FIELDS = [
  "approvalMode", "autoApprove", "alwaysAllow", "toolScope", "browser", "outbound", "xResearch", "composio",
  "connectorTools", "connectorScopes", "phoneApps", "mcpServers",
] as const;
/** Model choices that name an engine on the exporting computer: the import picks this computer's engine of the same kind. */
const MODEL_FIELDS = ["fallback", "memoryModel", "helperModel"] as const;

type Bag = Record<string, unknown>;

export interface ModelChoice { engine: string; instanceId: string; model?: string; effort?: string; variant?: string }

export interface AgentSetup {
  name: string;
  settings: Bag;
  profile: Bag;
  permissions: Bag;
  model?: ModelChoice;
  models: Partial<Record<(typeof MODEL_FIELDS)[number], unknown>>;
  skillsOn: string[];
}

export interface ExportFile {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  kind: "bot" | "department";
  name: string;
  exportedAt: string;
  files: Record<string, string>;
  setup: { agents: AgentSetup[]; routines: Array<{ bot: string; name: string; enabled: boolean }> };
}

interface Instance { instanceId: string; driverKind: string }
interface BotView extends Bag { id: string; name: string; section?: string; hidden?: boolean; modelSelection?: Bag }
interface RoutineView { id: string; name: string; botId: string; enabled: boolean }

const pick = (bot: Bag, fields: readonly string[]) => Object.fromEntries(fields.filter((field) => bot[field] !== undefined).map((field) => [field, bot[field]]));

async function instances(): Promise<Instance[]> {
  return (await api<{ instances?: Instance[] }>("/api/instances")).instances ?? [];
}

function modelChoice(selection: Bag | undefined, engines: Instance[]): ModelChoice | undefined {
  const instanceId = typeof selection?.instanceId === "string" ? selection.instanceId : null;
  if (!instanceId) return undefined;
  const engine = engines.find((each) => each.instanceId === instanceId)?.driverKind ?? instanceId;
  return { engine, instanceId, ...pick(selection!, ["model", "effort", "variant"]) } as ModelChoice;
}

/** This computer's engine for a choice made elsewhere: the same engine if it is here, else one of the same kind. */
export function localInstance(choice: { engine: string; instanceId: string }, engines: Instance[]): string | null {
  return engines.find((each) => each.instanceId === choice.instanceId)?.instanceId
    ?? engines.find((each) => each.driverKind === choice.engine)?.instanceId ?? null;
}

/** A model choice that names an engine, with that engine's kind beside it so another computer can map it. */
function portableModels(bot: Bag, engines: Instance[]): AgentSetup["models"] {
  const out: AgentSetup["models"] = {};
  for (const field of MODEL_FIELDS) {
    const value = bot[field];
    if (value === undefined) continue;
    if (value && typeof value === "object" && typeof (value as Bag).instanceId === "string") {
      const id = (value as Bag).instanceId as string;
      out[field] = { ...(value as Bag), engine: engines.find((each) => each.instanceId === id)?.driverKind ?? id };
    } else {
      out[field] = value;
    }
  }
  return out;
}

function remapModels(models: AgentSetup["models"], engines: Instance[]): Bag {
  const out: Bag = {};
  for (const [field, value] of Object.entries(models)) {
    if (value && typeof value === "object" && typeof (value as Bag).instanceId === "string") {
      const { engine, ...rest } = value as Bag & { engine?: string };
      const local = localInstance({ engine: String(engine ?? ""), instanceId: String(rest.instanceId) }, engines);
      if (local) out[field] = { ...rest, instanceId: local };
    } else {
      out[field] = value;
    }
  }
  return out;
}

function fileName(name: string): string {
  return `${name.trim().replace(/[^\p{L}\p{N} _-]+/gu, "").replace(/\s+/g, "-").slice(0, 60) || "export"}${EXPORT_EXTENSION}`;
}

/** The export of one bot or one department, built from the template folder and each bot's setup. */
export async function buildExport(target: { botId: string } | { department: string }): Promise<{ file: ExportFile; fileName: string }> {
  const card = await api<{ id: string; name?: string }>("/api/share/export", { method: "POST", body: JSON.stringify(target) });
  const { files } = await api<{ files: Record<string, string> }>(`/api/fork/share/${card.id}/files`);
  const all = (await api<{ bots: BotView[] }>("/api/bots")).bots;
  const bots = "botId" in target
    ? all.filter((bot) => bot.id === target.botId)
    : all.filter((bot) => !bot.hidden && (bot.section?.trim() ?? "") === target.department);
  const engines = await instances();
  const agents: AgentSetup[] = [];
  for (const bot of bots) {
    const skills = await api<{ skills?: Array<{ name: string; enabled?: boolean }> }>(`/api/bots/${bot.id}/skills`).catch(() => ({ skills: [] }));
    agents.push({
      name: bot.name,
      settings: pick(bot, SETTING_FIELDS),
      profile: pick(bot, PROFILE_FIELDS),
      permissions: pick(bot, PERMISSION_FIELDS),
      ...(modelChoice(bot.modelSelection, engines) ? { model: modelChoice(bot.modelSelection, engines)! } : {}),
      models: portableModels(bot, engines),
      skillsOn: (skills.skills ?? []).filter((skill) => skill.enabled !== false).map((skill) => skill.name),
    });
  }
  const ids = new Map(bots.map((bot) => [bot.id, bot.name]));
  const routines = ((await api<{ routines?: RoutineView[] }>("/api/routines").catch(() => ({ routines: [] }))).routines ?? [])
    .filter((routine) => ids.has(routine.botId))
    .map((routine) => ({ bot: ids.get(routine.botId)!, name: routine.name, enabled: routine.enabled }));
  const name = "botId" in target ? bots[0]?.name ?? card.name ?? "Bot" : target.department;
  const file: ExportFile = {
    format: EXPORT_FORMAT, version: EXPORT_VERSION, kind: "botId" in target ? "bot" : "department", name,
    exportedAt: new Date().toISOString(), files, setup: { agents, routines },
  };
  return { file, fileName: fileName(name) };
}

/** Hands the file to the person: the desktop app asks where to save it. */
export function saveExport(file: ExportFile, name: string): void {
  const blob = new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** The file, checked for shape; a sentence when it is not an export from this fork. */
export function parseExport(text: string): ExportFile | string {
  if (text.length > MAX_FILE_BYTES) return "This file is larger than 12 MB.";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "This file is not an OpenMausBot export.";
  }
  const file = value as Partial<ExportFile>;
  if (file?.format !== EXPORT_FORMAT) return "This file is not an OpenMausBot export.";
  if (file.version !== EXPORT_VERSION) return "This export was made by a different version of this fork.";
  if (file.kind !== "bot" && file.kind !== "department") return "This export names no bot or department.";
  if (!file.files || typeof file.files !== "object" || Object.values(file.files).some((each) => typeof each !== "string")) return "This export has no readable template.";
  if (!file.setup || !Array.isArray(file.setup.agents) || !Array.isArray(file.setup.routines)) return "This export has no bot setup.";
  return file as ExportFile;
}

/** What an import would change, for the preview: per bot, the settings and the permissions it carries. */
export function describeExport(file: ExportFile) {
  return {
    kind: file.kind,
    name: file.name,
    bots: file.setup.agents.map((agent) => ({
      name: agent.name,
      model: agent.model ? `${agent.model.engine}${agent.model.model ? ` · ${agent.model.model}` : ""}` : null,
      settings: [...Object.keys(agent.profile), ...Object.keys(agent.settings), ...Object.keys(agent.models)],
      permissions: Object.keys(agent.permissions),
      skillsOn: agent.skillsOn.length,
    })),
    routines: file.setup.routines.length,
    routinesOn: file.setup.routines.filter((routine) => routine.enabled).length,
  };
}

export interface ImportReport {
  name: string;
  bots: number;
  applied: string[];
  skipped: string[];
}

async function patchEach(path: string, values: Bag, label: string, report: ImportReport) {
  for (const [field, value] of Object.entries(values)) {
    try {
      await api(path, { method: "PATCH", body: JSON.stringify({ [field]: value }) });
      report.applied.push(`${label}: ${field}`);
    } catch (error) {
      report.skipped.push(`${label}: ${field} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

/** Adds the export's bots, then gives each the setup it had. Permissions and routines follow the person's choice. */
export async function importExport(file: ExportFile, options: { permissions: boolean; routines: boolean }): Promise<ImportReport> {
  const added = await api<{ name: string; bots: BotView[]; routines?: RoutineView[] }>("/api/share/import", { method: "POST", body: JSON.stringify({ files: file.files }) });
  const report: ImportReport = { name: added.name, bots: added.bots.length, applied: [], skipped: [] };
  const engines = await instances();
  const remaining = [...added.bots];
  for (const [index, agent] of file.setup.agents.entries()) {
    const bot = remaining.find((each) => each.name === agent.name) ?? added.bots[index];
    if (!bot) {
      report.skipped.push(`${agent.name}: no bot was added for it`);
      continue;
    }
    remaining.splice(remaining.indexOf(bot), 1);
    const label = bot.name;
    if (Object.keys(agent.profile).length) {
      try {
        await api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify(agent.profile) });
        report.applied.push(`${label}: ${Object.keys(agent.profile).join(", ")}`);
      } catch (error) {
        report.skipped.push(`${label}: profile settings (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (agent.model) {
      const instanceId = localInstance(agent.model, engines);
      if (instanceId) {
        try {
          await api(`/api/bots/${bot.id}/model`, { method: "PATCH", body: JSON.stringify({ instanceId, ...pick(agent.model as unknown as Bag, ["model", "effort", "variant"]) }) });
          report.applied.push(`${label}: model`);
        } catch (error) {
          report.skipped.push(`${label}: model (${error instanceof Error ? error.message : String(error)})`);
        }
      } else {
        report.skipped.push(`${label}: model (no ${agent.model.engine} engine on this computer; the default model stays)`);
      }
    }
    await patchEach(`/api/bots/${bot.id}`, { ...agent.settings, ...remapModels(agent.models, engines) }, label, report);
    if (options.permissions) await patchEach(`/api/bots/${bot.id}`, agent.permissions, label, report);
    else if (Object.keys(agent.permissions).length) report.skipped.push(`${label}: permissions (you chose not to apply them)`);
    for (const skill of agent.skillsOn) {
      try {
        await api(`/api/bots/${bot.id}/skills/${encodeURIComponent(skill)}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
      } catch {
        report.skipped.push(`${label}: skill ${skill}`);
      }
    }
    if (agent.skillsOn.length) report.applied.push(`${label}: ${agent.skillsOn.length} skills on`);
  }
  if (options.routines) {
    const names = new Map(added.bots.map((bot) => [bot.id, bot.name]));
    for (const routine of added.routines ?? []) {
      const wanted = file.setup.routines.find((each) => each.name === routine.name && names.get(routine.botId)?.startsWith(each.bot) && each.enabled);
      if (!wanted || routine.enabled) continue;
      try {
        await api(`/api/routines/${routine.id}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
        report.applied.push(`routine ${routine.name}: on`);
      } catch (error) {
        report.skipped.push(`routine ${routine.name} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }
  return report;
}
