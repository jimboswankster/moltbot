import type { OpenClawConfig } from "../config/config.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { recordFallbackAttempt } from "../infra/fallback-telemetry.js";
import { recordRuntimeTelemetryEvent } from "../infra/runtime-telemetry.js";
import { enqueueSystemEvent } from "../infra/system-events.js";
import { logWarn } from "../logger.js";
import { estimateUsageCost, resolveModelCostConfig } from "../utils/usage-format.js";
import {
  ensureAuthProfileStore,
  isProfileBlockedByKloop,
  isProfileInCooldown,
  isProfileOverQuotaByPolicy,
  isProviderAllowedByBudget,
  resolveAuthProfileOrder,
} from "./auth-profiles.js";
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from "./defaults.js";
import {
  coerceToFailoverError,
  describeFailoverError,
  isFailoverError,
  isTimeoutError,
} from "./failover-error.js";
import {
  buildModelAliasIndex,
  modelKey,
  parseModelRef,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "./model-selection.js";
import { buildRoutingAuthorityChainDetails } from "./routing-authority-chain.js";
import { normalizeUsage } from "./usage.js";

type ModelCandidate = {
  provider: string;
  model: string;
};

type FallbackAttempt = {
  provider: string;
  model: string;
  error: string;
  reason?: FailoverReason;
  status?: number;
  code?: string;
};

type FallbackTelemetryContext = {
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  clientRunId?: string;
  policyAuthority?: string;
  policyVersion?: number | null;
};

const candidateCooldownUntil = new Map<string, number>();

function candidateKey(provider: string, model: string): string {
  return `${provider.trim().toLowerCase()}/${model.trim().toLowerCase()}`;
}

function getCandidateCooldownRemainingMs(provider: string, model: string): number | null {
  const key = candidateKey(provider, model);
  const until = candidateCooldownUntil.get(key);
  if (!until) {
    return null;
  }
  const remaining = until - Date.now();
  if (remaining <= 0) {
    candidateCooldownUntil.delete(key);
    return null;
  }
  return remaining;
}

function setCandidateCooldown(provider: string, model: string, cooldownMs: number): number {
  const safeMs = Math.max(1_000, Math.min(cooldownMs, 15 * 60 * 1000));
  candidateCooldownUntil.set(candidateKey(provider, model), Date.now() + safeMs);
  return safeMs;
}

function parseRetryDelayMs(message: string): number | null {
  const textDelay = message.match(
    /(?:please retry|try again) in\s*~?([0-9]+(?:\.[0-9]+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i,
  );
  const rawSeconds = message.match(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i)?.[1];
  const amount = Number(textDelay?.[1] ?? rawSeconds);
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  const unit = textDelay?.[2].toLowerCase()[0];
  const secondsPerUnit = unit === "m" ? 60 : unit === "h" ? 3600 : 1;
  return Math.round(amount * secondsPerUnit * 1000);
}

function resolveRateLimitCooldownMs(message: string): number {
  const retryDelayMs = parseRetryDelayMs(message);
  // Default mirrors auth-profile first cooldown step when provider doesn't expose retry delay.
  const fallbackMs = 60_000;
  return retryDelayMs ? Math.max(5_000, retryDelayMs + 1_000) : fallbackMs;
}

function extractEffectiveModelRef(result: unknown): {
  provider: string | null;
  model: string | null;
} {
  if (!result || typeof result !== "object") {
    return { provider: null, model: null };
  }
  const meta = (result as { meta?: unknown }).meta;
  if (!meta || typeof meta !== "object") {
    return { provider: null, model: null };
  }
  const agentMeta = (meta as { agentMeta?: unknown }).agentMeta;
  if (!agentMeta || typeof agentMeta !== "object") {
    return { provider: null, model: null };
  }
  const providerRaw = (agentMeta as { provider?: unknown }).provider;
  const modelRaw = (agentMeta as { model?: unknown }).model;
  const provider =
    typeof providerRaw === "string" && providerRaw.trim() ? providerRaw.trim() : null;
  const model = typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : null;
  return { provider, model };
}

function extractUsageAndCost(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
  result: unknown;
}) {
  if (!params.result || typeof params.result !== "object") {
    return { usage: undefined, costUsd: undefined };
  }
  const meta = (params.result as { meta?: unknown }).meta;
  if (!meta || typeof meta !== "object") {
    return { usage: undefined, costUsd: undefined };
  }
  const agentMeta = (meta as { agentMeta?: unknown }).agentMeta;
  if (!agentMeta || typeof agentMeta !== "object") {
    return { usage: undefined, costUsd: undefined };
  }
  const usage = normalizeUsage(
    ((agentMeta as { usage?: unknown }).usage as Record<string, unknown> | undefined) ?? undefined,
  );
  const cost = resolveModelCostConfig({
    provider: params.provider,
    model: params.model,
    config: params.cfg,
  });
  return {
    usage,
    costUsd: estimateUsageCost({ usage, cost }),
  };
}

export class AllModelsInCooldownError extends Error {
  attempts: FallbackAttempt[];

  constructor(message: string, attempts: FallbackAttempt[]) {
    super(message);
    this.name = "AllModelsInCooldownError";
    this.attempts = attempts;
  }
}

function maybeWarnFallbackRate(cfg: OpenClawConfig | undefined, countLastHour: number) {
  const message = `Pre-cascade warning: ${countLastHour} fallbacks/hour`;
  logWarn(message);
  if (!cfg) {
    return;
  }
  try {
    const sessionKey = resolveMainSessionKey(cfg);
    enqueueSystemEvent(message, { sessionKey, contextKey: "fallback-rate" });
  } catch {
    // Ignore system event errors, keep warning in logs.
  }
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  if (isFailoverError(err)) {
    return false;
  }
  const name = "name" in err ? String(err.name) : "";
  // Only treat explicit AbortError names as user aborts.
  // Message-based checks (e.g., "aborted") can mask timeouts and skip fallback.
  return name === "AbortError";
}

function shouldRethrowAbort(err: unknown): boolean {
  return isAbortError(err) && !isTimeoutError(err);
}

function buildAllowedModelKeys(
  cfg: OpenClawConfig | undefined,
  defaultProvider: string,
): Set<string> | null {
  const rawAllowlist = (() => {
    const modelMap = cfg?.agents?.defaults?.models ?? {};
    return Object.keys(modelMap);
  })();
  if (rawAllowlist.length === 0) {
    return null;
  }
  const keys = new Set<string>();
  for (const raw of rawAllowlist) {
    const parsed = parseModelRef(String(raw ?? ""), defaultProvider);
    if (!parsed) {
      continue;
    }
    keys.add(modelKey(parsed.provider, parsed.model));
  }
  return keys.size > 0 ? keys : null;
}

function resolveOllamaCloudFallbackCandidate(params: {
  cfg: OpenClawConfig | undefined;
  defaultProvider: string;
  model: string;
}): ModelCandidate | null {
  const cloudModel = String(params.model ?? "").trim();
  const cloudSuffix = ":cloud";
  if (!cloudModel.toLowerCase().endsWith(cloudSuffix)) {
    return null;
  }
  const baseModel = cloudModel.slice(0, -cloudSuffix.length).trim().toLowerCase();
  if (!baseModel) {
    return null;
  }
  const modelMap = params.cfg?.agents?.defaults?.models ?? {};
  const candidates: Array<ModelCandidate & { rank: number }> = [];
  for (const raw of Object.keys(modelMap)) {
    const parsed = parseModelRef(raw, params.defaultProvider);
    if (!parsed || parsed.provider.toLowerCase() === "ollama") {
      continue;
    }
    const modelLower = parsed.model.toLowerCase();
    if (!modelLower.includes(baseModel)) {
      continue;
    }
    let rank = 100;
    const providerLower = parsed.provider.toLowerCase();
    if (providerLower === "openrouter") rank = 0;
    else if (providerLower === "minimax") rank = 1;
    else if (providerLower === "openai") rank = 2;
    candidates.push({ ...parsed, rank });
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => a.rank - b.rank);
  const best = candidates[0];
  return { provider: best.provider, model: best.model };
}

function resolveImageFallbackCandidates(params: {
  cfg: OpenClawConfig | undefined;
  defaultProvider: string;
  modelOverride?: string;
}): ModelCandidate[] {
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    defaultProvider: params.defaultProvider,
  });
  const allowlist = buildAllowedModelKeys(params.cfg, params.defaultProvider);
  const seen = new Set<string>();
  const candidates: ModelCandidate[] = [];

  const addCandidate = (candidate: ModelCandidate, enforceAllowlist: boolean) => {
    if (!candidate.provider || !candidate.model) {
      return;
    }
    const key = modelKey(candidate.provider, candidate.model);
    if (seen.has(key)) {
      return;
    }
    if (enforceAllowlist && allowlist && !allowlist.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push(candidate);
  };

  const addRaw = (raw: string, enforceAllowlist: boolean) => {
    const resolved = resolveModelRefFromString({
      raw: String(raw ?? ""),
      defaultProvider: params.defaultProvider,
      aliasIndex,
    });
    if (!resolved) {
      return;
    }
    addCandidate(resolved.ref, enforceAllowlist);
  };

  if (params.modelOverride?.trim()) {
    addRaw(params.modelOverride, false);
  } else {
    const imageModel = params.cfg?.agents?.defaults?.imageModel as
      | { primary?: string }
      | string
      | undefined;
    const primary = typeof imageModel === "string" ? imageModel.trim() : imageModel?.primary;
    if (primary?.trim()) {
      addRaw(primary, false);
    }
  }

  const imageFallbacks = (() => {
    const imageModel = params.cfg?.agents?.defaults?.imageModel as
      | { fallbacks?: string[] }
      | string
      | undefined;
    if (imageModel && typeof imageModel === "object") {
      return imageModel.fallbacks ?? [];
    }
    return [];
  })();

  for (const raw of imageFallbacks) {
    addRaw(raw, true);
  }

  return candidates;
}

export function resolveFallbackCandidates(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
  /** Optional provider allowlist; when set, candidates outside these providers are discarded. */
  providerAllowlist?: string[];
  /** Optional explicit fallbacks list; when provided (even empty), replaces agents.defaults.model.fallbacks. */
  fallbacksOverride?: string[];
}): ModelCandidate[] {
  const primary = params.cfg
    ? resolveConfiguredModelRef({
        cfg: params.cfg,
        defaultProvider: DEFAULT_PROVIDER,
        defaultModel: DEFAULT_MODEL,
      })
    : null;
  const defaultProvider = primary?.provider ?? DEFAULT_PROVIDER;
  const defaultModel = primary?.model ?? DEFAULT_MODEL;
  const provider = String(params.provider ?? "").trim() || defaultProvider;
  const model = String(params.model ?? "").trim() || defaultModel;
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    defaultProvider,
  });
  const allowlist = buildAllowedModelKeys(params.cfg, defaultProvider);
  const providerAllowlist =
    params.providerAllowlist && params.providerAllowlist.length > 0
      ? new Set(params.providerAllowlist.map((entry) => entry.trim().toLowerCase()).filter(Boolean))
      : null;
  const seen = new Set<string>();
  const candidates: ModelCandidate[] = [];

  const addCandidate = (candidate: ModelCandidate, enforceAllowlist: boolean) => {
    if (!candidate.provider || !candidate.model) {
      return;
    }
    if (providerAllowlist && !providerAllowlist.has(candidate.provider.trim().toLowerCase())) {
      return;
    }
    const key = modelKey(candidate.provider, candidate.model);
    if (seen.has(key)) {
      return;
    }
    if (enforceAllowlist && allowlist && !allowlist.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push(candidate);
  };

  addCandidate({ provider, model }, false);

  if (provider.toLowerCase() === "ollama" && model.toLowerCase().endsWith(":cloud")) {
    const cloudFallback = resolveOllamaCloudFallbackCandidate({
      cfg: params.cfg,
      defaultProvider,
      model,
    });
    if (cloudFallback) {
      addCandidate(cloudFallback, true);
    }
  }

  const modelFallbacks = (() => {
    if (params.fallbacksOverride !== undefined) {
      return params.fallbacksOverride;
    }
    const model = params.cfg?.agents?.defaults?.model as
      | { fallbacks?: string[] }
      | string
      | undefined;
    if (model && typeof model === "object") {
      return model.fallbacks ?? [];
    }
    return [];
  })();

  for (const raw of modelFallbacks) {
    const resolved = resolveModelRefFromString({
      raw: String(raw ?? ""),
      defaultProvider,
      aliasIndex,
    });
    if (!resolved) {
      continue;
    }
    addCandidate(resolved.ref, true);
  }

  if (params.fallbacksOverride === undefined && primary?.provider && primary.model) {
    addCandidate({ provider: primary.provider, model: primary.model }, false);
  }

  return candidates;
}

