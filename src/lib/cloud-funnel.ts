import type { CloudAddRequest } from "./cloud-add-web";
import type { CloudAccountState, CloudAddView, CloudCheckoutOutcome } from "./cloud-plan";

/** The fork sends no usage analytics: the Cloud funnel keeps its shape and reports nothing. */
export function webFunnel(_request: CloudAddRequest, _hop: { via: string; plan?: string }) {
  return (_success: boolean) => {};
}

export function createCloudFunnel() {
  return {
    event(_step: string, _details?: Record<string, unknown>) {},
    observe(_state: CloudAccountState) {},
    enter(_request: CloudAddRequest | null) {},
    screen(_view: CloudAddView) {},
    select(_plan: string, _trial: boolean) {},
    signin() {},
    checkout(_plan: string, _trial: boolean) {
      return (_outcome: CloudCheckoutOutcome, _state?: CloudAccountState) => {};
    },
  };
}
