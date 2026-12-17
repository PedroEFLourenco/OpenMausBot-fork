// Settings > People > Groups and invites: shared-server homes (server/fork-homes.ts). English only, like other fork UI.
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Loader2, Plus, RefreshCw } from "lucide-react";
import { SettingRow, SettingsGroup, SettingsRows } from "@/components/SettingsPrimitives";
import { Select } from "@/components/Select";
import { useCopyFeedback } from "@/lib/copy-text";
import { ApiError, api } from "@/state/api";

type GroupRole = "contributor" | "admin";

interface HomesGroup {
  id: string;
  name: string;
  members: Array<{ userId: string; role: GroupRole }>;
}

interface HomesInvite {
  id: string;
  email: string;
  grant: { groups?: Array<{ groupId: string; role: GroupRole }>; agents?: string[]; templates?: string[] };
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  label?: string;
}

interface HomesView {
  enabled: boolean;
  me: { userId: string; serverAdmin: boolean; groups: Array<{ groupId: string; role: GroupRole }> };
  groups: HomesGroup[];
  invites: HomesInvite[];
}

function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function groupName(groups: HomesGroup[], id: string): string {
  return groups.find((group) => group.id === id)?.name ?? id;
}

export function HomesSettings() {
  const [view, setView] = useState<HomesView | null>(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [groupNameDraft, setGroupNameDraft] = useState("");
  const [memberGroupId, setMemberGroupId] = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [memberRole, setMemberRole] = useState<GroupRole>("contributor");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteGroupId, setInviteGroupId] = useState("");
  const [inviteRole, setInviteRole] = useState<GroupRole>("contributor");
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const linkCopy = useCopyFeedback(inviteLink ?? "");
  const codeCopy = useCopyFeedback(inviteCode ?? "");

  const load = useCallback(async () => {
    try {
      const [homes, invites] = await Promise.all([
        api<{
          enabled: boolean;
          me: HomesView["me"];
          groups: HomesGroup[];
        }>("/api/homes"),
        api<{ invites: HomesInvite[] }>("/api/homes/invites").catch(() => ({ invites: [] as HomesInvite[] })),
      ]);
      setView({
        enabled: homes.enabled,
        me: homes.me,
        groups: homes.groups,
        invites: invites.invites,
      });
      setHidden(false);
      const adminGroupId = homes.groups.find((group) =>
        homes.me.serverAdmin || group.members.some((member) => member.userId === homes.me.userId && member.role === "admin"),
      )?.id ?? "";
      setMemberGroupId((current) => current || adminGroupId);
      setInviteGroupId((current) => current || adminGroupId);
      setMessage(null);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (error instanceof ApiError && error.status === 403) {
        setHidden(true);
        setView(null);
        return;
      }
      setMessage(text);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (hidden || !view) return null;

  const adminGroups = view.groups.filter((group) =>
    view.me.serverAdmin || group.members.some((member) => member.userId === view.me.userId && member.role === "admin"));
  const canCreateGroup = view.me.serverAdmin;
  const canInvite = adminGroups.length > 0 || view.me.serverAdmin;

  const createGroup = async () => {
    const name = groupNameDraft.trim();
    if (!name || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await api("/api/homes/groups", { method: "POST", body: JSON.stringify({ name }) });
      setGroupNameDraft("");
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const addMember = async () => {
    const email = memberEmail.trim().toLowerCase();
    if (!memberGroupId || !email || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await api(`/api/homes/groups/${encodeURIComponent(memberGroupId)}/members`, {
        method: "PUT",
        body: JSON.stringify({ userId: email, role: memberRole }),
      });
      setMemberEmail("");
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (groupId: string, userId: string) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await api(`/api/homes/groups/${encodeURIComponent(groupId)}/members`, {
        method: "DELETE",
        body: JSON.stringify({ userId }),
      });
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const createInvite = async () => {
    const email = inviteEmail.trim().toLowerCase();
    if (!email || busy) return;
    if (!inviteGroupId && !view.me.serverAdmin) {
      setMessage("Pick a group for the invite.");
      return;
    }
    setBusy(true);
    setMessage(null);
    setInviteLink(null);
    setInviteCode(null);
    try {
      const grant = inviteGroupId
        ? { groups: [{ groupId: inviteGroupId, role: inviteRole }] }
        : {};
      const answer = await api<{
        invite: HomesInvite;
        code: string;
        link: string | null;
      }>("/api/homes/invites", {
        method: "POST",
        body: JSON.stringify({ email, grant }),
      });
      setInviteEmail("");
      setInviteLink(answer.link);
      setInviteCode(answer.code);
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const createUser = async () => {
    const email = inviteEmail.trim().toLowerCase();
    if (!email || !inviteGroupId || busy || !view.me.serverAdmin) return;
    setBusy(true);
    setMessage(null);
    try {
      await api("/api/homes/users", {
        method: "POST",
        body: JSON.stringify({ email, grant: { groups: [{ groupId: inviteGroupId, role: inviteRole }] } }),
      });
      setInviteEmail("");
      setMessage(`Added ${email} to ${groupName(view.groups, inviteGroupId)}.`);
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const pending = view.invites.filter((invite) => !invite.usedAt && invite.expiresAt > Date.now());

  return (
    <SettingsGroup
      label="Groups and invites"
      block="homes"
      footnote={message ?? undefined}
      description="Groups share bots, models and templates. An invite is bound to one email; the person redeems it from their app with the one-time code."
      actions={
        <button type="button" className="ui-button" disabled={busy} onClick={() => void load()} aria-label="Refresh groups">
          {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
        </button>
      }
    >
      <SettingsRows selectWidth={220}>
        {canCreateGroup && (
          <SettingRow title="New group" subtitle="You become the group's admin. Members you add later share that group's resources.">
            <input
              value={groupNameDraft}
              onChange={(event) => setGroupNameDraft(event.target.value)}
              placeholder="Group name"
              aria-label="Group name"
              disabled={busy}
              className="min-w-[12rem] rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none disabled:opacity-50"
            />
            <button type="button" className="ui-button ui-button-primary" disabled={busy || !groupNameDraft.trim()} onClick={() => void createGroup()}>
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}Create
            </button>
          </SettingRow>
        )}

        {view.groups.length === 0 && (
          <SettingRow title="Groups" subtitle={canCreateGroup ? "No groups yet. Create one to share resources and send invites." : "No groups for you yet. Ask a server admin to invite you."}>
            {null}
          </SettingRow>
        )}

        {view.groups.map((group) => {
          const amAdmin = view.me.serverAdmin || group.members.some((member) => member.userId === view.me.userId && member.role === "admin");
          return (
            <div key={group.id} data-homes-group={group.id} className="flex flex-col gap-2 border-t-[0.5px] border-(--settings-edge) px-4 py-3 first:border-t-0">
              <div className="flex items-baseline justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-[14px] leading-5 text-ink">{group.name}</div>
                  <div className="text-[12px] leading-4 text-ink-secondary">{group.members.length === 1 ? "1 member" : `${group.members.length} members`}</div>
                </div>
              </div>
              <ul className="flex flex-col gap-1 text-[13px] leading-[18px]">
                {group.members.map((member) => (
                  <li key={member.userId} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-ink">{member.userId}<span className="text-ink-secondary"> · {member.role}</span></span>
                    {amAdmin && member.userId !== view.me.userId && (
                      <button type="button" className="ui-button" disabled={busy} onClick={() => void removeMember(group.id, member.userId)}>Remove</button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}

        {adminGroups.length > 0 && (
          <SettingRow title="Add a member" subtitle="Puts the address on the group now. Prefer an invite when they still need a sign-in link.">
            <Select size="sm" className="w-full max-w-[220px]" aria-label="Group" value={memberGroupId} onChange={(event) => setMemberGroupId(event.target.value)}>
              {adminGroups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </Select>
            <input
              value={memberEmail}
              onChange={(event) => setMemberEmail(event.target.value)}
              placeholder="Email"
              aria-label="Member email"
              disabled={busy}
              className="min-w-[12rem] rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none disabled:opacity-50"
            />
            <Select size="sm" aria-label="Role" value={memberRole} onChange={(event) => setMemberRole(event.target.value as GroupRole)}>
              <option value="contributor">Contributor</option>
              <option value="admin">Admin</option>
            </Select>
            <button type="button" className="ui-button" disabled={busy || !memberEmail.trim() || !memberGroupId} onClick={() => void addMember()}>Add</button>
          </SettingRow>
        )}

        {canInvite && (
          <SettingRow title="Invite by email" subtitle="The link names the address. The one-time code goes with it; only that inbox can redeem it.">
            <Select size="sm" className="w-full max-w-[220px]" aria-label="Invite group" value={inviteGroupId} onChange={(event) => setInviteGroupId(event.target.value)}>
              {view.me.serverAdmin && <option value="">No group yet</option>}
              {adminGroups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </Select>
            <input
              value={inviteEmail}
              onChange={(event) => setInviteEmail(event.target.value)}
              placeholder="Email"
              aria-label="Invite email"
              disabled={busy}
              className="min-w-[12rem] rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none disabled:opacity-50"
            />
            <Select size="sm" aria-label="Invite role" value={inviteRole} onChange={(event) => setInviteRole(event.target.value as GroupRole)}>
              <option value="contributor">Contributor</option>
              <option value="admin">Admin</option>
            </Select>
            <button type="button" className="ui-button ui-button-primary" disabled={busy || !inviteEmail.trim()} onClick={() => void createInvite()}>
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}Invite
            </button>
            {view.me.serverAdmin && inviteGroupId && (
              <button type="button" className="ui-button" disabled={busy || !inviteEmail.trim()} onClick={() => void createUser()}>Add without link</button>
            )}
          </SettingRow>
        )}

        {(inviteLink || inviteCode) && (
          <div data-homes-invite-result="" className="flex flex-col gap-2 px-4 py-3 text-[13px] leading-[18px]">
            {inviteLink && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-ink-secondary">{inviteLink}</span>
                <button type="button" className="ui-button" onClick={linkCopy.copy} aria-label="Copy invite link">
                  {linkCopy.state === "copied" ? <Check size={13} /> : <Copy size={13} />}
                  {linkCopy.state === "copied" ? "Copied" : "Copy link"}
                </button>
              </div>
            )}
            {inviteCode && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-ink-secondary">Code · <span className="font-mono text-ink">{inviteCode}</span></span>
                <button type="button" className="ui-button" onClick={codeCopy.copy} aria-label="Copy invite code">
                  {codeCopy.state === "copied" ? <Check size={13} /> : <Copy size={13} />}
                  {codeCopy.state === "copied" ? "Copied" : "Copy code"}
                </button>
              </div>
            )}
          </div>
        )}

        {pending.length > 0 && (
          <div data-homes-invites="" className="flex flex-col gap-1 border-t-[0.5px] border-(--settings-edge) px-4 py-3 text-[13px] leading-[18px]">
            <div className="text-[14px] leading-5 text-ink">Open invites</div>
            {pending.map((invite) => (
              <div key={invite.id} className="flex flex-wrap items-baseline justify-between gap-2 text-ink-secondary">
                <span className="min-w-0 truncate text-ink">{invite.email}</span>
                <span>
                  {(invite.grant.groups ?? []).map((grant) => `${groupName(view.groups, grant.groupId)} (${grant.role})`).join(", ") || "no group"}
                  {" · expires "}{when(invite.expiresAt)}
                </span>
              </div>
            ))}
          </div>
        )}
      </SettingsRows>
    </SettingsGroup>
  );
}
