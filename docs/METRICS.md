# Validation metrics

The v0.2 product question remains whether developers put Vizier before actions
that their agents actually execute. Action Covenant completion and signed
outcomes are instrumentation, not independent demand evidence.

The primary metric is verified agent actions per day. Sign-ups and one-off curl
requests do not answer the question.

The first independent learning test is defined in [PILOT.md](PILOT.md). Its
decision uses qualified integrations, repeated machine calls on separate days,
and retention in the normal execution path. Registry probes and conformance
scores are discovery signals, not adoption metrics.

The founder-supplied problem/solution fit targets are:

- 10 independent production integrations
- at least 5 still active after 30 days
- more than 10,000 authorization calls per day
- repeated machine-generated calls
- at least 2 users willing to pay

No target has been achieved or tested. The Worker now keeps a durable,
metadata-only operational audit and exposes authenticated aggregate counts at
`GET /v1/insights`. It records decision/lifecycle metadata and hashes, not full
requests, identities, targets, evidence, effects, tokens, or secrets. Because
writes run asynchronously and may fail, these counts are not a complete ledger.
Counting unique agents, repeat use, and calls per integration still requires an
explicit authenticated integration ID before a public pilot. The store retains
30 days, so `/v1/insights` is a rolling operational window rather than a
lifetime counter.

The private MCP proxy now emits an operator-supplied integration ID with request
ID, tool name, decision, reason codes, receipt ID, outcome, and latency. It does
not persist or aggregate those events. Until an independent participant uses the
proxy in an existing action path, these fields are instrumentation capability,
not usage evidence. The Worker-level audit cannot attribute them to a particular
proxy integration.

The first internal test is 5–10 clean Git deployments routed through the full
activation, authorization, execution, and outcome lifecycle in
`npm run deploy:gated`. One bootstrap deployment and repeated deployments made
only to increase the counter do not count as product evidence. The test is
useful only if the gate remains in the normal path during actual repository
changes.

## Observed internal use

On 2026-08-09, the first gated deployment completed from Git commit `6fbf77d`.
Vizier returned `ALLOW`, and Cloudflare created Worker version
`954622cc-7251-4fa7-b820-0a5293f1066d`. This is internal dogfood. It is not an
independent integration, customer pilot, or market validation.

## Content-free access observations

Hosted access emits `agenda_service_access` v1 with service, a random event ID,
UTC timestamp, finite operation/outcome labels and HTTP status. MCP discovery is
separate from `tools/call`; a JSON-RPC error in HTTP 200 is not success. The new
stream contains no input, document, URL/query, raw header, caller fingerprint,
API key, receipt or agent identifier. `credential_present` means only that a
header was supplied, not that authentication succeeded. Owner/probe labels are
self-declared heuristics and do not grant permission or establish identity.

The private telemetry vault collects this stream and the existing authenticated
`/v1/insights` aggregates. Insights remain a rolling 30-day operational snapshot
including internal use; they must not be presented as daily external demand or
added to request counts. Console observations are lower bounds and can be lost
before collection. Existing operational audit and legacy logs are separate.

For parsed MCP `tools/call`, the same access event now records `rpc_outcome` (JSON-RPC result/error, no reply, or unmeasured), `tool_result` (completed decision, rejection, protocol/tool/runtime error, not executed, or unmeasured), and `domain_decision` (ALLOW, BLOCK, REVIEW, or null). A completed decision is completion of the **verification tool**, not the proposed action, and BLOCK/REVIEW are legitimate decisions, not successful execution. `authentication_status` is the actual evaluation/enforcement credential check, or `not_assessed`. `usage_class` distinguishes declared owner/probe, an exact documented synthetic fixture, and other external attempts or evaluation/authenticated candidates. Candidates are not verified people, integrations, paying customers or trials. `payment_status: not_verified` is always emitted for this MCP tool because there is no trusted settlement evidence in this path. HTTP 200/402 or an authenticated result must never be counted as paid. No new identity, request ID, argument, response content or payment identifier is stored in these fields.

Count one access event per HTTP attempt, not one per tool result plus one per HTTP response. Deduplicate repeated provider copies by existing `event_id`. Two distinct HTTP retry requests may legitimately have separate event IDs; daily caller correlation is only a heuristic grouping and cannot establish independent demand, unique actions or unique customers. Do not add the legacy `vizier.mcp.completed` log counts to these totals.

The category is emitted as `access_mode`: the provider transforms the reserved
`authorization` field. Historical transformed labels are unknown, not proof of
accepted authentication.

MCP observations optionally include `mcp_client_family`: a finite software label
from declared clientInfo/User-Agent, never the raw name or version. It is not a
verified client identity, owner marker or integration identifier. Historical
events without this field remain unmeasured. Mixed-profile errors include two
complete server-authored `connection_hint.recovery_requests`, one per profile;
both perform discovery only. Clients must explicitly choose a profile rather
than automatically replaying an action, credentials or an untrusted error URL.

## Optional daily MCP correlation

The hosted MCP access observation can add `caller_hash`, `correlation_status`,
and a finite `mcp_tool` classification. Correlation is enabled only with a
separately generated `VIZIER_MCP_CORRELATION_KEY` secret containing exactly
32 cryptographically random bytes encoded as unpadded base64url. Install it as a
Worker secret through the operator's secret management process; never commit,
log, send to a client, or reuse it as an authorization credential. Key format
validation does not prove entropy. Missing or malformed keys, missing network
address, and cryptographic errors record a null hash and a bounded status;
service admission and decisions are unaffected.

The 128-bit truncated HMAC covers a fixed purpose, UTC date, connecting address
and bounded User-Agent. The same caller may get a different pseudonym when its
network or User-Agent changes; shared networks and spoofed labels can combine
callers. It is pseudonymous, not anonymous identity or a verified integration.
The pseudonym changes at the UTC date boundary, although the key holder may
recompute it for known inputs; this does not guarantee unlinkability. The
provider log retention still governs how long individual events can exist.
`mcp_tool` is absent outside parsed `tools/call`, null when no name was provided,
`vizier_verify_action` for that exact known tool, and `unknown` for other names;
raw names and arguments are never added. Rate-limited requests rejected before
the MCP handler are outside this correlation stream.

For `vizier_verify_action` argument errors, `mcp_argument_issues` lists distinct
categories from a fixed set: `missing_required`, `invalid_type`, `invalid_value`
and `unknown_field`. Zod paths, values and messages stay out of telemetry.
The Vault uses the temporary pseudonym to count a later result on the same
tool and MCP profile within 30 minutes, scoped to the same day and caller
label. A later result does not establish that the original input was repaired.

Install the corresponding private-vault collector changes first: it derives
same-day, same-label 30-minute aggregate recovery observations in memory and
never commits the new pseudonyms to Git. A partial/provider snapshot is a lower
bound, not independently verified users or causal conversion. History prior to
enablement remains unmeasured. Do not enable a secret before the vault collector
understands the new fields; no change here provisions the secret automatically.

Counts from this feature are distinct from the separate rolling audit snapshot.

Successful public MCP discovery GETs can also carry a daily pseudonym when the
same optional secret is configured. Discovery uses a separate HMAC namespace,
so these observations cannot be joined to authenticated activity or MCP RPC
observations by their pseudonym. The finite route variant and presence of a
conditional request header contain no URL queries or header values. The Vault
counts same-route repeats among correlated GETs in memory. CDN hits that do not
invoke the Worker are outside this measurement.
