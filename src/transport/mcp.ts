import { assertEvaluationCannotAllow, EVALUATION_METADATA } from "./evaluation-boundary";
import { mcpCallerCorrelation } from "./mcp-correlation";
import { logServiceAccess, ACCESS_OPERATIONS, type McpArgumentIssue, type McpToolFailure, type McpCallEvidence } from "./access-telemetry";
import { z } from "zod";
import { canonicalize } from "../core/receipts";

import { firstMcpCheck, grantReadiness, grantInstructions } from "./onboarding";

import { verificationRequestSchema, verificationResponseSchema } from "../core/index";
import { verifyTransportAction } from "./verification";
import {
  jsonResponse,
  readLimitedJson,
  type TransportOptions,
  TransportRequestError,
} from "./shared";
import { authorizeEnforcement } from "./auth";
import { SERVICE_VERSION } from "../version";
import { MCP_PROTOCOL_VERSION, SESSION_PROTOCOL_VERSIONS, STATELESS_ACCEPTED_REVISIONS, DEFAULT_SESSION_PROTOCOL_VERSION, MCP_HEADER_ISSUE_GUIDANCE, connectionHint, toolDiscoveryHint, type McpRejection, type McpConnectionObservation, type McpHeaderIssue, observedRevision, observedClientFamily } from "./mcp-profiles";

// Revisions that predate the stateless 2026-07-28 handshake. Shipping clients
// (Claude Code, Cursor, the MCP Inspector) still open a session with
// `initialize` and negotiate one of these. Measured 2026-09-02 against the
// deployed Worker: a standard `initialize` was rejected with -32600 because the
// stateless schema requires the 2026-07-28 `_meta` block, so the endpoint was
// unreachable from every off-the-shelf client. Both profiles are served from
// the same handler; the request body selects which one applies.
const connectionRejections = new WeakMap<Response, McpRejection>();
interface McpObservation {
  operation: string;
  connection: McpConnectionObservation;
  mcpTool?: "vizier_verify_action" | "unknown" | null;
  mcpCall: McpCallEvidence;
}
const activeObservations = new WeakMap<Request, McpObservation>();
// If verification throws, HTTP preserves its existing failure response; recover
// only the bounded observation context so the failed attempt is counted once.
export function consumeFailedMcpObservation(request: Request): McpObservation | undefined {
  const observation = activeObservations.get(request);
  activeObservations.delete(request);
  return observation;
}

const SERVER_INFO = Object.freeze({
  name: "vizier",
  title: "Vizier",
  version: SERVICE_VERSION,
  description: "Deterministic authorization checks for actions proposed by AI agents.",
});

const requestMetaSchema = z.looseObject({
  "io.modelcontextprotocol/protocolVersion": z.string(),
  "io.modelcontextprotocol/clientInfo": z
    .looseObject({ name: z.string(), version: z.string() })
    .optional(),
  "io.modelcontextprotocol/clientCapabilities": z.record(z.string(), z.unknown()),
});

const requestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().finite()]),
  method: z.string().min(1),
  params: z.looseObject({ _meta: requestMetaSchema }),
});

// Session-profile messages carry no `_meta` contract, and notifications carry
// no `id` at all.
const sessionMessageSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().finite()]).optional(),
  method: z.string().min(1),
  params: z.looseObject({}).optional(),
});

type McpRequest = z.infer<typeof requestSchema>;
type SessionMessage = z.infer<typeof sessionMessageSchema>;

const toolInputSchema = z.toJSONSchema(verificationRequestSchema, {
  target: "draft-2020-12",
  unrepresentable: "any",
});

// This list is derived from the same schema that enforces the call.
const requiredToolArguments = toolInputSchema.required ?? [];
const argumentLocation = "params.arguments";
const argumentPlacement = `Put ${requiredToolArguments.join(", ")} inside ${argumentLocation}.`;