export async function runWithModelFallback<T>(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
  agentDir?: string;
  telemetryContext?: FallbackTelemetryContext;
  /** Optional provider allowlist; when set, candidates outside these providers are discarded. */
  providerAllowlist?: string[];
  /** Optional explicit fallbacks list; when provided (even empty), replaces agents.defaults.model.fallbacks. */
  fallbacksOverride?: string[];
  run: (provider: string, model: string) => Promise<T>;
  onError?: (attempt: {
    provider: string;
    model: string;
    error: unknown;
    attempt: number;
    total: number;
  }) => void | Promise<void>;
}): Promise<{
  result: T;
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
}> {
  const telemetryContext = {
    runId: params.telemetryContext?.runId ?? null,
    sessionId: params.telemetryContext?.sessionId ?? null,
    sessionKey: params.telemetryContext?.sessionKey ?? null,
    clientRunId: params.telemetryContext?.clientRunId ?? null,
    policyAuthority: params.telemetryContext?.policyAuthority ?? "none",
    policyVersion:
      typeof params.telemetryContext?.policyVersion === "number"
        ? params.telemetryContext.policyVersion
        : null,
  };
  const unscopedCandidates = params.providerAllowlist?.length
    ? resolveFallbackCandidates({
        cfg: params.cfg,
        provider: params.provider,
        model: params.model,
        fallbacksOverride: params.fallbacksOverride,
      })
    : null;
  const candidates = resolveFallbackCandidates({
    cfg: params.cfg,
    provider: params.provider,
    model: params.model,
    providerAllowlist: params.providerAllowlist,
    fallbacksOverride: params.fallbacksOverride,
  });
  const selectedCandidateSet = new Set(
    candidates.map(
      (candidate) =>
        `${candidate.provider.trim().toLowerCase()}/${candidate.model.trim().toLowerCase()}`,
    ),
  );
  const filteredByConstraints =
    unscopedCandidates?.filter(
      (candidate) =>
        !selectedCandidateSet.has(
          `${candidate.provider.trim().toLowerCase()}/${candidate.model.trim().toLowerCase()}`,
        ),
    ) ?? [];
  recordRuntimeTelemetryEvent({
    event: "agent.model_fallback_started",
    subsystem: "agent-fallback",
    severity: "info",
    status: "ok",
    details: {
      ...telemetryContext,
      requestedProvider: params.provider,
      requestedModel: params.model,
      providerAllowlist: params.providerAllowlist ?? null,
      fallbacksOverrideProvided: params.fallbacksOverride !== undefined,
      totalCandidates: candidates.length,
      candidates: candidates.map((candidate) => `${candidate.provider}/${candidate.model}`),
      unscopedTotalCandidates: unscopedCandidates?.length ?? null,
      constrainedOutCandidates: filteredByConstraints.length,
      constrainedOutCandidateRefs: filteredByConstraints.map(
        (candidate) => `${candidate.provider}/${candidate.model}`,
      ),
    },
  });
  if (params.providerAllowlist?.length && filteredByConstraints.length > 0) {
    recordRuntimeTelemetryEvent({
      event: "agent.model_fallback_constraints_applied",
      subsystem: "agent-fallback",
      severity: "info",
      status: "ok",
      details: {
        ...telemetryContext,
        requestedProvider: params.provider,
        requestedModel: params.model,
        providerAllowlist: params.providerAllowlist,
        unscopedTotalCandidates: unscopedCandidates?.length ?? null,
        constrainedOutCandidates: filteredByConstraints.length,
        constrainedOutCandidateRefs: filteredByConstraints.map(
          (candidate) => `${candidate.provider}/${candidate.model}`,
        ),
      },
    });
  }
  if (candidates.length === 0) {
    recordRuntimeTelemetryEvent({
      event: "agent.model_fallback_no_candidates",
      subsystem: "agent-fallback",
      severity: "error",
      status: "failed",
      details: {
        ...telemetryContext,
        requestedProvider: params.provider,
        requestedModel: params.model,
        providerAllowlist: params.providerAllowlist ?? null,
        fallbacksOverrideProvided: params.fallbacksOverride !== undefined,
        unscopedTotalCandidates: unscopedCandidates?.length ?? null,
        constrainedOutCandidates: filteredByConstraints.length,
        constrainedOutCandidateRefs: filteredByConstraints.map(
          (candidate) => `${candidate.provider}/${candidate.model}`,
        ),
      },
    });
    throw new Error(
      `No fallback candidates resolved for ${params.provider}/${params.model} (providerAllowlist=${JSON.stringify(
        params.providerAllowlist ?? [],
      )})`,
    );
  }
  const authStore = params.cfg
    ? ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false })
    : null;
  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!isProviderAllowedByBudget(candidate.provider)) {
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: `Provider ${candidate.provider} blocked by active budget tier policy`,
        reason: "billing",
      });
      const recorded = recordFallbackAttempt({
        provider: candidate.provider,
        model: candidate.model,
        reason: "billing",
      });
      recordRuntimeTelemetryEvent({
        event: "agent.model_fallback_skip",
        subsystem: "agent-fallback",
        severity: "warning",
        status: "degraded",
        details: {
          ...telemetryContext,
          provider: candidate.provider,
          model: candidate.model,
          reason: "billing",
          message: `Provider ${candidate.provider} blocked by active budget tier policy`,
          attempt: i + 1,
          totalCandidates: candidates.length,
          countLastHour: recorded.countLastHour,
        },
      });
      if (recorded.warned) {
        maybeWarnFallbackRate(params.cfg, recorded.countLastHour);
      }
      continue;
    }
    const candidateCooldownMs = getCandidateCooldownRemainingMs(
      candidate.provider,
      candidate.model,
    );
    if (candidateCooldownMs !== null) {
      const cooldownSeconds = Math.ceil(candidateCooldownMs / 1000);
      logWarn(
        `model fallback skipped for ${candidate.provider}/${candidate.model}: cooldown active (${cooldownSeconds}s remaining)`,
      );
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: `Provider/model in cooldown (${cooldownSeconds}s remaining)`,
        reason: "rate_limit",
      });
      const recorded = recordFallbackAttempt({
        provider: candidate.provider,
        model: candidate.model,
        reason: "rate_limit",
      });
      recordRuntimeTelemetryEvent({
        event: "agent.model_fallback_skip",
        subsystem: "agent-fallback",
        severity: "warning",
        status: "degraded",
        details: {
          ...telemetryContext,
          provider: candidate.provider,
          model: candidate.model,
          reason: "rate_limit",
          message: `Provider/model in cooldown (${cooldownSeconds}s remaining)`,
          attempt: i + 1,
          totalCandidates: candidates.length,
          countLastHour: recorded.countLastHour,
        },
      });
      if (recorded.warned) {
        maybeWarnFallbackRate(params.cfg, recorded.countLastHour);
      }
      continue;
    }
    if (authStore) {
      const profileIds = resolveAuthProfileOrder({
        cfg: params.cfg,
        store: authStore,
        provider: candidate.provider,
      });
      const isAnyProfileAvailable = profileIds.some(
        (id) =>
          !isProfileInCooldown(authStore, id) &&
          !isProfileBlockedByKloop(candidate.provider, id) &&
          !isProfileOverQuotaByPolicy({
            provider: candidate.provider,
            profileId: id,
            store: authStore,
          }),
      );

      if (profileIds.length > 0 && !isAnyProfileAvailable) {
        // All profiles for this provider are in cooldown; skip without attempting
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error: `Provider ${candidate.provider} is in cooldown (all profiles unavailable)`,
          reason: "rate_limit",
        });
        const recorded = recordFallbackAttempt({
          provider: candidate.provider,
          model: candidate.model,
          reason: "rate_limit",
        });
        recordRuntimeTelemetryEvent({
          event: "agent.model_fallback_skip",
          subsystem: "agent-fallback",
          severity: "warning",
          status: "degraded",
          details: {
            ...telemetryContext,
            provider: candidate.provider,
            model: candidate.model,
            reason: "rate_limit",
            message: `Provider ${candidate.provider} is in cooldown (all profiles unavailable)`,
            attempt: i + 1,
            totalCandidates: candidates.length,
            countLastHour: recorded.countLastHour,
          },
        });
        if (recorded.warned) {
          maybeWarnFallbackRate(params.cfg, recorded.countLastHour);
        }
        continue;
      }
    }
    const invocationStartedAt = Date.now();
    const invocationId = `${telemetryContext.runId ?? "no-run"}:${i + 1}:${candidate.provider}/${candidate.model}`;
    recordRuntimeTelemetryEvent({
      event: "agent.llm_invocation_started",
      subsystem: "agent-ops",
      severity: "info",
      status: "ok",
      details: {
        ...telemetryContext,
        invocationId,
        attempt: i + 1,
        totalCandidates: candidates.length,
        provider: candidate.provider,
        model: candidate.model,
      },
    });
    try {
      const result = await params.run(candidate.provider, candidate.model);
      // TDD fix: Validate result has meaningful content - empty results should trigger fallback
      // This is the core fix for cascade failures where primary returns success but no visible text
      const hasContent = (r: unknown): boolean => {
        if (typeof r === "string") return r.trim().length > 0;
        if (r && typeof r === "object") {
          const rec = r as Record<string, unknown>;
          const text =
            typeof rec.text === "string"
              ? rec.text
              : Array.isArray(rec.payloads)
                ? rec.payloads
                : null;
          if (typeof text === "string") return text.trim().length > 0;
          if (Array.isArray(text))
            return text.some(
              (p: unknown) => typeof p === "object" && (p as Record<string, unknown>).text,
            );
        }
        return false;
      };
      if (!hasContent(result)) {
        // TDD fix: Treat empty content as soft failure - trigger fallback
        // Bypass coerceToFailoverError - empty content IS a failover condition
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error: "empty content",
          reason: "empty_content",
          status: 0, // No HTTP status for soft failure
        });
        recordRuntimeTelemetryEvent({
          event: "agent.llm_invocation_completed",
          subsystem: "agent-ops",
          severity: "warning",
          status: "degraded",
          details: {
            ...telemetryContext,
            invocationId,
            attempt: i + 1,
            provider: candidate.provider,
            model: candidate.model,
            reason: "empty_content_fallback",
          },
        });
        continue;
      }
      const durationMs = Date.now() - invocationStartedAt;
      const effective = extractEffectiveModelRef(result);
      const { usage, costUsd } = extractUsageAndCost({
        cfg: params.cfg,
        provider: effective.provider ?? candidate.provider,
        model: effective.model ?? candidate.model,
        result,
      });
      const routeMismatch =
        effective.provider !== null &&
        effective.model !== null &&
        (effective.provider.trim().toLowerCase() !== candidate.provider.trim().toLowerCase() ||
          effective.model.trim().toLowerCase() !== candidate.model.trim().toLowerCase());
      const intendedModel = `${params.provider}/${params.model}`;
      const selectedModel = `${candidate.provider}/${candidate.model}`;
      const effectiveModel =
        effective.provider && effective.model
          ? `${effective.provider}/${effective.model}`
          : selectedModel;
      const overrideChain = [
        "requested",
        ...(attempts.length > 0 ? ["fallback_candidates"] : []),
        "selected_candidate",
        "effective",
      ];
      const authorityChain = buildRoutingAuthorityChainDetails({
        intendedModel,
        selectedModel,
        effectiveModel,
        policyAuthority: telemetryContext.policyAuthority,
        policyVersion: telemetryContext.policyVersion,
        overrideChain,
        mismatchReason: routeMismatch ? "effective_model_metadata_mismatch" : null,
      });
      recordRuntimeTelemetryEvent({
        event: "agent.llm_invocation_completed",
        subsystem: "agent-ops",
        severity: "info",
        status: "ok",
        details: {
          ...telemetryContext,
          invocationId,
          attempt: i + 1,
          totalCandidates: candidates.length,
          provider: candidate.provider,
          model: candidate.model,
          effectiveProvider: effective.provider,
          effectiveModel: effective.model,
          durationMs,
          usage: usage ?? null,
          costUsd: typeof costUsd === "number" ? costUsd : null,
          routeMismatch,
        },
      });
      recordRuntimeTelemetryEvent({
        event: "agent.model_fallback_succeeded",
        subsystem: "agent-fallback",
        severity: "info",
        status: "ok",
        details: {
          ...telemetryContext,
          provider: candidate.provider,
          model: candidate.model,
          effectiveProvider: effective.provider,
          effectiveModel: effective.model,
          ...authorityChain,
          routeMismatch,
          attemptsBeforeSuccess: attempts.length,
          totalCandidates: candidates.length,
        },
      });
      return {
        result,
        provider: candidate.provider,
        model: candidate.model,
        attempts,
      };
    } catch (err) {
      if (shouldRethrowAbort(err)) {
        recordRuntimeTelemetryEvent({
          event: "agent.llm_invocation_failed",
          subsystem: "agent-ops",
          severity: "error",
          status: "failed",
          details: {
            ...telemetryContext,
            invocationId,
            attempt: i + 1,
            totalCandidates: candidates.length,
            provider: candidate.provider,
            model: candidate.model,
            durationMs: Date.now() - invocationStartedAt,
            error: String(err),
            reason: "abort",
          },
        });
        throw err;
      }
      const normalized =
        coerceToFailoverError(err, {
          provider: candidate.provider,
          model: candidate.model,
        }) ?? err;
      if (!isFailoverError(normalized)) {
        const message = normalized instanceof Error ? normalized.message : String(normalized);
        recordRuntimeTelemetryEvent({
          event: "agent.llm_invocation_failed",
          subsystem: "agent-ops",
          severity: "error",
          status: "failed",
          details: {
            ...telemetryContext,
            invocationId,
            attempt: i + 1,
            totalCandidates: candidates.length,
            provider: candidate.provider,
            model: candidate.model,
            durationMs: Date.now() - invocationStartedAt,
            error: message,
            reason: "non_failover_terminal",
          },
        });
        recordRuntimeTelemetryEvent({
          event: "agent.model_fallback_non_failover_terminal",
          subsystem: "agent-fallback",
          severity: "error",
          status: "failed",
          details: {
            ...telemetryContext,
            provider: candidate.provider,
            model: candidate.model,
            attempt: i + 1,
            totalCandidates: candidates.length,
            errorType:
              normalized instanceof Error && normalized.name ? normalized.name : typeof normalized,
            message,
          },
        });
        throw err;
      }

      lastError = normalized;
      const described = describeFailoverError(normalized);
      recordRuntimeTelemetryEvent({
        event: "agent.llm_invocation_failed",
        subsystem: "agent-ops",
        severity: "error",
        status: "failed",
        details: {
          ...telemetryContext,
          invocationId,
          attempt: i + 1,
          totalCandidates: candidates.length,
          provider: candidate.provider,
          model: candidate.model,
          durationMs: Date.now() - invocationStartedAt,
          error: described.message,
          reason: described.reason ?? null,
          statusCode: described.status ?? null,
        },
      });
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: described.message,
        reason: described.reason,
        status: described.status,
        code: described.code,
      });
      if (described.reason === "rate_limit") {
        const cooldownMs = setCandidateCooldown(
          candidate.provider,
          candidate.model,
          resolveRateLimitCooldownMs(described.message),
        );
        logWarn(
          `model fallback cooldown set for ${candidate.provider}/${candidate.model}: ${Math.ceil(cooldownMs / 1000)}s`,
        );
      }
      const recorded = recordFallbackAttempt({
        provider: candidate.provider,
        model: candidate.model,
        reason: described.reason,
        status: described.status,
        code: described.code,
      });
      recordRuntimeTelemetryEvent({
        event: "agent.model_fallback_attempt_failed",
        subsystem: "agent-fallback",
        severity:
          described.reason === "rate_limit" || described.reason === "timeout" ? "warning" : "error",
        status:
          described.reason === "rate_limit" || described.reason === "timeout"
            ? "degraded"
            : "failed",
        details: {
          ...telemetryContext,
          provider: candidate.provider,
          model: candidate.model,
          reason: described.reason ?? null,
          status: described.status ?? null,
          code: described.code ?? null,
          message: described.message,
          attempt: i + 1,
          totalCandidates: candidates.length,
          countLastHour: recorded.countLastHour,
        },
      });
      if (recorded.warned) {
        maybeWarnFallbackRate(params.cfg, recorded.countLastHour);
      }
      if (!params.onError) {
        logWarn(
          `model fallback attempt ${i + 1}/${candidates.length} failed for ` +
            `${candidate.provider}/${candidate.model}: ${described.message}` +
            (described.reason ? ` (${described.reason})` : ""),
        );
      }
      await params.onError?.({
        provider: candidate.provider,
        model: candidate.model,
        error: normalized,
        attempt: i + 1,
        total: candidates.length,
      });
    }
  }

  if (attempts.length <= 1 && lastError) {
    throw lastError;
  }
  if (!lastError && attempts.length > 0) {
    const allCooldownSkipped = attempts.every((attempt) => attempt.reason === "rate_limit");
    if (allCooldownSkipped) {
      throw new AllModelsInCooldownError(
        `All models in cooldown (${attempts.length || candidates.length}): ` +
          "no available auth profiles",
        attempts,
      );
    }
  }
  const summary =
    attempts.length > 0
      ? attempts
          .map(
            (attempt) =>
              `${attempt.provider}/${attempt.model}: ${attempt.error}${
                attempt.reason ? ` (${attempt.reason})` : ""
              }`,
          )
          .join(" | ")
      : "unknown";
  recordRuntimeTelemetryEvent({
    event: "agent.model_fallback_exhausted",
    subsystem: "agent-fallback",
    severity: "error",
    status: "failed",
    details: {
      ...telemetryContext,
      requestedProvider: params.provider,
      requestedModel: params.model,
      totalCandidates: candidates.length,
      attempts: attempts.map((attempt) => ({
        provider: attempt.provider,
        model: attempt.model,
        reason: attempt.reason ?? null,
        status: attempt.status ?? null,
        code: attempt.code ?? null,
        error: attempt.error,
      })),
      summary,
      lastError:
        lastError instanceof Error
          ? { name: lastError.name, message: lastError.message }
          : lastError != null
            ? String(lastError)
            : null,
    },
  });
  throw new Error(`All models failed (${attempts.length || candidates.length}): ${summary}`, {
    cause: lastError instanceof Error ? lastError : undefined,
  });
}

