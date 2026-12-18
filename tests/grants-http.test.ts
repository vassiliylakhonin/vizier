import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { handleHttpRequest } from "../src/transport/http";
import { Vizier, type VerificationRequest } from "../packages/sdk/src/index";

const run = promisify(execFile);
const TEST_API_KEY = "test-enforcement-key";

interface MintedPrincipal {
  readonly keyPath: string;
  readonly publicJwk: Record<string, unknown>;
}

let workdir: string;
let principal: MintedPrincipal;

beforeAll(async () => {
  workdir = await mkdtemp(join(tmpdir(), "vizier-grants-"));
  const keyPath = join(workdir, "principal.jwk.json");
  const { stdout } = await run("node", [
    "scripts/mint-grant.mjs",
    "keygen",
    "--kid",
    "acme-2026-09",
    "--out",
    keyPath,
  ]);
  const registered = JSON.parse(stdout) as Record<string, Record<string, unknown>>;
  principal = { keyPath, publicJwk: registered["<principal-id>"]! };
}, 30_000);

afterAll(async () => {
  await rm(workdir, { recursive: true, force: true });
});

/** Mint through the operator CLI, not the library, so drift between them fails here. */
async function mintViaCli(claims: Record<string, unknown>, ttl = 3_600): Promise<string> {
  const claimsPath = join(workdir, `grant-${crypto.randomUUID()}.json`);
  await writeFile(claimsPath, JSON.stringify(claims));
  const { stdout } = await run("node", [
    "scripts/mint-grant.mjs",
    "sign",
    "--key",
    principal.keyPath,
    "--grant",
    claimsPath,
    "--ttl",
    String(ttl),
  ]);
  return stdout.trim();
}

const AUTHORITY = {
  allowed_actions: ["purchase"],
  constraints: { max_amount: 10_000, currency: "USD" },
};

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent: { id: "procurement-agent-01", owner: "acme-corp" },
    principal: { id: "acme-corp" },
    action: {
      type: "purchase",
      target: "supplier.example",
      parameters: { amount: 8_200, currency: "USD" },
    },
    authority: AUTHORITY,
    context: { request_id: "grant-http-01", timestamp: null, source: "rest" },
    ...overrides,
  };
}

async function verify(
  payload: unknown,
  principalKeySource?: string,
): Promise<Response> {
  return handleHttpRequest(
    new Request("https://vizier.example/v1/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_API_KEY}`,
      },
      body: JSON.stringify(payload),
    }),
    {
      apiKey: TEST_API_KEY,
      ...(principalKeySource === undefined ? {} : { principalKeySource }),
    },
  );
}

