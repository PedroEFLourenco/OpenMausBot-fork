// Homes replace the upstream audience for a recorded agent. Unrecorded bots stay on bot-visibility.
import type { BotAdmit, Viewer } from "./bot-visibility.ts";
import type { ForkHomes } from "./fork-homes.ts";

/** Null leaves the set on upstream rules: homes off, a cloud team, a hosted workspace, or a server admin (`kind: "all"`). */
export function homesAdmit(
  homes: ForkHomes,
  viewer: Pick<Viewer, "kind" | "email">,
  flags: { cloudTeam: boolean; hosted: boolean },
): BotAdmit | null {
  if (flags.cloudTeam || flags.hosted || !homes.enabled()) return null;
  if (viewer.kind === "all") return null;
  if (!homes.readable()) return () => "hide";
  const person = viewer.email ? homes.personOf({ email: viewer.email }) : null;
  return (id) => {
    if (!homes.resource(id, "agent")) return "defer";
    if (!person) return "hide";
    return homes.seesAgent(person, id) ? "show" : "hide";
  };
}
