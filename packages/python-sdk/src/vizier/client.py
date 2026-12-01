from __future__ import annotations
import json
import urllib.request
import urllib.error
from urllib.parse import urlsplit
from typing import Any, Dict, List, Optional, Union

from .models import (
    Action,
    Agent,
    Authority,
    AuthorityConstraints,
    Context,
    Principal,
    QuorumApproval,
    QuorumConstraints,
    QuorumProposal,
    VerificationRequest,
    VerificationResponse,
)
from .canonical import sha256_canonical_json
from .receipt_jws import ReceiptCryptoUnavailable, verify_receipt_jws

class VizierError(Exception):
    def __init__(self, message: str, status: int = 0, code: str = "ERROR", details: Any = None):
        super().__init__(f"[{code}] {message} (HTTP {status})")
        self.message = message
        self.status = status
        self.code = code
        self.details = details

class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class VizierClient:
    """
    Official Vizier Authorization & Governance Client for AI Agents.
    Zero external dependencies required (uses Python standard library).
    """

    def __init__(
        self,
        base_url: str = "https://vizier.vassiliy-lakhonin.workers.dev",
        api_key: Optional[str] = None,
        timeout: float = 5.0,
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    def _get_headers(self) -> Dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "vizier-guard-python/0.3.5",
        }
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def _open(self, request: urllib.request.Request):
        origin = urlsplit(request.full_url)
        local = origin.hostname in ("127.0.0.1", "::1", "localhost")
        if (origin.scheme != "https" and not (origin.scheme == "http" and local)) or origin.username or origin.password:
            raise ValueError("Use an HTTPS Vizier origin or a loopback server.")
        return urllib.request.build_opener(_RejectRedirects).open(request, timeout=self.timeout)

    def _fetch_jwks(self) -> Dict[str, Any]:
        url = f"{self.base_url}/.well-known/jwks.json"
        try:
            req = urllib.request.Request(url, headers={"Accept": "application/json"}, method="GET")
            with self._open(req) as resp:
                contents = resp.read(65537)
                if len(contents) > 65536:
                    raise ValueError("The published key document is too large.")
                return json.loads(contents.decode("utf-8"))
        except (OSError, ValueError) as err:
            raise VizierError(
                message=f"Could not fetch published keys to verify receipt_jws: {err}",
                status=0,
                code="RECEIPT_KEYS_UNAVAILABLE",
            ) from err

    def _request(
        self,
        path: str,
        data: Dict[str, Any],
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        url = f"{self.base_url}{path}"
        headers = self._get_headers()
        if extra_headers:
            headers.update(extra_headers)
        payload_bytes = json.dumps(data).encode("utf-8")
        req = urllib.request.Request(url, data=payload_bytes, headers=headers, method="POST")

        try:
            with self._open(req) as response:
                body = response.read().decode("utf-8")
                return json.loads(body)
        except urllib.error.HTTPError as err:
            try:
                body = err.read().decode("utf-8")
                err_data = json.loads(body)
                err_info = err_data.get("error", {})
                msg = err_info.get("message", "Request failed")
                code = err_info.get("code", "REQUEST_FAILED")
                details = err_info.get("details")
            except Exception:
                msg = err.reason
                code = "HTTP_ERROR"
                details = None
            raise VizierError(message=msg, status=err.code, code=code, details=details) from err
        except urllib.error.URLError as err:
            raise VizierError(message=str(err.reason), status=0, code="CONNECTION_FAILED") from err
        except Exception as err:
            raise VizierError(message=str(err), status=0, code="UNKNOWN_ERROR") from err

    def verify(
        self,
        request: Union[VerificationRequest, Dict[str, Any]],
        verify_receipt_hash: bool = True,
        request_receipt_jws: bool = False,
        require_receipt_jws: bool = False,
    ) -> VerificationResponse:
        """
        Submit a proposed agent action to Vizier for deterministic authorization.
        Returns VerificationResponse with decision: ALLOW, REVIEW, or BLOCK.

        If the response carries a ``receipt_jws`` it is verified against the
        published JWKS and must sign exactly the returned receipt, otherwise
        VizierError(code="RECEIPT_SIGNATURE_INVALID") is raised. A response
        without ``receipt_jws`` is accepted as before. Set
        ``request_receipt_jws=True`` to ask the service to sign (header
        ``X-Vizier-Receipt: jws``). Verification needs ``cryptography``
        (``pip install vizier-guard[receipts]``); without it a signed response
        fails closed with code RECEIPT_VERIFICATION_UNAVAILABLE.

        Set ``require_receipt_jws=True`` to refuse a response that carries no
        ``receipt_jws``: VizierError(code="RECEIPT_SIGNATURE_REQUIRED") is
        raised instead of trusting an unsigned receipt. It implies
        ``request_receipt_jws=True``. The default is unchanged.
        """
        if require_receipt_jws:
            request_receipt_jws = True
        payload: Dict[str, Any]
        if isinstance(request, VerificationRequest):
            payload = request.to_dict()
        elif isinstance(request, dict):
            payload = request
        else:
            raise TypeError("request must be VerificationRequest or dict")

        # Force source="rest" for client calls
        if "context" not in payload or payload["context"] is None:
            payload["context"] = {"source": "rest"}
        else:
            payload["context"]["source"] = "rest"

        raw_response = self._request(
            "/v1/verify",
            payload,
            {"X-Vizier-Receipt": "jws"} if request_receipt_jws else None,
        )
        resp = VerificationResponse.from_dict(raw_response)

        receipt_jws = raw_response.get("receipt_jws")
        if require_receipt_jws and not receipt_jws:
            raise VizierError(
                message="The response carries no receipt_jws and require_receipt_jws is set.",
                status=200,
                code="RECEIPT_SIGNATURE_REQUIRED",
            )
        if receipt_jws is not None:
            try:
                ok = verify_receipt_jws(receipt_jws, raw_response.get("receipt"), self._fetch_jwks())
            except ReceiptCryptoUnavailable as err:
                raise VizierError(
                    message=str(err), status=200, code="RECEIPT_VERIFICATION_UNAVAILABLE"
                ) from err
            if not ok:
                raise VizierError(
                    message="The signed receipt does not verify against the published keys or does not match the returned receipt.",
                    status=200,
                    code="RECEIPT_SIGNATURE_INVALID",
                )
            resp.receipt_jws = receipt_jws

        # Cryptographic digest and receipt integrity check
        if verify_receipt_hash:
            expected_hash = sha256_canonical_json(payload)
            if resp.receipt.request_hash != expected_hash:
                raise VizierError(
                    message=f"Receipt hash mismatch: expected {expected_hash}, got {resp.receipt.request_hash}",
                    status=200,
                    code="HASH_MISMATCH",
                )

        return resp

    def screen_sanctions(
        self,
        query: str,
    ) -> Dict[str, Any]:
        """
        Screen an entity, domain, crypto address, or IBAN against built-in and custom sanctions lists.
        Returns a dict with 'query', 'clean' (bool), and optional 'match' dict.
        """
        return self._request("/v1/sanctions/screen", {"query": query})

    def screen_sanctions_entity(
        self,
        entity_name: str,
        shareholders: List[Dict[str, Any]],
        threshold_percentage: Optional[float] = None,
        country: Optional[str] = None,
        lei: Optional[str] = None,
        registration_number: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Screen an entity under the OFAC 50% Rule and evaluate aggregate beneficial ownership.
        Returns a dict with 'clean' (bool), 'violation' (bool), 'aggregate_blocked_percentage', and 'blocked_shareholders'.
        """
        payload: Dict[str, Any] = {
            "entity_name": entity_name,
            "shareholders": shareholders,
        }
        if threshold_percentage is not None:
            payload["threshold_percentage"] = threshold_percentage
        if country is not None:
            payload["country"] = country
        if lei is not None:
            payload["lei"] = lei
        if registration_number is not None:
            payload["registration_number"] = registration_number
        return self._request("/v1/sanctions/screen-entity", payload)

    def scan_numeric_consistency(
        self,
        text: Optional[str] = None,
        parameters: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Compare labeled numbers and recompute upside, not factual truth.

        No authorization is granted. An optional scan receipt is returned as an
        opaque token and is not verified by this method.
        """
        if text is None and parameters is None:
            raise ValueError("Either text or parameters must be provided")
        payload: Dict[str, Any] = {}
        if text is not None:
            payload["text"] = text
        if parameters is not None:
            payload["parameters"] = parameters
        return self._request("/v1/numeric-consistency/scan", payload)

    def scan_dlp(
        self,
        text: Optional[str] = None,
        parameters: Optional[Dict[str, Any]] = None,
        allowed_categories: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """
        Scan text or parameters for secrets (API keys, private keys, JWTs) and PII (credit cards, SSNs).
        Returns a dict with 'clean' (bool), 'findings' (list), and 'total_leaks_prevented' (int).
        """
        payload: Dict[str, Any] = {}
        if text is not None:
            payload["text"] = text
        if parameters is not None:
            payload["parameters"] = parameters
        if allowed_categories is not None:
            payload["allowed_categories"] = allowed_categories
        return self._request("/v1/dlp/scan", payload)

    def propose_quorum(
        self,
        action_type: str,
        target: str,
        parameters: Optional[Dict[str, Any]] = None,
        min_approvals: int = 1,
        allowed_approvers: Optional[List[str]] = None,
        require_distinct_owners: Optional[bool] = None,
        proposer_id: str = "agent",
        proposer_owner: Optional[str] = None,
        ttl_seconds: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Propose a critical action for multi-agent quorum review and approval.
        """
        payload: Dict[str, Any] = {
            "proposer": {"id": proposer_id, "owner": proposer_owner},
            "action": {
                "type": action_type,
                "target": target,
                "parameters": parameters or {},
            },
            "constraints": {
                "min_approvals": min_approvals,
            },
        }
        if allowed_approvers is not None:
            payload["constraints"]["allowed_approvers"] = allowed_approvers
        if require_distinct_owners is not None:
            payload["constraints"]["require_distinct_owners"] = require_distinct_owners
        if ttl_seconds is not None:
            payload["ttl_seconds"] = ttl_seconds
        return self._request("/v1/quorum/propose", payload)

    def approve_quorum(
        self,
        proposal_id: str,
        approver_id: str,
        action_hash: str,
        decision: str = "APPROVE",
        approver_owner: Optional[str] = None,
        notes: Optional[str] = None,
        timestamp: Optional[str] = None,
        *,
        signature: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Submit a vote already signed by the enrolled approver."""

        import datetime
        ts = timestamp or datetime.datetime.now(datetime.timezone.utc).isoformat()
        approval: Dict[str, Any] = {
            "approver_id": approver_id,
            "action_hash": action_hash,
            "timestamp": ts,
            "decision": decision,
        }
        if approver_owner is not None:
            approval["approver_owner"] = approver_owner
        if notes is not None:
            approval["notes"] = notes
        if signature is not None:
            approval["signature"] = signature
        return self._request(
            "/v1/quorum/approve",
            {"proposal_id": proposal_id, "approval": approval},
        )

    def get_quorum_proposal(self, proposal_id: str) -> Dict[str, Any]:
        """
        Query current status and approval records for a quorum proposal.
        """
        url = f"{self.base_url}/v1/quorum/proposals/{proposal_id}"
        req = urllib.request.Request(url, headers=self._get_headers(), method="GET")
        try:
            with self._open(req) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            raise VizierError(raw, status=e.code)

    def check(
        self,
        action_type: str,
        target: str,
        parameters: Optional[Dict[str, Any]] = None,
        allowed_actions: Optional[List[str]] = None,
        max_amount: Optional[float] = None,
        currency: Optional[str] = None,
        allowed_targets: Optional[List[str]] = None,
        blocked_targets: Optional[List[str]] = None,
        agent_id: str = "agent",
        principal_id: str = "principal",
        session_id: Optional[str] = None,
        is_reversible: Optional[bool] = None,
        grant: Optional[str] = None,
        sanctions_screening: Optional[bool] = None,
        blocked_entities: Optional[List[str]] = None,
        dlp_screening: Optional[bool] = None,
        allowed_dlp_categories: Optional[List[str]] = None,
        proposal_id: Optional[str] = None,
        approvals: Optional[List[Union[QuorumApproval, Dict[str, Any]]]] = None,
        quorum: Optional[Union[QuorumConstraints, Dict[str, Any]]] = None,
        numeric_consistency: Optional[bool] = None,
    ) -> VerificationResponse:
        """
        Convenience method: verify an action in a single line of code.
        """
        req = VerificationRequest(
            agent=Agent(id=agent_id),
            principal=Principal(id=principal_id),
            action=Action(
                type=action_type,
                target=target,
                parameters=parameters or {},
                is_reversible=is_reversible,
            ),
            authority=Authority(
                allowed_actions=allowed_actions or [action_type],
                constraints=AuthorityConstraints(
                    max_amount=max_amount,
                    currency=currency,
                    allowed_targets=allowed_targets,
                    blocked_targets=blocked_targets,
                    sanctions_screening=sanctions_screening,
                    blocked_entities=blocked_entities,
                    dlp_screening=dlp_screening,
                    allowed_dlp_categories=allowed_dlp_categories,
                    quorum=quorum,
                    numeric_consistency=numeric_consistency,
                ),
            ),
            context=Context(
                session_id=session_id,
                proposal_id=proposal_id,
                approvals=approvals,
            ),
            grant=grant,
        )
        return self.verify(req)

