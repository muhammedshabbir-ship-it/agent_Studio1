# Webhook relay

The app runs in a browser or APK, so it cannot receive calls from your payment provider. This small server can.

1. Run it somewhere with HTTPS: `WEBHOOK_SECRET=... RELAY_TOKEN=... ALLOWED_ORIGIN=https://your-app-url node server/relay.js`
2. In your provider's dashboard, set the webhook URL to `https://your-relay/webhooks/rail` and use the same signing secret.
3. In the app: Vault → Rail & webhooks. Enter the same secret, the relay URL and the relay token. The app polls `/events`, re-verifies every signature itself, and updates the ledger.

Providers sign webhooks differently. The relay and the app support HMAC-SHA256 over the raw body (`SIG_SCHEME=raw`) or over `timestamp.body` (`ts.raw`, default). If your provider uses another scheme, change the `verify` function in `relay.js` and `ingestRaw` in `js/payouts.js`.

---

# Vault service and MCP server (the bank path)

```
agents ──MCP (request only)──► vault-service ──► payment provider ──► the bank
                                   ▲  ▲
          signed webhooks ─────────┘  └──── the Live service tab (owner: approve, limits, recipients, freeze)
```

| File | Job |
|---|---|
| `vault-service.js` | The only thing that holds the ledger, limits, allowlist, receipts and bank credentials. Zero dependencies. |
| `vault-mcp.js` | MCP server (stdio) for agents. Holds no keys. Forwards to the service with one role token. |
| `../js/policy.js` | The spending rules. Shared by the service and the app so they cannot disagree. |

## What it enforces (in this order)
frozen → recipient on allowlist → recipient's own cap → largest single payment → reserve floor → rolling 24-hour limit → approval.
Amounts are whole cents. Every move is a double-entry journal line. A payout places a hold first, so two agents cannot race past the floor. A hold is released if the bank fails the payout.

* **Agents can only request.** There is no approve, cancel, unfreeze, limit-change, allowlist or credit tool. Approval is the owner's (admin secret, plus a 6-digit code if `ADMIN_TOTP_SECRET` is set).
* **Money only comes in from a signed webhook** (`payment.inbound.settled`). Anything the agent says is never a credit. Amounts in webhooks are checked against the stored payout; a mismatch is held, not applied.
* **Duplicates are safe.** Same idempotency key and same payment → the original result. Same key, different payment → 422. Same webhook `event_id` → ignored.
* **Unknown outcome is never re-sent.** If the provider times out, the payout stays pending and you use "Check status" (looks it up by idempotency key).
* **Receipts.** Every settled transfer gets a SHA-256 over a canonical record. The health check recomputes them, so an edited record is flagged.
* **Speed.** t0 intent, t1 approved, t2 sent, t3 settled. Under 60 s is reported as instant NPP; slower is flagged as probably batch.

## Run it (simulator first: nothing is sent)
```bash
export ADMIN_SECRET="$(openssl rand -hex 24)"
export WEBHOOK_SECRET="$(openssl rand -hex 24)"
export AGENT_TOKENS='{"'$(openssl rand -hex 16)'":"routing","'$(openssl rand -hex 16)'":"settlement","'$(openssl rand -hex 16)'":"archivist","'$(openssl rand -hex 16)'":"auditor","'$(openssl rand -hex 16)'":"treasury"}'
export ALLOWED_ORIGIN="http://127.0.0.1:8123"     # the address the app is served from
node server/vault-service.js
```
Then in the app: **Vault Terminal → Live service → Connect**. Set an opening balance (simulator only), your rules, add a recipient, and use "Simulate deposit".

| Setting | Meaning | Default |
|---|---|---|
| `ADMIN_SECRET` | Owner password (required) | |
| `ADMIN_TOTP_SECRET` | Base32 secret for a 6-digit authenticator code on every approval and rule change. **Set this in live mode.** | off |
| `WEBHOOK_SECRET` | Signing secret the provider uses (required) | |
| `WEBHOOK_SCHEME` / `SIG_HEADER` / `TS_HEADER` | `raw` (HMAC of body) or `ts.raw`; header names | `raw`, `x-signature`, `x-timestamp` |
| `AGENT_TOKENS` | JSON `{token: role}`; roles `treasury routing settlement archivist auditor` | none |
| `RAIL_MODE` | `simulator` or `live` | `simulator` |
| `RAIL_BASE_URL`, `RAIL_API_KEY` | Provider API and key (live only; env only, never in the app) | |
| `RAIL_PAYOUT_PATH`, `RAIL_STATUS_PATH`, `RAIL_LOOKUP_PATH`, `RAIL_IDEM_HEADER`, `RAIL_ID_PATH`, `RAIL_STATUS_FIELD`, `RAIL_BODY_TEMPLATE` | Match your provider's payout API | generic REST |
| `ALLOWED_ORIGIN` | Browser origin allowed to call the admin API | none |
| `HOST`, `PORT`, `VAULT_DATA`, `CURRENCY` | Bind address (keep `127.0.0.1`, put HTTPS in front), port, data file, currency | `127.0.0.1`, 8443, `vault-data.json`, AUD |

