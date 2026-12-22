// Settings > Custom settings: the fork's updater, its earlier versions, its network guard (server/routes/fork.ts) and
// export and import (TransferSettings). The fork's words are English only and live here, outside the translated
// catalogs, so an upstream update never conflicts with them.
import { useCallback, useEffect, useState } from "react";
import type { EgressMode, ForkSettings as Settings } from "../../electron/fork-build.mjs";
import type { EgressLogEntry, HeldHost } from "../../electron/fork-egress-policy.mjs";
import type { FixerChoice } from "../../electron/fork-fixers.mjs";
import type { ForkUpdateStatus, ForkVersion, InstalledBuild } from "../../electron/fork-update-control.mjs";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "@/components/SettingsPrimitives";
import { Select } from "@/components/Select";
import { api } from "@/state/api";
import { FixerRows } from "./FixerRows";
import { TransferSettings } from "./TransferSettings";
import { announceForkUpdate } from "./update-item";
import { waitingForStart, type StartedFrom } from "./update-wait";

interface ForkView {
  build: boolean;
  settings: Settings;
  effectiveMode: Exclude<EgressMode, "auto">;
  approvedCount: number;
  hosts: Array<EgressLogEntry & { allowed: boolean }>;
  held: Array<HeldHost & { unblocked: boolean }>;
  update: ForkUpdateStatus;
  installed: InstalledBuild | null;
  versions: ForkVersion[];
  log: string;
  fixers: FixerChoice[];
  fixerDefault: string;
  fixerTakesOver: string[];
}

const MODE_LABEL: Record<EgressMode, string> = {
  auto: "Log for a week, then block",
  log: "Log only",
  block: "Block unknown hosts",
  off: "Off",
};

const STATE_LABEL: Record<ForkUpdateStatus["state"], string> = {
  idle: "No update checked yet.",
  running: "Preparing an update…",
  current: "Up to date with the official source.",
  available: "An official update is ready to be prepared.",
  ready: "An update is built and ready to install.",
  review: "An earlier update stopped at new hosts. Prepare it again: new hosts are now held blocked.",
  conflict: "The update has conflicts that were not fixed.",
  failed: "The last update attempt failed. See the log.",
  installing: "Installing…",
  installed: "The update is installed.",
};

const PREPARABLE = new Set<ForkUpdateStatus["state"]>(["available", "review", "conflict", "failed"]);

const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
const short = (commit: string | null | undefined) => (commit ? commit.slice(0, 9) : "");

function conflictProgress(update: ForkUpdateStatus): string | undefined {
  if (!update.conflictPhase) return undefined;
  const phase = update.conflictPhase === "reviewing" ? "Reviewing merge conflicts" : "Fixing merge conflicts";
  const turn = update.conflictTurn ?? 1;
  const round = update.conflictRound;
  return round && round > 1 ? `${phase} · turn ${turn} · round ${round}` : `${phase} · turn ${turn}`;
}

function workingHint(update: ForkUpdateStatus): string | undefined {
  const progress = conflictProgress(update);
  const step = update.step && !progress?.includes(update.step) ? update.step : undefined;
  return [progress, step].filter(Boolean).join(" · ") || undefined;
}

function PrepareProgressBar({ value }: { value: number }) {
  const percent = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div
      className="mt-2 h-1.5 overflow-hidden rounded-full bg-control"
      role="progressbar"
      aria-label="Update progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <div className="ui-progress-value h-full rounded-full bg-accent" style={{ transform: `scaleX(${percent / 100})` }} />
    </div>
  );
}

function versionLine(entry: { version?: string; commit?: string | null; label?: string | null }): string {
  const kind = entry.label === "official" ? "Official app" : "Fork build";
  return `${kind} ${entry.version ?? ""}${entry.commit ? ` · ${short(entry.commit)}` : ""}`.trim();
}

function modeLine(view: ForkView): string {
  const { mode, blockFrom } = view.settings.egress;
  const always = "Trackers and the vendor's Cloud stay blocked unless the guard is off.";
  if (mode === "off") return "The guard is off: the app may reach any host.";
  if (mode === "auto" && view.effectiveMode === "log") return `Unknown hosts are logged${blockFrom ? ` until ${when(blockFrom)}` : ""}, then blocked. ${always}`;
  if (view.effectiveMode === "block") return `Hosts outside the ${view.approvedCount} reviewed ones and your own are blocked. ${always}`;
  return `Unknown hosts are logged, never blocked. ${always}`;
}

