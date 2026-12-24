# 12-agent vault sub-cluster: how the client's documents map to this app

| Document item | In this app |
|---|---|
| VLT-01 to VLT-12 agents | Added as the **Vault Sub-Cluster (12)** team in System 3. They read, prepare and propose. None can sign, approve, send, hold keys or change limits. |
| Reserve ceiling: min(balance − floor − pending, per-payment cap, 24 h cap − spent) | Already enforced in `js/policy.js` and the vault service, in whole cents (no floating point). |
| Manual owner release | The owner approves in the Live service tab (password, 6-digit code, optional signature from a separate device, optional second approver). The owner can raise or remove limits in Rules. Every change is logged. |
| Rails: PayID, BSB and account, SWIFT | Built. SWIFT is assist-only: the app screens, holds, tracks by UETR; the owner sends it in the bank portal. |
| SHA-256 hash-chained ledger | Built (journal plus hash-chained audit log, receipts, audit-pack export). |
| WebAuthn biometric sign-off | Not built. The service supports Ed25519 signatures from a separate device instead. |
| DeFi / on-chain rail, Safe guard, yield sweeps, Helios node | Not built. Analysis-only agents (VLT-07, VLT-11) exist. On-chain execution needs a separate audited smart-contract project. |
| NATS bus, Docker stack, Postgres/TigerBeetle | Not used. The app is a plain HTML/CSS/JS client plus a zero-dependency Node service. |
| Bisq / Haveno / P2P fiat to avoid exchanges, "unfiltered" or "bypass intermediaries" setups | Not built and not recommended: they route around the identity and screening checks that the bank and law require. |

## About the supplied Python reference server
`vault_orchestra_mcp.py` is a skeleton. It keeps balances in memory, hard-codes them, and marks a transfer
`DISPATCHED_TO_SETTLEMENT_RAIL` without calling any bank or provider, so no money would move. It also lets a
caller set `owner_manual_release=True` with no authentication. Do not expose it. The Node vault service in
`server/` is the working version: it authenticates every call, keeps a double-entry journal and sends only
through a provider you configure.

## What the 14-day plan needs from the client before Day 9
A provider account (for example the AU providers the documents name), completed onboarding and sandbox
credentials. Without these, Days 9 to 14 (live rails and cutover) cannot happen. Confirm licensing with a lawyer.