// Use the generated input schema, never caller-supplied keys, to name the
// required fields in brief recovery messages (including clients that hide
// JSON-RPC error.data). Nullable objects have their own object branch.
type PublicRequiredSchema = {
  required?: readonly string[];
  properties?: Record<string, PublicRequiredSchema | boolean>;
  anyOf?: readonly (PublicRequiredSchema | boolean)[];
};
function requiredObjectKeys(schema: PublicRequiredSchema | boolean | undefined): readonly string[] {
  if (typeof schema !== "object" || schema === null) return [];
  return schema.required ?? schema.anyOf?.flatMap(branch => requiredObjectKeys(branch)) ?? [];
}
const publicInputSchema: PublicRequiredSchema = toolInputSchema;
const nestedRequiredKeys = Object.fromEntries(requiredToolArguments.map(key => [
  key, requiredObjectKeys(publicInputSchema.properties?.[key]),
]));
const requiredFieldSummary = `Required child keys: ${Object.entries(nestedRequiredKeys)
  .filter(([, keys]) => keys.length).map(([key, keys]) => `${key} (${keys.join(", ")})`).join("; ")}. Nullable required fields must be present (use null only when appropriate). Objects such as action.parameters and authority.constraints may be empty, but must be supplied.`;
const publicRequiredPaths = new Set(requiredToolArguments.flatMap(key => [
  key, ...(nestedRequiredKeys[key] ?? []).map(child => `${key}.${child}`),
]));
const sdkFirstCheckInstruction = "For an SDK client, pass the example as the arguments object, not a JSON-RPC envelope (Python: call_tool(name, arguments=example); TypeScript: callTool({name, arguments: example})).";

const verifyTool = Object.freeze({
  name: "vizier_verify_action",
  title: "Verify Agent Action",
  description:
    "Before a purchase, deployment or other external action, check whether an AI agent has delegated authority for the exact action and target. Supply agent, principal, proposed action, authority, context and the real signed grant where required. Get ALLOW, REVIEW or BLOCK, reason codes and a request-bound receipt. This checks authorization, not whether a downstream action completed; it does not execute the action. Anonymous evaluation never authorizes ALLOW.",
  inputSchema: toolInputSchema,
  outputSchema: z.toJSONSchema(verificationResponseSchema, { target: "draft-2020-12" }),
  annotations: {
    title: "Verify Agent Action",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
});

function verifyToolForOptions(options: TransportOptions, stateless: boolean, revision: string | null) {
  const readiness = grantReadiness(options);
  return {
    ...verifyTool,
    // Clients that don't surface _meta can still find the valid shape here.
    inputSchema: { ...verifyTool.inputSchema, examples: [readiness.example_arguments] },
    description: [
      `${verifyTool.description} Use params.name = "${verifyTool.name}". ${argumentPlacement} For your first check, pass the synthetic arguments below without a Bearer token and expect BLOCK or REVIEW. Use this sample for evaluation only. ${sdkFirstCheckInstruction} ${requiredFieldSummary}`,
      JSON.stringify(readiness.example_arguments),
      grantInstructions(options),
    ].join("\n\n"),
    _meta: { "com.vizier/readiness": { ...readiness, required_argument_child_keys: nestedRequiredKeys, first_check: firstMcpCheck(stateless, revision) } },
  };
}

function responseMeta(): Readonly<Record<string, unknown>> {
  return { "io.modelcontextprotocol/serverInfo": SERVER_INFO };
}

function mcpError(
  id: string | number | undefined,
  code: number,
  message: string,
  status: number,
  data?: unknown,
  rejection?: McpRejection,
): Response {
  const errorData = rejection === undefined ? data : {
    ...(typeof data === "object" && data !== null ? data : {}),
    connection_hint: connectionHint(rejection),
  };
  const response = jsonResponse(
    {
      jsonrpc: "2.0",
      ...(id === undefined ? {} : { id }),
      error: { code, message, ...(errorData === undefined ? {} : { data: errorData }) },
    },
    status,
  );
  if (rejection !== undefined) connectionRejections.set(response, rejection);
  return response;
}

function mcpResult(id: string | number, result: Record<string, unknown>): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result: {
      ...result,
      resultType: "complete",
      _meta: { ...responseMeta(), ...(typeof result._meta === "object" && result._meta !== null ? result._meta : {}) },
    },
  });
}

function sessionResult(
  id: string | number,
  result: Record<string, unknown>,
): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result });
}

