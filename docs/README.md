# Vizier documentation map

Start with the task you need to do. A design decision or a dated demo is not an operating instruction or proof of the current deployment.

| Task | Start here |
| --- | --- |
| Set up owner keys and a scoped grant | [Authorization quickstart](AUTHORIZATION_QUICKSTART.md) · [Delegation grants](DELEGATION_GRANTS.md) |
| Put the check in front of a tool | [MCP proxy](../packages/mcp-proxy/README.md) · [Session guard](SESSION_GUARD.md) |
| Integrate an SDK | [TypeScript](../packages/sdk/README.md) · [Python](../packages/python-sdk/README.md) |
| Run a controlled Worker deployment | [Operator guide](WORKER_DEPLOY_PILOT.md) · [Gateway](WORKER_DEPLOY_GATEWAY.md) |
| Review policy limits and logs | [Usage limits](USAGE_LIMITS.md) · [Audit anchors](AUDIT_ANCHORS.md) · [Telemetry and retention](DEMAND_MEASUREMENT.md) |
| Check the actual scope before relying on it | [Architecture](ARCHITECTURE.md) · [Threat model](THREAT_MODEL.md) · [Claim ledger](CLAIMS.md) |

## Historical evidence and plans

- **Worked experiments:** the [deployment demo](WORKER_DEPLOY_DEMO.md), [sanitized trace](worker-deploy-live-demo-2026-10-13.json) and [deployment proof pack](DEPLOY_PROOF_PACK.md) document specific tests. They do not establish that a customer uses the system or that production still matches.
- **Design history:** the [action-covenants decision](ADR-0001-ACTION-COVENANTS.md) and [MCP discovery](MCP_DISCOVERY_DECISION.md) and [recovery](MCP_RECOVERY_DECISION.md) notes explain why decisions were made. Use the operator or integration guide above for current steps.
- **Not a release:** [FUTURE.md](../FUTURE.md) records planned work. A proposal is not a supported feature.

## Source layout

- `src/` is the Worker; `packages/` contains separately consumed SDKs and adapters.
- `tests/` and `sandbox/` support validation; dated examples and traces are intentionally inspectable.
- `migrations/` preserves the D1 migration sequence, including applied migrations. `worker-configuration.d.ts` is a generated input to type checking, not disposable output.
