#!/usr/bin/env node
// Vault service: the policy proxy between your agents and the bank.
//
//   agents (MCP, read + request only)  ->  this service  ->  payment provider (live) or built-in simulator
//
// It is the only place that holds the ledger, the limits, the allowlist and the bank credentials.
//  - Integer cents everywhere. Every money movement is a double-entry journal line.
//  - Agents can ask for a payout. They cannot approve it, change a limit, add a recipient or credit money.
//  - Money only enters the vault after: a signed bank notice -> quarantine -> bank statement line -> buffer period.
//  - Every payout waits for the owner's explicit approval (password + 6-digit code, and optionally a signature made on a separate device).
//  - Every settlement keeps three kinds of evidence (bank acceptance, settlement notice, statement line) and a SHA-256 receipt.
//  - The audit log is hash-chained so edits to history are detectable.
//
// Run:   ADMIN_SECRET=... WEBHOOK_SECRET=... AGENT_TOKENS='{"tok_a":"routing"}' node server/vault-service.js
// See server/README.md for every setting. This is a control layer. It is not a bank and it does not do KYC, sanctions
// screening on the bank's side, or AUSTRAC reporting: your bank or provider does those.
"use strict";
const http = require("http"), crypto = require("crypto"), fs = require("fs"), path = require("path");
const Policy = require("../js/policy.js");

const env = process.env, num = (v, d) => (v !== undefined && v !== "" && !isNaN(+v) ? +v : d);
const CFG = {
  port: num(env.PORT, 8443), host: env.HOST || "127.0.0.1", origin: env.ALLOWED_ORIGIN || "",
  data: path.resolve(env.VAULT_DATA || "vault-data.json"), currency: (env.CURRENCY || "AUD").toUpperCase(),
  admin: env.ADMIN_SECRET || "", second: env.SECOND_APPROVER_SECRET || "", totp: env.ADMIN_TOTP_SECRET || "", ownerPub: env.OWNER_PUBLIC_KEY || "", webhook: env.WEBHOOK_SECRET || "",
  scheme: env.WEBHOOK_SCHEME || "raw", sigHeader: (env.SIG_HEADER || "x-signature").toLowerCase(), tsHeader: (env.TS_HEADER || "x-timestamp").toLowerCase(), tolerance: num(env.TOLERANCE_SEC, 300) * 1000,
  mode: (env.RAIL_MODE || "simulator").toLowerCase(), simDelay: num(env.SIM_DELAY_SEC, 5) * 1000,
  railBase: env.RAIL_BASE_URL || "", railKey: env.RAIL_API_KEY || "", payoutPath: env.RAIL_PAYOUT_PATH || "/payouts", statusPath: env.RAIL_STATUS_PATH || "/payouts/{id}", lookupPath: env.RAIL_LOOKUP_PATH || "/payouts?idempotency_key={idem}",
  idemHeader: env.RAIL_IDEM_HEADER || "Idempotency-Key", idPath: env.RAIL_ID_PATH || "id",
  balPath: env.RAIL_BALANCE_PATH || "", balField: env.RAIL_BALANCE_FIELD || "available", balUnit: (env.RAIL_BALANCE_UNIT || "decimal").toLowerCase(),
  namePath: env.RAIL_NAME_CHECK_PATH || "", nameField: env.RAIL_NAME_FIELD || "name", respNameField: env.RAIL_RESPONSE_NAME_FIELD || "",
  bodyTemplate: env.RAIL_BODY_TEMPLATE || '{"amount":"{{amount}}","currency":"{{currency}}","destination":{"bsb":"{{bsb}}","account_number":"{{account}}","payid":"{{payid}}","name":"{{label}}"},"reference":"{{reference}}","client_ref":"{{id}}"}',
  // Optional per-rail payout bodies (fall back to RAIL_BODY_TEMPLATE) and an optional SWIFT payout API.
  tplPayid: env.RAIL_BODY_TEMPLATE_PAYID || "", tplBsb: env.RAIL_BODY_TEMPLATE_BSB || "",
  swiftPath: env.RAIL_SWIFT_PATH || "",
  swiftTemplate: env.RAIL_SWIFT_BODY_TEMPLATE || '{"amount":"{{amount}}","currency":"{{currency}}","beneficiary":{"name":"{{beneficiary}}","address":"{{address}}","bank_bic":"{{bic}}","account":"{{account}}","bank_country":"{{country}}"},"charge_option":"{{charge}}","purpose":"{{purpose}}","reference":"{{reference}}","uetr":"{{uetr}}","client_ref":"{{id}}"}',
  balRefreshMs: num(env.RAIL_BALANCE_REFRESH_SEC, 60) * 1000, pollMs: num(env.RAIL_POLL_MINUTES, 2) * 60000,
  qNppHours: num(env.QUARANTINE_NPP_HOURS, 24), qDeHours: num(env.QUARANTINE_DE_HOURS, 72),
  jurisdictions: env.JURISDICTIONS_FILE || path.join(__dirname, "jurisdictions.json"),
  agents: (() => { try { return JSON.parse(env.AGENT_TOKENS || "{}"); } catch { return {}; } })(),
  provider: (env.RAIL_PROVIDER || "generic").toLowerCase()
};
// Provider adapter: "generic" uses the RAIL_* settings above; "airwallex" uses server/providers/airwallex.js.
const PROV = CFG.provider === "airwallex" ? require("./providers/airwallex.js")(env, CFG) : null;
if (PROV) {
  CFG.railBase = PROV.base; CFG.railKey = CFG.railKey || "set"; CFG.balPath = PROV.balancePath;
  if (!env.WEBHOOK_SCHEME) CFG.scheme = PROV.webhookScheme;
}
const ROLES = ["treasury", "routing", "settlement", "archivist", "auditor"];
const OPEN = ["AWAITING_APPROVAL", "AWAITING_MANUAL_SEND", "PENDING_GATEWAY"];       // money is on hold
const COUNTED = [...OPEN, "SETTLED"];                                                    // counts toward spending limits
const RULE_DEFAULTS = () => ({ coolingHours: CFG.mode === "live" ? 24 : 0, secondApprovalOverCents: 0, deadmanDays: num(env.DEADMAN_DAYS, CFG.mode === "live" ? 7 : 0), maxSubmissionsPerHour: 10, approvalExpiryHours: num(env.APPROVAL_EXPIRY_HOURS, 24), floatToleranceCents: 500, structuringCount: 3, segregationOfDuties: CFG.mode==="live"?1:0, stuckMinutes: 30, stuckSwiftHours: 72, totpOverCents: 0, slowSettleSeconds: 30 });

