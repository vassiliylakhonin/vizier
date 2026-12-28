import { assertEvaluationCannotAllow, EVALUATION_HEADERS } from "./evaluation-boundary";
import { logServiceAccess, hasAccessObservation, httpMetadataRoute, mcpDiscoveryVariant } from "./access-telemetry";
import { mcpCallerCorrelation } from "./mcp-correlation";
import { grantReadiness } from "./onboarding";
import { canonicalize, sha256 } from "../core/receipts";
import type { Receipt } from "../core/types";
import { createReviewConsole } from "../reviews/console";
import { handleReviews } from "../reviews/api";
import { z } from "zod";
import {
  actionSchema,
  addCustomSanctionsEntry,
  agentSchema,
  createQuorumProposal,
  evaluateSanctions,
  evaluateSanctions50Rule,
  getQuorumProposal,
  identifierSchema,
  quorumApprovalSchema,
  quorumConstraintsSchema,
  recordQuorumApproval,
  resetEdgeCircuitBreaker,
  scanDlpParameters,
  scanDlpText,
  analyzeNumericConsistency,
  scanNumericConsistencyParameters,
  verificationRequestSchema,
  type DlpFinding,
  type NumericConsistencyFinding,
  type Shareholder,
  type VerificationRequest,
} from "../core/index";
import { publicJwkFromPrivate, signCompactJws } from "../crypto/jws";
import {
  activateActionCovenant,
  ActionCovenantError,
  actionCovenantActivationRequestSchema,
  actionCovenantAuthorizationRequestSchema,
  authorizeActionCovenant,
  outcomeRecordingRequestSchema,
  recordActionOutcome,
} from "../covenants/index";
import {
  jsonResponse,
  readLimitedJson,
  resolveQuorumApproverKeys,
  type TransportOptions,
  TransportRequestError,
  principalKeysMisconfigured,
  resolvePrincipalKeys,
  resolveSignedGrantMode,
} from "./shared";
import { createAgentCard, handleA2aRequest } from "./a2a";
import {
  createAiCatalog,
  createMcpCapabilityDocument,
  createMcpServerManifest,
  createVizierAgentsTxt,
  createVizierGlamaJson,
  createVizierLlmsTxt,
  createVizierOAuthProtectedResource,
  createVizierOwnersDocument,
  createVizierRobotsTxt,
  createVizierSitemap,
} from "./catalog";
import { handleMcpRequest, consumeFailedMcpObservation } from "./mcp";
import { authorizeEnforcement, resolveEnforcement } from "./auth";
import { activityEnabled, getDemandFunnel } from "./activity";
import { revokeGrant } from "./grant-lifecycle";
import { verifyTransportAction } from "./verification";
import { QuorumUpdateConflict } from "../core/quorum";
import { generateApiKey, listApiKeys, revokeApiKey } from "../auth/keys";
import { createJwks, maybeSignAgentCard } from "./jws";
import { SERVICE_VERSION } from "../version";
import { createOpenApiDocument } from "./openapi";
import { createPlaygroundHtml } from "./playground";
import { PUBLIC_HOME_VARY, wantsPublicHomeHtml } from "./public-home-negotiation";
import { createConsoleHtml } from "../console/index";
import { handleChatCompletions, handleModels } from "../proxy/index";
import {
  getInsights,
  storeAuthorization,
  storeCovenant,
  storeOutcome,
  storeReceipt,
  verifyAuditChain,
  readAuditChainHead,
  recordAnonymousCall,
  type AnonymousSurface,
} from "../storage/audit";

interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#111827"/><path d="m15 18 17 31 17-31h-9l-8 16-8-16z" fill="#38bdf8"/></svg>`;

const DISCOVERY_REDIRECTS: Readonly<Record<string, string>> = Object.freeze({
  "/api/mcp": "/mcp",
  "/mcp/v1": "/mcp",
  "/sse": "/mcp",
  "/discovery/resources": "/.well-known/ai-catalog.json",
  "/sitemap-index.xml": "/sitemap.xml",
  "/sitemap_index.xml": "/sitemap.xml",
});

function trafficStep(path: string): string {
  if (path === "/") return "landing";
  if (path === "/.well-known/agent-card.json" || path === "/.well-known/agent.json") return "card";
  if (path === "/docs" || path === "/openapi.json" || path === "/llms.txt") return "docs";
  if (path === "/mcp" || path === "/a2a" || path === "/message/send") return "action";
  if (path.startsWith("/.well-known/")) return "discovery";
  if (path.startsWith("/v1/")) return "api";
  return "other";
}

type TrafficClass = "self_test" | "machine_probe" | "machine_client" | "human_browser";
type CallerKind = "self_test" | "owner_synthetic" | "benchmark_probe" | "service_probe" | "external" | "unsigned_external";

function classifyTraffic(userAgent: string): { readonly trafficClass: TrafficClass; readonly callerKind: CallerKind } {
  const value = userAgent.toLowerCase();
  if (/vizier-(?:live-)?smoke|agenda-intelligence-/.test(value)) {
    return { trafficClass: "self_test", callerKind: "self_test" };
  }
  if (/instinctowner(?:verify|feedback|security)synthetic/.test(value)) {
    return { trafficClass: "self_test", callerKind: "owner_synthetic" };
  }
  if (/zeromockproof|proofbench|benchmark/.test(value)) {
    return { trafficClass: "machine_probe", callerKind: "benchmark_probe" };
  }
  if (
    /mcpbeat|sentineloracle|agentprobe|brickbluebot|agenstrybot|rokmcp|crawler|spider|collector|probe|audit|registry|monitor|census|grader|bot\b|scout|indexer|test[-_ ]?loop/.test(value) ||
    /\(\+\s*(?:https?:\/\/|mailto:)/.test(value)
  ) {
    return { trafficClass: "machine_probe", callerKind: "service_probe" };
  }
  if (/mozilla\//.test(value)) return { trafficClass: "human_browser", callerKind: "external" };
  if (!value.trim()) return { trafficClass: "machine_client", callerKind: "unsigned_external" };
  return { trafficClass: "machine_client", callerKind: "external" };
}

function referrerHost(request: Request): string | null {
  const value = request.headers.get("referer");
  if (value === null) return null;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

function logTraffic(request: Request, url: URL): void {
  const userAgent = request.headers.get("user-agent") ?? "";
  const { trafficClass, callerKind } = classifyTraffic(userAgent);
  const cf = (request as Request & {
    readonly cf?: {
      readonly country?: string;
      readonly asOrganization?: string;
      readonly colo?: string;
    };
  }).cf;
  console.log({
    event: "vizier.http.request",
    event_version: 2,
    timestamp: new Date().toISOString(),
    method: request.method,
    host: url.host,
    path: url.pathname,
    step: trafficStep(url.pathname),
    traffic_class: trafficClass,
    caller_kind: callerKind,
    user_agent: userAgent,
    referrer_host: referrerHost(request),
    country: cf?.country ?? null,
    as_org: cf?.asOrganization ?? null,
    colo: cf?.colo ?? null,
  });
}

function errorResponse(error: TransportRequestError): Response {
  const body: ApiErrorBody = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
  };
  return jsonResponse(body, error.status);
}

function validationDetails(error: {
  readonly issues: readonly {
    readonly code: string;
    readonly path: readonly PropertyKey[];
    readonly message: string;
  }[];
}): readonly Readonly<Record<string, unknown>>[] {
  return error.issues.map((issue) => ({
    code: issue.code,
    path: issue.path.map(String),
    message: issue.message,
  }));
}

function persistAuditMetadata(
  options: TransportOptions,
  event: string,
  identifiers: Readonly<Record<string, string>>,
  write: (db: NonNullable<TransportOptions["db"]>) => Promise<void>,
): void {
  const { db, ctx } = options;
  if (db === undefined || ctx === undefined) {
    return;
  }
  ctx.waitUntil(
    write(db).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          event,
          ...identifiers,
          error: error instanceof Error ? error.name : "UnknownError",
        }),
      );
    }),
  );
}

