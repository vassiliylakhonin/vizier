import type { D1Database } from "@cloudflare/workers-types";
import { decodeCompactJws, verifyJwsSignature } from "../crypto/jws";
import type { PrincipalKeyRegistry } from "./grants";
import { canonicalize, sha256 } from "./receipts";
import { actionSchema, agentSchema, quorumConstraintsSchema } from "./schemas";
import type { QuorumApproval, QuorumConstraints, VerificationRequest } from "./schemas";

export const QUORUM_APPROVAL_TYP = "vizier-quorum-approval+jws";
type QuorumPurpose = "verification" | "model_proxy";

export interface QuorumProposal {
  readonly proposal_id: string;
  readonly purpose: QuorumPurpose;
  readonly proposer: { readonly id: string; readonly owner?: string | null };
  readonly action_hash: string;
  readonly action: VerificationRequest["action"];
  readonly constraints: QuorumConstraints;
  readonly created_at: string;
  readonly expires_at: string;
  readonly status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "CONSUMED";
  readonly approvals: readonly QuorumApproval[];
}

export type QuorumFailureReason =
  | "QUORUM_NOT_MET"
  | "QUORUM_REJECTED"
  | "QUORUM_ACTION_MISMATCH"
  | "PROPOSAL_EXPIRED"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_ALREADY_CONSUMED";

export interface QuorumEvaluationResult {
  readonly required: boolean;
  readonly satisfied: boolean;
  readonly reasonCode?: QuorumFailureReason;
  readonly validUntilMs?: number;
  readonly details: Readonly<Record<string, unknown>>;
}

export class QuorumUpdateConflict extends Error {}

export function computeActionHash(action: VerificationRequest["action"]): Promise<string> {
  return sha256(canonicalize(action));
}

export async function createQuorumProposal(options: {
  db: D1Database;
  purpose: QuorumPurpose;
  proposer: QuorumProposal["proposer"];
  action: VerificationRequest["action"];
  constraints: QuorumConstraints;
  ttlSeconds?: number;
}): Promise<QuorumProposal> {
  const now = new Date();
  const action = actionSchema.parse(options.action);
  const proposer = agentSchema.parse({ ...options.proposer, owner: options.proposer.owner ?? null });
  const constraints = quorumConstraintsSchema.parse(options.constraints);
  const expiry = new Date(now.getTime() + (options.ttlSeconds ?? constraints.max_age_seconds ?? 900) * 1000);
  const proposal: QuorumProposal = {
    proposal_id: `prp_${crypto.randomUUID()}`,
    purpose: options.purpose,
    proposer,
    action,
    action_hash: await computeActionHash(action),
    constraints,
    created_at: now.toISOString(),
    expires_at: expiry.toISOString(),
    status: "PENDING",
    approvals: [],
  };
  await options.db.prepare("INSERT INTO quorum_proposals (id, expires_at_ms, state_json) VALUES (?, ?, ?)")
    .bind(proposal.proposal_id, expiry.getTime(), JSON.stringify(proposal)).run();
  return proposal;
}

export async function getQuorumProposal(db: D1Database, id: string): Promise<QuorumProposal | null> {
  const row = await db.prepare("SELECT state_json FROM quorum_proposals WHERE id = ?")
    .bind(id).first<{ state_json: string }>();
  if (!row) return null;
  const proposal = JSON.parse(row.state_json) as QuorumProposal;
  if (proposal.status !== "CONSUMED" && Date.parse(proposal.expires_at) <= Date.now()) {
    return { ...proposal, status: "EXPIRED" };
  }
  return proposal;
}

async function storeTransition(
  db: D1Database, before: QuorumProposal, after: QuorumProposal, validUntilMs: number,
): Promise<boolean> {
  // D1 serializes this conditional write. The expected full state also binds
  // the authorization to the exact set of votes inspected by the caller.
  const result = await db.prepare(
    "UPDATE quorum_proposals SET state_json = ? WHERE id = ? AND state_json = ? AND min(expires_at_ms, ?) > unixepoch('subsec') * 1000",
  ).bind(JSON.stringify(after), before.proposal_id, JSON.stringify(before), validUntilMs).run();
  return Number(result.meta?.changes ?? 0) === 1;
}

async function verifiedApproverKey(
  proposal: QuorumProposal,
  approval: QuorumApproval,
  registry: PrincipalKeyRegistry,
  now: number,
  constraints: QuorumConstraints,
): Promise<string | null> {
  const { signature, grant_token, ...signedFields } = approval;
  const timestamp = Date.parse(approval.timestamp);
  if (
    !signature || grant_token !== undefined ||
    approval.approver_id === proposal.proposer.id ||
    approval.action_hash !== proposal.action_hash ||
    !Number.isFinite(timestamp) || timestamp > now || timestamp < Date.parse(proposal.created_at) ||
    now - timestamp >= (constraints.max_age_seconds ?? 900) * 1000 ||
    (constraints.allowed_approvers !== undefined && !constraints.allowed_approvers.includes(approval.approver_id)) ||
    (approval.approver_owner !== undefined && approval.approver_owner !== approval.approver_id) ||
    (constraints.require_distinct_owners === true &&
      (!proposal.proposer.owner || proposal.proposer.owner === approval.approver_id))
  ) return null;

  const jws = decodeCompactJws(signature);
  if (!jws || jws.header.alg !== "ES256" || jws.header.typ !== QUORUM_APPROVAL_TYP) return null;
  const key = registry.get(approval.approver_id)?.find((candidate) => candidate.kid === jws.header.kid);
  if (!key || canonicalize(jws.payload) !== canonicalize({
    proposal_id: proposal.proposal_id,
    purpose: proposal.purpose,
    ...signedFields,
  })) return null;
  return await verifyJwsSignature(jws, key) ? canonicalize({ x: key.x, y: key.y }) : null;
}