// Test-only helper.
export function resetModelCandidateCooldownsForTest() {
  candidateCooldownUntil.clear();
}

export async function runWithImageModelFallback<T>(params: {
  cfg: OpenClawConfig | undefined;
  modelOverride?: string;
  run: (provider: string, model: string) => Promise<T>;
  onError?: (attempt: {
    provider: string;
    model: string;
    error: unknown;
    attempt: number;
    total: number;
  }) => void | Promise<void>;
}): Promise<{
  result: T;
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
}> {
  const candidates = resolveImageFallbackCandidates({
    cfg: params.cfg,
    defaultProvider: DEFAULT_PROVIDER,
    modelOverride: params.modelOverride,
  });
  if (candidates.length === 0) {
    throw new Error(
      "No image model configured. Set agents.defaults.imageModel.primary or agents.defaults.imageModel.fallbacks.",
    );
  }

  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    try {
      const result = await params.run(candidate.provider, candidate.model);
      return {
        result,
        provider: candidate.provider,
        model: candidate.model,
        attempts,
      };
    } catch (err) {
      if (shouldRethrowAbort(err)) {
        throw err;
      }
      lastError = err;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: err instanceof Error ? err.message : String(err),
      });
      await params.onError?.({
        provider: candidate.provider,
        model: candidate.model,
        error: err,
        attempt: i + 1,
        total: candidates.length,
      });
    }
  }

  if (attempts.length <= 1 && lastError) {
    throw lastError;
  }
  const summary =
    attempts.length > 0
      ? attempts
          .map((attempt) => `${attempt.provider}/${attempt.model}: ${attempt.error}`)
          .join(" | ")
      : "unknown";
  throw new Error(`All image models failed (${attempts.length || candidates.length}): ${summary}`, {
    cause: lastError instanceof Error ? lastError : undefined,
  });
}