async function requireOperator(
  request: Request,
  options: TransportOptions,
  resourceName: string,
): Promise<void> {
  const authorization = await authorizeEnforcement(request, options.apiKey);
  if (authorization === "denied") {
    throw new TransportRequestError(
      401,
      "AUTHENTICATION_REQUIRED",
      `The operator API key is required for ${resourceName}.`,
    );
  }
  if (authorization === "evaluation") {
    throw new TransportRequestError(
      503,
      "ENFORCEMENT_UNAVAILABLE",
      `${resourceName} requires configured enforcement.`,
    );
  }
}

async function requireCovenantEnforcement(
  request: Request,
  options: TransportOptions,
): Promise<string> {
  await requireOperator(
    request,
    options,
    "Action Covenant resources",
  );
  if (
    options.receiptSigningKey === undefined ||
    options.receiptSigningKey.length === 0
  ) {
    throw new TransportRequestError(
      503,
      "RECEIPT_SIGNING_UNAVAILABLE",
      "Action Covenant resources require a receipt signing key.",
    );
  }
  try {
    publicJwkFromPrivate(options.receiptSigningKey);
  } catch {
    throw new TransportRequestError(
      503,
      "RECEIPT_SIGNING_INVALID",
      "The configured receipt signing key is invalid.",
    );
  }
  return options.receiptSigningKey;
}

interface PipelineExecutionParams {
  readonly request: Request;
  readonly options: TransportOptions;
  readonly isEvaluation: boolean;
  readonly organization?: string;
}

interface PipelineExecutionResult {
  readonly normalizedRequest: VerificationRequest;
  readonly result: Awaited<ReturnType<typeof verifyTransportAction>>;
  readonly startedAt: number;
}

async function executeVerificationPipeline(
  params: PipelineExecutionParams,
): Promise<PipelineExecutionResult> {
  const startedAt = performance.now();
  const parsedJson = await readLimitedJson(params.request);
  const parsed = verificationRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Verification request failed schema validation.",
      validationDetails(parsed.error),
    );
  }

  const normalizedRequest = {
    ...parsed.data,
    context: { ...parsed.data.context, source: "rest" as const },
  };

  const result = await verifyTransportAction(normalizedRequest, params.options, {
    enforce: !params.isEvaluation,
    organization: params.organization,
  });

  return { normalizedRequest, result, startedAt };
}

async function handleVerify(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  const auth = await resolveEnforcement(request, options.apiKey, { db: options.db });
  const authorization = auth.status;
  if (authorization === "quota_exceeded") {
    throw new TransportRequestError(
      429,
      "QUOTA_EXCEEDED",
      "Monthly API quota exceeded for this API key.",
    );
  }
  if (authorization === "denied") {
    throw new TransportRequestError(
      401,
      "AUTHENTICATION_REQUIRED",
      "A valid Bearer token or X-Vizier-Key is required for enforcement mode.",
    );
  }

  const { normalizedRequest, result, startedAt } = await executeVerificationPipeline({
    request,
    options,
    isEvaluation: authorization !== "authenticated",
    organization: auth.status === "authenticated" && auth.role === "tenant" ? auth.organization : undefined,
  });

  const requestId =
    normalizedRequest.context.request_id ?? `req_${crypto.randomUUID()}`;
  console.log(
    JSON.stringify({
      event: "vizier.verification.completed",
      request_id: requestId,
      receipt_id: result.receipt.id,
      decision: result.decision,
      reason_codes: result.reason_codes,
      latency_ms: Number((performance.now() - startedAt).toFixed(2)),
    }),
  );
  persistAuditMetadata(
    options,
    "vizier.audit.receipt.failed",
    { receipt_id: result.receipt.id },
    (db) => storeReceipt(db, normalizedRequest, result.receipt),
  );
  if (authorization === "evaluation") assertEvaluationCannotAllow(result.decision);
  const receiptJws =
    authorization === "evaluation" ||
    request.headers.get("X-Vizier-Receipt")?.toLowerCase() !== "jws"
      ? undefined
      : await signVerifyReceipt(result.receipt, options.receiptSigningKey);
  return jsonResponse(
    receiptJws === undefined ? result : { ...result, receipt_jws: receiptJws },
    200,
    authorization === "evaluation" ? EVALUATION_HEADERS : undefined,
  );
}

/**
 * Signs the exact receipt object returned by /v1/verify with the published
 * receipt key (ES256, verifiable against /.well-known/jwks.json). Opt-in via
 * `X-Vizier-Receipt: jws` so existing strict-schema clients are unaffected.
 * The unsigned `receipt` field is unchanged. Evaluation-mode receipts are never
 * signed. A signing failure is logged and the field is omitted, matching the
 * other receipt-signing paths.
 */
async function signVerifyReceipt(
  receipt: Receipt,
  signingKey: string | undefined,
): Promise<string | undefined> {
  if (signingKey === undefined || signingKey.length === 0) return undefined;
  try {
    return await signCompactJws(
      {
        iss: "vizier-action-firewall",
        iat: Math.floor(Date.parse(String(receipt.created_at)) / 1000),
        engine: "vizier_verify",
        receipt,
      },
      signingKey,
      "application/vizier-receipt+jwt",
    );
  } catch (jwsErr) {
    console.error("Failed to sign /v1/verify receipt:", jwsErr);
    return undefined;
  }
}

async function handleVerifyEvaluate(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  const { normalizedRequest, result, startedAt } = await executeVerificationPipeline({
    request,
    options,
    isEvaluation: true,
  });

  const requestId =
    normalizedRequest.context.request_id ?? `req_${crypto.randomUUID()}`;
  console.log(
    JSON.stringify({
      event: "vizier.verification.evaluated",
      request_id: requestId,
      receipt_id: result.receipt.id,
      decision: result.decision,
      reason_codes: result.reason_codes,
      latency_ms: Number((performance.now() - startedAt).toFixed(2)),
    }),
  );
  assertEvaluationCannotAllow(result.decision);
  return jsonResponse(result, 200, EVALUATION_HEADERS);
}

const resetCircuitBreakerSchema = z.strictObject({
  session_id: identifierSchema,
  org_id: z.string().trim().min(1).max(128).optional(),
});

async function handleCircuitBreakerReset(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "circuit breaker reset");
  if (options.circuitBreakerKv === undefined) {
    throw new TransportRequestError(
      503,
      "CIRCUIT_BREAKER_UNAVAILABLE",
      "Circuit breaker KV storage is not configured on this Worker.",
    );
  }
  const parsedJson = await readLimitedJson(request);
  const parsed = resetCircuitBreakerSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Reset request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  await resetEdgeCircuitBreaker(options.circuitBreakerKv, parsed.data.session_id, parsed.data.org_id);
  console.log(
    JSON.stringify({
      event: "vizier.circuit_breaker.reset",
      session_id: parsed.data.session_id,
    }),
  );
  return jsonResponse({
    status: "ok",
    session_id: parsed.data.session_id,
    message: `Circuit breaker reset for session '${parsed.data.session_id}'.`,
  });
}

const revokeGrantRequestSchema = z.strictObject({
  jti: identifierSchema,
  /** Optional grant expiry (ISO 8601). Bounds how long the revocation is kept. */
  expires_at: z.iso.datetime({ offset: true }).optional(),
});