export function ForkSettings() {
  const [view, setView] = useState<ForkView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [startedFrom, setStartedFrom] = useState<StartedFrom | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api<ForkView>("/api/fork"));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (view) announceForkUpdate(view.update.state); }, [view]);
  const busy = view?.update.state === "running" || view?.update.state === "installing" || waitingForStart(startedFrom, view?.update.updatedAt, Date.now());
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => void load(), 4_000);
    return () => clearInterval(timer);
  }, [busy, load]);

  const send = async (path: string, method: "PUT" | "POST", body?: unknown) => {
    try {
      const next = await api<ForkView | { ok: true }>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      if ("settings" in next) setView(next);
      else await load();
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  if (!view) return error ? <SettingsGroup label="Updates" block="fork-updates"><p className="px-4 text-[13px] text-ink-secondary">{error}</p></SettingsGroup> : null;
  const { settings, update } = view;
  const heldNames = new Set(view.held.map((entry) => entry.host));
  const seen = view.hosts.filter((entry) => !heldNames.has(entry.host) && (!entry.allowed || entry.blocked)).slice(0, 30);
  const approve = (host: string, allow: boolean) => void send("/api/fork/hosts", "POST", { host, allow });
  const startUpdate = (path: string, body?: unknown) => {
    setStartedFrom({ updatedAt: update.updatedAt, at: Date.now() });
    void send(path, "POST", body);
  };
  const conflictHint = conflictProgress(update);
  const preparing = update.state === "running" || update.state === "installing";
  const preparePercent = typeof update.prepareProgress === "number" ? update.prepareProgress : 0;
  const updateLine = [STATE_LABEL[update.state] ?? update.state, update.state === "running" && conflictHint, update.state !== "conflict" && update.message, update.version && `Version ${update.version}.`,
    update.state === "available" && update.behind && `${update.behind} new official ${update.behind === 1 ? "commit" : "commits"}.`,
    update.upstreamSubject && `Latest official change: ${update.upstreamSubject}.`, (update.fixedBy ?? (update.fixedByClaude && "Claude Code")) && `${update.fixedBy ?? "Claude Code"} fixed conflicts in this update.`,
    (update.heldHosts?.length ?? 0) > 0 && `New official hosts held blocked: ${update.heldHosts!.join(", ")}.`,
    update.finishedAt && `Finished ${when(update.finishedAt)}.`, update.checkedAt && `Checked ${when(update.checkedAt)}.`,
    update.notice].filter(Boolean).join(" ");

  return <>
    <SettingsGroup label="Updates" block="fork-updates" footnote={error ?? undefined}
      description="This build comes from your fork. Check for updates only looks at the official source. Prepare update merges it into your fork, keeps your privacy and token changes, runs the checks and builds the app, with the AI you choose if conflict fixing is on. Nothing installs until you click Install and restart.">
      <SettingsRows selectWidth={240}>
        <SettingRow title="Official updates" subtitle={<>{updateLine}{preparing ? <PrepareProgressBar value={preparePercent} /> : null}</>}>
          {update.state === "ready"
            ? <button type="button" className="ui-button" onClick={() => startUpdate("/api/fork/update/install")}>Install and restart</button>
            : busy
              ? <button type="button" className="ui-button" disabled title={workingHint(update) ?? "Preparing an update…"}>Working…</button>
              : <>
                <button type="button" className="ui-button" onClick={() => startUpdate("/api/fork/update/check")}>Check for updates</button>
                {PREPARABLE.has(update.state) && <button type="button" className="ui-button" onClick={() => startUpdate("/api/fork/update/prepare")}>Prepare update</button>}
              </>}
        </SettingRow>
        {update.state === "conflict" && update.message && <SettingRow title="Why conflict fixing failed" subtitle={update.message}>{null}</SettingRow>}
        {(update.conflicts?.length ?? 0) > 0 && <SettingRow title="Files in conflict" subtitle={update.conflicts!.join(", ")}>{null}</SettingRow>}
        <SettingRow title="Check for updates every night" subtitle="At 03:30 the updater looks at the official source and tells you here and in the sidebar when an update is ready to be prepared. It never prepares or installs one.">
          <Switch checked={settings.updates.nightlyCheck} aria-label="Check for updates every night"
            onClick={() => void send("/api/fork/settings", "PUT", { updates: { nightlyCheck: !settings.updates.nightlyCheck } })} />
        </SettingRow>
        <SettingRow title="Fix conflicts with AI"
          subtitle="The AI you choose below keeps every fork feature when an update takes the official source, including a merge with no conflicts. Every check must pass before a build is offered."
          message={update.state === "running" && conflictHint ? conflictHint : undefined}>
          <Switch checked={settings.updates.fixConflicts} aria-label="Fix conflicts with AI"
            onClick={() => void send("/api/fork/settings", "PUT", { updates: { fixConflicts: !settings.updates.fixConflicts } })} />
        </SettingRow>
        {settings.updates.fixConflicts && <FixerRows fixer={settings.updates.fixer} choices={view.fixers ?? []} fallback={view.fixerDefault ?? "Claude Code"} takesOver={view.fixerTakesOver ?? []}
          choose={(fixer) => void send("/api/fork/settings", "PUT", { updates: { fixer } })} />}
        <SettingRow title="Update log" subtitle={settings.updates.repo ? `Source folder: ${settings.updates.repo}` : "Install once with pnpm fork:install to link the source folder."}>
          <button type="button" className="ui-button" onClick={() => setShowLog((open) => !open)}>{showLog ? "Hide" : "Show"}</button>
        </SettingRow>
        {showLog && <pre className="max-h-64 overflow-auto whitespace-pre-wrap px-4 pb-3 text-[11px] leading-4 text-ink-secondary">{view.log || "Nothing logged yet."}</pre>}
      </SettingsRows>
    </SettingsGroup>

    <SettingsGroup label="Earlier versions" block="fork-versions"
      description="Each install keeps the builds it replaces (the last 3). Roll back when something goes wrong; the build you leave is kept too, so you can come back. An older version may refuse data that a newer one has already changed.">
      <SettingsRows>
        <SettingRow title="Installed now" subtitle={view.installed ? `${versionLine(view.installed)}${view.installed.installedAt ? ` · since ${when(view.installed.installedAt)}` : ""}` : "Not recorded yet."}>{null}</SettingRow>
        {view.versions.length === 0 && <SettingRow title="No earlier version yet" subtitle="The next install keeps the build it replaces here.">{null}</SettingRow>}
        {view.versions.map((entry) => (
          <SettingRow key={entry.id} title={versionLine(entry)} subtitle={`Kept ${when(entry.savedAt)}${entry.appName ? ` · ${entry.appName}` : ""}`}>
            {confirming === entry.id
              ? <>
                <button type="button" className="ui-button" onClick={() => setConfirming(null)}>Cancel</button>
                <button type="button" className="ui-button" disabled={busy} onClick={() => { setConfirming(null); startUpdate("/api/fork/update/rollback", { id: entry.id }); }}>Quit and roll back</button>
              </>
              : <button type="button" className="ui-button" disabled={busy} onClick={() => setConfirming(entry.id)}>Roll back…</button>}
          </SettingRow>
        ))}
      </SettingsRows>
    </SettingsGroup>

    <SettingsGroup label="Network guard" block="fork-guard"
      description="The guard covers the app's server and its own windows. Engines such as Claude Code, and the bots' browser windows, keep their own network.">
      <SettingsRows selectWidth={240}>
        <SettingRow title="Network guard" subtitle={modeLine(view)}>
          <Select size="sm" className="w-full max-w-[240px]" aria-label="Network guard" value={settings.egress.mode}
            onChange={(event) => void send("/api/fork/settings", "PUT", { egress: { mode: event.target.value as EgressMode } })}>
            {(["auto", "log", "block", "off"] as const).map((mode) => <option key={mode} value={mode}>{MODE_LABEL[mode]}</option>)}
          </Select>
        </SettingRow>
        {view.held.map((entry) => (
          <SettingRow key={entry.host} title={entry.host}
            subtitle={entry.unblocked
              ? `Unblocked by you. An official update started to call it on ${entry.heldAt}.`
              : `Blocked: an official update started to call it on ${entry.heldAt} (${entry.upstream}). The update was built to work without it.`}>
            <button type="button" className="ui-button" onClick={() => approve(entry.host, !entry.unblocked)}>{entry.unblocked ? "Block again" : "Unblock"}</button>
          </SettingRow>
        ))}
        {seen.length === 0 && <SettingRow title="Hosts the guard saw" subtitle="None yet: every connection went to a reviewed host or one you set up.">{null}</SettingRow>}
        {seen.map((entry) => (
          <SettingRow key={entry.host} title={entry.host}
            subtitle={`${entry.blocklisted ? "On the block list" : entry.blocked ? "Blocked" : "Logged"} · ${entry.count}× · last ${when(entry.lastSeen)} · from ${entry.sources.join(", ")}`}>
            {!entry.blocklisted && <button type="button" className="ui-button" onClick={() => approve(entry.host, !entry.allowed)}>{entry.allowed ? "Remove" : "Approve"}</button>}
          </SettingRow>
        ))}
      </SettingsRows>
    </SettingsGroup>

    <TransferSettings />
  </>;
}
