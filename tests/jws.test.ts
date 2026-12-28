import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";

import { describe, expect, it } from "vitest";

import { createAgentCard } from "../src/transport/a2a";
import { handleHttpRequest } from "../src/transport/http";
import {
  canonicalizeJson,
  createJwks,
  publicJwkFromPrivate,
  signAgentCard,
} from "../src/transport/jws";

async function createTestSigningKey(): Promise<string> {
  const keyPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const privateJwk = await webcrypto.subtle.exportKey("jwk", keyPair.privateKey);
  return JSON.stringify({
    ...privateJwk,
    alg: "ES256",
    kid: "vizier-test-key",
    use: "sig",
  });
}

function decodeBase64url(value: string): Uint8Array<ArrayBuffer> {
  const decoded = Buffer.from(value, "base64url");
  const bytes = new Uint8Array(decoded.length);
  bytes.set(decoded);
  return bytes;
}

const CANONICAL_ORIGIN = "https://vizier.agendamcp.dpdns.org";
const CACHE_MIGRATION = readFileSync(
  new URL("../migrations/0019_public_agent_card_signatures.sql", import.meta.url),
  "utf8",
);

function cacheDb(sqlite: DatabaseSync): D1Database {
  return {
    prepare(query: string) {
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async first() { return sqlite.prepare(query).get(...values) ?? null; },
            async run() { return { meta: { changes: Number(sqlite.prepare(query).run(...values).changes) } }; },
          };
        },
      };
    },
  } as unknown as D1Database;
}

async function readPublicCard(signingKey: string, db?: D1Database, path = "/.well-known/agent-card.json") {
  const response = await handleHttpRequest(new Request(CANONICAL_ORIGIN + path), {
    agentCardSigningKey: signingKey,
    db,
  });
  expect(response.status).toBe(200);
  return await response.json() as Record<string, unknown>;
}

function cardSignature(card: Record<string, unknown>) {
  const signatures = card.signatures as { protected: string; signature: string }[];
  expect(signatures).toHaveLength(1);
  return signatures[0]!;
}

async function independentlyVerifyCard(card: Record<string, unknown>, signingKey: string) {
  const unsignedCard = { ...card };
  delete unsignedCard.signatures;
  const { protected: header, signature } = cardSignature(card);
  const jwk = publicJwkFromPrivate(signingKey);
  const protectedHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as Record<string, unknown>;
  expect(protectedHeader).toMatchObject({
    alg: "ES256", kid: jwk.kid, jku: CANONICAL_ORIGIN + "/.well-known/jwks.json",
  });
  const key = await webcrypto.subtle.importKey(
    "jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"],
  );
  const message = (payload: Record<string, unknown>) => new TextEncoder().encode(
    header + "." + Buffer.from(canonicalizeJson(payload)).toString("base64url"),
  );
  expect(await webcrypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, key, decodeBase64url(signature), message(unsignedCard),
  )).toBe(true);
  expect(await webcrypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, key, decodeBase64url(signature),
    message({ ...unsignedCard, name: "tampered card" }),
  )).toBe(false);
}