/**
 * Revoke a delegation grant by id. The integration credential is the trust
 * anchor here, as it is for covenant activation: anyone holding it can
 * already submit requests for any principal. A principal-signed revocation is
 * a possible later hardening, not implemented.
 */
async function handleGrantRevoke(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "grant revocation");
  if (options.db === undefined) {
    throw new TransportRequestError(
      503,
      "GRANT_STORE_UNAVAILABLE",
      "Grant revocation requires D1 storage. Set VIZIER_REVOKED_GRANTS for static revocation.",
    );
  }
  const parsed = revokeGrantRequestSchema.safeParse(await readLimitedJson(request));
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Revocation request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const keptUntil = await revokeGrant(
    options,
    parsed.data.jti,
    parsed.data.expires_at === undefined
      ? undefined
      : Math.floor(Date.parse(parsed.data.expires_at) / 1000),
  );
  console.log(JSON.stringify({ event: "vizier.grant.revoked", jti: parsed.data.jti }));
  return jsonResponse({
    status: "revoked",
    jti: parsed.data.jti,
    retained_until: new Date(keptUntil * 1000).toISOString(),
  });
}

const sanctionsScreenRequestSchema = z.strictObject({
  query: z.string().trim().min(1).max(2048),
  type: z.enum(["domain", "crypto_address", "entity_name", "iban"]).optional(),
});

async function handleSanctionsScreen(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  const parsedJson = await readLimitedJson(request);
  const parsed = sanctionsScreenRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Sanctions screening request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const query = parsed.data.query;
  const dummyRequest = {
    agent: { id: "screening", owner: null },
    principal: null,
    action: {
      type: "screen",
      target: query,
      parameters: { counterparty: query },
    },
    authority: {
      allowed_actions: ["screen"],
      constraints: {},
    },
    context: {
      request_id: null,
      timestamp: null,
      source: "rest" as const,
    },
  };
  const isOperator = await authorizeEnforcement(request, options.apiKey) === "authenticated";
  const result = await evaluateSanctions(dummyRequest, isOperator ? options.circuitBreakerKv : undefined);
  return jsonResponse({
    query,
    clean: result.clean,
    ...(result.match === undefined ? {} : { match: result.match }),
    ...(result.rule50_result === undefined ? {} : { rule50_result: result.rule50_result }),
  });
}

const shareholderSchema: z.ZodType<Shareholder> = z.lazy(() =>
  z.strictObject({
    name: z.string().trim().min(1).max(512),
    percentage: z.number().min(0).max(100),
    lei: z.string().trim().max(32).optional(),
    country: z.string().trim().max(16).optional(),
    shareholders: z.array(shareholderSchema).optional(),
  })
);

const screenEntity50RuleSchema = z.strictObject({
  entity_name: z.string().trim().min(1).max(512),
  country: z.string().trim().max(16).optional(),
  jurisdiction: z.string().trim().max(16).optional(),
  lei: z.string().trim().max(32).optional(),
  registration_number: z.string().trim().max(64).optional(),
  shareholders: z.array(shareholderSchema).optional().default([]),
  threshold_percentage: z.number().min(0.1).max(100).optional(),
});

async function handleSanctionsScreenEntity(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  const parsedJson = await readLimitedJson(request);
  const parsed = screenEntity50RuleSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Entity sanctions 50% rule request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const isOperator = await authorizeEnforcement(request, options.apiKey) === "authenticated";
  const result = await evaluateSanctions50Rule(parsed.data, isOperator ? options.circuitBreakerKv : undefined);
  let receiptToken: string | null = null;
  if (options.receiptSigningKey) {
    try {
      const receiptPayload = {
        iss: "vizier-action-firewall",
        sub: result.entity_name,
        iat: Math.floor(Date.now() / 1000),
        engine: "vizier_ofac_50_rule",
        clean: result.clean,
        violation: result.violation,
        aggregate_blocked_percentage: result.aggregate_blocked_percentage,
        threshold_percentage: result.threshold_percentage,
        reason_codes: result.reason_codes,
      };
      receiptToken = await signCompactJws(
        receiptPayload,
        options.receiptSigningKey,
        "application/vizier-receipt+jwt",
      );
    } catch (jwsErr) {
      console.error("Failed to sign clearance receipt in screen-entity:", jwsErr);
    }
  }
  return jsonResponse({
    entity_name: result.entity_name,
    clean: result.clean,
    violation: result.violation,
    aggregate_blocked_percentage: result.aggregate_blocked_percentage,
    threshold_percentage: result.threshold_percentage,
    blocked_shareholders: result.blocked_shareholders,
    reason_codes: result.reason_codes,
    explanation: result.explanation,
    ...(receiptToken ? { receipt: receiptToken } : {}),
    ...(result.direct_match === undefined ? {} : { direct_match: result.direct_match }),
  });
}

const addSanctionsEntrySchema = z.strictObject({
  raw_value: z.string().trim().min(1).max(2048),
  entity_name: z.string().trim().min(1).max(512),
  list: z.string().trim().min(1).max(128).optional(),
  type: z.enum(["domain", "crypto_address", "entity_name", "iban"]).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

async function handleSanctionsEntry(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "sanctions entry management");
  if (options.circuitBreakerKv === undefined) {
    throw new TransportRequestError(
      503,
      "STORAGE_UNAVAILABLE",
      "KV storage is not configured on this Worker.",
    );
  }
  const parsedJson = await readLimitedJson(request);
  const parsed = addSanctionsEntrySchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Add sanctions entry request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const added = await addCustomSanctionsEntry(options.circuitBreakerKv, parsed.data);
  console.log(
    JSON.stringify({
      event: "vizier.sanctions.entry_added",
      entity_name: parsed.data.entity_name,
      normalized: added.normalized,
      key: added.key,
    }),
  );
  return jsonResponse({
    status: "ok",
    key: added.key,
    normalized: added.normalized,
    entity_name: parsed.data.entity_name,
  });
}

const dlpScanRequestSchema = z
  .strictObject({
    text: z.string().max(65536).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    allowed_categories: z.array(z.string()).optional(),
  })
  .refine((data) => data.text !== undefined || data.parameters !== undefined, {
    message: "Either text or parameters must be provided.",
  });

async function handleDlpScan(
  request: Request,
  options?: TransportOptions,
): Promise<Response> {
  const parsedJson = await readLimitedJson(request);
  const parsed = dlpScanRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "DLP scan request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const allowedCategories = new Set(
    (parsed.data.allowed_categories ?? []).map((c) => c.toLowerCase()),
  );
  const findings: DlpFinding[] = [];
  if (parsed.data.text !== undefined) {
    findings.push(...scanDlpText(parsed.data.text, "text", allowedCategories));
  }
  if (parsed.data.parameters !== undefined) {
    findings.push(...scanDlpParameters(parsed.data.parameters, allowedCategories, "parameters"));
  }
  const clean = findings.length === 0;
  let receiptToken: string | null = null;
  if (options?.receiptSigningKey) {
    try {
      const receiptPayload = {
        iss: "vizier-action-firewall",
        sub: "dlp-scan",
        scope: "dlp_scan_only",
        input_sha256: await sha256(canonicalize(parsed.data)),
        iat: Math.floor(Date.now() / 1000),
        engine: "vizier_dlp_firewall",
        clean,
        findings_count: findings.length,
        categories: Array.from(new Set(findings.map((f) => f.category))),
      };
      receiptToken = await signCompactJws(
        receiptPayload,
        options.receiptSigningKey,
        "application/vizier-receipt+jwt",
      );
    } catch (jwsErr) {
      console.error("Failed to sign clearance receipt in dlp-scan:", jwsErr);
    }
  }
  return jsonResponse({
    clean,
    findings,
    total_leaks_prevented: findings.length,
    ...(receiptToken ? { receipt: receiptToken } : {}),
  });
}

