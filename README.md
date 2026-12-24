# Sovereign Vault Terminal & 12-Agent Reserve Balance Orchestra (50-Agent Ecosystem Module)

## Overview
This self-hosted, open-source package implements your dedicated **12-Agent Personal Vault Terminal Sub-Cluster** (expanded from 10 to 12 agents for dedicated FX/Gas optimization and Biometric/HSM Sign-Off verification) designed to plug directly into your existing **50-Agent Master Ecosystem** over NATS / Redis Streams.

### Included Files & Directory Structure
- `docker-compose.yml` — Full self-hosted infrastructure stack (Helios trustless RPC light client, Ollama local LLM engine, HashiCorp Vault OSS, PostgreSQL + TigerBeetle ledger backing, NATS message bus, FastMCP Server, and Next.js Terminal UI).
- `.env.example` — Environment configuration template (Reserve Floor, Auto Agent Ceiling, RPC endpoints, Vault tokens).
- `mcp_server/Dockerfile` & `mcp_server/requirements.txt` — Container build for the Python FastMCP server.
- `mcp_server/vault_orchestra_mcp.py` — Deterministic Python `Decimal` Reserve Balance Ceiling engine, uncapped manual owner release dispatcher (`PAYID`, `BSB_ACCOUNT`, `SWIFT`, `DEFI_ONCHAIN`), live transfer tracker (with SWIFT UETR), and SHA-256 hash-chained ledger writer.
- `agents/orchestra_12agents.py` — LangGraph multi-agent orchestration wiring all 12 Vault Agents and bridging to your external 38 operational agents.
- `ledger/schema.sql` — PostgreSQL + double-entry cryptographic ledger schema, transfer lifecycle tracking tables, and counterparty address book.
- `ledger/sample_double_entry_ledger.csv` — Ready-to-use double-entry ledger template & sample reconciliation entries.
- `contracts/VaultReserveGuard.sol` — On-chain Solidity Zodiac/Safe guard enforcing autonomous agent spend ceilings while preserving unrestricted master hardware key override.
- `terminal_ui/ManualReleaseTerminal.tsx` — React/Next.js + Viem component for manual input release across PayID, BSB/Account, SWIFT, and On-Chain wallets with live status tracking.
- `docs/14_Day_Detailed_Implementation_Plan.md` — Day-by-day (Day 1 to Day 14) step-by-step setup, configuration, testing, and live cutover guide.

## Quick Start (Day 1)
1. Copy `.env.example` to `.env` and set your local secrets and reserve thresholds.
2. Run `docker compose up -d --build` inside this directory.
3. Access your local Vault Terminal UI over your WireGuard/Tailscale mesh at `http://localhost:3000`.

## Bank file tab (from AI Orchestra)
Vault Terminal → **Bank file** exports approved AUD bank-account payments as an ABA direct-entry file (byte-identical to AI Orchestra's generator for the same input) and downloads payment receipts. You upload the file in your bank's business internet banking; the bank moves the money. The app does not send it and never marks it paid. Not ported from AI Orchestra: BPAY drafts, scheduled payments, ISO 20022 export, the SQLite database and the multi-role login.

## Vault Terminal (phone view)

`#/terminal` (Finance → Vault Terminal) is a phone-style app built from the design images: lock screen, vault overview, new payment, wallet and card with connectors, transfers tracker, agents and security. It uses the same data as the Vault tabs.
- Unlock and signing use the phone's own fingerprint, face or screen lock through WebAuthn. If the browser has none, the app PIN is used. The check only gates this screen on the device.
- Paying creates a draft, then "Confirm and sign" approves it through the payout engine. The mode label (Simulator, Sandbox or Live) is always shown.
- No card is issued by this app. The card screen holds freeze and spend-limit settings for when a provider issues one.
- The kill switch pauses every vault agent and freezes payouts. Agents there can only read and draft.

## Getting keys (shown in the app)

- **OpenRouter (free AI models):** Settings -> choose OpenRouter -> "Get your OpenRouter API key" opens https://openrouter.ai/keys. Create a key, paste it, press Check connection. The Guide page has the same steps.
- **Airwallex sandbox:** Vault Terminal -> Live service shows how to create a sandbox account and API key, then "Paste Sandbox keys". Sandbox payouts use sandbox money and reach no real bank account. Production keys are a separate, later step.
- Do not ship a filled-in `server/airwallex-sandbox.env`. Each person fills in their own.
