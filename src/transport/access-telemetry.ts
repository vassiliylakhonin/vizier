/** Content-free observations. Declared owner/probe labels are not authentication. */
import type { McpRejection, McpConnectionObservation } from "./mcp-profiles";
export type McpToolFailure = "unknown_tool" | "invalid_tool_arguments" | "invalid_credential";
export type McpArgumentIssue = "missing_required" | "invalid_type" | "invalid_value" | "unknown_field";
export const ACCESS_OPERATIONS = new Set([
  'initialize', 'server/discover', 'tools/list', 'tools/call', 'ping',
  'notifications/initialized', 'metadata', 'health', 'action', 'other',
]);

type HttpMetadataRoute = "mcp_discovery" | "agent_card" | "catalog" | "other_metadata";
const MCP_DISCOVERY_VARIANTS = {
  "/mcp": "primary",
  "/mcp.json": "json_alias",
  "/.well-known/mcp": "well_known_alias",
  "/.well-known/mcp.json": "well_known_json",
} as const;
type DiscoveryVariant = (typeof MCP_DISCOVERY_VARIANTS)[keyof typeof MCP_DISCOVERY_VARIANTS];
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "OPTIONS", "PUT", "PATCH", "DELETE"]);

interface AccessObservation {
  rpcError?: boolean;
  mcpRejection?: McpRejection;
  connection?: McpConnectionObservation;
  correlation?: { caller_hash: string | null; correlation_status: string };
  mcpTool?: "vizier_verify_action" | "unknown" | null;
  timestamp?: string;
  mcpToolFailure?: McpToolFailure;
  mcpArgumentIssues?: readonly McpArgumentIssue[];
  metadataRoute?: HttpMetadataRoute;
  discoveryVariant?: DiscoveryVariant;
  ioElapsedMs?: number;
}

export function httpMetadataRoute(path: string): HttpMetadataRoute {
  if (mcpDiscoveryVariant(path)) return "mcp_discovery";
  if (["/.well-known/agent-card.json", "/.well-known/agent.json"].includes(path)) return "agent_card";
  if (["/.well-known/ai-catalog.json", "/.well-known/ard.json",
       "/.well-known/agent-directory.json", "/agent-directory.json"].includes(path)) return "catalog";
  return "other_metadata";
}

export function mcpDiscoveryVariant(path: string): DiscoveryVariant | undefined {
  return Object.hasOwn(MCP_DISCOVERY_VARIANTS, path)
    ? MCP_DISCOVERY_VARIANTS[path as keyof typeof MCP_DISCOVERY_VARIANTS]
    : undefined;
}

const observed = new WeakSet<Response>();
export const hasAccessObservation = (response: Response): boolean => observed.has(response);

export function logServiceAccess(request: Request, operation: string, response: Response, {
  rpcError = false, mcpRejection, connection, correlation, mcpTool, timestamp, mcpToolFailure, mcpArgumentIssues,
  metadataRoute, discoveryVariant, ioElapsedMs,
}: AccessObservation = {}): void {
  observed.add(response);
  try {
    const client = (request.headers.get('x-client-id') ?? '').toLowerCase();
    const ua = (request.headers.get('user-agent') ?? '').toLowerCase();
    const caller = client.startsWith('agenda-owner-') || /^(instinctowner|vizier-(live-)?smoke|agenda-owner-|agenda-intelligence-)/.test(ua)
      ? 'owner_synthetic' : /agenstry|glama|crawler|monitor|probe|registry/.test(ua) ? 'service_probe' : 'unsigned_external';
    const status = response.status;
    const transport = request.method === 'POST' && new URL(request.url).pathname === '/mcp' ? 'mcp' : 'http';
    const routeGroup = transport === 'mcp' ? 'mcp_rpc' : metadataRoute;
    // Cloudflare's production clock advances only after I/O. A frozen clock
    // supplies no timing sample for the request.
    const ioSample = ioElapsedMs !== undefined && Number.isFinite(ioElapsedMs) && ioElapsedMs > 0 && ioElapsedMs <= 600_000
      ? Math.ceil(ioElapsedMs) : null;
    console.log(JSON.stringify({
      event: 'agenda_service_access', event_version: 1, service: 'vizier',
      timestamp: timestamp ?? new Date().toISOString(), event_id: crypto.randomUUID(),
      transport,
      operation: ACCESS_OPERATIONS.has(operation) ? operation : 'other',
      access_mode: request.headers.has('authorization') || request.headers.has('x-vizier-key') ? 'credential_present' : 'unverified',
      http_status: status,
      outcome: status >= 500 ? 'runtime_error' : status === 429 ? 'quota_rejected' : status === 401 || status === 403 ? 'access_rejected'
        : status >= 400 ? 'input_rejected' : rpcError ? 'protocol_error' : 'success',
      caller_kind: caller, origin_verification: 'unverified',
      ...(mcpRejection === undefined ? {} : { mcp_rejection: mcpRejection }),
      ...(connection ?? {}),
      ...(correlation ?? {}),
      ...(mcpTool === undefined ? {} : { mcp_tool: mcpTool }),
      ...(mcpToolFailure === undefined ? {} : { mcp_tool_failure: mcpToolFailure }),
      ...(mcpTool === "vizier_verify_action" && mcpToolFailure === "invalid_tool_arguments" && mcpArgumentIssues?.length
        ? { mcp_argument_issues: mcpArgumentIssues } : {}),
      ...(discoveryVariant === undefined ? {} : {
        http_discovery_variant: discoveryVariant,
        http_conditional_request: request.headers.has("if-none-match") || request.headers.has("if-modified-since"),
      }),
      ...(routeGroup === undefined ? {} : {
        http_route_group: routeGroup,
        http_method: HTTP_METHODS.has(request.method) ? request.method : 'other',
        ...(ioSample === null ? {} : { worker_io_elapsed_ms: ioSample }),
      }),
    }));
  } catch { /* Observability must not change authorization or response handling. */ }
}
