import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { telegramPlugin } from "../../extensions/telegram/src/channel.js";
import { setTelegramRuntime } from "../../extensions/telegram/src/runtime.js";
import { whatsappPlugin } from "../../extensions/whatsapp/src/channel.js";
import { setWhatsAppRuntime } from "../../extensions/whatsapp/src/runtime.js";
import { decideDeterministicRoute, extractRoutingHints } from "../agents/deterministic-router.js";
import * as replyModule from "../auto-reply/reply.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { runHeartbeatOnce } from "./heartbeat-runner.js";
import { enqueueSystemEvent, resetSystemEventsForTest } from "./system-events.js";

// Avoid pulling optional runtime deps during isolated runs.
vi.mock("jiti", () => ({ createJiti: () => () => ({}) }));

const baseDeps = {
  getQueueSize: () => 0,
  webAuthExists: async () => true,
  hasActiveWebListener: () => true,
};

let originalWorkspaceRoot: string | undefined;

beforeEach(() => {
  resetSystemEventsForTest();
  const runtime = createPluginRuntime();
  setTelegramRuntime(runtime);
  setWhatsAppRuntime(runtime);
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "whatsapp", plugin: whatsappPlugin, source: "test" },
      { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
    ]),
  );
  originalWorkspaceRoot = process.env.OPENCLAW_WORKSPACE_ROOT;
});

afterEach(() => {
  resetSystemEventsForTest();
  if (originalWorkspaceRoot === undefined) {
    delete process.env.OPENCLAW_WORKSPACE_ROOT;
  } else {
    process.env.OPENCLAW_WORKSPACE_ROOT = originalWorkspaceRoot;
  }
});

async function setupHeartbeatConfig(): Promise<{
  cfg: OpenClawConfig;
  tmpDir: string;
  cleanup: () => Promise<void>;
}> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-hb-task-class-"));
  const storePath = path.join(tmpDir, "sessions.json");
  const workspaceDir = path.join(tmpDir, "workspace");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(
    path.join(workspaceDir, "HEARTBEAT.md"),
    "# HEARTBEAT.md\n\n## Tasks\n\n- Check triage.\n",
    "utf-8",
  );

  const cfg: OpenClawConfig = {
    agents: {
      defaults: {
        workspace: workspaceDir,
        heartbeat: {
          every: "5m",
          target: "whatsapp",
          model: "ollama/llama3.1:8b",
          escalation: {
            enabled: true,
            triggerToken: "[[NEEDS_REASONING]]",
            model: "openrouter/z-ai/glm-5",
          },
        },
      },
    },
    channels: { whatsapp: { allowFrom: ["*"] } },
    session: { store: storePath },
  };

  const sessionKey = resolveMainSessionKey(cfg);
  await fs.writeFile(
    storePath,
    JSON.stringify(
      {
        [sessionKey]: {
          sessionId: "sid",
          updatedAt: Date.now(),
          lastChannel: "whatsapp",
          lastTo: "+1555",
        },
      },
      null,
      2,
    ),
  );

  return { cfg, tmpDir, cleanup: () => fs.rm(tmpDir, { recursive: true, force: true }) };
}