describe("Agent Card JWS", () => {
  it("canonicalizes nested JSON deterministically", () => {
    expect(canonicalizeJson({ z: 1, a: { y: false, x: [3, 2, 1] } })).toBe(
      '{"a":{"x":[3,2,1],"y":false},"z":1}',
    );
  });

  it("publishes only the public part of the signing key", async () => {
    const signingKey = await createTestSigningKey();
    const jwks = createJwks(signingKey);

    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({
      alg: "ES256",
      crv: "P-256",
      kid: "vizier-test-key",
      kty: "EC",
      use: "sig",
    });
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });

  it("rejects ambiguous JWKS key identifiers", async () => {
    const signingKey = await createTestSigningKey();

    expect(() => createJwks(signingKey, signingKey)).toThrowError(
      "Signing keys must have distinct kid values.",
    );
  });

  it("creates an A2A v1 ES256 signature with a same-origin jku", async () => {
    const signingKey = await createTestSigningKey();
    const card = createAgentCard("https://vizier.example");
    const signedCard = await signAgentCard(card, signingKey);
    const signatures = signedCard.signatures as Array<{
      protected: string;
      signature: string;
    }>;
    const [signature] = signatures;

    expect(signatures).toHaveLength(1);
    expect(signature).toBeDefined();
    const encodedHeader = signature?.protected;
    const encodedSignature = signature?.signature;
    expect(encodedHeader).toBeDefined();
    expect(encodedSignature).toBeDefined();

    const protectedHeader = JSON.parse(
      new TextDecoder().decode(decodeBase64url(encodedHeader ?? "")),
    ) as Record<string, unknown>;
    expect(protectedHeader).toEqual({
      alg: "ES256",
      jku: "https://vizier.example/.well-known/jwks.json",
      kid: "vizier-test-key",
      typ: "JOSE",
    });

    const unsignedCard = { ...signedCard };
    delete unsignedCard.signatures;
    const encodedPayload = Buffer.from(canonicalizeJson(unsignedCard)).toString(
      "base64url",
    );
    const signingInput = new TextEncoder().encode(
      `${encodedHeader}.${encodedPayload}`,
    );

    const verifyKey = await webcrypto.subtle.importKey(
      "jwk",
      publicJwkFromPrivate(signingKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    await expect(
      webcrypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        verifyKey,
        decodeBase64url(encodedSignature ?? ""),
        signingInput,
      ),
    ).resolves.toBe(true);
  });

  it("serves a signed card and matching public JWKS", async () => {
    const signingKey = await createTestSigningKey();
    const options = { agentCardSigningKey: signingKey };
    const cardResponse = await handleHttpRequest(
      new Request("https://vizier.example/.well-known/agent-card.json"),
      options,
    );
    const jwksResponse = await handleHttpRequest(
      new Request("https://vizier.example/.well-known/jwks.json"),
      options,
    );
    const card = (await cardResponse.json()) as Record<string, unknown>;
    const jwks = (await jwksResponse.json()) as {
      keys: Array<Record<string, unknown>>;
    };

    expect(card.signatures).toEqual([
      {
        protected: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
        signature: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
      },
    ]);
    expect(card).not.toHaveProperty("signature");
    expect(jwks.keys[0]?.kid).toBe("vizier-test-key");
    expect(cardResponse.headers.get("Cache-Control")).toBe(
      "public, max-age=300",
    );
  });

  it("converges concurrent canonical and alias cold reads on one verified signature", async () => {
    const signingKey = await createTestSigningKey();
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(CACHE_MIGRATION);
      // Separate D1 facades emulate separate request contexts sharing storage,
      // without a process-memoized signature hiding the database race.
      const cards = await Promise.all(Array.from({ length: 8 }, (_, i) =>
        readPublicCard(signingKey, cacheDb(sqlite),
          i % 2 === 0 ? "/.well-known/agent-card.json" : "/.well-known/agent.json"),
      ));
      const first = cards[0]!;
      for (const card of cards) {
        expect(card).toEqual(first);
        await independentlyVerifyCard(card, signingKey);
      }
      expect(await readPublicCard(signingKey, cacheDb(sqlite))).toEqual(first);
      const rows = sqlite.prepare("SELECT * FROM public_agent_card_signatures").all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cache_key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        signature: cardSignature(first).signature,
      });
      expect(JSON.stringify(rows)).not.toContain(JSON.parse(signingKey).d as string);
    } finally { sqlite.close(); }
  });

  it("separates changed payloads and public key rotations even when kid is reused", async () => {
    const keyA = await createTestSigningKey();
    const keyB = await createTestSigningKey(); // same kid, different key material
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(CACHE_MIGRATION);
      const db = cacheDb(sqlite);
      const first = await readPublicCard(keyA, db);
      const rotated = await readPublicCard(keyB, db);
      expect(cardSignature(rotated).protected).toEqual(cardSignature(first).protected);
      expect(cardSignature(rotated).signature).not.toEqual(cardSignature(first).signature);
      await independentlyVerifyCard(first, keyA);
      await independentlyVerifyCard(rotated, keyB);
      const changed = await signAgentCard({
        ...createAgentCard(CANONICAL_ORIGIN), description: "Changed public content",
      }, keyB, db);
      expect(cardSignature(changed).signature).not.toEqual(cardSignature(rotated).signature);
      await independentlyVerifyCard(changed, keyB);
      expect(await readPublicCard(keyB, db)).toEqual(rotated);
      expect(sqlite.prepare("SELECT * FROM public_agent_card_signatures").all()).toHaveLength(3);
    } finally { sqlite.close(); }
  });

  it("verifies and repairs a corrupted stored signature, without returning it", async () => {
    const key = await createTestSigningKey();
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(CACHE_MIGRATION);
      const db = cacheDb(sqlite);
      await readPublicCard(key, db);
      const invalid = "A".repeat(86);
      sqlite.prepare("UPDATE public_agent_card_signatures SET signature = ?").run(invalid);
      const repaired = await readPublicCard(key, db);
      expect(cardSignature(repaired).signature).not.toEqual(invalid);
      await independentlyVerifyCard(repaired, key);
      expect(await readPublicCard(key, cacheDb(sqlite))).toEqual(repaired);
    } finally { sqlite.close(); }
  });

  it("preserves signed discovery if migration is missing or cache writes are unavailable", async () => {
    const key = await createTestSigningKey();
    const sqlite = new DatabaseSync(":memory:");
    try {
      // Table absent (migration not applied yet).
      const first = await readPublicCard(key, cacheDb(sqlite));
      await independentlyVerifyCard(first, key);
      sqlite.exec(CACHE_MIGRATION);
      sqlite.exec("PRAGMA query_only = ON");
      const noWrite = await readPublicCard(key, cacheDb(sqlite));
      await independentlyVerifyCard(noWrite, key);
      expect(sqlite.prepare("SELECT * FROM public_agent_card_signatures").all()).toHaveLength(0);
    } finally { sqlite.close(); }
  });

  it("does not persist cards for noncanonical origins or an absent signing key", async () => {
    const key = await createTestSigningKey();
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(CACHE_MIGRATION);
      const db = cacheDb(sqlite);
      const alternative = await handleHttpRequest(
        new Request("https://vizier.example/.well-known/agent-card.json"),
        { agentCardSigningKey: key, db },
      );
      expect(alternative.status).toBe(200);
      expect(await alternative.json()).toHaveProperty("signatures");
      const unconfigured = await readPublicCard("", db);
      expect(unconfigured).not.toHaveProperty("signatures");
      expect(sqlite.prepare("SELECT * FROM public_agent_card_signatures").all()).toHaveLength(0);
    } finally { sqlite.close(); }
  });

  it("does not hide an invalid private key behind its matching cached public metadata", async () => {
    const key = await createTestSigningKey();
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(CACHE_MIGRATION);
      const db = cacheDb(sqlite);
      await readPublicCard(key, db);
      const broken = JSON.stringify({ ...JSON.parse(key), d: "invalid-private-coordinate" });
      const response = await handleHttpRequest(
        new Request(CANONICAL_ORIGIN + "/.well-known/agent-card.json"),
        { agentCardSigningKey: broken, db },
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { code: "INTERNAL_ERROR" } });
    } finally { sqlite.close(); }
  });

  it("rejects malformed configured keys instead of serving an unsigned card", async () => {
    const response = await handleHttpRequest(
      new Request("https://vizier.example/.well-known/agent-card.json"),
      { agentCardSigningKey: "not-json" },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "INTERNAL_ERROR" },
    });
  });
});