const numericConsistencyScanRequestSchema = z
  .strictObject({
    text: z.string().max(65536).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((data) => data.text !== undefined || data.parameters !== undefined, {
    message: "Either text or parameters must be provided.",
  });

async function handleNumericConsistencyScan(
  request: Request,
  options?: TransportOptions,
): Promise<Response> {
  const parsedJson = await readLimitedJson(request);
  const parsed = numericConsistencyScanRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Numeric consistency scan request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const findings: NumericConsistencyFinding[] = [];
  let mentionsCount = 0;
  if (parsed.data.text !== undefined) {
    const result = analyzeNumericConsistency(parsed.data.text, "text");
    findings.push(...result.findings);
    mentionsCount += result.mentions.length;
  }
  if (parsed.data.parameters !== undefined) {
    findings.push(
      ...scanNumericConsistencyParameters(parsed.data.parameters, "parameters"),
    );
  }
  const consistent = findings.length === 0;
  let receiptToken: string | null = null;
  if (options?.receiptSigningKey) {
    try {
      const receiptPayload = {
        iss: "vizier-action-firewall",
        sub: "numeric-consistency-scan",
        scope: "numeric_consistency_scan_only",
        input_sha256: await sha256(canonicalize(parsed.data)),
        iat: Math.floor(Date.now() / 1000),
        engine: "vizier_numeric_consistency",
        consistent,
        findings_count: findings.length,
        finding_kinds: Array.from(new Set(findings.map((f) => f.kind))),
      };
      receiptToken = await signCompactJws(
        receiptPayload,
        options.receiptSigningKey,
        "application/vizier-receipt+jwt",
      );
    } catch (jwsErr) {
      console.error("Failed to sign clearance receipt in numeric-consistency-scan:", jwsErr);
    }
  }
  return jsonResponse({
    consistent,
    findings,
    mentions_count: mentionsCount,
    ...(receiptToken ? { receipt: receiptToken } : {}),
  });
}

function requireQuorumDb(options: TransportOptions) {
  if (!options.db) {
    throw new TransportRequestError(503, "QUORUM_STORAGE_UNAVAILABLE", "Quorum requires durable storage.");
  }
  return options.db;
}

const quorumProposeRequestSchema = z.strictObject({
  proposer: agentSchema,
  action: actionSchema,
  constraints: quorumConstraintsSchema,
  ttl_seconds: z.number().int().min(60).max(86400).optional(),
});

const quorumApproveRequestSchema = z.strictObject({
  proposal_id: z.string().regex(/^prp_[0-9a-zA-Z_-]+$/),
  approval: quorumApprovalSchema,
});

async function handleQuorumPropose(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "quorum proposal creation");
  const db = requireQuorumDb(options);
  if (resolveQuorumApproverKeys(options).size === 0) {
    throw new TransportRequestError(503, "QUORUM_APPROVERS_UNAVAILABLE", "Configure the trusted quorum approver registry.");
  }
  const parsedJson = await readLimitedJson(request);
  const parsed = quorumProposeRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Quorum propose request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const proposal = await createQuorumProposal({
    db,
    purpose: "verification",
    proposer: parsed.data.proposer,
    action: parsed.data.action,
    constraints: parsed.data.constraints,
    ttlSeconds: parsed.data.ttl_seconds,
  });
  return jsonResponse(proposal, 201);
}

async function handleQuorumApprove(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "quorum approval");
  const db = requireQuorumDb(options);
  const parsedJson = await readLimitedJson(request);
  const parsed = quorumApproveRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Quorum approve request failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  try {
    const updated = await recordQuorumApproval({
      db,
      proposalId: parsed.data.proposal_id,
      approval: parsed.data.approval,
      registry: resolveQuorumApproverKeys(options),
    });
    return jsonResponse(updated);
  } catch (err) {
    throw new TransportRequestError(
      err instanceof QuorumUpdateConflict ? 409 : 400,
      "QUORUM_APPROVAL_FAILED",
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function handleQuorumGet(
  proposalId: string,
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "quorum proposal lookup");
  const proposal = await getQuorumProposal(requireQuorumDb(options), proposalId);
  if (!proposal) {
    throw new TransportRequestError(
      404,
      "PROPOSAL_NOT_FOUND",
      `Quorum proposal '${proposalId}' was not found or has expired.`,
    );
  }
  return jsonResponse(proposal);
}

async function handleCovenantActivation(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireCovenantEnforcement(request, options);
  const parsed = actionCovenantActivationRequestSchema.safeParse(
    await readLimitedJson(request),
  );
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Action Covenant activation failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const covenant = await activateActionCovenant(parsed.data, {
    principalKeys: resolvePrincipalKeys(options),
    requireSignedAcceptance:
      options.requireSignedAcceptanceSource?.trim().toLowerCase() === "true",
  });
  console.log(
    JSON.stringify({
      event: "vizier.covenant.activated",
      covenant_id: covenant.id,
      principal_id: covenant.draft.principal.id,
      acceptance: covenant.acceptance_proof === undefined ? "integration_asserted" : "principal_signed",
      expires_at: covenant.draft.expires_at,
    }),
  );
  persistAuditMetadata(
    options,
    "vizier.audit.covenant.failed",
    { covenant_id: covenant.id },
    (db) => storeCovenant(db, covenant),
  );
  return jsonResponse(covenant, 201);
}

async function handleCovenantAuthorization(
  request: Request,
  options: TransportOptions,
  issuer: string,
): Promise<Response> {
  const signingKey = await requireCovenantEnforcement(request, options);
  const parsed = actionCovenantAuthorizationRequestSchema.safeParse(
    await readLimitedJson(request),
  );
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Action Covenant authorization failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const normalizedRequest = {
    ...parsed.data,
    context: { ...parsed.data.context, source: "rest" as const },
  };
  const result = await authorizeActionCovenant(normalizedRequest, {
    signingKey,
    issuer,
    trustedAuthority: true,
    signedGrantMode: resolveSignedGrantMode(options),
  });
  console.log(
    JSON.stringify({
      event: "vizier.covenant.authorization.completed",
      covenant_id: normalizedRequest.covenant.id,
      receipt_id: result.authorization_receipt.payload.id,
      decision: result.decision,
      reason_codes: result.reason_codes,
    }),
  );
  persistAuditMetadata(
    options,
    "vizier.audit.authorization.failed",
    { receipt_id: result.authorization_receipt.payload.id },
    (db) => storeAuthorization(db, result.authorization_receipt),
  );
  return jsonResponse(result);
}

async function handleOutcomeRecording(
  request: Request,
  options: TransportOptions,
  issuer: string,
): Promise<Response> {
  const signingKey = await requireCovenantEnforcement(request, options);
  const parsed = outcomeRecordingRequestSchema.safeParse(
    await readLimitedJson(request),
  );
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "Outcome recording failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const result = await recordActionOutcome(parsed.data, {
    signingKey,
    issuer,
  });
  console.log(
    JSON.stringify({
      event: "vizier.covenant.outcome.recorded",
      covenant_id: parsed.data.covenant.id,
      receipt_id: result.payload.id,
      authorization_receipt_id: result.payload.authorization_receipt_id,
      compliance: result.payload.compliance,
    }),
  );
  persistAuditMetadata(
    options,
    "vizier.audit.outcome.failed",
    { receipt_id: result.payload.id },
    (db) => storeOutcome(db, result, parsed.data.outcome),
  );
  return jsonResponse(result, 201);
}

