import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createMcpDispatcher } from "../scripts/mcp-server.mjs";
import { createTempGitRepo } from "./test-helpers.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const MCP_SERVER = path.join(PLUGIN_ROOT, "scripts", "mcp-server.mjs");
const MCP_CONFIG_PATH = path.join(PLUGIN_ROOT, "mcp_config.json");
const FAKE_CODEX = path.join(TEST_DIR, "fake-codex.mjs");

function createMcpHarness(envOverrides = {}) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: {
      ...process.env,
      PLUGIN_ROOT,
      CODEX_BIN: FAKE_CODEX,
      ...envOverrides
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  const pending = new Map();
  let buf = "";
  let stderr = "";
  let exited = false;
  let exitInfo = null;

  const rejectAllPending = (err) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        const entry = pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(msg.id);
          entry.resolve(msg);
        }
      }
      nl = buf.indexOf("\n");
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      rejectAllPending(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal}): ${stderr}`));
      resolve(code);
    });
    child.on("error", (err) => {
      exited = true;
      rejectAllPending(err);
      resolve(-1);
    });
  });

  let nextId = 1;
  function rpc(method, params = {}, timeoutMs = 5_000) {
    if (exited) {
      return Promise.reject(
        new Error(`MCP server already exited (code=${exitInfo?.code}, signal=${exitInfo?.signal})`)
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${method} (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  return {
    child,
    rpc,
    exitPromise,
    getStderr: () => stderr,
    writeRaw: (text) => child.stdin.write(text),
    cleanup: () => {
      if (!exited && !child.killed) {
        child.kill("SIGTERM");
      }
    }
  };
}

test("stdio MCP server handles initialize, tools/list, protocol errors, tools/call, and clean EOF shutdown", async () => {
  assert.equal(typeof createMcpDispatcher, "function");

  const repo = createTempGitRepo("codex-agy-mcp-", { name: "index.js", content: "console.log('hi');\n" });
  const pluginData = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-mcp-data-"));
  const mcpConfig = JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, "utf8"));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
  assert.equal(pluginJson.version, pkgJson.version);
  const expectedToolNames = Object.keys(mcpConfig.mcpServers.runtime.tools).sort();

  const harness = createMcpHarness({ PLUGIN_DATA: pluginData });

  try {
    const init = await harness.rpc("initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "test", version: "1.0" }
    });
    assert.equal(init.result.serverInfo.name, "codex-bridge_runtime");
    assert.equal(init.result.serverInfo.version, pkgJson.version);

    // ping
    const pingRes = await harness.rpc("ping");
    assert.deepEqual(pingRes.result, {});

    // tools/list matches mcp_config.json exactly
    const listed = await harness.rpc("tools/list");
    const toolNames = listed.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, expectedToolNames);
    const transferTool = listed.result.tools.find((t) => t.name === "codex_transfer");
    assert.ok(!(transferTool?.inputSchema?.required ?? []).includes("transcriptPath"));
    const runTool = listed.result.tools.find((t) => t.name === "codex_run");
    assert.equal(runTool?.inputSchema?.properties?.effort?.enum, undefined);
    assert.equal(runTool?.inputSchema?.properties?.effort?.type, "string");
    assert.ok(runTool?.inputSchema?.properties?.images);
    assert.ok(runTool?.inputSchema?.properties?.project);
    assert.ok(runTool?.inputSchema?.properties?.serviceTier);

    // unknown method -> JSON-RPC -32601
    const unknownMethod = await harness.rpc("nonexistent/method");
    assert.equal(unknownMethod.error?.code, -32601);
    assert.match(unknownMethod.error?.message, /Method not found/);

    // unknown tool -> MCP tool error payload
    const unknownTool = await harness.rpc("tools/call", { name: "codex_does_not_exist", arguments: {} });
    assert.equal(unknownTool.result.isError, true);
    assert.match(unknownTool.result.structuredContent.error, /Unknown tool/);

    // malformed JSON-RPC line must not crash the server
    harness.writeRaw("{broken json-rpc line\n");
    const afterMalformed = await harness.rpc("ping");
    assert.deepEqual(afterMalformed.result, {});
    assert.match(harness.getStderr(), /Malformed JSON-RPC input/);

    const setup = await harness.rpc("tools/call", { name: "codex_setup", arguments: { cwd: repo } });
    assert.equal(setup.result.isError, false);
    assert.equal(setup.result.structuredContent.available, true);
    assert.equal(setup.result.structuredContent.authenticated, true);
    assert.equal(setup.result.structuredContent.defaultModel, "gpt-5.4");
    assert.equal(setup.result.structuredContent.defaultReasoningEffort, "medium");

    const runRes = await harness.rpc("tools/call", {
      name: "codex_run",
      arguments: { cwd: repo, prompt: "verify mcp run", conversationId: "conv-mcp" }
    });
    assert.equal(runRes.result.isError, false);
    assert.equal(runRes.result.structuredContent.status, "completed");

    const statusRes = await harness.rpc("tools/call", {
      name: "codex_status",
      arguments: { cwd: repo, jobId: runRes.result.structuredContent.jobId, includeRawLogTailLines: 10 }
    });
    assert.equal(statusRes.result.isError, false);
    assert.equal(statusRes.result.structuredContent.jobId, runRes.result.structuredContent.jobId);
    assert.ok(statusRes.result.structuredContent.logTail.length > 0);

    // Failed codex_run should report MCP isError: true while retaining structured payload
    const failedRun = await harness.rpc("tools/call", {
      name: "codex_run",
      arguments: { cwd: repo, prompt: "[CRASH] fail mcp run", conversationId: "conv-mcp" }
    });
    assert.equal(failedRun.result.isError, true);
    assert.equal(failedRun.result.structuredContent.status, "failed");
    assert.ok(failedRun.result.structuredContent.jobId);

    // Close stdin and verify clean exit
    harness.child.stdin.end();
    const exitCode = await harness.exitPromise;
    assert.equal(exitCode, 0);
  } finally {
    harness.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(pluginData, { recursive: true, force: true });
  }
});

test("stdio MCP server drains pipelined requests on EOF without trailing newline", async () => {
  const repo = createTempGitRepo("codex-agy-mcp-eof-", { name: "index.js", content: "console.log('eof');\n" });
  const pluginData = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-mcp-eof-data-"));

  const child = spawn(process.execPath, [MCP_SERVER], {
    env: {
      ...process.env,
      PLUGIN_ROOT,
      PLUGIN_DATA: pluginData,
      CODEX_BIN: FAKE_CODEX
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  try {
    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for pipelined EOF exit. stderr=${stderr}`)), 10_000);
      timer.unref?.();
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const req1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    const req2 = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_run", arguments: { cwd: repo, prompt: "pipelined without trailing newline" } }
    });
    // Intentionally omit trailing newline after req2 before EOF.
    child.stdin.end(`${req1}\n${req2}`);

    const exitCode = await exitPromise;
    assert.equal(exitCode, 0, `Unexpected exit code ${exitCode}: ${stderr}`);

    const messages = stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const msg1 = messages.find((m) => m.id === 1);
    const msg2 = messages.find((m) => m.id === 2);
    assert.equal(msg1?.result?.serverInfo?.name, "codex-bridge_runtime");
    assert.equal(msg2?.result?.isError, false);
    assert.equal(msg2?.result?.structuredContent?.status, "completed");
  } finally {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(pluginData, { recursive: true, force: true });
  }
});

test("bounded rpc() helper rejects on child crash/exit and timeout", async () => {
  const repo = createTempGitRepo("codex-agy-mcp-bound-", { name: "index.js", content: "console.log('bound');\n" });
  const pluginData = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-mcp-bound-data-"));
  const harness = createMcpHarness({ PLUGIN_DATA: pluginData });

  try {
    await harness.rpc("ping");

    // Timeout rejection on slow tool call with short RPC timeout
    await assert.rejects(
      () =>
        harness.rpc(
          "tools/call",
          { name: "codex_run", arguments: { cwd: repo, prompt: "[SLOW:2000] slow mcp call" } },
          100
        ),
      /timed out after 100ms/
    );

    // Child exit rejection for pending RPC
    const pendingCall = harness.rpc(
      "tools/call",
      { name: "codex_run", arguments: { cwd: repo, prompt: "[SLOW:2000] killed mid-call" } },
      5_000
    );
    harness.child.kill("SIGKILL");
    await assert.rejects(() => pendingCall, /exited unexpectedly/);
  } finally {
    harness.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(pluginData, { recursive: true, force: true });
  }
});
