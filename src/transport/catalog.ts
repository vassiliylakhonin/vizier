import { SERVICE_VERSION } from "../version";
import { MCP_PROTOCOL_VERSION, SESSION_PROTOCOL_VERSIONS, connectionGuide } from "./mcp-profiles";

export const MCP_SERVER_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";

export function createAiCatalog(origin: string): Readonly<Record<string, unknown>> {
  return Object.freeze({
    specVersion: "1.0",
    host: {
      displayName: "Vizier",
      documentationUrl: `${origin}/docs`,
    },
    entries: [
      {
        identifier: "urn:air:vizier.vassiliy-lakhonin.workers.dev:agent:vizier",
        displayName: "Vizier",
        type: "application/a2a-agent-card+json",
        url: `${origin}/.well-known/agent-card.json`,
        description:
          "Deterministic authorization for proposed agent actions, with an authenticated Action Covenant lifecycle and signed authorization and reported-outcome receipts. Caller-supplied authority and evidence; not factuality verification or independent execution proof.",
        capabilities: [
          "verify-agent-action",
          "activate-action-covenant",
          "authorize-covenant-action",
          "record-action-outcome",
          "verify-signed-receipt",
        ],
        tags: [
          "agent-authorization",
          "action-covenant",
          "policy-engine",
          "signed-receipts",
          "a2a",
        ],
        representativeQueries: [
          "authorize an exact AI agent action before a write-capable tool call",
          "bind delegated authority and evidence to a signed action authorization",
          "record a reported execution outcome against an authorization receipt",
        ],
        updatedAt: "2026-08-24T00:00:00Z",
      },
      {
        identifier: "urn:air:vizier.vassiliy-lakhonin.workers.dev:api:openapi",
        displayName: "Vizier action authorization API",
        type: "application/vnd.oai.openapi+json;version=3.1",
        url: `${origin}/openapi.json`,
        description:
          "OpenAPI 3.1 contract for verification, Action Covenant activation, exact-action authorization, and reported-outcome binding.",
        capabilities: [
          "rest-contract",
          "json-schema",
          "action-covenant-lifecycle",
        ],
        tags: ["openapi", "rest", "agent-authorization", "machine-discovery"],
        representativeQueries: [
          "find the machine-readable Vizier REST contract",
          "generate a client for the Vizier Action Covenant lifecycle",
        ],
        updatedAt: "2026-08-24T00:00:00Z",
      },
      {
        identifier: "urn:air:vizier.vassiliy-lakhonin.workers.dev:mcp:vizier",
        displayName: "Vizier MCP server",
        type: `application/json;profile=${MCP_SERVER_SCHEMA}`,
        url: `${origin}/.well-known/mcp.json`,
        description:
          "MCP server manifest for the Streamable HTTP endpoint at /mcp, which exposes one tool, vizier_verify_action. Anonymous callers receive evaluation-only decisions; enforcement also requires the server’s delegation policy, including a signed principal grant in required mode.",
        capabilities: [
          "verify-agent-action",
          "mcp-streamable-http",
          "tool-call-authorization",
        ],
        tags: ["mcp", "streamable-http", "agent-authorization", "tool-gating"],
        representativeQueries: [
          "connect an MCP client to a pre-execution authorization check",
          "gate an agent tool call on a deterministic ALLOW decision",
        ],
        registryEntry: "io.github.vassiliylakhonin/vizier",
        updatedAt: "2026-09-02T00:00:00Z",
      },
      {
        identifier: "urn:air:vizier.vassiliy-lakhonin.workers.dev:auth:oauth-protected-resource",
        displayName: "RFC 9728 OAuth 2.0 Protected Resource Metadata",
        type: "application/json",
        url: `${origin}/.well-known/oauth-protected-resource`,
        description:
          "RFC 9728 discovery metadata advertising OAuth 2.0 protected resource capabilities, authorization servers, and scopes.",
        capabilities: ["oauth2", "rfc9728", "resource-metadata", "auth-discovery"],
        tags: ["oauth", "rfc9728", "security", "authorization"],
        updatedAt: "2026-09-14T00:00:00Z",
      },
    ],
  });
}

// The same document `mcp-publisher` uploads from server.json at the repository
// root, served from the origin so a client that reached the Worker first can
// learn how to connect without going through the registry. Tests keep the two
// copies identical. The Worker deployment pilot is a separately installed
// operator-side adapter, not another hosted MCP tool.
export function createMcpServerManifest(
  origin: string,
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    $schema: MCP_SERVER_SCHEMA,
    name: "io.github.vassiliylakhonin/vizier",
    title: "Vizier",
    description:
      "Owner-signed permissions for AI agent actions; ALLOW/BLOCK/REVIEW with request-bound receipts.",
    icons: [
      {
        src: "https://raw.githubusercontent.com/vassiliylakhonin/vizier/main/assets/icon.png",
        mimeType: "image/png",
        sizes: ["512x512"],
      },
    ],
    version: SERVICE_VERSION,
    repository: {
      url: "https://github.com/vassiliylakhonin/vizier",
      source: "github",
      id: "1331785422",
    },
    websiteUrl: `${origin}/docs`,
    remotes: [
      {
        type: "streamable-http",
        url: `${origin}/mcp`,
        headers: [
          {
            name: "Authorization",
            description:
              "Bearer <integration credential>. Optional: an anonymous call returns an evaluation-only decision that never grants ALLOW, and enforcement requires the server delegation policy, including a signed principal grant in required mode.",
            isRequired: false,
            isSecret: true,
          },
        ],
      },
    ],
  });
}

