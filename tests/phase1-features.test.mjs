import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CodexJobManager, validateImagePaths } from "../scripts/lib/job-manager.mjs";
import { isSidecarEnabled, listKnownProjects, parseCodexConfigProjects, resolveProjectCwd } from "../scripts/lib/projects.mjs";
import { createTempGitRepo, withTempPluginData } from "./test-helpers.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const FAKE_CODEX = path.join(TEST_DIR, "fake-codex.mjs");

test("Phase 1: codex_setup returns dynamic models, rate limits, projects, sidecarEnabled, and degrades on slow RPC", async () => {
  const repoA = createTempGitRepo("codex-p1-alpha-");
  const repoB = createTempGitRepo("codex-p1-beta-");
  const envData = withTempPluginData("codex-p1-data-");
  const tmpCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-p1-cfg-"));
  const codexCfg = path.join(tmpCfgDir, "config.toml");
  const agyCfg = path.join(tmpCfgDir, "config.json");

  fs.writeFileSync(
    codexCfg,
    `model = "gpt-6.2-sol"\n\n[projects."${repoB}"]\ntrust_level = "trusted"\n[projects."/nonexistent/path/ignored"]\ntrust_level = "trusted"\n`,
    "utf8"
  );
  fs.writeFileSync(
    agyCfg,
    JSON.stringify({
      sidecars: {
        "codex-bridge/codex-console": { projectId: "proj-1", schemaVersion: 1 },
        "codex-bridge/disabled": { enabled: false }
      }
    }),
    "utf8"
  );
  assert.equal(isSidecarEnabled("codex-bridge/codex-console", agyCfg), true);
  assert.equal(isSidecarEnabled("codex-bridge/disabled", agyCfg), false);
  assert.equal(isSidecarEnabled("codex-bridge/missing", agyCfg), false);

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    codexConfigPath: codexCfg,
    agyConfigPath: agyCfg
  });

  const slowManager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    codexConfigPath: codexCfg,
    agyConfigPath: agyCfg,
    setupRpcTimeoutMs: 120,
    env: { ...process.env, FAKE_CODEX_SLOW_SETUP_RPC: "1" }
  });

  try {
    // 1. Setup without cwd works globally and returns models, rateLimits, projects, sidecarEnabled
    const globalSetup = await manager.setup({});
    assert.equal(globalSetup.available, true);
    assert.equal(globalSetup.authenticated, true);
    assert.equal(globalSetup.workspaceRoot, null);
    assert.equal(globalSetup.config, null);
    assert.equal(globalSetup.defaultServiceTier, "priority");
    assert.equal(globalSetup.sidecarEnabled, true);
    assert.equal(globalSetup.models.length, 2);
    assert.equal(globalSetup.models[0].id, "gpt-6.2-sol");
    assert.deepEqual(globalSetup.models[0].supportedReasoningEfforts, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra"
    ]);
    assert.equal(globalSetup.rateLimits.planType, "prolite");
    assert.equal(globalSetup.rateLimits.primary.usedPercent, 12);
    assert.equal(globalSetup.rateLimits.primary.remainingPercent, 88);
    assert.equal(globalSetup.rateLimits.resetCreditsAvailable, 2);
    assert.ok(globalSetup.projects.some((p) => fs.realpathSync(p.path) === fs.realpathSync(repoB)));

    // 2. Mutating stop-gate without cwd/project fails closed
    await assert.rejects(
      () => manager.setup({ enableReviewGate: true }),
      /requires `cwd` or `project`/
    );

    // 3. Mutating stop-gate via project name succeeds
    const betaName = path.basename(repoB);
    const byProject = await manager.setup({ project: betaName, enableReviewGate: true });
    assert.equal(byProject.config.stopReviewGate, true);
    assert.equal(fs.realpathSync(byProject.workspaceRoot), fs.realpathSync(repoB));

    // 4. Slow model/list + rateLimits degrades cleanly to null without failing setup
    const degraded = await slowManager.setup({ cwd: repoA });
    assert.equal(degraded.available, true);
    assert.equal(degraded.authenticated, true);
    assert.equal(degraded.models, null);
    assert.equal(degraded.rateLimits, null);
  } finally {
    await manager.close();
    await slowManager.close();
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
    fs.rmSync(tmpCfgDir, { recursive: true, force: true });
    envData.restore();
  }
});