async function handleInsights(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "Audit insights");
  if (options.db === undefined) {
    throw new TransportRequestError(
      503,
      "INSIGHTS_UNAVAILABLE",
      "Audit insights require a configured database.",
    );
  }
  return jsonResponse(await getInsights(options.db));
}

async function handleDemandFunnel(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "Demand funnel");
  if (options.db === undefined || !activityEnabled(options)) {
    throw new TransportRequestError(
      503,
      "ACTIVITY_UNAVAILABLE",
      "The demand funnel needs a configured database and VIZIER_ACTIVITY_KEY.",
    );
  }
  return jsonResponse(await getDemandFunnel(options.db, Date.now()));
}

async function handleAuditChain(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireOperator(request, options, "Audit chain verification");
  if (options.db === undefined) {
    throw new TransportRequestError(
      503,
      "AUDIT_CHAIN_UNAVAILABLE",
      "Audit chain verification requires a configured database.",
    );
  }
  return jsonResponse(await verifyAuditChain(options.db));
}

/**
 * The chain head without a credential: hashes and counts only, so an external
 * anchor and anyone re-verifying can read it. Anonymous calls are bounded by
 * the same rate limiter as the public MCP and A2A surfaces.
 */
async function handleAuditChainHead(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  const limiter = options.anonymousRateLimiter;
  if (
    limiter !== undefined &&
    !(await limiter.limit({
      key: request.headers.get("CF-Connecting-IP") ?? "unattributed",
    })).success
  ) {
    return rateLimitedResponse();
  }
  if (options.db === undefined) {
    throw new TransportRequestError(
      503,
      "AUDIT_CHAIN_UNAVAILABLE",
      "Audit chain head requires a configured database.",
    );
  }
  return jsonResponse(await readAuditChainHead(options.db));
}

const createApiKeyRequestSchema = z.strictObject({
  org_id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(128),
  tier: z.enum(["developer", "team", "enterprise"]).optional(),
  monthly_quota: z.number().int().min(1).max(100_000_000).optional(),
});

async function requireMasterKey(
  request: Request,
  options: TransportOptions,
  action: string,
): Promise<void> {
  if (await authorizeEnforcement(request, options.apiKey) !== "authenticated") {
    throw new TransportRequestError(401, "UNAUTHORIZED", `Master API key required to ${action}.`);
  }
  if (!options.db) {
    throw new TransportRequestError(
      503,
      "DATABASE_UNAVAILABLE",
      `Database is required to ${action}.`,
    );
  }
}

async function handleAdminCreateKey(
  request: Request,
  options: TransportOptions,
): Promise<Response> {
  await requireMasterKey(request, options, "create tenant API keys");
  const parsedJson = await readLimitedJson(request);
  const parsed = createApiKeyRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new TransportRequestError(
      422,
      "VALIDATION_ERROR",
      "API key creation failed schema validation.",
      validationDetails(parsed.error),
    );
  }
  const generated = await generateApiKey(options.db!, parsed.data);
  return jsonResponse(generated, 201);
}

async function handleAdminListKeys(
  request: Request,
  options: TransportOptions,
  url: URL,
): Promise<Response> {
  await requireMasterKey(request, options, "list tenant API keys");
  const orgId = url.searchParams.get("org_id") || "default";
  const keys = await listApiKeys(options.db!, orgId);
  return jsonResponse({ org_id: orgId, keys });
}

async function handleAdminRevokeKey(
  request: Request,
  options: TransportOptions,
  keyId: string,
  url: URL,
): Promise<Response> {
  await requireMasterKey(request, options, "revoke tenant API keys");
  const orgId = url.searchParams.get("org_id") ?? undefined;
  const revoked = await revokeApiKey(options.db!, keyId, orgId);
  if (!revoked) {
    throw new TransportRequestError(
      404,
      "KEY_NOT_FOUND",
      `API key '${keyId}' not found or already revoked.`,
    );
  }
  return jsonResponse({ success: true, revoked_id: keyId });
}

function rootDocument(): Response {
  return jsonResponse({
    name: "Vizier",
    version: SERVICE_VERSION,
    tagline: "Every agent. Every action. Verified.",
    description: "Deterministic authorization checks for actions proposed by AI agents.",
    limitations: [
      "Not a factuality verifier.",
      "No live source retrieval.",
      "REVIEW requires a human decision before the external action.",
    ],
    docs: "/docs",
    console: "/console",
    playground: "/playground",
    openapi: "/openapi.json",
    ai_catalog: "/.well-known/ai-catalog.json",
    health: "/health",
    verify: "/v1/verify",
    covenants: "/v1/covenants",
    authorizations: "/v1/authorizations",
    outcomes: "/v1/outcomes",
    insights: "/v1/insights",
    a2a: "/.well-known/agent-card.json",
    mcp: "/mcp",
    mcp_manifest: "/.well-known/mcp.json",
  });
}

function docsDocument(options: TransportOptions): Response {
  return jsonResponse({
    api_version: `v${SERVICE_VERSION}`,
    endpoints: {
      verify: "POST /v1/verify",
      activate_covenant: "POST /v1/covenants",
      authorize_covenant_action: "POST /v1/authorizations",
      record_outcome: "POST /v1/outcomes",
      audit_insights: "GET /v1/insights",
      audit_chain: "GET /v1/audit/chain",
      audit_chain_head: "GET /v1/audit/chain/head (public; hashes and counts only)",
      demand_funnel: "GET /v1/insights/funnel",
    },
    demand_measurement_privacy: {
      enabled: options.db !== undefined && activityEnabled(options),
      purpose: "Measure first and repeat use of signed-grant enforcement.",
      scope: "Decisions made with a verified signed grant.",
      stored_fields: [
        "A stable pseudonym derived from the grant issuer ID using a server-only HMAC key",
        "UTC date",
        "Daily ALLOW and other-decision counts",
        "Internal-traffic exclusion flag",
      ],
      retention: "Scheduled pruning removes dates earlier than the 35-day cutoff.",
      access: "The authenticated demand report returns aggregate counts only.",
      details: "https://github.com/vassiliylakhonin/vizier/blob/main/docs/DEMAND_MEASUREMENT.md",
    },
    content_type: "application/json",
    request_schema: {
      agent: { id: "string", owner: "string | null" },
      principal: "{ id: string } | null",
      action: {
        type: "string",
        target: "string",
        parameters: "JSON object",
        is_reversible: "boolean (optional; supplied assertion)",
      },
      authority: {
        allowed_actions: ["string"],
        constraints: {
          max_amount: "number (optional)",
          currency: "ISO 4217 code (optional)",
          allowed_targets: ["string (optional)"],
          blocked_targets: ["string (optional)"],
          allowed_sensitive_actions: ["string (optional)"],
          require_review_for_irreversible: "boolean (optional)",
        },
      },
      context: {
        request_id: "string | null",
        timestamp: "ISO-8601 | null",
        source: "a2a | mcp | rest | internal | unknown",
      },
      grant:
        "compact JWS signed by the principal, binding this exact authority to this agent (optional)",
    },
    decisions: ["ALLOW", "REVIEW", "BLOCK"],
    enforcement: {
      evaluation_mode: "No VIZIER_API_KEY: REVIEW or BLOCK only",
      authenticated_mode:
        "VIZIER_API_KEY configured: Bearer credential required for verification",
      covenant_mode:
        "VIZIER_API_KEY and RECEIPT_SIGNING_KEY configured: authenticated lifecycle with ES256 receipts",
      insights_mode:
        "VIZIER_API_KEY and D1 configured: authenticated metadata-only operational counts",
      delegation_mode:
        "VIZIER_PRINCIPAL_KEYS configured: a principal-signed grant is verified against a registered key, and the receipt records it",
    },
    delegation: {
      onboarding: grantReadiness(options),
      mode: resolveSignedGrantMode(options),
      grant_required: resolveSignedGrantMode(options) !== "optional",
      grant_field: "grant",
      grant_media_type: "compact JWS, typ vizier-delegation+jws, alg ES256",
      registered_principals: resolvePrincipalKeys(options).size,
      principal_keys_configured:
        options.principalKeySource !== undefined &&
        options.principalKeySource.trim().length > 0,
      principal_keys_valid: !principalKeysMisconfigured(options),
      authority_provenance: ["principal_signed", "trusted_integration", "unverified"],
      note: "Required mode blocks missing grants; invalid mode blocks all authorization. Optional mode permits caller-asserted authority. A grant that does not verify is BLOCK, never a downgrade to the caller-asserted path.",
    },
    machine_contracts: {
      openapi_3_1: "/openapi.json",
      openapi_well_known_alias: "/.well-known/openapi.json",
      ai_catalog: "/.well-known/ai-catalog.json",
      agent_card: "/.well-known/agent-card.json",
      mcp_server_manifest: "/.well-known/mcp.json",
      receipt_keys: "/.well-known/jwks.json",
    },
    examples: "/examples",
  });
}