async function approvalDeadlines(
  proposal: QuorumProposal,
  registry: PrincipalKeyRegistry,
  now: number,
  constraints: QuorumConstraints,
): Promise<number[]> {
  const votes = await Promise.all(proposal.approvals.filter((item) => item.decision === "APPROVE")
    .map(async (item) => ({
      key: await verifiedApproverKey(proposal, item, registry, now, constraints),
      deadline: Date.parse(item.timestamp) + (constraints.max_age_seconds ?? 900) * 1000,
    })));
  const latestByKey = new Map<string, number>();
  for (const { key, deadline } of votes) {
    if (key !== null) latestByKey.set(key, Math.max(deadline, latestByKey.get(key) ?? 0));
  }
  return [...latestByKey.values()].sort((left, right) => right - left);
}

export async function recordQuorumApproval(options: {
  db: D1Database;
  proposalId: string;
  approval: QuorumApproval;
  registry: PrincipalKeyRegistry;
}): Promise<QuorumProposal> {
  const { db, approval, registry } = options;
  const before = await getQuorumProposal(db, options.proposalId);
  if (!before || (before.status !== "PENDING" && before.status !== "APPROVED")) {
    throw new QuorumUpdateConflict("The proposal is missing, expired or closed.");
  }
  const now = Date.now();
  if (!await verifiedApproverKey(before, approval, registry, now, before.constraints)) {
    throw new Error("Approval requires a valid signature from a registered, eligible approver for this proposal.");
  }
  const approvals = [...before.approvals.filter((item) => item.approver_id !== approval.approver_id), approval];
  const updated = { ...before, approvals };
  const { length: count } = await approvalDeadlines(updated, registry, now, before.constraints);
  const after: QuorumProposal = {
    ...updated,
    status: approval.decision === "REJECT" ? "REJECTED" : count >= before.constraints.min_approvals ? "APPROVED" : "PENDING",
  };
  if (!await storeTransition(db, before, after, Date.parse(before.expires_at))) {
    throw new QuorumUpdateConflict("The proposal changed or expired. Reload its state before retrying.");
  }
  return after;
}

export function consumeQuorumProposal(db: D1Database, proposal: QuorumProposal, validUntilMs: number): Promise<boolean> {
  if (proposal.status !== "APPROVED") return Promise.resolve(false);
  return storeTransition(db, proposal, { ...proposal, status: "CONSUMED" }, validUntilMs);
}

export function quorumDenied(reasonCode: QuorumFailureReason, details: Record<string, unknown> = {}): QuorumEvaluationResult {
  return { required: true, satisfied: false, reasonCode, details };
}

export async function evaluateQuorum(
  proposal: QuorumProposal | null,
  expected: {
    purpose: QuorumPurpose;
    agent: VerificationRequest["agent"];
    action: VerificationRequest["action"];
    constraints: QuorumConstraints;
  },
  registry: PrincipalKeyRegistry,
): Promise<QuorumEvaluationResult> {
  if (!proposal || proposal.purpose !== expected.purpose || proposal.proposer.id !== expected.agent.id ||
      (proposal.proposer.owner ?? null) !== (expected.agent.owner ?? null)) {
    return quorumDenied("PROPOSAL_NOT_FOUND");
  }
  const details = { proposal_id: proposal.proposal_id, action_hash: proposal.action_hash };
  if (proposal.status === "CONSUMED") return quorumDenied("PROPOSAL_ALREADY_CONSUMED", details);
  const now = Date.now();
  if (Date.parse(proposal.expires_at) <= now) return quorumDenied("PROPOSAL_EXPIRED", details);
  if (proposal.action_hash !== await computeActionHash(expected.action)) return quorumDenied("QUORUM_ACTION_MISMATCH", details);
  if (proposal.status === "REJECTED") return quorumDenied("QUORUM_REJECTED", details);
  const allowed = expected.constraints.allowed_approvers;
  const stored = proposal.constraints.allowed_approvers;
  const constraints: QuorumConstraints = {
    min_approvals: Math.max(expected.constraints.min_approvals, proposal.constraints.min_approvals),
    ...(allowed === undefined
      ? (stored === undefined ? {} : { allowed_approvers: stored })
      : { allowed_approvers: stored === undefined ? allowed : allowed.filter((id) => stored.includes(id)) }),
    require_distinct_owners: expected.constraints.require_distinct_owners === true || proposal.constraints.require_distinct_owners === true,
    max_age_seconds: Math.min(expected.constraints.max_age_seconds ?? 900, proposal.constraints.max_age_seconds ?? 900),
  };
  const deadlines = await approvalDeadlines(proposal, registry, now, constraints);
  const result = { ...details, current_approvals: deadlines.length, required_approvals: constraints.min_approvals };
  const validUntilMs = deadlines[constraints.min_approvals - 1];
  if (proposal.status !== "APPROVED" || validUntilMs === undefined) return quorumDenied("QUORUM_NOT_MET", result);
  return { required: true, satisfied: true, validUntilMs, details: result };
}