describe("runHeartbeatOnce - routing task class", () => {
  it("tags heartbeat and escalation runs so the deterministic router can route them", async () => {
    const { cfg, tmpDir, cleanup } = await setupHeartbeatConfig();
    process.env.OPENCLAW_WORKSPACE_ROOT = tmpDir;
    const replySpy = vi.spyOn(replyModule, "getReplyFromConfig");
    const sendWhatsApp = vi.fn().mockResolvedValue({ messageId: "m1", toJid: "jid" });
    replySpy
      .mockResolvedValueOnce([{ text: "[[NEEDS_REASONING]] triage says deeper analysis needed." }])
      .mockResolvedValueOnce([{ text: "Final escalated response." }]);

    try {
      const result = await runHeartbeatOnce({
        cfg,
        reason: "manual-test",
        deps: { ...baseDeps, sendWhatsApp, nowMs: () => Date.now() },
      });

      expect(result.status).toBe("ran");
      expect(replySpy).toHaveBeenCalledTimes(2);
      expect(replySpy.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ RoutingTaskClass: "heartbeat" }),
      );
      expect(replySpy.mock.calls[1]?.[0]).toEqual(
        expect.objectContaining({ RoutingTaskClass: "heartbeat-escalation" }),
      );
    } finally {
      replySpy.mockRestore();
      await cleanup();
    }
  });

  // Event wakes that reach the model share the heartbeat context, so they must carry
  // the same tag. A cron desk-route wake with pending events is queued without a model
  // call; one with no pending events runs as a plain heartbeat (tagged heartbeat).
  it.each([
    {
      name: "exec-event wake",
      reason: "exec-event",
      event: "Exec finished (exit 0): build done",
      provider: "exec-event",
    },
    {
      name: "cron-main-session wake",
      reason: "cron-main-session:morning-brief",
      event: "[BRIEF] Deliver to user-facing lane.",
      provider: "heartbeat",
    },
  ])("tags the $name as a heartbeat run", async ({ reason, event, provider }) => {
    const { cfg, tmpDir, cleanup } = await setupHeartbeatConfig();
    process.env.OPENCLAW_WORKSPACE_ROOT = tmpDir;
    const replySpy = vi.spyOn(replyModule, "getReplyFromConfig");
    const sendWhatsApp = vi.fn().mockResolvedValue({ messageId: "m1", toJid: "jid" });
    replySpy.mockResolvedValueOnce([{ text: "Relayed." }]);

    try {
      enqueueSystemEvent(event, { sessionKey: resolveMainSessionKey(cfg) });
      const result = await runHeartbeatOnce({
        cfg,
        reason,
        deps: { ...baseDeps, sendWhatsApp, nowMs: () => Date.now() },
      });

      expect(result.status).toBe("ran");
      expect(replySpy).toHaveBeenCalledTimes(1);
      expect(replySpy.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ Provider: provider, RoutingTaskClass: "heartbeat" }),
      );
    } finally {
      replySpy.mockRestore();
      await cleanup();
    }
  });

  it("routes a heartbeat-tagged run by its lane rule instead of the worker default", () => {
    const policy = {
      version: 1,
      enabled: true,
      defaults: { workerModel: "openai-codex/gpt-5.6-sol" },
      laneRules: [
        {
          id: "heartbeat",
          enabled: true,
          if: { taskClassesAny: ["heartbeat"] },
          // Policy JSON shape; this object is never awaited.
          // oxlint-disable-next-line unicorn/no-thenable
          then: { workerModel: "local-dgx/nemotron-nano-worker" },
        },
      ],
    } as unknown as Parameters<typeof decideDeterministicRoute>[0]["policy"];
    // Heartbeat runs use trusted hints only; prompt text must not select a rule.
    const hints = extractRoutingHints({
      prompt: "taskClass: code-edit",
      ignoreTextHints: true,
      trustedTaskClass: "heartbeat",
    });
    const decision = decideDeterministicRoute({
      policy,
      policyPath: "routing-policy.v1.json",
      hints,
      provider: "local-dgx",
      model: "nemotron-nano-worker",
    });
    expect(decision.ruleId).toBe("heartbeat");
    expect(decision.provider).toBe("local-dgx");
    expect(decision.model).toBe("nemotron-nano-worker");

    const untagged = decideDeterministicRoute({
      policy,
      policyPath: "routing-policy.v1.json",
      hints: extractRoutingHints({ prompt: "", ignoreTextHints: true }),
      provider: "local-dgx",
      model: "nemotron-nano-worker",
    });
    expect(untagged.ruleId).toBeNull();
    expect(untagged.model).toBe("gpt-5.6-sol");
  });
});
