// Homes helpers index.ts would otherwise keep inline. The composition root stays in index.ts.
import { homeForCreatedBot, type ForkHomes } from "./fork-homes.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { ForkHomesRouteDeps } from "./routes/fork-homes.ts";

export function homesTurnSettings(homes: ForkHomes, bot: { id: string; modelSelection: { instanceId: string; model: string } }): Record<string, unknown> | undefined {
  if (!homes.enabled()) return undefined;
  const match = homes.modelForSelection(bot.id, bot.modelSelection);
  const settings = homes.settingsForTurn(bot.id, match?.id ?? null);
  return Object.keys(settings).length ? settings : undefined;
}

export function homesTurnRefusal(homes: ForkHomes, bot: { id: string; modelSelection: { instanceId: string; model: string } }): string | null {
  return homes.selectionRefusal(bot.id, bot.modelSelection);
}

export function recordCreatedHome(homes: ForkHomes, bot: { id: string; name: string; visibility?: unknown }, auth: RequestAuth, flags: { cloudTeam: boolean; hosted: boolean }): void {
  if (flags.cloudTeam || flags.hosted || auth.kind !== "session" || !auth.session.email) return;
  const email = auth.session.email.trim().toLowerCase();
  const decided = homeForCreatedBot(bot.visibility, { userId: email, serverAdmin: auth.scopes.includes("admin") });
  if (!decided.ok) throw Object.assign(new Error(decided.reason), { status: 400 });
  homes.homeAgent(bot.id, email, decided.home, bot.name);
}

export function homesRouteDeps(input: {
  homes: ForkHomes;
  cloudTeam: boolean;
  hosted: boolean;
  signInAllowList(): { admins: readonly string[]; members: readonly string[] };
  sessions: {
    list(): readonly { email?: string }[];
    membershipChanged(): void;
    issue(row: { label: string; scopes: ["client"]; email: string; userId: string }): { token: string };
  };
  publicOrigin(): string | null;
  saveSignIn(next: { admins: string[]; members: string[] }): void;
  installSkill: ForkHomesRouteDeps["installSkill"];
  bot: NonNullable<ForkHomesRouteDeps["bot"]>;
}): ForkHomesRouteDeps {
  const { homes } = input;
  return {
    homes,
    person: (auth) => auth.kind === "session" && auth.session.email ? homes.personOf({ email: auth.session.email }) : null,
    serverAdmin: (auth) => auth.scopes.includes("admin") && !input.cloudTeam && !input.hosted,
    accountExists: (email) => {
      const address = email.trim().toLowerCase();
      if (!address) return true;
      const list = input.signInAllowList();
      const listed = (value: string) => value.trim().toLowerCase() === address;
      if (list.admins.some(listed) || list.members.some(listed)) return true;
      return input.sessions.list().some((session) => session.email?.trim().toLowerCase() === address);
    },
    publicOrigin: input.publicOrigin,
    ensureMember: (email) => {
      const list = input.signInAllowList();
      if (list.members.includes(email) || list.admins.includes(email)) return;
      input.saveSignIn({ admins: [...list.admins], members: [...list.members, email] });
      input.sessions.membershipChanged();
    },
    issue: (row) => input.sessions.issue({ label: row.label, scopes: ["client"], email: row.email, userId: row.email }),
    installSkill: input.installSkill,
    bot: input.bot,
  };
}
