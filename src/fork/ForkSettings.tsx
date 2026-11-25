// Settings > Privacy and updates: the fork's network guard and its updater (server/routes/fork.ts). The fork's words
// are English only and live here, outside the translated catalogs, so an upstream update never conflicts with them.
import { useCallback, useEffect, useState } from "react";
import type { EgressMode, ForkSettings as Settings } from "../../electron/fork-build.mjs";
import type { EgressLogEntry } from "../../electron/fork-egress-policy.mjs";
import type { ForkUpdateStatus } from "../../electron/fork-update-control.mjs";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "@/components/SettingsPrimitives";
import { Select } from "@/components/Select";
import { api } from "@/state/api";
import { TransferSettings } from "./TransferSettings";

interface ForkView {
  build: boolean;
  settings: Settings;
  effectiveMode: Exclude<EgressMode, "auto">;
  approvedCount: number;
  hosts: Array<EgressLogEntry & { allowed: boolean }>;
  update: ForkUpdateStatus;
  log: string;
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
  ready: "An update is built and ready to install.",
  review: "The update calls new hosts. Approve them or skip this update.",
  conflict: "The update has conflicts that were not fixed.",
  failed: "The last update attempt failed.",
  installing: "Installing…",
  installed: "The update is installed.",
};

const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

function modeLine(view: ForkView): string {
  const { mode, blockFrom } = view.settings.egress;
  const always = "Trackers and the vendor's Cloud stay blocked unless the guard is off.";
  if (mode === "off") return "The guard is off: the app may reach any host.";
  if (mode === "auto" && view.effectiveMode === "log") return `Unknown hosts are logged${blockFrom ? ` until ${day(blockFrom)}` : ""}, then blocked. ${always}`;
  if (view.effectiveMode === "block") return `Hosts outside the ${view.approvedCount} reviewed ones and your own are blocked. ${always}`;
  return `Unknown hosts are logged, never blocked. ${always}`;
}

export function ForkSettings() {
  const [view, setView] = useState<ForkView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await api<ForkView>("/api/fork"));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  const busy = view?.update.state === "running" || view?.update.state === "installing";
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => void load(), 4_000);
    return () => clearInterval(timer);
  }, [busy, load]);

  const send = async (path: string, method: "PUT" | "POST", body?: unknown) => {
    try {
      const next = await api<ForkView | { ok: true }>(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
      if ("settings" in next) setView(next);
      else await load();
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  if (!view) return error ? <SettingsGroup label="Privacy and updates" block="fork"><p className="px-4 text-[13px] text-ink-secondary">{error}</p></SettingsGroup> : null;
  const { settings, update } = view;
  const seen = view.hosts.filter((entry) => !entry.allowed || entry.blocked).slice(0, 30);
  const approve = (host: string, allow: boolean) => void send("/api/fork/hosts", "POST", { host, allow });

  return <>
    <SettingsGroup label="Privacy and updates" block="fork"
      description="This build comes from your fork. It takes the official source, keeps your privacy and token changes, and checks them before it installs."
      footnote={error ?? undefined}>
      <SettingsRows selectWidth={240}>
        <SettingRow title="Network guard" subtitle={modeLine(view)}>
          <Select size="sm" className="w-full max-w-[240px]" aria-label="Network guard" value={settings.egress.mode}
            onChange={(event) => void send("/api/fork/settings", "PUT", { egress: { mode: event.target.value as EgressMode } })}>
            {(["auto", "log", "block", "off"] as const).map((mode) => <option key={mode} value={mode}>{MODE_LABEL[mode]}</option>)}
          </Select>
        </SettingRow>
        <SettingRow title="Official updates" subtitle={[STATE_LABEL[update.state] ?? update.state, update.message, update.version && `Version ${update.version}.`,
          update.upstreamSubject && `Latest official change: ${update.upstreamSubject}`, update.fixedByClaude && "Claude Code fixed conflicts in this update.",
          update.finishedAt && `Finished ${day(update.finishedAt)}.`].filter(Boolean).join(" ")}>
          {update.state === "ready"
            ? <button type="button" className="ui-button" onClick={() => void send("/api/fork/update/install", "POST")}>Install and restart</button>
            : <button type="button" className="ui-button" disabled={busy} onClick={() => void send("/api/fork/update/prepare", "POST")}>{busy ? "Working…" : "Check and prepare"}</button>}
        </SettingRow>
        {(update.conflicts?.length ?? 0) > 0 && (
          <SettingRow title="Files in conflict" subtitle={update.conflicts!.join(", ")}>{null}</SettingRow>
        )}
        {(update.newHosts ?? []).map((host) => (
          <SettingRow key={host} title={host} subtitle="New host in this update">
            <button type="button" className="ui-button" onClick={() => approve(host, true)}>Approve</button>
          </SettingRow>
        ))}
        <SettingRow title="Prepare updates every night" subtitle="At 03:30 the updater merges the official source, checks it and builds it. It installs only when you click Install.">
          <Switch checked={settings.updates.nightly} aria-label="Prepare updates every night"
            onClick={() => void send("/api/fork/settings", "PUT", { updates: { nightly: !settings.updates.nightly } })} />
        </SettingRow>
        <SettingRow title="Fix conflicts with Claude Code" subtitle="When the official source conflicts with your changes, Claude Code on this Mac resolves them under the fork's rules. Every check must pass before a build is offered.">
          <Switch checked={settings.updates.fixConflicts} aria-label="Fix conflicts with Claude Code"
            onClick={() => void send("/api/fork/settings", "PUT", { updates: { fixConflicts: !settings.updates.fixConflicts } })} />
        </SettingRow>
        <SettingRow title="Update log" subtitle={settings.updates.repo ? `Source: ${settings.updates.repo}` : "Install once with pnpm fork:install to link the source folder."}>
          <button type="button" className="ui-button" onClick={() => setShowLog((open) => !open)}>{showLog ? "Hide" : "Show"}</button>
        </SettingRow>
        {showLog && <pre className="max-h-64 overflow-auto whitespace-pre-wrap px-4 pb-3 text-[11px] leading-4 text-ink-secondary">{view.log || "Nothing logged yet."}</pre>}
      </SettingsRows>
    </SettingsGroup>
    <TransferSettings />
    {seen.length > 0 && (
      <SettingsGroup label="Hosts the guard saw" block="fork-hosts" description="Hosts outside the reviewed list. Approve a host you trust; trackers and the vendor's Cloud cannot be approved.">
        <SettingsRows>
          {seen.map((entry) => (
            <SettingRow key={entry.host} title={entry.host}
              subtitle={`${entry.blocklisted ? "On the block list" : entry.blocked ? "Blocked" : "Logged"} · ${entry.count}× · last ${day(entry.lastSeen)} · from ${entry.sources.join(", ")}`}>
              {!entry.blocklisted && <button type="button" className="ui-button" onClick={() => approve(entry.host, !entry.allowed)}>{entry.allowed ? "Remove" : "Approve"}</button>}
            </SettingRow>
          ))}
        </SettingsRows>
      </SettingsGroup>
    )}
  </>;
}
