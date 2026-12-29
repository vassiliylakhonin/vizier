import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

// Exercise only the verification step, with npm and sleep replaced by local
// recording stubs. Never execute the publish step or contact the registry.
const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const step = workflow.split("      - name: Verify published npm packages install cleanly\n")[1]?.split("\n  pypi:")[0];
const command = step?.split("        run: |\n")[1]?.split("\n").map(line => line.slice(10)).join("\n") ?? "";
if (!command) throw new Error("Release verification step missing");

function exercise(options: { distinctProxy?: boolean; invalidProxy?: boolean; mismatch?: boolean; registryFailure?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "vizier-release-specs-"));
  try {
    mkdirSync(join(directory, "packages"));
    for (const path of ["package.json", "packages/sdk/package.json", "packages/mcp-proxy/package.json", "packages/gated-deploy/package.json"]) {
      const target = join(directory, path);
      if (path.startsWith("packages/")) mkdirSync(join(directory, path.split("/").slice(0, 2).join("/")), { recursive: true });
      cpSync(new URL(`../${path}`, import.meta.url), target);
    }
    const sdk = JSON.parse(readFileSync(join(directory, "packages/sdk/package.json"), "utf8")) as { version: string };
    const proxyPath = join(directory, "packages/mcp-proxy/package.json");
    const proxy = JSON.parse(readFileSync(proxyPath, "utf8")) as { version: string };
    // Include a distinct synthetic proxy release even if future source
    // versions happen to converge.
    proxy.version = options.invalidProxy ? "latest" : options.distinctProxy ? "99.0.1" : proxy.version;
    writeFileSync(proxyPath, JSON.stringify(proxy));
    if (options.mismatch) writeFileSync(join(directory, "package.json"), JSON.stringify({ version: "99.0.2" }));
    const log = join(directory, "npm.log");
    writeFileSync(log, "");
    writeFileSync(join(directory, "npm"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$NPM_LOG"\nexit "$NPM_EXIT"\n', { mode: 0o700 });
    writeFileSync(join(directory, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", command], {
      cwd: directory,
      env: {
        PATH: directory + delimiter + process.env.PATH,
        RUNNER_TEMP: directory,
        NPM_LOG: log,
        NPM_EXIT: options.registryFailure ? "1" : "0",
      },
      encoding: "utf8",
    });
    return { result, args: readFileSync(log, "utf8").trim().split("\n").filter(Boolean), sdkVersion: sdk.version, proxyVersion: proxy.version };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("published npm verification", () => {
  it.each([false, true])("installs exact SDK, proxy and gated manifest versions (synthetic distinct: %s)", (distinctProxy) => {
    const { result, args, sdkVersion, proxyVersion } = exercise({ distinctProxy });
    expect(result.status, result.stderr).toBe(0);
    expect(args).toEqual([
      "install", "--no-save", "--registry", "https://registry.npmjs.org",
      `@agenda-intelligence/vizier-sdk@${sdkVersion}`,
      `@agenda-intelligence/vizier-mcp-proxy@${proxyVersion}`,
      `@agenda-intelligence/vizier-gated-deploy@${sdkVersion}`,
    ]);
  });
  it.each([{ invalidProxy: true }, { mismatch: true }])("rejects invalid release manifests before npm: %j", (options) => {
    const { result, args } = exercise(options);
    expect(result.status).not.toBe(0);
    expect(args).toEqual([]);
  });
  it("fails closed after eight unsuccessful exact-version installs", () => {
    const { result, args } = exercise({ registryFailure: true, distinctProxy: true });
    expect(result.status).not.toBe(0);
    expect(args.filter(arg => arg === "install")).toHaveLength(8);
    expect(args.filter(arg => arg === "@agenda-intelligence/vizier-mcp-proxy@99.0.1")).toHaveLength(8);
    expect(result.stdout).toContain("Package installation check timed out");
  });
});
