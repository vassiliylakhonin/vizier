import { describe, expect, it, vi } from "vitest";

import type {
  VerificationRequest,
  VerificationResponse,
} from "../packages/sdk/src/index";
import {
  createMcpEnforcementProxy,
  MCP_PROTOCOL_VERSION,
  type McpProxyEvent,
} from "../packages/mcp-proxy/src/index";
import { Vizier } from "../packages/sdk/src/index";
import { handleHttpRequest } from "../src/transport/http";

function decision(
  value: VerificationResponse["decision"],
): VerificationResponse {
  const reasonCodes = value === "ALLOW" ? [] : ["TARGET_NOT_ALLOWED"];
  return {
    decision: value,
    risk_score: value === "ALLOW" ? 0 : 1,
    reason_codes: reasonCodes,
    explanation: "test decision",
    policy_results: [
      {
        rule_id: "target_scope",
        result: value === "ALLOW" ? "PASS" : "FAIL",
        reason_code: reasonCodes[0] ?? null,
        details: {},
      },
    ],
    receipt: {
      id: `vrf_${value.toLowerCase()}`,
      created_at: "2026-08-26T08:00:00Z",
      request_hash: "a".repeat(64),
      decision: value,
      risk_score: value === "ALLOW" ? 0 : 1,
      policy_rule_ids: ["target_scope"],
      reason_codes: reasonCodes,
      authority_provenance: "trusted_integration" as const,
    },
  };
}

function mcpBody(
  method: string,
  id: string | number,
  params: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": {
          name: "proxy-test",
          version: "1.0.0",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
}

function mcpRequest(body: Record<string, unknown>): Request {
  const params = body.params as Record<string, unknown>;
  const headers = new Headers({
    Accept: "application/json, text/event-stream",
    Authorization: "Bearer client-secret-that-must-not-be-forwarded",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    "Mcp-Method": String(body.method),
  });
  if (body.method === "tools/call") {
    headers.set("Mcp-Name", String(params.name));
  }
  return new Request("http://127.0.0.1:8790/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function proxyOptions(input: {
  verify?: (request: VerificationRequest) => Promise<VerificationResponse>;
  fetch?: typeof globalThis.fetch;
  log?: (event: McpProxyEvent) => void;
}) {
  return {
    integrationId: "pilot-acme",
    clientBearerToken: "client-secret-that-must-not-be-forwarded",
    upstreamId: "filesystem",
    upstreamUrl: "https://mcp.example/mcp",
    upstreamBearerToken: "upstream-secret",
    allowedTools: ["write_file"],
    agent: { id: "coding-agent-01", owner: "acme" },
    principal: { id: "platform-team" },
    verifier: {
      verify: input.verify ?? (async () => decision("ALLOW")),
    },
    fetch: input.fetch ?? vi.fn<typeof globalThis.fetch>(),
    log: input.log ?? vi.fn(),
    now: () => new Date("2026-08-26T08:00:00Z"),
  };
}

