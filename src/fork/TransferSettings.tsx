// Settings > General > Export and import: one bot or one department to a file, and back (src/fork/transfer.ts).
import { useEffect, useRef, useState } from "react";
import { SettingRow, SettingsGroup, SettingsRows } from "@/components/SettingsPrimitives";
import { Select } from "@/components/Select";
import { api } from "@/state/api";
import { buildExport, describeExport, EXPORT_EXTENSION, importExport, parseExport, saveExport, type ExportFile, type ImportReport } from "./transfer";

interface Choice { value: string; label: string }

function choicesOf(bots: Array<{ id: string; name: string; section?: string; hidden?: boolean }>): Choice[] {
  const shown = bots.filter((bot) => !bot.hidden);
  const departments = [...new Set(shown.map((bot) => bot.section?.trim()).filter((section): section is string => Boolean(section)))].sort();
  return [
    ...departments.map((section) => ({ value: `department:${section}`, label: `Department: ${section}` })),
    ...shown.map((bot) => ({ value: `bot:${bot.id}`, label: `Bot: ${bot.name}${bot.section ? ` (${bot.section})` : ""}` })),
  ];
}

export function TransferSettings() {
  const [choices, setChoices] = useState<Choice[]>([]);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState<ExportFile | null>(null);
  const [permissions, setPermissions] = useState(false);
  const [routines, setRoutines] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void api<{ bots: Array<{ id: string; name: string; section?: string; hidden?: boolean }> }>("/api/bots").then((answer) => {
      const next = choicesOf(answer.bots);
      setChoices(next);
      setChosen((current) => current || next[0]?.value || "");
    }).catch(() => setChoices([]));
  }, [report]);

  const exportChosen = async () => {
    const [kind, ...rest] = chosen.split(":");
    const value = rest.join(":");
    if (!value) return;
    setBusy("export");
    setMessage(null);
    try {
      const { file, fileName } = await buildExport(kind === "bot" ? { botId: value } : { department: value });
      saveExport(file, fileName);
      setMessage(`Exported ${file.setup.agents.length === 1 ? "1 bot" : `${file.setup.agents.length} bots`} to ${fileName}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    setReport(null);
    const parsed = parseExport(await file.text());
    if (typeof parsed === "string") {
      setMessage(parsed);
      setPending(null);
      return;
    }
    setMessage(null);
    setPermissions(false);
    setRoutines(false);
    setPending(parsed);
  };

  const runImport = async () => {
    if (!pending) return;
    setBusy("import");
    try {
      setReport(await importExport(pending, { permissions, routines }));
      setPending(null);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const preview = pending ? describeExport(pending) : null;
  const permissionCount = preview?.bots.reduce((total, bot) => total + bot.permissions.length, 0) ?? 0;

  return (
    <SettingsGroup label="Export and import" block="fork-transfer" footnote={message ?? undefined}
      description="Save a bot or a department to a file, with its role, instructions, skills, model, voice, habits and permissions. Import a file someone gave you. Nothing goes over the network; keys and passwords never go in the file.">
      <SettingsRows selectWidth={240}>
        <SettingRow title="Export to a file" subtitle="Routines and rooms of a department go with it. Connected apps travel as slots to connect again.">
          <Select size="sm" className="w-full max-w-[240px]" aria-label="Bot or department to export" value={chosen} onChange={(event) => setChosen(event.target.value)}>
            {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          </Select>
          <button type="button" className="ui-button" disabled={!chosen || busy !== null} onClick={() => void exportChosen()}>{busy === "export" ? "Exporting…" : "Export…"}</button>
        </SettingRow>
        <SettingRow title="Import from a file" subtitle={`An ${EXPORT_EXTENSION} file. Imported bots are added beside yours; nothing is replaced.`}>
          <input ref={input} type="file" accept=".json,application/json" className="hidden" aria-label="Export file to import"
            onChange={(event) => { void readFile(event.target.files?.[0]); event.target.value = ""; }} />
          <button type="button" className="ui-button" disabled={busy !== null} onClick={() => input.current?.click()}>Choose file…</button>
        </SettingRow>
        {preview && (
          <div data-fork-import-preview="" className="flex flex-col gap-2 px-4 py-3 text-[13px] leading-[18px]">
            <div className="text-ink">{preview.kind === "department" ? `Department "${preview.name}"` : `Bot "${preview.name}"`}</div>
            <ul className="flex flex-col gap-1 text-ink-secondary">
              {preview.bots.map((bot) => (
                <li key={bot.name}>
                  <span className="text-ink">{bot.name}</span>
                  {bot.model && ` · model ${bot.model}`}
                  {` · ${bot.settings.length} settings · ${bot.skillsOn} skills on`}
                  {bot.permissions.length > 0 && ` · permissions: ${bot.permissions.join(", ")}`}
                </li>
              ))}
            </ul>
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={permissions} disabled={!permissionCount} onChange={(event) => setPermissions(event.target.checked)} />
              <span>Apply the file's permissions ({permissionCount}). They decide what these bots may do without asking you. Apply them only for a file you trust.</span>
            </label>
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={routines} disabled={!preview.routinesOn} onChange={(event) => setRoutines(event.target.checked)} />
              <span>Turn on the routines that were on ({preview.routinesOn} of {preview.routines}). Otherwise they arrive paused.</span>
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className="ui-button" onClick={() => setPending(null)}>Cancel</button>
              <button type="button" className="ui-button" disabled={busy !== null} onClick={() => void runImport()}>{busy === "import" ? "Importing…" : "Import"}</button>
            </div>
          </div>
        )}
        {report && (
          <div data-fork-import-report="" className="flex flex-col gap-1 px-4 py-3 text-[13px] leading-[18px] text-ink-secondary">
            <div className="text-ink">Imported {report.bots === 1 ? "1 bot" : `${report.bots} bots`} into "{report.name}". {report.applied.length} settings applied.</div>
            {report.skipped.length > 0 && <div>Not applied: {report.skipped.join("; ")}</div>}
          </div>
        )}
      </SettingsRows>
    </SettingsGroup>
  );
}
