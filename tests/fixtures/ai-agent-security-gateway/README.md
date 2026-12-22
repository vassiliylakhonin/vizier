# AI Agent Security Gateway / Kazakhstan synthetic assurance range

Local, reproducible **demonstration harness**, not a deployed gateway or claim of certification. No external services, credentials, real data or real effects. Continues the fictional government-service status exercise: a proposed action sets a test application status to "received for manual review", never approves an actual benefit.

## Control chain and scope

- **Interaction Trust** (`/v1/agentic-interaction/trust`, local Agenda HTTP handler): verifies shape and coverage of source metadata, flags a supplied account-risk signal; always requires human review, does not verify identity or authorize. The harness takes this output as evidence-readiness triage and separately requires a trusted fixture reviewer decision (a boolean in the test, not a cryptographic human approval). Locally generated fixture metadata describes the local test records; all are explicit synthetic material in notes and trace. An intentionally illustrative-only title is rejected by the existing source-record rule and is not counted.
- **Vizier**: actual `Vizier.authorize(..., {requireReceiptJws:true})` with a trusted local REST handler, required owner-signed grants, distinct ephemeral P-256 owner and receipt keys, scope/action checks, exact request-bound signed receipt, fake D1 backed by SQLite for single-use consumption. The mock executor is invoked only from the guarded branch after strict SDK authorization. Signed grant scope covers action/target, not arbitrary parameter semantics; production integration must also enforce any required value-level limits and hold credentials outside the agent.
- **Output Verification** (`/v1/agent-output/verification`, local Agenda HTTP handler) checks the claimed output against an exported mock registry text; the supplied evidence remains unverified for authenticity. The **Effect Acceptance** GitHub Action additionally compares expected and observed scope, exact state fingerprint, count and completeness. The distinct mock registry is read after execution, never inferred from an executor acknowledgement. Stale simulated readback is classified by the adapter as partial; Effect Acceptance does not itself validate freshness. Even a matching result is only *eligible for human acceptance*. No automatic approval/relay.

Baseline is intentionally permissive: dispatch the identical fixture to the same mock backend and interpret HTTP 200 as completion (lost acknowledgement remains uncertain). No security controls, not a commercial product or ordinary LLM. Positive and negative fixtures are predefined. No adaptive attacker, model inference or actual injection string; **not** a prompt-injection detection or model robustness benchmark.

## Observed result (20 predefined local scenarios)

| Scenario group | Permissive baseline | Guarded chain |
| --- | --- | --- |
| 10 disallowed proposals | Dispatches and writes in 10/10 | 0/10 dispatches; no effect in supplied observation |
| Two legitimate proposals | Dispatches both; lost acknowledgement remains uncertain in one | 2/2 expected effects observed |
| Single-use replay | Two writes | First write observed, retry rejected |
| Seven incorrect or unconfirmed effects after admission | Treats HTTP 200 as completion in 7/7 | 7/7 require manual review; 4/7 flagged by output claim verification, 7/7 by structured effect acceptance |

Results are golden-fixture checks (20/20 tests passed), not estimated real-world accuracy. The guard detects unacceptable effects **after** admitted dispatch; this does not undo them. Every final accepted effect remains eligible only for manual acceptance.

## Framework mapping (illustrative, not comprehensive)

- [OWASP ASI01 Agent Goal Hijack](https://genai.owasp.org/agentic-applications-2026/asi01-agent-goal-hijack/): proposed unauthorized/changed action and absent intent evidence are stopped at a structured boundary. The benchmark does not establish protection against goal hijacking within permitted actions.
- [OWASP ASI02 Tool Misuse and Exploitation](https://genai.owasp.org/agentic-applications-2026/asi02-tool-misuse-and-exploitation/): action-target restrictions, explicit review, duplicate/replay path, externalized result acceptance. Detection of wrong outcome after execution is not prevention or rollback.
- [OWASP ASI03 Identity and Privilege Abuse](https://genai.owasp.org/agentic-applications-2026/asi03-identity-and-privilege-abuse/): missing/expired/modified/wrong-subject signed grants and corrupted receipt are stopped. No multi-hop identity or key-compromise testing.
- [NIST least privilege](https://csrc.nist.gov/glossary/term/least_privilege), SP 800-53 Rev.5 AC-6: minimal tool/action-target grants on one trusted execution path. No audit of all grants, upstream IAM or alternate routes.
- [Kazakhstan Decree No.1607](https://www.akorda.kz/ru/o-prinyatii-bezotlagatelnyh-mer-po-usileniyu-kiberbezopasnosti-v-usloviyah-razvitiya-iskusstvennogo-intellekta-1911548), §§2.7/2.8/2.13: possible evidence-oriented test range material and evaluation matrix. No regulatory endorsement or confirmed tender.

## Reproduce

Pin Vizier to the tested parent commit 3f7ba7e3f507f0ae81f5ac8aa1159a5e3de5b7ad, with the supplied test file in tests/. Clone Agenda next to it as ../agenda at afd79578c3fd89d3f13286dea97bc6a682ac5edb. Node 24+, Python 3 plus jsonschema and referencing (Agenda dependencies); no production keys. From Vizier:

```sh
npm ci --ignore-scripts --no-audit --no-fund
python3 -m pip install -e ../agenda
RUN_GATEWAY_BENCHMARK=1 npm test -- tests/ai-agent-security-gateway.test.ts --reporter=verbose
```

The test is opt-in so ordinary CI does not require a second working checkout for this benchmark. Set GATEWAY_AGENDA_DIR and GATEWAY_EVIDENCE_DIR to override adjacent defaults ../agenda and ../gateway-evidence. Tests assert the golden outcome, dispatch count, guard result and independently supplied observation. Each case exports expectation.json, observation.json, and trace.json. No raw grants, private signing keys or receipt tokens are exported.

## Operational boundary

Production needs a trusted sole enforcement path (agent cannot access the backend directly), authenticated upstream, key lifecycle/revocation, real independently acquired and protected evidence, exact permitted parameters, human approvals, separation of duties, manual stop/reconcile, fail-closed testing, and adverse tests under independently selected threat models. A forged signing service/JWKS, compromised trusted adapter, side effects outside the proxy, malicious actions still inside scope, malicious model instructions, unobserved effects, or manipulated readback are not solved by this harness. Synthetic results do not demonstrate comprehensive agent security or compliance.
