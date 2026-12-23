# @agenda-intelligence/vizier-sdk

Official TypeScript client for **Vizier** — deterministic authorization & audit firewall for AI agents.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Vizier verifies proposed agent actions (purchases, database queries, deployments, money transfers, external messages) against strictly delegated constraints before execution.

---

## 📦 Installation

```bash
npm install @agenda-intelligence/vizier-sdk@0.5.19
```

---

## First BLOCK without an account

[Run the free missing-grant example](https://vizier.agendamcp.dpdns.org/playground#missing-grant). No API key or
install is needed; the expected result is `BLOCK (GRANT_REQUIRED)`, not execution.

Requires Node.js 24+. The [local walkthrough](https://github.com/vassiliylakhonin/vizier/blob/main/docs/FIRST_BLOCK.md) runs TypeScript and Python
against a disposable local Worker and detects receipt tampering. It exercises the
published npm `0.5.18` client (0.5.19 changes documentation only) (request-hash checks plus optional ES256
receipt-JWS verification) and the current source client. No protected tool runs.

## 🚀 Quickstart

```ts
import { Vizier } from "@agenda-intelligence/vizier-sdk";

const vizier = new Vizier({
  baseUrl: "https://vizier.agendamcp.dpdns.org",
  apiKey: process.env.VIZIER_API_KEY,
});

// The owner must register a public key and sign a matching short-lived grant.
// Keep the private signing key outside the agent and this integration.
const decision = await vizier.authorize({
  agent: { id: "procurement-agent-01", owner: "acme-corp" },
  principal: { id: "acme-corp" },
  action: {
    type: "purchase",
    target: "supplier.example",
    parameters: { amount: 820, currency: "USD" },
  },
  authority: {
    allowed_actions: ["purchase"],
    constraints: {
      max_amount: 1000,
      currency: "USD",
      allowed_targets: ["supplier.example"],
    },
  },
  grant: process.env.VIZIER_GRANT_JWS!,
  context: { request_id: null, timestamp: null, source: "rest" },
});

// This method throws unless the trusted service returns a request-bound ALLOW
// with matching principal-signed, unexpired delegation. It does not execute
// the action, verify an unsigned receipt signature or provide replay protection.
console.log(decision.decision, decision.reason_codes);
```

Pass `{ requireReceiptJws: true }` to `authorize()` or `verify()` to require a
signed `receipt_jws`: a response without one then throws
`RECEIPT_SIGNATURE_REQUIRED` instead of being trusted unsigned. The default
stays compatible with services that have no receipt key configured.

## Typed guard: account bans (opt-in)

`guardBanAccount` wraps a ban executor so the action Vizier evaluates is built
from the arguments of the actual executor call, not from a separately assembled
request: the target, reversibility and parameters the guard checks are the ones
that will run, and the executor is invoked only after `authorize()` establishes
an ALLOW. A refusal propagates as a `VizierError` and nothing executes.

```ts
import { guardBanAccount, Vizier } from "@agenda-intelligence/vizier-sdk";

const vizier = new Vizier({ baseUrl, apiKey });
const guarded = guardBanAccount(vizier, {
  agentId: "moderation-agent-01",
  principalId: "community-owner",
  grant: process.env.VIZIER_GRANT_JWS!,
  authority: {
    allowed_actions: ["ban_account"],
    constraints: { allowed_targets: ["fake-user-001"] },
  },
}, executor); // { ban(target: string, ...args) }

await guarded.ban("fake-user-001"); // ALLOW: executor runs for this exact target
await guarded.ban("fake-user-009"); // BLOCK: throws, executor never called
```

This closes the gap where a call site asks Vizier about one account and bans
another, or marks a ban reversible per call. It does not isolate the host: the
guard is an enforcement point only when the agent has no other path to the
executor. Callers that do not opt in are unchanged.

---

The hosted service requires a valid owner-signed grant; an API key alone is not
owner permission. Without the matching grant this example returns `BLOCK`. See
[delegation setup](https://github.com/vassiliylakhonin/vizier/blob/main/docs/DELEGATION_GRANTS.md)
before connecting a real executor.

## 🔑 Features

* **Deterministic Policies**: No probabilistic LLM-in-the-loop decisions. Strict mathematical rule enforcement.
* **Request-bound Receipts**: SHA-256 canonical JSON hash (`receipt.request_hash`). The plain receipt object is unsigned. When present, the separate `receipt_jws` is verified against the configured service’s JWKS; opt in to require the JWS.
* **Delegation Grants**: Support for principal-signed JWS delegation grants (`grant` field).
* **Action Covenants**: Full lifecycle support (`activateCovenant`, `authorizeCovenant`, `recordOutcome`).
* **Edge API**: Hosted on Cloudflare Workers; end-to-end latency depends on the caller and network.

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

* **Live Interactive Playground**: [https://vizier.agendamcp.dpdns.org/playground](https://vizier.agendamcp.dpdns.org/playground)
* **GitHub Repository**: [https://github.com/vassiliylakhonin/vizier](https://github.com/vassiliylakhonin/vizier)
* **OpenAPI 3.1 Contract**: [https://vizier.agendamcp.dpdns.org/openapi.json](https://vizier.agendamcp.dpdns.org/openapi.json)


## Explicit human reviews

`submitHumanReview(request)` explicitly stores the exact action and supplied
evidence in the administrative queue for seven days. `claimHumanReview(request,
id, token)` verifies ES256, issuer, audience, expiry and the hash of the original
locally retained request, then atomically consumes the operator's approval once.
The client does not approve, sign, broadcast or change Financial Guard verdicts.
Keep the separate reviewer key out of the integration. See the repository's
human-review documentation and `/reviews` on your trusted Vizier origin.

## Numeric consistency preflight

```ts
const vizier = new Vizier({ baseUrl: "https://vizier.agendamcp.dpdns.org" });
const scan = await vizier.scanNumericConsistency({
  text: "Target price: $100\nCurrent price: $80\nUpside: 25%",
});
console.log(scan.consistent, scan.findings);
```

The anonymous `POST /v1/numeric-consistency/scan` endpoint accepts `text`,
`parameters`, or both. It compares labeled numbers and recomputes upside.
It is a heuristic, not a fact check or permission to act. An optional `receipt`
is returned as an opaque token, not verified by this scan method.
For action verification, set `request.authority.constraints.numeric_consistency = true`
before `verify()`. Findings add `REVIEW` / `NUMERIC_INCONSISTENCY`, never `BLOCK`
from this rule; other authorization rules can still block. Default requests are unchanged.