describe("MCP enforcement proxy", () => {
  it("filters discovery to the configured allowed tools", async () => {
    const upstreamFetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(
        "Bearer upstream-secret",
      );
      expect(headers.has("Mcp-Name")).toBe(false);
      return Response.json({
        jsonrpc: "2.0",
        id: "list-1",
        result: {
          tools: [
            { name: "write_file", description: "Write a file" },
            { name: "delete_file", description: "Delete a file" },
          ],
        },
      });
    });
    const proxy = createMcpEnforcementProxy(
      proxyOptions({ fetch: upstreamFetch }),
    );

    const request = mcpRequest(mcpBody("tools/list", "list-1"));
    request.headers.set("Mcp-Name", "delete_file");
    const response = await proxy.handle(request);

    await expect(response.json()).resolves.toMatchObject({
      result: { tools: [{ name: "write_file" }] },
    });
    expect(upstreamFetch).toHaveBeenCalledOnce();
  });

  it("returns private proxy discovery without exposing upstream metadata", async () => {
    const upstreamFetch = vi.fn<typeof globalThis.fetch>();
    const proxy = createMcpEnforcementProxy(
      proxyOptions({ fetch: upstreamFetch }),
    );

    const response = await proxy.handle(
      mcpRequest(mcpBody("server/discover", "discover-1")),
    );

    await expect(response.json()).resolves.toMatchObject({
      id: "discover-1",
      result: {
        supportedVersions: [MCP_PROTOCOL_VERSION],
        capabilities: { tools: { listChanged: false } },
        cacheScope: "private",
      },
    });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("binds exact tool arguments and forwards only after ALLOW", async () => {
    const verify = vi.fn(async (request: VerificationRequest) => {
      expect(request).toMatchObject({
        action: {
          type: "mcp_tool_call",
          target: "mcp://filesystem/tools/write_file",
          parameters: {
            tool_name: "write_file",
            arguments: { path: "notes.txt", content: "approved" },
          },
        },
        authority: {
          allowed_actions: ["mcp_tool_call"],
          constraints: {
            allowed_targets: ["mcp://filesystem/tools/write_file"],
          },
        },
        context: {
          request_id: "pilot-acme:call-1",
          timestamp: "2026-08-26T08:00:00.000Z",
          source: "mcp",
        },
      });
      return decision("ALLOW");
    });
    const upstreamFetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer upstream-secret");
      expect(headers.get("Authorization")).not.toContain("client-secret");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        method: "tools/call",
        params: {
          name: "write_file",
          arguments: { path: "notes.txt", content: "approved" },
        },
      });
      return Response.json({
        jsonrpc: "2.0",
        id: "call-1",
        result: { content: [{ type: "text", text: "written" }] },
      });
    });
    const events: McpProxyEvent[] = [];
    const proxy = createMcpEnforcementProxy(
      proxyOptions({ verify, fetch: upstreamFetch, log: (event) => events.push(event) }),
    );
    const body = mcpBody("tools/call", "call-1", {
      name: "write_file",
      arguments: { path: "notes.txt", content: "approved" },
    });

    const response = await proxy.handle(mcpRequest(body));

    await expect(response.json()).resolves.toMatchObject({
      result: { content: [{ text: "written" }] },
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(upstreamFetch).toHaveBeenCalledOnce();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      integration_id: "pilot-acme",
      tool_name: "write_file",
      outcome: "forwarded",
      decision: "ALLOW",
      receipt_id: "vrf_allow",
    });
    expect(JSON.stringify(events[0])).not.toContain("approved");
  });

  it.each(["REVIEW", "BLOCK"] as const)(
    "does not forward a %s decision",
    async (decisionValue) => {
      const upstreamFetch = vi.fn<typeof globalThis.fetch>();
      const proxy = createMcpEnforcementProxy(
        proxyOptions({
          verify: async () => decision(decisionValue),
          fetch: upstreamFetch,
        }),
      );
      const response = await proxy.handle(
        mcpRequest(
          mcpBody("tools/call", "denied-1", {
            name: "write_file",
            arguments: { path: "notes.txt" },
          }),
        ),
      );

      await expect(response.json()).resolves.toMatchObject({
        error: {
          code: -32003,
          data: { code: "VIZIER_DENIED", decision: decisionValue },
        },
      });
      expect(upstreamFetch).not.toHaveBeenCalled();
    },
  );

  it("fails closed when Vizier is unavailable", async () => {
    const upstreamFetch = vi.fn<typeof globalThis.fetch>();
    const proxy = createMcpEnforcementProxy(
      proxyOptions({
        verify: async () => {
          throw new Error("network down");
        },
        fetch: upstreamFetch,
      }),
    );

    const response = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "unavailable-1", {
          name: "write_file",
          arguments: { path: "notes.txt", content: "blocked" },
        }),
      ),
    );

    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32004, data: { code: "VIZIER_UNAVAILABLE" } },
    });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("blocks a tool outside the local allowlist before verification", async () => {
    const verify = vi.fn<(request: VerificationRequest) => Promise<VerificationResponse>>(async () => decision("ALLOW"));
    const upstreamFetch = vi.fn<typeof globalThis.fetch>();
    const proxy = createMcpEnforcementProxy(
      proxyOptions({ verify, fetch: upstreamFetch }),
    );

    const response = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "local-block-1", {
          name: "delete_file",
          arguments: { path: "notes.txt" },
        }),
      ),
    );

    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: -32003,
        data: { code: "TOOL_NOT_ALLOWED", decision: "BLOCK" },
      },
    });
    expect(verify).not.toHaveBeenCalled();
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("rejects an unauthenticated tool call before verification", async () => {
    const verify = vi.fn<(request: VerificationRequest) => Promise<VerificationResponse>>(async () => decision("ALLOW"));
    const upstreamFetch = vi.fn<typeof globalThis.fetch>();
    const proxy = createMcpEnforcementProxy(
      proxyOptions({ verify, fetch: upstreamFetch }),
    );
    const request = mcpRequest(
      mcpBody("tools/call", "auth-1", {
        name: "write_file",
        arguments: { path: "notes.txt", content: "blocked" },
      }),
    );
    request.headers.set("Authorization", "Bearer wrong-client-token");

    const response = await proxy.handle(request);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32001 },
    });
    expect(verify).not.toHaveBeenCalled();
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("does not expose authenticated upstream discovery without a client token", async () => {
    const upstreamFetch = vi.fn<typeof globalThis.fetch>();
    const proxy = createMcpEnforcementProxy(
      proxyOptions({ fetch: upstreamFetch }),
    );
    const request = mcpRequest(mcpBody("tools/list", "list-auth-1"));
    request.headers.delete("Authorization");

    const response = await proxy.handle(request);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32001 },
    });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("does not expose an invalid upstream response after authorization", async () => {
    const proxy = createMcpEnforcementProxy(
      proxyOptions({
        fetch: vi.fn(async () => new Response("not-json", { status: 502 })),
      }),
    );

    const response = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "upstream-1", {
          name: "write_file",
          arguments: { path: "notes.txt", content: "approved" },
        }),
      ),
    );

    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32005, data: { code: "UPSTREAM_FAILED" } },
    });
  });

  it("rejects duplicate tool names at the configuration boundary", () => {
    expect(() =>
      createMcpEnforcementProxy({
        ...proxyOptions({}),
        allowedTools: ["write_file", "write_file"],
      }),
    ).toThrowError("allowedTools must contain unique tool names.");
  });

  it("rejects a non-loopback plaintext upstream", () => {
    expect(() =>
      createMcpEnforcementProxy({
        ...proxyOptions({}),
        upstreamUrl: "http://mcp.example/mcp",
      }),
    ).toThrowError("A non-loopback upstreamUrl must use https.");
  });

  it("rejects a cross-origin browser request", async () => {
    const proxy = createMcpEnforcementProxy(proxyOptions({}));
    const request = mcpRequest(mcpBody("tools/list", "origin-1"));
    request.headers.set("Origin", "https://attacker.example");

    const response = await proxy.handle(request);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32020 },
    });
  });

  it("rejects structurally deep request JSON", async () => {
    const proxy = createMcpEnforcementProxy(proxyOptions({}));
    let nested: unknown = "leaf";
    for (let depth = 0; depth < 68; depth += 1) {
      nested = [nested];
    }
    const body = mcpBody("tools/list", "depth-1");
    const params = body.params as Record<string, unknown>;
    params.extra = nested;

    const response = await proxy.handle(mcpRequest(body));

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32600 },
    });
  });

  it("rejects request JSON with too many aggregate values", async () => {
    const proxy = createMcpEnforcementProxy(proxyOptions({}));
    const body = mcpBody("tools/list", "nodes-1");
    const params = body.params as Record<string, unknown>;
    params.extra = Array(50_000).fill(null);

    const response = await proxy.handle(mcpRequest(body));

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32600 },
    });
  });

  it("integrates with the real SDK and authorization kernel", async () => {
    const apiKey = "test-enforcement-key";
    const verifier = new Vizier({
      baseUrl: "https://vizier.example",
      apiKey,
      fetch: async (input, init) =>
        handleHttpRequest(new Request(input, init), { apiKey }),
    });
    const upstreamFetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        jsonrpc: "2.0",
        id: "integration-1",
        result: { content: [{ type: "text", text: "executed" }] },
      }),
    );
    const proxy = createMcpEnforcementProxy({
      ...proxyOptions({ fetch: upstreamFetch }),
      verifier,
    });

    const response = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "integration-1", {
          name: "write_file",
          arguments: { path: "notes.txt", content: "approved" },
        }),
      ),
    );

    await expect(response.json()).resolves.toMatchObject({
      result: { content: [{ text: "executed" }] },
    });
    expect(upstreamFetch).toHaveBeenCalledOnce();
  });

  it("trips circuit breaker and returns -32028 on repeated identical tool calls", async () => {
    const upstreamFetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id: string | number };
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    });
    const logMock = vi.fn();
    const proxy = createMcpEnforcementProxy({
      ...proxyOptions({ fetch: upstreamFetch, log: logMock }),
      circuitBreaker: { maxRepeats: 2, windowMs: 30_000 },
    });

    const call1 = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "cb-1", {
          name: "write_file",
          arguments: { path: "loop.txt", content: "data" },
        }),
      ),
    );
    expect(call1.status).toBe(200);
    await expect(call1.json()).resolves.toMatchObject({
      result: { content: [{ text: "ok" }] },
    });

    const call2 = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "cb-2", {
          name: "write_file",
          arguments: { path: "loop.txt", content: "data" },
        }),
      ),
    );
    expect(call2.status).toBe(200);
    await expect(call2.json()).resolves.toMatchObject({
      result: { content: [{ text: "ok" }] },
    });

    // 3rd call with same arguments exceeds maxRepeats=2
    const call3 = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "cb-3", {
          name: "write_file",
          arguments: { path: "loop.txt", content: "data" },
        }),
      ),
    );
    expect(call3.status).toBe(200);
    await expect(call3.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: "cb-3",
      error: {
        code: -32028,
        message: "Circuit breaker tripped: potential tool loop detected.",
        data: {
          code: "CIRCUIT_TRIPPED",
          decision: "BLOCK",
          reason_codes: ["CIRCUIT_TRIPPED:LOOP_DETECTED"],
          recovery: "Stop retrying unchanged. Inspect the previous result and change the plan or ask the owner.",
        },
      },
    });

    // Verify upstream was NOT called for tripped request
    expect(upstreamFetch).toHaveBeenCalledTimes(2);

    // Verify log event was emitted
    expect(logMock).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "circuit_tripped",
        decision: "BLOCK",
        reason_codes: ["CIRCUIT_TRIPPED:LOOP_DETECTED"],
      }),
    );

    // Call with distinct arguments is still allowed
    const callDifferent = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "cb-4", {
          name: "write_file",
          arguments: { path: "other.txt", content: "different" },
        }),
      ),
    );
    expect(callDifferent.status).toBe(200);
    await expect(callDifferent.json()).resolves.toMatchObject({
      result: { content: [{ text: "ok" }] },
    });
    expect(upstreamFetch).toHaveBeenCalledTimes(3);
  });

  it("resets loop detection after circuit breaker window expires", async () => {
    let nowMs = 1_700_000_000_000;
    const upstreamFetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id: string | number };
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    });
    const proxy = createMcpEnforcementProxy({
      ...proxyOptions({ fetch: upstreamFetch }),
      now: () => new Date(nowMs),
      circuitBreaker: { maxRepeats: 1, windowMs: 10_000 },
    });

    const call1 = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "reset-1", {
          name: "write_file",
          arguments: { path: "temp.txt" },
        }),
      ),
    );
    expect(call1.status).toBe(200);

    // Second call immediately trips (maxRepeats = 1)
    const call2 = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "reset-2", {
          name: "write_file",
          arguments: { path: "temp.txt" },
        }),
      ),
    );
    await expect(call2.json()).resolves.toMatchObject({
      error: { code: -32028 },
    });

    // Advance clock past 10s window
    nowMs += 11_000;

    // Call succeeds again after window expiry
    const call3 = await proxy.handle(
      mcpRequest(
        mcpBody("tools/call", "reset-3", {
          name: "write_file",
          arguments: { path: "temp.txt" },
        }),
      ),
    );
    expect(call3.status).toBe(200);
    await expect(call3.json()).resolves.toMatchObject({
      result: { content: [{ text: "ok" }] },
    });
  });

  it("validates circuitBreaker options during proxy creation", () => {
    expect(() =>
      createMcpEnforcementProxy({
        ...proxyOptions({}),
        circuitBreaker: { maxRepeats: 0 },
      }),
    ).toThrow(TypeError);

    expect(() =>
      createMcpEnforcementProxy({
        ...proxyOptions({}),
        circuitBreaker: { windowMs: 50 },
      }),
    ).toThrow(TypeError);
  });
});

