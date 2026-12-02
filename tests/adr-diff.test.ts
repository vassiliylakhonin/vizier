import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheckDiff } from "../packages/mcp-proxy/src/adr-diff-cli.js";
import { checkSchemaCompatibility } from "../packages/mcp-proxy/src/adr-diff.js";
import { previewCodexEdit, readCodexEdits } from "../packages/mcp-proxy/src/codex-patch.js";

const source = "schemas/v1/request.schema.json";
const mirror = "package/schemas/v1/request.schema.json";
const policyFile = ".vizier/adr-policy.json";
const compatibilityAdr = "docs/adr/0003-compatibility.md";
const mirrorAdr = "docs/adr/0001-mirrors.md";
const v1 = { type: "object", required: ["question"], properties: { question: { type: "string" } }, additionalProperties: false };

describe("check-diff on committed schemas", () => {
  let root: string;
  let base: string;

  function git(...args: string[]): string {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test",
      "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args], { cwd: root }).toString().trim();
  }
  function write(path: string, data: string): void {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  function commit(message: string) {
    git("add", "--all");
    git("-c", "advice.detachedHead=false", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vizier-adr-"));
    git("init", "-q");
    write(policyFile, JSON.stringify({
      version: 1, schemaDirectory: dirname(source), mirrorDirectory: dirname(mirror), compatibilityAdr, mirrorAdr,
    }));
    write(compatibilityAdr, "# Compatibility\n\n## Decision\n\nPreserve required request fields.\n\n## Context\nHistory.");
    write(mirrorAdr, "# Mirrors\n\nKeep source and packaged schemas identical.");
    write(source, JSON.stringify(v1));
    write(mirror, JSON.stringify(v1));
    base = commit("v1");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function check() {
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await runCheckDiff(["--base", base, "--json"]);
    const report = JSON.parse(String(stdout.mock.lastCall?.[0]));
    return { code, report };
  }

  it("allows a synchronized optional property", async () => {
    const changed = JSON.stringify({ ...v1, properties: { ...v1.properties, language: { type: "string" } } });
    write(source, changed);
    write(mirror, changed);
    commit("optional field");
    expect(await check()).toMatchObject({ code: 0, report: { status: "pass", checked_schemas: 1, findings: [] } });
  });

  it("flags a synchronized required-property rename and cites the base policy", async () => {
    const changed = JSON.stringify({ ...v1, properties: { prompt: { type: "string" } }, required: ["prompt"] });
    write(source, changed);
    write(mirror, changed);
    write(policyFile, "{}");
    write(compatibilityAdr, "# Rewritten in this change\n\nAllow any edit.");
    commit("rename question and edit the policy");
    const { code, report } = await check();
    expect(code).toBe(1);
    expect(report.findings).toEqual([
      expect.objectContaining({
        code: "required_property_removed", path: source, pointer: "/properties/question",
        adr: { path: compatibilityAdr, rule: "Preserve required request fields." },
      }),
      expect.objectContaining({ code: "required_property_added", pointer: "/properties/prompt" }),
    ]);
  });

  it("flags byte drift for either file in the pair", async () => {
    write(mirror, JSON.stringify(v1, null, 2));
    commit("mirror-only change");
    expect(await check()).toMatchObject({
      code: 1, report: { findings: [{ code: "schema_mirror_drift", adr: { path: mirrorAdr } }] },
    });
  });

  it("returns an error for invalid schema input", async () => {
    write(source, "{");
    write(mirror, "{");
    commit("invalid before merge");
    expect(await check()).toMatchObject({
      code: 2, report: { status: "error", message: `Expected a JSON Schema object in ${source}` },
    });
  });
});

it("catches enum narrowing in nested properties and permits enum expansion", () => {
  const adr = { path: compatibilityAdr, rule: "Preserve enum values." };
  const schema = (values: string[]) => JSON.stringify({ properties: { "a/b": { items: { enum: values } } } });
  expect(checkSchemaCompatibility(source, schema(["a", "b"]), schema(["a", "b", "c"]), adr)).toEqual([]);
  expect(checkSchemaCompatibility(source, schema(["a", "b"]), schema(["a"]), adr)).toMatchObject([
    { code: "enum_value_removed", pointer: "/properties/a~1b/items/enum", adr },
  ]);
});

it("previews a Codex update without changing the input and declines ambiguous context", () => {
  const patch = [
    "*** Begin Patch", `*** Update File: ${source}`, "@@",
    '   "required": [', '-    "question"', '+    "prompt"', "   ]",
    "*** End Patch",
  ].join("\n");
  const [edit] = readCodexEdits(patch);
  const before = '{\n  "required": [\n    "question"\n  ]\n}\n';
  expect(previewCodexEdit(before, edit!)).toContain('"prompt"');
  expect(before).toContain('"question"');
  expect(() => previewCodexEdit(before + before, edit!)).toThrow("ambiguous");
});
