import { describe, expect, it, vi } from "vitest";

import { handleMcpRequest } from "../src/transport/mcp";
import { STATELESS_ACCEPTED_REVISIONS } from "../src/transport/mcp-profiles";
import { handleHttpRequest } from "../src/transport/http";
import { verificationRequestSchema, verificationResponseSchema } from "../src/core/index";
import { SERVICE_VERSION } from "../src/version";

const MCP_VERSION = "2026-07-28";
const TEST_API_KEY = "test-enforcement-key";

function verificationInput(): Record<string, unknown> {
  return {
    agent: { id: "procurement-agent-01", owner: "acme-corp" },
    principal: { id: "acme-corp" },
    action: {
      type: "purchase",
      target: "supplier.example",
      parameters: { amount: 8_200, currency: "USD" },
    },
    authority: {
      allowed_actions: ["purchase"],
      constraints: { max_amount: 10_000, currency: "USD" },
    },
    context: {
      request_id: "mcp-request-01",
      timestamp: "2026-08-09T08:00:00Z",
      source: "mcp",
    },
  };
}

function requestBody(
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
        "io.modelcontextprotocol/protocolVersion": MCP_VERSION,
        "io.modelcontextprotocol/clientInfo": {
          name: "vizier-tests",
          version: "1.0.0",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
}

function mcpRequest(
  body: Record<string, unknown>,
  overrides: Record<string, string> = {},
): Request {
  const params = body.params as Record<string, unknown>;
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": MCP_VERSION,
    "Mcp-Method": String(body.method),
    Authorization: `Bearer ${TEST_API_KEY}`,
  };
  if (body.method === "tools/call" && typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }
  return new Request("https://vizier.example/mcp", {
    method: "POST",
    headers: { ...headers, ...overrides },
    body: JSON.stringify(body),
  });
}

describe("Glama connector ownership proof", () => {
  const path = "/mcp/.well-known/glama.json";

  it("serves the exact public proof without a redirect or authorization", async () => {
    const response = await handleHttpRequest(
      new Request(`https://vizier.agendamcp.dpdns.org${path}`),
      { apiKey: TEST_API_KEY },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Location")).toBeNull();
    await expect(response.json()).resolves.toEqual({
      $schema: "https://glama.ai/mcp/schemas/connector.json",
      claim: "glama_claim_TBd9gORIQ3KrapalHQnNaepdo_kYCGQx",
    });
  });

  it("does not serve the proof on other hosts or HTTP methods", async () => {
    const otherHost = await handleHttpRequest(new Request(`https://vizier.example${path}`));
    const post = await handleHttpRequest(
      new Request(`https://vizier.agendamcp.dpdns.org${path}`, { method: "POST" }),
    );
    expect(otherHost.status).toBe(404);
    expect(post.status).toBe(404);
  });

  it("keeps the canonical MCP JSON-RPC route separate", async () => {
    const request = mcpRequest(requestBody("tools/list", "glama-route-regression"));
    const response = await handleHttpRequest(
      new Request("https://vizier.agendamcp.dpdns.org/mcp", request),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: "glama-route-regression",
      result: { tools: [expect.objectContaining({ name: "vizier_verify_action" })] },
    });
  });
});

