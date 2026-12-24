// Controls tab: quarantine, statements, expectations, SWIFT assist, safety rules, canary, float sizing, audit pack.
// Uses the connection held by VaultService (admin secret stays in memory).
window.VaultControls = (() => {
  "use strict";
  const V = VaultService, { esc, money, tile } = V, $ = c => (c || 0) / 100;
  const D = () => V.S.data;
  const IN_STATE = { MATCHED_EXPECTATION: "Matches an expectation", PROPOSED_MATCH: "Close to an expectation: confirm it", OVERPAYMENT: "More than expected", UNEXPECTED: "Not expected", PROHIBITED_ORIGIN: "From a prohibited country" };

  function workflow(d) {
    const T = d.transfers.filter(t => t.direction === "OUTBOUND"), n = st => T.filter(t => t.stage === st).length, ex = T.filter(t => t.exception && ["PENDING_GATEWAY", "AWAITING_MANUAL_SEND"].includes(t.status)).length;
    const steps = [
      ["1. Initiation", "Maker (operator)", "Ceiling and balance check", "Internal request ID", `${T.filter(t => t.status === "AWAITING_APPROVAL").length} waiting for approval`],
      ["2. Approval", "Checker (approver)", "Different person + 2FA" + (d.rules.segregationOfDuties ? "" : " (separation rule is off)"), "Digital approval log", `${n("APPROVAL")} waiting`],
      ["3. Release", "Treasury (system)", "Automated dispatch to the payment rail", "UTR / SWIFT UETR / trace ID", `${n("RELEASE")} approved, not yet sent`],
      ["4. Tracking", "Operations", "Cut-off and exception monitoring", "Status notice / acknowledgement", `${n("TRACKING")} in flight${ex ? `, <b>${ex} exception${ex > 1 ? "s" : ""}</b>` : ""}`],
      ["5. Settlement", "Finance (reconciliation)", "Statement-to-ledger matching", "Bank statement / credit advice", `${n("SETTLEMENT")} waiting for the statement line`]];
    return `<div class="card"><h3>Payment workflow</h3><p class="muted small">Each payment moves through five stages. A person who starts a payment cannot be the only one who approves it${d.secondApprover ? "" : " (set a second approver secret to enforce this)"}. Agents can only start requests.</p>
      ${steps.map(s => `<div class="li"><div class="row between"><div><b>${s[0]}</b> <span class="muted small">${s[1]}</span><div class="small">Control: ${s[2]}</div><div class="small muted">Record: ${s[3]}</div></div><div class="small right">${s[4]}</div></div></div>`).join("")}</div>`;
  }

  function envelopesCard(d) {
    const e = d.envelopes, v = d.velocity, m = c => V.money(c);
    return `<div class="card"><div class="row between"><h3>Envelopes</h3><button class="btn small" data-c="envelopes">Set amounts</button></div>
      <p class="muted small">One vault, five envelopes. Money is paid out only from Liquidity, Tax and Bills. Yield and Sweep hold amounts for you to move. ${e.enforced ? "Payments are checked against the envelope they are paid from." : "No amounts set yet, so envelopes are not enforced."}</p>
      ${e.envelopes.map(x => `<div class="li row between"><div><b>${esc(x.name)}</b>${x.payable ? "" : ' <span class="muted small">no payouts</span>'}</div><div class="small right">${m(x.available_cents)} left of ${m(x.allocated_cents)}</div></div>`).join("")}
      <div class="muted small">Not in any envelope: ${m(e.unallocated_cents)}</div></div>
    <div class="card"><div class="row between"><h3>Settlement speed</h3><button class="btn small" data-c="profile">Apply personal limits</button></div>
      ${v.instant_rail_degraded ? `<div class="alert warn">${esc(v.advice)}</div>` : ""}
      ${v.rails.map(r => `<div class="li row between"><b>${esc(r.rail)}</b><span class="small">${r.count} settled · average ${(r.avg_ms / 1000).toFixed(1)} s · 95th percentile ${(r.p95_ms / 1000).toFixed(1)} s${r.slow ? ` · <b>${r.slow} slow</b>` : ""}</span></div>`).join("") || '<p class="muted small">No settled payouts yet.</p>'}
      <p class="muted small">A PayID payout slower than ${v.limit_seconds || "–"} s is flagged. "Apply personal limits" sets the ceiling to A$50,000, floor A$2,000, daily limit A$2,500 and asks for the 6-digit code only above A$250. You can change each value afterwards.</p></div>`;
  }

  function tab() {
    if (!V.url() || !V.S.secret) return `<div class="card"><h3>Controls</h3><p>Connect to your vault service on the <b>Live service</b> tab first.</p></div>`;
    const d = D(); if (!d) return `<div class="card">Loading…</div>`;
    const r = d.rules, q = d.transfers.filter(t => t.direction === "INBOUND" && t.status === "QUARANTINED"), ago = Math.floor((Date.now() - d.checkin_ms) / 36e5);
    return `
    ${workflow(d)}
    ${envelopesCard(d)}
    <div class="card"><div class="row between"><h3>Owner check-in</h3><button class="btn small primary" data-c="checkin">I'm here</button></div>
      <p class="muted small">${r.deadmanDays ? `If you do not check in for ${r.deadmanDays} days the vault freezes itself.` : "Automatic freeze when you are away is off."} Last check-in ${ago} hours ago. Any approval also counts.</p></div>

    <div class="card"><div class="row between"><h3>Incoming money in quarantine (${q.length})</h3><div class="row"><button class="btn small" data-c="expect">Expect a payment</button><button class="btn small" data-c="statement">Import statement</button></div></div>
      <p class="muted small">Money is not spendable until: the bank statement shows the line, the waiting period (${d.bufferHours.npp} h for NPP, ${d.bufferHours.de} h for direct entry) has passed, and, for anything unexpected, you accept it. Nothing is refunded or passed on from quarantine.</p>
      ${q.map(t => `<div class="li"><div class="row between"><div><b>${money(t.amount_cents)}</b> from ${esc(t.label || "unknown")} <span class="muted small">ref ${esc(t.reference)}</span><div class="small">${esc(IN_STATE[t.reason] || t.reason)}${t.jurisdiction && t.jurisdiction !== "STANDARD" ? ` · <b>${esc(t.jurisdiction)} jurisdiction</b>` : ""}</div><div class="small muted">Statement line: ${t.evidence.e3 ? "found" : "not yet"} · releases after ${new Date(t.release_at_ms).toLocaleString()}</div></div>
        <div class="row nowrap">${t.reason === "PROPOSED_MATCH" ? `<button class="btn small" data-c="confirm" data-id="${t.tx_id}">Confirm match</button>` : ""}${t.reason !== "PROPOSED_MATCH" && t.reason !== "PROHIBITED_ORIGIN" ? (t.reason === "MATCHED_EXPECTATION" && t.jurisdiction !== "GREY" ? "" : `<button class="btn small" data-c="accept" data-id="${t.tx_id}">Accept</button>`) : ""}</div></div></div>`).join("") || `<div class="muted">Nothing in quarantine.</div>`}
      ${d.expectations.length ? `<h4>Expected payments</h4>${d.expectations.map(e => `<div class="li small">${esc(e.status)} · ${money(e.amount_cents)} from ${esc(e.payer_name)} · ref <span class="mono">${esc(e.reference)}</span></div>`).join("")}` : ""}
      ${d.unmatched.length ? `<h4>Statement lines with no matching payment</h4>${d.unmatched.map(u => `<div class="li row between small"><div>${u.amount_cents < 0 ? "❌ Money left: " : ""}${money(u.amount_cents)} ${esc(u.text)}</div><button class="btn small" data-c="resolve" data-id="${u.id}">Explain</button></div>`).join("")}` : ""}</div>

    <div class="card"><div class="row between"><h3>International transfer (SWIFT)</h3><div class="row"><button class="btn small" data-c="swift-check">Check beneficiary</button><button class="btn small primary" data-c="swift-go">Instruct payment</button></div></div>
      <p class="muted small">This app screens the countries, holds the money, asks for approval and tracks it by UETR. You send it yourself in your bank portal and record the advice. Prohibited countries are blocked. Monitored countries need charge option OUR and a supporting document reference.</p>
      <p class="muted small">Country lists as of ${esc(d.jurisdictions.asOf)}. Confirm with DFAT and your bank before relying on them.</p></div>

    <div class="card"><div class="row between"><h3>Safety rules</h3><div class="row"><button class="btn small" data-c="rules">Edit</button><button class="btn small" data-c="float">Size the float</button></div></div>
      <div class="kv"><span>New recipient waiting time</span><b>${r.coolingHours} hours</b><span>Second approver needed over</span><b>${r.secondApprovalOverCents ? money(r.secondApprovalOverCents) : "off"}</b><span>Freeze if more than</span><b>${r.maxSubmissionsPerHour} requests/hour</b><span>Approval request expires after</span><b>${r.approvalExpiryHours} hours</b><span>Flag repeated payments near the cap</span><b>${r.structuringCount} in 24 h</b><span>Provider float tolerance</span><b>${money(r.floatToleranceCents)}</b><span>Signed approvals</span><b>${d.signedApprovals ? "on" : "off (set OWNER_PUBLIC_KEY)"}</b><span>Separation of duties</span><b>${r.segregationOfDuties ? "on" : "off"}</b><span>Flag as stuck after</span><b>${r.stuckMinutes ? r.stuckMinutes + " min (domestic)" : "off"}, ${r.stuckSwiftHours ? r.stuckSwiftHours + " h (international)" : "off"}</b><span>Second approver secret</span><b>${d.secondApprover ? "set" : "not set"}</b></div></div>

    <div class="card"><div class="row between"><h3>Decoy payees</h3><button class="btn small" data-c="canary">Add decoy</button></div>
      <p class="muted small">A decoy looks like a normal recipient but is never allowed. If anything tries to pay it, the vault freezes. Agents are never told it is a decoy.</p>
      ${d.denylist.map(x => `<div class="li row between"><span>${esc(x.label)}</span><button class="btn small danger" data-c="canary-del" data-id="${x.id}">Remove</button></div>`).join("") || `<div class="muted">None.</div>`}</div>

    <div class="card"><div class="row between"><h3>Audit pack</h3><button class="btn small" data-c="export">Download</button></div>
      <p class="muted small">Every payment, journal line, evidence record and the hash-chained log. Keep it at least seven years and store the log's head hash somewhere the vault cannot change: <span class="mono">${esc((d.invariants.audit_head || "none").slice(0, 24))}</span></p></div>

    <div class="card"><h3>Before you go live: ask your provider</h3>
      <ul class="small">
        <li>Which licence or authorisation covers sending and receiving on your behalf, and can they show it?</li>
        <li>Do they give a signed webhook for every payment and a statement or reporting API?</li>
        <li>Is there a payee name check (confirmation of payee) before sending, and what does it return on mismatch?</li>
        <li>Can they read the float balance by API, and set daily limits on their side too?</li>
        <li>What happens to a payment with unknown outcome, and can it be looked up by idempotency key?</li>
        <li>How do recalls and returns reach you, and how fast?</li>
        <li>Who is responsible for sanctions and AML screening and reporting, and what do they need from you?</li>
        <li>For international payments: do they support GPI tracking, charge option OUR and what are the fees?</li>
        <li>Do they hold your records, and how can you export them?</li>
      </ul>
      <p class="muted small">This software has been checked only against the simulator and a stand-in provider, not yet against a bank account, not yet run against a live bank account.</p></div>`;
  }

  const swiftFields = [{ key: "bic", label: "Beneficiary bank BIC", required: true }, { key: "iban", label: "IBAN or account number", required: true }, { key: "bank_country", label: "Bank country (2 letters)", required: true }, { key: "beneficiary_country", label: "Beneficiary country (2 letters)" }, { key: "intermediary_country", label: "Intermediary bank country (if any)" }, { key: "beneficiary_name", label: "Beneficiary name", required: true }, { key: "beneficiary_address", label: "Beneficiary full address", required: true }, { key: "charge_option", label: "Charge option", type: "select", options: [{ value: "OUR", label: "OUR (sender pays all)" }, { value: "SHA", label: "SHA (shared)" }, { value: "BEN", label: "BEN (beneficiary pays)" }] }, { key: "purpose", label: "Purpose of payment", required: true }, { key: "supporting_docs_ref", label: "Supporting documents reference (needed for monitored countries)" }];
  const sw = v => ({ bic: v.bic, iban: v.iban, bank_country: v.bank_country, beneficiary_country: v.beneficiary_country, intermediary_country: v.intermediary_country, beneficiary_name: v.beneficiary_name, beneficiary_address: v.beneficiary_address, charge_option: v.charge_option, purpose: v.purpose, supporting_docs_ref: v.supporting_docs_ref });
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/-/g, "").slice(0, 32);

  async function act(a, id) {
    const refresh = async () => { await V.refresh(); };
    try {
      switch (a) {
        case "profile": if (!confirm("Set ceiling A$50,000, floor A$2,000, daily limit A$2,500 and ask for the code only above A$250?")) break; if (await V.write("POST", "/admin/profile/personal-aud", {})) U.toast("Personal limits applied."); await refresh(); break;
        case "envelopes": { const e = V.S.data.envelopes, init = {}; e.envelopes.forEach(x => init[x.id] = x.allocated_cents / 100);
          const v = await U.form("Envelope amounts", e.envelopes.map(x => ({ key: x.id, label: x.name, type: "number", step: "any" })), init, { submit: "Save" }); if (!v) break;
          const al = {}; e.envelopes.forEach(x => al[x.id] = Policy.cents(v[x.id] || 0)); if (await V.write("PUT", "/admin/envelopes", { allocations: al })) U.toast("Saved."); await refresh(); break; }
        case "checkin": await V.api("POST", "/admin/checkin"); U.toast("Checked in."); await refresh(); break;
        case "confirm": case "accept": if (await V.write("POST", `/admin/inbound/${id}/${a === "confirm" ? "confirm-match" : "accept"}`)) U.toast("Recorded."); await refresh(); break;
        case "expect": { const v = await U.form("Expect a payment", [{ key: "payer", label: "Who will pay", required: true }, { key: "amount", label: "Amount", type: "number", step: "any", required: true }, { key: "reference", label: "Reference they must use", required: true }, { key: "alias", label: "PayID or alias they will pay to (optional)" }], {}, { submit: "Save" }); if (v && await V.write("POST", "/admin/expectations", { payer_name: v.payer, amount_cents: Policy.cents(v.amount), reference: v.reference, alias: v.alias })) await refresh(); break; }
        case "statement": { const v = await U.form("Import statement", [{ key: "opening", label: "Opening balance", type: "number", step: "any", required: true }, { key: "closing", label: "Closing balance", type: "number", step: "any", required: true }, { key: "lines", label: "Lines: one per row as date,amount,reference (debits negative)", type: "textarea", required: true }], {}, { submit: "Import" }); if (!v) return;
          const lines = v.lines.split("\n").map(x => x.trim()).filter(Boolean).map(x => { const [date, amt, ...ref] = x.split(","); return { date: date.trim(), amount_cents: Policy.cents(parseFloat(amt)), reference: ref.join(",").trim() }; });
          const r = await V.write("POST", "/admin/statement", { opening_cents: Policy.cents(v.opening), closing_cents: Policy.cents(v.closing), lines }); if (r) U.toast(`${r.matched} matched, ${r.unmatched} unmatched, ${r.duplicates} already seen.`); await refresh(); break; }
        case "resolve": { const v = await U.form("Explain this line", [{ key: "note", label: "What was it?", required: true }], {}, { submit: "Save" }); if (v && await V.write("POST", `/admin/unmatched/${id}/resolve`, { note: v.note })) await refresh(); break; }
        case "swift-check": { const v = await U.form("Check beneficiary", swiftFields, { charge_option: "OUR" }, { submit: "Check" }); if (!v) return; const r = await V.api("POST", "/admin/swift/validate", sw(v)); alert(`${r.ok ? "OK" : "Not ready"}: ${r.message}\n\nCountry level: ${r.jurisdiction.level} (list as of ${r.jurisdiction.listAsOf})\n${(r.checklist || []).map(x => "• " + x).join("\n")}`); break; }
        case "swift-go": { const v = await U.form("Instruct international payment", [...swiftFields, { key: "amount", label: "Amount", type: "number", step: "any", required: true }, { key: "reference", label: "Reference (max 35 characters)" }], { charge_option: "OUR" }, { submit: "Create instruction" }); if (!v) return; const r = await V.write("POST", "/admin/swift/instruct", { ...sw(v), amount_cents: Policy.cents(v.amount), reference: v.reference, idempotency_key: uid() }); if (r) { U.toast("Created. Approve it on the Live service tab."); await refresh(); } break; }
        case "rules": { const r = D().rules; const v = await U.form("Safety rules", [{ key: "cool", label: "New recipient waiting time (hours)", type: "number" }, { key: "second", label: "Second approver needed over (0 = off)", type: "number", step: "any" }, { key: "burst", label: "Freeze above this many requests per hour (0 = off)", type: "number" }, { key: "exp", label: "Approval request expires after (hours, 0 = never)", type: "number" }, { key: "dead", label: "Freeze if I do not check in for (days, 0 = off)", type: "number" }, { key: "struct", label: "Flag this many payments near the cap in 24 h", type: "number" }, { key: "tol", label: "Provider float tolerance", type: "number", step: "any" }, { key: "sod", label: "Separation of duties: a payment you start needs a different approver (1 = on, 0 = off)", type: "number" }, { key: "stuck", label: "Flag a domestic payout with no settlement notice after (minutes, 0 = off)", type: "number" }, { key: "stuckw", label: "Flag an international payment with no advice after (hours, 0 = off)", type: "number" }], { cool: r.coolingHours, second: $(r.secondApprovalOverCents), burst: r.maxSubmissionsPerHour, exp: r.approvalExpiryHours, dead: r.deadmanDays, struct: r.structuringCount, tol: $(r.floatToleranceCents), sod: r.segregationOfDuties ? 1 : 0, stuck: r.stuckMinutes, stuckw: r.stuckSwiftHours }, { submit: "Save" }); if (!v) return;
          if (await V.write("PUT", "/admin/rules", { coolingHours: +v.cool || 0, secondApprovalOverCents: Policy.cents(v.second || 0), maxSubmissionsPerHour: +v.burst || 0, approvalExpiryHours: +v.exp || 0, deadmanDays: +v.dead || 0, structuringCount: +v.struct || 0, floatToleranceCents: Policy.cents(v.tol || 0), segregationOfDuties: +v.sod ? 1 : 0, stuckMinutes: +v.stuck || 0, stuckSwiftHours: +v.stuckw || 0 })) U.toast("Saved."); await refresh(); break; }
        case "float": { const p = D().policy; const v = await U.form("Size the provider float", [{ key: "daily", label: "Typical daily spend", type: "number", step: "any", required: true }, { key: "days", label: "Days of cover", type: "number", required: true }, { key: "buf", label: "Safety buffer (%)", type: "number" }, { key: "mtl", label: "Most you are willing to keep at the provider", type: "number", step: "any", required: true }], { days: 3, buf: 20 }, { submit: "Calculate" }); if (!v) return;
          const fl = Math.min(v.daily * v.days * (1 + (v.buf || 0) / 100), v.mtl); alert(`Suggested float: ${fl.toFixed(2)}\n\nSuggested rules:\n• Largest single payment: ${(fl * 0.25).toFixed(2)} (25%)\n• Rolling 24-hour limit: ${(fl * 0.5).toFixed(2)} (50%)\n• Reserve ceiling: ${(fl * 1.2).toFixed(2)} (120%)\n\nCurrent: single ${p.perTxCapCents ? $(p.perTxCapCents) : "none"}, daily ${p.dailyCapCents ? $(p.dailyCapCents) : "none"}. Edit them on the Live service tab.`); break; }
        case "canary": { const v = await U.form("Add a decoy payee", [{ key: "label", label: "Label (only you see it)", required: true }, { key: "bsb", label: "BSB" }, { key: "account_number", label: "Account number" }], {}, { submit: "Add" }); if (v && await V.write("POST", "/admin/denylist", { label: v.label, rail_type: "BSB_ACCOUNT", bsb: v.bsb, account_number: v.account_number })) await refresh(); break; }
        case "canary-del": if (await V.write("DELETE", `/admin/denylist/${id}`)) await refresh(); break;
        case "export": { const r = await V.api("GET", "/admin/export"); U.download(`audit-pack-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(r, null, 2), "application/json"); U.toast("Pack downloaded. Keep the SHA-256 somewhere separate: " + r.sha256.slice(0, 12) + "…", 8000); break; }
      }
    } catch (e) { V.S.error = e.message; U.toast("⚠ " + e.message, 7000); Core.emit("payouts"); }
  }
  return { tab, act };
})();
