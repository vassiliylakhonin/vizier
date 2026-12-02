import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  ADR_POLICY_PATH, checkSchemaCompatibility, isRepoPath, parseAdrPolicy, readAdrCitation, schemaName,
} from "./adr-diff.js";
import type { AdrFinding, AdrPolicy } from "./adr-diff.js";
import { previewCodexEdit, readCodexEdits } from "./codex-patch.js";

const usage = `Usage: vizier check-diff --base <ref> [--head <ref>] [--policy <file>] [--json]
       vizier check-diff --codex-hook [--policy <file>]`;

function git(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

function commit(root: string, ref: string): string {
  try {
    return git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).toString().trim();
  } catch {
    throw new Error(`Cannot resolve commit ${JSON.stringify(ref)}. Fetch the base and head before running the check.`);
  }
}

function blob(root: string, revision: string, path: string): Buffer | null {
  const entry = git(root, "ls-tree", "-z", revision, "--", path).toString();
  if (entry === "") return null;
  const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
  if (!match?.[1]) throw new Error(`Expected a regular file in Git at ${path}.`);
  return git(root, "cat-file", "blob", match[1]);
}

function committedText(root: string, revision: string, path: string): string {
  const contents = blob(root, revision, path);
  if (contents === null) throw new Error(`Commit ${revision.slice(0, 12)} does not contain ${path}.`);
  return contents.toString("utf8");
}

function policyAt(root: string, revision: string, policyFile?: string): AdrPolicy {
  const contents = policyFile
    ? readFileSync(policyFile, "utf8")
    : committedText(root, revision, ADR_POLICY_PATH);
  try {
    return parseAdrPolicy(contents);
  } catch {
    throw new Error(`Invalid ADR policy in ${policyFile ?? ADR_POLICY_PATH}. See the check-diff configuration guide.`);
  }
}

function checkCommits(root: string, base: string, head: string, policy: AdrPolicy) {
  const changedPaths = git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z",
    base, head, "--", policy.schemaDirectory, policy.mirrorDirectory).toString().split("\0");
  const names = new Set(changedPaths.flatMap(path => {
    const name = schemaName(path, policy.schemaDirectory) ?? schemaName(path, policy.mirrorDirectory);
    return name === undefined ? [] : [name];
  }));
  const compatibilityAdr = readAdrCitation(policy.compatibilityAdr, committedText(root, base, policy.compatibilityAdr));
  const mirrorAdr = readAdrCitation(policy.mirrorAdr, committedText(root, base, policy.mirrorAdr));
  const findings: AdrFinding[] = [];
  for (const name of [...names].sort()) {
    const path = `${policy.schemaDirectory}/${name}`;
    const mirrorPath = `${policy.mirrorDirectory}/${name}`;
    const before = blob(root, base, path);
    const after = blob(root, head, path);
    const mirror = blob(root, head, mirrorPath);
    findings.push(...checkSchemaCompatibility(path, before?.toString("utf8") ?? null, after?.toString("utf8") ?? null, compatibilityAdr));
    if ((after === null) !== (mirror === null) || (after !== null && mirror !== null && !after.equals(mirror))) {
      findings.push({
        code: "schema_mirror_drift", path, adr: mirrorAdr,
        message: `The source schema and ${mirrorPath} must match byte for byte in the final change.`,
      });
    }
  }
  return { status: findings.length > 0 ? "fail" : "pass", base, head, checked_schemas: names.size, findings };
}

function workingText(root: string, path: string): string | null {
  const file = resolve(root, path);
  let real: string;
  try {
    real = realpathSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (real !== file || !statSync(real).isFile()) throw new Error("Cannot preview a linked or non-regular file.");
  return readFileSync(real, "utf8");
}

function emitCodexContext(additionalContext: string): void {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } }));
}

