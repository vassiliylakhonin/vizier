import {
  base64urlDecode,
  base64urlEncode,
  canonicalizeJson,
  privateJwkFromString,
  publicJwkFromPrivate,
} from "../crypto/jws";
import type { D1Database } from "@cloudflare/workers-types";

export {
  base64urlEncode,
  canonicalizeJson,
  createJwks,
  publicJwkFromPrivate,
} from "../crypto/jws";

const TEXT_ENCODER = new TextEncoder();

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function jwksUrlFromCard(card: Readonly<Record<string, unknown>>): string {
  const interfaces = card.supportedInterfaces;
  if (!Array.isArray(interfaces)) {
    throw new Error("Agent Card must declare a supported interface.");
  }
  const interfaceUrl = interfaces.find(
    (entry) => isRecord(entry) && isNonEmptyString(entry.url),
  );
  if (!isRecord(interfaceUrl) || !isNonEmptyString(interfaceUrl.url)) {
    throw new Error("Agent Card must declare a supported interface URL.");
  }
  const url = new URL(interfaceUrl.url);
  if (url.protocol !== "https:") {
    throw new Error("Agent Card interface URL must use HTTPS.");
  }
  return new URL("/.well-known/jwks.json", url).toString();
}

export async function signAgentCard(
  card: Readonly<Record<string, unknown>>,
  signingKey: string,
  cache?: D1Database,
): Promise<Readonly<Record<string, unknown>>> {
  const privateJwk = privateJwkFromString(signingKey);
  const publicJwk = publicJwkFromPrivate(signingKey);
  const unsignedCard = { ...card };
  delete unsignedCard.signatures;
  // Remove the pre-v1 compatibility field if an older caller supplied it.
  delete unsignedCard.signature;

  const protectedHeader = {
    alg: "ES256",
    jku: jwksUrlFromCard(unsignedCard),
    kid: publicJwk.kid,
    typ: "JOSE",
  };
  const encodedHeader = base64urlEncode(
    TEXT_ENCODER.encode(JSON.stringify(protectedHeader)),
  );
  const encodedPayload = base64urlEncode(
    TEXT_ENCODER.encode(canonicalizeJson(unsignedCard)),
  );
  const signingInputText = `${encodedHeader}.${encodedPayload}`;
  const signingInput = TEXT_ENCODER.encode(signingInputText);

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  // Import the configured private key even on a cache hit. A malformed
  // configuration must still fail closed, not hide behind an old signature.
  const verifyKey = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const algorithm = { name: "ECDSA", hash: "SHA-256" };
  const validSignature = async (value: string): Promise<boolean> => {
    try {
      // ES256 JWS is a fixed-width 64-byte P1363 signature.
      if (!/^[A-Za-z0-9_-]{86}$/.test(value)) return false;
      const bytes = base64urlDecode(value);
      return bytes.length === 64 && base64urlEncode(bytes) === value &&
        await crypto.subtle.verify(algorithm, verifyKey, bytes, signingInput);
    } catch {
      return false;
    }
  };
  const cardWithSignature = (signature: string): Readonly<Record<string, unknown>> => ({
    ...unsignedCard,
    signatures: [{ protected: encodedHeader, signature }],
  });

  // The HTTP entry point supplies D1 only for the canonical, static card. The
  // key covers the exact signed input and every public JWK field (including
  // coordinates), so even rotation reusing kid cannot hit an old signature.
  const cacheKey = cache === undefined ? undefined : base64urlEncode(new Uint8Array(
    await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(canonicalizeJson({
      purpose: "vizier-agent-card-signature-v1",
      signing_input: signingInputText,
      public_jwk: publicJwk,
    }))),
  ));
  const readCached = async (): Promise<string | null> => {
    if (cache === undefined || cacheKey === undefined) return null;
    const entry = await cache.prepare(
      "SELECT signature FROM public_agent_card_signatures WHERE cache_key = ?",
    ).bind(cacheKey).first<{ signature: string }>();
    return entry?.signature ?? null;
  };

  let cacheAvailable = cache !== undefined;
  let stored: string | null = null;
  if (cacheAvailable) {
    try {
      stored = await readCached();
      if (stored !== null && await validSignature(stored)) {
        return cardWithSignature(stored);
      }
    } catch {
      // Missing migration, unavailable D1 or exhausted quota: discovery
      // remains signed. Never substitute an unsigned card or weaken checks.
      cacheAvailable = false;
    }
  }

  const signature = base64urlEncode(new Uint8Array(
    await crypto.subtle.sign(algorithm, cryptoKey, signingInput),
  ));
  if (!await validSignature(signature)) {
    throw new Error("Agent Card signature does not match its published key.");
  }

  if (cacheAvailable && cache !== undefined && cacheKey !== undefined) {
    try {
      if (stored === null) {
        // Simultaneous cold starts compete on one unique key. Return the
        // stored winner, not each isolate's randomized fresh signature.
        await cache.prepare(
          "INSERT OR IGNORE INTO public_agent_card_signatures (cache_key, signature) VALUES (?, ?)",
        ).bind(cacheKey, signature).run();
      } else {
        // Repair only the same invalid value we observed, without overwriting
        // a valid replacement that another request may already have stored.
        await cache.prepare(
          "UPDATE public_agent_card_signatures SET signature = ? WHERE cache_key = ? AND signature = ?",
        ).bind(signature, cacheKey, stored).run();
      }
      const winner = await readCached();
      if (winner !== null && await validSignature(winner)) {
        return cardWithSignature(winner);
      }
    } catch {
      // Same signed fallback as a failed read; no retry loop or new service.
    }
  }

  return cardWithSignature(signature);
}

export async function maybeSignAgentCard(
  card: Readonly<Record<string, unknown>>,
  signingKey?: string,
  cache?: D1Database,
): Promise<Readonly<Record<string, unknown>>> {
  if (signingKey === undefined || signingKey.length === 0) {
    return card;
  }
  return signAgentCard(card, signingKey, cache);
}
