// Answers one question: does the deployed Worker actually answer?
//
// Why this exists: check-deployed.mjs compares bundle digests, which tells you
// production is running this code and nothing about whether it responds. Until
// 2026-09-02 nothing in this repository ever called the live Worker — every
// functional check of production was a person with curl. A missing secret, a
// dropped binding, or a platform change leaves the digest matching and the
// pipeline green while the endpoint is broken.
//
//   npm run check:live
//   VIZIER_ORIGIN=http://127.0.0.1:8787 npm run check:live
//
// The MCP probes are deliberately anonymous, because the credential-free path
// is the one exposed to the world and the one no test can reach offline. That
// adds counted calls per run; the owner marker keeps them out of observed
// external usage.

import { readFileSync } from "node:fs";

const ORIGIN =
  process.env.VIZIER_ORIGIN ?? "https://vizier.agendamcp.dpdns.org";
const SESSION_VERSION = "2025-11-25";
const STATELESS_VERSION = "2026-07-28";
const OWNER_HEADERS = { "X-Client-Id": "agenda-owner-vizier-live-smoke" };

const manifest = JSON.parse(
  readFileSync(new URL("../server.json", import.meta.url), "utf8"),
);
const expectedVersion = manifest.version;

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok    ${name}`);
    return;
  }
  console.log(`  FAIL  ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  failures.push(name);
}

async function getJson(path) {
  const response = await fetch(`${ORIGIN}${path}`, {
    headers: { ...OWNER_HEADERS, Accept: "application/json" },
  });
  return { status: response.status, body: await response.json() };
}

async function mcp(body, headers = {}) {
  const response = await fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      ...OWNER_HEADERS,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: response.status === 202 ? null : await response.json() };
}

async function checkFirstToolCall(profile, listing) {
  const tool = listing.body?.result?.tools?.find(item => item.name === "vizier_verify_action");
  const example = tool?._meta?.["com.vizier/readiness"]?.first_check;
  const safe = listing.status === 200 && !listing.body?.error &&
    example?.method === "POST" && example.endpoint === "/mcp" &&
    example.body?.method === "tools/call" && example.body.params?.name === "vizier_verify_action" &&
    example.body.params.arguments?.action?.target === "synthetic.example.invalid";
  check(`MCP ${profile} lists the synthetic first tool call`, safe);
  if (!safe) return;

  const headers = {};
  for (const key of ["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"]) {
    if (typeof example.headers?.[key] === "string") headers[key] = example.headers[key];
  }
  const called = await mcp(example.body, headers);
  const result = called.body?.result;
  const decision = result?.structuredContent;
  check(`MCP ${profile} first tool call returns a receipt and a BLOCK or REVIEW`,
    called.status === 200 && called.body?.id === example.body.id && !called.body?.error &&
    result?.isError === false && typeof decision?.receipt?.id === "string" &&
    ["BLOCK", "REVIEW"].includes(decision.decision));
}

console.log(`${ORIGIN}\n`);

