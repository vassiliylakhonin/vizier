import hashlib
import json
import math
from decimal import Decimal
from typing import Any


def _canonical_number(value: Any) -> str:
    try:
        number = float(value)
    except OverflowError as error:
        raise ValueError("Number is outside the JSON binary64 range.") from error
    if not math.isfinite(number) or (isinstance(value, int) and int(number) != value):
        raise ValueError("Use exact strings for values that JSON binary64 cannot represent.")
    if number == 0:
        return "0"
    digits = Decimal(repr(number))
    if 1e-6 <= abs(number) < 1e21:
        fixed = format(digits, "f")
        return fixed.rstrip("0").rstrip(".") if "." in fixed else fixed
    coefficient, exponent = format(digits, "e").split("e")
    if "." in coefficient:
        coefficient = coefficient.rstrip("0").rstrip(".")
    return f"{coefficient}e{int(exponent):+d}"


def _canonical_string(value: str) -> str:
    value = value.encode("utf-16-be", "surrogatepass").decode("utf-16-be", "surrogatepass")
    return json.dumps(value, ensure_ascii=False).encode("utf-8", "backslashreplace").decode("utf-8")


def canonicalize(value: Any) -> str:
    """Serialize JSON with the number and UTF-16 ordering rules of the Vizier kernel."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _canonical_number(value)
    if isinstance(value, str):
        return _canonical_string(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonicalize(item) for item in value) + "]"
    if isinstance(value, dict):
        ordered = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        parts = {}
        for key in ordered:
            encoded = _canonical_string(key)
            if encoded in parts:
                raise ValueError("Object members must have distinct JSON keys.")
            parts[encoded] = canonicalize(value[key])
        return "{" + ",".join(f"{key}:{item}" for key, item in parts.items()) + "}"
    raise TypeError(f"Value of type {type(value)} is not canonicalizable JSON.")


def sha256_canonical_json(value: Any) -> str:
    """Compute SHA-256 hex digest of canonicalized JSON."""
    return hashlib.sha256(canonicalize(value).encode("utf-8")).hexdigest()
