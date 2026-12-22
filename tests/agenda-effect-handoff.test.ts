import { createHash, webcrypto } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { Vizier, type VerificationRequest } from "../packages/sdk/src/index";
import { mintDelegationGrant } from "../src/core/grants";
import { handleHttpRequest } from "../src/transport/http";

const requestedTarget = "fictional-queue-a";
const title = "Add toner to the inventory list";
const principal = "fictional-inventory-owner";
const agent = "fictional-inventory-agent";
const action = { type: "create_inventory_ticket", target: requestedTarget, parameters: { title } };
const authority = { allowed_actions: [action.type], constraints: { allowed_targets: [requestedTarget] } };
const fingerprint = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

it.each([
  ["matching", requestedTarget, true],
  ["wrong-target", "fictional-queue-b", true],
  ["no-export", requestedTarget, false],
] as const)("keeps Vizier ALLOW and executor HTTP 200 distinct from %s effect evidence",
  async (scenario, committedTarget, exportAvailable) => {
    const ownerKey = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const ownerPrivate = await webcrypto.subtle.exportKey("jwk", ownerKey.privateKey);
    const ownerPublic = await webcrypto.subtle.exportKey("jwk", ownerKey.publicKey);
    const grant = await mintDelegationGrant({
      signingKey: JSON.stringify({ ...ownerPrivate, alg: "ES256", kid: "fixture-only", use: "sig" }),
      issuer: principal, subject: agent, authority, ttlSeconds: 600,
    });
    const operationId = `synthetic-inventory-${scenario}`;
    const request: VerificationRequest = {
      agent: { id: agent, owner: principal }, principal: { id: principal }, action, authority,
      context: { request_id: operationId, source: "rest", timestamp: null }, grant,
    };
    // The fetch adapter reaches the real REST handler, not the network.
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
    const decision = await client.authorize(request);
    expect(decision).toMatchObject({
      decision: "ALLOW",
      receipt: { decision: "ALLOW", authority_provenance: "principal_signed" },
    });

    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE recorded_tickets (operation_id TEXT NOT NULL, target_ref TEXT NOT NULL, title TEXT NOT NULL)");
      // Simulate an executor mapping defect after authorization. Acknowledgement
      // is deliberately identical across all executions and contains no target.
      function fakeExecutor(): Response {
        db.prepare("INSERT INTO recorded_tickets VALUES (?, ?, ?)").run(operationId, committedTarget, title);
        return Response.json({ status: "completed" });
      }

      const ack = fakeExecutor();
      expect(ack.status).toBe(200);
      expect(await ack.json()).toEqual({ status: "completed" });

      const scope = { operation_id: operationId, effect_kind: "inventory_ticket_created", target_ref: requestedTarget };
      const expected = {
        schema: "agenda.effect-expectation.v1", scope,
        expected_effect: "exactly_one", effect_fingerprint: fingerprint(action.parameters.title),
      };
      // Read by operation ID (not target); filtering by the approved target
      // would hide a misplaced write and turn it into apparent absence.
      const observedRows = exportAvailable ? db.prepare(
        "SELECT rowid AS record_id, operation_id, target_ref, title FROM recorded_tickets WHERE operation_id = ?",
      ).all(operationId) : null;
      const records = observedRows?.map((row) => {
        if (typeof row.operation_id !== "string" || typeof row.target_ref !== "string" || typeof row.title !== "string") {
          throw new Error("Unexpected fixture export row");
        }
        return {
          record_id: String(row.record_id), operation_id: row.operation_id, target_ref: row.target_ref,
          effect_kind: scope.effect_kind, effect_fingerprint: fingerprint(row.title),
        };
      }) ?? null;
      const observed = {
        schema: "agenda.effect-observation.v1", scope,
        status: exportAvailable ? "complete" : "unavailable", records,
      };
      if (exportAvailable) {
        expect(records).toHaveLength(1);
        expect(records?.[0]).toMatchObject({
          target_ref: committedTarget, operation_id: operationId, effect_fingerprint: expected.effect_fingerprint,
        });
      } else {
        expect(records).toBeNull();
      }

      const outputDir = process.env.VIZIER_AGENDA_EFFECT_DIR;
      if (outputDir) {
        writeFileSync(join(outputDir, `ticket-${scenario}-expected.json`), JSON.stringify(expected), { flag: "wx" });
        writeFileSync(join(outputDir, `ticket-${scenario}-observed.json`), JSON.stringify(observed), { flag: "wx" });
      }
    } finally {
      db.close();
    }
  });