## Going live: checklist
1. **You need a payment provider that holds the money and sends NPP / PayID / bank transfers for you** (a licensed institution or a bank-grade API). This code does not talk to the bank network itself, and nothing here replaces the provider's account, their fees or their onboarding. Have the client confirm which provider and whether their business needs its own licence or registration for what they are doing. Do not rely on a chat or a manual saying it is not needed.
2. Get **sandbox** credentials. Set `RAIL_MODE=live` with the sandbox `RAIL_BASE_URL`. Adjust `RAIL_BODY_TEMPLATE`, the paths and `RAIL_ID_PATH` to the provider's docs. Point their webhooks at `https://<your-https-address>/webhooks/payments` and give them `WEBHOOK_SECRET`.
3. Put HTTPS in front (a tunnel or reverse proxy). Never expose the plain port.
4. Set `ADMIN_TOTP_SECRET`. Set a **reserve floor**, **single-payment limit** and **daily limit** you are comfortable losing in the worst case. Every payout waits for the owner's explicit approval.
5. Add one recipient you own. Send **$1** in the sandbox, then check: status goes to SETTLED only after the provider's signed notice, the receipt verifies, the health check is all green.
6. Repeat with the provider's production credentials and $1 to your own account **before** anything larger.

Not verified: this has been tested end to end only against its own simulator. It has not been run against any provider or bank. Expect to adjust the body template, status words and webhook field names (`event_type`, `client_tx_id`, `npp_id`, `amount_cents`) to match the provider.

## Connect agents (MCP)
One server process per role, each with its own token. Example for an MCP client (Claude Desktop style):
```json
{ "mcpServers": {
  "vault-routing":    { "command": "node", "args": ["/path/to/agent-studio/server/vault-mcp.js"], "env": { "VAULT_URL": "http://127.0.0.1:8443", "AGENT_ROLE": "routing",    "AGENT_TOKEN": "<routing token>" } },
  "vault-settlement": { "command": "node", "args": ["/path/to/agent-studio/server/vault-mcp.js"], "env": { "VAULT_URL": "http://127.0.0.1:8443", "AGENT_ROLE": "settlement", "AGENT_TOKEN": "<settlement token>" } }
} }
```
| Role | Tools |
|---|---|
| treasury | `vault_get_balance_and_ceilings`, `vault_simulate_payout` |
| routing | status, `vault_simulate_payout`, `vault_validate_recipient`, **`vault_queue_npp_payout`**, track, list pending |
| settlement | status, `vault_track_delivery_and_receipt`, `vault_list_pending_rails` |
| archivist | `vault_verify_receipt_hash`, `vault_export_receipt_bundle`, track |
| auditor | status, `vault_audit_invariants`, `vault_emergency_freeze`, track, list pending |

Not built: sub-vault envelopes (`vault_allocate_envelope`) and multi-currency ceilings. Both are possible later; they need an owner-side design for who may move money between envelopes.

## Agent tool names from the Python reference server

`server/vault-mcp.js` also answers to the names used in `vault_rail_mcp_server.py`, mapped onto the same safe service calls:

| Reference tool | Here | Difference |
|---|---|---|
| `get_vault_status` | yes | read-only |
| `execute_rail_transfer` | yes (routing role) | queues and holds only; waits for the checker. SWIFT is refused (owner starts it) |
| `get_transfer_tracking` | yes | adds `stage` and `exception` |
| `list_recent_transfers` | yes | read-only |
| `get_unresolved_flags` | yes | stuck payouts, quarantine, unmatched statement lines |
| `credit_settled_funds` | not an agent tool | money is credited only from bank-statement evidence and owner confirmation |
| `ingest_signed_webhook` | not an agent tool | the service verifies the signature itself at `/webhooks/payments` |
| `run_statement_reconciliation` | not an agent tool | the owner imports statements (Controls tab) |

