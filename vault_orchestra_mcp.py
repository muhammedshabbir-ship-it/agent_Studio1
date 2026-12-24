"""
vault_orchestra_mcp.py
12-Agent Personal Vault Terminal MCP Server, Reserve Balance Ceiling telemetry,
Manual Owner Transfer Release requests (PayID, BSB/Account, SWIFT), Transfer Lifecycle Tracker
and SHA-256 receipt verification.

Corrected in 1.8.1: this server no longer keeps its own balances or invents settlement states.
Every tool forwards to the vault service (server/vault-service.js), which holds the ledger, the
limits, the allowlist and the payment provider connection. Balances, statuses, provider ids,
UETRs and receipts below are therefore the service's records, never placeholders.

Agents can only REQUEST a transfer. Release (approval) is the owner's, in Vault Terminal -> Live service
or with `live release <id>` in the Vault Terminal. A transfer shows SETTLED only after the provider's
signed notice or a provider status lookup.

Env:
  VAULT_URL          vault service address (default http://127.0.0.1:8443)
  AGENT_TOKEN        token the service maps to the "routing" role (needed to request transfers)
  AGENT_TOKEN_READ   optional token for read-only tools (treasury/settlement/auditor); defaults to AGENT_TOKEN
"""
from decimal import Decimal, ROUND_DOWN, InvalidOperation
from datetime import datetime, timezone
from typing import Optional, Dict, Any
import hashlib
import json
import os
import urllib.request
import urllib.error

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from mcp.server.fastmcp import FastMCP

app = FastAPI(title="Sovereign 12-Agent Vault Terminal & Reserve Orchestra API")
mcp = FastMCP("SovereignVault12AgentOrchestra")

VAULT_URL = os.getenv("VAULT_URL", "http://127.0.0.1:8443").rstrip("/")
AGENT_TOKEN = os.getenv("AGENT_TOKEN", "")
AGENT_TOKEN_READ = os.getenv("AGENT_TOKEN_READ", AGENT_TOKEN)


class TransferRequest(BaseModel):
    rail: str  # PAYID | BSB_ACCOUNT | SWIFT
    amount: str
    currency: str  # must match the vault service currency (AUD by default)
    destination: Dict[str, str]
    reference: Optional[str] = ""
    owner_manual_release: bool = True
    hardware_signature_token: Optional[str] = None
    idempotency_key: Optional[str] = None


def _service(method: str, path: str, body: Optional[dict] = None, token: Optional[str] = None) -> dict:
    """Call the vault service. Never guesses: if it cannot be reached, says so."""
    req = urllib.request.Request(
        VAULT_URL + path,
        method=method,
        data=json.dumps(body).encode("utf-8") if body is not None else None,
        headers={"content-type": "application/json", "authorization": "Bearer " + (token or AGENT_TOKEN)},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return {"ok": True, "http": r.status, "data": json.loads(r.read() or b"{}")}
    except urllib.error.HTTPError as e:
        try:
            data = json.loads(e.read() or b"{}")
        except ValueError:
            data = {"message": f"HTTP {e.code}"}
        return {"ok": False, "http": e.code, "data": data}
    except (urllib.error.URLError, TimeoutError) as e:
        return {"ok": False, "http": 0, "data": {"error_code": "SERVICE_UNREACHABLE", "message": f"The vault service did not answer ({e}). Do not assume anything was sent."}}


def _cents(amount: str) -> int:
    try:
        amt = Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_DOWN)
    except InvalidOperation:
        raise ValueError("amount must be a number such as 250.00")
    if amt <= 0:
        raise ValueError("Transfer amount must be greater than zero.")
    return int(amt * 100)


def _money(cents: Optional[int], cur: str) -> Optional[str]:
    return None if cents is None else f"{Decimal(cents) / 100:.2f} {cur}"


@mcp.tool()
def get_vault_reserve_telemetry() -> dict:
    """Balances from the vault service: vault ledger, the provider's balance (live mode), holds,
    quarantined credits, reserve floor and ceiling, and how much can be sent right now."""
    r = _service("GET", "/agent/status", token=AGENT_TOKEN_READ)
    if not r["ok"]:
        return {"error": r["data"].get("message", "vault service error"), **r["data"]}
    s = r["data"]
    cur = s.get("currency", "AUD")
    return {
        "mode": s.get("mode"),
        "real_money": s.get("mode") == "live",
        "provider_real_balance": _money(s.get("provider_float_cents"), cur),
        "provider_balance_read_at": s.get("provider_float_read_at"),
        "vault_balance": _money(s.get("balance_cents"), cur),
        "on_hold": _money(s.get("holds_cents"), cur),
        "quarantined_not_spendable": _money(s.get("quarantined_cents"), cur),
        "reserve_floor": _money(s.get("reserve_floor_cents"), cur),
        "reserve_ceiling": _money(s.get("reserve_ceiling_cents"), cur) if s.get("reserve_ceiling_cents") else None,
        "can_send_now": _money(s.get("max_spendable_now_cents"), cur),
        "daily_remaining": _money(s.get("daily_remaining_cents"), cur),
        "drift_vs_provider": _money(s.get("provider_drift_cents"), cur),
        "frozen": s.get("circuit_breaker_frozen"),
        "owner_manual_release": "Every transfer needs the owner's release in the Vault Terminal.",
        "raw": s,
    }


