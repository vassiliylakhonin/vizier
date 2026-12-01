import type { D1Database } from "@cloudflare/workers-types";
import { authenticateKey } from "../auth/keys";

export type EnforcementAuthorization =
  | "authenticated"
  | "evaluation"
  | "denied"
  | "quota_exceeded";

export interface AuthorizationOptions {
  readonly allowMissingCredentialForEvaluation?: boolean;
  readonly db?: D1Database;
}

function extractCredential(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader !== null && /^Bearer\s/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (token.length > 0) return token;
  }
  const vizierKeyHeader = request.headers.get("X-Vizier-Key");
  if (vizierKeyHeader !== null && vizierKeyHeader.trim().length > 0) {
    return vizierKeyHeader.trim();
  }
  return null;
}

async function digest(value: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(value);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function supportsTimingSafeEqual(
  subtle: SubtleCrypto,
): subtle is SubtleCrypto & {
  timingSafeEqual(
    left: ArrayBuffer | ArrayBufferView,
    right: ArrayBuffer | ArrayBufferView,
  ): boolean;
} {
  return "timingSafeEqual" in subtle;
}

export async function secretsEqual(left: string, right: string): Promise<boolean> {
  const [leftDigest, rightDigest] = await Promise.all([digest(left), digest(right)]);
  if (supportsTimingSafeEqual(crypto.subtle)) {
    return crypto.subtle.timingSafeEqual(leftDigest, rightDigest);
  }
  let difference = 0;
  for (let index = 0; index < leftDigest.length; index += 1) {
    difference |= leftDigest[index]! ^ rightDigest[index]!;
  }
  return difference === 0;
}

export type ResolvedEnforcement =
  | { readonly status: "authenticated"; readonly role: "master" }
  | { readonly status: "authenticated"; readonly role: "tenant"; readonly organization: string }
  | { readonly status: Exclude<EnforcementAuthorization, "authenticated"> };

export async function authorizeEnforcement(
  request: Request,
  apiKey: string | undefined,
  options: AuthorizationOptions = {},
): Promise<EnforcementAuthorization> {
  return (await resolveEnforcement(request, apiKey, options)).status;
}

export async function resolveEnforcement(
  request: Request,
  apiKey: string | undefined,
  options: AuthorizationOptions = {},
): Promise<ResolvedEnforcement> {
  const token = extractCredential(request);
  if (token !== null && apiKey && await secretsEqual(token, apiKey)) {
    return { status: "authenticated", role: "master" };
  }
  if (token?.startsWith("vz_live_") && options.db) {
    const result = await authenticateKey(token, { db: options.db, consumeQuota: true });
    if (result.authenticated && result.key_record) {
      return { status: "authenticated", role: "tenant", organization: result.key_record.org_id };
    }
    return { status: result.quota_exceeded ? "quota_exceeded" : "denied" };
  }
  const hasCredential = request.headers.has("Authorization") || request.headers.has("X-Vizier-Key");
  if (!apiKey || (options.allowMissingCredentialForEvaluation === true && !hasCredential)) {
    return { status: "evaluation" };
  }
  return { status: "denied" };
}