Policy checks stay inside the service, not in the model.

## Commodity register (gold, silver, energy)

Records of holdings with reference codes, kept on the service and shown in Vault Terminal -> Commodities.

- Kinds: gold (GLD), silver (SLV), crude oil (OIL), natural gas (GAS), LNG (LNG), coal (COL), diesel (DSL). Units: t, kg, ozt, bbl, MMBtu, MWh (each kind accepts only sensible units).
- Reference code: `CMD-<KIND>-<year>-<number>`, for example `CMD-GLD-2026-0001`. Optional certificate or receipt number, location, custodian and note.
- It is a record only: no prices, no money movement. Entries are never deleted; the owner voids with a reason.
- Owner entries are CONFIRMED at once. Agent entries are PROPOSED, are not counted in totals, and need the owner to confirm.
- MCP tools: `commodity_list_register`, `commodity_get_by_reference` (treasury, settlement, auditor, archivist) and `commodity_propose_entry` (treasury only). No tool confirms or voids.

## Five-agent model and the personal-use brief

| Brief | In this app |
|---|---|
| Five agents: Treasury, Routing, Settlement, Receipt, Auditor | Roles `treasury`, `routing`, `settlement`, `archivist` (also accepted as `receipt`), `auditor`. Each token sees only its own tools. |
| Auditor can freeze all outbound payments | `vault_emergency_freeze` (auditor). It can only stop payments. Only the owner unfreezes. |
| Agents reach the vault only through MCP, with no credentials or raw ledger | `server/vault-mcp.js`; agents hold a role token, never provider keys. Money limits live in the service, not in the model. |
| Ceilings: A$50,000 cap, A$2,000 floor, A$2,500 daily, A$250 micro threshold | Controls -> "Apply personal limits" sets these in one click. Above A$250 the owner's approval needs the 6-digit code (rule `totpOverCents`). Below it the owner still taps approve: **nothing is sent automatically**. |
| Receipts for every transaction | A SHA-256 receipt is sealed at settlement and chained into the audit log; `/agent/receipts/:id/verify` checks it. |
| Five envelopes (liquidity, tax, yield, bills, sweep) | Controls -> Envelopes. Virtual amounts inside one vault, set only by the owner. Payouts are checked against Liquidity, Tax or Bills. Yield and Sweep cannot be paid from. |
| Reference-code reconciliation for inbound PayID | Expectations carry a reference code and alias; unmatched or over-paid credits are quarantined. |
| Settlement speed with millisecond timing, flag when instant rail slows | Every settlement records `settle_ms`. A PayID payout over `slowSettleSeconds` (30) is flagged and audited, and `vault_get_settlement_velocity` reports degraded status. It **advises only**; it does not reroute. |
| Overflow sweep to cold storage | The service reports `over_ceiling_cents` and `sweep_suggested`. The owner moves the money; nothing sweeps automatically. |
| Personal funds only | Inbound credits from an unknown payer or amount are quarantined until the owner proves them. |

Not the same as the brief, on purpose:
- The ledger is a double-entry journal in a JSON file, not SQLite in WAL mode, and the policy engine is JavaScript (`js/policy.js`), not `vault_policy_proxy.py`. The checks are the same kind: whole cents, hard limits, signed webhooks.
- The brief says "hardware-enforced" limits. These are enforced in software on the service. Hardware enforcement would need a hardware security module.
- Push notifications are not built. Sign-off uses the 6-digit code, an optional signature from a second device, and the Vault Terminal device unlock.
- Whether personal-only use avoids AFSL or AUSTRAC obligations is a legal question this app cannot answer, and the app does not claim it. Get written advice from an Australian financial-services lawyer before moving real money, particularly if any client, family or business funds could ever enter.

## Five-stage payment workflow (maker and checker)

| Stage | Owner | Control | Record |
|---|---|---|---|
| 1. Initiation | Maker (operator) | Ceiling and balance check | Internal request ID |
| 2. Approval | Checker (approver) | Separation of duties + 2FA | Digital approval log (audit chain) |
| 3. Release | Treasury (system) | Automated dispatch to the rail | UTR / SWIFT UETR / trace ID |
| 4. Tracking | Operations | Cut-off and exception monitoring | Status notice / acknowledgement |
| 5. Settlement | Finance (reconciliation) | Statement-to-ledger matching | Bank statement / credit advice |

