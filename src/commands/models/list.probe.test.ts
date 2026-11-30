import { describe, expect, it, vi } from "vitest";
import { runAuthProbes } from "./list.probe.js";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  envKey: vi.fn(),
}));

vi.mock("../../agents/auth-profiles.js", () => ({
  ensureAuthProfileStore: () => ({ profiles: {} }),
  listProfilesForProvider: () => [],
  resolveAuthProfileDisplayLabel: vi.fn(),
  resolveAuthProfileOrder: () => [],
}));
vi.mock("../../agents/model-auth.js", () => ({
  getCustomProviderApiKey: () => undefined,
  resolveEnvApiKey: mocks.envKey,
}));
vi.mock("../../agents/model-catalog.js", () => ({ loadModelCatalog: async () => [] }));
vi.mock("../../agents/pi-embedded.js", () => ({ runEmbeddedPiAgent: mocks.run }));

const model = "fixture-model";
const probe = () =>
  runAuthProbes({
    cfg: {},
    providers: ["google"],
    modelCandidates: [`google/${model}`],
    options: { provider: "google", concurrency: 1, maxTokens: 16, timeoutMs: 1000 },
  });

describe("runAuthProbes", () => {
  it("reports missing auth without pretending the selected provider was probed", async () => {
    mocks.envKey.mockReturnValueOnce(null);
    const summary = await probe();
    expect(summary.totalTargets).toBe(0);
    expect(summary.results).toMatchObject([{ provider: "google", status: "auth", source: "none" }]);
  });

  it.each([
    [{ provider: "google", model }, [], "unknown"],
    [{ provider: "other", model }, [{ text: "OK" }], "unknown"],
    [{ provider: "google", model }, [{ text: "OK" }], "ok"],
  ])("pins the selected route and checks the reply, %j", async (agentMeta, payloads, status) => {
    mocks.envKey.mockReturnValueOnce({
      apiKey: "fixture-canonical",
      source: "env: GOOGLE_AI_API_KEY",
    });
    mocks.run.mockResolvedValueOnce({ meta: { agentMeta }, payloads });
    const summary = await probe();
    expect(summary.results).toMatchObject([
      { status, source: "env", label: "env: GOOGLE_AI_API_KEY" },
    ]);
    expect(JSON.stringify(summary)).not.toContain("fixture-canonical");
    expect(mocks.run).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: "google",
        model,
        preserveRequestedModel: true,
        disableTools: true,
      }),
    );
  });
});