describe("MCP 2026-07-28 Streamable HTTP", () => {
  it("implements mandatory stateless server discovery", async () => {
    const response = await handleMcpRequest(
      mcpRequest(requestBody("server/discover", "discover-01")),
    );
    const body = (await response.json()) as {
      id: string;
      result: {
        resultType: string;
        supportedVersions: string[];
        capabilities: { tools: { listChanged: boolean } };
      };
    };

    expect(response.status).toBe(200);
    expect(body.id).toBe("discover-01");
    expect(body.result.resultType).toBe("complete");
    expect(body.result.supportedVersions).toEqual([...STATELESS_ACCEPTED_REVISIONS]);
    expect(body.result.capabilities.tools.listChanged).toBe(false);
  });

  it("lists one deterministic tool with JSON Schema 2020-12 input", async () => {
    const response = await handleMcpRequest(
      mcpRequest(requestBody("tools/list", "list-01")),
    );
    const body = (await response.json()) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: { $schema?: string; type?: string };
          outputSchema: { $schema?: string; type?: string; required?: string[] };
        }>;
      };
    };

    expect(body.result.tools).toHaveLength(1);
    expect(body.result.tools[0]?.name).toBe("vizier_verify_action");
    expect(body.result.tools[0]?.description).toContain("Before a purchase, deployment or other external action");
    expect(body.result.tools[0]?.description).toContain("request-bound receipt");
    expect(body.result.tools[0]?.description).toContain("not whether a downstream action completed");
    expect(body.result.tools[0]?.description).toContain("Anonymous evaluation never authorizes ALLOW");
    expect(body.result.tools[0]?.inputSchema.type).toBe("object");
    expect(body.result.tools[0]?.inputSchema.$schema).toContain("2020-12");
    expect(body.result.tools[0]?.outputSchema.type).toBe("object");
    expect(body.result.tools[0]?.outputSchema.$schema).toContain("2020-12");
    expect(body.result.tools[0]?.outputSchema.required).toContain("receipt");
  });

  it("calls the verification tool and returns structured content", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const body = requestBody("tools/call", 7, {
      name: "vizier_verify_action",
      arguments: verificationInput(),
    });
    const response = await handleMcpRequest(mcpRequest(body), {
      apiKey: TEST_API_KEY,
    });
    const result = (await response.json()) as {
      id: number;
      result: {
        resultType: string;
        isError: boolean;
        structuredContent: { decision: string; receipt: { id: string } };
      };
    };

    expect(result.id).toBe(7);
    expect(result.result.resultType).toBe("complete");
    expect(result.result.isError).toBe(false);
    expect(result.result.structuredContent.decision).toBe("ALLOW");
    expect(result.result.structuredContent.receipt.id).toMatch(/^vrf_/);
    expect(verificationResponseSchema.safeParse(result.result.structuredContent).success).toBe(true);
    expect(verificationResponseSchema.safeParse({ ...result.result.structuredContent, decision: "invented" }).success).toBe(false);
    expect(verificationResponseSchema.safeParse({ ...result.result.structuredContent, receipt: {} }).success).toBe(false);
  });

  it("returns REVIEW for an open tools/call evaluation", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const body = requestBody("tools/call", "evaluation-01", {
      name: "vizier_verify_action",
      arguments: verificationInput(),
    });
    const response = await handleMcpRequest(mcpRequest(body));

    await expect(response.json()).resolves.toMatchObject({
      result: { structuredContent: { decision: "REVIEW" } },
    });
  });

  it("answers an anonymous tools/call in evaluation mode", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const body = requestBody("tools/call", "anonymous-01", {
      name: "vizier_verify_action",
      arguments: verificationInput(),
    });
    const request = mcpRequest(body);
    request.headers.delete("Authorization");
    const response = await handleMcpRequest(request, { apiKey: TEST_API_KEY });

    expect(response.status).toBe(200);
    const parsed = (await response.json()) as {
      result: { structuredContent: { decision: string }; _meta: { evaluation_only: boolean; allow_impossible: boolean } };
    };
    expect(parsed.result.structuredContent.decision).not.toBe("ALLOW");
    expect(parsed.result._meta).toMatchObject({ evaluation_only: true, allow_impossible: true });
  });

  it("rejects an invalid enforcement credential for tools/call", async () => {
    const body = requestBody("tools/call", "auth-01", {
      name: "vizier_verify_action",
      arguments: verificationInput(),
    });
    const response = await handleMcpRequest(
      mcpRequest(body, { Authorization: "Bearer wrong-key" }),
      { apiKey: TEST_API_KEY },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32001 },
    });
  });

  it.each([
    [{ "MCP-Protocol-Version": "2025-11-25" }, -32020],
    [{ "Mcp-Method": "tools/list" }, -32020],
    [{ "Mcp-Name": "wrong_tool" }, -32020],
  ] as const)("rejects mismatched mirrored headers", async (headers, code) => {
    const body = requestBody("tools/call", "header-01", {
      name: "vizier_verify_action",
      arguments: verificationInput(),
    });
    const response = await handleMcpRequest(mcpRequest(body, headers));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
  });

  it("reports supported versions when the body and header request another version", async () => {
    const body = requestBody("server/discover", "version-01");
    const params = body.params as {
      _meta: Record<string, unknown>;
    };
    params._meta["io.modelcontextprotocol/protocolVersion"] = "2099-01-01";
    const response = await handleMcpRequest(
      mcpRequest(body, { "MCP-Protocol-Version": "2099-01-01" }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: -32022,
        data: { supported: [...STATELESS_ACCEPTED_REVISIONS], requested: "2099-01-01" },
      },
    });
  });

  it("rejects an invalid cross-origin browser request", async () => {
    const response = await handleMcpRequest(
      mcpRequest(requestBody("tools/list", "origin-01"), {
        Origin: "https://attacker.example",
      }),
    );

    expect(response.status).toBe(403);
  });

  it("uses 404 with a JSON-RPC method-not-found response", async () => {
    const response = await handleMcpRequest(
      mcpRequest(requestBody("unknown/method", "method-01")),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      id: "method-01",
      error: { code: -32601 },
    });
  });

  it("returns a non-executing capability document for GET on the MCP endpoint", async () => {
    const response = await handleHttpRequest(
      new Request("https://vizier.example/mcp"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Allow")).toBe("GET, HEAD, POST, OPTIONS");
    expect(response.headers.get("Accept-Post")).toBe("application/json");
    expect(response.headers.get("Vary")).toBe("Accept");
    await expect(response.json()).resolves.toMatchObject({
      liveness: "ok",
      supports_sse_get: false,
      invocation: { method: "POST" },
      tools: ["vizier_verify_action"],
    });

    const head = await handleHttpRequest(
      new Request("https://vizier.example/mcp", { method: "HEAD" }),
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("Vary")).toBe("Accept");
    expect(await head.text()).toBe("");
  });

  it.each([
    ["/mcp?codemode=false", "text/event-stream"],
    ["/mcp", "application/json, text/event-stream"],
    ["/mcp", "application/json, TEXT/EVENT-STREAM; q=0.5"],
  ])("declines a Streamable HTTP GET to %s with Accept %s", async (path, accept) => {
    const response = await handleHttpRequest(
      new Request(`https://vizier.example${path}`, { headers: { Accept: accept } }),
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("HEAD, POST, OPTIONS");
    expect(response.headers.get("Vary")).toBe("Accept");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("");
  });

  it.each([
    "application/json",
    "*/*",
    "application/json, text/event-stream;q=0.000",
    'application/json; example="x,text/event-stream,y"',
  ])("retains JSON discovery with Accept %s", async (accept) => {
    const response = await handleHttpRequest(
      new Request("https://vizier.example/mcp?codemode=false", { headers: { Accept: accept } }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Vary")).toBe("Accept");
    await expect(response.json()).resolves.toMatchObject({
      supports_sse_get: false,
      invocation: { method: "POST" },
    });
  });

  it("keeps well-known discovery available without treating it as an SSE endpoint", async () => {
    const response = await handleHttpRequest(
      new Request("https://vizier.example/.well-known/mcp-probing.json", {
        headers: { Accept: "application/json, text/event-stream" },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ supports_sse_get: false });
  });
});

function sessionRequest(
  body: Record<string, unknown>,
  overrides: Record<string, string> = {},
): Request {
  return new Request("https://vizier.example/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...overrides,
    },
    body: JSON.stringify(body),
  });
}

describe("MCP session profile for shipping clients", () => {
  it("answers the initialize handshake and echoes a supported revision", async () => {
    const response = await handleMcpRequest(
      sessionRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "claude-code", version: "1.0.0" },
        },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: "vizier",
          title: "Vizier",
          version: SERVICE_VERSION,
        },
        instructions: expect.stringContaining("vizier_verify_action"),
      },
    });
  });

  it("falls back to the default revision when the client asks for an unknown one", async () => {
    const response = await handleMcpRequest(
      sessionRequest({
        jsonrpc: "2.0",
        id: "init-2",
        method: "initialize",
        params: { protocolVersion: "2099-01-01", capabilities: {} },
      }),
    );

    await expect(response.json()).resolves.toMatchObject({
      result: { protocolVersion: "2025-11-25" },
    });
  });

  it("accepts the initialized notification without a JSON-RPC reply", async () => {
    const response = await handleMcpRequest(
      sessionRequest({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      }),
    );

    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
  });

  it("lists the tool without the stateless mirrored headers", async () => {
    const response = await handleMcpRequest(
      sessionRequest(
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { "MCP-Protocol-Version": "2025-06-18" },
      ),
    );

    await expect(response.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [expect.objectContaining({ name: "vizier_verify_action" })] },
    });
  });

  it("answers ping", async () => {
    const response = await handleMcpRequest(
      sessionRequest({ jsonrpc: "2.0", id: 3, method: "ping" }),
    );

    await expect(response.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });
  });

  it("calls the tool with an enforcement credential", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = await handleMcpRequest(
      sessionRequest(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "vizier_verify_action",
            arguments: verificationInput(),
          },
        },
        { Authorization: `Bearer ${TEST_API_KEY}` },
      ),
      { apiKey: TEST_API_KEY },
    );

    const body = (await response.json()) as {
      result: { isError: boolean; structuredContent: { decision: string } };
    };
    expect(response.status).toBe(200);
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.decision).toBe("ALLOW");
  });

  it("answers an anonymous call in evaluation mode instead of rejecting it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = await handleMcpRequest(
      sessionRequest({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "vizier_verify_action", arguments: verificationInput() },
      }),
      { apiKey: TEST_API_KEY },
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { structuredContent: { decision: string } };
    };
    expect(body.result.structuredContent.decision).not.toBe("ALLOW");
  });

  it("rejects a supplied credential that is wrong", async () => {
    const response = await handleMcpRequest(
      sessionRequest(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "vizier_verify_action",
            arguments: verificationInput(),
          },
        },
        { Authorization: "Bearer wrong-key" },
      ),
      { apiKey: TEST_API_KEY },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32001 },
    });
  });

  it("accepts a client that offers only application/json", async () => {
    const response = await handleMcpRequest(
      sessionRequest(
        { jsonrpc: "2.0", id: 6, method: "tools/list" },
        { Accept: "application/json" },
      ),
    );

    expect(response.status).toBe(200);
  });

  it("answers any dated header revision and reports the published revisions for a non-dated one", async () => {
    const dated = await handleMcpRequest(
      sessionRequest(
        { jsonrpc: "2.0", id: 7, method: "tools/list" },
        { "MCP-Protocol-Version": "2099-01-01" },
      ),
    );
    expect(dated.status).toBe(200);

    const response = await handleMcpRequest(
      sessionRequest(
        { jsonrpc: "2.0", id: 7, method: "tools/list" },
        { "MCP-Protocol-Version": "private-revision" },
      ),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: -32022,
        data: { supported: [MCP_VERSION, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] },
      },
    });
  });

  it("returns method-not-found without breaking the session", async () => {
    const response = await handleMcpRequest(
      sessionRequest({ jsonrpc: "2.0", id: 8, method: "resources/list" }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: 8,
      error: { code: -32601 },
    });
  });
});