try {
  const health = await getJson("/health");
  check("GET /health", health.status === 200 && health.body.status === "ok");

  const root = await getJson("/");
  check(
    "GET / reports the released version",
    root.body.version === expectedVersion,
    `expected ${expectedVersion}, got ${root.body.version}`,
  );

  const card = await getJson("/.well-known/agent-card.json");
  check(
    "agent card carries a signature",
    Array.isArray(card.body.signatures) && card.body.signatures.length > 0,
    "AGENT_CARD_SIGNING_KEY may be unset",
  );

  const jwks = await getJson("/.well-known/jwks.json");
  check(
    "JWKS publishes the card and receipt keys",
    Array.isArray(jwks.body.keys) && jwks.body.keys.length >= 2,
    `got ${jwks.body.keys?.length ?? 0} keys`,
  );

  const served = await getJson("/.well-known/mcp.json");
  check(
    "served MCP manifest matches server.json",
    served.body.name === manifest.name &&
      served.body.version === expectedVersion &&
      served.body.repository?.url === manifest.repository.url &&
      served.body.repository?.source === manifest.repository.source &&
      served.body.repository?.id === manifest.repository.id &&
      served.body.remotes?.[0]?.url === `${ORIGIN}/mcp`,
  );

  const capabilities = await getJson("/mcp");
  const probing = await getJson("/.well-known/mcp-probing.json");
  const guide = capabilities.body.connection_guide;
  check("public discovery explains both connection profiles before a failed POST",
    capabilities.status === 200 && probing.status === 200 &&
      guide?.recommended_profile === "session" && guide?.recommended_protocol_version === SESSION_VERSION &&
      guide?.automatic_retry === false && guide?.recovery_requests?.length === 2 &&
      JSON.stringify(guide) === JSON.stringify(probing.body.connection_guide));

  const sseGet = await fetch(`${ORIGIN}/mcp?codemode=false`, {
    headers: { ...OWNER_HEADERS, Accept: "text/event-stream" },
  });
  check("MCP GET rejects unsupported SSE without affecting JSON discovery",
    sseGet.status === 405 && sseGet.headers.get("Allow")?.split(/\s*,\s*/).includes("POST") &&
      sseGet.headers.get("Vary")?.toLowerCase().split(/\s*,\s*/).includes("accept") &&
      (await sseGet.text()) === "",
    sseGet.status);

  // Session profile: the handshake every shipping client opens with.
  const initialized = await mcp({
    jsonrpc: "2.0",
    id: "live-1",
    method: "initialize",
    params: {
      protocolVersion: SESSION_VERSION,
      capabilities: {},
      clientInfo: { name: "vizier-check-live", version: expectedVersion },
    },
  });
  check(
    "MCP initialize negotiates a session",
    initialized.body.result?.protocolVersion === SESSION_VERSION &&
      initialized.body.result?.serverInfo?.version === expectedVersion,
    JSON.stringify(initialized.body).slice(0, 200),
  );

  const listed = await mcp(
    { jsonrpc: "2.0", id: "live-2", method: "tools/list" },
    { "MCP-Protocol-Version": SESSION_VERSION },
  );
  await checkFirstToolCall("session", listed);

  // Stateless profile: unchanged by the session work, and nothing else calls it.
  const discovered = await mcp(
    {
      jsonrpc: "2.0",
      id: "live-4",
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": STATELESS_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    {
      "MCP-Protocol-Version": STATELESS_VERSION,
      "Mcp-Method": "server/discover",
    },
  );
  check(
    "MCP server/discover still answers the stateless profile",
    discovered.body.result?.supportedVersions?.includes(STATELESS_VERSION) ===
      true,
  );
  // The refusal that used to answer this request was the largest measured
  // external leak: an initialize carrying stateless metadata is now served
  // on the session profile instead of refused.
  const mixed = await mcp({jsonrpc:"2.0", id:"live-mixed", method:"initialize", params:{_meta:{
    "io.modelcontextprotocol/protocolVersion":STATELESS_VERSION,
    "io.modelcontextprotocol/clientCapabilities":{},
  }}}, {"MCP-Protocol-Version":STATELESS_VERSION, "Mcp-Method":"initialize"});
  check("initialize carrying stateless metadata is answered on the session profile",
    mixed.status === 200 && typeof mixed.body.result?.protocolVersion === "string",
    `status ${mixed.status}`);
  // The remaining mixed-profile failure: server/discover with no profile
  // markers at all. Replay only server-authored read-only recovery, always
  // on this same origin.
  const ambiguous = await mcp({jsonrpc:"2.0", id:"live-recovery", method:"server/discover", params:{}}, {});
  const hint = ambiguous.body.error?.data?.connection_hint;
  const recovery = hint?.recovery_requests;
  check("server/discover without profile markers keeps executable recovery",
    ambiguous.status === 200 && hint?.reason === "profile_method_mismatch" && Array.isArray(recovery) && recovery.length === 2,
    JSON.stringify(ambiguous.body).slice(0, 200));
  check("recovery recommends a session without automatic retry",
    hint?.recommended_profile === "session" && hint?.recommended_protocol_version === SESSION_VERSION && hint?.automatic_retry === false);
  if (Array.isArray(recovery) && recovery.length === 2) {
    for (const next of recovery) {
      const expected = next.profile === "session" ? "initialize" : next.profile === "stateless" ? "server/discover" : null;
      const safe = expected !== null && next.method === "POST" && next.endpoint === "/mcp" && next.body?.method === expected;
      check(`recovery ${next.profile} is read-only`, safe);
      if (!safe) continue;
      const headers = {};
      for (const key of ["MCP-Protocol-Version", "Mcp-Method"]) {
        if (typeof next.headers?.[key] === "string") headers[key] = next.headers[key];
      }
      const connected = await mcp(next.body, headers);
      check(`recovery ${next.profile} reaches discovery`, connected.status === 200 && connected.body.result !== undefined);
      const expectedMethods = next.profile === "session" ? ["notifications/initialized", "tools/list"] : ["tools/list"];
      const followups = next.follow_up_requests;
      const validSequence = Array.isArray(followups) && followups.length === expectedMethods.length &&
        followups.every((step, index) => step.method === "POST" && step.endpoint === "/mcp" && step.body?.method === expectedMethods[index]);
      check(`recovery ${next.profile} has only the expected read-only follow-ups`, validSequence);
      if (!validSequence) continue;
      for (const step of followups) {
        const nextHeaders = {};
        for (const key of ["MCP-Protocol-Version", "Mcp-Method"]) {
          if (typeof step.headers?.[key] === "string") nextHeaders[key] = step.headers[key];
        }
        const followed = await mcp(step.body, nextHeaders);
        check(`recovery ${next.profile} ${step.body.method} succeeds`, step.body.method === "notifications/initialized"
          ? followed.status === 202 : followed.status === 200 && followed.body.result?.tools?.[0]?.name === "vizier_verify_action");
        if (next.profile === "stateless" && step.body.method === "tools/list") {
          await checkFirstToolCall("stateless", followed);
        }
      }
    }
  }
} catch (error) {
  console.log(
    `  FAIL  reaching ${ORIGIN} — ${error instanceof Error ? error.message : "unknown error"}`,
  );
  failures.push("transport");
}

if (failures.length > 0) {
  console.log(`\n${failures.length} live check(s) failed.`);
  process.exit(1);
}
console.log("\nThe deployed Worker answers on every checked surface.");
