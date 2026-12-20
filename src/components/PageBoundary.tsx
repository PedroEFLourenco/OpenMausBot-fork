import { Component, type ErrorInfo, type ReactNode } from "react";

import { t } from "@/lib/i18n";

// Where a page crash happened, by a fixed word: the script file the failing component came from. A built page's
// component names are shortened by the minifier, but its files keep their module's name (App, SettingsModal, ...), and a
// component stack names the file each component came from. Only a name from CRASH_AREAS leaves; any other is "other".
const CRASH_AREAS = [
  "App", "index", "rail", "ActivityPanel", "AnnouncementsPage", "AppEventEditor", "BotSettingsDialog",
  "BrowserDesktop", "BrowserPanel", "BrowserProfilesManager", "CloudAddDialog", "CommandAllowlistDialog",
  "ComputerFilesPane", "ComputerPanel", "CookieImportDialog", "DataPanel", "DesktopViewer", "EnginesSettings",
  "FilesView", "GrokMoveDialog", "ImportDialog", "InboxPanel", "InspectorPanel", "KeyboardShortcutsModal",
  "LiveDesktop", "LocalVmWorkspace", "MacLocalControl", "MarkdownFilePreview", "MenuMotion", "NewBotDialog",
  "PhoneAppDialog", "PlacesRail", "PluginsPanel", "ProIntroduction", "PublishedAppsPage",
  "RemoteAgentSettingsPanel", "RoomPanel", "RoutinesPage", "SavedWorkflowsCard", "ServerPairingCard",
  "SettingsModal", "ShareBotDialog", "ShareTemplateDialog", "SignedInSites", "SkillBurgersPage",
  "TailnetComputers", "TeamDialog", "TeamFilesPage", "TeamLibraryPanel", "TeamMapPage", "TeamSettingsDialog",
  "ToolPageShell", "TraceView", "TriggersPage", "VisibilitySection", "VoiceSettings", "VoiceSetupDialog",
  "WebhookTrigger", "WhatChangedView", "WorksOnGrid",
] as const;
const KNOWN_AREAS = new Set<string>(CRASH_AREAS);
// A built chunk (`/assets/App-BM6OOWwA.js`) or a source module in development (`/src/components/App.tsx?t=1`).
const FRAME_FILE = /\/(?:assets\/([A-Za-z][\w.]*?)-[\w-]{8}\.js|src\/(?:[\w-]+\/)*([A-Za-z][\w.-]*?)\.tsx?)(?:[?#][^:)\s]*)?:\d+(?::\d+)?\)?\s*$/;
const FRAME_NAME = /^(?:at\s+)?([A-Za-z_$][\w$.]{0,39})(?=\s*\(|@|$)/;

/** The area of the component that threw: the first frame of React's component stack whose file it can name. */
function crashArea(componentStack: string | null | undefined): string {
  for (const line of String(componentStack ?? "").split("\n")) {
    const match = FRAME_FILE.exec(line.trim());
    if (!match) continue;
    const name = match[1] ?? match[2] ?? "";
    return KNOWN_AREAS.has(name) ? name : "other";
  }
  return "other";
}

/** The component that threw, as the first frame of React's component stack names it; null when that frame has no name. */
function crashComponent(componentStack: string | null | undefined): string | null {
  for (const line of String(componentStack ?? "").split("\n")) {
    const frame = line.trim();
    if (!frame) continue;
    return FRAME_NAME.exec(frame)?.[1] ?? null;
  }
  return null;
}

// React unmounts everything below a root that has no error boundary when a render or an effect throws (react.dev,
// "Catching rendering errors with an error boundary"), which left a page showing only the body's background.
export class PageBoundary extends Component<{ children: ReactNode }, { error: Error | null; where: string | null }> {
  state: { error: Error | null; where: string | null } = { error: null, where: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(_error: unknown, info: ErrorInfo) {
    const area = crashArea(info.componentStack);
    const component = crashComponent(info.componentStack);
    this.setState({ where: component ? t("page.broken.where", { area, component }) : t("page.broken.whereArea", { area }) });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="flex min-h-screen items-center justify-center p-6 text-center">
        <div className="max-w-md space-y-3">
          <h1 className="text-lg font-semibold">{t("page.broken.title")}</h1>
          <p className="text-sm opacity-75">{t("page.broken.body")}</p>
          <p className="break-words text-xs opacity-60">{this.state.error.message}</p>
          {this.state.where && <p data-crash-where="" className="break-words text-xs opacity-60">{this.state.where}</p>}
          <button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={() => location.reload()}>
            {t("page.broken.reload")}
          </button>
        </div>
      </div>
    );
  }
}