describe("delegation grants over HTTP", () => {
  it("authorizes a vendor agent using its distinct client’s signed scope", async () => {
    const grant = await mintViaCli({ iss: "acme-corp", sub: "procurement-agent-01", authority: AUTHORITY });
    const client = new Vizier({
      baseUrl: "https://vizier.example", apiKey: TEST_API_KEY,
      fetch: async (url, init) => handleHttpRequest(new Request(url, init), {
        apiKey: TEST_API_KEY,
        principalKeySource: JSON.stringify({ "acme-corp": principal.publicJwk }),
        signedGrantModeSource: "required",
      }),
    });
    const request = body({ grant, agent: { id: "procurement-agent-01", owner: "synthetic-vendor" } }) as unknown as VerificationRequest;
    const result = await client.authorize(request);
    expect(result.decision).toBe("ALLOW");
    expect(result.receipt.authority_provenance).toBe("principal_signed");
    await expect(client.authorize({
      ...request,
      action: { ...request.action, parameters: { amount: 10_001, currency: "USD" } },
    })).rejects.toThrow("Authorization was not established");
  });

  it("accepts a grant minted by the operator CLI", async () => {
    const registry = JSON.stringify({ "acme-corp": principal.publicJwk });
    const grant = await mintViaCli({
      iss: "acme-corp",
      sub: "procurement-agent-01",
      authority: AUTHORITY,
    });

    const response = await verify(body({ grant }), registry);
    const payload = (await response.json()) as {
      decision: string;
      receipt: { authority_provenance: string; grant?: { issuer: string } };
    };

    expect(response.status).toBe(200);
    expect(payload.decision).toBe("ALLOW");
    expect(payload.receipt.authority_provenance).toBe("principal_signed");
    expect(payload.receipt.grant?.issuer).toBe("acme-corp");
  }, 30_000);

  it("blocks a CLI-minted grant carried beside a widened authority", async () => {
    const registry = JSON.stringify({ "acme-corp": principal.publicJwk });
    const grant = await mintViaCli({
      iss: "acme-corp",
      sub: "procurement-agent-01",
      authority: AUTHORITY,
    });

    const response = await verify(
      body({
        grant,
        authority: {
          allowed_actions: ["purchase"],
          constraints: { max_amount: 5_000_000, currency: "USD" },
        },
        action: {
          type: "purchase",
          target: "supplier.example",
          parameters: { amount: 4_000_000, currency: "USD" },
        },
      }),
      registry,
    );
    const payload = (await response.json()) as {
      decision: string;
      reason_codes: string[];
    };

    expect(payload.decision).toBe("BLOCK");
    expect(payload.reason_codes).toContain("GRANT_AUTHORITY_MISMATCH");
  }, 30_000);

  it("blocks a grant when the key registry is unparseable, and keeps serving requests without one", async () => {
    const grant = await mintViaCli({
      iss: "acme-corp",
      sub: "procurement-agent-01",
      authority: AUTHORITY,
    });

    const withGrant = (await (await verify(body({ grant }), "{not json")).json()) as {
      decision: string;
      reason_codes: string[];
    };
    expect(withGrant.decision).toBe("BLOCK");
    expect(withGrant.reason_codes).toContain("GRANT_PRINCIPAL_UNKNOWN");

    const withoutGrant = (await (await verify(body(), "{not json")).json()) as {
      decision: string;
    };
    expect(withoutGrant.decision).toBe("ALLOW");
  }, 30_000);

  it("rejects an oversized grant at the schema boundary", async () => {
    const response = await verify(body({ grant: "a".repeat(8_193) }));
    expect(response.status).toBe(422);
  });

  it("reports delegation configuration on the docs endpoint", async () => {
    const response = await handleHttpRequest(
      new Request("https://vizier.example/docs"),
      {
        apiKey: TEST_API_KEY,
        principalKeySource: JSON.stringify({ "acme-corp": principal.publicJwk }),
      },
    );
    const payload = (await response.json()) as {
      delegation: {
        registered_principals: number;
        principal_keys_valid: boolean;
        grant_field: string;
      };
    };

    expect(payload.delegation.registered_principals).toBe(1);
    expect(payload.delegation.principal_keys_valid).toBe(true);
    expect(payload.delegation.grant_field).toBe("grant");
  });
});

describe("required delegation transport policy", () => {
  it.each(["required", "requird", ""])("server mode %s cannot be disabled by request fields", async (mode) => {
    const request = new Request("https://vizier.example/v1/verify", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TEST_API_KEY}` },
      body: JSON.stringify(body()),
    });
    const response = await handleHttpRequest(request, { apiKey: TEST_API_KEY, signedGrantModeSource: mode });
    const result = await response.json() as { decision: string; reason_codes: string[] };
    expect(result.decision).toBe("BLOCK");
    expect(result.reason_codes).toContain(mode === "required" ? "GRANT_REQUIRED" : "GRANT_POLICY_MISCONFIGURED");
  });

  it("blocks missing grants through both MCP protocol profiles", async () => {
    for (const version of ["2026-07-28", "2025-06-18"]) {
      const modern = version === "2026-07-28";
      const response = await handleHttpRequest(new Request("https://vizier.example/mcp", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${TEST_API_KEY}`, "MCP-Protocol-Version": version, "Mcp-Method": "tools/call", "Mcp-Name": "vizier_verify_action" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "strict", method: "tools/call", params: {
          name: "vizier_verify_action", arguments: body(), ...(modern ? { _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
          } } : {}),
        } }),
      }), { apiKey: TEST_API_KEY, signedGrantModeSource: "required" });
      const text = await response.text();
      expect(text).toContain("GRANT_REQUIRED");
      expect(text).toContain("BLOCK");
    }
  });

  it("blocks the A2A verification route without a grant", async () => {
    const response = await handleHttpRequest(new Request("https://vizier.example/a2a", {
      method: "POST", headers: { "Content-Type": "application/json", "A2A-Version": "1.0", Authorization: `Bearer ${TEST_API_KEY}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: "strict", method: "SendMessage", params: { message: {
        messageId: "strict-message", role: "ROLE_USER", parts: [{ data: body(), mediaType: "application/json" }],
      } } }),
    }), { apiKey: TEST_API_KEY, signedGrantModeSource: "required" });
    expect(await response.text()).toContain("GRANT_REQUIRED");
  });

  it("publishes the actual server mode in docs", async () => {
    const response = await handleHttpRequest(new Request("https://vizier.example/docs"), { signedGrantModeSource: "required" });
    const result = await response.json() as { delegation: { mode: string; grant_required: boolean } };
    expect(result.delegation).toMatchObject({ mode: "required", grant_required: true });
  });
});
