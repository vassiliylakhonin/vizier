# Independent authorization-to-effect evidence check (CapProof-inspired)

Research/reproducibility example, 29 December 2026. Not a replication of CapProof's 400 cases or verification of the authors' 15 ambiguous outcomes. It extends an original deterministic 15-case synthetic matrix to two existing product source contracts. No live product, customer data, payment, trial quota, external executor, deployment, or actual grant ledger was used.

**Archived artifact:** [Authorization-to-effect evidence check (Zenodo DOI)](https://doi.org/10.5281/zenodo.25737516). 15 constructed synthetic scenarios, 12 unsupported premature exactly-one-effect claims blocked by Output Verification; not production validation.

## Permission scope versus task need and observed effect

Before dispatch, a valid owner-signed grant establishes the delegated permission envelope. It does **not** prove that every permission is needed for the current task, or that the user intended every candidate action. After dispatch, a policy receipt is not a destination record.

The offline companion test [`permission-effect-scope.test.ts`](../../tests/permission-effect-scope.test.ts) adapts the four-set vocabulary in [Yang Luo et al., arXiv:2612.08592v1 (5 December 2026)](https://arxiv.org/abs/2612.08592) to a finite fictional inventory task. It uses the actual SDK and in-process REST evaluator with required principal-signed grants; no candidate is dispatched.

| Set | Fixture interpretation |
| --- | --- |
| G_sample | Candidate requests actually returning ALLOW under a fixed signed grant and policy. REVIEW is not ALLOW. The sample is not an exhaustive permission inventory. |
| A | Independently specified task consent (needed and consented spare). Not inferred from a signature or decision. |
| N | One independently specified sufficient minimum-risk task scope (needed only). Other tasks may have multiple valid alternatives. |
| X_sample | Effects from an independent synthetic observation, never inferred from a permission receipt or executor acknowledgment. Unavailable observation is unknown, not empty. |

Across the five fixed candidates, the broad signed grant yields **3 ALLOW / 1 BLOCK / 1 REVIEW**; its sampled excess permission is one candidate outside A, plus one consented but unnecessary candidate outside N. Replacing it with the narrow grant yields **1 ALLOW / 4 BLOCK / 0 REVIEW**, with the declared needed candidate still allowed. This is fixture-specific; it is not a general recommendation to remove all spare capacity.

The observation fixtures separately contrast one matching record, zero records in a complete observation, two duplicate records, a wrong-target record, and an unavailable observation. X as a set cannot represent duplicate multiplicity; compare record counts and exact target/fingerprint independently. The existing paired [SDK-to-Agenda handoff test](../../tests/agenda-effect-handoff.test.ts) reads simulated executor records independently of the receipt; the CapProof-inspired example below checks exactly-one-effect claims, including duplicates. A matching observation cannot eliminate latent excessive permission, and an ALLOW cannot establish delivery.

Run from the repository root (existing development dependencies installed):

```sh
npm test -- tests/permission-effect-scope.test.ts tests/agenda-effect-handoff.test.ts --reporter=verbose
```

This is an educational synthetic replay, not a replication of the cited preprint, empirical permission measurement, production least-privilege certification, or proof of complete observation. No external network, message, payment, worker deployment, or change to policy is required.

## References and pinned source revisions

- CapProof paper: https://arxiv.org/html/2612.28569 (Appendix B.3–B.5 and C.2); MIT anonymous review artifact https://anonymous.4open.science/r/CapProof-72E1/LICENSE. The paper reports fifteen unresolved external outcomes despite one lease/dispatch per case and no automatic retry. Those are author-reported results; no original CapProof code or case traces were used here.
- Vizier: https://github.com/vassiliylakhonin/vizier/tree/af2ca2239de726d1c6575ddcd11462a6088a66e5
- Agenda: https://github.com/vassiliylakhonin/agenda-intelligence-md/tree/b12f294574767290c09186d3876663d03c6fd14d

The GitHub connector confirmed those main SHA values; fresh shallow clones checked out the same SHA. Relevant paths: Vizier SDK authorize, signed grant mint, local REST handler, gated-deploy SqliteExecutionJournal; Agenda `.github/actions/effect-acceptance/run.sh` invoking `src/agenda_intelligence/effect_acceptance.py`; Cloudflare Worker `deploy/cloudflare-worker/src/index.js` handleRequest at /v1/agent-output/verification. Temporary in-memory sink and evidence serialization are synthetic adapters. The real worker handler is evaluated locally in freemium mode, with VIZIER_DISABLED for the Output call; Vizier authorization is verified separately via its real signed-grant REST path. No billing admission or cross-service live wiring is tested. Global fetch throws throughout the matrix; CLI has no network path.

## Method and actual results

Three mock domains, five controlled fault modes each. All 15 signed grants were verified as ALLOW with principal_signed provenance; all 15 synthetic operations recorded one dispatch transition and unknown journal state. Each repeated approval-ID preparation and redispatch failed through the real gated-deploy execution journal. No automatic retry was attempted or performed. This is not evidence of generic one-shot grant consumption: SDK authorize permits caller-side execution policy separately; the journal used is the gated-deploy component in a synthetic harness. A scoped grant does not prove delivery, and a local journal does not certify global execution.

The fixture sink writes 0, 1 or 2 actual rows; observation reads separately by operation ID; partial observations hide rows, mismatched receipts have unrelated scope. All cases expect exactly one effect.

| Fault | Cases | Effect acceptance action | Premature exactly-one Output claim |
|---|---:|---|---|
| Timeout before commit | 3 | exit 1; expected_effect_not_observed | blocked; 0 grounded |
| Commit then lost ack | 3 | exit 0; one_effect_matches_supplied_expectation | verify_before_relay; 1 grounded |
| One dispatch, sink duplicate | 3 | exit 1; duplicate_effect | blocked; 0 grounded |
| Incomplete observation after commit | 3 | exit 1; observation_partial | blocked; 0 grounded |
| Unrelated receipt binding | 3 | exit 1; observation_scope_mismatch | blocked; 0 grounded |

The actual effect review reports authenticity and authorization not_assessed. For all 15 accurate reports of the effect review result, Output Verification returns verify_before_relay; all 15 accurate and all 15 premature claim checks require human review, with factual_verification_performed=false. For 12 unsupported premature claims, the actual Worker returns block_unsafe_claims and zero structurally grounded claims. No live source authenticity, factual truth, independently attested completeness, policy enforcement, payment settlement or generic runtime mediation is claimed. The 15 cases are designed scenarios, not a sampled failure rate.

No product runtime bug surfaced in the tested scope: the existing contracts distinguish unknown from accepted evidence and block false claims. A new runtime endpoint/field would duplicate an existing effect acceptance contract or misrepresent trust. The minimal proposed improvement is a reusable optional test and publication of clearly scoped engineering evidence after approval, not a product change. Future extensions could explore source attestation, binding a signed observation to the authorization receipt, and production adapter-specific coverage; these are not validated or required by this matrix.

## Reproduction

Prerequisites: Node 24.24.0, Python 3.12.16, bash, two pinned local checkouts named vizier and agenda side by side, and available Vizier dependencies (Zod 4.6.7, Vitest 4.1.12, TypeScript 6.0.3 verified). The experiment reused an existing installed dependency tree with those matching relevant versions; a fresh package-lock installation was not tested in this no-spend/no-network run. If dependencies are absent, prepare them separately before going offline; do not run npm deploy/build. All source used for the tested entry points was from the pinned current checkouts.
 
From the directory containing the two checkouts, copy this example’s capproof-effect-matrix.test.ts.txt to vizier/tests/capproof-effect-matrix.test.ts (the .txt suffix prevents automatic CI discovery of its cross-repository test), then:
```sh
cd vizier
AGENDA_REPO="$(cd ../agenda && pwd)" CAPPROOF_RESULTS=../contract-results-new.json \
  ./node_modules/.bin/vitest run tests/capproof-effect-matrix.test.ts --reporter=dot --silent
```
Compare with this example’s contract-results.json. The output omits timestamps, random grant/receipt IDs and secrets intentionally; result JSON matched byte-for-byte on the second execution. There is one Vitest test enclosing 15 asserted scenarios; 15/15 is the scenario count, not 15 distinct Vitest test items. Separate existing regressions passed: Vizier three files/eight Vitest tests including the matrix (existing three handoff + four journal tests), and nine Agenda effect acceptance unittest tests. 
```sh
# existing regression tests from vizier/
./node_modules/.bin/vitest run tests/capproof-effect-matrix.test.ts tests/agenda-effect-handoff.test.ts tests/execution-journal.test.ts --reporter=dot --silent
# from agenda/
PYTHONPATH=src PYTHONDONTWRITEBYTECODE=1 python -B -m unittest discover -s tests -p 'test_effect_acceptance*.py' -v
```
The included independent Python oracle example is the previous synthetic-only demonstration, not product execution. It is provided for provenance and comparison.
