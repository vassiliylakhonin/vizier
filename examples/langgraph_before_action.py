"""Local-only acceptance test for the real LangGraph ToolNode call boundary."""

import json
import os
from copy import deepcopy
from urllib.parse import urlsplit
from uuid import uuid4

from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from vizier import VizierClient, VizierError

PRINCIPAL = "local-notice-owner"
AGENT = "local-langgraph-agent"
GRANT_ID = "grant_langgraph_local_demo"
ACTION = "post_notice"
TARGET = "fixture-board"
TEXT = "Local training notice"
AUTHORITY = {
    "allowed_actions": [ACTION],
    "constraints": {"allowed_targets": [TARGET]},
}


def main():
    base = os.environ["VIZIER_BASE_URL"]
    url = urlsplit(base)
    if url.scheme != "http" or url.hostname != "127.0.0.1" or url.username or url.path:
        raise RuntimeError("This acceptance test requires the disposable local Worker.")
    client = VizierClient(base_url=base, api_key=os.environ["VIZIER_API_KEY"], timeout=5)
    grant = os.environ["VIZIER_LANGGRAPH_LOCAL_GRANT"]
    effects = []
    evidence = []

    @tool
    def post_notice(target: str, text: str) -> str:
        """Record a notice in a disposable in-memory fixture."""
        effects.append({"target": target, "text": text})
        return "recorded_in_fixture"

    def before_action(request, execute):
        call = request.tool_call
        args = deepcopy(call["args"])

        def halt(code):
            return ToolMessage(
                content=code, tool_call_id=call["id"], name=ACTION, status="error",
            )

        if call["name"] != ACTION or set(args) != {"target", "text"} or not all(
            isinstance(item, str) for item in args.values()
        ):
            return halt("UNEXPECTED_TOOL_OR_ARGUMENTS")

        proposed = {
            "agent": {"id": AGENT, "owner": PRINCIPAL},
            "principal": {"id": PRINCIPAL},
            "action": {
                "type": ACTION,
                "target": args["target"],
                "parameters": {"text": args["text"]},
            },
            "authority": deepcopy(AUTHORITY),
            "context": {"request_id": str(uuid4()), "timestamp": None, "source": "rest"},
            "grant": grant,
        }
        try:
            result = client.verify(proposed, require_receipt_jws=True)
        except VizierError as error:
            return halt(f"VIZIER_{error.code or 'UNAVAILABLE'}")

        signed = result.receipt
        evidence.append((call["id"], signed.decision, signed.request_hash))
        if signed.decision != result.decision:
            return halt("DECISION_MISMATCH")
        if signed.decision != "ALLOW":
            return halt(",".join(signed.reason_codes) or signed.decision)
        binding = signed.grant
        if not binding or (binding.jti, binding.issuer, binding.subject) != (
            GRANT_ID, PRINCIPAL, AGENT,
        ):
            return halt("GRANT_BINDING_MISMATCH")

        # The owner grant authorizes a destination, not arbitrary contents.
        # This demo fixture represents an independently reviewed exact notice.
        if args != {"target": TARGET, "text": TEXT}:
            return halt("REVIEWED_PAYLOAD_MISMATCH")

        # Invoke only the snapshot that was checked. Never rebuild from live model state.
        return execute(request.override(tool_call={**call, "args": args}))

    builder = StateGraph(MessagesState)
    builder.add_node("tools", ToolNode([post_notice], wrap_tool_call=before_action))
    builder.add_edge(START, "tools")
    builder.add_edge("tools", END)
    graph = builder.compile()
    cases = [
        ("approved", TARGET, TEXT, "success", "recorded_in_fixture", "ALLOW"),
        ("denied", "unapproved-board", TEXT, "error", "TARGET_NOT_ALLOWED", "BLOCK"),
        (
            "changed", TARGET, TEXT + " (changed)", "error",
            "REVIEWED_PAYLOAD_MISMATCH", "ALLOW",
        ),
    ]
    for case, target, message, status, expected_content, expected_decision in cases:
        before = len(effects)
        result = graph.invoke({
            "messages": [AIMessage(content="", tool_calls=[{
                "name": ACTION,
                "args": {"target": target, "text": message},
                "id": case,
            }])],
        })
        reply = result["messages"][-1]
        assert isinstance(reply, ToolMessage) and reply.status == status
        assert expected_content in reply.content, repr(reply)
        assert evidence[-1][:2] == (case, expected_decision), evidence[-1]
        delta = len(effects) - before
        assert delta == (1 if status == "success" else 0)
        print(json.dumps({
            "case": case, "signed_decision": expected_decision,
            "tool_result": reply.content, "fixture_effects": delta,
        }))

    assert effects == [{"target": TARGET, "text": TEXT}]
    assert len({entry[2] for entry in evidence}) == len(cases)
    print("PASS: real LangGraph ToolNode invoked the fixture exactly once.")


if __name__ == "__main__":
    main()
