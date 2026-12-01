import type { D1Database } from "@cloudflare/workers-types";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parsePrincipalKeyRegistry } from "../../src/core/grants";
import { QUORUM_APPROVAL_TYP, type QuorumProposal } from "../../src/core/quorum";
import { publicJwkFromPrivate, signCompactJws } from "../../src/crypto/jws";
import type { QuorumApproval } from "../../src/core/schemas";

export function quorumDatabase(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  return {
    prepare(sql: string) {
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async first() { return sqlite.prepare(sql).get(...values) ?? null; },
            async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }; },
          };
        },
      };
    },
  } as unknown as D1Database;
}

export async function quorumSigners() {
  const secrets = new Map<string, string>();
  const publicKeys: Record<string, unknown> = {};
  for (const id of ["reviewer-1", "reviewer-2"]) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const key = JSON.stringify({ ...jwk, kid: id, alg: "ES256", use: "sig" });
    secrets.set(id, key);
    publicKeys[id] = publicJwkFromPrivate(key);
  }
  const source = JSON.stringify(publicKeys);
  return {
    source,
    registry: parsePrincipalKeyRegistry(source),
    async vote(proposal: QuorumProposal, id = "reviewer-1", decision: QuorumApproval["decision"] = "APPROVE") {
      const approval = {
        approver_id: id,
        action_hash: proposal.action_hash,
        timestamp: new Date().toISOString(),
        decision,
      };
      const signature = await signCompactJws({
        proposal_id: proposal.proposal_id, purpose: proposal.purpose, ...approval,
      }, secrets.get(id)!, QUORUM_APPROVAL_TYP);
      return { ...approval, signature };
    },
  };
}
