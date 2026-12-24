// Airwallex adapter for the vault service (RAIL_PROVIDER=airwallex).
// Built from Airwallex's public API docs (Dec 2026). Verify every field in YOUR sandbox before going live.
//
//   auth     POST /api/v1/authentication/login   headers x-client-id, x-api-key -> { token, expires_at } (about 30 minutes)
//   balance  GET  /api/v1/balances/current       -> [ { currency, available_amount, ... } ]
//   payout   POST /api/v1/transfers/create       body: request_id, reason, reference, source_currency, transfer_currency,
//                                                 transfer_amount, transfer_method (LOCAL | SWIFT), beneficiary.bank_details
//   status   GET  /api/v1/transfers/{id}  or  GET /api/v1/transfers?request_id=...
//            CREATED/SCHEDULED/PROCESSING/SENT -> still pending · PAID -> settled · FAILED/CANCELLED -> failed
//   webhook  x-timestamp (ms) + raw body, HMAC-SHA256 with the endpoint secret, hex in x-signature
//   sandbox  POST /api/v1/simulation/transfers/{id}/transition  { next_status: "PAID" | "FAILED" | ... }
"use strict";

module.exports = function airwallex(env, CFG) {
  const sandbox = (env.AIRWALLEX_ENV || "sandbox").toLowerCase() !== "production";
  const base = env.RAIL_BASE_URL || (sandbox ? "https://api.sandbox.airwallex.com" : "https://api.airwallex.com");
  const cleanPlaceholder = v => { const s = String(v || "").trim(); return /^paste-your-/i.test(s) ? "" : s; };
  let clientId = cleanPlaceholder(env.AIRWALLEX_CLIENT_ID), apiKey = cleanPlaceholder(env.RAIL_API_KEY || env.AIRWALLEX_API_KEY);
  let loginAs = String(env.AIRWALLEX_LOGIN_AS || "").trim();
  const apiVersion = env.AIRWALLEX_API_VERSION || "2025-02-14";
  let reason = String(env.AIRWALLEX_REASON || "business_expenses").trim();            // must be one of Airwallex's accepted reason values
  let entity = (env.AIRWALLEX_ENTITY_TYPE || "PERSONAL").toUpperCase();               // PERSONAL or COMPANY (the beneficiary)
  let bsbClearing = (env.AIRWALLEX_BSB_CLEARING || "NPP").toUpperCase();              // NPP (instant) or BANK_TRANSFER (BECS)
  let tok = null, tokExp = 0, logging = null;

  const maskId = v => { const s = String(v || ""); if (!s) return ""; return s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : "••••"; };
  const snapshot = () => ({ clientId, apiKey, loginAs, reason, entity, bsbClearing });
  function setCredentials(c) {
    if (!c || typeof c !== "object") return;
    if (c.clientId !== undefined) clientId = cleanPlaceholder(c.clientId);
    if (c.apiKey !== undefined) apiKey = cleanPlaceholder(c.apiKey);
    if (c.loginAs !== undefined) loginAs = String(c.loginAs || "").trim();
    if (c.reason !== undefined && String(c.reason).trim()) reason = String(c.reason).trim();
    if (c.entity !== undefined && ["PERSONAL", "COMPANY"].includes(String(c.entity).toUpperCase())) entity = String(c.entity).toUpperCase();
    if (c.bsbClearing !== undefined && ["NPP", "BANK_TRANSFER"].includes(String(c.bsbClearing).toUpperCase())) bsbClearing = String(c.bsbClearing).toUpperCase();
    reset();
  }
  const publicInfo = () => ({
    configured: !!(clientId && apiKey),
    sandbox,
    env: sandbox ? "sandbox" : "production",
    base,
    api_version: apiVersion,
    client_id_masked: maskId(clientId),
    api_key_set: !!apiKey,
    login_as: loginAs,
    reason,
    entity_type: entity,
    bsb_clearing: bsbClearing
  });

  async function login() {
    const r = await fetch(base + "/api/v1/authentication/login", { method: "POST", headers: { "content-type": "application/json", "x-client-id": clientId, "x-api-key": apiKey, ...(loginAs ? { "x-login-as": loginAs } : {}) }, body: "{}", signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.token) throw new Error(`Airwallex login failed (HTTP ${r.status}${j.message ? ": " + j.message : ""})`);
    tok = j.token; const e = Date.parse(String(j.expires_at || "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
    tokExp = isNaN(e) ? Date.now() + 25 * 60000 : e;
    return tok;
  }
  async function headers() {
    if (!tok || Date.now() > tokExp - 120000) { if (!logging) logging = login().finally(() => { logging = null; }); await logging; }
    return { authorization: "Bearer " + tok, "x-api-version": apiVersion };
  }
  const reset = () => { tok = null; tokExp = 0; };

  const dec = c => (c / 100).toFixed(2), cents = v => Math.round(Number(v) * 100);
  function payid(v) {
    v = String(v).trim();
    if (v.includes("@")) return ["email_address", v];
    const d = v.replace(/[\s()-]/g, "");
    if (/^\d{11}$/.test(d) || /^\d{9}$/.test(d)) return ["australian_business_number", d];
    const m = d.match(/^(?:\+?61|0)(\d{9})$/); if (m) return ["phone_number", "+61-" + m[1]];
    return ["email_address", v];
  }
  function payoutBody(t, cur) {
    const name = (t.swift && t.swift.beneficiary) || t.expectedName || t.label;
    const b = { request_id: "rail-" + t.id, reason, reference: String(t.reference || t.nonce).slice(0, 35), source_currency: cur, transfer_currency: cur, transfer_amount: dec(t.amountCents), metadata: { vault_tx: t.id } };
    if (t.rail === "SWIFT") {
      const s = t.swift, isIban = /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(t.account);
      b.transfer_method = "SWIFT";
      b.swift_charge_option = s.charge === "OUR" ? "PAYER" : "SHARED"; if (s.charge === "BEN") b.fee_paid_by = "BENEFICIARY";
      b.beneficiary = { type: "BANK_ACCOUNT", entity_type: entity, ...(entity === "COMPANY" ? { company_name: name } : {}), address: { street_address: s.address, country_code: s.country },
        bank_details: { account_currency: cur, account_name: name, bank_country_code: s.country, swift_code: s.bic, ...(isIban ? { iban: t.account } : { account_number: t.account }) } };
    } else {
      b.transfer_method = "LOCAL";
      const bd = { account_currency: cur, account_name: name, bank_country_code: "AU" };
      if (t.rail === "PAYID") { const [k, v] = payid(t.payid); Object.assign(bd, { local_clearing_system: "NPP", account_routing_type1: k, account_routing_value1: v }); }
      else Object.assign(bd, { local_clearing_system: bsbClearing, account_routing_type1: "bsb", account_routing_value1: t.bsb, account_number: t.account });
      b.beneficiary = { type: "BANK_ACCOUNT", entity_type: entity, ...(entity === "COMPANY" ? { company_name: name } : {}), bank_details: bd };
    }
    return JSON.stringify(b);
  }
  const one = j => (Array.isArray(j) ? j[0] : j && Array.isArray(j.items) ? j.items[0] : j && Array.isArray(j.data) ? j.data[0] : j) || null;
  function classify(j) {
    const s = String((j && j.status) || "").toUpperCase();
    if (s === "PAID") return { state: "settled", raw: s };
    if (s === "FAILED" || s === "CANCELLED") return { state: "failed", raw: s + (j.failure_reason ? ` (${j.failure_reason})` : "") };
    return { state: "pending", raw: s || "UNKNOWN" };
  }
  function balanceCents(j, cur) {
    const list = Array.isArray(j) ? j : (j && (j.items || j.data)) || [];
    const row = list.find(x => String(x.currency).toUpperCase() === cur);
    if (!row || row.available_amount == null || isNaN(+row.available_amount)) throw new Error(`no ${cur} available_amount in the Airwallex balance`);
    return cents(row.available_amount);
  }
  // Airwallex event -> the vault service's generic event. Returns null for events it does not use.
  function normalizeEvent(j) {
    const name = String(j.name || ""), o = (j.data && (j.data.object || j.data)) || {};
    const tx = String(o.request_id || "").replace(/^rail-/, ""), amt = o.transfer_amount != null ? cents(o.transfer_amount) : null;
    const out = { event_id: String(j.id || ""), client_tx_id: tx, npp_id: String(o.id || ""), amount_cents: amt, provider_status: String(o.status || "") };
    if (name === "payout.transfer.paid") return { ...out, event_type: "payment.outbound.settled" };
    if (name === "payout.transfer.failed" || name === "payout.transfer.cancelled") return { ...out, event_type: "payment.outbound.failed", late_failure: true, reason: o.failure_reason || o.failure_type || name };
    if (/^payout\.transfer\.(sent|processing|scheduled|in_approval|created)$/.test(name)) return { ...out, event_type: "payment.outbound.progress", amount_cents: null };
    // Unverified mapping: a settled deposit into the wallet. Check the exact event name and fields in your sandbox.
    if (/^deposit\.(settled|credited)$/.test(name) && String(o.currency || CFG.currency).toUpperCase() === CFG.currency)
      return { event_id: String(j.id || ""), event_type: "payment.inbound.settled", amount_cents: cents(o.amount), reference: String(o.reference || ""), payer_name: String(o.payer_name || (o.payer && o.payer.name) || ""), npp_id: String(o.id || ""), rail: "NPP", origin_country: String(o.payer_country || "AU") };
    return null;
  }

  return {
    name: "airwallex", sandbox, base, apiVersion,
    configured: () => !!(clientId && apiKey), missing: () => [!clientId && "AIRWALLEX_CLIENT_ID", !apiKey && "RAIL_API_KEY (your Airwallex API key)"].filter(Boolean),
    snapshot, setCredentials, publicInfo,
    headers, reset, balancePath: "/api/v1/balances/current", balanceCents,
    payoutPath: () => "/api/v1/transfers/create", payoutBody, idFrom: j => String((j && j.id) || ""), feeCents: j => (j && j.fee_amount != null && String(j.fee_currency || CFG.currency).toUpperCase() === CFG.currency ? cents(j.fee_amount) : 0),
    statusPath: id => `/api/v1/transfers/${encodeURIComponent(id)}`, lookupPath: t => `/api/v1/transfers?request_id=${encodeURIComponent("rail-" + t.id)}&page_num=0`,
    one, classify, normalizeEvent, webhookScheme: "tsconcat",
    simulatePath: id => `/api/v1/simulation/transfers/${encodeURIComponent(id)}/transition`
  };
};