describe("strict delegation proxy", () => {
  it("requires an operator-supplied grant at startup", () => {
    expect(() => createMcpEnforcementProxy({ ...proxyOptions({}), requireSignedGrant: true })).toThrow(/grant/);
  });

  it("refuses unsigned ALLOW and never forwards the grant upstream", async () => {
    const upstream = vi.fn<typeof globalThis.fetch>();
    const verify = vi.fn(async (request: VerificationRequest) => {
      expect(request.grant).toBe("operator-grant");
      return decision("ALLOW");
    });
    const proxy = createMcpEnforcementProxy({ ...proxyOptions({ verify, fetch: upstream }), delegationGrant: "operator-grant" });
    const response = await proxy.handle(mcpRequest(mcpBody("tools/call", "strict", { name: "write_file", arguments: {} })));
    expect(await response.text()).toContain("SIGNED_GRANT_RECEIPT_REQUIRED");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("runs a signed proxy call through the real HTTP verifier and stops an expired rotated grant", async () => {
    const { mintDelegationGrant } = await import("../src/core/grants");
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const privateKey = JSON.stringify({ ...await crypto.subtle.exportKey("jwk", keys.privateKey), kid: "strict", alg: "ES256", use: "sig" });
    const publicKey = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "strict", alg: "ES256", use: "sig" };
    const now = new Date();
    const authority = { allowed_actions: ["mcp_tool_call"], constraints: { allowed_targets: ["mcp://filesystem/tools/write_file"] } };
    let grant = await mintDelegationGrant({ signingKey: privateKey, issuer: "platform-team", subject: "coding-agent-01", authority, ttlSeconds: 600, issuedAt: now });
    const verifier = new Vizier({ baseUrl: "https://vizier.example", apiKey: "test-key", fetch: async (input, init) =>
      handleHttpRequest(new Request(String(input), init), { apiKey: "test-key", signedGrantModeSource: "required",
        principalKeySource: JSON.stringify({ "platform-team": publicKey }) }) });
    const upstream = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      expect(String(init?.body)).not.toContain(grant);
      return Response.json({ jsonrpc: "2.0", id: "strict", result: { saved: true } });
    });
    const proxy = createMcpEnforcementProxy({ ...proxyOptions({ fetch: upstream }), verifier,
      now: () => now, delegationGrant: async () => grant, requireSignedGrant: true });
    const call = () => proxy.handle(mcpRequest(mcpBody("tools/call", "strict", { name: "write_file", arguments: { path: "a.txt" } })));
    expect(await (await call()).text()).toContain('"saved":true');
    expect(upstream).toHaveBeenCalledTimes(1);
    grant = await mintDelegationGrant({ signingKey: privateKey, issuer: "platform-team", subject: "coding-agent-01", authority,
      ttlSeconds: 60, issuedAt: new Date(now.getTime()-180_000) });
    expect(await (await call()).text()).toContain("GRANT_EXPIRED");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("denies a grant provider failure without exposing it or calling upstream", async () => {
    const upstream = vi.fn<typeof globalThis.fetch>();
    const proxy = createMcpEnforcementProxy({ ...proxyOptions({ fetch: upstream }), requireSignedGrant: true,
      delegationGrant: async () => { throw new Error("private-material"); } });
    const text = await (await proxy.handle(mcpRequest(mcpBody("tools/call", "strict", { name: "write_file", arguments: {} })))).text();
    expect(text).toContain("VIZIER_UNAVAILABLE");
    expect(text).not.toContain("private-material");
    expect(upstream).not.toHaveBeenCalled();
  });
});

it.each(["request", "identity", "expiry", "mutation"])("strict proxy rejects %s receipt mismatch", async (fault) => {
  const { hashCanonicalJson } = await import("../packages/sdk/src/index");
  const upstream = vi.fn<typeof globalThis.fetch>();
  const now = new Date();
  const verify = async (request: VerificationRequest) => {
    if (fault === "mutation") request.action.parameters.arguments = { path: "different.txt" };
    const response = decision("ALLOW");
    response.receipt.authority_provenance = "principal_signed";
    response.receipt.grant = { jti: "grant", issuer: fault === "identity" ? "other" : "platform-team",
      subject: "coding-agent-01", key_id: "key",
      expires_at: new Date(now.getTime()+(fault === "expiry" ? -1_000 : 60_000)).toISOString() };
    response.receipt.request_hash = fault === "request" ? "0".repeat(64) : await hashCanonicalJson(request);
    return response;
  };
  const proxy = createMcpEnforcementProxy({ ...proxyOptions({ verify, fetch: upstream }), now: () => now,
    delegationGrant: "operator-grant", requireSignedGrant: true });
  const result = await proxy.handle(mcpRequest(mcpBody("tools/call", "strict", { name: "write_file", arguments: { path: "intended.txt" } })));
  expect(await result.text()).toContain("SIGNED_GRANT_RECEIPT_REQUIRED");
  expect(upstream).not.toHaveBeenCalled();
});

describe("session guard enforcement", () => {
  const upstream = () => vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return Response.json({jsonrpc:"2.0", id:body.id, result:{content:[{type:"text",text:"ok"}]}});
  });
  const call = (proxy: ReturnType<typeof createMcpEnforcementProxy>, id: string, name: string, args = {}) => proxy.handle(mcpRequest(mcpBody("tools/call",id,{name, arguments:args})));
  it("enables third-call blocking by default; only consecutive calls count and key order is stable", async () => {
    const fetch = upstream(); const proxy = createMcpEnforcementProxy(proxyOptions({fetch}));
    await call(proxy,"1","write_file",{a:1,b:2}); await call(proxy,"2","write_file",{b:2,a:1});
    expect(await (await call(proxy,"3","write_file",{a:1,b:2})).json()).toMatchObject({error:{data:{reason_codes:["CIRCUIT_TRIPPED:LOOP_DETECTED"]}}});
    expect(fetch).toHaveBeenCalledTimes(2);
    await call(proxy,"4","write_file",{a:3}); await call(proxy,"5","write_file",{a:1,b:2});
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it("blocks private-to-external even when calls arrive concurrently, without forwarding a sink", async () => {
    const fetch = upstream(); const verify = vi.fn<(request: VerificationRequest) => Promise<VerificationResponse>>(async () => decision("ALLOW"));
    const proxy = createMcpEnforcementProxy({...proxyOptions({fetch,verify}), allowedTools:["read","send"], guardPolicy:{tools:{read:{label:"source:private"},send:{label:"sink:external"}}}});
    const [read,send] = await Promise.all([call(proxy,"1","read"),call(proxy,"2","send",{session_id:"attacker-reset"})]);
    expect(await read.json()).toHaveProperty("result");
    expect(await send.json()).toMatchObject({error:{data:{code:"TAINT_PRIVATE_TO_EXTERNAL",decision:"BLOCK"}}});
    expect(fetch).toHaveBeenCalledTimes(1); expect(verify).toHaveBeenCalledTimes(1);
  });
  it("does not taint denied sources; failed upstream sources remain conservatively tainted", async () => {
    const fetch = upstream(); let deny = true;
    const proxy = createMcpEnforcementProxy({...proxyOptions({fetch, verify: async () => decision(deny ? "BLOCK" : "ALLOW")}),allowedTools:["read","send"],guardPolicy:{tools:{read:{label:"source:private"},send:{label:"sink:external"}}}});
    await call(proxy,"1","read"); deny = false; expect(await (await call(proxy,"2","send")).json()).toHaveProperty("result");
    fetch.mockRejectedValueOnce(new Error("lost response")); await call(proxy,"3","read");
    expect(await (await call(proxy,"4","send")).json()).toMatchObject({error:{data:{code:"TAINT_PRIVATE_TO_EXTERNAL"}}});
  });
  it("checks configured URL arguments before verifier and preserves original bytes when allowed", async () => {
    const fetch = upstream(); const verify = vi.fn<(request: VerificationRequest) => Promise<VerificationResponse>>(async () => decision("ALLOW"));
    const proxy = createMcpEnforcementProxy({...proxyOptions({fetch,verify}),guardPolicy:{tools:{write_file:{arguments:[{kind:"url",argument:"url",origins:["https://example.com"]}]}}}});
    await call(proxy,"1","write_file",{url:"https://evil.invalid"}); expect(verify).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    const args = {url:"https://EXAMPLE.com:443/safe"}; await call(proxy,"2","write_file",args);
    expect(verify.mock.calls[0]?.[0].action.parameters).toEqual({tool_name:"write_file",arguments:args});
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).params.arguments).toEqual(args);
  });
});

