import { describe, expect, it } from "vitest";
import { handleHttpRequest } from "../src/transport/http";

const origin = "https://vizier.agendamcp.dpdns.org";
const config = { signedGrantModeSource: "required" };
const get = (path: string, accept = "text/html") => handleHttpRequest(new Request(origin + path, { headers: { accept } }), config);

async function html(path: string) {
  const r = await get(path);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/html");
  return r.text();
}
async function json(path: string) {
  const r = await get(path, "application/json");
  expect(r.status).toBe(200);
  return r.json() as Promise<Record<string, unknown>>;
}

describe("five visitor paths (read-only local rendering)", () => {
  it("visitor 1/5: buyer can reach the exact assisted deployment offer and private scoped fit check", async () => {
    const page = await html("/playground");
    const release = page.match(/<section[^>]+id="guard-one-release"[\s\S]*?<\/section>/)?.[0];
    expect(release).toBeDefined();
    expect(release).toContain("docs/INTEGRATION_OFFER.md");
    expect(release).toContain("mailto:vassiliy.lakhonin@gmail.com?subject=Vizier%20integration%20fit%20check");
    expect(release).toContain("scope and fee are agreed before work");
    expect(release).not.toContain("#mcp-a2a-review");
  });
  it("visitor 2/5: developer can find MCP, a complete input and the no-grant outcome", async () => {
    const page = await html("/playground");
    expect(page).toContain('id="connect-mcp"');
    expect(page).toContain('id="first-mcp-command"');
    expect(page).toContain("vizier_verify_action");
    expect(page).toContain("Expected: BLOCK with GRANT_REQUIRED");
    expect(page).toContain("No API key or install needed. Nothing is executed.");
  });
  it("visitor 3/5: researcher has direct citation, pinned archived replay and synthetic-only boundary", async () => {
    const page = await html("/playground");
    expect(page).toContain("https://doi.org/10.5281/zenodo.25662451");
    expect(page).toContain("https://doi.org/10.5281/zenodo.25737516");
    expect(page).toContain("examples/authorization-to-effect-evidence/README.md");
    expect(page).toContain("not a production audit");
  });
  it("visitor 4/5: agent finds the exact public MCP and A2A endpoints and no anonymous authorization", async () => {
    const [manifest, card, guide] = await Promise.all([
      json("/.well-known/mcp.json"),
      json("/.well-known/agent-card.json"),
      json("/.well-known/mcp-probing.json")
    ]);
    expect(manifest.version).toBe(card.version);
    expect(JSON.stringify(manifest.remotes)).toContain(origin + "/mcp");
    expect(JSON.stringify(card.supportedInterfaces)).toContain(origin + "/a2a");
    expect(JSON.stringify(card)).toContain("Anonymous evaluation cannot return ALLOW");
    expect(guide.endpoint).toBe(origin+"/mcp");
  });
  it("visitor 5/5: recruiter can directly reach named author and professional work without Github detour", async () => {
    const page = await html("/playground");
    expect(page).toContain("Vassiliy Lakhonin");
    expect(page).toContain("https://agendamcp.dpdns.org/selected-work");
    expect(page).toContain("https://agendamcp.dpdns.org/work-with-vassiliy");
    expect(page).toContain("https://orcid.org/0000-0002-7967-8150");
  });
});
