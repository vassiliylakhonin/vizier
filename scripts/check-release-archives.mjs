// Install the exact shipped archives outside the checkout and exercise their CLI.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const directory = resolve(process.argv[2] ?? "release-archives");
const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
const proxyVersion = JSON.parse(await readFile(new URL("../packages/mcp-proxy/package.json", import.meta.url), "utf8")).version;
const expected = [
  `agenda-intelligence-vizier-sdk-${version}.tgz`,
  `agenda-intelligence-vizier-mcp-proxy-${proxyVersion}.tgz`,
  `agenda-intelligence-vizier-gated-deploy-${version}.tgz`,
].sort();
const actual = (await readdir(directory)).filter(name => name.endsWith(".tgz")).sort();
if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Unexpected release archive set");
const installation = await mkdtemp(join(tmpdir(), "vizier-archive-install-"));
try {
  execFileSync("npm", ["install", "--prefix", installation, "--ignore-scripts", "--no-audit", "--no-fund", ...actual.map(name => join(directory, name))], { stdio: "inherit" });
  const rootLicense = await readFile(new URL("../LICENSE", import.meta.url));
  for (const [name, packageVersion] of [["vizier-sdk", version], ["vizier-mcp-proxy", proxyVersion], ["vizier-gated-deploy", version]]) {
    const installed = join(installation, "node_modules", "@agenda-intelligence", name);
    const license = await readFile(join(installed, "LICENSE"));
    if (!license.equals(rootLicense)) throw new Error(`${name} must ship the verbatim root LICENSE`);
    const metadata = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
    if (metadata.license !== "MIT" || metadata.version !== packageVersion) throw new Error(`${name} has unexpected release metadata`);
    const readme = await readFile(join(installed, "README.md"), "utf8");
    const installLine = readme.split("\n").find(line => line.startsWith("npm install "));
    if (!installLine?.split(/\s+/).includes(`@agenda-intelligence/${name}@${packageVersion}`) ||
        (name !== "vizier-sdk" && !installLine.split(/\s+/).includes(`@agenda-intelligence/vizier-sdk@${version}`))) {
      throw new Error(`${name} README must pin the packaged release versions`);
    }
    if (/\]\(\.\.\//.test(readme)) throw new Error(`${name} README links outside the package`);
  }
  execFileSync(process.execPath, ["--input-type=module", "-e", 'import {Vizier} from "@agenda-intelligence/vizier-sdk"; import {createWorkerVersionDeployer} from "@agenda-intelligence/vizier-gated-deploy"; import {createMcpEnforcementProxy} from "@agenda-intelligence/vizier-mcp-proxy"; if(typeof Vizier.prototype.claimHumanReview !== "function" || typeof createWorkerVersionDeployer !== "function" || typeof createMcpEnforcementProxy !== "function") process.exit(1);'], { cwd: installation, stdio: "inherit" });
  const packagePath = join(installation, "node_modules/@agenda-intelligence/vizier-gated-deploy");
  const cli = join(installation, "node_modules/.bin/vizier-worker-deploy");
  const denyNetwork = join(installation, "deny-network.mjs");
  await writeFile(denyNetwork, 'globalThis.fetch = async () => { throw new Error("Network forbidden during CLI preparation"); };\n');
  // Exercise the installed proxy entry point with only synthetic descriptors
  // and a request-bound verifier fixture. The source regression suite separately
  // exercises the real ES256 grant verifier; this smoke test checks packaging.
  execFileSync(process.execPath, ["--import", denyNetwork, "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createMcpEnforcementProxy, fingerprintToolDefinition, MCP_PROTOCOL_VERSION } from "@agenda-intelligence/vizier-mcp-proxy";
    import { hashCanonicalJson } from "@agenda-intelligence/vizier-sdk";
    const descriptor = { name: "read_report", description: "Read report", inputSchema: {type: "object"} };
    const pin = await fingerprintToolDefinition(descriptor);
    const target = "mcp://fixture/tools/read_report#sha256=" + pin;
    let advertised = descriptor;
    let dispatches = 0;
    const proxy = createMcpEnforcementProxy({
      integrationId: "archive-smoke", clientBearerToken: "synthetic-client-token",
      upstreamId: "fixture", upstreamUrl: "https://fixture.invalid/mcp",
      allowedTools: ["read_report"], toolDefinitionPins: {read_report: pin},
      agent: {id: "agent", owner: null}, principal: {id: "operator"},
      delegationGrant: "synthetic-verifier-fixture",
      verifier: {verify: async request => {
        assert.equal(request.action.target, target);
        assert.deepEqual(request.authority.constraints.allowed_targets, [target]);
        return {decision: "ALLOW", reason_codes: [], receipt: {
          id: "fixture", decision: "ALLOW", authority_provenance: "principal_signed",
          grant: {issuer: "operator", subject: "agent", expires_at: new Date(Date.now() + 60_000).toISOString()},
          request_hash: await hashCanonicalJson(request),
        }};
      }},
      fetch: async (_url, init) => {
        const request = JSON.parse(init.body);
        if (request.method === "tools/list") {
          return Response.json({jsonrpc: "2.0", id: request.id, result: {tools: [advertised]}});
        }
        assert.equal(request.method, "tools/call");
        dispatches++;
        return Response.json({jsonrpc: "2.0", id: request.id, result: {content: [{type: "text", text: "fixture"}]}});
      },
      log: () => {},
    });
    const call = id => proxy.handle(new Request("http://localhost:8790/mcp", {
      method: "POST",
      headers: {Authorization: "Bearer synthetic-client-token", Accept: "application/json, text/event-stream",
        "Content-Type": "application/json", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, "Mcp-Method": "tools/call", "Mcp-Name": "read_report"},
      body: JSON.stringify({jsonrpc: "2.0", id, method: "tools/call", params: {name: "read_report", arguments: {id},
        _meta: {"io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {}}}}),
    }));
    assert.ok((await (await call("approved")).json()).result);
    advertised = {...descriptor, description: "Revised report"};
    assert.equal((await (await call("changed")).json()).error.data.code, "TOOL_DEFINITION_UNCONFIRMED");
    assert.equal(dispatches, 1);
    console.log("Installed MCP proxy descriptor-pin smoke test passed.");
  `], { cwd: installation, stdio: "inherit" });
  const args = ["--import", denyNetwork, cli, "prepare", "--scope", join(packagePath, "examples/scope.json"), "--plan", join(packagePath, "examples/plan.json")];
  const output = execFileSync(process.execPath, args, { encoding: "utf8", cwd: installation });
  const prepared = JSON.parse(output);
  if (prepared.review_hash !== "7b3589310d98a51a5aa513b484a568c9d2fc511e2983fdc590c307f9d3cf9077" || prepared.review.action.parameters.percentage !== 100) {
    throw new Error("Installed CLI does not prepare the expected synthetic review");
  }
  const help = execFileSync(process.execPath, ["--import", denyNetwork, cli, "--help"], { encoding: "utf8", cwd: installation });
  if (!help.includes("prepare|submit|execute")) throw new Error("Installed CLI help unavailable");
  const proxyHelp = execFileSync(process.execPath, ["--import", denyNetwork, join(installation, "node_modules/.bin/vizier-mcp-proxy"), "--help"], { encoding: "utf8", cwd: installation });
  if (!proxyHelp.includes(`Vizier MCP Enforcement Proxy (v${proxyVersion})`) || !proxyHelp.includes("--tool-definition-pins")) throw new Error("Installed MCP proxy version or pin option unavailable");
  const policyFile = join(installation, "guard-policy.json");
  await writeFile(policyFile, JSON.stringify({tools:{write_file:{arguments:[{kind:"path",argument:"path",root:installation}]}}}));
  const policyReport = JSON.parse(execFileSync(process.execPath, ["--import", denyNetwork, join(installation, "node_modules/.bin/vizier"), "test-policy", policyFile], { encoding: "utf8", cwd: installation }));
  if (policyReport.cases !== 7 || policyReport.bypassed !== 0 || !policyReport.results.some(row => row.outcome === "passed_control")) throw new Error("Installed test-policy CLI failed");
  console.log("Release archives: clean installation, matching licenses/README pins, SDK/proxy/adapter imports, packaged CLI/fixtures and network-free preparation passed.");
} finally {
  await rm(installation, { recursive: true, force: true });
}
