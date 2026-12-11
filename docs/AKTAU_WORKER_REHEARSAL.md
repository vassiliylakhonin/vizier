# Aktau release rehearsal: review the memo, then authorize the exact version

This test-only example connects two different decisions: is this the memo
the reviewer saw, and is this the exact Worker version they authorized?
A digest binds bytes; it does not establish whether the memo is true. The
synthetic control distinguishes a borrower's historical ratio from a project's
ratio. Changing that wording changes the reviewed memo.

## Reproduce locally

Requires Node 24 or newer. Install the locked dependencies before running
the test. No Cloudflare account, real token, live approval or deployment
is needed; no test step contacts a provider or launches Wrangler.

```sh
npm ci
npm run build --workspace @agenda-intelligence/vizier-sdk
npm test -- tests/worker-version-deploy.test.ts --testNamePattern 'Aktau deployment rehearsal'
```

The tests use Vizier's local SDK and HTTP review handler, disposable signing
keys, in-memory review state, and a simulated activation adapter. The separate
memo review covers the scoped plan and SHA-256 of the reviewed text. The
existing Worker review and signed grant still authorize the exact version and
rollout. Changed text and a changed version are refused before the activation
adapter, the approved proposal is accepted once, and its consumed memo approval
cannot be replayed.

## Confirmation when the operator command has no deployment ID

The rehearsal covers a Wrangler command adapter that observes deployment
history before and after activation. It looks for **exactly one new deployment
ID**, preserves the prior history entries, and checks a single allocation of
100% to the exact approved version. Neither the first nor the last row is
assumed to be current. History that is missing, unavailable, duplicated,
changed or ambiguous does not confirm execution; neither does a wrong version
or rollout. An uncertain result requires reconciliation, not a retry. The
tests verify identical results for both row orders.

This is a test-only pattern for an operator callback, not a generic history
parser or a claim that history alone proves current traffic under concurrency.
The direct API adapter already handles an ID-only acknowledgement differently:
it matches the returned deployment ID in [provider history](WORKER_DEPLOY_DEMO.md).
This contribution changes neither that path nor the runtime.

## What was observed on the disposable Worker

On 11 December 2026 an owner-authorized rehearsal used a fresh disposable
Cloudflare Worker and a separate synthetic baseline. It uploaded A and B without
activating either. The first run showed a gap in the test adapter: Wrangler
listed the baseline first, so treating row zero as newest returned an unresolved
result even though read-back confirmed that A was active. There was no retry.
A fresh disposable Worker was used for the subsequent run.

| Scenario | Observed on the second run |
| --- | --- |
| Submit B with A's approval | Refused before the adapter; no activation invocation; history and baseline body unchanged |
| Submit exact A | One guarded Wrangler activation invocation; independent history showed exactly one new deployment at A/100% |
| Verify active response | A fresh request verified nonce echo, no-store and the exact approved report SHA-256 |
| Replay the same approval | Refused before dispatch; no additional invocation; history and active response unchanged |
| Cleanup | The exact disposable Worker was identified, deleted and independently confirmed absent |

The activation count is the observed Wrangler invocation count, not a count of
its internal HTTP requests. The history and response checks attest the served
synthetic report and selected version, not every remote module or binding.
Version metadata did not expose the complete remote source bytes through the
CLI used. The one-time operator OAuth was not a production least-privilege
design. Nobody else's approval, production change, or deployment path is
demonstrated here. This document omits account names, hostnames, tokens,
review identifiers and live Worker IDs.
