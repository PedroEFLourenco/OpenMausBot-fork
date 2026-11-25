import { describe, expect, it } from "vitest";

import "./server-line-packs.ts";
import { serverLine } from "./server-lines.ts";

describe("serverLine", () => {
  it("writes the line in the language given, with its values filled in", () => {
    expect(serverLine("de", "server.teammates.sent", { bot: "Ada" })).toBe("An Ada gesendet");
    expect(serverLine(undefined, "server.teammates.sent", { bot: "Ada" })).toBe("Sent to Ada");
    expect(serverLine("en", "server.notify.done", { who: "Ada" })).toBe("Ada finished");
  });

  it("reads a regional tag as its language, and a language it has no words for as English", () => {
    expect(serverLine("de-AT", "server.runs.state.running")).toBe("läuft");
    expect(serverLine("pt", "server.runs.state.running")).toBe(serverLine("pt-br", "server.runs.state.running"));
    expect(serverLine("zh-Hant", "server.runs.state.running")).toBe(serverLine("zh-tw", "server.runs.state.running"));
    expect(serverLine("nl", "server.runs.state.running")).toBe("running");
  });

  it("leaves a {name} it was given no value for as it is", () => {
    expect(serverLine("en", "server.teammates.told", {})).toBe("Told {name}");
  });
});
