import { describe, expect, it } from "vitest";

import { LAUNCHD_LABEL, SYSTEMD_UNIT_NAME } from "../../server/service-unit.ts";
import {
  restartTargets,
  runnerBody,
  runnerName,
  STAGE_ARTIFACTS,
} from "./server-install.mjs";

describe("fork native server install", () => {
  it("stages the server bundle, CLI entry and built UI", () => {
    expect(STAGE_ARTIFACTS).toEqual([
      "dist-server/index.js",
      "dist-server/openmausbot.js",
      "dist/index.html",
    ]);
  });

  it("runs serve and related flags through dist-server/openmausbot.js", () => {
    expect(runnerName("linux")).toBe("run");
    expect(runnerName("win32")).toBe("run.cmd");
    for (const platform of ["linux", "darwin", "win32"]) {
      const body = runnerBody(platform);
      expect(body).toContain("openmausbot.js");
      expect(body).not.toContain("index.js");
      if (platform === "win32") expect(body).toContain("%*");
      else expect(body).toContain('"$@"');
    }
  });

  it("restarts the launchd and systemd units openmausbot service install writes", () => {
    expect(restartTargets("darwin")).toEqual({
      launchdLabel: LAUNCHD_LABEL,
      systemdUnit: SYSTEMD_UNIT_NAME,
      systemdService: "openmausbot",
    });
    expect(restartTargets("linux").launchdLabel).toBe("com.openmausbot.serve");
    expect(restartTargets("linux").systemdUnit).toBe("openmausbot.service");
  });
});