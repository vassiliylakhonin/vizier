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

Requires Node.js 24+. This guide targets proxy 0.5.23 with its exact SDK dependency 0.5.19. Use the registry command below once 0.5.23 is published; before publication, use a source-built local tarball as described in the pinned-definition example. 0.5.22 remains the previous published version.
For real enforcement, set the integration credential
`VIZIER_API_KEY` and a distinct client bearer token `VIZIER_PROXY_CLIENT_TOKEN`
in the operator's protected environment rather than passing secrets on the command line:

```bash
npm install @agenda-intelligence/vizier-sdk@0.5.19 @agenda-intelligence/vizier-mcp-proxy@0.5.23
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

## Operator-approved tool definitions (source checkout, opt-in)

For an operator-controlled HTTP MCP catalog with stable descriptors, the
`toolDefinitionPins` option (CLI `--tool-definition-pins`) binds signed delegation
to the exact approved advertised definitions. It is disabled by default;
existing name-scoped grants and configurations remain unchanged.

1. Through the operator's trusted channel, inspect and save the **complete** JSON
   descriptor for each allowed tool, including schema, description, annotations
   and any advertised version or metadata. Do not auto-approve a newly observed
   remote descriptor or let an agent write the approved file.
2. From this source checkout after `npm run build:packages`, compute the pins
   and the exact grant scope locally. Example for a reviewed descriptor saved
   as `/operator/write_file.json` (not a live discovery script):

   ```sh
   node --input-type=module <<'JS'
   import { readFileSync, writeFileSync } from "node:fs";
   import { fingerprintToolDefinition } from "./packages/mcp-proxy/dist/index.js";
   const tool = JSON.parse(readFileSync("/operator/write_file.json", "utf8"));
   if (tool.name !== "write_file") throw new Error("Unexpected tool");
   const hash = await fingerprintToolDefinition(tool);
   writeFileSync("/operator/pins.json", JSON.stringify({ write_file: hash }), { mode: 0o600, flag: "wx" });
   writeFileSync("/operator/grant-scope.json", JSON.stringify({
     iss: "platform-team", sub: "coding-agent-01",
     authority: { allowed_actions: ["mcp_tool_call"], constraints: {
       allowed_targets: ["mcp://filesystem/tools/write_file#sha256=" + hash]
     }}
   }), { mode: 0o600, flag: "wx" });
   JS
   ```

   The fingerprint is SHA-256 of canonical JSON
   `{"format":"vizier-mcp-tool-definition-v1","definition":<complete descriptor>}`.
   Object field order is ignored; all field values and array order are retained.
   This is a descriptor comparison, not a complete JSON Schema validator.
   Pin **every** allowed tool, with no extras. Use the same allowed-tool order
   in the signed authority. URL-encode each tool name with `encodeURIComponent`.
3. Issue a new grant for that exact scope from the principal's protected signing
   environment using the [grant instructions](https://github.com/vassiliylakhonin/vizier/blob/main/docs/DELEGATION_GRANTS.md#setting-it-up).
   With an already registered principal key, sign the locally saved scope:
   ```sh
   (umask 077; node scripts/mint-grant.mjs sign --key /operator/principal.jwk.json \
     --grant /operator/grant-scope.json --ttl 600 > /operator/grant.jws)
   ```
   Protect the key and grant file from agents (restrict permissions and rotate
   before expiry). Never put the signing key on the proxy.
4. Start the built local proxy with the matching operator configuration and
   existing protected API/client/upstream credentials:

   ```sh
   VIZIER_PROXY_UPSTREAM_ID=filesystem node packages/mcp-proxy/dist/cli.js \
     --upstream http://localhost:3000/mcp --tools write_file \
     --agent-id coding-agent-01 --principal-id platform-team \
     --grant-mode required --grant-file /operator/grant.jws \
     --tool-definition-pins /operator/pins.json
   ```

   To use a locally built 0.5.23 tarball before publication, run
   `npm pack --workspace @agenda-intelligence/vizier-mcp-proxy` from the
   built checkout and install that archive in a clean operator directory
   alongside the exact SDK 0.5.19. Use the absolute local tarball path.
   In step 2, from that installation directory, import the helper with
   `import { fingerprintToolDefinition } from "@agenda-intelligence/vizier-mcp-proxy";`
   instead of the source-build import (the principal still signs in a
   separate protected environment). Start the installed CLI with the same
   reviewed pins and signed scope:

   ```sh
   VIZIER_PROXY_UPSTREAM_ID=filesystem npx --no-install vizier-mcp-proxy \
     --upstream http://localhost:3000/mcp --tools write_file \
     --agent-id coding-agent-01 --principal-id platform-team \
     --grant-mode required --grant-file /operator/grant.jws \
     --tool-definition-pins /operator/pins.json
   ```

   Programmatic configuration uses the same pin map as `toolDefinitionPins`.
   The exact fingerprinted targets are included in both signed authority and
   request-bound authorization receipt. A previous name-only grant does not
   authorize this opt-in mode.

In pinned mode the proxy accepts only a complete, unambiguous, non-paginated
catalog containing every approved tool. It filters discovery and checks a fresh
catalog immediately before an authorized dispatch; changed, missing, duplicate,
invalid or unavailable definitions stop dispatch. There is no cached fallback
or automatic pin update. An intentional definition change requires operator
review, newly signed scope and restarting the proxy with the new pin map.
The fresh read adds one upstream `tools/list` request to each authorized call,
including calls later blocked on a definition mismatch. The verifier may still
record the initial authorization. Only standard call parameters are accepted.

**Limits:** This pins advertised JSON, not the remote implementation or a
cryptographic server identity. A dishonest upstream can report an unchanged
descriptor, and a server may change between the separate list and call requests.
Use trusted, version-stable upstream deployments, or an upstream-enforced
atomic version precondition if available. It does not attest actual behavior,
replace argument policies, or prevent direct upstream access. Volatile metadata
and paginated catalogs are not suitable for this conservative mode.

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
| `--tool-definition-pins <file>` | `VIZIER_PROXY_TOOL_DEFINITION_PINS` | `none` | Map of operator-approved full tool fingerprints; requires signed delegation |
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
