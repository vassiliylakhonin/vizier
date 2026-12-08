# Demand measurement without contacting users

Demand measurement is off by default for a new deployment. The hosted service reported `demand_measurement_privacy.enabled: true` on 8 December 2026. Read the public [API documentation](https://vizier.agendamcp.dpdns.org/docs) for the current flag. The flag indicates configuration, not that a record was written, a count was reached, or pruning ran.

## Privacy notice

Vizier uses activity from verified signed grants to measure first and repeat use. For each verified issuer and UTC date, the measurement stores a stable pseudonym derived from the issuer ID with a server-only HMAC key, counts of `ALLOW` and other decisions, and an internal-traffic exclusion flag. The pseudonym links the issuer's activity across dates. The list of stored fields applies to this measurement table. The separate security audit is described in the [threat model](THREAT_MODEL.md).

Scheduled pruning removes dates earlier than the 35-day cutoff. The authenticated report exposes aggregate counts. Anonymous calls, unsigned calls and package downloads are outside the scope of the report. For privacy questions, contact the service operator at `vassiliy.lakhonin@gmail.com`.

## Decision rule

Within 30 days: at least **3 independent integrations** that completed
install, a first successful guard (an `ALLOW` in the real action path) and a
repeat on a later calendar day, and at least **2 repeat users**. Excluded:
the maintainer's own demos, CI runs, registry probes and bots. These are target
criteria, not evidence of adoption; verify the independence of qualifying
integrations separately.

## What can be measured today

| Stage | Source now | Gap |
| --- | --- | --- |
| Install | npm and PyPI download counts (include mirrors, CI and bots; not users) | No way to tie a download to a caller |
| First observed signed-grant `ALLOW` | Authenticated `/v1/insights/funnel`, when enabled | Counts verified grant issuer pseudonyms; does not establish that the caller actually executed the action or identify an install |
| Repeat on another day | The same funnel counts signed-grant `ALLOW` on two or more distinct UTC dates per issuer pseudonym | Not available when measurement is off; anonymous and unsigned calls are excluded |
| Exclude own/CI | Operator-configured principal ID exclusions for the funnel; `owner_synthetic` / `service_probe` labels for service events | Operator exclusions must be maintained; event labels are heuristics, not confirmed identity |

The broader `/v1/insights` window is 30 days and includes internal use. Its
event counts must not be substituted for the signed-grant funnel, and neither
source proves that anonymous callers are customers or that a payment settled.

## Instrumentation as built

Only signed-grant calls get an identity (enforced `/v1/verify`, MCP and A2A decisions, not evaluation endpoints), because the grant's verified issuer
(principal id) is the one caller identifier the service already validates.

1. New D1 table `integration_activity`, one row per (pseudonym, UTC day):
   `integration_hash` (HMAC-SHA-256 of the verified principal id with a
   server-only secret), `day`, `allow_count`, `other_count`, `is_excluded`.
   Scheduled pruning removes dates earlier than the 35-day cutoff.
2. Written only after a signed-grant decision, from the existing audit write
   path. A failed write does not affect the decision.
3. An integration-authenticated report `GET /v1/insights/funnel`: counts of
   hashes with a first `ALLOW`, and with `ALLOW` on at least two distinct days
   in 30. Counts only; the hashes are never returned.
4. Exclusions are a server-side list of principal IDs (maintainer and CI),
   set by the operator in a secret. Everything else counts, and
   the report shows the excluded count separately.

Trade-offs to decide:
- The pseudonym is stable per principal, so it is personal data in a loose
  sense: it links one principal's activity over days. Publish this in the
  privacy text before enabling.
- Anonymous (no-grant) traffic remains unmeasured by design.
- A single operator running several principals counts as several integrations;
  an integration is "independent" only after a human check outside the system.
- Counts show use, not value or willingness to pay.

Install-to-first-guard attribution is not possible without a user-supplied
identifier and is left out on purpose.

## Operating it

- Set `VIZIER_ACTIVITY_KEY` (16+ characters, server-only) to turn it on; unset means no rows are written. Set `VIZIER_ACTIVITY_EXCLUDE` to a JSON array of your own and CI principal ids. Excluded rows are reported separately.
- Read `GET /v1/insights/funnel` with the integration credential. It returns counts only, never hashes: integrations with a first `ALLOW` in the last 30 UTC days, those with `ALLOW` on two or more days, the excluded count, and whether the 3 / 2 thresholds are met. Install counts are not measured here.
- Rotating the key resets identity (old hashes no longer match). Rows are pruned after 35 days.
- Known blind spots: anonymous and unsigned traffic, principals created for each call (a fresh principal per call looks like many integrations), and the maintainer's own traffic under an id that is not on the exclude list. A passing count is a signal to check by hand, not proof of independent adoption.
