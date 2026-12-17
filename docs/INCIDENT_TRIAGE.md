# Incident triage: decision, execution, and impact

Use this worksheet after an unexpected agent action, a blocked action worth investigating, or a dependency failure. It is an internal review aid, not a finding that an AI incident occurred or a regulatory reporting form.

A **verified signed Vizier receipt** attests to the decision on an exact request. It does not establish that the executor obeyed the decision, that an action happened, or that anyone was affected. An unsigned receipt is not signed evidence. See [the signed first-BLOCK walkthrough](FIRST_BLOCK.md) for request binding and signature verification.

## Copyable worksheet

| Record | What to capture |
| --- | --- |
| Triage | Case ID; observed and detected times in UTC; service and deployed revision; reporter; review owner. |
| Proposed action and decision | Intended action and target in redacted form; decision and reason codes; receipt reference and request hash, if available. Record whether signature, trusted key, and request binding were checked: verified, failed, unsigned, not checked, or not applicable. |
| Execution | Stopped, executed, or unknown. Cite a separate executor record or downstream system event. State the system and time range searched. A receipt alone cannot establish execution status. |
| Impact and classification | Observed impact and who or what was affected; possible impact kept separate. Classify as operational failure, synthetic exercise, suspected near miss, observed incident, or undetermined. Mark unknown as unknown, not zero. |
| Containment and recovery | What was stopped or changed, by whom, and when; what must be true before reopening; evidence from the recovery check. |
| Follow-up | Next action, named owner or team, due date, escalation decision, and closure criteria. Note explicitly what remains unverified. |

Keep original records in an access-controlled location. Put references, timestamps, and redacted summaries in shared copies; do not attach raw prompts, private identifiers, credentials, grants, or customer payloads. If the action was refused but downstream evidence shows it ran, investigate the executor path; do not treat a valid `BLOCK` receipt as proof of containment.

## Example 1: A fictional purchase was blocked

**Classification:** Synthetic exercise, not a production incident or a measured near miss.  
**Decision:** The demo proposes a fictional purchase without a valid signed owner grant. Expected: `BLOCK` with `GRANT_REQUIRED`. The signed walkthrough verifies the receipt signature and its binding to the request.  
**Execution and impact:** No real purchase endpoint is used in the demo. This shows a refusal without real-world impact; it does not prove that every production executor honors the refusal.  
**Follow-up:** Before relying on a production integration, the integration owner should verify in a controlled test that the same class of refusal stops forwarding at the executor, using an independent executor log or simulator assertion.

## Example 2: Agenda withheld a sanctions snapshot after an upstream failure

**Classification:** Observed operational dependency failure; no evidence of an AI incident.  
**Observed:** On 17 December 2026, the EU source returned an HTML error page instead of XML. [Publish run #60](https://github.com/vassiliylakhonin/agenda-intelligence-md/actions/runs/50035970442) failed before issuing a deployment grant. The publish step was skipped; this run did not replace the production asset. No Vizier decision receipt was issued for this run. The workflow log, not a receipt, is the evidence for the skipped publication.  
**Impact and limits:** [Independent check #109](https://github.com/vassiliylakhonin/agenda-intelligence-md/actions/runs/50037418582) verified that the served snapshot was available and within its 72-hour limit at 11:01 UTC on 17 December. It had been built at 15:16:50 UTC on 16 December and contained 89,470 names from four sources. The check did not establish that the snapshot reflected changes made after that build.  
**Recovery criterion:** The operator should verify that all official inputs parse, normal publishing gates pass, and the new snapshot is actually served and passes the independent freshness check. A green watchdog with an upstream warning is not evidence that publishing resumed.

## References and scope

[NIST AI RMF, Manage 4.1–4.3](https://airc.nist.gov/airmf-resources/airmf/5-sec-core/) informs the monitoring, response, and recovery fields. The [OECD common reporting framework](https://www.oecd.org/en/publications/towards-a-common-reporting-framework-for-ai-incidents_f326d4ac-en.html) informs the distinction between an incident and a near miss. Neither reference makes this worksheet a compliance assessment. If there is actual or suspected harm, the responsible organization should assess its reporting obligations separately.
