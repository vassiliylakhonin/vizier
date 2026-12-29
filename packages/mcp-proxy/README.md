# @agenda-intelligence/vizier-mcp-proxy

Deterministic authorization proxy for [Model Context Protocol (MCP)](https://modelcontextprotocol.io) servers and AI agents.

Place a supported HTTP MCP server behind Vizier to check owner-signed authority,
tool allowlists and target restrictions before actions execute. Request-bound
verification receipts are unsigned; they are not independently authenticated
audit evidence. The operator must remove the agent's direct upstream route.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

---

## First BLOCK without an account

[Run the free missing-grant example](https://vizier.agendamcp.dpdns.org/playground#missing-grant). No API key,
install or real purchase is needed. Expected: `BLOCK (GRANT_REQUIRED)` with
reason codes; evaluation does not execute an action. For a disposable local
receipt-verification demo, see the [first-BLOCK walkthrough](https://github.com/vassiliylakhonin/vizier/blob/main/docs/FIRST_BLOCK.md).

## ⚡ Quickstart

Requires Node.js 24+. Install proxy 0.5.22 with its exact SDK dependency 0.5.19. The release preparation adds the MIT license and synchronizes the packaged installation instructions.
For real enforcement, set the integration credential
`VIZIER_API_KEY` and a distinct client bearer token `VIZIER_PROXY_CLIENT_TOKEN`
in the operator's protected environment rather than passing secrets on the command line:

```bash
npm install @agenda-intelligence/vizier-sdk@0.5.19 @agenda-intelligence/vizier-mcp-proxy@0.5.22
npx --no-install vizier-mcp-proxy \
  --upstream http://localhost:3000/mcp \
  --tools "query_db,execute_command,fetch_api" \
  --vizier https://vizier.agendamcp.dpdns.org \
  --grant-mode required --grant-file /operator/grant.jws \
  --agent-id release-agent --principal-id platform-owner
```

Connect an agent or adapter that supports the stateless MCP `2026-07-28` JSON-RPC profile to `http://127.0.0.1:8790/mcp` instead of the raw upstream server. Supply the proxy client bearer token and required protocol/method/name headers. This proxy does not directly implement the legacy `initialize` session handshake, stdio, or SSE; a client that requires those transports needs a compatible adapter.

Before running, register the owner's public key and issue a matching short-lived
grant using the [mandatory proxy setup](https://github.com/vassiliylakhonin/vizier/blob/main/docs/DELEGATION_GRANTS.md#protected-mcp-proxy).
The grant must match the configured agent, principal, upstream ID and allowed
tools. Keep the private signer and upstream credentials outside the agent.
An API key alone does not permit forwarding in required-grant mode.

---

## 🛡️ How It Works

```
Agent (Claude / Cursor / Framework)
               │  JSON-RPC 2.0 (tools/call)
               ▼
   ┌───────────────────────┐
   │   @agenda-intelligence/vizier-mcp-proxy   │
   └───────────┬───────────┘
               │  POST /v1/verify
               ▼
   ┌───────────────────────┐
   │  Vizier Kernel (Edge) │  ──► ALLOW / BLOCK / REVIEW
   └───────────┬───────────┘
               │
      [ If Decision == ALLOW ]
               │
               ▼
      Upstream MCP Server
```

1. **Discovery Filtering**: Responses to `tools/list` are automatically filtered to only expose the tools configured in `--tools`.
2. **Deterministic Interception**: Calls to `tools/call` are intercepted and evaluated against Vizier's deterministic policy kernel.
3. **Fail-Closed**: If Vizier returns `BLOCK` or `REVIEW`, the proxy halts execution and returns a standard JSON-RPC 2.0 error to the agent without ever calling the upstream server.
4. **Credential Isolation**: Incoming agent bearer tokens are authenticated and replaced with upstream credentials before forwarding.
5. **Loop Killer & Circuit Breaker**: Tracks consecutive identical tool calls using canonical JSON hashes within a bounded time window. On the third consecutive identical call by default (or after the configured number of admitted repeats), the proxy returns JSON-RPC error `-32028` (`CIRCUIT_TRIPPED:LOOP_DETECTED`). This is not a global quota or a detector for alternating tools.

---

## 💻 Programmatic Usage

```typescript
import { createMcpEnforcementProxy } from "@agenda-intelligence/vizier-mcp-proxy";
import { Vizier } from "@agenda-intelligence/vizier-sdk";

const proxy = createMcpEnforcementProxy({
  integrationId: "agent-mcp-gateway",
  clientBearerToken: "your-client-token-min-16-chars",
  upstreamId: "production-db",
  upstreamUrl: "http://localhost:3000/mcp",
  allowedTools: ["read_records", "write_record"],
  agent: { id: "data-analyst-agent", owner: "acme" },
  principal: { id: "platform-team" },
  verifier: new Vizier({ apiKey: process.env.VIZIER_API_KEY! }),
  requireSignedGrant: true,
  delegationGrant: process.env.VIZIER_GRANT_JWS!, // operator supplied, never from agent arguments
  // Enable Agent Circuit Breaker & Loop Killer:
  circuitBreaker: {
    maxRepeats: 3,     // Max repeated identical calls before tripping
    windowMs: 30_000,  // Sliding window (30 seconds)
  },
});
```

---

## ⚙️ CLI Options

| Flag | Env Variable | Default | Description |
| --- | --- | --- | --- |
| `--upstream <url>` | `VIZIER_PROXY_UPSTREAM_URL` | *(required)* | Upstream MCP server URL |
| `--tools <list>` | `VIZIER_PROXY_ALLOWED_TOOLS` | *(required)* | Comma-separated list of allowed tools |
| `--vizier <url>` | `VIZIER_BASE_URL` | `https://vizier.agendamcp.dpdns.org` | Vizier authorization kernel URL |
| `--api-key <key>` | `VIZIER_API_KEY` | *(required)* | Vizier integration API key |
| `--port <port>` | `VIZIER_PROXY_PORT` | `8790` | Proxy listen port |
| `--host <host>` | `VIZIER_PROXY_HOST` | `127.0.0.1` | Proxy listen host (`127.0.0.1` or `localhost`) |
| `--token <token>` | `VIZIER_PROXY_CLIENT_TOKEN` | *(auto-generated)* | Bearer token required from agent; prefer environment configuration |
| `--upstream-token <token>`| `VIZIER_PROXY_UPSTREAM_BEARER_TOKEN` | `none` | Optional Bearer token for upstream |
| `--grant-mode <mode>` | `VIZIER_PROXY_GRANT_MODE` | `optional` | Use `required` for owner-signed enforcement |
| `--grant-file <file>` | `VIZIER_PROXY_GRANT_FILE` | `none` | Operator-owned signed grant file; read for each tool call |
| `--agent-id <id>` | `VIZIER_PROXY_AGENT_ID` | `agent` | Agent identifier for audit log |
| `--principal-id <id>` | `VIZIER_PROXY_PRINCIPAL_ID` | `principal` | Principal identifier |
| `-h, --help` | — | — | Show CLI help message |

---

## 🔒 Security

* **Loopback by default**: Listens on `127.0.0.1` to prevent unintended external exposure.
* **Payload size limit**: Enforces a strict 64 KB incoming request body ceiling (`HTTP 413`) to prevent memory exhaustion attacks.
* **Credential handling (0.5.20 and later)**: Structured startup output reports only whether a client token was generated and the upstream origin, not a configured bearer token or the upstream URL path/query. Startup errors do not echo arbitrary option values or file names. If you omit a client token, the CLI prints a newly generated token once as a separate private bootstrap message on stderr; keep that output private. In automation, configure a token explicitly through the protected environment; do not parse the previous JSON startup token field to configure the agent. Version 0.5.19 prints the token and full upstream URL in its startup record; upgrade to 0.5.20 or later and keep prior output private.

---

## Need help integrating a real release workflow?

The packages remain open source. The [assisted integration offer](https://github.com/vassiliylakhonin/vizier/blob/main/docs/INTEGRATION_OFFER.md)
scopes paid work for one existing Cloudflare Worker deployment. For a private
fit check, [email Vassiliy](mailto:vassiliy.lakhonin@gmail.com?subject=Vizier%20integration%20fit%20check) or use the
[public integration request form](https://github.com/vassiliylakhonin/vizier/issues/new?template=worker-deploy-pilot.yml) with redacted details.
Describe the workflow, existing control and sandbox availability; do not send
credentials, tokens, confidential logs or private source code. Scope and fee
are agreed before work; neither payment nor an API key grants permission.

---

## 🌐 Links

* **Live Action Playground**: [https://vizier.agendamcp.dpdns.org/playground](https://vizier.agendamcp.dpdns.org/playground)
* **GitHub Repository**: [https://github.com/vassiliylakhonin/vizier](https://github.com/vassiliylakhonin/vizier)
