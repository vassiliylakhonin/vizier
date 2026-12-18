# Synthetic bank control rehearsal

Kazakhstan's ARDFM [consultation paper](https://www.gov.kz/org/ardfm/documents/details/1111926?lang=ru), §§2.3, 3.5 and 4.1, proposes code-enforced controls, meaningful human approval, traceability and operational continuity. It is not a binding new rule. This test is not a compliance assessment or bank integration.

Run `npm ci` and `npm test -- tests/human-reviews.test.ts -t "synthetic bank control rehearsal"` (Node 24+).

The test exercises Vizier's REST review handlers and SDK in-process with ephemeral signing keys. Test-only policy recognizes one synthetic operation. A separate reviewer credential approves its exact request hash; the SDK verifies and claims the approval once before the simulated executor runs. Rejected, changed, out-of-policy and stopped requests never reach the executor. The executor writes only to an isolated in-memory ledger and simulates an acknowledgement lost after posting. Reconciliation queries that ledger instead of trusting a completion claim or sending a second request.

## What a bank must still supply

- The test-only stop is a local flag, not a production emergency stop or a revocation service. Define fail-closed controls and verify a manual continuation path in the real workflow.
- The native review token is not an owner-signed delegation grant. Connect the separate scoped delegation check to the same real immutable action before execution; do not let the model hold executor credentials.
- Review consumption is not proof of execution. The separate ledger represents the executor's system of record; the fixture does not make the two writes atomic. Connect an authenticated system-of-record read, reconciliation ownership and durable replay protection in the actual integration.
- A bank-owned inventory and versioned trace, trace-completeness checks, retention policy, data handling, and durable audit storage are outside this fixture. It does not demonstrate five years of retention.