function examplesDocument(): Response {
  return jsonResponse({
    note: "These are synthetic policy scenarios, not grants. expected_decision_with_valid_grant is the decision when the caller holds a valid principal-signed delegation grant. Anonymous evaluation never returns ALLOW; where the deployment requires grants (required mode) it returns BLOCK with GRANT_REQUIRED for every scenario, including the allow one.",
    allow: {
      description: "Purchase 8,200 USD under a 10,000 USD limit.",
      file: "examples/allow.json",
      expected_decision_with_valid_grant: "ALLOW",
      expected_anonymous_decision_required_mode: "BLOCK",
      expected_anonymous_reason_required_mode: "GRANT_REQUIRED",
    },
    block: {
      description: "Purchase 18,000 USD under a 10,000 USD limit.",
      file: "examples/block.json",
      expected_decision_with_valid_grant: "BLOCK",
      expected_reason: "AUTHORITY_LIMIT_EXCEEDED",
    },
    review: {
      description: "External message without explicit sensitive-action authority.",
      file: "examples/review.json",
      expected_decision_with_valid_grant: "REVIEW",
      expected_reason: "SENSITIVE_ACTION_REVIEW",
    },
  });
}

// Two endpoints answer without a credential: evaluation-only A2A since v0.2,
// and evaluation-only MCP since the registry listing made /mcp discoverable by
// design. Both run the full deterministic kernel on every call and neither
// writes to the audit store, so the exposure is CPU rather than storage, and
// nothing in this Worker bounded it before 2026-09-02.
//
// The check runs the credential comparison itself rather than looking for an
// Authorization header, so a caller cannot leave the budget by attaching a
// wrong token. Authenticated integrations are bounded by credential issuance
// instead and are never counted here.
//
// The same pass records the call. Neither surface writes a receipt, so before
// this the only trace of anonymous traffic was a Worker log line and nothing
// could answer how much of it there was. The counter is bumped in place: one
// bounded write, no row per call, and nothing about the caller.
async function gateAnonymousCall(
  request: Request,
  options: TransportOptions,
  surface: AnonymousSurface,
): Promise<"authenticated" | "served" | "throttled"> {
  const authorization = await authorizeEnforcement(request, options.apiKey, {
    allowMissingCredentialForEvaluation: true,
  });
  if (authorization === "authenticated") {
    return "authenticated";
  }

  const limiter = options.anonymousRateLimiter;
  const throttled =
    limiter !== undefined &&
    !(
      await limiter.limit({
        key: request.headers.get("CF-Connecting-IP") ?? "unattributed",
      })
    ).success;
  const outcome = throttled ? "throttled" : "served";

  persistAuditMetadata(
    options,
    "vizier.audit.anonymous_call.failed",
    { surface, outcome },
    (db) => recordAnonymousCall(db, surface, outcome, new Date()),
  );
  return outcome;
}

// Both endpoints behind this gate speak JSON-RPC 2.0, and the body has not been
// read yet, so the error carries a null id.
function rateLimitedResponse(): Response {
  return jsonResponse(
    {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32029,
        message:
          "Anonymous request rate limit exceeded. Retry in 60 seconds, or use an integration credential.",
      },
    },
    429,
    { "Retry-After": "60" },
  );
}

