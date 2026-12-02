import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const ADR_POLICY_PATH = ".vizier/adr-policy.json";

export function isRepoPath(path: string): boolean {
  return path.length > 0 && !path.includes("\\") && !path.includes(":")
    && !Array.from(path).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    && path.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

const repoPath = z.string().refine(isRepoPath, "Expected a repository-relative path");
const adrPath = repoPath.refine(path => path.endsWith(".md"), "Expected a Markdown ADR");
const policySchema = z.strictObject({
  version: z.literal(1),
  schemaDirectory: repoPath,
  mirrorDirectory: repoPath,
  compatibilityAdr: adrPath,
  mirrorAdr: adrPath,
}).refine(policy => policy.schemaDirectory !== policy.mirrorDirectory
  && !policy.schemaDirectory.startsWith(`${policy.mirrorDirectory}/`)
  && !policy.mirrorDirectory.startsWith(`${policy.schemaDirectory}/`), "Schema and mirror directories must be separate");

export type AdrPolicy = z.infer<typeof policySchema>;

export function parseAdrPolicy(text: string): AdrPolicy {
  return policySchema.parse(JSON.parse(text));
}

export type AdrCitation = { path: string; rule: string };
export type AdrFinding = {
  code: "schema_removed" | "required_property_removed" | "required_property_added" | "enum_value_removed" | "schema_mirror_drift";
  path: string;
  pointer?: string;
  message: string;
  adr: AdrCitation;
};

export function readAdrCitation(path: string, markdown: string): AdrCitation {
  const decision = /^##\s+Decision[ \t]*\r?$/im.exec(markdown);
  const body = decision
    ? markdown.slice(decision.index + decision[0].length).split(/^#{1,2}\s+/m)[0]
    : markdown.replace(/^\s*#\s+[^\n]*\n/, "");
  const rule = body?.trim();
  if (!rule) throw new Error(`ADR has no decision text: ${path}`);
  return { path, rule: rule.length <= 1_200 ? rule : `${rule.slice(0, 1_197).trimEnd()}...` };
}

export function schemaName(path: string, directory: string): string | undefined {
  if (!path.startsWith(`${directory}/`) || !path.endsWith(".schema.json")) return undefined;
  const suffix = path.slice(directory.length + 1);
  return isRepoPath(suffix) ? suffix : undefined;
}

type SchemaObject = Record<string, unknown>;

function schemaObject(value: unknown): SchemaObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as SchemaObject : undefined;
}

function parseSchema(text: string, path: string): SchemaObject {
  try {
    const schema = schemaObject(JSON.parse(text));
    if (schema) return schema;
  } catch { /* Report the file rather than including an input fragment in the error. */ }
  throw new Error(`Expected a JSON Schema object in ${path}`);
}

function required(schema: SchemaObject): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === "string")
    : [];
}

function jsonPointer(parent: string, key: string): string {
  return `${parent}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function compareObjects(
  before: SchemaObject,
  after: SchemaObject,
  pointer: string,
  report: (code: AdrFinding["code"], pointer: string, message: string) => void,
): void {
  const beforeProperties = schemaObject(before.properties) ?? {};
  const afterProperties = schemaObject(after.properties) ?? {};
  const oldRequired = new Set(required(before));
  const newRequired = new Set(required(after));
  for (const key of oldRequired) {
    if (Object.hasOwn(beforeProperties, key) && !Object.hasOwn(afterProperties, key)) {
      report("required_property_removed", jsonPointer(`${pointer}/properties`, key), `Removed required property ${JSON.stringify(key)}.`);
    }
  }
  for (const key of newRequired) {
    if (!oldRequired.has(key)) {
      report("required_property_added", jsonPointer(`${pointer}/properties`, key), `Made property ${JSON.stringify(key)} required.`);
    }
  }
  const oldEnum = before.enum;
  const newEnum = after.enum;
  if (Array.isArray(oldEnum) && Array.isArray(newEnum) && oldEnum.some(value => !newEnum.some(candidate => isDeepStrictEqual(candidate, value)))) {
    report("enum_value_removed", `${pointer}/enum`, "Removed one or more allowed enum values.");
  }
  for (const key of Object.keys(beforeProperties)) {
    if (!Object.hasOwn(afterProperties, key)) continue;
    const previous = schemaObject(beforeProperties[key]);
    const next = schemaObject(afterProperties[key]);
    if (previous && next) compareObjects(previous, next, jsonPointer(`${pointer}/properties`, key), report);
  }
  const previousItems = schemaObject(before.items);
  const nextItems = schemaObject(after.items);
  if (previousItems && nextItems) compareObjects(previousItems, nextItems, `${pointer}/items`, report);
}

export function checkSchemaCompatibility(path: string, before: string | null, after: string | null, adr: AdrCitation): AdrFinding[] {
  if (before === null) {
    if (after !== null) parseSchema(after, path);
    return [];
  }
  if (after === null) return [{ code: "schema_removed", path, adr, message: "Removed a v1 schema." }];
  const findings: AdrFinding[] = [];
  compareObjects(parseSchema(before, path), parseSchema(after, path), "", (code, pointer, message) => {
    findings.push({ code, pointer, path, message, adr });
  });
  return findings;
}
