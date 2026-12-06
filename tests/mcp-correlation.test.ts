import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { mcpCallerCorrelation } from "../src/transport/mcp-correlation";
import { handleHttpRequest } from "../src/transport/http";
import { grantReadiness } from "../src/transport/onboarding";

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // synthetic 32-byte test key
const req = (ip = "192.0.2.2", agent = "test-agent") => new Request("https://example.test/mcp", {
  headers: { "CF-Connecting-IP": ip, "User-Agent": agent },
});
const DAY = "2026-10-30T03:00:00.000Z";
afterEach(() => vi.restoreAllMocks());

function accessEvents(calls: unknown[][]): Record<string, unknown>[] {
  return calls
    .map(([entry]) => typeof entry === "string" ? JSON.parse(entry) : entry)
    .filter(entry => entry?.event === "agenda_service_access");
}

describe("daily MCP correlation", () => {
  it("uses a keyed pseudonym scoped to UTC day and input, without fallback", async () => {
    const a = await mcpCallerCorrelation(req(), KEY, DAY);
    expect(a.correlation_status).toBe("available");
    expect(a.caller_hash).toMatch(/^[0-9a-f]{32}$/);
    expect((await mcpCallerCorrelation(req(), KEY, DAY)).caller_hash).toBe(a.caller_hash);
    expect((await mcpCallerCorrelation(req(), KEY, "2026-10-31T00:00:00.000Z")).caller_hash).not.toBe(a.caller_hash);
    expect((await mcpCallerCorrelation(req("192.0.2.3"), KEY, DAY)).caller_hash).not.toBe(a.caller_hash);
    expect(await mcpCallerCorrelation(req(), undefined, DAY)).toEqual({ caller_hash: null, correlation_status: "not_configured" });
    expect(await mcpCallerCorrelation(req(), "short", DAY)).toEqual({ caller_hash: null, correlation_status: "not_configured" });
    expect(await mcpCallerCorrelation(new Request("https://example.test/mcp"), KEY, DAY)).toEqual({ caller_hash: null, correlation_status: "no_network_address" });
  });

  it("logs known and unknown tool categories without names, arguments, keys or addresses", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const rows: Record<string, unknown>[] = [];
    for (const name of ["vizier_verify_action", "private-arbitrary-tool"]) {
      log.mockClear();
      const request = new Request("https://example.test/mcp", { method: "POST", headers: {
        "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.2", "User-Agent": "private-user-agent",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: "private-id", method: "tools/call", params: {
        name, arguments: { prompt: "private-content" },
      } }) });
      await handleHttpRequest(request, { mcpCorrelationKey: KEY });
      const events = accessEvents(log.mock.calls);
      expect(events).toHaveLength(1);
      assert(events[0]);
      rows.push(events[0]);
    }
    expect(rows[0]).toMatchObject({ mcp_tool: "vizier_verify_action", correlation_status: "available",
      mcp_argument_issues: ["missing_required", "unknown_field"] });
    expect(rows[1]).toMatchObject({ mcp_tool: "unknown", correlation_status: "available" });
    expect(rows[0]?.caller_hash).toBe(rows[1]?.caller_hash);
    const text = JSON.stringify(rows);
    for (const forbidden of ["private-", "192.0.2.2", KEY]) expect(text).not.toContain(forbidden);
  });

  it("classifies argument errors without logging any field path or value", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const example = grantReadiness({}).example_arguments;
    const request = new Request("https://example.test/mcp", { method: "POST", headers: {
      "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.2", "User-Agent": "test-agent",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: "test", method: "tools/call", params: {
      name: "vizier_verify_action", arguments: {
        ...example, agent: { id: 42 }, context: { ...example.context, source: "confidential-value" },
        "confidential-field": "do-not-log",
      },
    } }) });
    const response = await handleHttpRequest(request, { mcpCorrelationKey: KEY });
    expect(response.status).toBe(200);
    const categories = ["invalid_type", "invalid_value", "missing_required", "unknown_field"];
    expect(await response.json()).toMatchObject({ error: { code: -32602, data: { issue_categories: categories } } });
    const logRows = accessEvents(log.mock.calls);
    expect(logRows).toHaveLength(1);
    expect(logRows[0]).toMatchObject({ mcp_tool_failure: "invalid_tool_arguments", mcp_argument_issues: categories });
    expect(JSON.stringify(logRows)).not.toMatch(/confidential|do-not-log/);
  });
});
