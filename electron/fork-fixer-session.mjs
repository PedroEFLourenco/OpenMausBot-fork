import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const OUTPUT_CAP = 64 * 1024 * 1024;

function appendCapped(current, chunk) {
  const next = current + chunk;
  return next.length > OUTPUT_CAP ? next.slice(-OUTPUT_CAP) : next;
}

export async function runFixerSession({ command, args, cwd, env, onTick, pollMs = 500 }) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout = appendCapped(stdout, chunk); });
  child.stderr.on("data", (chunk) => { stderr = appendCapped(stderr, chunk); });
  let closed = false;
  const finished = new Promise((resolve) => {
    child.on("error", (error) => {
      stderr = appendCapped(stderr, error instanceof Error ? error.message : String(error));
      closed = true;
      resolve({ code: 1 });
    });
    child.on("close", (code) => {
      closed = true;
      resolve({ code: code ?? 1 });
    });
  });
  try { onTick?.(); } catch {}
  while (!closed) {
    await Promise.race([finished, delay(pollMs)]);
    if (!closed) {
      try { onTick?.(); } catch {}
    }
  }
  const { code } = await finished;
  return { code: code ?? 1, timedOut: false, stdout, stderr };
}