function acceptsMcpResponse(request: Request): boolean {
  const accepted = request.headers
    .get("Accept")
    ?.split(",")
    .map((value) => value.trim().split(";", 1)[0]);
  return (
    accepted?.includes("application/json") === true &&
    accepted.includes("text/event-stream")
  );
}

// Session clients are told to send both media types, but several send only
// `application/json`. Refuse only a client that can accept neither.
function acceptsSessionResponse(request: Request): boolean {
  const header = request.headers.get("Accept");
  if (header === null) {
    return true;
  }
  const accepted = header.split(",").map((value) => value.trim().split(";", 1)[0]);
  return (
    accepted.includes("application/json") ||
    accepted.includes("text/event-stream") ||
    accepted.includes("*/*") ||
    accepted.includes("application/*")
  );
}

function validateOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return origin === null || origin === new URL(request.url).origin;
}

// The stateless profile is selected by the request itself: only 2026-07-28
// carries the protocol version inside `params._meta`. Session-lifecycle
// methods are the exception: a client that mirrors its revision into `_meta`
// still means a session when it sends initialize, and refusing it there
// (profile_method_mismatch) stranded every measured external caller that
// connected this way. Answer session-lifecycle methods on the session
// profile regardless of `_meta`.
const SESSION_LIFECYCLE_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "notifications/initialized",
]);
// Revision strings are dated (2024-11-05, 2025-11-25, ...); a dated value this
// endpoint has not pinned still names an MCP revision, not garbage input.
const DATED_REVISION = /^\d{4}-\d{2}-\d{2}$/;
function usesStatelessProfile(input: unknown): boolean {
  if (typeof input !== "object" || input === null) {
    return false;
  }
  const method = (input as { method?: unknown }).method;
  if (typeof method === "string" && SESSION_LIFECYCLE_METHODS.has(method)) {
    return false;
  }
  const params = (input as { params?: unknown }).params;
  if (typeof params !== "object" || params === null) {
    return false;
  }
  const meta = (params as { _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) {
    return false;
  }
  return (
    typeof (meta as Record<string, unknown>)[
      "io.modelcontextprotocol/protocolVersion"
    ] === "string"
  );
}

function invalidMcpHeaders(id: McpRequest["id"], issues: McpHeaderIssue[]): Response {
  return mcpError(id, -32020, issues.map(issue => MCP_HEADER_ISSUE_GUIDANCE[issue]).join(" "),
    400, { header_issues: issues }, "header_mismatch");
}

function validateHeaders(request: Request, body: McpRequest): Response | null {
  const headerVersion = request.headers.get("MCP-Protocol-Version");
  const bodyVersion = body.params._meta["io.modelcontextprotocol/protocolVersion"];
  const headerMethod = request.headers.get("Mcp-Method");
  const issues: McpHeaderIssue[] = [];
  if (headerVersion === null) issues.push("protocol_version_missing");
  else if (headerVersion !== bodyVersion) issues.push("protocol_version_mismatch");
  if (headerMethod === null) issues.push("method_missing");
  else if (headerMethod !== body.method) issues.push("method_mismatch");
  if (issues.length) return invalidMcpHeaders(body.id, issues);

  // The stateless methods are identical across every published revision, so
  // a caller mirroring a session revision into `_meta` is served instead of
  // refused; only revisions outside the published set keep the hard error.
  if (
    typeof bodyVersion !== "string" ||
    !STATELESS_ACCEPTED_REVISIONS.includes(bodyVersion)
  ) {
    return mcpError(
      body.id,
      -32022,
      "The requested MCP protocol version is not supported.",
      400,
      { supported: [...STATELESS_ACCEPTED_REVISIONS], requested: bodyVersion },
      "unsupported_version",
    );
  }

  if (body.method === "tools/call") {
    const name = body.params.name;
    const headerName = request.headers.get("Mcp-Name");
    if (headerName === null) return invalidMcpHeaders(body.id, ["name_missing"]);
    if (typeof name !== "string" || headerName !== name) return invalidMcpHeaders(body.id, ["name_mismatch"]);
  }
  return null;
}

type ToolOutcome =
  | {
      readonly kind: "error";
      readonly code: number;
      readonly status: number;
      readonly message: string;
      readonly failure: McpToolFailure;
      readonly data?: Record<string, unknown>;
    }
  | { readonly kind: "result"; readonly result: Record<string, unknown> };

function toolErrorResponse(id: string | number, outcome: Extract<ToolOutcome, {kind: "error"}>): Response {
  return mcpError(id, outcome.code, outcome.message, outcome.status, {
    ...outcome.data, tool_failure: outcome.failure,
  });
}

function toolRecovery(request: Request, params: Record<string, unknown>) {
  const stateless = usesStatelessProfile({params});
  const revision = request.headers.get("MCP-Protocol-Version");
  return {
    ...toolDiscoveryHint(stateless, [verifyTool.name], revision),
    argument_location: argumentLocation,
    required_argument_keys: requiredToolArguments,
    required_argument_child_keys: nestedRequiredKeys,
    first_check: firstMcpCheck(stateless, revision),
  };
}

// Log categories only. Zod paths and messages remain in the caller's response.
function argumentIssueCategory(issue: z.core.$ZodIssue, input: unknown): McpArgumentIssue {
  if (issue.code === "unrecognized_keys") return "unknown_field";
  if (issue.code !== "invalid_type") return "invalid_value";
  let value = input;
  for (const key of issue.path) {
    value = value !== null && typeof value === "object" && Object.hasOwn(value, key)
      ? (value as Record<PropertyKey, unknown>)[key] : undefined;
  }
  return value === undefined ? "missing_required" : "invalid_type";
}

// Recognize common first-call wrappers only to explain the mistake. Never
// unwrap, deserialize, fill in authority, or automatically evaluate input.
function argumentEnvelopeHint(input: unknown): string {
  if (typeof input === "string") return "A JSON string is not an arguments object. Pass your object to the SDK before serializing the outer JSON-RPC request once.";
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "";
  const object = input as Record<string, unknown>;
  if (Object.hasOwn(object, "jsonrpc") && object.method === "tools/call" && Object.hasOwn(object, "params")) {
    return "Do not pass a nested JSON-RPC envelope as arguments. Pass only the inner params.arguments object in the outer call.";
  }
  if (Object.hasOwn(object, "name") && Object.hasOwn(object, "arguments")) {
    return "Do not pass the SDK call wrapper as arguments. Put the tool name in the SDK name field and pass only its arguments object separately.";
  }
  const keys = Object.keys(object);
  if (keys.length === 1 && keys[0] === "request") return "Do not put the verification fields inside a request wrapper. Put the fields directly in params.arguments.";
  if (keys.length === 1 && keys[0] === "input") return "Do not put the verification fields inside an input wrapper. Put the fields directly in params.arguments.";
  return "";
}

// Error.message is visible in SDK exceptions even if a host drops error.data.
// Keep it useful and bounded. Only schema-owned field names may enter it.
function argumentRepairMessage(issues: readonly z.core.$ZodIssue[], input: unknown) {
  const missing = [...new Set(issues
    .filter(issue => argumentIssueCategory(issue, input) === "missing_required")
    .map(issue => issue.path.map(String).join("."))
    .filter(path => publicRequiredPaths.has(path)))];
  const missingPaths = input === undefined ? [argumentLocation] : missing.map(path => `${argumentLocation}.${path}`);
  const fieldCorrection = input === undefined || input === null || typeof input !== "object" || Array.isArray(input)
    ? `${argumentLocation} must be a JSON object.`
    : missingPaths.length > 0 ? `Missing required: ${missingPaths.join(", ")}.` : "Correct the invalid fields listed in error.data.issues.";
  const correction = [fieldCorrection, argumentEnvelopeHint(input)].filter(Boolean).join(" ");
  const instruction = "Do not invent real authority or replay the rejected call. For a separate fictional evaluation, copy the tools/list inputSchema example as arguments without a Bearer token; only BLOCK or REVIEW is possible.";
  return { missingPaths, correction, instruction };
}

// One verification path for both profiles: authorization, argument validation,
// and the decision are identical; only the JSON-RPC envelope differs.
async function runVerifyTool(
  request: Request,
  params: Record<string, unknown>,
  options: TransportOptions,
  requestId: string,
): Promise<ToolOutcome> {
  // Same boundary as A2A: an anonymous caller gets an evaluation-only decision
  // that cannot return ALLOW, a supplied credential that is wrong is rejected.
  // Without this a client that found the server in a registry could list the
  // tool and never call it.
  const authorization = await authorizeEnforcement(request, options.apiKey, {
    allowMissingCredentialForEvaluation: true,
  });
  const observation = activeObservations.get(request)?.mcpCall;
  if (observation) observation.authStatus = authorization;
  if (authorization === "denied") {
    return {
      kind: "error",
      code: -32001,
      status: 401,
      message: "The supplied Bearer token is not valid for enforcement mode.",
      failure: "invalid_credential",
    };
  }
  if (params.name !== verifyTool.name) {
    return { kind: "error", code: -32602, status: 200, message: `Unknown tool name. Set params.name to "${verifyTool.name}". ${argumentPlacement}`,
      failure: "unknown_tool", data: { tool_hint: toolRecovery(request, params) } };
  }
  const parsed = verificationRequestSchema.safeParse(params.arguments);
  if (!parsed.success) {
    const repair = argumentRepairMessage(parsed.error.issues, params.arguments);
    return {
      kind: "error",
      code: -32602,
      status: 200,
      message: `Tool arguments failed validation. ${repair.correction} ${argumentPlacement} ${repair.instruction}`,
      failure: "invalid_tool_arguments",
      data: {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          path: issue.path.map(String),
          message: issue.message,
        })),
        issue_categories: [...new Set(parsed.error.issues.map(issue => argumentIssueCategory(issue, params.arguments)))].sort(),
        argument_repair: { missing_required_paths: repair.missingPaths, correction: repair.correction, instruction: repair.instruction },
        tool_hint: toolRecovery(request, params),
      },
    };
  }

  if (observation) {
    // Compare only to the public fixture, never emit its contents or caller data.
    try {
      observation.documentedExample = canonicalize(params.arguments) === canonicalize(grantReadiness({}).example_arguments);
    } catch { /* Classification is optional; do not affect verification. */ }
  }
  const normalizedRequest = {
    ...parsed.data,
    context: { ...parsed.data.context, source: "mcp" as const },
  };
  const result = await verifyTransportAction(normalizedRequest, options, { enforce: authorization === "authenticated" });
  if (authorization === "evaluation") assertEvaluationCannotAllow(result.decision);
  if (observation) observation.decision = result.decision;
  console.log(
    JSON.stringify({
      event: "vizier.mcp.completed",
      request_id: normalizedRequest.context.request_id ?? requestId,
      receipt_id: result.receipt.id,
      decision: result.decision,
      reason_codes: result.reason_codes,
    }),
  );
  return {
    kind: "result",
    result: {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      ...(authorization === "evaluation" ? { _meta: EVALUATION_METADATA } : {}),
      isError: false,
    },
  };
}