test("Phase 1: projects.mjs parses config.toml, deduplicates, and fails closed on ambiguity", () => {
  const parent1 = fs.mkdtempSync(path.join(os.tmpdir(), "codex-dup-1-"));
  const parent2 = fs.mkdtempSync(path.join(os.tmpdir(), "codex-dup-2-"));
  const dupA = path.join(parent1, "shared-app");
  const dupB = path.join(parent2, "shared-app");
  const uniq = path.join(parent1, "unique-service");
  fs.mkdirSync(dupA, { recursive: true });
  fs.mkdirSync(dupB, { recursive: true });
  fs.mkdirSync(uniq, { recursive: true });

  const cfgPath = path.join(parent1, "config.toml");
  fs.writeFileSync(
    cfgPath,
    `[projects."${dupA}"]\n[projects."${dupB}"]\n[projects.'${uniq}']\n`,
    "utf8"
  );

  try {
    const parsed = parseCodexConfigProjects(cfgPath);
    assert.equal(parsed.length, 3);

    const known = listKnownProjects({ configPath: cfgPath, includeState: false });
    assert.equal(known.length, 3);

    assert.equal(
      fs.realpathSync(resolveProjectCwd({ project: "unique-service", configPath: cfgPath, includeState: false })),
      fs.realpathSync(uniq)
    );

    assert.throws(
      () => resolveProjectCwd({ project: "shared-app", configPath: cfgPath, includeState: false }),
      /Ambiguous project "shared-app"/
    );

    assert.throws(
      () => resolveProjectCwd({ project: "unique", configPath: cfgPath, includeState: false }),
      /Matching candidates/
    );
  } finally {
    fs.rmSync(parent1, { recursive: true, force: true });
    fs.rmSync(parent2, { recursive: true, force: true });
  }
});

test("Phase 1: images (localImage), unbounded effort, serviceTier, project routing, tokenUsage & recentEvents", async () => {
  const repo = createTempGitRepo("codex-p1-exec-");
  const envData = withTempPluginData("codex-p1-exec-data-");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-p1-img-"));
  const pngPath = path.join(tmpDir, "mockup.png");
  const txtPath = path.join(tmpDir, "notes.txt");
  const codexCfg = path.join(tmpDir, "config.toml");
  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(txtPath, "not an image", "utf8");
  fs.writeFileSync(codexCfg, `[projects."${repo}"]\ntrust_level = "trusted"\n`, "utf8");

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    codexConfigPath: codexCfg
  });

  try {
    assert.throws(() => validateImagePaths([txtPath]), /Unsupported image format/);
    assert.throws(() => validateImagePaths([path.join(tmpDir, "missing.png")]), /Image file not found/);

    const projName = path.basename(repo);
    const res = await manager.runTask({
      project: projName,
      prompt: "[ECHO_PARAMS] verify multimodal + ultra effort + tier",
      model: "gpt-6.2-sol",
      effort: "ultra",
      serviceTier: "priority",
      images: [pngPath],
      conversationId: "conv-p1"
    });

    assert.equal(res.status, "completed");
    assert.equal(res.model, "gpt-6.2-sol");
    assert.equal(res.effort, "ultra");
    assert.equal(res.serviceTier, "priority");
    assert.ok(typeof res.elapsedMs === "number" && res.elapsedMs >= 0);
    assert.equal(res.tokenUsage?.totalTokens, 1500);
    assert.equal(res.tokenUsage?.cachedInputTokens, 400);
    assert.equal(res.tokenUsage?.reasoningOutputTokens, 120);
    assert.equal(res.tokenUsage?.modelContextWindow, 258400);
    assert.ok(Array.isArray(res.recentEvents) && res.recentEvents.length >= 1);

    const echoed = JSON.parse(res.finalMessage);
    assert.equal(echoed.turnEffort, "ultra");
    assert.equal(echoed.turnServiceTier, "priority");
    assert.deepEqual(echoed.images, [pngPath]);

    const status = manager.getStatus({ project: projName, conversationId: "conv-p1" });
    assert.equal(status.jobs.length, 1);
    assert.equal(status.jobs[0].model, "gpt-6.2-sol");
    assert.equal(status.jobs[0].effort, "ultra");
    assert.equal(status.jobs[0].serviceTier, "priority");
    assert.equal(status.jobs[0].tokenUsage?.totalTokens, 1500);
    assert.ok(Array.isArray(status.jobs[0].recentEvents) && status.jobs[0].recentEvents.length >= 1);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    envData.restore();
  }
});