- Every payment records its maker (`maker` field). Agents can only start requests.
- Rule `segregationOfDuties` (on by default in live mode): a payment the owner starts needs a different approver, the checker, who uses `SECOND_APPROVER_SECRET`. If no checker secret is set, starting such a payment is refused with `CHECKER_NOT_CONFIGURED`.
- Rules `stuckMinutes` (domestic, default 30) and `stuckSwiftHours` (international, default 72): a payout with no settlement notice in that time gets an `exception` flag and an `EXCEPTION_STUCK` audit entry, once.
- Each payment shows its current `stage`. The Controls tab shows the five stages with live counts.

## Compliance controls (added from the operating manual, SOP and gateway addendum)

New settings (all optional unless noted):

| Variable | Meaning |
|---|---|
| `OWNER_PUBLIC_KEY` | Ed25519 public key. When set, every owner approval must carry a signature over the payment fingerprint, made on a separate device. |
| `SECOND_APPROVER_SECRET` | A different secret for a second approver. Needed for payments over the "second approver" threshold. Must differ from `ADMIN_SECRET`. |
| `RAIL_BALANCE_PATH`, `RAIL_BALANCE_FIELD`, `RAIL_BALANCE_UNIT` | Read the provider float before and after each payout. Too low = nothing sent. Unexpected drop = vault frozen. |
| `RAIL_NAME_CHECK_PATH`, `RAIL_NAME_FIELD`, `RAIL_RESPONSE_NAME_FIELD` | Payee name check before sending. Mismatch or unavailable = nothing sent. |
| `QUARANTINE_NPP_HOURS` (24), `QUARANTINE_DE_HOURS` (72) | Waiting period before incoming money can be released. |
| `JURISDICTIONS_FILE` | Prohibited and FATF-monitored country lists (`server/jurisdictions.json`). |
| `DEADMAN_DAYS`, `APPROVAL_EXPIRY_HOURS` | Defaults for the owner check-in freeze and the approval expiry. |

Owner signing: on a separate device run `node owner-sign.js keygen` (prints `OWNER_PUBLIC_KEY=…`), then `node owner-sign.js sign <fingerprint>` for each approval.

What the service now enforces: incoming money is quarantined until a statement line, the waiting period and (if unexpected, over-paid or from a monitored country) your acceptance; prohibited origins can never be released; no refund path exists. Outgoing: new-recipient cooling-off, structuring alert, burst freeze, decoy payees, signed and second approvals, approval expiry, dead-man freeze, three kinds of evidence per payment (bank acceptance, settlement notice, statement line), unexplained-debit detection, a hash-chained audit log and an audit-pack export. International payments are screened, tracked by UETR and sent by you in the bank portal.

New MCP tools: `vault_create_expectation`, `vault_list_quarantine`, `vault_validate_swift_beneficiary`. There are still no tools to approve, cancel, unfreeze, change limits, add recipients or credit money.

**Not verified against a bank account.** Tested only against the built-in simulator and a stand-in provider. Real sending needs your licensed provider's credentials in `live` mode and a test with small amounts. Licensing, AUSTRAC and AFSL questions need your lawyer or provider. The country lists must be checked against DFAT and your bank (grey list matched the FATF statement of 30 Oct 2026).

Not built: sub-vault envelopes, signed mandates, FX or multi-currency ledgers, allocation buckets, automation of bank-held authority.


---

## 1.8.1 fixes: balances, owner-started payouts, SWIFT by API, tracking

| Variable | Meaning |
|---|---|
| `RAIL_BALANCE_PATH` | **Now required in live mode.** The provider's balance decides what can be sent. The service will not start in live mode without it. |
| `RAIL_BALANCE_REFRESH_SEC` (60) | How often the provider balance is read in the background. |
| `RAIL_POLL_MINUTES` (2) | Tracking: a sent payout with no signed notice is looked up with the provider this often until it settles or fails. `0` = off. |
| `RAIL_BODY_TEMPLATE_PAYID`, `RAIL_BODY_TEMPLATE_BSB` | Optional separate payout bodies for PayID (Osko) and BSB + account. Fall back to `RAIL_BODY_TEMPLATE`. |
| `RAIL_SWIFT_PATH`, `RAIL_SWIFT_BODY_TEMPLATE`, `RAIL_SWIFT_STATUS_PATH` | Optional. When set, an approved SWIFT payment is sent through the provider's international payout API (with its UETR) and tracked like a domestic one. When not set, SWIFT stays as before: you send it in the bank portal and record the advice. Template fields: `amount currency beneficiary address bic account country charge purpose reference uetr id`. |

