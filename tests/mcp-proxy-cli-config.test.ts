import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ listen: vi.fn((_port: number, _host: string, callback: () => void) => callback()) }));
vi.mock("node:http", () => ({ createServer: () => ({ listen: mock.listen }) }));

const common = ["--upstream", "https://synthetic.invalid/mcp?token=fictional-url-secret",
  "--tools", "read_records", "--api-key", "fictional-integration-key"];
const originalArgv = [...process.argv];
const originalExitCode = process.exitCode;

async function start(args: string[]) {
  process.argv = ["node", "vizier-mcp-proxy", ...args];
  await import("../packages/mcp-proxy/src/cli");
}
describe("MCP proxy CLI configuration boundaries", () => {
  beforeEach(() => {
    vi.resetModules();
    mock.listen.mockClear();
    vi.stubEnv("VIZIER_PROXY_CLIENT_TOKEN", undefined);
    vi.stubEnv("VIZIER_PROXY_GRANT_FILE", undefined);
    vi.stubEnv("VIZIER_PROXY_GRANT_MODE", undefined);
    vi.stubEnv("VIZIER_PROXY_TOOL_DEFINITION_PINS", undefined);
    vi.stubEnv("VIZIER_PROXY_UPSTREAM_BEARER_TOKEN", undefined);
    process.exitCode = 0;
  });
  afterEach(() => {
    process.argv = [...originalArgv];
    process.exitCode = originalExitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it.each([false, true])("does not echo configured credentials or upstream query in startup output (env=%s)", async (fromEnv) => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    if (fromEnv) vi.stubEnv("VIZIER_PROXY_CLIENT_TOKEN", "fictional-client-token");
    await start([...common, ...(fromEnv ? [] : ["--token", "fictional-client-token"])]);
    expect(process.exitCode).toBe(0);
    expect(mock.listen).toHaveBeenCalledOnce();
    expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({
      event: "vizier.mcp_proxy.started", client_token_generated: false, upstream_origin: "https://synthetic.invalid",
    });
    expect(JSON.stringify([...out.mock.calls,...err.mock.calls])).not.toMatch(/fictional-|client_bearer_token|upstream_url/);
  });
  it("keeps generated-token bootstrap separate from structured logs", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await start(common);
    expect(mock.listen).toHaveBeenCalledOnce();
    expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({client_token_generated:true});
    expect(JSON.stringify(out.mock.calls)).not.toMatch(/client_bearer_token|fictional-|[0-9a-f]{32}/);
    expect(err).toHaveBeenCalledOnce();
    expect(err.mock.calls[0]?.[0]).toMatch(/^Generated client bearer token \(private bootstrap secret; keep this output private\): [0-9a-f]{32}$/);
  });
  it.each([false, true])("loads operator pins through CLI or environment (env=%s)", async (fromEnv) => {
    const dir = await mkdtemp(join(tmpdir(), "vizier-pins-"));
    const file = join(dir, "pins.json");
    try {
      await writeFile(file, JSON.stringify({ read_records: "a".repeat(64) }));
      const out = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      if (fromEnv) vi.stubEnv("VIZIER_PROXY_TOOL_DEFINITION_PINS", file);
      await start([...common, "--token", "fictional-client-token", "--grant-file", join(dir, "grant.jws"),
        ...(fromEnv ? [] : ["--tool-definition-pins", file])]);
      expect(mock.listen).toHaveBeenCalledOnce();
      expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({ tool_definition_pins_enabled: true });
      expect(JSON.stringify(out.mock.calls)).not.toContain(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.each([
    ["--grant-mdoe", "required"],
    ["--fictional-unknown=fictional-secret"],
    ["fictional-unexpected-positional"],
    ["--guard-policy", "/path/to/fictional-missing-secret.json"],
    ["--tool-definition-pins", "/path/to/fictional-missing-pins.json"],
  ])("refuses invalid CLI input without echoing values or binding a listener", async (...args) => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await start([...common, "--token", "fictional-client-token", ...args]);
    expect(mock.listen).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(out).not.toHaveBeenCalled();
    expect(JSON.parse(String(err.mock.calls[0]?.[0]))).toMatchObject({event:"vizier.mcp_proxy.failed",code:"INVALID_CONFIGURATION"});
    expect(JSON.stringify(err.mock.calls)).not.toContain("fictional-");
  });
});