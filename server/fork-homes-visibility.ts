// Wraps a VisibleSet so a recorded agent home also has to admit the person (fork-scopes canSee).
import type { VisibleSet } from "./bot-visibility.ts";
import type { ForkHomes } from "./fork-homes.ts";
import type { Person } from "./fork-scopes.ts";

/** When homes are off, or the person is a server admin, the set is unchanged. */
export function withHomesVisibility(set: VisibleSet, homes: ForkHomes, person: Person | null): VisibleSet {
  if (!person || person.serverAdmin || !homes.enabled()) return set;
  return new Proxy(set, {
    get(target, prop, receiver) {
      if (prop === "bot") {
        return (id: string) => target.bot(id) && homes.seesAgent(person, id);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
