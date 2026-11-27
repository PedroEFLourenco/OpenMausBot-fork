import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";

export const FULL_ACCESS_FORBIDDEN = "Full access is forbidden in this build. Choose Approve for me or Ask.";

const askInstead =(mode: ApprovalMode): ApprovalMode => (mode === "full" ? "ask" : mode);

function withoutFull(input: SendTurnInput): SendTurnInput {
  const now = input.approvalModeNow;
  return {
    ...input,
    ...(input.approvalMode !== undefined ? { approvalMode: askInstead(input.approvalMode) } : {}),
    ...(now ? { approvalModeNow: () => askInstead(now()) } : {}),
  };
}

/** Security invariant: no engine starts with a config that selects its own bypass mode (`fullAuto`, Claude's
 * `bypassPermissions`). Such an engine stays unavailable, with this reason. */
export function refuseBypassConfig(config: unknown): void {
  const fields = config && typeof config === "object" ? config as { fullAuto?: unknown; permissionMode?: unknown } : {};
  if (fields.fullAuto === true || fields.permissionMode === "bypassPermissions") {
    throw new Error("This engine's settings turn on its bypass mode (fullAuto or bypassPermissions), which this build forbids. Remove that setting from config.json.");
  }
}

/** Security invariant: no engine driver receives a Full access turn, whoever asks for one. Such a turn runs as Ask. */
export function withNoFullAccess<I extends Pick<ProviderInstance, "adapter">>(instance: I): I {
  const adapter = instance.adapter;
  (instance as { adapter: ProviderInstance["adapter"] }).adapter = {
    ...adapter,
    sendTurn: (input) => adapter.sendTurn(withoutFull(input)),
    ...(adapter.prestart ? { prestart: { ...adapter.prestart, start: (input, waitMs) => adapter.prestart!.start(withoutFull(input), waitMs) } } : {}),
  };
  return instance;
}
