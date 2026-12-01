import { handleHttpRequest } from "./transport/http";
import { handleScheduled } from "./scheduled";

interface ExtendedEnv extends Env {
  readonly VIZIER_PRINCIPAL_KEYS?: string;
  readonly VIZIER_QUORUM_APPROVER_KEYS?: string;
  readonly VIZIER_SIGNED_GRANT_MODE?: string;
  readonly VIZIER_REVOKED_GRANTS?: string;
  readonly VIZIER_BUDGET_IDEMPOTENCY?: string;
  readonly VIZIER_ACTIVITY_KEY?: string;
  readonly VIZIER_ACTIVITY_EXCLUDE?: string;
  readonly VIZIER_REQUIRE_SIGNED_ACCEPTANCE?: string;
  readonly VIZIER_REVIEWER_KEY?: string;
  readonly VIZIER_MONITORED_WALLET?: string;
  // Optional operator endpoint (https URL) for the wallet monitor's fallback scan.
  readonly VIZIER_MONITOR_FALLBACK_RPC_URL?: string;
  readonly VIZIER_MCP_CORRELATION_KEY?: string;
}

export default {
  fetch(request, env: ExtendedEnv, ctx): Promise<Response> {
    return handleHttpRequest(request, {
      apiKey: env.VIZIER_API_KEY,
      reviewerApiKey: env.VIZIER_REVIEWER_KEY,
      anonymousRateLimiter: env.ANONYMOUS_RATE_LIMIT,
      circuitBreakerKv: env.CIRCUIT_BREAKER_KV,
      agentCardSigningKey: env.AGENT_CARD_SIGNING_KEY,
      receiptSigningKey: env.RECEIPT_SIGNING_KEY,
      principalKeySource: env.VIZIER_PRINCIPAL_KEYS,
      quorumApproverKeySource: env.VIZIER_QUORUM_APPROVER_KEYS,
      signedGrantModeSource: env.VIZIER_SIGNED_GRANT_MODE,
      revokedGrantSource: env.VIZIER_REVOKED_GRANTS,
      budgetIdempotencySource: env.VIZIER_BUDGET_IDEMPOTENCY,
      activityKey: env.VIZIER_ACTIVITY_KEY,
      activityExcludeSource: env.VIZIER_ACTIVITY_EXCLUDE,
      requireSignedAcceptanceSource: env.VIZIER_REQUIRE_SIGNED_ACCEPTANCE,
      mcpCorrelationKey: env.VIZIER_MCP_CORRELATION_KEY,
      db: env.DB,
      ctx,
    });
  },
  scheduled: handleScheduled,
} satisfies ExportedHandler<ExtendedEnv>;
