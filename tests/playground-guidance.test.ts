import { describe, expect, it } from "vitest";
import { handleHttpRequest } from "../src/transport/http";
import vm from "node:vm";

describe("playground guidance in required grant mode", () => {
  it("publishes canonical SEO metadata and semantic page landmarks", async () => {
    const html = await (await handleHttpRequest(new Request("https://vizier.example/playground"))).text();
    expect(html).toContain('<link rel="canonical" href="https://vizier.example/">');
    expect(html).toContain('<meta property="og:type" content="website">');
    expect(html).toContain('<meta property="og:title" content="AI Agent Action Authorization | Vizier">');
    expect(html).toContain('<meta property="og:description" content="Open-source AI agent authorization: check signed delegation before MCP tool calls or deployments. Try a free missing-grant BLOCK; nothing executes.">');
    expect(html).toContain('<header class="header">');
    expect(html).toContain('<nav class="links" aria-label="Primary navigation">');
    expect(html).toContain('<main>');
    expect(html).toContain('id="missing-grant"');
    expect(html).toContain("Can this AI agent act without a signed grant?");
    expect(html).toContain("request-bound receipt");
    expect(html.indexOf('id="guard-one-release"')).toBeGreaterThan(html.indexOf('id="missing-grant"'));
    expect(html.indexOf('id="connect-mcp"')).toBeGreaterThan(html.indexOf('id="guard-one-release"'));
    expect(html).toContain("WORKER_DEPLOY_PILOT.md");
    expect(html).toContain('https://github.com/vassiliylakhonin/vizier/tree/main/packages/mcp-proxy');
    expect(html).toContain('https://github.com/vassiliylakhonin/vizier/blob/main/docs/DELEGATION_GRANTS.md#protected-mcp-proxy');
    expect(html).toContain("checks configured tool calls before forwarding to a supported HTTP MCP server");
    expect(html).toContain("calls that bypass the proxy are not protected");

    expect(html).toContain('<footer class="footer">');
    const jsonLd = html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)?.[1];
    expect(jsonLd).toBeDefined();
    const structured = JSON.parse(jsonLd!);
    expect(structured["@type"]).toEqual(["SoftwareApplication", "WebAPI"]);
    expect(structured.url).toBe("https://vizier.example/");
    expect(structured.name).toBe("Vizier");
  });
  it("redirects HTTP on the production host before handling an action", async () => {
    const response = await handleHttpRequest(new Request("http://vizier.agendamcp.dpdns.org/v1/verify?source=test", { method: "POST" }));
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://vizier.agendamcp.dpdns.org/v1/verify?source=test");
  });
  it("initializes the editable preset and integration snippet without browser errors", async () => {
    const html = await (await handleHttpRequest(new Request("https://vizier.example/playground"))).text();
    const elements = Object.fromEntries(["requestJson", "snippetBox"].map(id => [id, {value:"",innerText:""}]));
    const context = {document:{getElementById:(id:string) => elements[id]}};
    // The trusted renderer emits exactly one inline script. This extracts that
    // fixture for execution; it is not an HTML sanitizer or an untrusted parser.
    const start = html.indexOf("<script>");
    const end = html.indexOf("</script>", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(html.indexOf("<script>", start + 8)).toBe(-1);
    vm.runInNewContext(html.slice(start + 8, end), context);
    expect(JSON.parse(elements.requestJson!.value).action.parameters.amount).toBe(820);
    expect(elements.snippetBox!.innerText).toContain("VizierClient");
  });
  it("does not promise REVIEW and explains a missing grant without weakening BLOCK", async () => {
    const htmlResponse = await handleHttpRequest(new Request("https://vizier.example/playground"), {signedGrantModeSource:"required"});
    const html = await htmlResponse.text();
    expect(html).not.toContain("produces REVIEW");
    expect(html).toContain("GRANT_REQUIRED");
    expect(html).toContain("an anonymous check never returns ALLOW, even inside the limit");
    expect(html).toContain("This BLOCK means the grant is missing, not that the action is bad.");
    expect(html).toContain("The decision uses deterministic rules, no LLM.");
    expect(html).toContain("A real ALLOW needs a grant the owner has signed for this agent and action.");
    const response = await handleHttpRequest(new Request("https://vizier.example/v1/verify/evaluate", {
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        agent:{id:"synthetic-agent",owner:"synthetic-owner"},principal:{id:"synthetic-owner"},
        action:{type:"purchase",target:"supplier.example",parameters:{amount:150,currency:"USD"}},
        authority:{allowed_actions:["purchase"],constraints:{max_amount:1000,currency:"USD"}},
        context:{source:"rest",request_id:"synthetic-playground",timestamp:"2026-10-09T13:18:05Z"}
      })
    }), {signedGrantModeSource:"required"});
    expect(response.status).toBe(200);
    const result = await response.json() as {decision:string;reason_codes:string[];explanation:string};
    expect(result.decision).toBe("BLOCK");
    expect(result.reason_codes).toContain("GRANT_REQUIRED");
    expect(result.explanation).toContain("principal-signed delegation grant");
  });
});
