import {
  evaluateDlp, evaluateEdgeCircuitBreaker, evaluateNumericConsistency, evaluateSanctions,
  type VerificationRequest,
} from "../core/index";
import { consumeQuorumProposal, evaluateQuorum, getQuorumProposal, quorumDenied } from "../core/quorum";
import { verifyWithGrantLifecycle } from "./grant-lifecycle";
import { resolvePrincipalKeys, resolveQuorumApproverKeys, resolveSignedGrantMode, type TransportOptions } from "./shared";

export async function verifyTransportAction(
  request: VerificationRequest,
  options: TransportOptions,
  mode: { readonly enforce: boolean; readonly organization?: string; readonly demo?: boolean },
) {
  const constraints = request.authority.constraints;
  const db = options.db;
  const proposalId = request.context.proposal_id;
  const [circuitBreaker, sanctions, proposal] = await Promise.all([
    mode.enforce && options.circuitBreakerKv
      ? evaluateEdgeCircuitBreaker(options.circuitBreakerKv, request, { organization: mode.organization })
      : undefined,
    constraints.sanctions_screening !== false ? evaluateSanctions(request, mode.enforce ? options.circuitBreakerKv : undefined) : undefined,
    constraints.quorum !== undefined && mode.enforce && mode.organization === undefined && db && proposalId
      ? getQuorumProposal(db, proposalId)
      : null,
  ]);
  const quorum = constraints.quorum === undefined ? undefined
    : proposal === null ? quorumDenied("QUORUM_NOT_MET")
    : await evaluateQuorum(proposal, {
      purpose: "verification", agent: request.agent, action: request.action, constraints: constraints.quorum,
    }, resolveQuorumApproverKeys(options));
  const validUntilMs = quorum?.validUntilMs;
  return verifyWithGrantLifecycle(
    request,
    {
      trustedAuthority: mode.enforce,
      principalKeys: mode.demo ? undefined : resolvePrincipalKeys(options),
      signedGrantMode: mode.demo ? "required" : resolveSignedGrantMode(options),
      circuitBreaker,
      sanctions,
      dlp: constraints.dlp_screening !== false ? evaluateDlp(request) : undefined,
      numericConsistency: constraints.numeric_consistency === true ? evaluateNumericConsistency(request) : undefined,
      quorum,
    },
    options,
    {
      enforce: mode.enforce,
      ...(db && proposal && validUntilMs !== undefined
        ? { claimQuorum: () => consumeQuorumProposal(db, proposal, validUntilMs) }
        : {}),
    },
  );
}
