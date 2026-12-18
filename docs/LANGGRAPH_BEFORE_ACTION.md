# LangGraph: check before a tool runs

This acceptance test uses the published LangGraph `ToolNode` and its `wrap_tool_call` hook, a disposable local Vizier Worker in required-grant mode, and the published Python SDK's signed-receipt verification. It runs from synthetic model-generated-shaped messages: no model, API billing, or external write. The protected tool writes only to an in-memory list.

Run from the repository root with Node 24+ and Python 3.11+:

```sh
npm ci
python3 -m venv .venv-vizier-langgraph
.venv-vizier-langgraph/bin/python -m pip install 'langgraph==1.3.4' 'vizier-guard[receipts]==0.3.5'
VIZIER_DEMO_PYTHON="$PWD/.venv-vizier-langgraph/bin/python" node scripts/first-block.mjs --langgraph
```

| Proposal through actual ToolNode | Vizier decision | Fixture write |
|---|---|---|
| Signed destination, exact reviewed notice | ALLOW | One |
| Destination outside the signed owner grant | BLOCK: `TARGET_NOT_ALLOWED` | None |
| Signed destination, edited notice | ALLOW for grant scope; application rejects `REVIEWED_PAYLOAD_MISMATCH` | None |

Read the short [example](../examples/langgraph_before_action.py). The hook builds a request from the candidate arguments plus application-controlled identity, scope and grant, requires the signed receipt to match that request, checks its signed decision and grant binding, and passes the checked snapshot to the tool. The granted destination is not a grant for exact message content; the extra payload check is explicitly application policy. The fixture is not an approval server, persistent replay protection, an executor sandbox, or proof of production security.

**Adoption test:** replace the fixture with one non-production tool and verify the resulting state independently from the graph output. An approved call must produce its intended effect; an incorrect destination, changed payload, or verifier outage must leave that state unchanged. Every path to the actual executor must pass the same control; maintain idempotency and enforce the final authority at the executor, not just inside the graph.