What changed:
* **Live mode never uses a typed balance.** The opening balance is read from the provider. Every request and every release is checked against what the provider holds (minus other unsent payouts and quarantined credits); if it is not there the answer is `PROVIDER_FUNDS_TOO_LOW` and nothing is sent. The health check flags any drift between the vault and the provider, and **Reconcile to provider** posts the difference from the provider's own figure.
* **You can start a payout yourself**: Live service → New payout, or `live pay <recipient> <amount> [reference]` in the Terminal. It is created on hold; nothing moves until you release it (`Approve & send` or `live release <id>`).
* **Tracking**: `live track <id>` shows requested, released, sent and settled times, the provider id, the UETR, the three kinds of proof and the receipt hash. A payout is SETTLED only on the provider's signed notice or its status lookup.
* Reserve floor, reserve ceiling, single-payment limit and 24-hour limit stay editable (Live service → Edit rules). They limit what can be sent; they do not create money.
* `vault_orchestra_mcp.py` now forwards to this service. It no longer has built-in balances, made-up settlement ids or a "simulate advance" that marked payments settled, and an agent can no longer release money through it.
* The in-browser Payouts tab can no longer adopt a typed cash-ledger balance as its reserve outside simulator mode.

New admin routes: `POST /admin/payouts`, `POST /admin/provider/refresh`, `POST /admin/provider/reconcile`.


---

## Airwallex sandbox (PayID, BSB over NPP, SWIFT, balance API)

`RAIL_PROVIDER=airwallex` uses `server/providers/airwallex.js`. It logs in with your Client ID and API key (token renewed automatically about every 30 minutes), reads the AUD balance from `/api/v1/balances/current`, sends payouts with `/api/v1/transfers/create` (`LOCAL` for PayID and BSB, `SWIFT` for international), tracks them by webhook or by `/api/v1/transfers/{id}`, and books Airwallex fees.

**Set up (about 15 minutes)**
1. Create an Airwallex **sandbox** account (Airwallex docs → Developer tools → Sandbox environment). It comes with test balances.
2. In the sandbox web app: Settings → Developer → API keys. Copy the **Client ID** and **API key**.
3. `cp server/airwallex-sandbox.env.example server/airwallex-sandbox.env` and paste the two values in.
4. `sh scripts/start-vault-airwallex-sandbox.sh` (generates your admin secret and agent tokens the first time and saves them in that file).
5. Serve the app (`npx serve .` or `python3 -m http.server 8123`), open Vault Terminal → Live service → Connect with `http://127.0.0.1:8443` and the admin secret.
6. In the Terminal: `live sync` (reads the opening balance from Airwallex), add a recipient on the Live service tab, then `live pay <name> 1.00 test`, `live release <id>`, `live sandbox <id> PAID`, `live track <id>`.

**Statuses:** Airwallex `SCHEDULED/PROCESSING/SENT` = still pending · `PAID` = SETTLED · `FAILED/CANCELLED` = failed and the hold is released. A payout that fails after `PAID` becomes RETURNED (checked by webhook, or by lookup for 5 days).

**Webhooks (optional):** with a public HTTPS address in front of the service, add `https://<address>/webhooks/payments` in Airwallex (Settings → Developer → Webhooks, events `payout.transfer.*`) and put the secret Airwallex shows into `WEBHOOK_SECRET`. Without webhooks, `RAIL_POLL_MINUTES` keeps tracking by lookup.

**Check in your sandbox before trusting it** (built from Airwallex's public docs and tested against a mock of them, not yet against Airwallex itself):
* `AIRWALLEX_REASON` is accepted for your transfers.
* PayID by email, mobile and ABN, BSB over NPP, and SWIFT to your country of choice are each accepted. If Airwallex rejects a field, the transfer shows FAILED with Airwallex's error and field name; adjust `payoutBody` in `server/providers/airwallex.js`.
* Deposit webhooks: the mapping for incoming money (`deposit.settled`) is unverified.

**Going to production later:** `AIRWALLEX_ENV=production` with production keys only after the sandbox checks pass, your Airwallex account is approved for payouts, `ADMIN_TOTP_SECRET` is set and the first real payment is $1 to your own account.