export function createVizierLlmsTxt(origin: string): string {
  return `# Vizier

> Check owner-signed permissions before AI agent tool calls. ALLOW/BLOCK/REVIEW responses bind the exact request; the ordinary verification receipt is unsigned. The operator's integration enforces the decision.

## Infrastructure deployment pilot
- [Worker version deployment](https://github.com/vassiliylakhonin/vizier/blob/main/docs/WORKER_DEPLOY_PILOT.md): installable operator-side adapter for one existing Cloudflare Worker, owner-signed scope and human approval of the exact version. It is not a hosted deployment tool.
- [Scoped integration offer](https://github.com/vassiliylakhonin/vizier/blob/main/docs/INTEGRATION_OFFER.md): assisted setup for one real workflow, by agreement. No self-service subscription or customer adoption is claimed.

## Discovery & Standards
- [ARD (Agent Resource Discovery)](${origin}/.well-known/ard.json): Machine-readable resource catalog.
- [AI Catalog](${origin}/.well-known/ai-catalog.json): Canonical AI catalog.
- [A2A Agent Card](${origin}/.well-known/agent-card.json): Agent-to-Agent discovery card.
- [MCP Server Manifest](${origin}/.well-known/mcp.json): Model Context Protocol manifest.
- [MCP Connection Guide](${origin}/.well-known/mcp-probing.json): choose one complete session or stateless sequence before connecting; do not combine initialize with stateless protocol metadata.
- [Glama MCP Verification](${origin}/.well-known/glama.json): Glama MCP ownership verification manifest.
- [OAuth Protected Resource Metadata (RFC 9728)](${origin}/.well-known/oauth-protected-resource): RFC 9728 OAuth 2.0 protected resource metadata and authorization discovery.
- [OpenAPI 3.1 Contract](${origin}/openapi.json): Action Covenant REST API specification.
- [Documentation](${origin}/docs): Interactive API documentation.

## Protocols
- [MCP Endpoint](${origin}/mcp): Streamable HTTP endpoint exposing vizier_verify_action.
- [A2A Endpoint](${origin}/message/send): JSON-RPC 2.0 endpoint for agent covenants.

## Core Capabilities
- [verify-agent-action](${origin}/docs): deterministic allow/block verdicts before tool execution.
- [activate-action-covenant](${origin}/docs): bind delegated authority, evidence, and scope to action sessions.
- [record-action-outcome](${origin}/docs): post-execution receipt binding for audit trails.
- [signed-receipts](${origin}/docs): ES256 human-review and legacy covenant tokens; legacy covenant authorization is unavailable in required-grant mode. Ordinary verification receipts are unsigned.
`;
}

export function createVizierGlamaJson(): Readonly<Record<string, unknown>> {
  return Object.freeze({
    $schema: "https://glama.ai/mcp/schemas/server.json",
    maintainers: ["vassiliylakhonin"],
  });
}

export function createVizierOAuthProtectedResource(
  origin: string,
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ["vizier:verify", "vizier:covenants", "vizier:audit"],
    bearer_methods_supported: ["header"],
    resource_documentation: `${origin}/docs`,
  });
}



export function createVizierAgentsTxt(origin: string): string {
  return `# agents.txt - Agent Discovery & Policy Declaration
# Ref: https://llmstxt.org / draft-car-agents-txt-wellknown

User-agent: *
Allow: /

# Canonical discovery surfaces
LLMs-txt: ${origin}/llms.txt
Agent-Card: ${origin}/.well-known/agent-card.json
AI-Catalog: ${origin}/.well-known/ai-catalog.json
ARD: ${origin}/.well-known/ard.json
MCP: ${origin}/.well-known/mcp.json
OAuth-Protected-Resource: ${origin}/.well-known/oauth-protected-resource
OpenAPI: ${origin}/openapi.json
`;
}

export function createVizierRobotsTxt(origin: string, publicOrigin = origin): string {
  return `User-agent: *
Allow: /
Content-Signal: ai-train=no, search=yes, ai-input=yes

Agentmap: ${origin}/.well-known/ai-catalog.json
Sitemap: ${publicOrigin}/sitemap.xml
`;
}

export function createVizierSitemap(origin: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${origin}/</loc></url>\n</urlset>\n`;
}

export function createVizierOwnersDocument(): Readonly<Record<string, unknown>> {
  return Object.freeze({
    $schema: "https://verifymcp.io/schemas/owners-v1.json",
    version: "1.0",
    owners: [
      {
        name: "Vassiliy Lakhonin",
        role: "Founder & Maintainer",
        email: "vassiliy.lakhonin@gmail.com",
        github: "vassiliylakhonin",
      },
    ],
    service: {
      name: "Vizier",
      description: "Deterministic authorization checks for actions proposed by AI agents.",
      security_contact: "vassiliy.lakhonin@gmail.com",
    },
  });
}

export function createMcpCapabilityDocument(
  origin: string,
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    ok: true,
    protocol: "Model Context Protocol",
    transport: "streamable-http",
    endpoint: `${origin}/mcp`,
    invocation: {
      method: "POST",
      content_type: "application/json",
      accept: ["application/json", "text/event-stream"],
    },
    supports_sse_get: false,
    supported_protocol_versions: [
      MCP_PROTOCOL_VERSION,
      ...SESSION_PROTOCOL_VERSIONS,
    ],
    connection_guide: connectionGuide(),
    server_card: `${origin}/.well-known/mcp.json`,
    tools: ["vizier_verify_action"],
    liveness: "ok",
    version: SERVICE_VERSION,
  });
}