@mcp.tool()
def release_funds_transfer(
    rail: str,
    amount: str,
    currency: str,
    destination: dict,
    reference: str = "",
    owner_manual_release: bool = True,
    idempotency_key: str = "",
) -> dict:
    """
    Requests a transfer from the vault reserve to an allowed recipient (PAYID, BSB_ACCOUNT) or validates a
    SWIFT beneficiary. The vault service checks every limit and the provider's balance and places a hold.
    Nothing is sent until the owner releases it in the Vault Terminal. Reuse idempotency_key to retry safely.
    """
    rail_norm = rail.upper().strip()
    if rail_norm == "DEFI_ONCHAIN":
        return {"status": "NOT_SUPPORTED", "error": "On-chain transfers are not connected to the vault service. Nothing was sent."}
    if rail_norm not in {"PAYID", "BSB_ACCOUNT", "SWIFT"}:
        return {"error": f"Unsupported rail: {rail}. Use PAYID, BSB_ACCOUNT or SWIFT."}
    try:
        cents = _cents(amount)
    except ValueError as e:
        return {"error": str(e)}

    d = destination or {}
    if rail_norm == "SWIFT":
        r = _service("POST", "/agent/swift/validate", {**d, "amount_cents": cents, "currency": currency.upper()})
        out = {"rail": "SWIFT", "status": "OWNER_MUST_INSTRUCT", "validation": r["data"],
               "next_step": "The owner creates and releases international payments in Vault Terminal -> Controls -> Instruct payment."}
        if not r["ok"]:
            out["status"] = "VALIDATION_FAILED"
        return out

    key = idempotency_key or "py_" + hashlib.sha256(json.dumps([rail_norm, cents, d, reference, datetime.now(timezone.utc).date().isoformat()], sort_keys=True).encode()).hexdigest()[:24]
    body = {"idempotency_key": key, "amount_cents": cents, "rail_type": rail_norm, "description": (reference or "")[:35], "agent_id": "py-orchestra",
            "payid": d.get("payid", ""), "bsb": d.get("bsb", ""), "account_number": d.get("account_number", d.get("account", ""))}
    r = _service("POST", "/agent/payouts", body)
    if not r["ok"]:
        return {"status": "REFUSED", "idempotency_key": key, **r["data"]}
    t = r["data"].get("transfer", {})
    return {
        "tx_id": t.get("tx_id"),
        "status": t.get("status"),  # AWAITING_APPROVAL
        "idempotency_key": key,
        "amount": _money(t.get("amount_cents"), t.get("currency", "AUD")),
        "to": t.get("label"),
        "summary": t.get("summary"),
        "fingerprint": t.get("fingerprint"),
        "replayed": r["data"].get("replay", False),
        "next_step": f"Owner releases it in the Vault Terminal: live release {t.get('tx_id')}. Nothing has been sent yet.",
    }


@mcp.tool()
def track_transfer_lifecycle(tx_id: str, simulate_advance: bool = False) -> dict:
    """Status of a transfer from the vault service: AWAITING_APPROVAL, PENDING_GATEWAY (sent to the provider),
    SETTLED (provider's signed notice or status lookup), FAILED_REVERSED or RETURNED, with timestamps, provider id,
    UETR, evidence and receipt hash. simulate_advance is ignored: states only change on provider events."""
    r = _service("GET", f"/agent/transfers/{urllib.request.quote(tx_id)}", token=AGENT_TOKEN_READ)
    if not r["ok"]:
        return {"error": r["data"].get("message", "Transfer ID not found"), "tx_id": tx_id, **r["data"]}
    out = dict(r["data"])
    if simulate_advance:
        out["note"] = "simulate_advance is ignored: a transfer only advances on the provider's signed notice or status lookup."
    return out


@app.get("/health")
def health():
    r = _service("GET", "/health")
    return {"status": "online" if r["ok"] else "vault_service_unreachable", "agents_active": 12, "vault_service": r["data"]}


@app.get("/api/telemetry")
def api_telemetry():
    return get_vault_reserve_telemetry()


@app.post("/api/transfers/release")
def api_release_transfer(req: TransferRequest):
    res = release_funds_transfer(
        rail=req.rail,
        amount=req.amount,
        currency=req.currency,
        destination=req.destination,
        reference=req.reference or "",
        owner_manual_release=req.owner_manual_release,
        idempotency_key=req.idempotency_key or "",
    )
    if "error" in res and "tx_id" not in res:
        raise HTTPException(status_code=400, detail=res)
    return res


@app.get("/api/transfers/{tx_id}")
def api_track_transfer(tx_id: str, advance: bool = False):
    return track_transfer_lifecycle(tx_id=tx_id, simulate_advance=advance)