// ---------- state ----------
const fresh = () => ({ v: 2, balance: 0, holds: 0, frozen: false, openingSet: false, policy: { ...Policy.DEFAULTS }, rules: {}, recipients: [], denylist: [], transfers: {}, idem: {}, events: {}, journal: [], audit: [], seq: 0, totpUsed: 0, expectations: {}, statements: [], stmtLines: {}, unmatched: [], commodities: [], cmdSeq: 0, envelopes: { allocated: {}, since: {} }, checkin: 0, provBal: null });
let S = fresh();
function load() { try { S = { ...fresh(), ...JSON.parse(fs.readFileSync(CFG.data, "utf8")) }; } catch (e) { if (e.code !== "ENOENT") throw e; } S.rules = { ...RULE_DEFAULTS(), ...S.rules }; if (!S.checkin) S.checkin = Date.now(); }
function save() { const tmp = CFG.data + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(S)); fs.renameSync(tmp, CFG.data); }
const now = () => Date.now();
const id = p => `${p}-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const hmac = (k, m) => crypto.createHmac("sha256", k).update(m).digest("hex");
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const money = c => `${CFG.currency} ${(c / 100).toFixed(2)}`;
const norm = s => String(s || "").toUpperCase().replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const canon = o => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]])));
// Append-only, hash-chained log. Never trimmed (records must be kept for seven years).
function audit(type, detail, who) { const prev = S.audit.length ? S.audit[S.audit.length - 1].hash : "GENESIS", e = { n: S.audit.length + 1, ts: now(), type, detail: String(detail || ""), who: who || "", prev }; e.hash = sha([prev, e.n, e.ts, e.type, e.detail, e.who].join("|")); S.audit.push(e); }
const chainOk = () => { let prev = "GENESIS"; for (const e of S.audit) { if (e.prev !== prev || e.hash !== sha([e.prev, e.n, e.ts, e.type, e.detail, e.who].join("|"))) return false; prev = e.hash; } return true; };
class HttpError extends Error { constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || {}; } }

// ---------- journal (double entry; the sum of all accounts is always zero) ----------
const ACC = { fees: "expense:provider_fees", provAdj: "external:provider_reconciliation", reserve: "vault:reserve", inflight: "transfer:in_flight", quarantine: "vault:quarantine", funding: "external:rail_funding", opening: "equity:opening", dest: t => `external:${t.rail.toLowerCase()}:${t.destination}` };
const post = (dr, cr, cents, tx, memo) => S.journal.push({ id: ++S.seq, ts: now(), dr, cr, cents, tx: tx || "", memo: memo || "" });
const jbal = code => S.journal.reduce((n, j) => n + (j.dr === code ? j.cents : 0) - (j.cr === code ? j.cents : 0), 0);

// ---------- destinations: PayID, BSB+account, SWIFT ----------
const IBAN_LEN = { AD: 24, AE: 23, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24, SM: 27, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20 };
function ibanOk(s) { if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false; const L = IBAN_LEN[s.slice(0, 2)]; if (L && s.length !== L) return false; let rem = 0; for (const ch of s.slice(4) + s.slice(0, 4)) for (const d of (/\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55))) rem = (rem * 10 + +d) % 97; return rem === 1; }
const bad = m => new HttpError(400, "BAD_DESTINATION", m);
function normalizeDest(b) {
  const rail = String(b.rail_type || "").toUpperCase();
  if (rail === "PAYID") { const v = String(b.payid || "").trim().toLowerCase(); if (!/^\S{3,80}$/.test(v)) throw bad("PayID looks invalid."); return { rail, destination: v, bsb: "", account: "", payid: v }; }
  if (rail === "BSB_ACCOUNT") {
    const bsb = String(b.bsb || "").replace(/\D/g, ""), acct = String(b.account_number || "").replace(/\D/g, "");
    if (bsb.length !== 6) throw bad("BSB must be exactly 6 digits.");
    if (acct.length < 5 || acct.length > 10) throw bad("Account number must be 5 to 10 digits.");
    return { rail, destination: `${bsb}:${acct}`, bsb, account: acct, payid: "" };
  }
  if (rail === "SWIFT") {
    const bic = String(b.bic || "").toUpperCase().replace(/\s/g, ""), acct = String(b.iban || b.account_number || "").toUpperCase().replace(/\s/g, ""), cc = String(b.bank_country || "").toUpperCase();
    if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(bic)) throw bad("BIC must be 8 or 11 characters, for example DEUTDEFF.");
    if (!/^[A-Z]{2}$/.test(cc)) throw bad("bank_country must be a 2-letter country code.");
    if (bic.slice(4, 6) !== cc) throw bad(`The BIC says the bank is in ${bic.slice(4, 6)} but bank_country is ${cc}.`);
    if (IBAN_LEN[cc]) { if (!ibanOk(acct)) throw bad(`${cc} uses IBAN. The IBAN is missing or fails its check digits.`); }
    else if (!/^[A-Z0-9]{4,34}$/.test(acct)) throw bad("Account number must be 4 to 34 letters or digits.");
    return { rail, destination: `${bic}:${acct}`, bsb: "", account: acct, payid: "", bic, country: cc };
  }
  throw bad("rail_type must be PAYID, BSB_ACCOUNT or SWIFT.");
}
let J = { prohibited: {}, grey: {}, asOf: "" };
function loadJ() { try { J = JSON.parse(fs.readFileSync(CFG.jurisdictions, "utf8")); } catch { console.warn("Jurisdiction list not found: SWIFT payments cannot be screened."); } }
function screen(codes) {
  const hits = []; let level = "STANDARD";
  for (const c of codes.map(x => String(x || "").toUpperCase()).filter(Boolean)) {
    if (J.prohibited && J.prohibited[c]) { level = "PROHIBITED"; hits.push({ country: c, name: J.prohibited[c], level: "PROHIBITED" }); }
    else if (J.grey && J.grey[c]) { if (level !== "PROHIBITED") level = "GREY"; hits.push({ country: c, name: J.grey[c], level: "GREY" }); }
  }
  return { level, hits, listAsOf: J.asOf || "unknown" };
}

// ---------- helpers ----------
const spent24h = () => Object.values(S.transfers).filter(t => t.direction === "OUTBOUND" && COUNTED.includes(t.status) && t.t0 >= now() - 864e5).reduce((n, t) => n + t.amountCents, 0);
const recentTo = d => { const l = Object.values(S.transfers).filter(t => t.direction === "OUTBOUND" && COUNTED.includes(t.status) && t.rail === d.rail && t.destination === d.destination && t.t0 >= now() - 864e5); return { count: l.length, sum: l.reduce((n, t) => n + t.amountCents, 0) }; };
const state = () => ({ balance: S.balance, holds: S.holds, spent24h: spent24h(), frozen: S.frozen });
// ---------- the provider's balance: in live mode this, not a typed figure, decides what can be sent ----------
const LIVE = () => CFG.mode === "live";
// Sent to the provider but not settled yet: the provider has already taken it from the float, the vault has not.
const dispatchedUnsettled = () => Object.values(S.transfers).filter(t => t.direction === "OUTBOUND" && t.status === "PENDING_GATEWAY" && t.t2 && (t.rail !== "SWIFT" || t.viaApi)).reduce((n, t) => n + t.amountCents + (t.feeCents || 0), 0);
// Held for a payout that has not reached the provider yet (still in the float).
const undispatched = ex => Object.values(S.transfers).filter(t => t.id !== ex && t.direction === "OUTBOUND" && OPEN.includes(t.status) && !t.t2 && (t.rail !== "SWIFT" || CFG.swiftPath || PROV)).reduce((n, t) => n + t.amountCents, 0);
const quarantinedCents = () => quarantined().reduce((n, t) => n + t.amountCents, 0);
// Money that exists at the provider and is free: float minus not-yet-sent holds minus quarantined credits (they sit in the float but are not yours to spend yet).
const realFree = ex => S.provBal ? Math.max(0, S.provBal.cents - undispatched(ex) - quarantinedCents()) : 0;
// Positive drift = the vault shows more than the provider holds.
const providerDrift = () => S.provBal ? S.balance - (S.provBal.cents + dispatchedUnsettled() - quarantinedCents()) : null;
let floatBusy = false;
async function refreshFloat(who) {
  if (!CFG.balPath || CFG.mode !== "live") throw new HttpError(409, "NO_PROVIDER_BALANCE", "Reading the provider balance needs RAIL_MODE=live and RAIL_BALANCE_PATH.");
  if (floatBusy) return S.provBal; floatBusy = true;
  try { const c = toCents(await railGet(CFG.balPath)); S.provBal = { cents: c, ts: now() }; if (who) audit("provider_balance_read", money(c), who); save(); return S.provBal; }
  catch (e) { throw new HttpError(502, "PROVIDER_BALANCE_FAILED", `Could not read the provider balance (${e.message}).`); }
  finally { floatBusy = false; }
}
function liveFloatCheck(cents, ex) {
  if (!LIVE()) return null;
  if (!S.provBal) return { code: "PROVIDER_BALANCE_UNKNOWN", message: "The provider balance has not been read yet, so nothing can be sent. Use 'Read provider balance'." };
  if (now() - S.provBal.ts > 15 * 60000) return { code: "PROVIDER_BALANCE_STALE", message: "The provider balance is more than 15 minutes old. Read it again before sending." };
  const free = realFree(ex);
  if (cents > free) return { code: "PROVIDER_FUNDS_TOO_LOW", message: `Your provider account holds ${money(S.provBal.cents)}; after other pending payouts and quarantined credits only ${money(free)} can be sent. The vault figure alone cannot fund a payment: top up the provider account first.`, free };
  return null;
}
const findRecipient = d => S.recipients.find(r => r.railType === d.rail && r.target === d.destination);
const mask = t => t.rail === "PAYID" ? t.destination.replace(/^(.{2}).*(.{2})$/, "$1…$2") : `${t.destination.slice(0, 6)}:····${t.destination.slice(-3)}`;
const quarantined = () => Object.values(S.transfers).filter(t => t.direction === "INBOUND" && t.status === "QUARANTINED");
const fpBody = t => ({ tx_id: t.id, rail: t.rail, destination: t.destination, amount_cents: t.amountCents, currency: CFG.currency, reference: t.reference || "", nonce: t.nonce, expires_at: t.expiresAt || null, uetr: t.uetr || null });
const fingerprint = t => sha(canon(fpBody(t)));
const summary = t => `Pay ${money(t.amountCents)} to ${t.label} (${t.rail} ${mask(t)}) with reference "${t.reference || t.nonce}".${t.rail === "SWIFT" ? ` International transfer, charges ${t.swift.charge}, purpose "${t.swift.purpose}", UETR ${t.uetr}.` : ""} Fingerprint ${fingerprint(t).slice(0, 16)}.`;
const confirmation = t => { if (t.direction === "INBOUND") return t.status; if (t.status !== "SETTLED") return t.status === "PENDING_GATEWAY" ? "ACCEPTED_OR_PENDING" : t.status; const e = t.ev || {}; return e.e1 && e.e3 && t.proof ? "RECONCILED" : e.e1 && (e.e2 || e.e3) ? "CONFIRMED" : "SETTLED_NEEDS_EVIDENCE"; };
// ---------- commodity register (gold, silver, energy): records of holdings with reference codes ----------
// A register entry is a record of something held with a custodian. It never moves money and has no price. Agents may only propose.
const CMD_KINDS = { gold: ["GLD", "Gold", ["t", "kg", "ozt"]], silver: ["SLV", "Silver", ["t", "kg", "ozt"]], crude_oil: ["OIL", "Crude oil", ["t", "bbl"]], natural_gas: ["GAS", "Natural gas", ["MMBtu", "MWh"]], lng: ["LNG", "LNG", ["t", "MMBtu"]], coal: ["COL", "Coal", ["t"]], diesel: ["DSL", "Diesel", ["t", "bbl"]] };
function cmdView(c) { return { ref: c.ref, kind: c.kind, name: CMD_KINDS[c.kind][1], quantity: c.qtyMicro / 1e6, unit: c.unit, status: c.status, location: c.location, custodian: c.custodian, external_ref: c.externalRef, note: c.note, proposed_by: c.by, created_ms: c.ts, confirmed_ms: c.confirmedTs || null, voided_reason: c.voidReason || null }; }
function cmdTotals() { const o = {}; for (const c of S.commodities) if (c.status === "CONFIRMED") { const k = `${c.kind}|${c.unit}`; o[k] = (o[k] || 0) + c.qtyMicro; } return Object.entries(o).map(([k, v]) => { const [kind, unit] = k.split("|"); return { kind, name: CMD_KINDS[kind][1], unit, quantity: v / 1e6 }; }); }
function cmdAdd(b, who) {
  const k = CMD_KINDS[String(b.kind || "")]; if (!k) throw new HttpError(400, "BAD_KIND", `kind must be one of: ${Object.keys(CMD_KINDS).join(", ")}.`);
  const unit = String(b.unit || k[2][0]); if (!k[2].includes(unit)) throw new HttpError(400, "BAD_UNIT", `${k[1]} is recorded in: ${k[2].join(", ")}.`);
  const q = Number(b.quantity); if (!Number.isFinite(q) || q <= 0 || q > 1e9) throw new HttpError(400, "BAD_QUANTITY", "quantity must be more than zero.");
  const qtyMicro = Math.round(q * 1e6); if (!Number.isSafeInteger(qtyMicro)) throw new HttpError(400, "BAD_QUANTITY", "quantity is too large.");
  const key = String(b.idempotency_key || ""); if (key) { const ex = S.commodities.find(c => c.idem === key); if (ex) return ex; }
  const owner = who === "owner", yr = new Date().getFullYear(); S.cmdSeq = (S.cmdSeq || 0) + 1;
  const c = { ref: `CMD-${k[0]}-${yr}-${String(S.cmdSeq).padStart(4, "0")}`, kind: String(b.kind), qtyMicro, unit, status: owner ? "CONFIRMED" : "PROPOSED", location: String(b.location || "").slice(0, 80), custodian: String(b.custodian || "").slice(0, 80), externalRef: String(b.external_ref || "").slice(0, 60), note: String(b.note || "").slice(0, 200), by: who, ts: now(), idem: key || undefined, confirmedTs: owner ? now() : 0 };
  S.commodities.push(c); audit(owner ? "commodity_recorded" : "commodity_proposed", `${c.ref} ${q} ${unit} ${c.kind}`, who); save(); return c;
}
function cmdAct(ref, act, b) {
  const c = S.commodities.find(x => x.ref === ref); if (!c) throw new HttpError(404, "NOT_FOUND", "No register entry with that reference.");
  if (act === "confirm") { if (c.status !== "PROPOSED") throw new HttpError(409, "BAD_STATE", "Only proposed entries can be confirmed."); c.status = "CONFIRMED"; c.confirmedTs = now(); audit("commodity_confirmed", c.ref, "owner"); }
  else { if (c.status === "VOID") throw new HttpError(409, "BAD_STATE", "Already void."); const r = String(b.reason || "").trim(); if (!r) throw new HttpError(400, "REASON_REQUIRED", "Give a reason. Entries are kept, never deleted."); c.status = "VOID"; c.voidReason = r.slice(0, 200); audit("commodity_voided", `${c.ref}: ${c.voidReason}`, "owner"); }
  save(); return c;
}

// ---------- envelopes (five virtual sub-vaults inside the one vault) and settlement speed ----------
const ENVS = { liquidity: { name: "Liquidity", payable: true }, tax: { name: "Tax", payable: true }, bills: { name: "Bills", payable: true }, yield: { name: "Yield", payable: false }, sweep: { name: "Sweep (overflow staging)", payable: false } };
const envOf = t => t.envelope || "liquidity";
function envSpent(e) { const since = (S.envelopes.since || {})[e] || 0; return Object.values(S.transfers).filter(t => t.direction === "OUTBOUND" && envOf(t) === e && t.t0 >= since && COUNTED.includes(t.status)).reduce((a, t) => a + t.amountCents, 0); }
function envView() { const al = S.envelopes.allocated || {}, tot = Object.values(al).reduce((a, b) => a + b, 0); return { enforced: tot > 0, allocated_total_cents: tot, unallocated_cents: Math.max(0, S.balance - tot), envelopes: Object.entries(ENVS).map(([k, v]) => ({ id: k, name: v.name, payable: v.payable, allocated_cents: al[k] || 0, spent_cents: envSpent(k), available_cents: Math.max(0, (al[k] || 0) - envSpent(k)) })) }; }
function setEnvelopes(b) {
  const al = {}; for (const k of Object.keys(ENVS)) { const v = b.allocations && b.allocations[k]; if (v === undefined) { al[k] = (S.envelopes.allocated || {})[k] || 0; continue; } if (!Number.isSafeInteger(v) || v < 0) throw new HttpError(400, "BAD_AMOUNT", `${k} must be a whole number of cents, zero or more.`); al[k] = v; }
  const tot = Object.values(al).reduce((a, c) => a + c, 0); if (tot > S.balance) throw new HttpError(400, "OVER_ALLOCATED", `Envelopes add up to ${money(tot)} but the vault holds ${money(S.balance)}.`);
  const old = S.envelopes.allocated || {}, since = { ...(S.envelopes.since || {}) }; for (const k of Object.keys(ENVS)) if (al[k] !== (old[k] || 0)) since[k] = now();
  S.envelopes = { allocated: al, since }; audit("envelopes_set", JSON.stringify(al), "owner"); save(); return envView();
}
function velocity() {
  const by = {}; for (const t of Object.values(S.transfers)) if (t.direction === "OUTBOUND" && t.status === "SETTLED" && t.settleMs != null) (by[t.rail] = by[t.rail] || []).push(t);
  const out = Object.entries(by).map(([rail, a]) => { const ms = a.map(t => t.settleMs).sort((x, y) => x - y); return { rail, count: ms.length, avg_ms: Math.round(ms.reduce((x, y) => x + y, 0) / ms.length), p95_ms: ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))], slow: a.filter(t => t.slow).length }; });
  const last = (by.PAYID || []).sort((x, y) => y.t3 - x.t3).slice(0, 5), degraded = last.length >= 3 && last.filter(t => t.slow).length >= 3;
  return { limit_seconds: S.rules.slowSettleSeconds, rails: out, instant_rail_degraded: degraded, advice: degraded ? "Recent PayID payments are settling slowly. Treat new payments as slower, allow for the next Direct Entry cycle, and check the provider status. Nothing is rerouted automatically." : "" };
}

// One click for the limits in the personal-use brief. The owner can still change every value afterwards.
function applyPersonalProfile() {
  S.policy = { ...S.policy, reserveCeilingCents: 5000000, reserveFloorCents: 200000, dailyCapCents: 250000 };
  S.rules = { ...S.rules, totpOverCents: 25000, slowSettleSeconds: 30 };
  audit("profile_applied", "Personal AUD profile: ceiling 50,000, floor 2,000, daily 2,500, 2FA code above 250", "owner"); save();
}
function stageOf(t) {
  if (t.direction !== "OUTBOUND") return t.status === "SETTLED" ? "SETTLEMENT" : "TRACKING";
  if (t.status === "AWAITING_APPROVAL") return "APPROVAL";
  if (t.status === "AWAITING_MANUAL_SEND") return "RELEASE";
  if (t.status === "PENDING_GATEWAY") return "TRACKING";
  if (t.status === "SETTLED") return (t.ev && t.ev.e3) ? "DONE" : "SETTLEMENT";
  return "CLOSED";
}
function view(t) {
  const needs2 = !!t.needSecond, a = t.approvals || {};
  return { tx_id: t.id, direction: t.direction, status: t.status, confirmation: confirmation(t), reason: t.reason || null, rail: t.rail, destination: mask(t), label: t.label, amount_cents: t.amountCents, currency: CFG.currency, reference_nonce: t.nonce, reference: t.reference, requested_by: t.agent, t0_intent_ms: t.t0, t1_approved_ms: t.t1 || null, t2_dispatched_ms: t.t2 || null, t3_settled_ms: t.t3 || null, gateway_id: t.gatewayId || null, uetr: t.uetr || null, receipt_sha256: t.receipt || null, delivery: delivery(t), notes: (t.notes || []).slice(-3),
    evidence: { e1: !!(t.ev && t.ev.e1), e2: !!(t.ev && t.ev.e2), e3: !!(t.ev && t.ev.e3) }, release_at_ms: t.releaseAt || null, expires_at_ms: t.expiresAt || null,
    fingerprint: t.direction === "OUTBOUND" ? fingerprint(t) : null, summary: t.direction === "OUTBOUND" ? summary(t) : null, via_api: t.rail !== "SWIFT" || !!t.viaApi, maker: t.agent, envelope: envOf(t), settle_ms: t.settleMs == null ? null : t.settleMs, slow_settlement: !!t.slow, stage: stageOf(t), exception: t.exception || null, needs_second_approval: needs2, owner_approved: !!a.owner, second_approved: !!a.second, jurisdiction: t.swift ? t.swift.level : t.originLevel || null };
}
function delivery(t) { if (!t.t3 || t.direction === "INBOUND") return { total_delivery_ms: null, classification: "PENDING" }; const ms = t.t3 - t.t0; if (t.rail === "SWIFT") return { total_delivery_ms: ms, classification: "SWIFT (hours to days is normal)" }; return { total_delivery_ms: ms, classification: ms < 60000 ? "NPP_INSTANT (under 60 s)" : "SLOW (over 60 s: probably batch settlement)" }; }
function status() {
  const p = S.policy, h = Policy.headroom(state(), p), q = quarantinedCents();
  // Live: what can be sent is capped by money the provider holds, never by the vault figure alone.
  const real = LIVE() ? (S.provBal ? realFree() : 0) : null, maxNow = real == null ? h.maxSpendableNow : Math.min(h.maxSpendableNow, real);
  return { currency: CFG.currency, mode: CFG.mode, balance_cents: S.balance, holds_cents: S.holds, quarantined_cents: q, reserve_floor_cents: p.reserveFloorCents, reserve_ceiling_cents: p.reserveCeilingCents, spendable_headroom_cents: h.spendable, daily_cap_cents: p.dailyCapCents, daily_remaining_cents: h.dailyLeft, per_tx_cap_cents: p.perTxCapCents, max_spendable_now_cents: maxNow, over_ceiling_cents: h.overCeiling, sweep_suggested: h.overCeiling > 0, circuit_breaker_frozen: S.frozen,
    provider_float_cents: S.provBal ? S.provBal.cents : null, provider_float_read_at: S.provBal ? new Date(S.provBal.ts).toISOString() : null, provider_free_cents: real, provider_drift_cents: LIVE() ? providerDrift() : null, swift_via_api: !!CFG.swiftPath || !!PROV, provider: PROV ? PROV.name : "generic", provider_sandbox: !!(PROV && PROV.sandbox), updated_at: new Date().toISOString() };
}

// ---------- receipts ----------
function receiptBody(t) { return { tx_id: t.id, direction: t.direction, gateway_id: t.gatewayId || "", amount_cents: t.amountCents, currency: CFG.currency, destination: t.destination, reference_nonce: t.nonce, status: "SETTLED", t0_intent_ms: t.t0, t1_approved_ms: t.t1 || null, t2_dispatched_ms: t.t2 || null, t3_settled_ms: t.t3 }; }
const sealReceipt = t => { t.receipt = sha(canon(receiptBody(t))); };
const receiptOk = t => !!t.receipt && eq(sha(canon(receiptBody(t))), t.receipt);

// ---------- the gate: every rule, in order ----------
function gate(b, dry) {
  const dest = normalizeDest(b), cents = b.amount_cents, st0 = state();      // judged on the state before any alarm below, so the caller learns nothing
  let rec = findRecipient(dest);
  if (S.denylist.some(x => x.rail === dest.rail && x.target === dest.destination)) {      // canary payee: look like "not allowed", but raise the alarm
    if (!dry) { S.frozen = true; audit("CANARY_HIT", `Intent named the decoy payee ${dest.rail}. Vault frozen: something upstream was manipulated.`, "system"); save(); }
    rec = null;
  }
  const ev = Policy.evaluate(st0, S.policy, { amount: cents, requireAllowlist: true, recipient: rec ? { allowed: true, maxSingleCents: rec.maxSingleCents } : null, recipientRecent: recentTo(dest), structuringCount: S.rules.structuringCount });
  const deny = (code, message, extra) => Object.assign(ev, { ok: false, code, message, requiresApproval: false }, extra || {});
  if (ev.ok && rec && rec.coolingUntil > now()) deny("PAYEE_COOLING_OFF", `This recipient was added recently. Payments are held back until ${new Date(rec.coolingUntil).toISOString()} so a changed account number can be noticed.`, { availableAt: rec.coolingUntil });
  if (ev.ok && S.rules.maxSubmissionsPerHour && Object.values(S.transfers).filter(t => t.direction === "OUTBOUND" && t.t0 >= now() - 36e5).length >= S.rules.maxSubmissionsPerHour) {
    if (!dry) { S.frozen = true; audit("BURST_FREEZE", `More than ${S.rules.maxSubmissionsPerHour} payment requests in one hour. Vault frozen.`, "system"); save(); }
    deny("RATE_LIMIT_FREEZE", "Too many payment requests in one hour. The vault has been frozen for the owner to review.");
  }
  if (ev.ok) { const f = liveFloatCheck(cents); if (f) deny(f.code, f.message, f.free != null ? { maxSpendableNow: f.free } : {}); }
  const envId = String(b.envelope || "liquidity");
  if (ev.ok) { if (!ENVS[envId]) deny("BAD_ENVELOPE", `envelope must be one of: ${Object.keys(ENVS).join(", ")}.`); else if (!ENVS[envId].payable) deny("ENVELOPE_NOT_PAYABLE", `${ENVS[envId].name} is not paid out from directly. Move the amount to Liquidity, Tax or Bills first.`); else { const v = envView(); if (v.enforced) { const e = v.envelopes.find(x => x.id === envId); if (cents > e.available_cents) deny("ENVELOPE_EXCEEDED", `The ${e.name} envelope has ${money(e.available_cents)} left, which is less than ${money(cents)}.`, { maxSpendableNow: e.available_cents }); } } }
  if (ev.ok && S.rules.secondApprovalOverCents && cents > S.rules.secondApprovalOverCents) ev.requiresApproval = true;
  return { dest, cents, rec, ev };
}
const STATUS_FOR = c => c === "VAULT_FROZEN" || c === "RATE_LIMIT_FREEZE" ? 423 : c === "RECIPIENT_NOT_ALLOWED" ? 403 : c === "PROVIDER_FUNDS_TOO_LOW" ? 402 : 409;
const denyErr = (ev, cents) => new HttpError(STATUS_FOR(ev.code), ev.code, ev.message, { requested_amount_cents: cents, max_spendable_now_cents: ev.maxSpendableNow, reserve_floor_cents: ev.reserveFloorCents, daily_remaining_cents: ev.dailyRemainingCents, ...(ev.availableAt ? { available_at: new Date(ev.availableAt).toISOString() } : {}) });
const makerIsOwner = (o) => !!(S.rules.segregationOfDuties && o.direction !== "INBOUND" && o.agent === "owner");
const newTransfer = (o) => { const needSecond = !!(S.rules.secondApprovalOverCents && o.amountCents > S.rules.secondApprovalOverCents) || makerIsOwner(o); return { id: id("OUT"), direction: "OUTBOUND", nonce: id("VLT").slice(0, 12), t0: now(), notes: [], ev: {}, approvals: {}, needSecond, expiresAt: S.rules.approvalExpiryHours ? now() + S.rules.approvalExpiryHours * 36e5 : 0, ...o }; };

function queue(b, agent) {
  const key = String(b.idempotency_key || ""); if (key.length < 8 || key.length > 64) throw new HttpError(400, "BAD_IDEMPOTENCY_KEY", "idempotency_key must be 8 to 64 characters.");
  if (!Number.isSafeInteger(b.amount_cents)) throw new HttpError(400, "BAD_AMOUNT", "amount_cents must be a whole number of cents.");
  if (String(b.rail_type || "").toUpperCase() === "SWIFT") throw new HttpError(400, "USE_SWIFT_INSTRUCT", "International payments use the SWIFT instruction flow, which the owner starts.");
  if (S.rules.segregationOfDuties && agent === "owner" && !CFG.second) throw new HttpError(409, "CHECKER_NOT_CONFIGURED", "Separation of duties is on: a payment you start yourself needs a different person to approve it. Set SECOND_APPROVER_SECRET for the checker, or switch the rule off in Controls.");
  const { dest, cents, rec, ev } = gate(b, false);
  const reference = String(b.description || b.reference || "").slice(0, 35);
  const hash = sha(canon({ amount: cents, d: dest.destination, r: dest.rail }));
  const existing = S.idem[key] && S.transfers[S.idem[key].tx];
  if (existing) { if (S.idem[key].hash !== hash) throw new HttpError(422, "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD", "That key was already used for a different payment."); return { replay: true, transfer: view(existing) }; }
  if (!ev.ok) { audit(ev.code === "STRUCTURING_SUSPECTED" ? "STRUCTURING_ALERT" : "policy_denied", `${agent}: ${ev.code} ${cents}c to ${mask({ rail: dest.rail, destination: dest.destination })}`, agent); save(); throw denyErr(ev, cents); }
  const t = newTransfer({ idem: key, rail: dest.rail, destination: dest.destination, bsb: dest.bsb, account: dest.account, payid: dest.payid, label: rec.label, expectedName: rec.expectedName || "", amountCents: cents, reference, agent, envelope: String(b.envelope || "liquidity"), status: "AWAITING_APPROVAL" });
  S.holds += cents; post(ACC.inflight, ACC.reserve, cents, t.id, "Hold for payout");
  S.transfers[t.id] = t; S.idem[key] = { tx: t.id, hash }; audit("queued", `${t.id} ${cents}c ${t.status}`, agent);
  save();
  return { replay: false, transfer: view(t), requires_human_approval: ev.requiresApproval };
}
function release(t, note) { S.holds -= t.amountCents; post(ACC.reserve, ACC.inflight, t.amountCents, t.id, note); }

// ---------- owner approval: password (+ code) (+ signature from a separate device) (+ second approver) ----------
function ownerKey() { if (!CFG.ownerPub) return null; return CFG.ownerPub.includes("BEGIN") ? crypto.createPublicKey(CFG.ownerPub) : crypto.createPublicKey({ key: Buffer.from(CFG.ownerPub, "base64"), format: "der", type: "spki" }); }
function sigOk(t, sig) { try { return !!sig && crypto.verify(null, Buffer.from(fingerprint(t)), ownerKey(), Buffer.from(String(sig), "base64")); } catch { return false; } }
function approve(txid, who, sig) {
  const t = S.transfers[txid]; if (!t || t.status !== "AWAITING_APPROVAL") throw new HttpError(404, "NOT_AWAITING_APPROVAL", "No transfer with that id is waiting for approval.");
  if (S.frozen) throw new HttpError(423, "VAULT_FROZEN", "The vault is frozen.");
  if (t.expiresAt && t.expiresAt < now()) { expire(t); throw new HttpError(410, "APPROVAL_EXPIRED", "This request expired before it was approved. The hold was released. Ask for it again."); }
  if (who === "second") { if (!t.needSecond) throw new HttpError(409, "SECOND_NOT_NEEDED", "This payment does not need a second approver."); t.approvals.second = { ts: now() }; audit("second_approved", t.id, "second"); }
  else {
    if (CFG.ownerPub && !sigOk(t, sig)) throw new HttpError(403, "SIGNATURE_REQUIRED", "Approval needs a signature from your signing device over this payment's fingerprint.", { fingerprint: fingerprint(t), summary: summary(t) });
    t.approvals.owner = { ts: now(), signed: !!CFG.ownerPub }; audit("owner_approved", `${t.id}${CFG.ownerPub ? " (signed)" : ""}`, "owner");
  }
  if (!t.approvals.owner || (t.needSecond && !t.approvals.second)) { save(); return { ...view(t), waiting_for: !t.approvals.owner ? "owner" : "second approver" }; }
  const free = S.balance - (S.holds - t.amountCents) - S.policy.reserveFloorCents;
  if (t.amountCents > free) { t.status = "REJECTED"; release(t, "Reserve floor would be breached at approval"); t.notes.push("Rejected at approval: reserve floor"); audit("rejected_at_approval", t.id, who); save(); throw new HttpError(409, "RESERVE_FLOOR_BREACH_AT_APPROVAL", "The vault no longer has enough above its floor. The hold was released.", { max_allowed_now_cents: Math.max(0, free) }); }
  if (t.rail !== "SWIFT" || CFG.swiftPath || PROV) { const f = liveFloatCheck(t.amountCents, t.id); if (f) { save(); throw new HttpError(f.code === "PROVIDER_FUNDS_TOO_LOW" ? 402 : 409, f.code, f.message + " The request is still waiting: approve it again once the money is there.", f.free != null ? { max_allowed_now_cents: f.free } : {}); } }
  t.t1 = now();
  if (t.rail === "SWIFT" && !CFG.swiftPath && !PROV) { t.status = "AWAITING_MANUAL_SEND"; t.notes.push("Approved. Send it in your bank or provider portal using the instruction pack, then record the bank advice."); audit("approved_swift", t.id, who); save(); return view(t); }
  t.status = "PENDING_GATEWAY"; save(); dispatch(t.id).catch(e => console.error("dispatch", e.message)); return view(t);
}
function expire(t) { t.status = "EXPIRED"; release(t, "Approval window expired"); t.notes.push("Expired without approval"); audit("expired", t.id); save(); }
function cancel(txid, who) {
  const t = S.transfers[txid]; if (!t || !["AWAITING_APPROVAL", "AWAITING_MANUAL_SEND"].includes(t.status)) throw new HttpError(409, "NOT_CANCELLABLE", "Only transfers that have not been sent can be cancelled.");
  t.status = "REJECTED"; release(t, "Cancelled by owner"); t.notes.push("Cancelled by owner"); audit("cancelled", t.id, who); save(); return view(t);
}
function fail(t, why) { if (t.status === "FAILED_REVERSED") return; t.status = "FAILED_REVERSED"; release(t, `Reversed: ${why}`); t.notes.push(why); audit("failed_reversed", `${t.id}: ${why}`); save(); }

// ---------- sending through the provider ----------
const getPath = (o, p) => String(p).split(".").filter(Boolean).reduce((x, k) => (x == null ? x : x[k]), o);
function fillBody(t) {
  const sw = t.swift || {}, v = { amount: (t.amountCents / 100).toFixed(2), amount_cents: String(t.amountCents), currency: CFG.currency, bsb: t.bsb, account: t.account, payid: t.payid, label: t.label, reference: t.reference || t.nonce, id: t.id, idempotency_key: "rail-" + t.id,
    uetr: t.uetr || "", bic: sw.bic || "", country: sw.country || "", charge: sw.charge || "", purpose: sw.purpose || "", beneficiary: sw.beneficiary || t.label, address: sw.address || "" };
  const tpl = t.rail === "SWIFT" ? CFG.swiftTemplate : t.rail === "PAYID" ? CFG.tplPayid || CFG.bodyTemplate : CFG.tplBsb || CFG.bodyTemplate;
  return tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => k in v ? JSON.stringify(String(v[k])).slice(1, -1) : m); }
const authHeaders = async () => PROV ? PROV.headers() : { authorization: "Bearer " + CFG.railKey };
// One call to the provider. A provider token that has expired is renewed once and the call repeated.
async function railFetch(p, opt = {}, retried) {
  const r = await fetch(CFG.railBase.replace(/\/+$/, "") + p, { ...opt, headers: { ...(await authHeaders()), ...(opt.headers || {}) }, signal: AbortSignal.timeout(15000) });
  if (r.status === 401 && PROV && !retried) { PROV.reset(); return railFetch(p, opt, true); }
  return r;
}
const railGet = async p => { const r = await railFetch(p); if (!r.ok) { let m = ""; try { const j = await r.json(); m = j.message || j.code || ""; } catch { /* no body */ } throw new Error("HTTP " + r.status + (m ? ": " + m : "")); } return r.json(); };
const toCents = j => { if (PROV) return PROV.balanceCents(j, CFG.currency); const v = getPath(j, CFG.balField); if (v == null || isNaN(+v)) throw new Error("no balance in response"); return CFG.balUnit === "cents" ? Math.round(+v) : Math.round(+v * 100); };
async function dispatch(txid) {
  const t = S.transfers[txid]; if (!t || t.status !== "PENDING_GATEWAY" || t.t2) return;
  t.t2 = now();
  if (t.rail === "SWIFT") t.viaApi = true;
  if (CFG.mode !== "live") { t.sim = { at: now() + CFG.simDelay }; t.gatewayId = "SIM-" + t.id; t.ev.e1 = { src: "SIMULATOR", ref: t.gatewayId, ts: now() }; t.notes.push("SIMULATOR: no money was sent."); save(); return; }
  save();
  if (CFG.balPath) { try { const b = toCents(await railGet(CFG.balPath)); t.preBal = b; t.preTs = now(); S.provBal = { cents: b, ts: now() }; if (b < t.amountCents) return fail(t, "The provider float is lower than this payment. Nothing was sent. Top it up in your bank app."); } catch { return fail(t, "Could not read the provider float. Nothing was sent."); } }
  if (CFG.namePath && t.expectedName && t.rail !== "SWIFT") {
    try { const j = await railGet(CFG.namePath.replace("{payid}", encodeURIComponent(t.payid)).replace("{bsb}", t.bsb).replace("{account}", t.account)); const got = String(getPath(j, CFG.nameField) || ""); t.nameShown = got;
      if (norm(got) !== norm(t.expectedName)) { audit("NAME_MISMATCH", `${t.id}: bank shows "${got}", expected "${t.expectedName}"`); return fail(t, `PAYEE_NAME_MISMATCH: the bank shows “${got}” but you expected “${t.expectedName}”. Nothing was sent and no other route is tried.`); }
    } catch { return fail(t, "The payee name check was unavailable. Nothing was sent."); }
  }
  let res; try { res = PROV ? await railFetch(PROV.payoutPath(t), { method: "POST", headers: { "content-type": "application/json" }, body: PROV.payoutBody(t, CFG.currency) })
    : await railFetch(t.rail === "SWIFT" ? CFG.swiftPath : CFG.payoutPath, { method: "POST", headers: { "content-type": "application/json", [CFG.idemHeader]: "rail-" + t.id }, body: fillBody(t) }); } catch { t.notes.push("Rail unreachable: outcome unknown. Not re-sent. Use check."); audit("rail_unknown", t.id); save(); return; }
  const text = await res.text(); let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
  if (res.ok) {
    t.gatewayId = PROV ? PROV.idFrom(j) : String(getPath(j, CFG.idPath) || ""); t.feeCents = PROV ? PROV.feeCents(j) : 0; t.ev.e1 = { src: "PROVIDER_API", ref: t.gatewayId, ts: now() };
    t.notes.push(`Rail accepted (HTTP ${res.status})${PROV && j && j.status ? `, provider status ${j.status}` : ""}${t.feeCents ? `, fee ${money(t.feeCents)}` : ""}${j && j.short_reference_id ? `, ref ${j.short_reference_id}` : ""}`); audit("rail_accepted", `${t.id} ${t.gatewayId}`); save();
    if (CFG.respNameField && t.expectedName) { const got = String(getPath(j, CFG.respNameField) || ""); if (got && norm(got) !== norm(t.expectedName)) { S.frozen = true; audit("NAME_MISMATCH_AFTER_SEND", `${t.id}: provider says "${got}", expected "${t.expectedName}". Vault frozen. Contact the bank now.`); save(); } }
    if (CFG.balPath && t.preBal != null) { try { const after = toCents(await railGet(CFG.balPath)); S.provBal = { cents: after, ts: now() };
      const conc = Object.values(S.transfers).filter(x => x.id !== t.id && (x.rail !== "SWIFT" || x.viaApi) && x.t2 && x.t2 >= t.preTs).reduce((n, x) => n + x.amountCents + (x.feeCents || 0), 0), expected = t.amountCents + (t.feeCents || 0) + conc + S.rules.floatToleranceCents;
      if (t.preBal - after > expected) { S.frozen = true; audit("FLOAT_DROP_UNEXPECTED", `${t.id}: float fell by ${t.preBal - after}c, expected about ${t.amountCents + conc}c. Vault frozen.`); } save(); } catch { /* post-flight read is best effort */ } }
  } else if (res.status >= 400 && res.status < 500 && ![408, 409, 429].includes(res.status)) fail(t, `Rail rejected the payout (HTTP ${res.status})${j && (j.message || j.code) ? `: ${j.code ? j.code + " " : ""}${j.message || ""}${j.source ? " [field " + j.source + "]" : ""}` : ""}`);
  else { t.notes.push(`Rail answered HTTP ${res.status}: outcome unknown. Not re-sent. Use check.`); audit("rail_unknown", t.id); save(); }
}
async function check(txid) {
  const t = S.transfers[txid]; if (!t) throw new HttpError(404, "NOT_FOUND", "Unknown transfer.");
  if (CFG.mode !== "live") { simTick(true); return view(t); }
  const recheck = PROV && t.status === "SETTLED" && t.gatewayId;     // a PAID transfer can still fail later
  if (!recheck && (t.status !== "PENDING_GATEWAY" || (t.rail === "SWIFT" && !t.viaApi))) return view(t);
  t.lastPoll = now();
  if (PROV) {
    let j; try { j = PROV.one(await railGet(t.gatewayId ? PROV.statusPath(t.gatewayId) : PROV.lookupPath(t))); } catch (e) { throw new HttpError(502, "LOOKUP_FAILED", `The provider lookup failed (${e.message}).`); }
    if (!j) { t.notes.push("Lookup: the provider has no record of this payout"); save(); return view(t); }
    const c = PROV.classify(j), gid = PROV.idFrom(j) || t.gatewayId; if (gid && !t.gatewayId) t.gatewayId = gid;
    if (t.status === "SETTLED") { if (c.state === "failed") returnSettled(t, `Provider now says ${c.raw}`); return view(t); }
    if (c.state === "settled") settle(t, gid, "PROVIDER_STATUS_QUERY", c.raw); else if (c.state === "failed") fail(t, `Provider says ${c.raw}`); else { if (t.lastSeen !== c.raw) { t.notes.push(`Provider status ${c.raw}`); t.lastSeen = c.raw; } save(); }
    return view(t);
  }
  const p = t.gatewayId ? (t.rail === "SWIFT" && env.RAIL_SWIFT_STATUS_PATH ? env.RAIL_SWIFT_STATUS_PATH : CFG.statusPath).replace("{id}", encodeURIComponent(t.gatewayId)) : CFG.lookupPath.replace("{idem}", encodeURIComponent("rail-" + t.id));
  let j; try { j = await railGet(p); } catch (e) { throw new HttpError(502, "LOOKUP_FAILED", `The provider lookup failed (${e.message}).`); }
  if (Array.isArray(j)) j = j[0]; else if (j && Array.isArray(j.data)) j = j.data[0];
  if (!j) { t.notes.push("Lookup: the provider has no record of this payout"); save(); return view(t); }
  const st = String(getPath(j, env.RAIL_STATUS_FIELD || "status") || "").toLowerCase(), gid = String(getPath(j, CFG.idPath) || t.gatewayId || "");
  if (gid && !t.gatewayId) t.gatewayId = gid;
  if (/settled|completed|paid/.test(st)) settle(t, gid, "PROVIDER_STATUS_QUERY", "lookup"); else if (/fail|reject|cancel/.test(st)) fail(t, `Provider says ${st}`); else { t.notes.push(`Lookup: provider says “${st || "unknown"}”`); save(); }
  return view(t);
}
function returnSettled(t, why) {
  if (t.status !== "SETTLED") return; S.balance += t.amountCents; post(ACC.reserve, ACC.dest(t), t.amountCents, t.id, "Returned by bank"); t.status = "RETURNED"; t.notes.push(`Returned after settlement: ${why}`); audit("returned", `${t.id}: ${why}`); save();
}
function settle(t, gatewayId, src, ref) {
  if (t.status !== "PENDING_GATEWAY") return;
  S.balance -= t.amountCents; S.holds -= t.amountCents; post(ACC.dest(t), ACC.inflight, t.amountCents, t.id, "Settled");
  if (t.feeCents) { S.balance -= t.feeCents; post(ACC.fees, ACC.reserve, t.feeCents, t.id, "Provider fee"); t.notes.push(`Provider fee ${money(t.feeCents)} booked`); }
  t.status = "SETTLED"; t.t3 = now(); if (gatewayId && !t.gatewayId) t.gatewayId = gatewayId; t.ev.e2 = { src, ref: ref || "", ts: now() }; t.settleMs = t.t3 - (t.t2 || t.t1 || t.t0);
  if (t.rail === "PAYID" && S.rules.slowSettleSeconds && t.settleMs > S.rules.slowSettleSeconds * 1000) { t.slow = true; t.notes.push(`Slow for an instant rail: settled in ${(t.settleMs / 1000).toFixed(1)} s.`); audit("SLOW_SETTLEMENT", `${t.id} PayID took ${t.settleMs} ms (limit ${S.rules.slowSettleSeconds} s)`, "system"); }
  sealReceipt(t); audit("settled", `${t.id} via ${src}, ${t.t3 - t.t0} ms`); save();
}

// ---------- inbound money: expect it, quarantine it, prove it, then release it ----------
function matchExpectation(j, cents) {
  const ex = Object.values(S.expectations).find(e => e.status === "EXPECTED" && ((e.alias && j.alias && e.alias === String(j.alias)) || (e.reference && j.reference && e.reference === String(j.reference))));
  if (!ex) return { reason: "UNEXPECTED", note: "No matching expectation: investigate before anything else." };
  if (cents > ex.amountCents) return { ex, reason: "OVERPAYMENT", note: `Expected ${money(ex.amountCents)} but ${money(cents)} arrived. The whole amount stays quarantined. Do not refund or pass on any of it until it is reconciled on your statement and the bank confirms it cannot be recalled.` };
  const nameOk = !j.payer_name || !ex.payer || norm(j.payer_name) === norm(ex.payer);
  if (cents === ex.amountCents && nameOk) return { ex, reason: "MATCHED_EXPECTATION", note: "Matches the expectation. Waiting for the statement line and the buffer period." };
  return { ex, reason: "PROPOSED_MATCH", note: "Amount or payer name differs slightly. The owner must confirm this is the expected payment." };
}
function receiveInbound(j, eid) {
  const c = j.amount_cents; if (!Number.isSafeInteger(c) || c <= 0) return "ignored: bad amount";
  const rail = String(j.rail || "NPP").toUpperCase(), hrs = rail === "DE" ? CFG.qDeHours : rail === "SWIFT" ? 0 : CFG.qNppHours;
  const m = matchExpectation(j, c), org = screen([j.origin_country]);
  let reason = m.reason, note = m.note;
  if (org.level === "PROHIBITED") { reason = "PROHIBITED_ORIGIN"; note = "The sender is in a jurisdiction your plan prohibits. Do not release. Speak to your bank and a compliance adviser."; }
  else if (org.level === "GREY") { note += " Sender is in a FATF increased-monitoring jurisdiction: owner review is required even if matched."; }
  post(ACC.quarantine, ACC.funding, c, eid, `Inbound ${j.reference || ""} (quarantined)`);
  const t = { id: id("IN"), idem: eid, direction: "INBOUND", rail: "PAYID", destination: String(j.payer_payid || j.payer_name || "external"), label: String(j.payer_name || ""), amountCents: c, reference: String(j.reference || ""), nonce: String(j.reference || "").slice(0, 12), agent: "webhook", status: "QUARANTINED", reason, t0: now(), releaseAt: now() + hrs * 36e5, bufferRail: rail, gatewayId: String(j.npp_id || ""), originLevel: org.level, expectationId: m.ex ? m.ex.id : "", ownerAccepted: false, ev: { e2: { src: "WEBHOOK", ref: eid, ts: now() } }, notes: [note] };
  S.transfers[t.id] = t; if (m.ex) m.ex.inboundId = t.id; audit("inbound_quarantined", `${t.id} ${c}c ${reason}`); return `quarantined ${c} (${reason})`;
}
function releaseEligible(t) {
  if (t.status !== "QUARANTINED" || !t.ev.e3 || now() < t.releaseAt || t.originLevel === "PROHIBITED") return false;
  if (t.originLevel === "GREY" || t.reason !== "MATCHED_EXPECTATION") return t.ownerAccepted;
  return true;
}
function releaseInbound(t, who) {
  S.balance += t.amountCents; post(ACC.reserve, ACC.quarantine, t.amountCents, t.id, "Released from quarantine"); t.status = "RELEASED"; t.t3 = now(); t.t1 = now(); sealReceipt(t);
  const ex = S.expectations[t.expectationId]; if (ex) ex.status = "RECEIVED"; audit("inbound_released", `${t.id} ${t.amountCents}c`, who || "system");
}
function tickInbound() { let ch = false; for (const t of quarantined()) if (releaseEligible(t)) { releaseInbound(t); ch = true; } if (ch) save(); }
function inboundAction(txid, action) {
  const t = S.transfers[txid]; if (!t || t.direction !== "INBOUND" || t.status !== "QUARANTINED") throw new HttpError(404, "NOT_QUARANTINED", "No quarantined credit with that id.");
  if (t.originLevel === "PROHIBITED") throw new HttpError(403, "PROHIBITED_ORIGIN", "This credit came from a prohibited jurisdiction. It cannot be released from this software.");
  if (action === "confirm-match") { if (t.reason !== "PROPOSED_MATCH") throw new HttpError(409, "NOT_A_PROPOSAL", "Only a proposed match can be confirmed. Unexpected credits and overpayments need an explicit accept."); t.reason = "MATCHED_EXPECTATION"; audit("match_confirmed", t.id, "owner"); }
  else { t.ownerAccepted = true; audit("inbound_accepted", `${t.id} (${t.reason})`, "owner"); }
  tickInbound(); save(); return view(t);
}

// ---------- webhooks ----------
function verifySignature(raw, headers) {
  if (!CFG.webhook) return "Webhook secret is not configured.";
  const sig = String(headers[CFG.sigHeader] || "").trim().toLowerCase().replace(/^sha256=/, ""); if (!sig) return "Missing signature.";
  let msg = raw;
  if (CFG.scheme === "tsconcat") { const ts = Number(headers[CFG.tsHeader]); if (!ts) return "Missing timestamp."; if (Math.abs(now() - (ts < 1e12 ? ts * 1000 : ts)) > CFG.tolerance) return "Timestamp outside the allowed window."; msg = `${headers[CFG.tsHeader]}${raw}`; }
  else if (CFG.scheme === "ts.raw") { const ts = Number(headers[CFG.tsHeader]); if (!ts) return "Missing timestamp."; if (Math.abs(now() - (ts < 1e12 ? ts * 1000 : ts)) > CFG.tolerance) return "Timestamp outside the allowed window."; msg = `${headers[CFG.tsHeader]}.${raw}`; }
  return eq(hmac(CFG.webhook, msg), sig) ? "" : "Bad signature.";
}
function handleWebhook(raw, headers) {
  const badSig = verifySignature(raw, headers); if (badSig) { audit("webhook_rejected", badSig); save(); throw new HttpError(401, "BAD_SIGNATURE", badSig); }
  let j; try { j = JSON.parse(raw); } catch { throw new HttpError(400, "BAD_JSON", "Body is not JSON."); }
  if (PROV) { const n = PROV.normalizeEvent(j); if (!n) { const eid0 = String(j.id || j.event_id || ""); if (eid0 && !S.events[eid0]) { S.events[eid0] = { ts: now(), type: String(j.name || ""), result: "ignored: not used" }; save(); } return { status: "ignored", event_id: eid0 }; } j = n; }
  const eid = String(j.event_id || ""); if (!eid) throw new HttpError(422, "NO_EVENT_ID", "event_id is required.");
  if (S.events[eid]) return { status: "duplicate_ignored", event_id: eid };
  const type = String(j.event_type || j.type || "").toLowerCase(), rec = { ts: now(), type, result: "" };
  S.events[eid] = rec;
  const done = r => { rec.result = r; save(); return { status: "processed", event_id: eid, result: r }; };
  if (/inbound.*(recall|revers|return)/.test(type)) {
    const t = Object.values(S.transfers).find(x => x.direction === "INBOUND" && ((j.npp_id && x.gatewayId === String(j.npp_id)) || (j.reference && x.reference === String(j.reference))));
    if (!t) return done("unmatched recall");
    if (t.status === "QUARANTINED") { post(ACC.funding, ACC.quarantine, t.amountCents, t.id, "Recalled while quarantined"); t.status = "DISPUTED"; audit("inbound_recalled", `${t.id} recalled while quarantined`); return done("recalled while quarantined: no loss"); }
    if (t.status === "RELEASED") { S.balance -= t.amountCents; post(ACC.funding, ACC.reserve, t.amountCents, t.id, "Recalled after release"); t.status = "DISPUTED"; audit("inbound_recalled_after_release", `${t.id}: money already released was recalled. Review the floor and any payments made from it.`); return done("recalled after release: balance reduced"); }
    return done(`ignored: already ${t.status}`);
  }
  if (/inbound|deposit|received/.test(type)) return done(receiveInbound(j, eid));
  const ref = String(j.client_tx_id || j.transfer_ref || j.client_ref || ""), gid = String(j.npp_id || j.payout_id || ""), uetr = String(j.uetr || "");
  const t = Object.values(S.transfers).find(x => x.direction === "OUTBOUND" && ((ref && x.id === ref) || (gid && x.gatewayId === gid) || (uetr && x.uetr === uetr)));
  if (!t) { audit("event_unmatched", eid); return done("unmatched transfer"); }
  if (j.amount_cents != null && j.amount_cents !== t.amountCents) { t.notes.push(`Event ${eid} amount mismatch: held`); audit("amount_mismatch", `${t.id} ${eid}`); return done("amount mismatch: held for review"); }
  if (/settled|completed/.test(type) && !/return/.test(type)) { if (t.status === "PENDING_GATEWAY") { settle(t, gid, "WEBHOOK", eid); return done("settled"); } if (t.status === "FAILED_REVERSED") audit("settled_after_failed", `${t.id}: check the bank before retrying`); return done(`ignored: already ${t.status}`); }
  if (/progress/.test(type)) { if (t.status === "PENDING_GATEWAY" && j.provider_status && t.lastSeen !== j.provider_status) { t.notes.push(`Provider status ${j.provider_status}`); t.lastSeen = j.provider_status; } return done("progress noted"); }
  const late = /fail|reject/.test(type) && j.late_failure && t.status === "SETTLED";   // e.g. Airwallex: PAID can still turn FAILED
  if (/fail|reject/.test(type) && !late) { if (t.status === "PENDING_GATEWAY") { fail(t, `Rail reported failure${j.reason ? ": " + j.reason : ""}`); return done("failed, hold released"); } return done(`ignored: already ${t.status}`); }
  if (late || /return|dishonou|revers/.test(type)) { if (t.status !== "SETTLED") return done(`ignored: already ${t.status}`); returnSettled(t, j.reason || "Returned by bank"); return done("returned: money is back in the vault"); }
  return done("ignored: unknown event type");
}

// ---------- bank statements: the third kind of evidence ----------
function importStatement(b) {
  const o = b.opening_cents, c = b.closing_cents, lines = Array.isArray(b.lines) ? b.lines : [];
  if (![o, c].every(Number.isSafeInteger) || !lines.every(l => Number.isSafeInteger(l.amount_cents))) throw new HttpError(400, "BAD_STATEMENT", "opening_cents, closing_cents and every line amount_cents must be whole cents (debits negative).");
  const sum = lines.reduce((n, l) => n + l.amount_cents, 0);
  if (o + sum !== c) throw new HttpError(422, "STATEMENT_DOES_NOT_BALANCE", "Opening balance plus the lines does not equal the closing balance. Nothing was imported.", { expected_closing_cents: o + sum, given_closing_cents: c });
  const st = { id: id("STM"), ts: now(), opening: o, closing: c, lines: lines.length, matched: 0, duplicates: 0, unmatched: 0 };
  for (const l of lines) {
    const h = sha(canon({ date: String(l.date || ""), amount: l.amount_cents, reference: String(l.reference || ""), description: String(l.description || "") }));
    if (S.stmtLines[h]) { st.duplicates++; continue; } S.stmtLines[h] = st.id;
    const text = norm(`${l.reference || ""} ${l.description || ""}`), has = k => k && text.includes(norm(k));
    const t = Object.values(S.transfers).find(x => !(x.ev && x.ev.e3) && (l.amount_cents < 0 ? x.direction === "OUTBOUND" && x.status === "SETTLED" && x.amountCents === -l.amount_cents && (has(x.reference) || has(x.nonce) || has(x.gatewayId) || has(x.id)) : x.direction === "INBOUND" && x.status === "QUARANTINED" && x.amountCents === l.amount_cents && (has(x.reference) || has(x.gatewayId))));
    if (t) { t.ev.e3 = { src: "STATEMENT", ref: `${st.id}:${h.slice(0, 12)}`, ts: now() }; t.proof = true; st.matched++; audit("statement_matched", `${t.id} ${t.direction}`, "owner"); }
    else { st.unmatched++; S.unmatched.push({ id: id("UNM"), ts: now(), statement: st.id, amount_cents: l.amount_cents, text: `${l.reference || ""} ${l.description || ""}`.trim().slice(0, 80), resolved: false }); if (l.amount_cents < 0) audit("UNEXPLAINED_DEBIT", `${money(-l.amount_cents)} left the account and matches no payout: ${String(l.reference || l.description || "").slice(0, 60)}`, "owner"); }
  }
  S.statements.push(st); audit("statement_imported", `${st.id}: ${st.matched} matched, ${st.unmatched} unmatched, ${st.duplicates} duplicates`, "owner"); tickInbound(); save(); return st;
}

// ---------- expectations (inbound) ----------
function addExpectation(b, by) {
  if (!Number.isSafeInteger(b.amount_cents) || b.amount_cents <= 0) throw new HttpError(400, "BAD_AMOUNT", "amount_cents must be a positive whole number.");
  if (!String(b.payer_name || "").trim() || !String(b.reference || "").trim()) throw new HttpError(400, "MISSING_FIELDS", "payer_name and reference are required.");
  const ex = { id: id("EXP"), payer: String(b.payer_name).trim().slice(0, 80), amountCents: b.amount_cents, reference: String(b.reference).trim().slice(0, 35), alias: String(b.alias || "").trim().toLowerCase(), by, created: now(), status: "EXPECTED" };
  S.expectations[ex.id] = ex; audit("expectation_created", `${ex.id} ${money(ex.amountCents)} from ${ex.payer}`, by); save(); return ex;
}
const exView = e => ({ id: e.id, payer_name: e.payer, amount_cents: e.amountCents, reference: e.reference, alias: e.alias, status: e.status, created_ms: e.created, inbound_tx: e.inboundId || null, created_by: e.by });

// ---------- SWIFT: the owner sends it in the bank portal. This service screens, records and tracks. ----------
const CHARGES = ["OUR", "SHA", "BEN"];
function swiftCheck(b) {
  let dest; try { dest = normalizeDest({ ...b, rail_type: "SWIFT" }); } catch (e) { if (e instanceof HttpError) return { ok: false, code: "SWIFT_INCOMPLETE", message: e.message, issues: [e.message], screening: screen([b.bank_country, b.beneficiary_country, b.intermediary_country]) }; throw e; }
  const issues = [], cc = [b.bank_country, b.beneficiary_country, b.intermediary_country];
  const sc = screen(cc), charge = String(b.charge_option || "").toUpperCase();
  if (!CHARGES.includes(charge)) issues.push("charge_option must be OUR, SHA or BEN.");
  if (!String(b.beneficiary_name || "").trim()) issues.push("Beneficiary name is required.");
  if (String(b.beneficiary_address || "").trim().length < 8) issues.push("The beneficiary's full address is required.");
  if (String(b.purpose || "").trim().length < 4) issues.push("A purpose of payment is required.");
  if (String(b.currency || CFG.currency).toUpperCase() !== CFG.currency) issues.push(`Only ${CFG.currency} debits are supported for now (foreign-currency ledgers are not built).`);
  if (sc.level === "PROHIBITED") return { ok: false, code: "JURISDICTION_PROHIBITED", message: `Blocked: ${sc.hits.filter(h => h.level === "PROHIBITED").map(h => h.name).join(", ")} is prohibited under your plan without a written exemption or licence. This software cannot grant one.`, screening: sc, dest };
  if (sc.level === "GREY") {
    if (charge !== "OUR") issues.push("For jurisdictions under increased monitoring the charge option must be OUR so intermediary banks do not deduct fees.");
    if (String(b.supporting_docs_ref || "").trim().length < 3) issues.push("Enhanced due diligence: give a reference to the supporting documents (invoice, contract or tax certificate).");
  }
  if (issues.length) return { ok: false, code: "SWIFT_INCOMPLETE", message: issues.join(" "), issues, screening: sc, dest };
  const checklist = sc.level === "GREY" ? ["Pre-clear the corridor, volumes and purpose with your bank's compliance desk before sending.", "Attach the supporting documents named in the reference.", "Expect holds of 2 to 5 business days for manual compliance checks.", "Check the beneficiary, its owners and any intermediary against the DFAT, UN and OFAC lists.", "Confirm the charge option is OUR on the bank form (field 71A)."] : ["Verify the beneficiary bank details by phone using contact details you already hold, not those on the invoice.", "Send a small test amount before a large first payment."];
  return { ok: true, code: "OK", message: sc.level === "GREY" ? "Allowed, but this corridor needs enhanced due diligence." : "Looks complete.", screening: sc, dest, charge, enhanced: sc.level === "GREY", checklist };
}
function swiftInstruct(b, who) {
  const key = String(b.idempotency_key || ""); if (key.length < 8 || key.length > 64) throw new HttpError(400, "BAD_IDEMPOTENCY_KEY", "idempotency_key must be 8 to 64 characters.");
  if (!Number.isSafeInteger(b.amount_cents)) throw new HttpError(400, "BAD_AMOUNT", "amount_cents must be a whole number of cents.");
  if (S.rules.segregationOfDuties && who === "owner" && !CFG.second) throw new HttpError(409, "CHECKER_NOT_CONFIGURED", "Separation of duties is on: a payment you start yourself needs a different person to approve it. Set SECOND_APPROVER_SECRET for the checker, or switch the rule off in Controls.");
  const r = swiftCheck(b); if (!r.ok) { audit("swift_refused", `${r.code}: ${String(b.bank_country || "")}`, who); save(); throw new HttpError(r.code === "JURISDICTION_PROHIBITED" ? 403 : 422, r.code, r.message, { screening: r.screening, issues: r.issues }); }
  const rec = findRecipient(r.dest);
  const ev = Policy.evaluate(state(), S.policy, { amount: b.amount_cents, requireAllowlist: true, recipient: rec ? { allowed: true, maxSingleCents: rec.maxSingleCents } : null, recipientRecent: recentTo(r.dest), structuringCount: S.rules.structuringCount });
  if (ev.ok && rec.coolingUntil > now()) { ev.ok = false; ev.code = "PAYEE_COOLING_OFF"; ev.message = `New recipient: wait until ${new Date(rec.coolingUntil).toISOString()}.`; ev.availableAt = rec.coolingUntil; }
  const hash = sha(canon({ amount: b.amount_cents, d: r.dest.destination, r: "SWIFT" })), ex = S.idem[key] && S.transfers[S.idem[key].tx];
  if (ex) { if (S.idem[key].hash !== hash) throw new HttpError(422, "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD", "That key was already used for a different payment."); return { replay: true, transfer: view(ex) }; }
  if (!ev.ok) { audit("policy_denied", `${who}: ${ev.code} SWIFT ${b.amount_cents}c`, who); save(); throw denyErr(ev, b.amount_cents); }
  const t = newTransfer({ idem: key, rail: "SWIFT", destination: r.dest.destination, bsb: "", account: r.dest.account, payid: "", label: rec.label, expectedName: rec.expectedName || "", amountCents: b.amount_cents, reference: String(b.reference || "").slice(0, 35), agent: who, status: "AWAITING_APPROVAL", uetr: crypto.randomUUID(),
    swift: { bic: r.dest.bic, country: r.dest.country, charge: r.charge, purpose: String(b.purpose).slice(0, 140), beneficiary: String(b.beneficiary_name).slice(0, 70), address: String(b.beneficiary_address).slice(0, 140), docs: String(b.supporting_docs_ref || "").slice(0, 80), level: r.screening.level } });
  S.holds += t.amountCents; post(ACC.inflight, ACC.reserve, t.amountCents, t.id, "Hold for SWIFT payout"); S.transfers[t.id] = t; S.idem[key] = { tx: t.id, hash }; audit("swift_queued", `${t.id} ${t.amountCents}c ${r.screening.level} UETR ${t.uetr}`, who); save();
  return { replay: false, transfer: view(t), checklist: r.checklist, enhanced: r.enhanced, requires_human_approval: true };
}
function swiftPack(t) { return { transfer: view(t), instruction: { uetr: t.uetr, beneficiary_name: t.swift.beneficiary, beneficiary_address: t.swift.address, beneficiary_bank_bic: t.swift.bic, beneficiary_account_or_iban: t.account, bank_country: t.swift.country, amount: (t.amountCents / 100).toFixed(2), currency: CFG.currency, charge_option_field_71A: t.swift.charge, purpose_of_payment: t.swift.purpose, reference: t.reference || t.nonce, supporting_documents: t.swift.docs || null }, jurisdiction_level: t.swift.level, after_sending: "Record the bank advice reference. The vault then tracks it by UETR until the bank's final notice and your statement line confirm it." }; }
function recordSent(txid, b) {
  const t = S.transfers[txid]; if (!t || t.status !== "AWAITING_MANUAL_SEND") throw new HttpError(409, "NOT_READY", "Only an approved SWIFT instruction can be recorded as sent."); const ref = String(b.bank_advice_ref || "").trim(); if (ref.length < 3) throw new HttpError(400, "NO_ADVICE", "Enter the bank's advice or confirmation reference.");
  t.status = "PENDING_GATEWAY"; t.t2 = now(); t.gatewayId = t.uetr; t.ev.e1 = { src: "BANK_ADVICE_RECORDED_BY_OWNER", ref, ts: now() }; t.notes.push(`Sent by owner. Bank advice ${ref}`); audit("swift_sent", `${t.id} advice ${ref}`, "owner"); save(); return view(t);
}
function confirmSettled(txid, b) {
  const t = S.transfers[txid]; if (!t || t.rail !== "SWIFT" || t.status !== "PENDING_GATEWAY") throw new HttpError(409, "NOT_PENDING", "Only a sent SWIFT payment can be confirmed.");
  if (t.viaApi) throw new HttpError(409, "SENT_BY_API", "This payment was sent through the provider API. It settles only on the provider's signed notice or status lookup: use Check status.");
  const ref = String(b.evidence_ref || "").trim(); if (ref.length < 3) throw new HttpError(400, "NO_EVIDENCE", "Give the evidence: the GPI status (ACCC), the beneficiary's confirmation or the bank's final advice.");
  settle(t, t.uetr, "MANUAL_BANK_ATTESTED", ref); return view(t);
}

// ---------- simulator ----------
function simSign(obj) { const raw = JSON.stringify(obj), ts = String(Math.floor(now() / 1000)); return { raw, headers: { [CFG.sigHeader]: hmac(CFG.webhook, CFG.scheme === "ts.raw" ? `${ts}.${raw}` : raw), [CFG.tsHeader]: ts } }; }
function simTick(force) { if (CFG.mode === "live") return; for (const t of Object.values(S.transfers)) if (t.status === "PENDING_GATEWAY" && t.sim && (force || t.sim.at <= now())) { const e = simSign({ event_id: "sim_" + crypto.randomBytes(5).toString("hex"), event_type: "payment.outbound.settled", client_tx_id: t.id, npp_id: t.gatewayId, amount_cents: t.amountCents }); try { handleWebhook(e.raw, e.headers); } catch (err) { console.error("sim", err.message); } } }
function simDeposit(b) { const o = { event_id: "simdep_" + crypto.randomBytes(5).toString("hex"), event_type: "payment.inbound.settled", amount_cents: b.amount_cents, reference: b.reference || "VLT-SIM", payer_name: b.payer_name || "Simulated sender", payer_payid: "simulated@example.com", alias: b.alias || "", rail: b.rail || "NPP", origin_country: b.origin_country || "AU", npp_id: "SIMIN-" + crypto.randomBytes(3).toString("hex") }; const e = simSign(o); return handleWebhook(e.raw, e.headers); }

function persistEnvUpdates(updates) {
  const file = env.VAULT_ENV_FILE;
  if (!file) return false;
  const resolved = path.resolve(file);
  let lines = [];
  try { lines = fs.readFileSync(resolved, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/); } catch (e) { if (e.code !== "ENOENT") throw e; }
  for (const [key, val] of Object.entries(updates)) {
    const clean = String(val == null ? "" : val).replace(/[\r\n]/g, "").trim();
    const formatted = `${key}=${clean}`;
    const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);
    const idx = lines.findIndex(l => re.test(l));
    if (idx >= 0) lines[idx] = formatted;
    else lines.push(formatted);
  }
  const tmp = resolved + ".tmp";
  fs.writeFileSync(tmp, lines.join("\n") + (lines.length && lines[lines.length - 1] !== "" ? "\n" : ""), "utf8");
  fs.renameSync(tmp, resolved);
  return true;
}

// ---------- housekeeping: runs every second ----------
let lastFloat = 0;
function housekeeping() {
  simTick(false); tickInbound();
  if (LIVE() && CFG.balPath && (!PROV || PROV.configured()) && now() - lastFloat > CFG.balRefreshMs) { lastFloat = now(); refreshFloat().catch(e => console.warn("float", e.message)); }
  // Tracking: if no signed notice arrives, look each sent payout up with the provider every few minutes until it settles or fails.
  if (LIVE() && CFG.pollMs) for (const t of Object.values(S.transfers)) if (t.direction === "OUTBOUND" && t.status === "PENDING_GATEWAY" && t.t2 && (t.rail !== "SWIFT" || t.viaApi) && now() - (t.lastPoll || t.t2) > CFG.pollMs) { t.lastPoll = now(); check(t.id).catch(e => { t.notes.push(`Auto status lookup failed: ${e.message}`); }); }
  // Late failures: keep watching provider-settled payouts for 5 days, less often.
  if (LIVE() && PROV && CFG.pollMs) for (const t of Object.values(S.transfers)) if (t.direction === "OUTBOUND" && t.status === "SETTLED" && t.gatewayId && t.t3 > now() - 5 * 864e5 && now() - (t.lastPoll || t.t3) > CFG.pollMs * 5) { t.lastPoll = now(); check(t.id).catch(() => {}); }
  // Tracking: flag payouts that have been in flight longer than the allowed time (once), so Operations can chase them.
  for (const t of Object.values(S.transfers)) if (t.direction === "OUTBOUND" && (t.status === "PENDING_GATEWAY" || t.status === "AWAITING_MANUAL_SEND") && !t.exception && (t.t2 || t.t1)) {
    const lim = (t.rail === "SWIFT" ? (S.rules.stuckSwiftHours || 0) * 36e5 : (S.rules.stuckMinutes || 0) * 6e4);
    if (lim && now() - (t.t2 || t.t1) > lim) { t.exception = { since: now(), reason: t.status === "AWAITING_MANUAL_SEND" ? "Approved but not yet sent from the bank portal" : "No settlement notice within the expected time" }; t.notes.push("Exception: " + t.exception.reason + "."); audit("EXCEPTION_STUCK", `${t.id} ${t.exception.reason}`, "system"); save(); }
  }
  for (const t of Object.values(S.transfers)) if (t.status === "AWAITING_APPROVAL" && t.expiresAt && t.expiresAt < now()) expire(t);
  if (S.rules.deadmanDays && !S.frozen && now() - S.checkin > S.rules.deadmanDays * 864e5) { S.frozen = true; audit("DEADMAN_FREEZE", `No owner check-in for ${S.rules.deadmanDays} days. Vault frozen.`, "system"); save(); }
}

// ---------- audit of invariants ----------
function invariants() {
  const checks = [], add = (name, ok, detail) => checks.push({ name, ok, detail });
  const sum = [...new Set(S.journal.flatMap(j => [j.dr, j.cr]))].reduce((n, c) => n + jbal(c), 0);
  add("Journal sums to zero", sum === 0, `sum ${sum}`);
  add("Reserve account equals balance minus holds", jbal(ACC.reserve) === S.balance - S.holds, `journal ${jbal(ACC.reserve)}, balance ${S.balance}, holds ${S.holds}`);
  const open = Object.values(S.transfers).filter(t => t.direction === "OUTBOUND" && OPEN.includes(t.status)).reduce((n, t) => n + t.amountCents, 0);
  add("In-flight account equals holds", jbal(ACC.inflight) === S.holds && S.holds === open, `journal ${jbal(ACC.inflight)}, holds ${S.holds}, open transfers ${open}`);
  const q = quarantined().reduce((n, t) => n + t.amountCents, 0);
  add("Quarantine account equals quarantined credits", jbal(ACC.quarantine) === q, `journal ${jbal(ACC.quarantine)}, credits ${q}`);
  const tampered = Object.values(S.transfers).filter(t => t.receipt && !receiptOk(t)).map(t => t.id);
  add("Every receipt still matches its record", !tampered.length, tampered.length ? "tampered: " + tampered.join(", ") : "all valid");
  add("Audit log chain is intact", chainOk(), `${S.audit.length} entries, head ${S.audit.length ? S.audit[S.audit.length - 1].hash.slice(0, 12) : "none"}`);
  const un = S.unmatched.filter(u => !u.resolved && u.amount_cents < 0).length;
  add("No unexplained debits on imported statements", un === 0, un ? `${un} debit(s) match no payout: money may have left outside the vault` : "none");
  const p = S.policy; add("Reserve floor respected", S.balance - S.holds >= p.reserveFloorCents, `free ${S.balance - S.holds}, floor ${p.reserveFloorCents}`);
  if (p.dailyCapCents) add("Rolling 24-hour spend within cap", spent24h() <= p.dailyCapCents, `${spent24h()} of ${p.dailyCapCents}`);
  add("No negative balance or holds", S.balance >= 0 && S.holds >= 0, `balance ${S.balance}, holds ${S.holds}`);
  if (LIVE()) {
    add("Provider balance read in the last 15 minutes", !!S.provBal && now() - S.provBal.ts < 15 * 60000, S.provBal ? `${money(S.provBal.cents)} at ${new Date(S.provBal.ts).toISOString()}` : "never read");
    const d = providerDrift(); add("Vault balance matches the money the provider holds", d != null && Math.abs(d) <= S.rules.floatToleranceCents, d == null ? "provider balance unknown" : d > 0 ? `vault shows ${money(d)} MORE than the provider holds: that part is not real money. Use 'Reconcile to provider'.` : d < 0 ? `provider holds ${money(-d)} more than the vault shows (fees, interest or a deposit without a notice). Investigate, then reconcile.` : "matches");
  }
  return { ok: checks.every(c => c.ok), checks, audit_head: S.audit.length ? S.audit[S.audit.length - 1].hash : null };
}

// ---------- auth ----------
function totpOk(code) {
  if (!CFG.totp) return true; code = String(code || ""); if (!/^\d{6}$/.test(code)) return false;
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = ""; for (const c of CFG.totp.toUpperCase().replace(/=+$/, "")) bits += A.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const step = Math.floor(now() / 30000);
  for (let d = -1; d <= 1; d++) {
    const ctr = step + d; if (ctr <= S.totpUsed) continue;
    const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(ctr)); const h = crypto.createHmac("sha1", key).update(buf).digest(), o = h[19] & 15;
    const n = String(((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1e6).padStart(6, "0");
    if (eq(n, code)) { S.totpUsed = ctr; return true; }
  }
  return false;
}
const bearer = req => String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
function agentRole(req) { const t = bearer(req); let role = ""; for (const [tok, r] of Object.entries(CFG.agents)) if (eq(tok, t)) role = r; if (role === "receipt") role = "archivist"; return ROLES.includes(role) ? role : ""; }
const adminRead = req => { if (!CFG.admin || !eq(bearer(req), CFG.admin)) throw new HttpError(401, "UNAUTHORIZED", "Invalid admin secret."); };
function adminWrite(req) { adminRead(req); if (!totpOk(req.headers["x-totp"])) throw new HttpError(403, "BAD_2FA_CODE", "The 6-digit code is missing, wrong or already used."); S.checkin = now(); }
function approverOf(req, cents) { const b = bearer(req); if (CFG.second && eq(b, CFG.second)) return "second"; if (S.rules.totpOverCents && cents != null && cents <= S.rules.totpOverCents) { adminRead(req); S.checkin = now(); } else adminWrite(req); return "owner"; }
const need = (role, ...ok) => { if (!ok.includes(role)) throw new HttpError(403, "ROLE_NOT_ALLOWED", `The ${role} role cannot do this.`); };

// ---------- http ----------
function send(res, code, obj) { res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": CFG.origin || "null", "access-control-allow-headers": "authorization,content-type,x-totp", "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS", vary: "origin" }); res.end(JSON.stringify(obj)); }
function body(req, max = 64 * 1024) { return new Promise((ok, no) => { const c = []; let n = 0; req.on("data", d => { n += d.length; if (n > max) { no(new HttpError(413, "TOO_LARGE", "Body too large.")); req.destroy(); } else c.push(d); }); req.on("end", () => ok(Buffer.concat(c).toString("utf8"))); req.on("error", no); }); }
const json = async req => { const t = await body(req, 512 * 1024); try { return t ? JSON.parse(t) : {}; } catch { throw new HttpError(400, "BAD_JSON", "Body is not JSON."); } };
const simView = ev => ({ would_succeed: ev.ok, code: ev.code, message: ev.message, requires_human_approval: ev.requiresApproval, projected_balance_after_cents: ev.projectedBalanceAfter, headroom_after_cents: ev.headroomAfter, max_spendable_now_cents: ev.maxSpendableNow, daily_remaining_cents: ev.dailyRemainingCents });

async function route(req, res) {
  const url = new URL(req.url, "http://x"), p = url.pathname, m = req.method;
  if (m === "OPTIONS") return send(res, 204, {});
  if (m === "GET" && p === "/health") return send(res, 200, { ok: true, mode: CFG.mode, frozen: S.frozen });
  if (m === "POST" && p === "/webhooks/payments") { const raw = await body(req); return send(res, 200, handleWebhook(raw, req.headers)); }

  if (p.startsWith("/agent/")) {
    const role = agentRole(req); if (!role) throw new HttpError(401, "UNAUTHORIZED", "Invalid agent token.");
    let mm;
    if (m === "GET" && p === "/agent/status") return send(res, 200, status());
    if (m === "POST" && p === "/agent/validate") { need(role, "routing"); const b = await json(req); const d = normalizeDest(b), r = findRecipient(d); return send(res, 200, { valid: true, rail: d.rail, normalized: d.destination, allowlisted: !!r, label: r ? r.label : null, max_single_cents: r ? r.maxSingleCents || null : null }); }
    if (m === "POST" && p === "/agent/simulate") { need(role, "routing", "treasury"); const b = await json(req); const { ev, rec } = gate(b, true); return send(res, 200, { ...simView(ev), allowlisted: !!rec }); }
    if (m === "POST" && p === "/agent/payouts") { need(role, "routing"); const b = await json(req); if (LIVE() && CFG.balPath && (!S.provBal || now() - S.provBal.ts > 60000)) await refreshFloat().catch(() => {}); const out = queue(b, b.agent_id ? `${role}:${String(b.agent_id).slice(0, 32)}` : role); return send(res, out.replay ? 200 : 202, out); }
    if (m === "POST" && p === "/agent/swift/validate") { need(role, "routing"); const b = await json(req); const r = swiftCheck(b); return send(res, 200, { ok: r.ok, code: r.code, message: r.message, issues: r.issues || [], jurisdiction: r.screening, enhanced_due_diligence: !!r.enhanced, checklist: r.checklist || [], note: "Validation only. International payments are instructed and approved by the owner." }); }
    if (m === "POST" && p === "/agent/expectations") { need(role, "treasury", "settlement"); const ex = addExpectation(await json(req), role); return send(res, 201, exView(ex)); }
    if (m === "GET" && p === "/agent/quarantine") { need(role, "treasury", "settlement", "auditor"); return send(res, 200, { quarantined: quarantined().map(view), note: "Quarantined money cannot be spent or refunded. Release needs the statement line, the buffer period and, for unexpected credits, the owner." }); }
    if (m === "GET" && p === "/agent/recent") { need(role, "settlement", "routing", "auditor", "treasury"); const n = Math.min(100, Math.max(1, +url.searchParams.get("limit") || 25)); return send(res, 200, { transfers: Object.values(S.transfers).sort((a, b) => b.t0 - a.t0).slice(0, n).map(view) }); }
    if (m === "GET" && p === "/agent/flags") { need(role, "settlement", "auditor", "treasury"); const T = Object.values(S.transfers); return send(res, 200, { exceptions: T.filter(t => t.exception && ["PENDING_GATEWAY", "AWAITING_MANUAL_SEND"].includes(t.status)).map(view), quarantined: T.filter(t => t.direction === "INBOUND" && t.status === "QUARANTINED").map(view), statement_lines_without_a_payment: S.unmatched.filter(u => !u.resolved).map(u => ({ id: u.id, amount_cents: u.amount_cents, text: u.text || "", statement: u.statement || "" })), frozen: S.frozen }); }
    if (m === "GET" && p === "/agent/commodities") { need(role, "treasury", "settlement", "auditor", "archivist"); return send(res, 200, { entries: S.commodities.map(cmdView), confirmed_totals: cmdTotals(), kinds: Object.fromEntries(Object.entries(CMD_KINDS).map(([k, v]) => [k, { prefix: v[0], units: v[2] }])) }); }
    if (m === "GET" && (mm = p.match(/^\/agent\/commodities\/([\w-]+)$/))) { need(role, "treasury", "settlement", "auditor", "archivist"); const c = S.commodities.find(x => x.ref === mm[1]); if (!c) throw new HttpError(404, "NOT_FOUND", "No register entry with that reference."); return send(res, 200, cmdView(c)); }
    if (m === "POST" && p === "/agent/commodities") { need(role, "treasury"); const c = cmdAdd(await json(req), "agent:" + role); return send(res, 202, { ...cmdView(c), message: "Proposed. It is not counted until the owner confirms it." }); }
    if (m === "GET" && p === "/agent/envelopes") { need(role, "treasury", "routing", "settlement", "auditor", "archivist"); return send(res, 200, envView()); }
    if (m === "GET" && p === "/agent/velocity") { need(role, "settlement", "auditor", "treasury"); return send(res, 200, velocity()); }
    if (m === "GET" && p === "/agent/pending") { need(role, "settlement", "auditor", "routing"); return send(res, 200, { pending: Object.values(S.transfers).filter(t => OPEN.includes(t.status)).map(view) }); }
    if (m === "GET" && (mm = p.match(/^\/agent\/transfers\/([\w-]+)$/))) { need(role, "settlement", "routing", "archivist", "auditor"); const t = S.transfers[mm[1]]; if (!t) throw new HttpError(404, "NOT_FOUND", "Unknown transfer."); return send(res, 200, view(t)); }
    if (m === "GET" && (mm = p.match(/^\/agent\/receipts\/([\w-]+)\/verify$/))) { need(role, "archivist"); const t = S.transfers[mm[1]]; if (!t || !t.receipt) throw new HttpError(404, "NO_RECEIPT", "No settled transfer with that id."); return send(res, 200, { tx_id: t.id, receipt_sha256: t.receipt, recomputed_matches: receiptOk(t), confirmation: confirmation(t) }); }
    if (m === "GET" && (mm = p.match(/^\/agent\/receipts\/([\w-]+)$/))) { need(role, "archivist"); const t = S.transfers[mm[1]]; if (!t || !t.receipt) throw new HttpError(404, "NO_RECEIPT", "No settled transfer with that id."); return send(res, 200, { receipt: receiptBody(t), sha256: t.receipt, valid: receiptOk(t), confirmation: confirmation(t), evidence: view(t).evidence, exported_at: new Date().toISOString() }); }
    if (m === "GET" && p === "/agent/audit") { need(role, "auditor"); return send(res, 200, invariants()); }
    if (m === "POST" && p === "/agent/freeze") { need(role, "auditor"); const b = await json(req); S.frozen = true; audit("frozen", String(b.reason || "").slice(0, 200), "auditor"); save(); return send(res, 200, { frozen: true, note: "Only the owner can unfreeze." }); }
    throw new HttpError(404, "NOT_FOUND", "Unknown agent route.");
  }

  if (p.startsWith("/admin/")) {
    let mm;
    if (m === "GET" && p === "/admin/state") { adminRead(req); return send(res, 200, {
      status: status(), policy: S.policy, rules: S.rules, recipients: S.recipients, denylist: S.denylist.map(d => ({ id: d.id, label: d.label })), transfers: Object.values(S.transfers).sort((a, b) => b.t0 - a.t0).slice(0, 100).map(view),
      envelopes: envView(), velocity: velocity(),
      commodities: S.commodities.map(cmdView).reverse(), commodity_totals: cmdTotals(), commodity_kinds: Object.fromEntries(Object.entries(CMD_KINDS).map(([k, v]) => [k, { prefix: v[0], name: v[1], units: v[2] }])),
      expectations: Object.values(S.expectations).sort((a, b) => b.created - a.created).slice(0, 30).map(exView), statements: S.statements.slice(-5).reverse(), unmatched: S.unmatched.filter(u => !u.resolved),
      audit: S.audit.slice(-60).reverse(), invariants: invariants(), openingSet: S.openingSet, totpRequired: !!CFG.totp, signedApprovals: !!CFG.ownerPub, secondApprover: !!CFG.second, agents: [...new Set(Object.values(CFG.agents))],
      sandboxConfig: PROV && PROV.sandbox && LIVE() ? { ...PROV.publicInfo(), persistsToFile: !!env.VAULT_ENV_FILE } : null,
      checkin_ms: S.checkin, jurisdictions: { asOf: J.asOf, prohibited: J.prohibited, grey: J.grey, note: J.note }, bufferHours: { npp: CFG.qNppHours, de: CFG.qDeHours } }); }
    if (m === "POST" && (mm = p.match(/^\/admin\/transfers\/([\w-]+)\/(approve|cancel|check|record-sent|confirm-settled|pack)$/))) {
      const [, txid, act] = mm;
      if (act === "check") { adminRead(req); return send(res, 200, await check(txid)); }
      if (act === "pack") { adminRead(req); const t = S.transfers[txid]; if (!t || t.rail !== "SWIFT") throw new HttpError(404, "NOT_FOUND", "No SWIFT instruction with that id."); return send(res, 200, swiftPack(t)); }
      if (act === "approve") { const who = approverOf(req, (S.transfers[txid] || {}).amountCents), b = await json(req); if (LIVE() && CFG.balPath) await refreshFloat().catch(() => {}); return send(res, 200, approve(txid, who, b.signature)); }
      adminWrite(req); const b = await json(req);
      return send(res, 200, act === "cancel" ? cancel(txid, "owner") : act === "record-sent" ? recordSent(txid, b) : confirmSettled(txid, b));
    }
    if (m === "PUT" && p === "/admin/policy") { adminWrite(req); const b = await json(req); const np = { ...S.policy }; for (const k of Object.keys(Policy.DEFAULTS)) if (b[k] !== undefined) { if (!Number.isSafeInteger(b[k]) || b[k] < 0) throw new HttpError(400, "BAD_POLICY", `${k} must be a whole number of cents, zero or more.`); np[k] = b[k]; } S.policy = np; audit("policy_changed", JSON.stringify(np), "owner"); save(); return send(res, 200, { policy: np }); }
    if (m === "PUT" && p === "/admin/rules") { adminWrite(req); const b = await json(req), nr = { ...S.rules }; for (const k of Object.keys(RULE_DEFAULTS())) if (b[k] !== undefined) { if (!Number.isSafeInteger(b[k]) || b[k] < 0) throw new HttpError(400, "BAD_RULE", `${k} must be a whole number, zero or more.`); nr[k] = b[k]; } S.rules = nr; audit("rules_changed", JSON.stringify(nr), "owner"); save(); return send(res, 200, { rules: nr }); }
    if (m === "POST" && p === "/admin/commodities") { adminWrite(req); return send(res, 201, cmdView(cmdAdd(await json(req), "owner"))); }
    if (m === "POST" && (mm = p.match(/^\/admin\/commodities\/([\w-]+)\/(confirm|void)$/))) { adminWrite(req); return send(res, 200, cmdView(cmdAct(mm[1], mm[2], await json(req)))); }
    if (m === "PUT" && p === "/admin/envelopes") { adminWrite(req); return send(res, 200, setEnvelopes(await json(req))); }
    if (m === "POST" && p === "/admin/profile/personal-aud") { adminWrite(req); applyPersonalProfile(); return send(res, 200, { ok: true, policy: S.policy, rules: S.rules }); }
    if (m === "POST" && p === "/admin/checkin") { adminRead(req); S.checkin = now(); audit("checkin", "", "owner"); save(); return send(res, 200, { checkin_ms: S.checkin }); }
    if (m === "POST" && p === "/admin/recipients") { adminWrite(req); const b = await json(req); const d = normalizeDest(b); if (!String(b.label || "").trim()) throw new HttpError(400, "NO_LABEL", "Give the recipient a label."); if (findRecipient(d)) throw new HttpError(409, "EXISTS", "Already on the allowlist."); if (S.denylist.some(x => x.rail === d.rail && x.target === d.destination)) throw new HttpError(409, "EXISTS", "That destination is on the block list."); const r = { id: id("RCP"), label: String(b.label).trim().slice(0, 60), railType: d.rail, target: d.destination, expectedName: String(b.expected_name || "").trim().slice(0, 80), maxSingleCents: Number.isSafeInteger(b.max_single_cents) ? b.max_single_cents : 0, added: now(), coolingUntil: now() + S.rules.coolingHours * 36e5 }; S.recipients.push(r); audit("recipient_added", `${r.label} ${r.railType}, cooling-off until ${r.coolingUntil ? new Date(r.coolingUntil).toISOString() : "none"}`, "owner"); save(); return send(res, 201, r); }
    if (m === "DELETE" && (mm = p.match(/^\/admin\/recipients\/([\w-]+)$/))) { adminWrite(req); S.recipients = S.recipients.filter(r => r.id !== mm[1]); audit("recipient_removed", mm[1], "owner"); save(); return send(res, 200, { ok: true }); }
    if (m === "POST" && p === "/admin/denylist") { adminWrite(req); const b = await json(req); const d = normalizeDest(b); if (findRecipient(d)) throw new HttpError(409, "EXISTS", "That destination is on the allowlist. Remove it first."); S.denylist.push({ id: id("DNY"), rail: d.rail, target: d.destination, label: String(b.label || "decoy").slice(0, 40) }); audit("canary_added", String(b.label || "decoy"), "owner"); save(); return send(res, 201, { ok: true }); }
    if (m === "DELETE" && (mm = p.match(/^\/admin\/denylist\/([\w-]+)$/))) { adminWrite(req); S.denylist = S.denylist.filter(d => d.id !== mm[1]); audit("canary_removed", mm[1], "owner"); save(); return send(res, 200, { ok: true }); }
    if (m === "POST" && p === "/admin/unfreeze") { adminWrite(req); S.frozen = false; S.checkin = now(); audit("unfrozen", "", "owner"); save(); return send(res, 200, { frozen: false }); }
    if (m === "POST" && p === "/admin/freeze") { adminWrite(req); S.frozen = true; audit("frozen", "by owner", "owner"); save(); return send(res, 200, { frozen: true }); }
    if (m === "POST" && p === "/admin/opening") { adminWrite(req); const b = await json(req); if (S.openingSet || S.journal.length) throw new HttpError(409, "OPENING_LOCKED", "The opening balance can only be set once, before any activity."); if (LIVE()) { const pb = await refreshFloat("owner"); b.amount_cents = Math.max(0, pb.cents - quarantinedCents()); audit("opening_from_provider", `${money(pb.cents)} read from the provider`, "owner"); } if (!Number.isSafeInteger(b.amount_cents) || b.amount_cents < 0) throw new HttpError(400, "BAD_AMOUNT", "amount_cents must be a whole number of cents."); if (b.amount_cents) { S.balance = b.amount_cents; post(ACC.reserve, ACC.opening, b.amount_cents, "", LIVE() ? "Opening balance read from the provider" : "Opening balance set by owner (simulator)"); } S.openingSet = true; audit("opening_balance", `${b.amount_cents}c`, "owner"); save(); return send(res, 200, status()); }
    if (m === "POST" && p === "/admin/sandbox/keys") { adminWrite(req);
      if (!PROV || !PROV.sandbox || !LIVE()) throw new HttpError(409, "NOT_SANDBOX", "Only available for RAIL_PROVIDER=airwallex with AIRWALLEX_ENV=sandbox and RAIL_MODE=live.");
      const b = await json(req), cur = PROV.snapshot();
      const cid = b.client_id !== undefined && String(b.client_id).trim() !== "" ? String(b.client_id).trim() : cur.clientId;
      const key = b.api_key !== undefined && String(b.api_key).trim() !== "" ? String(b.api_key).trim() : cur.apiKey;
      if (!cid || /^paste-your-/i.test(cid)) throw new HttpError(400, "BAD_CLIENT_ID", "Paste a valid Airwallex Sandbox Client ID.");
      if (!key || /^paste-your-/i.test(key)) throw new HttpError(400, "BAD_API_KEY", "Paste a valid Airwallex Sandbox API key.");
      const next = {
        clientId: cid,
        apiKey: key,
        loginAs: b.login_as !== undefined ? String(b.login_as).trim() : cur.loginAs,
        reason: b.reason !== undefined && String(b.reason).trim() ? String(b.reason).trim() : cur.reason,
        entity: b.entity_type !== undefined && ["PERSONAL", "COMPANY"].includes(String(b.entity_type).toUpperCase()) ? String(b.entity_type).toUpperCase() : cur.entity,
        bsbClearing: b.bsb_clearing !== undefined && ["NPP", "BANK_TRANSFER"].includes(String(b.bsb_clearing).toUpperCase()) ? String(b.bsb_clearing).toUpperCase() : cur.bsbClearing
      };
      PROV.setCredentials(next);
      let tested = false, floatCents = null;
      if (b.test !== false) {
        try { const pb = await refreshFloat("owner"); tested = true; floatCents = pb.cents; }
        catch (e) { PROV.setCredentials(cur); throw new HttpError(502, "SANDBOX_AUTH_FAILED", `Airwallex sandbox rejected those keys or did not respond: ${e.message}`); }
      }
      const persisted = persistEnvUpdates({
        AIRWALLEX_CLIENT_ID: next.clientId,
        RAIL_API_KEY: next.apiKey,
        AIRWALLEX_LOGIN_AS: next.loginAs,
        AIRWALLEX_REASON: next.reason,
        AIRWALLEX_ENTITY_TYPE: next.entity,
        AIRWALLEX_BSB_CLEARING: next.bsbClearing
      });
      audit("sandbox_keys_updated", `Airwallex sandbox keys updated (${PROV.publicInfo().client_id_masked})${tested ? ", connection verified" : ""}${persisted ? ", saved to env file" : ", in memory only"}`, "owner");
      save();
      return send(res, 200, { ok: true, tested, persisted, provider_float_cents: floatCents, sandboxConfig: { ...PROV.publicInfo(), persistsToFile: !!env.VAULT_ENV_FILE } });
    }
    if (m === "POST" && (mm = p.match(/^\/admin\/sandbox\/([\w-]+)\/transition$/))) { adminWrite(req);
      if (!PROV || !PROV.sandbox || !LIVE()) throw new HttpError(409, "NOT_SANDBOX", "Only for RAIL_PROVIDER=airwallex with AIRWALLEX_ENV=sandbox and RAIL_MODE=live.");
      const t = S.transfers[mm[1]], b = await json(req), next = String(b.next_status || "PAID").toUpperCase(); if (!t || !t.gatewayId) throw new HttpError(404, "NOT_SENT", "That transfer has not reached the provider.");
      const r = await railFetch(PROV.simulatePath(t.gatewayId), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next_status: next, ...(b.failure_type ? { failure_type: b.failure_type } : {}) }) });
      const out = await r.json().catch(() => ({})); audit("sandbox_transition", `${t.id} -> ${next} (HTTP ${r.status})`, "owner"); save();
      if (!r.ok) throw new HttpError(502, "SIMULATION_FAILED", `Airwallex sandbox refused the transition (HTTP ${r.status}: ${out.message || out.code || ""}).`);
      return send(res, 200, await check(t.id)); }
    if (m === "POST" && p === "/admin/provider/refresh") { adminRead(req); await refreshFloat("owner"); return send(res, 200, status()); }
    if (m === "POST" && p === "/admin/provider/reconcile") { adminWrite(req); await refreshFloat("owner"); const d = providerDrift();
      if (!d) return send(res, 200, { adjusted_cents: 0, status: status() });
      // The figure comes from the provider's API, never from a typed number. Positive drift removes money the provider does not hold.
      if (d > 0) { S.balance -= d; post(ACC.provAdj, ACC.reserve, d, "", "Removed: the provider does not hold this"); } else { S.balance += -d; post(ACC.reserve, ACC.provAdj, -d, "", "Added: held at the provider without a matching notice"); }
      audit("reconciled_to_provider", `${d > 0 ? "-" : "+"}${money(Math.abs(d))} (provider ${money(S.provBal.cents)})`, "owner"); save(); return send(res, 200, { adjusted_cents: -d, status: status() }); }
    if (m === "POST" && p === "/admin/payouts") { adminWrite(req); const b = await json(req); if (LIVE() && CFG.balPath) await refreshFloat().catch(() => {}); if (!b.idempotency_key) b.idempotency_key = "own-" + crypto.randomBytes(8).toString("hex"); const out = queue(b, "owner"); return send(res, out.replay ? 200 : 202, out); }
    if (m === "POST" && p === "/admin/simulate") { adminRead(req); const b = await json(req); const { ev, rec } = gate(b, true); return send(res, 200, { ...simView(ev), allowlisted: !!rec }); }
    if (m === "GET" && (mm = p.match(/^\/admin\/receipts\/([\w-]+)$/))) { adminRead(req); const t = S.transfers[mm[1]]; if (!t || !t.receipt) throw new HttpError(404, "NO_RECEIPT", "No receipt for that id."); return send(res, 200, { receipt: receiptBody(t), sha256: t.receipt, valid: receiptOk(t), confirmation: confirmation(t), evidence: t.ev }); }
    if (m === "POST" && p === "/admin/expectations") { adminWrite(req); return send(res, 201, exView(addExpectation(await json(req), "owner"))); }
    if (m === "POST" && (mm = p.match(/^\/admin\/inbound\/([\w-]+)\/(confirm-match|accept)$/))) { adminWrite(req); return send(res, 200, inboundAction(mm[1], mm[2])); }
    if (m === "POST" && p === "/admin/statement") { adminWrite(req); return send(res, 200, importStatement(await json(req))); }
    if (m === "POST" && (mm = p.match(/^\/admin\/unmatched\/([\w-]+)\/resolve$/))) { adminWrite(req); const b = await json(req), u = S.unmatched.find(x => x.id === mm[1]); if (!u) throw new HttpError(404, "NOT_FOUND", "Unknown line."); if (String(b.note || "").trim().length < 3) throw new HttpError(400, "NO_NOTE", "Explain what this line was."); u.resolved = true; u.note = String(b.note).slice(0, 200); audit("unmatched_resolved", `${u.id}: ${u.note}`, "owner"); save(); return send(res, 200, { ok: true }); }
    if (m === "POST" && p === "/admin/swift/validate") { adminRead(req); const r = swiftCheck(await json(req)); return send(res, 200, { ok: r.ok, code: r.code, message: r.message, issues: r.issues || [], jurisdiction: r.screening, enhanced_due_diligence: !!r.enhanced, checklist: r.checklist || [] }); }
    if (m === "POST" && p === "/admin/swift/instruct") { adminWrite(req); const out = swiftInstruct(await json(req), "owner"); return send(res, out.replay ? 200 : 202, out); }
    if (m === "GET" && p === "/admin/export") { adminRead(req); const pack = { exported_at: new Date().toISOString(), currency: CFG.currency, note: "Keep for at least seven years. Compare audit_head with the copy you saved off this machine.", audit_head: S.audit.length ? S.audit[S.audit.length - 1].hash : null, policy: S.policy, rules: S.rules, transfers: Object.values(S.transfers), journal: S.journal, audit: S.audit, statements: S.statements, expectations: Object.values(S.expectations), unmatched: S.unmatched }; return send(res, 200, { pack, sha256: sha(JSON.stringify(pack)) }); }
    if (m === "POST" && p === "/admin/sim/deposit") { adminWrite(req); if (CFG.mode === "live") throw new HttpError(403, "LIVE_MODE", "Simulated deposits are disabled in live mode."); const b = await json(req); if (!Number.isSafeInteger(b.amount_cents) || b.amount_cents <= 0) throw new HttpError(400, "BAD_AMOUNT", "amount_cents must be a positive whole number."); return send(res, 200, simDeposit(b)); }
    if (m === "POST" && p === "/admin/sim/statement-for") { adminWrite(req); if (CFG.mode === "live") throw new HttpError(403, "LIVE_MODE", "Disabled in live mode."); const b = await json(req), t = S.transfers[b.tx_id]; if (!t) throw new HttpError(404, "NOT_FOUND", "Unknown transfer."); const amt = t.direction === "INBOUND" ? t.amountCents : -t.amountCents, o = Number.isSafeInteger(b.opening_cents) ? b.opening_cents : 0; return send(res, 200, importStatement({ opening_cents: o, closing_cents: o + amt, lines: [{ date: new Date().toISOString().slice(0, 10), amount_cents: amt, reference: t.reference || t.nonce, description: "simulated statement line" }] })); }
    throw new HttpError(404, "NOT_FOUND", "Unknown admin route.");
  }
  throw new HttpError(404, "NOT_FOUND", "Unknown route.");
}

const server = http.createServer((req, res) => { route(req, res).catch(e => { if (e instanceof HttpError) return send(res, e.status, { error_code: e.code, message: e.message, ...e.extra }); console.error(e); send(res, 500, { error_code: "INTERNAL", message: "Internal error." }); }); });

function start() {
  const miss = []; if (!CFG.admin) miss.push("ADMIN_SECRET"); if (!CFG.webhook) miss.push("WEBHOOK_SECRET");
  if (miss.length) { console.error("Set " + miss.join(" and ") + "."); process.exit(1); }
  if (CFG.second && CFG.second === CFG.admin) { console.error("SECOND_APPROVER_SECRET must differ from ADMIN_SECRET."); process.exit(1); }
  if (PROV && CFG.mode === "live" && !PROV.configured()) {
    if (PROV.sandbox) console.warn("NOTE: Airwallex SANDBOX keys are not set yet. Open Vault Terminal -> Live service -> Paste Sandbox keys in the app (or fill server/airwallex-sandbox.env).");
    else { console.error(`RAIL_PROVIDER=airwallex needs ${PROV.missing().join(" and ")}.`); process.exit(1); }
  }
  if (PROV) console.log(`provider: airwallex ${PROV.sandbox ? "SANDBOX (test money only)" : "PRODUCTION (live funds)"} · ${PROV.base} · API version ${PROV.apiVersion}`);
  if (CFG.mode === "live" && (!CFG.railBase || !CFG.railKey)) { console.error("Live mode needs RAIL_BASE_URL and RAIL_API_KEY."); process.exit(1); }
  if (CFG.mode === "live" && !CFG.balPath) { console.error("Live mode needs RAIL_BALANCE_PATH: the provider's balance decides what can be sent, not a typed figure."); process.exit(1); }
  if (CFG.ownerPub) { try { ownerKey(); } catch { console.error("OWNER_PUBLIC_KEY is not a valid Ed25519 public key (PEM or base64 DER)."); process.exit(1); } }
  if (CFG.mode === "live") { if (!CFG.totp) console.warn("WARNING: ADMIN_TOTP_SECRET is not set. Approvals only need the admin secret."); if (!CFG.ownerPub) console.warn("WARNING: OWNER_PUBLIC_KEY is not set. Approvals are not bound to a signature from a separate device."); if (!CFG.namePath && !PROV) console.warn("NOTE: RAIL_NAME_CHECK_PATH is not set. Payee names are not checked before sending unless your provider does it."); }
  load(); loadJ(); setInterval(housekeeping, 1000);
  server.listen(CFG.port, CFG.host, () => console.log(`vault service on http://${CFG.host}:${CFG.port} · mode ${CFG.mode}${CFG.mode !== "live" ? " (simulator: nothing is sent)" : ""} · data ${CFG.data}`));
}
if (require.main === module) start();
module.exports = { server, start };