it.each(['required', 'optional', 'invalid'] as const)('publishes actual grant policy in both MCP discovery profiles: %s', async (mode) => {
  const options = { apiKey: TEST_API_KEY, signedGrantModeSource: mode };
  for (const body of [requestBody('tools/list', 'policy'), {jsonrpc:'2.0',id:'policy',method:'tools/list'}]) {
    const request = 'params' in body ? mcpRequest(body) : sessionRequest(body);
    const response = await handleMcpRequest(request, options);
    const payload = await response.json() as {result:{tools:Array<{description:string;_meta:Record<string,unknown>}>}};
    const tool = payload.result.tools[0];
    if (tool === undefined) throw new Error("Missing published tool");
    expect(tool._meta['com.vizier/readiness']).toMatchObject({ signed_grant_mode: mode,
      grant_required: mode !== 'optional', credential_is_delegation: false });
    const readiness = tool._meta["com.vizier/readiness"] as { example_arguments: unknown };
    expect(verificationRequestSchema.safeParse(readiness.example_arguments).success).toBe(true);
    expect(tool.description).toContain('/docs');
    expect(tool.description).toContain('evaluation-only');
    if (mode === 'required') expect(tool.description).toContain('GRANT_REQUIRED');
    if (mode === 'invalid') expect(tool.description).toContain('GRANT_POLICY_MISCONFIGURED');
  }
  for (const body of [requestBody('server/discover', 'policy'), {jsonrpc:'2.0',id:'policy',method:'initialize'}]) {
    const response = await handleMcpRequest('params' in body ? mcpRequest(body) : sessionRequest(body), options);
    const payload = await response.json() as {result:{instructions:string}};
    expect(payload.result.instructions).toContain(`Signed grant mode: ${mode}`);
  }
});
