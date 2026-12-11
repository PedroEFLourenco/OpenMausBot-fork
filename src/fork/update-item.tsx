// The sidebar's update row in the fork's build. The official app updater is off here, so the row tells of an official
// update the nightly check found, or a prepared one, and opens Settings > Custom settings, where the person decides.
// Its labels are English only, like every word of the fork, so an upstream update never conflicts with the catalogs.
import { ArrowDownToLine, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { ForkUpdateStatus } from "../../electron/fork-update-control.mjs";
import type { UpdateEntry } from "@/components/SidebarProfileMenu";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { api } from "@/state/api";
import { useStore } from "@/state/store";

type State = ForkUpdateStatus["state"];

const READ_EVERY_MS = 10 * 60 * 1000;
const STATUS_EVENT = "omb:fork-update-status";

const LABEL: Partial<Record<State, string>> = {
  available: "Official update ready to prepare",
  ready: "Update ready to install",
};

/** Settings > Custom settings tells the sidebar each status it reads, so the row follows a click at once. */
export function announceForkUpdate(state: State): void {
  window.dispatchEvent(new CustomEvent<State>(STATUS_EVENT, { detail: state }));
}

export function forkUpdateEntry(state: State | null, openSettings: () => void): UpdateEntry | null {
  const label = state ? LABEL[state] : undefined;
  if (!state || !label) return null;
  return {
    phase: "available",
    pending: false,
    label,
    item: {
      key: "update",
      label,
      icon: state === "ready" ? <ArrowDownToLine size={16} aria-hidden="true" /> : <RefreshCw size={16} aria-hidden="true" />,
      attention: true,
      attentionTone: "accent",
      onSelect: openSettings,
    },
  };
}

/** `official`: the app updater's own row, which stands while the fork has nothing to tell. `menuOpen`: the account menu
 * is open, so the row reads the status again. */
export function useForkUpdateItem(official: UpdateEntry | null, menuOpen: boolean): UpdateEntry | null {
  const { dispatch } = useStore();
  const [state, setState] = useState<State | null>(null);
  const here = Boolean(window.ogb) && !window.ogb?.remoteClient?.active && pageIsThisComputer();

  useEffect(() => {
    if (!here) return;
    const heard = (event: Event) => setState((event as CustomEvent<State>).detail);
    window.addEventListener(STATUS_EVENT, heard);
    return () => window.removeEventListener(STATUS_EVENT, heard);
  }, [here]);

  useEffect(() => {
    if (!here) return;
    let active = true;
    const read = () => void api<{ update: ForkUpdateStatus }>("/api/fork/update", { background: true })
      .then((answer) => { if (active) setState(answer.update.state); })
      .catch(() => {});
    read();
    const timer = setInterval(read, READ_EVERY_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [here, menuOpen]);

  return forkUpdateEntry(here ? state : null, () => dispatch({ type: "toggleAppSettings", open: true, section: "custom" })) ?? official;
}
