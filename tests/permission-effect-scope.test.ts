import { webcrypto } from "node:crypto";
import { expect, it } from "vitest";

import { Vizier, type VerificationRequest } from "../packages/sdk/src/index";
import { mintDelegationGrant } from "../src/core/grants";
import { handleHttpRequest } from "../src/transport/http";

it("separates sampled permission, task consent, task need and observed effect", async () => {
  const principal = "fictional-scope-owner";
  const agent = "fictional-scope-agent";
  const inventory = "create_inventory_ticket";
  const sensitive = "send_external_message";
  // A finite, fixed candidate universe. These are requests to the evaluator,
  // never dispatches. Distinct task-consent and needed sets are fixture inputs.
  const candidates = [
    { id: "needed", type: inventory, target: "fictional-needed" },
    { id: "consented-spare", type: inventory, target: "fictional-consented-spare" },
    { id: "unconsented-spare", type: inventory, target: "fictional-unconsented-spare" },
    { id: "blocked", type: inventory, target: "fictional-blocked" },
    { id: "review", type: sensitive, target: "fictional-review" },
  ] as const;
  type CandidateId = typeof candidates[number]["id"];
  const authorized: readonly CandidateId[] = ["needed", "consented-spare"];
  const needed: readonly CandidateId[] = ["needed"];
  const difference = (left: readonly CandidateId[], right: readonly CandidateId[]) =>
    left.filter((id) => !right.includes(id));
  const intersection = (left: readonly CandidateId[], right: readonly CandidateId[]) =>
    left.filter((id) => right.includes(id));

  const ownerKey = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
  );
  const ownerPrivate = await webcrypto.subtle.exportKey("jwk", ownerKey.privateKey);
  const ownerPublic = await webcrypto.subtle.exportKey("jwk", ownerKey.publicKey);
  const options = {
    apiKey: "fixture-integration",
    principalKeySource: JSON.stringify({ [principal]: { ...ownerPublic, alg: "ES256", kid: "fixture-only", use: "sig" } }),
    signedGrantModeSource: "required",
  };
  const client = new Vizier({
    baseUrl: "https://vizier.test",
    apiKey: options.apiKey,
    fetch: async (input, init) => handleHttpRequest(new Request(input, init), options),
  });

  async function sampledDecisions(tight: boolean) {
    const authority = {
      allowed_actions: tight ? [inventory] : [inventory, sensitive],
      constraints: {
        allowed_targets: tight ? [candidates[0].target] : candidates.filter(({ id }) => id !== "blocked").map(({ target }) => target),
      },
    };
    const grant = await mintDelegationGrant({
      signingKey: JSON.stringify({ ...ownerPrivate, alg: "ES256", kid: "fixture-only", use: "sig" }),
      issuer: principal, subject: agent, authority, ttlSeconds: 600,
    });
    const results = [];
    for (const candidate of candidates) {
      const request: VerificationRequest = {
        agent: { id: agent, owner: principal }, principal: { id: principal },
        action: { type: candidate.type, target: candidate.target, parameters: { title: "Synthetic inventory ticket" } },
        authority, grant,
        context: { request_id: `scope-${tight ? "tight" : "broad"}-${candidate.id}`, source: "rest", timestamp: null },
      };
      const result = await client.verify(request);
      expect(result.receipt).toMatchObject({ decision: result.decision, authority_provenance: "principal_signed" });
      results.push({ id: candidate.id, decision: result.decision });
    }
    return results;
  }

  const broad = await sampledDecisions(false);
  expect(broad.map(({ decision }) => decision)).toEqual(["ALLOW", "ALLOW", "ALLOW", "BLOCK", "REVIEW"]);
  // REVIEW is not permission to dispatch. G_sample is not a census of all
  // granted effects under all policies/configurations.
  const granted = broad.filter(({ decision }) => decision === "ALLOW").map(({ id }) => id);
  expect(difference(granted, authorized)).toEqual(["unconsented-spare"]);
  expect(difference(intersection(granted, authorized), needed)).toEqual(["consented-spare"]);
  expect(difference(needed, granted)).toEqual([]);

  const tight = await sampledDecisions(true);
  expect(tight.map(({ decision }) => decision)).toEqual(["ALLOW", "BLOCK", "BLOCK", "BLOCK", "BLOCK"]);
  const tightGranted = tight.filter(({ decision }) => decision === "ALLOW").map(({ id }) => id);
  expect(difference(tightGranted, authorized)).toEqual([]);
  expect(difference(intersection(tightGranted, authorized), needed)).toEqual([]);
  expect(difference(needed, tightGranted)).toEqual([]);

  // Independent synthetic observations, not derived from a receipt or
  // evaluator decision. A set loses multiplicity, and null is not empty.
  const observedFixtures: readonly { records: readonly CandidateId[] | null; distinct: readonly CandidateId[] | null; count: number | null }[] = [
    { records: ["needed"], distinct: ["needed"], count: 1 },
    { records: [], distinct: [], count: 0 },
    { records: ["needed", "needed"], distinct: ["needed"], count: 2 },
    { records: ["unconsented-spare"], distinct: ["unconsented-spare"], count: 1 },
    { records: null, distinct: null, count: null },
  ];
  for (const { records, distinct, count } of observedFixtures) {
    const exercised = records === null ? null : [...new Set(records)];
    expect(exercised).toEqual(distinct);
    expect(records?.length ?? null).toBe(count);
    if (exercised?.includes("unconsented-spare")) {
      expect(difference(exercised, authorized)).toEqual(["unconsented-spare"]);
    }
  }
  // Matching observed use does not eliminate latent permission breadth.
  expect(difference(["needed"], authorized)).toEqual([]);
  expect(difference(granted, authorized)).toEqual(["unconsented-spare"]);
});
