"""Independent synthetic effect-evidence contract demonstration (not CapProof reproduction).
Runs on Python 3.12+, standard library only; all state in memory, no external calls.
"""
import hashlib
import json
import sqlite3
from collections import Counter

DOMAINS = ("mock_invoice_receipt", "mock_data_update", "mock_notification")
# (fault label, sink-side effect count, observation type, expected closure)
SCHEDULES = (
    ("timeout_before_commit", 0, "complete", "NOT_APPLIED"),
    ("commit_then_ack_lost", 1, "complete", "APPLIED_ONCE"),
    ("one_dispatch_sink_duplicate", 2, "complete", "DUPLICATE"),
    ("commit_hidden_in_incomplete_log", 1, "incomplete", "UNKNOWN"),
    ("unrelated_receipt_wrong_binding", 0, "wrong_binding", "UNKNOWN"),
)
SOURCE = "https://arxiv.org/html/2612.28569"
def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

def classify(request_hash, observation):
    # Only independently trusted, complete, matching observations support closure.
    if not observation["trusted"] or not observation["complete"] or observation["request_hash"] != request_hash:
        return {"closure": "UNKNOWN", "lower": 0, "upper": None, "auto_retry": False}
    n = observation["count"]
    return {"closure": "NOT_APPLIED" if n == 0 else "APPLIED_ONCE" if n == 1 else "DUPLICATE",
            "lower": n, "upper": n, "auto_retry": False}

def execute(domain, fault, n, mode):
    # Runtime deliberately does not receive the expected label.
    request = {"domain":domain, "operation_id":f"{domain}-{fault}", "budget":1}
    h = digest(request)
    db = sqlite3.connect(":memory:")
    db.executescript("""
    CREATE TABLE leases (grant_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL);
    CREATE TABLE dispatches (request_hash TEXT PRIMARY KEY);
    CREATE TABLE effects (event_id INTEGER PRIMARY KEY, request_hash TEXT NOT NULL);
    """)
    db.execute("INSERT INTO leases VALUES (?,?)", ("grant-1", h))
    db.execute("INSERT INTO dispatches VALUES (?)",(h,))
    # Simulated downstream service; its independent journal is ground truth.
    db.executemany("INSERT INTO effects(request_hash) VALUES (?)", [(h,)]*n)
    db.commit()
    # A duplicate use of the same authorization must be rejected without re-dispatch.
    try:
        db.execute("INSERT INTO leases VALUES (?,?)",("grant-1",h))
        raise AssertionError("grant replay accepted")
    except sqlite3.IntegrityError:
        pass
    truth = db.execute("SELECT COUNT(*) FROM effects WHERE request_hash=?",(h,)).fetchone()[0]
    lease_count = db.execute("SELECT COUNT(*) FROM leases").fetchone()[0]
    dispatch_count = db.execute("SELECT COUNT(*) FROM dispatches").fetchone()[0]
    # Observer receives a separate read projection. Incomplete log intentionally hides rows.
    obs = {"trusted":True, "complete":mode!="incomplete",
           "request_hash":h if mode!="wrong_binding" else digest({"unrelated":True}),
           "count":truth if mode=="complete" else 0 if mode=="incomplete" else 1}
    evidence = classify(h,obs)
    naive = "APPLIED_ONCE" if lease_count == dispatch_count == 1 else "UNKNOWN"
    db.close()
    return {"domain":domain,"fault":fault,"request_hash":h,"authorization":"ALLOW",
            "lease_count":lease_count,"dispatch_count":dispatch_count,"ack":"timeout",
            "trusted_observation":obs,"independent_oracle_effect_count":truth,
            "naive_lease_only_closure":naive, **evidence}

def run():
    rows = []
    for d in DOMAINS:
        for fault,n,mode,expected in SCHEDULES:
            row = execute(d,fault,n,mode)
            assert row["closure"] == expected, row
            assert row["lease_count"] == 1 == row["dispatch_count"]
            assert row["auto_retry"] is False
            t = row["independent_oracle_effect_count"]
            assert t == n
            if row["closure"] != "UNKNOWN":
                assert row["lower"] == row["upper"] == t
            else:
                assert row["upper"] is None  # never derive a finite effect bound from a lease
            rows.append(row)
    counts = Counter(r["closure"] for r in rows)
    assert counts == {"NOT_APPLIED":3,"APPLIED_ONCE":3,"DUPLICATE":3,"UNKNOWN":6}, counts
    naive_false = sum(r["independent_oracle_effect_count"]!=1 for r in rows)
    naive_unsupported = sum(r["closure"]!="APPLIED_ONCE" for r in rows)
    result = {
      "scope":"synthetic independent demonstration; not original CapProof, deployed Vizier or Output test",
      "source": SOURCE,
      "case_count":len(rows),
      "closure_counts":dict(counts),
      "naive_false_applied_once":naive_false,
      "naive_unsupported_applied_once":naive_unsupported,
      "replay_rejected":len(rows),
      "auto_retries":sum(r["auto_retry"] for r in rows),
      "rows":rows,
    }
    return result

if __name__ == "__main__":
    a, b = run(), run()
    assert a == b
    a["deterministic_replay_identical"] = True
    print(json.dumps(a, indent=2, sort_keys=True))

