<!-- mcp-name: io.github.vassiliylakhonin/vizier -->

# Vizier

**Signed authorization for AI agent tool calls.** Check what an agent is allowed to do before its tool runs; no LLM makes the authorization decision.

[**Try a blocked action in the playground**](https://vizier.agendamcp.dpdns.org/playground#missing-grant) · [**Run the local demo**](#quick-start) · [**Protect an MCP tool**](#enforce-authorization-on-your-own-mcp-tools) · [**Connect OpenCode V2**](#opencode-v2) · [**A2A Registry record**](https://a2aregistry.org/agents/54e9c412-c8ed-448e-8b9f-bd5b200db009/)

Vizier evaluates proposed tool calls against **owner-signed, scoped, expiring permissions** and deterministic policies. It returns `ALLOW`, `BLOCK`, or `REVIEW` with a receipt tied to the exact request. A trusted guard enforces the decision; Vizier does not execute the action.

> **Example:** An agent proposes a fictional purchase within its spending limit, but it has no signed permission from the owner. Vizier returns `BLOCK (GRANT_REQUIRED)`. A correctly integrated guard stops the call before it reaches the payment API. The playground never makes a purchase.

[![npm](https://img.shields.io/npm/v/%40agenda-intelligence%2Fvizier-sdk)](https://www.npmjs.com/package/@agenda-intelligence/vizier-sdk)
[![CI](https://github.com/vassiliylakhonin/vizier/actions/workflows/ci.yml/badge.svg)](https://github.com/vassiliylakhonin/vizier/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/vassiliylakhonin/vizier)](https://github.com/vassiliylakhonin/vizier/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Published npm packages (verified 2027-01-02):** [SDK `0.5.19`](https://www.npmjs.com/package/@agenda-intelligence/vizier-sdk/v/0.5.19), [Gated Deploy `0.5.19`](https://www.npmjs.com/package/@agenda-intelligence/vizier-gated-deploy/v/0.5.19), and [MCP Proxy `0.5.23`](https://www.npmjs.com/package/@agenda-intelligence/vizier-mcp-proxy/v/0.5.23). Proxy and Gated Deploy depend on SDK `0.5.19`. Python publication is separate; the published Python baseline remains `vizier-guard 0.3.5`.

**MCP Proxy 0.5.23:** Adds [optional operator-approved tool-definition pins](packages/mcp-proxy/README.md#operator-approved-tool-definitions-source-checkout-opt-in). The archive from #232 was published on 2027-01-02 and verified byte-for-byte against the tested build. The SDK dependency remains `0.5.19`; no other package was released.

[Two-minute npm result](docs/FIRST_BLOCK.md#first-explained-result-in-two-minutes) · [TypeScript and Python demo](docs/FIRST_BLOCK.md#current-source-signed-receipts) · [LangGraph before-action acceptance](docs/LANGGRAPH_BEFORE_ACTION.md) · [Signed delegation](#start-with-signed-delegation) · [API reference](https://vizier.agendamcp.dpdns.org/docs) · [Threat model](docs/THREAT_MODEL.md) · [Incident triage worksheet](docs/INCIDENT_TRIAGE.md)

**Running a release agent?** The [paid assisted integration](docs/INTEGRATION_OFFER.md) scopes one existing Cloudflare Worker deployment. Start with a [free missing-grant example](https://vizier.agendamcp.dpdns.org/playground#missing-grant), then [email Vassiliy for a private fit check](mailto:vassiliy.lakhonin@gmail.com?subject=Vizier%20integration%20fit%20check) or use the [public integration request form](https://github.com/vassiliylakhonin/vizier/issues/new?template=worker-deploy-pilot.yml) with redacted details. Scope and fee are agreed before work; credentials, confidential logs and private code are not needed to request a fit check.

## What can you control?

| Workflow | What the integration can enforce | Start here |
| --- | --- | --- |
| Agent tool calls | Permitted actions, exact targets, constraints, and grant expiry | [Signed delegation](#start-with-signed-delegation) |
| Existing MCP tools | Allowed tools and upstream routes, checked before forwarding | [MCP enforcement proxy](packages/mcp-proxy/README.md) |
| Versioned JSON schemas | Backward compatibility and packaged mirrors, with ADR citations | [Check schema changes](docs/ADR_DIFF.md) |
| Cloudflare Worker deployments | Human approval of one uploaded version, promoted to 100% traffic | [Pilot acceptance cases](docs/WORKER_DEPLOY_PILOT.md#acceptance-record-for-one-external-workflow) |
| Sensitive operations | An explicit human-review step bound to the proposed action | [Review helpers](packages/sdk/README.md#explicit-human-reviews) |

**After-action acceptance:** The synthetic review CI also exports actual fixture SQLite rows to the [Agenda effect acceptance GitHub Action](https://github.com/vassiliylakhonin/agenda-intelligence-md/tree/main/.github/actions/effect-acceptance). The separate checker compares expected and observed effects; it must accept the matching record and reject a deliberately mismatched expected value. This is not proof of real-world execution or a production audit.

**[Authorization-to-effect evidence check (Zenodo DOI)](https://doi.org/10.5281/zenodo.25737516).** In 15 synthetic scenarios through pinned Vizier and Agenda source, Output Verification blocked 12 unsupported premature exactly-one-effect claims; all three matching cases still required human review. [Reproduce the offline matrix](examples/authorization-to-effect-evidence/README.md). Not a CapProof replication or production audit. [Replay signed scope versus task consent, task need and observed effect](examples/authorization-to-effect-evidence/README.md#permission-scope-versus-task-need-and-observed-effect) (offline synthetic test).

**An API key identifies the integration. A signed grant carries the owner's permission.** Keep the private signing key and protected tool credentials outside the agent's control.

## Quick start

The canonical public home serves the same playground HTML to a browser document navigation or recognized search crawler when it sends a broad or missing Accept header. Explicit `application/json` requests and generic API clients retain JSON discovery; `/playground` is always HTML. This does not affect authorization or MCP method handling.

Try [the browser playground](https://vizier.agendamcp.dpdns.org/playground), or run the
[reproducible first-BLOCK walkthrough](docs/FIRST_BLOCK.md). It starts a disposable
local Worker, sends the same request through the TypeScript and Python clients,
and proves that both clients reject a tampered receipt. No account, production
API key, Cloudflare account, deployment, or payment is needed.

From a source checkout, with Node.js 24+ and Python 3.9+:

```sh
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -e 'packages/python-sdk[receipts]'
VIZIER_DEMO_PYTHON="$PWD/.venv/bin/python" npm run demo:first-block -- --signed
```

Expected: `BLOCK (GRANT_REQUIRED)` in both languages, verified request hashes and
ES256 signatures, followed by rejection of tampered receipts. This checks current
source. The [published-package path](docs/FIRST_BLOCK.md#published-clients) runs
the same signed checks against the released clients, npm `0.5.19` and PyPI
`vizier-guard 0.3.5`.

`/.well-known/agent-card.json` and its `/.well-known/agent.json` alias publish
signed A2A metadata. For an authenticated content comparison, compute SHA-256
over RFC 8785 canonical JSON after removing the top-level `signatures` array,
then verify each ES256 JWS independently against the same-origin
`/.well-known/jwks.json` key with the matching `kid`. A changed signature alone
does not imply changed content: ECDSA signatures may use randomized nonces.
The canonical hosted endpoint memoizes the validated public signature in the
existing D1 database, including the protected header, canonical payload and
full public key in the cache identity. A completed migration and available D1
allow concurrent readers of identical inputs to share one signature; a missing
migration, noncanonical host or database failure falls back to a fresh valid
signature rather than an unsigned card. This is not an identity certification,
new authorization capability, or promise of byte-identical signatures in every
environment. No private key is persisted by this cache.

The remote HTTP registry entry is `io.github.vassiliylakhonin/vizier`. The
Python stdio connector is listed separately as
[`io.github.vassiliylakhonin/vizier-guard`](packages/python-sdk/server.json).

### Try a signed deployment locally

From a source checkout with Node.js 24+, run `npm ci` once, then:

```sh
npm run demo:signed-deploy
```

Vizier uses disposable signing keys to check an owner's delegation, a reviewer's
approval of one exact Worker version, and a signed receipt. The executor stops a
changed version, submits the approved version once to a simulated Cloudflare API,
and stops reuse of the approval. The demo runs locally without account credentials.
See [what was approved, stopped, and actually sent](docs/DEPLOY_APPROVAL_DEMO.md) in one page, or read the [deployment proof pack](docs/DEPLOY_PROOF_PACK.md) for coverage.

### Optional: prepare a deployment review

To prepare a deployment review locally with **Node.js 24+**:

```sh
mkdir vizier-demo
cd vizier-demo
npm install @agenda-intelligence/vizier-sdk@0.5.19 @agenda-intelligence/vizier-gated-deploy@0.5.19
npx --no-install vizier-worker-deploy prepare \
  --scope node_modules/@agenda-intelligence/vizier-gated-deploy/examples/scope.json \
  --plan node_modules/@agenda-intelligence/vizier-gated-deploy/examples/plan.json
```

**No API key or Cloudflare account is needed for `prepare`.** After installation, this step runs locally without network calls. The bundled scope and plan use synthetic IDs.

You get JSON containing:

- `review`: the exact Worker version and traffic percentage to review;
- `review_hash`: a SHA-256 hash binding that review to its contents;
- `authority`: the action and target scope the owner would need to sign.

This prepares a review; it does not authorize or deploy anything. For a real sandbox, follow the [operator setup and recovery guide](docs/WORKER_DEPLOY_PILOT.md). The adapter's `submit` and `execute` modes require additional credentials; execution requires both a matching signed grant and approval of the exact review.

For general policy exploration, use the [local REST scenarios](docs/AUTHORIZATION_QUICKSTART.md#try-three-local-examples). Anonymous evaluation can return `BLOCK` or `REVIEW`, never `ALLOW`.

## How it works

```mermaid
flowchart LR
    Owner[Owner-controlled signer] -->|Scoped, expiring grant| Guard[Trusted tool guard]
    Agent[Agent proposes action] --> Guard
    Guard -->|Exact action + grant| Vizier[Vizier policy service]
    Vizier -->|Decision + request-bound receipt| Guard
    Guard -->|Validated ALLOW| Tool[Protected tool]
    Guard -->|Explicit review submission| Human[Human review workflow]
```

1. The owner signs an ES256 delegation for a principal, agent, permitted actions, constraints, and expiry.
2. The guard submits the intended action and grant to `/v1/verify`.
3. Vizier checks the signature, identities, expiry, exact authority binding, and deterministic policies.
4. The guard validates the response and request binding before invoking the protected tool.

| Decision | What the caller should do |
| --- | --- |
| `ALLOW` | Proceed only through the trusted executor, with the exact authorized action and required execution controls. |
| `BLOCK` | Stop. Inspect `reason_codes` and `policy_results`; fix the underlying request or permissions. |
| `REVIEW` | Stop execution. Submit a separate human review explicitly if the integration supports it. |

A verification response does not execute the action or automatically open a review.

## Where it fits

- **Think:** [Global Think Tank Analyst](https://github.com/vassiliylakhonin/global-think-tank-analyst/blob/main/SKILL.md) guides an AI agent in preparing a strategic-risk memo.
- **Check:** [Agenda Intelligence MD](https://github.com/vassiliylakhonin/agenda-intelligence-md) checks the claims and evidence supplied with an answer or memo.
- **Authorize:** Vizier (this repo) evaluates proposed actions against delegation and policy. It does not execute them; enforcement needs an authenticated integration.

AI drafts. Humans decide.

## Start with signed delegation

**Prerequisites:** an operator-issued API key, a registered principal public key, and a matching owner-issued grant. Follow [delegation setup](docs/DELEGATION_GRANTS.md#setting-it-up) first. An API key alone is insufficient in required-grant mode.

Install the TypeScript client (Node.js 24+):

```sh
npm install @agenda-intelligence/vizier-sdk@0.5.19
```

Supply `VIZIER_API_KEY` and `VIZIER_GRANT_FILE` to the trusted guard. For this example, the grant must bind `platform-owner` to `release-agent` and contain **exactly the `authority` object below**. Keep the private signer separate.

Save as `authorize.mjs`:

```ts
import { readFile } from "node:fs/promises";
import { Vizier } from "@agenda-intelligence/vizier-sdk";

const apiKey = process.env.VIZIER_API_KEY;
const grantPath = process.env.VIZIER_GRANT_FILE;
if (!apiKey || !grantPath) {
  throw new Error("Set VIZIER_API_KEY and VIZIER_GRANT_FILE in the trusted guard.");
}

const vizier = new Vizier({
  baseUrl: "https://vizier.agendamcp.dpdns.org",
  apiKey,
});
const grant = (await readFile(grantPath, "utf8")).trim();

const result = await vizier.authorize({
  agent: { id: "release-agent", owner: "platform-owner" },
  principal: { id: "platform-owner" },
  action: {
    type: "deploy_worker",
    target: "worker:example-worker",
    parameters: { commit: "reviewed-commit" },
  },
  authority: {
    allowed_actions: ["deploy_worker"],
    constraints: {
      allowed_targets: ["worker:example-worker"],
      allowed_sensitive_actions: ["deploy_worker"],
    },
  },
  context: { request_id: null, timestamp: null, source: "rest" },
  grant,
});

// authorize() throws unless the response establishes a request-bound ALLOW
// with matching, unexpired principal-signed delegation.
console.log("Authorized request:", result.receipt.id);
```

Run `node authorize.mjs` after configuring those prerequisites. A valid authorization prints a receipt ID; a refusal throws. This example performs only the authorization request. Use the [deployment adapter](packages/gated-deploy/README.md) for the separate, version-specific execution workflow.

`authorize()` validates the response contract, recomputes the request hash, and rejects `BLOCK`, `REVIEW`, expired grants, and mismatched delegation. It relies on the configured trusted service and HTTPS: the unsigned `receipt` object is not itself a signature. When the Worker has a receipt signing key and the request sends `X-Vizier-Receipt: jws`, enforcement responses also carry `receipt_jws` (ES256, verifiable against `/.well-known/jwks.json`). The published clients, npm `0.5.19` and PyPI `vizier-guard 0.3.5`, verify it against the JWKS when present; absence is tolerated by default, and opt-in `requireReceiptJws` (TypeScript) or `require_receipt_jws=True` (Python) makes a missing JWS an error. See the [versioned walkthrough](docs/FIRST_BLOCK.md). Execution, request immutability, idempotency, and replay controls remain the integration's responsibility.

## Connect through MCP

### Call the hosted verification service

For a Streamable HTTP MCP client:

```text
https://vizier.agendamcp.dpdns.org/mcp
```

Discovery needs no API key. Read the discovered tool schema and metadata before constructing a request. Anonymous verification is evaluation-only and cannot return `ALLOW`.

From a source checkout, inspect either supported connection profile with Node 24+ and no extra dependencies:

```sh
node examples/mcp-connect.ts --profile session
node examples/mcp-connect.ts --profile stateless
```

These commands perform read-only discovery. A rejected connection includes correction guidance; fix the request and explicitly retry the selected profile.

To get a first evaluation receipt, add `--verify-sample` to either command. The client submits the bundled synthetic purchase request and prints the `BLOCK` decision and receipt ID. No credentials or real purchase data are needed, and the sample performs no purchase.

```sh
node examples/mcp-connect.ts --profile session --verify-sample
```

#### OpenCode V2

Merge this into your project’s `opencode.json` or `opencode.jsonc`. This example uses OpenCode's native [remote Streamable HTTP transport](https://opencode.ai/docs/mcp-servers/#remote), not a legacy SSE adapter.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "vizier": {
        "type": "remote",
        "url": "https://vizier.agendamcp.dpdns.org/mcp",
        "oauth": false,
        "codemode": false
      }
    }
  }
}
```

`codemode: false` exposes the tool directly. No credentials are needed for this evaluation-only connection. Keep OpenCode’s default `auto` protocol negotiation. To troubleshoot a session-style client specifically, set `"protocol": "legacy"` on the server entry; this changes the handshake, not the Streamable HTTP transport.

From that project, run `opencode mcp list` and look for `vizier  connected`. This checks the connection without prompting a model or executing a verification call. If needed, use the session discovery command above to check which tool the server exposes (`vizier_verify_action`). On the session-style connection, the optional SSE `GET /mcp` receives 405; MCP requests still use POST.

<details>
<summary>Configuration for a stdio-only MCP client</summary>

This pinned transport adapter connects to the hosted verification service anonymously:

```json
{
  "mcpServers": {
    "vizier": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote@0.15.1",
        "https://vizier.agendamcp.dpdns.org/mcp",
        "--transport", "http-only"
      ]
    }
  }
}
```

It exposes evaluation, not permission to execute: anonymous calls can return `BLOCK` or `REVIEW`, never `ALLOW`.

</details>

### Enforce authorization on your own MCP tools

The [private MCP enforcement proxy](packages/mcp-proxy/README.md) sits between the agent and a supported HTTP MCP server. It filters tool discovery and checks configured calls before forwarding them. Configure the signed grant, allowed tools, upstream identity, and protected credentials using the [proxy setup guide](docs/DELEGATION_GRANTS.md#protected-mcp-proxy).

The hosted verification service does not intercept your other tools automatically. Remove the agent's direct upstream access so it cannot bypass the proxy.

## Trust boundaries

- **Authorization scope:** Vizier checks permissions and policy rules. It does not establish factual truth, legal clearance, payment settlement, or successful tool execution.
- **Receipts:** `/v1/verify` receipts bind a decision to a request hash. The `receipt` object is unsigned; when a receipt signing key is configured and the caller sends `X-Vizier-Receipt: jws`, enforcement responses (not anonymous evaluation) add `receipt_jws`, a compact ES256 JWS over that exact receipt, verifiable with the published JWKS. The delegation grant is owner-signed. [Action Covenants](docs/ADR-0001-ACTION-COVENANTS.md) have separate signed formats and compatibility limits.
- **Execution:** a guard protects only the path it controls. An agent or operator with direct tool credentials can bypass it. Grants are reusable until they expire unless the principal signs `single_use: true`; a single-use grant is spent at `ALLOW`, not when the action succeeds, enforcement of one fails closed (`BLOCK`) without the D1 binding, and revocation is operator-driven (see [delegation grants](docs/DELEGATION_GRANTS.md)).
- **Deployment review:** claiming an approval and performing a cloud deployment are not atomic. Reconcile uncertain outcomes before retrying; see [recovery guidance](docs/WORKER_DEPLOY_PILOT.md).
- **Self-hosting:** optional grant mode permits caller-asserted authority. Those receipts do not establish owner delegation; choose the intended mode explicitly.

See the [threat model](docs/THREAT_MODEL.md) and [security review](docs/SECURITY_REVIEW.md) before relying on an integration boundary.

## Status and evidence

**Experimental.** The SDK and Gated Deploy npm examples above pin version `0.5.19`. Evaluate the integration in your own sandbox before using it for consequential actions.

The [maintainer's Worker deployment demo](docs/WORKER_DEPLOY_DEMO.md) records eight scenarios, including changed versions, out-of-scope targets, expired grants, missing approval, and replay. The report includes a [sanitized trace](docs/worker-deploy-live-demo-2026-10-13.json) and explains its limitations. It is owner-run testing, not independent customer adoption.

The [deployment proof pack](docs/DEPLOY_PROOF_PACK.md) tests both obligations of human approval on identical state: a rejection leaves no cloud effect, and an approval's completion is witnessed. A 2026 audit found both halves failing in popular stacks, with approved actions dropped and rejected actions executed ([arXiv:2611.19237](https://arxiv.org/abs/2611.19237); one preprint, measured on other stacks, not this one).

For an independent view of the hosted A2A surface, see the [Vizier record on A2A Registry](https://a2aregistry.org/agents/54e9c412-c8ed-448e-8b9f-bd5b200db009/) for its observed task and reachability checks. Those checks are not a security audit or evidence of enforcement in your integration. Try the [synthetic missing-grant example](https://vizier.agendamcp.dpdns.org/playground#missing-grant) to see the expected `BLOCK` decision without executing an external action.

## Authorization requirements coverage

A 2026 review of authorization architectures for tool-using agents ([arXiv:2609.15906](https://arxiv.org/abs/2609.15906), 89 sources) defines seven structural requirements for agent authorization. Where Vizier stands against them, mapped to code:

| Requirement | Status | What Vizier does | What it does not do |
| --- | --- | --- | --- |
| R1 Attributability | Partial | Every receipt records `authority_provenance` (`principal_signed`, `trusted_integration`, or `unverified`, which cannot produce `ALLOW`) and, for signed grants, the verified `jti`, issuer, subject, key id, and expiry. | Reconstruct a multi-hop principal chain across organizations; the immediate grant is the whole chain. |
| R2 Explicit delegation | Covered (single hop) | Owner-signed ES256 grants bind this agent, these action types, these constraint values, and an expiry, verified offline against operator-registered keys; a caller-asserted API key is never enough in required-grant mode. | Evaluate natural-language task scope; constraints are structured values only. |
| R3 Monotonic attenuation | Not done | Grants are single-hop; nothing is delegated onward, so there is no chain to attenuate. | Chained delegation with enforced scope narrowing, and provenance of arguments drawn from untrusted content (the direction of e.g. [arXiv:2611.00729](https://arxiv.org/abs/2611.00729)). |
| R4 Aggregation bounds | Partial (first step) | Per-principal aggregate bounds over a fixed window: a `usage` constraint in a principal-signed grant caps the number of calls and/or the cumulative admitted amount per window, counted in D1 (migration 0017), enforced in the same deterministic evaluation and claimed atomically after `ALLOW`, failing closed without the ledger. See [usage limits](docs/USAGE_LIMITS.md). The review identifies this requirement as the least satisfied across the field, not just here. | Bound cumulative information use against the original task scope: counters measure how many calls and how much money, not what the calls read, returned, or caused. Windows are fixed, not sliding, so use resets at each boundary. |
| R5 Temporal validity | Partial | Grant expiry is enforced (60s skew), revocation by `jti` via `POST /v1/grants/revoke` (D1) or the `VIZIER_REVOKED_GRANTS` secret, and single-use grants are spent at `ALLOW`, failing closed without the D1 binding. | Task-lifecycle revalidation: an unexpired grant stays valid if the workflow around it changes. Revocation is operator-driven, not principal-signed. |
| R6 Runtime enforcement | Covered for guarded paths | Deterministic policy evaluation at the invocation layer (REST, MCP, A2A, and the MCP proxy) with no LLM in the decision; evaluation mode cannot return `ALLOW`. | Cover paths that bypass the guard: a caller holding direct tool credentials never traverses Vizier (see [Trust boundaries](#trust-boundaries)). |
| R7 Tamper-resistant, attributable audit | Partial | Metadata-only D1 audit log (no caller payloads), opt-in `receipt_jws` verifiable against the published JWKS, and hash-chained stored receipts: each row's `receipt_hash` covers its own metadata and the previous row's hash (migration 0012), re-verified end to end by `GET /v1/audit/chain`. The chain head is anchored outside the audited database every 6 hours: a GitHub Actions workflow commits the public `GET /v1/audit/chain/head` response to the public `audit-anchors` branch, so a silent deletion of the newest rows becomes detectable once the next anchor lands. See [external anchors](docs/AUDIT_ANCHORS.md). | Writers append with a compare-and-set on the chain head and retry on conflict, so concurrent writes do not fork it; if every retry loses, that receipt is not stored. Retention pruning records an anchor hash (migration 0014) that anyone with D1 write access can edit. Rows written before migration 0012 are unchained. Anchors are periodic, so receipts newer than the last anchor are uncovered, and the anchor branch lives in this repository, so a repository admin can still rewrite it (a visible force-push, not a silent edit). No cross-organization audit correlation. |

Statuses describe this repository's code and tests; live deployment state must be checked against the deployed service.

## Documentation and packages

See the [documentation map](docs/README.md) for current operating guides, design history, and dated test evidence.

| Need | Reference |
| --- | --- |
| Authorization and owner keys | [Quickstart](docs/AUTHORIZATION_QUICKSTART.md) · [Delegation grants](docs/DELEGATION_GRANTS.md) |
| JavaScript / TypeScript | [SDK](packages/sdk/README.md) · [npm](https://www.npmjs.com/package/@agenda-intelligence/vizier-sdk) |
| Python | [Python SDK, function guards, and adapters](packages/python-sdk/README.md) |
| MCP tools | [Enforcement proxy](packages/mcp-proxy/README.md) |
| Infrastructure deployment | [Adapter](packages/gated-deploy/README.md) · [Operator guide](docs/WORKER_DEPLOY_PILOT.md) |
| Human approval by email | [Vizier + OAE worked example](docs/WORKED_EXAMPLE_VIZIER_OAE.md) |
| Anonymous path | [Public evidence](docs/ANONYMOUS_PATH_EVIDENCE.md) |
| Release checks | [Live first-use smoke](#development-and-contributions) · [Bundle comparison](scripts/check-deployed.mjs) |
| REST and A2A | [API reference](https://vizier.agendamcp.dpdns.org/docs) · [OpenAPI](https://vizier.agendamcp.dpdns.org/openapi.json) · [Agent card](https://vizier.agendamcp.dpdns.org/.well-known/agent-card.json) |
| Usage measurement and privacy | [Data collected, retention, and report access](docs/DEMAND_MEASUREMENT.md#privacy-notice) |
| Cumulative limits and audit integrity | [Budget ceiling](docs/BUDGET_CEILING.md) · [Per-window usage bounds](docs/USAGE_LIMITS.md) · [External audit anchors](docs/AUDIT_ANCHORS.md) |
| Architecture and scope | [Architecture](docs/ARCHITECTURE.md) · [Claim ledger](docs/CLAIMS.md) · [Pilot scope](docs/PILOT.md) |

## Development and contributions

Requires Node.js 24+:

```sh
git clone https://github.com/vassiliylakhonin/vizier.git
cd vizier
npm ci
npm run check
```

For an existing deployment, `npm run check:live` checks the service version and
public synthetic first-use flow without credentials. It generates marked probe
traffic and does not execute a protected tool. It does not prove bundle parity.
Operators with Cloudflare read access can run `npm run check:deployed` to
compare the local bundle digest with the latest deployment stamp. A skipped or
unstamped result is unknown, not a match.

`check` runs package builds, type checks, migration checks, lint, tests, and a Worker deployment dry run. It does not publish or deploy. Python SDK checks run separately with `python -m pytest packages/python-sdk` after installing `pytest`.

For bugs or integration questions, [open an issue](https://github.com/vassiliylakhonin/vizier/issues). Include a sanitized request, SDK version, expected decision, and actual result. Never include API keys, private keys, grants, or approval tokens. Reproducible policy cases, adapter examples, and documentation fixes are useful contributions.

## Research reproducibility and citation

The [Vizier Signed Agent Authorization reproducibility package](https://doi.org/10.5281/zenodo.25662451) archives twelve synthetic pre-action scenarios using the pinned SDK **0.5.18**, mocked transport and ephemeral signing. It is a separately versioned supplemental software artifact, not a publication of the current SDK, a security certification or a production authorization test. See [CITATION.cff](CITATION.cff) for citation metadata; cite the SDK version actually used in your work.

## License

[MIT License](LICENSE).

## Session guards and policy probes (source checkout)

The Node MCP proxy has a default third-consecutive-call loop block, optional
operator-owned path/URL argument rules, and a labelled private-source to
external-sink session guard. `vizier test-policy` reports synthetic bypasses
and controls using that same argument evaluator. See
[SESSION_GUARD.md](docs/SESSION_GUARD.md) for setup, source-checkout commands,
and limits, especially remote filesystems, symlink races, restarts and unlabelled
tools. This is not complete prompt-injection protection.

