import { describe, expect, it, vi } from "vitest";

import { createAgentCard, handleA2aRequest, VIZIER_CATALOG_EXAMPLE } from "../src/transport/a2a";
import { handleHttpRequest } from "../src/transport/http";
import { SERVICE_VERSION } from "../src/version";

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
      request_id: "a2a-request-01",
      timestamp: "2026-08-09T08:00:00Z",
      source: "a2a",
    },
  };
}

function rpcRequest(
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request("https://vizier.example/a2a", {
    method: "POST",
    headers: {
      "A2A-Version": "1.0",
      Authorization: `Bearer ${TEST_API_KEY}`,
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function anonymousRpcRequest(body: unknown): Request {
  return new Request("https://vizier.example/a2a", {
    method: "POST",
    headers: {
      "A2A-Version": "1.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function validEnvelope(id: string | number = "rpc-01"): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "SendMessage",
    params: {
      message: {
        messageId: "message-01",
        role: "ROLE_USER",
        parts: [{ data: verificationInput(), mediaType: "application/json" }],
      },
    },
  };
}

it("runs the catalog example with no authority even when the caller has an enforcement credential", async () => {
  const make = (text: string) => ({
    jsonrpc: "2.0", id: "demo", method: "SendMessage",
    params: { message: { messageId: "demo", role: "ROLE_USER", parts: [{text}] } },
  });
  for (const request of [anonymousRpcRequest(make(VIZIER_CATALOG_EXAMPLE)), rpcRequest(make(VIZIER_CATALOG_EXAMPLE))]) {
    const response = await handleA2aRequest(request, {apiKey: TEST_API_KEY});
    const {result: {task}} = (await response.json()) as {result:{task:unknown}};
    expect(task).toMatchObject({
      metadata: {synthetic_example: true, authorization_granted: false},
      artifacts: [{parts: [{data: {decision: "BLOCK", reason_codes: expect.arrayContaining(["GRANT_REQUIRED"])}}]}],
    });
  }
  const ordinary = await handleA2aRequest(anonymousRpcRequest(make("Evaluate an actual purchase.")));
  expect(await ordinary.json()).toMatchObject({result:{message:{metadata:{guidance:true}}}});
});

describe("A2A Agent Card", () => {
  it("uses the v1.0 Agent Card shape and current discovery route", async () => {
    const card = createAgentCard("https://vizier.example");
    const response = await handleHttpRequest(
      new Request("https://vizier.example/.well-known/agent-card.json"),
    );
    const body = (await response.json()) as typeof card;

    expect(response.status).toBe(200);
    expect(body).toEqual(card);
    expect(body.description).toContain("your authenticated integration enforces the result");
    expect(body).toMatchObject({
      name: "Vizier",
      version: SERVICE_VERSION,
      provider: {
        organization: "Vassiliy Lakhonin",
        url: "https://github.com/vassiliylakhonin",
      },
      supportedInterfaces: [
        {
          url: "https://vizier.example/a2a",
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
        },
      ],
      capabilities: {
        streaming: false,
        pushNotifications: false,
        extendedAgentCard: false,
      },
      securitySchemes: {
        bearerAuth: {
          httpAuthSecurityScheme: { scheme: "Bearer" },
        },
      },
      securityRequirements: [{ schemes: {} }, { schemes: { bearerAuth: { list: [] } } }],
    });
    const skills = body.skills as Array<{ id: string; name: string; tags: string[] }>;
    expect(skills.map((skill) => skill.id)).toEqual([
      "verify_agent_action",
      "evaluate_delegated_authority",
      "generate_verification_receipt",
      "activate_action_covenant",
      "authorize_covenant_action",
      "record_action_outcome",
    ]);
    expect(skills.find((skill) => skill.id === "generate_verification_receipt")).toMatchObject({
      name: "Generate Authorization Decision Record",
      tags: expect.arrayContaining(["authorization", "policy-decision", "audit-record"]),
    });
  });

  // A2A v1 AgentCard and AgentProvider define closed field sets, and
  // SecurityRequirement carries exactly one `schemes` map. An independent
  // conformance scan on 2026-08-23 rejected this card for writing the bare
  // `{ bearerAuth: [] }` form instead.
  it("carries no field the A2A v1 schema does not define", async () => {
    const a2aCardFields = new Set([
      "name",
      "description",
      "supportedInterfaces",
      "provider",
      "version",
      "documentationUrl",
      "capabilities",
      "securitySchemes",
      "securityRequirements",
      "defaultInputModes",
      "defaultOutputModes",
      "skills",
      "signatures",
      "iconUrl",
    ]);
    const card = createAgentCard("https://vizier.example") as Record<string, unknown>;

    expect(Object.keys(card).filter((key) => !a2aCardFields.has(key))).toEqual([]);
    expect(Object.keys((card.provider ?? {}) as object).sort()).toEqual(["organization", "url"]);
    for (const requirement of card.securityRequirements as Record<string, unknown>[]) {
      expect(Object.keys(requirement).every((key) => key === "schemes")).toBe(true);
    }
  });

  it("publishes an empty JWKS when signing is not configured", async () => {
    const response = await handleHttpRequest(
      new Request("https://vizier.example/.well-known/jwks.json"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
    await expect(response.json()).resolves.toEqual({ keys: [] });
  });
});

describe("A2A JSON-RPC binding", () => {
  it("echoes the request id and returns a completed task artifact", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = await handleA2aRequest(rpcRequest(validEnvelope(42)), {
      apiKey: TEST_API_KEY,
    });
    const body = (await response.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        task: {
          status: { state: string };
          artifacts: Array<{ parts: Array<{ data: { decision: string } }> }>;
        };
      };
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(42);
    expect(body.result.task.status.state).toBe("TASK_STATE_COMPLETED");
    expect(body.result.task.artifacts[0]?.parts[0]?.data.decision).toBe("ALLOW");
  });

  it("returns REVIEW when no enforcement key is configured", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = await handleA2aRequest(rpcRequest(validEnvelope()));
    const body = (await response.json()) as {
      result: { task: { artifacts: Array<{ parts: Array<{ data: { decision: string } }> }> } };
    };

    expect(body.result.task.artifacts[0]?.parts[0]?.data.decision).toBe("REVIEW");
  });

  it("allows anonymous A2A evaluation when enforcement is configured", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = await handleA2aRequest(anonymousRpcRequest(validEnvelope()), {
      apiKey: TEST_API_KEY,
    });
    const body = (await response.json()) as {
      result: { task: { metadata: { evaluation_only: boolean; allow_impossible: boolean }; artifacts: Array<{ parts: Array<{ data: { decision: string } }> }> } };
    };

    expect(response.status).toBe(200);
    expect(body.result.task.metadata).toMatchObject({ evaluation_only: true, allow_impossible: true });
    expect(body.result.task.artifacts[0]?.parts[0]?.data.decision).toBe("REVIEW");
  });

  it("returns JSON-RPC errors to anonymous conformance probes", async () => {
    const response = await handleA2aRequest(
      anonymousRpcRequest({
        jsonrpc: "2.0",
        id: "probe-01",
        method: "SendMessage",
        params: {},
      }),
      { apiKey: TEST_API_KEY },
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      jsonrpc: string;
      id: string;
      error: { code: number; message: string; data: { required_fields: string[] } };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe("probe-01");
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toBe("Invalid parameters");
    expect(body.error.data.required_fields.length).toBeGreaterThan(0);
  });

  it("rejects an invalid enforcement credential", async () => {
    const response = await handleA2aRequest(
      rpcRequest(validEnvelope(), { Authorization: "Bearer wrong-key" }),
      { apiKey: TEST_API_KEY },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32001 },
    });
  });

  it("rejects a malformed authorization header instead of treating it as anonymous", async () => {
    const response = await handleA2aRequest(
      rpcRequest(validEnvelope(), { Authorization: "Basic invalid" }),
      { apiKey: TEST_API_KEY },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32001 },
    });
  });

  it("returns the standard method-not-found error and echoes the id", async () => {
    const envelope = { ...validEnvelope("unknown-01"), method: "UnknownMethod" };
    const response = await handleA2aRequest(rpcRequest(envelope));

    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: "unknown-01",
      error: { code: -32601, message: "Method not found" },
    });
  });

  it.each([
    ["{broken", -32700],
    [{ jsonrpc: "1.0", id: 1, method: "SendMessage" }, -32600],
  ] as const)("returns a valid JSON-RPC error for malformed input", async (input, code) => {
    const response = await handleA2aRequest(rpcRequest(input));
    const body = (await response.json()) as {
      jsonrpc: string;
      id: null;
      error: { code: number };
    };

    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBeNull();
    expect(body.error.code).toBe(code);
  });

  // Сообщение с одним текстом — это и проба каталога, и первый заход
  // человека. Раньше на него приходил -32602: запрос сформирован верно, а
  // ответ шёл транспортной ошибкой, которую A2A-клиент не показывает как
  // реплику. Теперь то же руководство приходит обычным Message, с тем же id.
  it("answers a message without verification data with guidance, echoing the id", async () => {
    const envelope = validEnvelope("params-01");
    envelope.params = {
      message: {
        messageId: "message-01",
        role: "ROLE_USER",
        parts: [{ text: "Please verify this." }],
      },
    };
    const response = await handleA2aRequest(rpcRequest(envelope));
    const body = (await response.json()) as {
      id: string;
      error?: unknown;
      result?: { message?: { role?: string } };
    };

    expect(body.id).toBe("params-01");
    expect(body.error).toBeUndefined();
    expect(body.result?.message?.role).toBe("ROLE_AGENT");
  });

  it("rejects an explicitly unsupported protocol version", async () => {
    const unsupported = await handleA2aRequest(
      rpcRequest(validEnvelope(), { "A2A-Version": "0.3" }),
    );

    await expect(unsupported.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32009 },
    });
  });

  // Заголовок необязательный, и почти никто его не шлёт. Пока умолчанием была
  // строка "0.3", каждый такой вызов отвергался как неподдерживаемая версия —
  // на этом эндпоинт был закрыт для всех обычных клиентов и провалил проверку
  // C020 у внешнего сканера 2026-08-23.
  it("treats an omitted protocol version as the current one", async () => {
    const omitted = await handleA2aRequest(
      new Request("https://vizier.example/a2a", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(validEnvelope()),
      }),
      { apiKey: TEST_API_KEY },
    );
    const body = (await omitted.json()) as { error?: unknown; result?: unknown };

    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
  });

  it("accepts message/send, the JSON-RPC name its own card advertises", async () => {
    const response = await handleA2aRequest(
      rpcRequest({ ...validEnvelope("alias-01"), method: "message/send" }),
      { apiKey: TEST_API_KEY },
    );
    const body = (await response.json()) as { error?: unknown; result?: unknown };

    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
  });

  it("accepts the JSON-RPC spelling of role and a kind-tagged part", async () => {
    const envelope = validEnvelope("spelling-01") as {
      params: { message: { role: string; parts: unknown[] } };
    };
    envelope.params.message.role = "user";
    envelope.params.message.parts = [
      { kind: "data", data: verificationInput(), mediaType: "application/json" },
    ];

    const response = await handleA2aRequest(rpcRequest(envelope), {
      apiKey: TEST_API_KEY,
    });
    const body = (await response.json()) as { error?: unknown; result?: unknown };

    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
  });

  it("rejects non-JSON content with the A2A content-type error", async () => {
    const response = await handleA2aRequest(
      rpcRequest(validEnvelope(), { "Content-Type": "text/plain" }),
    );

    await expect(response.json()).resolves.toMatchObject({
      error: { code: -32005 },
    });
  });
  // Measured 2026-08-18 on the deployed Worker: a plain-language probe got
  // `-32602 A JSON data Part is required.` with no field list, no example and
  // no address, and POSTing to the base URL 404'd while every sibling Worker
  // answered there. Both halves are asserted here, including that the example
  // shipped inside the refusal is one this endpoint accepts.
  it("tells a refused caller what to send, and accepts the example it hands out", async () => {
    const refused = await handleA2aRequest(
      rpcRequest({
        jsonrpc: "2.0",
        id: "guidance-01",
        method: "SendMessage",
        params: {
          message: {
            messageId: "message-guidance-01",
            role: "ROLE_USER",
            parts: [{ text: "hi" }],
          },
        },
      }),
      { apiKey: TEST_API_KEY },
    );

    type Guidance = {
      required_fields: string[];
      contact: string;
      other_routes: Record<string, string>;
      example_request: { params: unknown };
    };
    const body = (await refused.json()) as {
      error?: unknown;
      result: { message: { parts: { data?: Guidance }[] } };
    };
    expect(body.error).toBeUndefined();
    const guidance = body.result.message.parts.find((part) => part.data)?.data;
    expect(guidance).toBeDefined();
    expect(guidance!.required_fields.length).toBeGreaterThan(0);
    expect(guidance!.contact).toContain("@");
    expect(guidance!.other_routes.field_reference).toBe("GET /docs");

    // The example is not decoration: replay it and the same endpoint answers.
    const replayed = await handleA2aRequest(
      rpcRequest(guidance!.example_request),
      { apiKey: TEST_API_KEY },
    );
    const decided = (await replayed.json()) as {
      result?: { task?: { status?: { state?: string } } };
      error?: unknown;
    };
    expect(decided.error).toBeUndefined();
    expect(JSON.stringify(decided.result)).toContain("ALLOW");
  });

  it("answers SendMessage on the base URL and on /message/send, not only /a2a", async () => {
    for (const path of ["/", "/message/send", "/a2a"]) {
      const response = await handleHttpRequest(
        new Request(`https://vizier.example${path}`, {
          method: "POST",
          headers: {
            "A2A-Version": "1.0",
            Authorization: `Bearer ${TEST_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(validEnvelope(`base-${path}`)),
        }),
        { apiKey: TEST_API_KEY },
      );
      expect(response.status, `POST ${path}`).toBe(200);
      const body = (await response.json()) as { error?: unknown; result?: unknown };
      expect(body.error, `POST ${path}`).toBeUndefined();
      expect(body.result, `POST ${path}`).toBeDefined();
    }
  });
});

describe("A2A card intake and authority boundary", () => {
  it("publishes an executable example while distinguishing anonymous evaluation", async () => {
    const card = createAgentCard("https://vizier.example");
    const capabilities = card.capabilities as {
      extensions: Array<{ params: Record<string, string> }>;
    };
    const extension = capabilities.extensions[0]!.params;
    expect(card.description as string).toContain("No LLM decides");
    expect(extension.evaluation_boundary).toContain("never ALLOW");
    expect(extension.a2a_example_expected_anonymous_result).toContain("Never ALLOW");
    expect(extension.a2a_missing_grant_demo_text).toBe(VIZIER_CATALOG_EXAMPLE);
    const required = await handleA2aRequest(
      anonymousRpcRequest(extension.a2a_send_message_example),
      { apiKey: TEST_API_KEY, signedGrantModeSource: "required" },
    );
    expect(await required.json()).toMatchObject({
      result: { task: { artifacts: [{ parts: [{ data: {
        decision: "BLOCK", reason_codes: expect.arrayContaining(["GRANT_REQUIRED"]),
      } }] }] } },
    });
    const response = await handleA2aRequest(anonymousRpcRequest(extension.a2a_send_message_example));
    const body = (await response.json()) as {
      result?: {
        task?: {
          status?: { state?: string };
          artifacts?: Array<{ parts: Array<{ data: { decision: string } }> }>;
        };
        status?: { state?: string };
      };
    };
    expect(body.result?.task?.status?.state ?? body.result?.status?.state).toBe("TASK_STATE_COMPLETED");
    expect(body.result?.task?.artifacts?.[0]?.parts[0]?.data.decision).toBe("REVIEW");
    const icon = await handleHttpRequest(new Request(card.iconUrl as string));
    expect(icon.status).toBe(200);
    expect(icon.headers.get("Content-Type")).toContain("image/svg+xml");
  });
});

