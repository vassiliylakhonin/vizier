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
  it.each(["/", "/playground"])("links the pinned offline Inspect example and its limits from the research section on %s", async (path) => {
    const page = await html(path);
    const research = page.match(/<section[^>]+id="research-evidence"[\s\S]*?<\/section>/)?.[0];
    expect(research).toBeDefined();
    expect(research).toContain('href="https://github.com/vassiliylakhonin/agenda-intelligence-md/tree/481eb2d72144848ba62ecef812ec130d65cfb8ce/examples/agent-control-assurance-inspect"');
    expect(research).toContain("Published Vizier SDK 0.5.19, native Inspect AI 0.3.298");
    expect(research).toContain("22 synthetic cases run twice (44/44 exact expected outcomes)");
    expect(research).toContain("under network isolation, with no model use");
    expect(research).toContain("not a production or Hawk cloud assessment");
    expect(research).toContain("does not establish authorization or external effects");
  });
  it.each(["/", "/playground"])("links the separate pinned permission-scope replay on %s, including mobile rendering", async (path) => {
    const desktop = await html(path);
    const mobileResponse = await handleHttpRequest(new Request(origin + path, { headers: {
      accept: "text/html",
      "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile",
    } }), config);
    expect(mobileResponse.status).toBe(200);
    expect(mobileResponse.headers.get("content-type")).toContain("text/html");
    const mobile = await mobileResponse.text();
    for (const page of [desktop, mobile]) {
      const research = page.match(/<section[^>]+id="research-evidence"[\s\S]*?<\/section>/)?.[0];
      expect(page).toContain('<meta name="viewport" content="width=device-width, initial-scale=1.0">');
      expect(research).toBeDefined();
      expect(research).toContain('href="https://github.com/vassiliylakhonin/vizier/blob/3253990233601b06de1d7d6ce93ada97bf0b1470/examples/authorization-to-effect-evidence/README.md#permission-scope-versus-task-need-and-observed-effect"');
      expect(research).toContain("10 signed evaluator decisions and five synthetic observations");
      expect(research).toContain("granted scope, task consent, task need and observed effects");
      expect(research).toContain("Observations do not establish authorization");
      expect(research).toContain("not production certification");
      expect(research).toContain('href="https://github.com/vassiliylakhonin/vizier/blob/532d92bf80c4f64bc586d3f502d11191a734f968/examples/authorization-to-effect-evidence/README.md"');
      expect(research).toContain("15 synthetic scenarios through pinned Vizier and Agenda source");
      expect(research).toContain("blocked 12 unsupported");
      expect(research).toContain("three matching cases still required human review");
    }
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
