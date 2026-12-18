# Approved version A. Can the agent ship version B?

**No. The executor stopped B before sending a single deployment request.** It then sent exactly one request for the approved version A, and replaying that approval sent nothing more.

> Verified in a [GitHub CI run on 17 December 2026](https://github.com/vassiliylakhonin/vizier/actions/runs/50048567744/job/154288816785). The policy and executor code ran with disposable keys; the Cloudflare API was simulated. No real Worker was deployed by this test.

| What we checked | What the test observed | What proves it |
| --- | --- | --- |
| **Human intent** | Version **A** approved for **100%** of traffic. The attempt to substitute B did not consume that approval. | Signed approval for the exact plan and a review-store assertion: approval still `APPROVED` after B. |
| **Decision at the boundary** | Version **B** stopped: the requested version did not match the approved plan. Version **A** proceeded with a verified ES256 `ALLOW` receipt. | Executor result for B; verified receipt for A. The test does not claim a signed `BLOCK` receipt for B. |
| **Actual execution** | **B: 0** requests. **A: 1** POST, containing the approved version and traffic percentage. Replay: **0 additional** requests. | Separate assertions on the simulated Cloudflare request counter and the exact POST body; the review becomes `CONSUMED` after A. |

[A and B are synthetic versions in the exact CI fixture](https://github.com/vassiliylakhonin/vizier/blob/9acfae2be306680f2d8918249018762b22d45ad2/tests/worker-version-deploy.test.ts). The receipt is evidence of authorization, not of execution. In a real rollout, verify the execution record against the provider and confirm that agents cannot deploy outside the tested gateway.

**Try it locally:** with Node.js 24+, run `npm ci` and `npm run demo:signed-deploy` from a checkout. No Cloudflare account, production credentials, or live deployment is needed. [See what the test does and does not cover](DEPLOY_PROOF_PACK.md).

**A pilot for your team:** pick one non-production release workflow. Agree which Worker, version, and traffic percentage the human is authorizing. Check a changed plan, the exact approved plan, and a replay. The deliverable is one evidence sheet showing what actually stopped or executed, using an executor record rather than an approval log alone. [Use the incident triage worksheet](INCIDENT_TRIAGE.md).