async function runCodexHook(policyFile?: string): Promise<void> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > 2_000_000) throw new Error("The Codex patch is too large for a local preview.");
  }
  const input = JSON.parse(data) as { hook_event_name?: unknown; tool_name?: unknown; cwd?: unknown; tool_input?: { command?: unknown } } | null;
  if (input?.hook_event_name !== "PreToolUse" || input.tool_name !== "apply_patch") return;
  if (typeof input.cwd !== "string" || typeof input.tool_input?.command !== "string") {
    throw new Error("The Codex event has no checkout path or patch.");
  }
  const cwd = realpathSync(input.cwd);
  const root = git(cwd, "rev-parse", "--show-toplevel").toString().replace(/\r?\n$/, "");
  const base = commit(root, "HEAD");
  if (!policyFile && blob(root, base, ADR_POLICY_PATH) === null) return;
  const policy = policyAt(root, base, policyFile);
  const toRepoPath = (path: string) => relative(root, resolve(cwd, path)).split(sep).join("/");
  const relevant = (path: string) => isRepoPath(path)
    && (schemaName(path, policy.schemaDirectory) !== undefined || schemaName(path, policy.mirrorDirectory) !== undefined);
  const edits = readCodexEdits(input.tool_input.command).flatMap(edit => {
    const path = toRepoPath(edit.path);
    const move = edit.lines.find(line => line.startsWith("*** Move to: "));
    const destination = move ? toRepoPath(move.slice("*** Move to: ".length)) : undefined;
    if (!relevant(path) && (!destination || !relevant(destination))) return [];
    return [{ edit, path, destination }];
  });
  if (edits.length === 0) return;
  const adr = readAdrCitation(policy.compatibilityAdr, committedText(root, base, policy.compatibilityAdr));
  const messages: string[] = [];
  for (const { edit, path, destination } of edits.slice(0, 20)) {
    try {
      if (destination) throw new Error("File move");
      const before = workingText(root, path);
      const after = previewCodexEdit(before, edit);
      const findings = checkSchemaCompatibility(path, before, after, adr);
      messages.push(findings.length > 0
        ? `${path}: ${findings.slice(0, 5).map(finding => finding.message).join(" ")}`
        : `${path}: this edit touches a schema covered by the ADR.`);
    } catch {
      messages.push(`${destination ?? path}: could not preview this edit. Check the final diff in CI.`);
    }
  }
  if (edits.length > 20) messages.push("Additional schema edits will be checked in CI.");
  emitCodexContext(`Vizier schema guidance\n${messages.join("\n")}\n\n${adr.path}\n${adr.rule}`);
}

export async function runCheckDiff(args: string[]): Promise<number> {
  let json = args.includes("--json");
  let hook = args.includes("--codex-hook");
  try {
    const { values } = parseArgs({
      args, options: {
        base: { type: "string" }, head: { type: "string" }, policy: { type: "string" },
        json: { type: "boolean" }, "codex-hook": { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
    json = values.json ?? false;
    hook = values["codex-hook"] ?? false;
    if (values.help) { console.log(usage); return 0; }
    if (hook) {
      if (values.base || values.head || json) throw new Error(usage);
      await runCodexHook(values.policy);
      return 0;
    }
    if (!values.base) throw new Error(usage);
    const root = git(process.cwd(), "rev-parse", "--show-toplevel").toString().replace(/\r?\n$/, "");
    const base = commit(root, values.base);
    const head = commit(root, values.head ?? "HEAD");
    const result = checkCommits(root, base, head, policyAt(root, base, values.policy));
    if (json) console.log(JSON.stringify(result));
    else if (result.status === "pass") console.log(`Vizier checked ${result.checked_schemas} changed v1 schema(s).`);
    else {
      for (const finding of result.findings) {
        console.log(`${finding.path}${finding.pointer ? `#${finding.pointer}` : ""} [${finding.code}] ${finding.message}\n  ${finding.adr.path}\n  ${finding.adr.rule}`);
      }
    }
    return result.status === "pass" ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to check the diff.";
    if (hook) {
      emitCodexContext(`Vizier could not preview the edit. Run the ADR check on the final diff. ${message}`);
      return 0;
    }
    if (json) console.log(JSON.stringify({ status: "error", message }));
    else console.error(message);
    return 2;
  }
}
