import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { runCommandChecked } from "../scripts/lib/process.mjs";

export function createTempGitRepo(prefix = "codex-agy-repo-", initialFile = { name: "app.js", content: "export const x = 1;\n" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  runCommandChecked("git", ["init", "-b", "main"], { cwd: dir });
  runCommandChecked("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  runCommandChecked("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, initialFile.name), initialFile.content, "utf8");
  runCommandChecked("git", ["add", "."], { cwd: dir });
  runCommandChecked("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

export function withTempPluginData(prefix = "codex-agy-data-") {
  const prevPluginData = process.env.PLUGIN_DATA;
  const pluginData = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.PLUGIN_DATA = pluginData;

  return {
    pluginData,
    restore() {
      if (prevPluginData === undefined) {
        delete process.env.PLUGIN_DATA;
      } else {
        process.env.PLUGIN_DATA = prevPluginData;
      }
      fs.rmSync(pluginData, { recursive: true, force: true });
    }
  };
}

/**
 * Spawns a no-op Node child process synchronously and returns its exited PID,
 * guaranteeing a valid integer PID that is no longer alive.
 */
export function getDeadPid() {
  const res = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  if (!Number.isInteger(res.pid) || res.pid <= 0) {
    return 999_999;
  }
  return res.pid;
}