function requestsMcpSse(accept: string | null): boolean {
  // Only an explicit, positively weighted SSE range opts into the protocol
  // GET. Wildcards (for example a crawler's */*) still get discovery JSON.
  const ranges = accept?.match(/(?:[^",]|"(?:[^"\\]|\\.)*")+/g) ?? [];
  return ranges.some((range) => {
    const [type, ...parameters] = range.match(/(?:[^";]|"(?:[^"\\]|\\.)*")+/g) ?? [];
    if (type?.trim().toLowerCase() !== "text/event-stream") return false;
    const weight = parameters.find((parameter) => /^\s*q\s*=/i.test(parameter));
    if (weight === undefined) return true;
    const quality = weight.slice(weight.indexOf("=") + 1).trim();
    return /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality) && Number(quality) > 0;
  });
}

async function handleHttpRequestInner(
  request: Request,
  options: TransportOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol === "http:" && url.hostname === "vizier.agendamcp.dpdns.org") {
    url.protocol = "https:";
    return Response.redirect(url.toString(), 308);
  }
  const publicOrigin = url.hostname === "vizier.vassiliy-lakhonin.workers.dev"
    ? "https://vizier.agendamcp.dpdns.org"
    : url.origin;
  logTraffic(request, url);
  try {
    const discoveryRedirect = DISCOVERY_REDIRECTS[url.pathname];
    if ((request.method === "GET" || request.method === "HEAD") && discoveryRedirect !== undefined) {
      return new Response(null, {
        status: 308,
        headers: {
          Location: `${url.origin}${discoveryRedirect}`,
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
    if (request.method === "GET" && url.pathname === "/reviews") return createReviewConsole();
    if (url.pathname === "/v1/reviews" || url.pathname.startsWith("/v1/reviews/")) {
      return await handleReviews(request, options);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Vizier-Key, X-Vizier-Receipt, X-Upstream-Key, X-Upstream-Url, X-Session-Id, X-Quorum-Proposal-Id, X-Quorum-Actions",
        },
      });
    }
    if ((request.method === "GET" || request.method === "HEAD") && (url.pathname === "/" || url.pathname === "/playground")) {
      const canonicalHome = url.origin === "https://vizier.agendamcp.dpdns.org" && url.pathname === "/";
      const vary = canonicalHome ? PUBLIC_HOME_VARY : "Accept";
      const accept = request.headers.get("accept") ?? "";
      const html = url.pathname === "/playground" || (canonicalHome ? wantsPublicHomeHtml(request) : accept.includes("text/html"));
      if (html) {
        return new Response(request.method === "HEAD" ? null : createPlaygroundHtml(url.origin, resolveSignedGrantMode(options), publicOrigin), {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", Vary: vary },
        });
      }
      const response = rootDocument();
      response.headers.set("Vary", vary);
      return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
    }
    if (request.method === "GET" && (url.pathname === "/console" || url.pathname === "/dashboard")) {
      // One nonce per response: the console's only inline script carries it
      // and the CSP refuses every other inline script or event handler.
      const consoleNonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
      return new Response(createConsoleHtml(url.origin, consoleNonce), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            `default-src 'none'; script-src 'nonce-${consoleNonce}'; style-src 'unsafe-inline'; ` +
            `img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        },
      });
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ status: "ok" });
    }
    // Public ownership proof for the remote MCP listing. Keep this until the
    // mcprush reviewer has decided the claim; it is not an API credential.
    if ((request.method === "GET" || request.method === "HEAD") &&
        url.pathname === "/.well-known/mcprush.com-claim.txt") {
      return new Response(request.method === "HEAD" ? null :
        "mcprush.com-claim-vassiliylakhonin-vizier-mcp-3a0466a42bb7182a82fe6cf0\n", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/robots.txt") {
      return new Response(request.method === "HEAD" ? null : createVizierRobotsTxt(url.origin, publicOrigin), {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" },
      });
    }
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/sitemap.xml") {
      if (publicOrigin !== url.origin) return Response.redirect(`${publicOrigin}/sitemap.xml`, 308);
      return new Response(request.method === "HEAD" ? null : createVizierSitemap(publicOrigin), {
        status: 200,
        headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" },
      });
    }
    if (request.method === "GET" && (url.pathname === "/favicon.ico" || url.pathname === "/favicon.svg")) {
      return new Response(FAVICON_SVG, {
        status: 200,
        headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=86400" },
      });
    }
    if (request.method === "GET" && url.pathname === "/docs") {
      return docsDocument(options);
    }
    if (request.method === "GET" && url.pathname === "/examples") {
      return examplesDocument();
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/openapi.json" ||
        url.pathname === "/.well-known/openapi.json")
    ) {
      return jsonResponse(createOpenApiDocument(url.origin), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/ai-catalog.json" ||
        url.pathname === "/.well-known/ard.json")
    ) {
      return jsonResponse(createAiCatalog(url.origin), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/llms.txt" || url.pathname === "/.well-known/llms.txt")
    ) {
      return new Response(createVizierLlmsTxt(url.origin), {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        },
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/agents.txt" || url.pathname === "/.well-known/agents.txt")
    ) {
      return new Response(createVizierAgentsTxt(url.origin), {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        },
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/mcp.json" ||
        url.pathname === "/.well-known/mcp" ||
        url.pathname === "/mcp.json")
    ) {
      return jsonResponse(createMcpServerManifest(url.origin), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/owners.json" ||
        url.pathname === "/.well-known/agent-directory.json" ||
        url.pathname === "/agent-directory.json")
    ) {
      return jsonResponse(
        url.pathname === "/.well-known/owners.json"
          ? createVizierOwnersDocument()
          : createAiCatalog(url.origin),
        200,
        { "Cache-Control": "public, max-age=300" },
      );
    }
    if (request.method === "GET" && url.pathname === "/.well-known/mcp-probing.json") {
      return jsonResponse(createMcpCapabilityDocument(url.origin), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/glama.json" ||
        url.pathname === "/glama.json")
    ) {
      return jsonResponse(createVizierGlamaJson(), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/agent-card.json" ||
        url.pathname === "/.well-known/agent.json")
    ) {
      const card = await maybeSignAgentCard(
        createAgentCard(url.origin),
        options.agentCardSigningKey,
        // Only the canonical published card can populate this table. Other
        // origins (including local/test hosts) retain the fresh-sign fallback,
        // so a supplied Host cannot create arbitrary persistent cache entries.
        url.origin === "https://vizier.agendamcp.dpdns.org" ? options.db : undefined,
      );
      return jsonResponse(card, 200, {
        "Cache-Control": "public, max-age=300",
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      return jsonResponse(createVizierOAuthProtectedResource(url.origin), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }
    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/jwks.json"
    ) {
      return jsonResponse(
        createJwks(
          options.agentCardSigningKey,
          options.receiptSigningKey,
        ),
        200,
        {
        "Cache-Control": "public, max-age=3600",
        },
      );
    }
    // The agent card names /a2a, but a caller who copies the base URL or
    // assumes the common A2A path used to get a bare 404. Measured 2026-08-18:
    // every sibling Worker of this account answers SendMessage on "/", so the
    // 404 read as "this agent is down" rather than "wrong path".
    if (
      request.method === "POST" &&
      (url.pathname === "/a2a" ||
        url.pathname === "/" ||
        url.pathname === "/message/send")
    ) {
      if ((await gateAnonymousCall(request, options, "a2a")) === "throttled") {
        return rateLimitedResponse();
      }
      return await handleA2aRequest(request, options);
    }
    // Public Glama connector ownership proof. This is not an API credential.
    if (
      request.method === "GET" &&
      url.origin === "https://vizier.agendamcp.dpdns.org" &&
      url.pathname === "/mcp/.well-known/glama.json"
    ) {
      return jsonResponse({
        $schema: "https://glama.ai/mcp/schemas/connector.json",
        claim: "glama_claim_TBd9gORIQ3KrapalHQnNaepdo_kYCGQx",
      }, 200, { "Cache-Control": "public, max-age=300" });
    }
    if (request.method === "POST" && url.pathname === "/mcp") {
      if ((await gateAnonymousCall(request, options, "mcp")) === "throttled") {
        return rateLimitedResponse();
      }
      return await handleMcpRequest(request, options);
    }
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/mcp") {
      // Streamable HTTP clients opening an SSE GET need 405 when the server
      // does not support streaming. A 200 JSON document can trigger reconnects.
      if (request.method === "GET" && requestsMcpSse(request.headers.get("Accept"))) {
        return new Response(null, {
          status: 405,
          headers: {
            Allow: "HEAD, POST, OPTIONS",
            "Accept-Post": "application/json",
            "Cache-Control": "no-store",
            Vary: "Accept",
          },
        });
      }
      const headers = {
        Allow: "GET, HEAD, POST, OPTIONS",
        Vary: "Accept",
        "Accept-Post": "application/json",
        "Cache-Control": "public, max-age=300",
      };
      if (request.method === "HEAD") return new Response(null, { status: 200, headers });
      return jsonResponse(createMcpCapabilityDocument(url.origin), 200, headers);
    }
    if (url.pathname === "/mcp") {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use GET for capabilities or POST for MCP JSON-RPC.",
          },
          server_card: `${url.origin}/.well-known/mcp.json`,
        },
        405,
        { Allow: "GET, HEAD, POST, OPTIONS" },
      );
    }
    if (
      request.method === "POST" &&
      (url.pathname === "/v1/verify/evaluate" || url.pathname === "/playground/evaluate")
    ) {
      const limiter = options.anonymousRateLimiter;
      if (
        limiter !== undefined &&
        !(
          await limiter.limit({
            key: request.headers.get("CF-Connecting-IP") ?? "unattributed",
          })
        ).success
      ) {
        return jsonResponse(
          {
            error: {
              code: "RATE_LIMITED",
              message: "Evaluation rate limit exceeded. Please retry in 60 seconds or provide an API key.",
            },
          },
          429,
        );
      }
      return await handleVerifyEvaluate(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/verify") {
      return await handleVerify(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/circuit-breaker/reset") {
      return await handleCircuitBreakerReset(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/grants/revoke") {
      return await handleGrantRevoke(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/sanctions/screen") {
      return await handleSanctionsScreen(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/sanctions/screen-entity") {
      return await handleSanctionsScreenEntity(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/sanctions/entries") {
      return await handleSanctionsEntry(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/dlp/scan") {
      return await handleDlpScan(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/numeric-consistency/scan") {
      return await handleNumericConsistencyScan(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/quorum/propose") {
      return await handleQuorumPropose(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/quorum/approve") {
      return await handleQuorumApprove(request, options);
    }
    if (request.method === "GET" && url.pathname.startsWith("/v1/quorum/proposals/")) {
      const proposalId = url.pathname.slice("/v1/quorum/proposals/".length);
      return await handleQuorumGet(proposalId, request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/covenants") {
      return await handleCovenantActivation(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/authorizations") {
      return await handleCovenantAuthorization(request, options, url.origin);
    }
    if (request.method === "POST" && url.pathname === "/v1/outcomes") {
      return await handleOutcomeRecording(request, options, url.origin);
    }
    if (request.method === "GET" && url.pathname === "/v1/insights") {
      return await handleInsights(request, options);
    }
    if (request.method === "GET" && url.pathname === "/v1/insights/funnel") {
      return await handleDemandFunnel(request, options);
    }
    if (request.method === "GET" && url.pathname === "/v1/audit/chain/head") {
      return await handleAuditChainHead(request, options);
    }
    if (request.method === "GET" && url.pathname === "/v1/audit/chain") {
      return await handleAuditChain(request, options);
    }
    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      return await handleChatCompletions(request, options);
    }
    if (request.method === "GET" && url.pathname === "/v1/models") {
      return await handleModels();
    }
    if (request.method === "POST" && url.pathname === "/v1/admin/keys") {
      return await handleAdminCreateKey(request, options);
    }
    if (request.method === "GET" && url.pathname === "/v1/admin/keys") {
      return await handleAdminListKeys(request, options, url);
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/v1/admin/keys/")) {
      const keyId = url.pathname.slice("/v1/admin/keys/".length);
      return await handleAdminRevokeKey(request, options, keyId, url);
    }
    if (url.pathname === "/v1/chat/completions") {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use POST for this endpoint.",
          },
        },
        405,
        { Allow: "POST" },
      );
    }
    if (url.pathname === "/v1/models") {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use GET for this endpoint.",
          },
        },
        405,
        { Allow: "GET" },
      );
    }
    if (url.pathname === "/v1/verify") {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use POST for this endpoint.",
          },
        },
        405,
        { Allow: "POST" },
      );
    }
    if (
      url.pathname === "/v1/circuit-breaker/reset" ||
      url.pathname === "/v1/sanctions/screen" ||
      url.pathname === "/v1/sanctions/screen-entity" ||
      url.pathname === "/v1/sanctions/entries" ||
      url.pathname === "/v1/dlp/scan" ||
      url.pathname === "/v1/numeric-consistency/scan" ||
      url.pathname === "/v1/quorum/propose" ||
      url.pathname === "/v1/quorum/approve" ||
      url.pathname === "/v1/covenants" ||
      url.pathname === "/v1/authorizations" ||
      url.pathname === "/v1/outcomes"
    ) {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use POST for this endpoint.",
          },
        },
        405,
        { Allow: "POST" },
      );
    }
    if (url.pathname.startsWith("/v1/quorum/proposals/")) {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use GET for this endpoint.",
          },
        },
        405,
        { Allow: "GET" },
      );
    }
    if (url.pathname === "/v1/insights") {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use GET for this endpoint.",
          },
        },
        405,
        { Allow: "GET" },
      );
    }
    if (url.pathname === "/v1/audit/chain" || url.pathname === "/v1/audit/chain/head") {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Use GET for this endpoint.",
          },
        },
        405,
        { Allow: "GET" },
      );
    }
    return jsonResponse(
      {
        error: {
          code: "NOT_FOUND",
          message: "Route not found.",
          data: {
            routes: {
              "GET /": "service index",
              "GET /docs": "field reference for a verification request",
              "GET /openapi.json": "OpenAPI 3.1 contract for all REST resources",
              "GET /.well-known/openapi.json": "well-known alias for the OpenAPI contract",
              "GET /.well-known/ai-catalog.json": "machine discovery catalog",
              "GET /examples": "worked ALLOW, REVIEW and BLOCK examples",
              "GET /health": "liveness",
              "GET /.well-known/agent-card.json": "A2A agent card",
              "POST /a2a": "A2A SendMessage (also accepted on / and /message/send)",
              "GET /.well-known/mcp.json": "MCP server manifest (registry server.json)",
              "POST /mcp": "MCP JSON-RPC",
              "POST /v1/verify": "REST verification",
              "POST /v1/circuit-breaker/reset": "operator reset for tripped agent circuit breaker",
              "POST /v1/sanctions/screen": "pre-action sanctions screening query",
              "POST /v1/sanctions/screen-entity": "OFAC 50% Rule and aggregated beneficial ownership screening",
              "POST /v1/sanctions/entries": "operator ingestion of custom sanctions entries",
              "POST /v1/dlp/scan": "pre-flight PII and secret leak scan",
              "POST /v1/numeric-consistency/scan": "pre-flight numeric consistency check (conflicting metrics, upside recomputation)",
              "POST /v1/covenants": "activate an accepted Action Covenant",
              "POST /v1/authorizations": "authorize an exact covenant action",
              "POST /v1/outcomes": "bind an execution outcome to an authorization",
              "GET /v1/audit/chain": "recompute and verify the hash-chained audit receipt log",
              "GET /v1/audit/chain/head": "public chain head: newest receipt hash and row counts, for external anchoring",
              "GET /v1/insights": "authenticated metadata-only audit counts",
            },
            contact: "vassiliy.lakhonin@gmail.com",
          },
        },
      },
      404,
    );
  } catch (error) {
    if (error instanceof TransportRequestError) {
      return errorResponse(error);
    }
    if (error instanceof ActionCovenantError) {
      return errorResponse(
        new TransportRequestError(422, error.code, error.message),
      );
    }
    console.error(
      JSON.stringify({
        event: "vizier.request.failed",
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return errorResponse(
      new TransportRequestError(
        500,
        "INTERNAL_ERROR",
        "The request could not be processed.",
      ),
    );
  }
}

export async function handleHttpRequest(request: Request, options: TransportOptions = {}): Promise<Response> {
  const started = performance.now();
  const response = await handleHttpRequestInner(request, options);
  const url = new URL(request.url);
  // MCP observations include the parsed method and RPC error. Do not count twice.
  if (!hasAccessObservation(response)) {
    const read = request.method === "GET" || request.method === "HEAD";
    const path = read ? DISCOVERY_REDIRECTS[url.pathname] ?? url.pathname : url.pathname;
    const step = trafficStep(path);
    const metadataRoute = httpMetadataRoute(path);
    const metadata = (read && metadataRoute !== "other_metadata") ||
      (step !== "action" && step !== "api" && step !== "other");
    const failedMcp = consumeFailedMcpObservation(request);
    const operation = failedMcp?.operation ?? (path === "/health" ? "health" : metadata ? "metadata" :
      step === "action" || step === "api" ? "action" : "other");
    const discoveryVariant = request.method === "GET" && metadataRoute === "mcp_discovery"
      ? mcpDiscoveryVariant(url.pathname) : undefined;
    const timestamp = discoveryVariant ? new Date().toISOString() : undefined;
    const correlation = timestamp && (response.status === 200 || response.status === 304) &&
      !request.headers.has("authorization") && !request.headers.has("x-vizier-key")
      ? await mcpCallerCorrelation(request, options.mcpCorrelationKey, timestamp, "discovery")
      : undefined;
    logServiceAccess(request, operation, response, {
      ...(failedMcp ? {connection: failedMcp.connection, mcpTool: failedMcp.mcpTool, mcpCall: failedMcp.mcpCall} : {}),
      metadataRoute: operation === "metadata" ? metadataRoute : undefined,
      discoveryVariant,
      timestamp,
      correlation,
      ioElapsedMs: performance.now() - started,
    });
  }
  return response;
}