async function callVerifyTool(
  request: Request,
  body: McpRequest,
  options: TransportOptions,
): Promise<Response> {
  const outcome = await runVerifyTool(
    request,
    body.params,
    options,
    String(body.id),
  );
  return outcome.kind === "error"
    ? toolErrorResponse(body.id, outcome)
    : mcpResult(body.id, outcome.result);
}

async function handleStatelessRequest(
  request: Request,
  input: unknown,
  options: TransportOptions,
): Promise<Response> {
  if (!acceptsMcpResponse(request)) {
    return mcpError(
      undefined,
      -32020,
      "Accept must include application/json and text/event-stream.",
      400,
      undefined,
      "accept_mismatch",
    );
  }

  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) {
    return mcpError(undefined, -32600, "Invalid MCP request.", 400, undefined, "invalid_request");
  }
  const headerError = validateHeaders(request, parsed.data);
  if (headerError !== null) {
    return headerError;
  }

  switch (parsed.data.method) {
    case "server/discover":
      return mcpResult(parsed.data.id, {
        supportedVersions: [...STATELESS_ACCEPTED_REVISIONS],
        capabilities: { tools: { listChanged: false } },
        instructions: grantInstructions(options),
        ttlMs: 300_000,
        cacheScope: "public",
      });
    case "tools/list":
      return mcpResult(parsed.data.id, {
        tools: [verifyToolForOptions(options, true, request.headers.get("MCP-Protocol-Version"))],
        ttlMs: 300_000,
        cacheScope: "public",
      });
    case "tools/call":
      return callVerifyTool(request, parsed.data, options);
    default:
      return mcpError(parsed.data.id, -32601, "Method not found.", 404, undefined,
        parsed.data.method === "initialize" || parsed.data.method === "notifications/initialized"
          ? "profile_method_mismatch" : "method_not_found");
  }
}

