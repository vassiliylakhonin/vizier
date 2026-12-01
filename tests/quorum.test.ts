import { describe, expect, it } from "vitest";
import { computeActionHash, consumeQuorumProposal, getQuorumProposal, type QuorumProposal } from "../src/core/quorum";
import { verifyAction } from "../src/core/verify";
import { handleHttpRequest } from "../src/transport/http";
import type { TransportOptions } from "../src/transport/shared";
import type { VerificationRequest } from "../src/core/schemas";
import { quorumDatabase, quorumSigners } from "./helpers/quorum";

const API_KEY = "test-operator";
const agent = { id: "agent-1", owner: "engineering" };
const action = { type: "purchase", target: "supplier.example", parameters: { amount: 4, currency: "USD" } };
const constraints = { min_approvals: 2, require_distinct_owners: true };

function request(proposalId?: string): VerificationRequest {
  return {
    agent,
    principal: { id: "engineering" },
    action,
    authority: { allowed_actions: ["purchase"], constraints: { quorum: constraints } },
    context: { request_id: "test-quorum", timestamp: null, source: "rest", ...(proposalId ? { proposal_id: proposalId } : {}) },
  };
}

function call(options: TransportOptions, path: string, payload?: unknown) {
  return handleHttpRequest(new Request(`https://vizier.example${path}`, {
    method: payload === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json", "A2A-Version": "1.0" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }), options);
}

async function setup() {
  const db = quorumDatabase();
  const signers = await quorumSigners();
  const options = { apiKey: API_KEY, db, quorumApproverKeySource: signers.source };
  async function propose(): Promise<QuorumProposal> {
    const response = await call(options, "/v1/quorum/propose", { proposer: agent, action, constraints });
    expect(response.status).toBe(201);
    return response.json() as Promise<QuorumProposal>;
  }
  function submit(proposal: QuorumProposal, approval: unknown) {
    return call(options, "/v1/quorum/approve", { proposal_id: proposal.proposal_id, approval });
  }
  async function approve(proposal: QuorumProposal) {
    expect((await submit(proposal, await signers.vote(proposal))).status).toBe(200);
    expect(await (await submit(proposal, await signers.vote(proposal, "reviewer-2"))).json())
      .toMatchObject({ status: "APPROVED" });
  }
  return { db, signers, options, propose, submit, approve };
}

async function decisions(options: TransportOptions, body: VerificationRequest) {
  const rest = await call(options, "/v1/verify", body);
  const mcp = await call(options, "/mcp", {
    jsonrpc: "2.0", id: "mcp", method: "tools/call",
    params: { name: "vizier_verify_action", arguments: body },
  });
  const a2a = await call(options, "/message/send", {
    jsonrpc: "2.0", id: "a2a", method: "SendMessage",
    params: { message: { messageId: "a2a", role: "ROLE_USER", parts: [{ data: body }] } },
  });
  const mcpData = await mcp.json() as { result: { structuredContent: unknown } };
  const a2aData = await a2a.json() as { result: { task: { artifacts: { parts: { data: unknown }[] }[] } } };
  return [await rest.json(), mcpData.result.structuredContent, a2aData.result.task.artifacts[0]?.parts[0]?.data];
}

describe("signed, durable quorum", () => {
  it("hashes actions canonically and includes the reversible flag", async () => {
    expect(await computeActionHash(action)).toBe(await computeActionHash({
      ...action, parameters: { currency: "USD", amount: 4 },
    }));
    expect(await computeActionHash(action)).not.toBe(await computeActionHash({ ...action, is_reversible: false }));
  });

  it("requires a registered vote bound to the exact proposal", async () => {
    const { signers, propose, submit } = await setup();
    const proposal = await propose();
    const other = await propose();
    const signed = await signers.vote(proposal);
    const unsigned = { ...signed, signature: undefined };
    expect((await submit(proposal, unsigned)).status).toBe(400);
    expect((await submit(other, signed)).status).toBe(400);
    expect(await (await submit(proposal, signed)).json()).toMatchObject({ status: "PENDING" });
    expect(await (await submit(proposal, signed)).json()).toMatchObject({ status: "PENDING" });
  });

  it("preserves a signed veto through lookup and authorization", async () => {
    const { signers, options, propose, submit } = await setup();
    const proposal = await propose();
    expect(await (await submit(proposal, await signers.vote(proposal, "reviewer-2", "REJECT"))).json())
      .toMatchObject({ status: "REJECTED" });
    expect(await (await call(options, "/v1/verify", request(proposal.proposal_id))).json())
      .toMatchObject({ decision: "BLOCK", reason_codes: expect.arrayContaining(["QUORUM_REJECTED"]) });
  });

  it("only admits one concurrent request and preserves the consumed state", async () => {
    const { db, options, propose, approve, submit, signers } = await setup();
    const proposal = await propose();
    await approve(proposal);
    const results = await Promise.all(Array.from({ length: 5 }, async () =>
      (await call(options, "/v1/verify", request(proposal.proposal_id))).json() as Promise<{ decision: string }>));
    expect(results.filter(({ decision }) => decision === "ALLOW")).toHaveLength(1);
    expect(results.filter(({ decision }) => decision === "BLOCK")).toHaveLength(4);
    expect(await getQuorumProposal(db, proposal.proposal_id)).toMatchObject({ status: "CONSUMED" });
    expect((await submit(proposal, await signers.vote(proposal))).status).toBe(409);
  });

  it("refuses a claim after its verified vote deadline even while the proposal is open", async () => {
    const { db, propose, approve } = await setup();
    const proposal = await propose();
    await approve(proposal);
    const approved = await getQuorumProposal(db, proposal.proposal_id);
    expect(approved?.status).toBe("APPROVED");
    expect(await consumeQuorumProposal(db, approved!, Date.now() - 1)).toBe(false);
    expect(await getQuorumProposal(db, proposal.proposal_id)).toMatchObject({ status: "APPROVED" });
  });

  it("blocks when the request attempts to use approvals outside the durable store", async () => {
    expect(await verifyAction(request(), { trustedAuthority: true })).toMatchObject({
      decision: "BLOCK", reason_codes: expect.arrayContaining(["QUORUM_NOT_MET"]),
    });
  });

  it("checks DLP on REST, MCP and A2A with the same sanitized fixture", async () => {
    const body = request();
    body.authority = { allowed_actions: ["purchase"], constraints: {} };
    body.action = { ...action, parameters: { test_fixture: "-----BEGIN PRIVATE KEY-----" } };
    const results = await decisions({ apiKey: API_KEY }, body);
    for (const result of results) expect(result).toMatchObject({
      decision: "BLOCK", policy_results: expect.arrayContaining([expect.objectContaining({ rule_id: "security.dlp" })]),
    });
  });

  it("returns a normal evaluation when quorum was not requested", async () => {
    const body = request();
    body.authority = { allowed_actions: ["purchase"], constraints: {} };
    for (const result of await decisions({ apiKey: API_KEY }, body)) {
      expect(result).toMatchObject({ decision: "ALLOW" });
    }
  });
});