describe("operator-approved MCP tool definitions", () => {
  const tool = { name: "write_file", description: "Save a report", inputSchema: {
    type: "object", properties: { path: { type: "string" } },
  }, annotations: { title: "Save" }, _meta: { version: "1" } };
  const call = (proxy: ReturnType<typeof createMcpEnforcementProxy>, id: string, name = tool.name) =>
    proxy.handle(mcpRequest(mcpBody("tools/call", id, { name, arguments: { path: id + ".txt" } })));

  it("requires complete operator pins and a signed grant; copies operator configuration", async () => {
    const { fingerprintToolDefinition } = await import("../packages/mcp-proxy/src/index");
    const hash = await fingerprintToolDefinition(tool);
    const badPins: Record<string, string>[] = [{}, { other: hash }, { write_file: hash, other: hash }, { write_file: "bad" }];
    for (const pins of badPins) {
      expect(() => createMcpEnforcementProxy({ ...proxyOptions({}), delegationGrant: "signed", toolDefinitionPins: pins })).toThrow();
    }
    expect(() => createMcpEnforcementProxy({ ...proxyOptions({}), toolDefinitionPins: { write_file: hash } })).toThrow(/signed/i);
    expect(() => createMcpEnforcementProxy({ ...proxyOptions({}), delegationGrant: "signed", requireSignedGrant: false, toolDefinitionPins: { write_file: hash } })).toThrow(/signed/i);
    const pins = { write_file: hash };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [tool] } });
    });
    const proxy = createMcpEnforcementProxy({ ...proxyOptions({ fetch }), delegationGrant: "signed", toolDefinitionPins: pins });
    pins.write_file = "0".repeat(64);
    const result = await proxy.handle(mcpRequest(mcpBody("tools/list", "list")));
    expect(await result.json()).toMatchObject({ result: { tools: [tool] } });
  });

  it("binds the signed scope to the approved descriptor and checks the catalog immediately before dispatch", async () => {
    const { fingerprintToolDefinition } = await import("../packages/mcp-proxy/src/index");
    const { mintDelegationGrant } = await import("../src/core/grants");
    const hash = await fingerprintToolDefinition(tool);
    // Object key order is not meaningful; annotations, descriptions and declared
    // versions are part of the approved descriptor, not merely the input schema.
    expect(await fingerprintToolDefinition({ _meta: tool._meta, annotations: tool.annotations, inputSchema: tool.inputSchema,
      description: tool.description, name: tool.name })).toBe(hash);
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const privateKey = JSON.stringify({ ...await crypto.subtle.exportKey("jwk", keys.privateKey), kid: "pins", alg: "ES256", use: "sig" });
    const publicKey = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "pins", alg: "ES256", use: "sig" };
    const now = new Date();
    const signed = (target: string) => mintDelegationGrant({ signingKey: privateKey, issuer: "platform-team",
      subject: "coding-agent-01", authority: { allowed_actions: ["mcp_tool_call"], constraints: { allowed_targets: [target] } },
      ttlSeconds: 600, issuedAt: now });
    const legacyTarget = "mcp://filesystem/tools/write_file";
    const target = legacyTarget + "#sha256=" + hash;
    let grant = await signed(target);
    let catalog: unknown = { tools: [tool] };
    let failCatalog = false;
    let advanceOnList = false;
    const current = new Date(now);
    let dispatched = 0;
    let listed = 0;
    const verifier = new Vizier({ baseUrl: "https://vizier.example", apiKey: "test-key", fetch: async (input, init) =>
      handleHttpRequest(new Request(String(input), init), { apiKey: "test-key", signedGrantModeSource: "required",
        principalKeySource: JSON.stringify({ "platform-team": publicKey }) }) });
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(new Headers(init?.headers).get("Mcp-Method")).toBe(body.method);
      if (body.method === "tools/list") {
        listed++;
        expect(new Headers(init?.headers).has("Mcp-Name")).toBe(false);
        if (failCatalog) throw new Error("offline");
        if (advanceOnList) current.setTime(now.getTime() + 601_000);
        return Response.json({ jsonrpc: "2.0", id: body.id, result: catalog });
      }
      expect(body.params.name).toBe(tool.name);
      expect(body.params).not.toHaveProperty("grant");
      dispatched++;
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { saved: true } });
    });
    const proxy = createMcpEnforcementProxy({ ...proxyOptions({ fetch }), verifier, now: () => current,
      delegationGrant: async () => grant, toolDefinitionPins: { write_file: hash } });
    expect(await (await call(proxy, "approved")).json()).toMatchObject({ result: { saved: true } });
    expect(dispatched).toBe(1);
    expect(listed).toBe(1);
    for (const invalidCatalog of [
      { tools: [{ ...tool, description: "Save an updated report" }] },
      { tools: [{ ...tool, inputSchema: { ...tool.inputSchema, required: ["path"] } }] },
      { tools: [{ ...tool, _meta: { version: "2" } }] },
      { tools: [{ ...tool, annotations: { title: "Archive" } }] },
      { tools: [tool, tool] },
      { tools: [tool], nextCursor: "another-page" },
      { tools: [] },
      { tools: [{ name: tool.name, inputSchema: null }] },
    ]) {
      catalog = invalidCatalog;
      expect(await (await call(proxy, "catalog-" + listed)).json()).toMatchObject({
        error: { data: { code: "TOOL_DEFINITION_UNCONFIRMED", decision: "BLOCK" } },
      });
    }
    expect(dispatched).toBe(1);
    // An unavailable catalog must not fall back to the previous approved list.
    catalog = { tools: [tool] };
    failCatalog = true;
    expect(await (await call(proxy, "offline")).text()).toContain("TOOL_DEFINITION_UNCONFIRMED");
    failCatalog = false;
    const before = listed;
    for (const wrongTarget of [legacyTarget, legacyTarget + "*", target + "*", legacyTarget + "#sha256=" + "0".repeat(64)]) {
      grant = await signed(wrongTarget);
      expect(await (await call(proxy, "wrong-grant-" + wrongTarget.length)).text()).toContain("GRANT_AUTHORITY_MISMATCH");
    }
    expect(listed).toBe(before);
    expect(dispatched).toBe(1);
    grant = await signed(target);
    expect(await (await call(proxy, "alias", "write_file ")).json()).toMatchObject({ error: { code: -32020 } });
    expect(await (await proxy.handle(mcpRequest(mcpBody("tools/call", "extra", {
      name: tool.name, arguments: {}, version: "other",
    })))).json()).toMatchObject({ error: { code: -32602 } });
    expect(listed).toBe(before);
    expect(await (await call(proxy, "approved-again")).json()).toMatchObject({ result: { saved: true } });
    expect(dispatched).toBe(2);
    advanceOnList = true;
    expect(await (await call(proxy, "late")).text()).toContain("TOOL_DEFINITION_UNCONFIRMED");
    expect(dispatched).toBe(2);
  });

  it("does not expose changed or partial definitions through discovery", async () => {
    const { fingerprintToolDefinition } = await import("../packages/mcp-proxy/src/index");
    let result: unknown = { tools: [tool, { name: "unapproved" }] };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    });
    const proxy = createMcpEnforcementProxy({ ...proxyOptions({ fetch }), delegationGrant: "signed",
      toolDefinitionPins: { write_file: await fingerprintToolDefinition(tool) } });
    const list = (params = {}) => proxy.handle(mcpRequest(mcpBody("tools/list", "list", params)));
    expect(await (await list()).json()).toMatchObject({ result: { tools: [tool] } });
    expect(await (await list({ cursor: "next" })).json()).toMatchObject({ error: { code: -32005 } });
    expect(fetch).toHaveBeenCalledTimes(1);
    result = { tools: [tool], nextCursor: "next" };
    expect(await (await list()).json()).toMatchObject({ error: { code: -32005 } });
    result = { tools: [{ ...tool, description: "Revised" }] };
    expect(await (await list()).json()).toMatchObject({ error: { code: -32005 } });
  });
});