function negotiateSessionVersion(params: Record<string, unknown> | undefined): string {
  const requested = params?.protocolVersion;
  if (typeof requested === "string" && SESSION_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  // A client that mirrored its revision into `_meta` instead of the
  // initialize field asked for that revision; honor it when it is one this
  // endpoint answers, rather than forcing the default.
  const meta = params?._meta;
  const mirrored = typeof meta === "object" && meta !== null
    ? (meta as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"]
    : undefined;
  return typeof mirrored === "string" && SESSION_PROTOCOL_VERSIONS.includes(mirrored)
    ? mirrored
    : DEFAULT_SESSION_PROTOCOL_VERSION;
}

async function handleSessionRequest(
  request: Request,
  input: unknown,
  options: TransportOptions,
): Promise<Response> {
  if (!acceptsSessionResponse(request)) {
    return mcpError(
      undefined,
      -32020,
      "Accept must include application/json or text/event-stream.",
      400,
      undefined,
      "accept_mismatch",
    );
  }

  const parsed = sessionMessageSchema.safeParse(input);
  if (!parsed.success) {
    return mcpError(undefined, -32600, "Invalid MCP request.", 400, undefined, "invalid_request");
  }
  const message: SessionMessage = parsed.data;

  // The header is absent on `initialize` and carries the negotiated revision
  // afterwards. Session behavior is identical across revisions, so any dated
  // revision is answered; reject only a value that is no revision at all.
  const headerVersion = request.headers.get("MCP-Protocol-Version");
  if (
    headerVersion !== null &&
    headerVersion !== MCP_PROTOCOL_VERSION &&
    !SESSION_PROTOCOL_VERSIONS.includes(headerVersion) &&
    !DATED_REVISION.test(headerVersion)
  ) {
    return mcpError(
      message.id,
      -32022,
      "The requested MCP protocol version is not supported.",
      400,
      {
        supported: [MCP_PROTOCOL_VERSION, ...SESSION_PROTOCOL_VERSIONS],
        requested: headerVersion,
      },
      "unsupported_version",
    );
  }

  // Notifications and responses carry no id and get no JSON-RPC reply.
  if (message.id === undefined) {
    return new Response(null, { status: 202 });
  }

  switch (message.method) {
    case "initialize":
      return sessionResult(message.id, {
        protocolVersion: negotiateSessionVersion(message.params),
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: SERVER_INFO.name,
          title: SERVER_INFO.title,
          version: SERVER_INFO.version,
        },
        instructions: grantInstructions(options),
      });
    case "ping":
      return sessionResult(message.id, {});
    case "tools/list":
      return sessionResult(message.id, { tools: [verifyToolForOptions(options, false, headerVersion)] });
    case "tools/call": {
      const outcome = await runVerifyTool(
        request,
        message.params ?? {},
        options,
        String(message.id),
      );
      return outcome.kind === "error"
        ? toolErrorResponse(message.id, outcome)
        : sessionResult(message.id, outcome.result);
    }
    default:
      return mcpError(message.id, -32601, "Method not found.", 200, undefined,
        message.method === "server/discover" ? "profile_method_mismatch" : "method_not_found");
  }
}

async function handleMcpRequestInner(
  request: Request,
  options: TransportOptions,
  observation: McpObservation,
): Promise<Response> {
  if (!validateOrigin(request)) {
    return mcpError(
      undefined,
      -32020,
      "Origin is not allowed for this MCP endpoint.",
      403,
      undefined,
      "origin_rejected",
    );
  }

  let input: unknown;
  try {
    input = await readLimitedJson(request);
    const method = typeof input === "object" && input !== null && "method" in input ? input.method : undefined;
    observation.operation = typeof method === "string" && ACCESS_OPERATIONS.has(method) ? method : "other";
  } catch (error) {
    if (error instanceof TransportRequestError) {
      const code = error.code === "INVALID_JSON" ? -32700 : -32600;
      const reason = error.code === "INVALID_JSON" ? "invalid_json"
        : error.code === "PAYLOAD_TOO_LARGE" ? "body_too_large"
        : error.code === "UNSUPPORTED_MEDIA_TYPE" ? "content_type_mismatch" : "invalid_request";
      return mcpError(undefined, code, error.message, error.status, undefined, reason);
    }
    return mcpError(undefined, -32603, "Internal error.", 500);
  }

  const stateless = usesStatelessProfile(input);
  const params = typeof input === "object" && input !== null && "params" in input ? input.params : undefined;
  const values = typeof params === "object" && params !== null ? params as Record<string, unknown> : {};
  if (observation.operation === "tools/call") {
    observation.mcpTool = typeof values.name !== "string" ? null
      : values.name === verifyTool.name ? "vizier_verify_action" : "unknown";
  }
  const meta = typeof values._meta === "object" && values._meta !== null ? values._meta as Record<string, unknown> : {};
  const clientInfo = stateless ? meta["io.modelcontextprotocol/clientInfo"] : values.clientInfo;
  observation.connection = {
    mcp_profile: stateless ? "stateless" : "session",
    mcp_header_revision: observedRevision(request.headers.get("MCP-Protocol-Version")),
    mcp_body_revision: observedRevision(stateless ? meta["io.modelcontextprotocol/protocolVersion"] : values.protocolVersion ?? meta["io.modelcontextprotocol/protocolVersion"]),
    mcp_client_family: observedClientFamily(
      typeof clientInfo === "object" && clientInfo !== null && "name" in clientInfo ? clientInfo.name : undefined,
      request.headers.get("User-Agent"),
    ),
  };
  return stateless ? handleStatelessRequest(request, input, options) : handleSessionRequest(request, input, options);
}

export async function handleMcpRequest(request: Request, options: TransportOptions = {}): Promise<Response> {
  const started = performance.now();
  const observation: McpObservation = {
    operation: "other", connection: { mcp_profile: "unmeasured", mcp_header_revision: "unmeasured", mcp_body_revision: "unmeasured", mcp_client_family: "unmeasured" }, mcpCall: {},
  };
  activeObservations.set(request, observation);
  let response = await handleMcpRequestInner(request, options, observation);
  const rejection = connectionRejections.get(response);
  let rpcError = false;
  let toolFailure: McpToolFailure | undefined;
  let argumentIssues: McpArgumentIssue[] | undefined;
  try {
    const body = await response.clone().json() as {
      error?: {data?: Record<string, unknown> & {tool_failure?: McpToolFailure; header_issues?: McpHeaderIssue[]; issue_categories?: McpArgumentIssue[]}};
      result?: {isError?: boolean};
    };
    rpcError = body.error !== undefined || body.result?.isError === true;
    observation.mcpCall.rpcOutcome = body.error !== undefined ? 'jsonrpc_error' : body.result !== undefined ? 'jsonrpc_result' : 'unmeasured';
    observation.mcpCall.resultError = body.result?.isError === true;
    toolFailure = body.error?.data?.tool_failure;
    argumentIssues = body.error?.data?.issue_categories;
    if (rejection !== undefined && body.error?.data) {
      if (rejection === "header_mismatch" && body.error.data.header_issues) {
        observation.connection.mcp_header_issues = body.error.data.header_issues;
      }
      body.error.data.connection_hint = connectionHint(rejection, observation.connection);
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      response = Response.json(body, {status: response.status, headers});
    }
  } catch {
    if (response.status === 202) observation.mcpCall.rpcOutcome = 'no_reply';
  }
  const ioElapsedMs = performance.now() - started;
  const timestamp = new Date().toISOString();
  const correlation = await mcpCallerCorrelation(request, options.mcpCorrelationKey, timestamp);
  logServiceAccess(request, observation.operation, response, {
    rpcError, mcpCall: observation.mcpCall, mcpRejection: rejection, connection: observation.connection,
    correlation, mcpTool: observation.mcpTool, timestamp, mcpToolFailure: toolFailure, ioElapsedMs,
    mcpArgumentIssues: argumentIssues,
  });
  activeObservations.delete(request);
  return response;
}
