// Vault Terminal: phone-style app (lock, vault, pay, card, tracker, agents). Reads and writes the same data as the Vault tabs.
// Device unlock uses WebAuthn (the phone's own fingerprint / face / screen lock). Nothing leaves the device; it only gates this screen.
(() => {
  "use strict";
  const { esc } = U, P = () => Payouts, fmt = c => P().fmt(c, P().cur());
  const S = { screen: "vault", locked: true, hide: false, f1: "all", f2: "all", f3: "30", open: "", draft: null, idle: 0, tick: null, msg: "" };
  const CK = "vt.cred", OK = "vt.opts";
  const opts = () => ({ bio: true, timeout: 5, freeze: false, limit: 100000, ...Store.get(OK, {}) });
  const setOpts = o => Store.set(OK, { ...opts(), ...o });
  let root = null;

  // ---------- device unlock ----------
  const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))), unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const canBio = async () => { try { return !!(window.PublicKeyCredential && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); } catch { return false; } };
  async function enroll() {
    const cred = await navigator.credentials.create({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { name: "Agent Studio" }, user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "owner", displayName: "Owner" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }], authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" }, timeout: 60000 } });
    Store.set(CK, b64(cred.rawId)); Core.Audit.log("security", "Vault Terminal: device unlock set up");
  }
  async function verifyDevice() {
    const id = Store.get(CK, null); if (!id || !opts().bio) return null;
    try { await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), allowCredentials: [{ type: "public-key", id: unb64(id) }], userVerification: "required", timeout: 60000 } }); return true; } catch { return false; }
  }
  // Ask the person to prove it is them: device unlock if set up, otherwise the app PIN.
  async function prove(why) {
    const d = await verifyDevice(); if (d === true) return true; if (d === false) return false;
    if (Lock.enabled()) { const pin = await U.form(why || "Enter your PIN", [{ key: "pin", label: "App PIN", type: "password", required: true }], {}, { submit: "Confirm" }); return !!pin && await Lock.verify(pin.pin); }
    const v = await U.form("Set a PIN for the vault", [{ key: "pin", label: "Choose a PIN (4 digits or more)", type: "password", required: true }], {}, { submit: "Save PIN" });
    if (!v || String(v.pin).length < 4) return false; await Lock.set(v.pin); return true;
  }

  function lockNow() { S.locked = true; S.msg = ""; render(); }
  function touch() { S.idle = Date.now(); }
  function startTimer() { clearInterval(S.tick); S.tick = setInterval(() => { if (!S.locked && opts().timeout && Date.now() - S.idle > opts().timeout * 6e4) lockNow(); }, 5000); }

  // ---------- helpers ----------
  const mode = () => ({ simulator: "Simulator: nothing is sent", sandbox: "Sandbox: provider sandbox", live: "Live: funds are sent" })[P().rail().mode] || P().rail().mode;
  const tag = (t, k) => `<span class="vt-tag ${k || ""}">${esc(t)}</span>`;
  const STATE = { INITIATED: ["Initiated", "amber"], PENDING_RAIL: ["Processing", "blue"], SETTLED: ["Cleared", "ok"], FAILED: ["Flagged", "red"], RETURNED: ["Flagged", "red"] };
  const nav = [["vault", "Vault", "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"], ["pay", "Pay", "M3 11l18-8-8 18-2-8z"], ["card", "Card", "M3 6h18v12H3zM3 10h18"], ["tracker", "Tracker", "M5 6h14M5 12h14M5 18h14"], ["agents", "Agents", "M6 8h12v10H6zM12 4v4M9 13h.01M15 13h.01"]];
  const ico = d => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;

  // ---------- screens ----------
  function lockScreen() {
    return `<div class="vt-lock"><div class="vt-shield">${ico("M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z")}</div><h1>Vault Terminal</h1><p class="muted">Vault is locked. Balances and drafts stay hidden until you verify.</p>
      <button class="vt-fp" data-t="unlock" aria-label="Touch to unlock"><svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M12 11v3a6 6 0 0 1-1 3M8 14v-3a4 4 0 0 1 8 0v1M5 12v-1a7 7 0 0 1 14 0v1M16 15a10 10 0 0 1-1 4M8.5 18c.5-1 .5-2 .5-3"/></svg></button>
      <b>Touch to unlock</b><div class="muted small">Auto-locks after ${opts().timeout || "never"} ${opts().timeout ? "minutes idle" : ""}</div>${S.msg ? `<div class="vt-err">${esc(S.msg)}</div>` : ""}
      <button class="vt-ghost" data-t="pin">${Store.get(CK, null) ? "Use app PIN instead" : "Unlock with app PIN"}</button></div>`;
  }
  function head(title, back) { return `<div class="vt-head">${back ? `<button class="vt-ico" data-t="go" data-s="vault" aria-label="Back">‹</button>` : ""}<h2>${esc(title)}</h2><span class="vt-mode">${esc(mode().split(":")[0])}</span></div>`; }
  function vault() {
    const s = P().status(), r = P().rail(), cap = s.reserve_ceiling_cents, used = cap ? Math.min(100, Math.round(100 * s.balance_cents / cap)) : 0, head_ = cap ? Math.max(0, cap - s.balance_cents) : 0;
    const drafts = P().transfers().filter(t => t.state === "INITIATED"), d = drafts[0], accs = Finance.accounts().filter(a => !a.archived).slice(0, 6), hide = S.hide;
    return `<div class="vt-top"><span class="vt-pill">● Unlocked · locks in ${opts().timeout || "—"} min idle</span><button class="vt-ico" data-t="lock" aria-label="Lock now">🔒</button></div>
      <div class="vt-head"><h2>Vault Terminal</h2><span class="vt-mode" title="${esc(mode())}">${esc(mode().split(":")[0])}</span></div>
      ${r.frozen ? `<div class="vt-warn red">Vault is frozen. No new payouts. <button class="vt-link" data-t="unfreeze">Unfreeze</button></div>` : ""}
      <div class="vt-card"><div class="row between"><span class="muted">Vault reserve (your ledger)</span><span class="vt-cur">${esc(s.currency)}</span></div>
        <div class="vt-big">${hide ? "••••••" : fmt(s.balance_cents)}</div><div class="muted small">Computed from confirmed deposits and payouts in this app · not a live bank balance</div>
        ${cap ? `<div class="vt-bar"><i style="width:${used}%"></i></div>` : ""}
        <div class="row between"><div><b>${cap ? "Ceiling " + fmt(cap) : "No ceiling set"}</b>${cap ? `<div class="muted small">${hide ? "••••" : fmt(head_)} headroom · ${used}% used</div>` : ""}</div><button class="vt-btn" data-t="ceiling">${cap ? "Edit ceiling" : "Set ceiling"}</button></div></div>
      <div class="vt-actions"><button class="vt-act main" data-t="go" data-s="pay">${ico("M3 11l18-8-8 18-2-8z")}<span>Send / Pay</span></button><button class="vt-act" data-t="log"><b>+</b><span>Add / Log</span></button><button class="vt-act" data-t="rules"><b>⚙</b><span>Ceiling rules</span></button><button class="vt-act" data-t="go" data-s="tracker"><b>∿</b><span>Activity</span></button></div>
      <div class="row between"><h3>Accounts and buckets</h3><button class="vt-link" data-t="hide">${hide ? "Show" : "Hide"} balances</button></div>
      <div class="vt-grid">${accs.map(a => `<div class="vt-mini"><b>${esc(a.name)}</b><div class="muted small">${esc(a.location || a.type)}</div><div class="vt-amt">${hide ? "••••" : U.money(Finance.balance(a.id), a.currency)}</div></div>`).join("") || `<div class="muted small">No accounts yet. Use Add / Log.</div>`}</div>
      ${d ? `<div class="vt-warn amber"><div><b>${drafts.length} draft${drafts.length > 1 ? "s" : ""} awaiting your signature</b><div class="small">${fmt(d.amountCents)} · ${d.destType === "payid" ? "PayID" : "BSB"} · ${esc(d.name)}</div></div><button class="vt-link" data-t="review" data-id="${d.id}">Review</button></div>` : ""}`;
  }
  function pay() {
    const dr = S.draft, s = P().status(), opt = opts();
    if (dr) { const after = s.balance_cents - dr.cents; return head("New payment", true) + `<div class="vt-card"><h3>Review and sign</h3>
        <div class="vt-kv"><span>To</span><b>${esc(dr.name)}</b><span>${dr.type === "payid" ? "PayID" : "BSB / account"}</span><b>${esc(dr.dest)}</b><span>Amount</span><b>${fmt(dr.cents)}</b><span>Reference</span><b>${esc(dr.ref || "–")}</b><span>Reserve after</span><b>${fmt(after)}</b></div>
        <div class="vt-note">${esc(mode())}. ${P().rail().mode === "simulator" ? "This will not move money at a bank." : ""}</div>
        <button class="vt-primary" data-t="sign">Confirm and sign</button><button class="vt-ghost" data-t="cancel-draft">Back</button></div>`; }
    return head("New payment", true) + `<div class="vt-card"><h3>Amount</h3><input class="vt-in" id="vtAmt" inputmode="decimal" placeholder="0.00" aria-label="Amount">
      <div class="muted small">Can send now: ${fmt(Math.max(0, s.max_spendable_now_cents))} · reserve floor ${fmt(s.reserve_floor_cents)}</div>
      <h3>Pay to</h3><div class="vt-seg"><button data-t="rail" data-r="payid" class="${S.rail !== "bsb" ? "on" : ""}">PayID</button><button data-t="rail" data-r="bsb" class="${S.rail === "bsb" ? "on" : ""}">BSB &amp; Account</button></div>
      <input class="vt-in" id="vtName" placeholder="Account holder name" aria-label="Account holder name">
      ${S.rail === "bsb" ? `<input class="vt-in" id="vtBsb" inputmode="numeric" placeholder="BSB (6 digits)"><input class="vt-in" id="vtAcc" inputmode="numeric" placeholder="Account number">` : `<input class="vt-in" id="vtPid" placeholder="Email, mobile or ABN" autocapitalize="off">`}
      <input class="vt-in" id="vtRef" maxlength="35" placeholder="Reference note (optional)">
      <button class="vt-primary" data-t="draft">Review payment</button>
      <p class="muted small">International (SWIFT) payments are started by the owner in Vault → Controls. Agents can prepare drafts here, but only you can sign.</p></div>`;
  }
  function card() {
    const o = opts(), cons = Connectors.list();
    return head("Wallet and card", true) + `<div class="vt-vcard"><div class="row between"><b>VAULT TERMINAL</b>${tag("Not issued", "amber")}</div><div class="muted">Virtual card · needs a card provider</div><div class="vt-pan">•••• •••• •••• ––––</div><div class="row between"><span class="small">Expires ••/••</span><span class="small">Security code •••</span></div></div>
      <div class="vt-card"><div class="vt-row"><div><b>Freeze card</b><div class="muted small">Blocks new card spend once a card exists</div></div><button class="vt-sw ${o.freeze ? "on" : ""}" role="switch" aria-checked="${o.freeze}" data-t="freeze"><i></i></button></div>
        <div class="vt-row"><div><b>Spend limit</b><div class="muted small">Per day</div></div><div class="vt-step"><button data-t="lim" data-d="-10000">−</button><b>${fmt(o.limit)}</b><button data-t="lim" data-d="10000">+</button></div></div>
        <p class="muted small">These settings are saved on this device and apply when your provider issues a card. No card number exists in this app.</p></div>
      <div class="vt-card"><div class="row between"><h3>MCP and connectors</h3><span class="muted small">Admin view</span></div>
      ${cons.map(c => `<div class="vt-conn"><div class="row between"><b>${esc(c.name)}</b>${tag(c.state, c.state === "Configured" ? "ok" : c.state === "Sandbox" ? "blue" : c.state === "Read-only" ? "amber" : "")}</div><div class="muted small">${c.synced ? "Last sync " + new Date(c.synced).toLocaleString() : "Never synced"}</div><div class="mono small">${esc(c.preview || "No key stored")}</div></div>`).join("")}
      <p class="muted small">Masked previews only. Full secrets stay on your server and are never shown here.</p></div>`;
  }
  function tracker() {
    const all = P().transfers(), now = Date.now(), days = S.f3 === "7" ? 7 : S.f3 === "30" ? 30 : 0;
    const flt = all.filter(t => (S.f1 === "all" || (S.f1 === "payid" ? t.destType === "payid" : t.destType === "bsb")) && (S.f2 === "all" || (STATE[t.state] || [])[0]?.toLowerCase() === S.f2) && (!days || now - t.created < days * 864e5));
    const chips = (k, items) => `<div class="vt-chips">${items.map(([v, l]) => `<button class="${S[k] === v ? "on" : ""}" data-t="f" data-k="${k}" data-v="${v}">${l}</button>`).join("")}</div>`;
    return head("Transfers", true) + chips("f1", [["all", "All"], ["payid", "PayID"], ["bsb", "BSB"]]) + chips("f2", [["all", "All"], ["initiated", "Initiated"], ["processing", "Processing"], ["cleared", "Cleared"], ["flagged", "Flagged"]]) + chips("f3", [["7", "Last 7 days"], ["30", "Last 30 days"], ["all", "All dates"]]) +
      (flt.map(t => { const st = STATE[t.state] || [t.state, ""], open = S.open === t.id; return `<button class="vt-tx ${open ? "sel" : ""}" data-t="open" data-id="${t.id}"><div class="row between"><b>${esc(t.name)}</b><b>${fmt(t.amountCents)}</b></div><div class="row between muted small"><span>${t.destType === "payid" ? "PayID" : "BSB"} · ${new Date(t.created).toLocaleDateString()}</span>${tag(st[0], st[1])}</div></button>${open ? detail(t) : ""}`; }).join("") || `<p class="muted">No transfers match.</p>`);
  }
  function detail(t) {
    const steps = [["INITIATED", "Drafted"], ["PENDING_RAIL", "Approved and sent to the rail"], ["SETTLED", "Settled"]];
    const h = t.history || [], has = s => h.find(x => x.state === s);
    return `<div class="vt-card vt-detail"><div class="row between"><h3>${esc(t.name)}</h3><b>${fmt(t.amountCents)}</b></div><div class="mono small muted">${esc(t.id)}${t.railId ? " · " + esc(t.railId) : ""}</div>
      <ol class="vt-tl">${steps.map(([k, l]) => { const e = has(k); return `<li class="${e ? "done" : ""}"><b>${l}</b><div class="muted small">${e ? new Date(e.ts).toLocaleString() + (e.note ? " · " + esc(e.note) : "") : "Pending"}</div></li>`; }).join("")}${["FAILED", "RETURNED"].includes(t.state) ? `<li class="done bad"><b>${t.state === "FAILED" ? "Failed" : "Returned"}</b><div class="muted small">${esc((has(t.state) || {}).note || "")}</div></li>` : ""}</ol>
      <div class="vt-kv"><span>Amount</span><b>${fmt(t.amountCents)}</b><span>Reference</span><b>${esc(t.reference || "–")}</b></div>
      ${t.state === "INITIATED" ? `<button class="vt-primary" data-t="review" data-id="${t.id}">Review and sign</button><button class="vt-ghost" data-t="cancel-tx" data-id="${t.id}">Cancel this draft</button>` : ""}</div>`;
  }
  const vagents = () => Core.agents().filter(a => a.group === "vsub");
  function agents() {
    const o = opts(), r = P().rail();
    return head("Agents and security", true) + `<button class="vt-kill" data-t="kill">Kill switch: pause all agents and freeze payouts</button>` +
      vagents().map(a => `<div class="vt-card"><div class="row between"><div><b>${esc(a.name)}</b><div class="small ${a.enabled ? "ok" : "muted"}">${a.enabled ? "Running · read and draft only" : "Paused"}</div></div><button class="vt-btn" data-t="agent" data-id="${a.id}">${a.enabled ? "Pause" : "Resume"}</button></div><div class="muted small">${esc(a.role || "")}</div></div>`).join("") +
      `<h3>Security and biometrics</h3><div class="vt-card"><div class="vt-row"><div><b>Fingerprint / device unlock</b><div class="muted small">Required to unlock and sign${Store.get(CK, null) ? "" : " · not set up yet"}</div></div><button class="vt-sw ${o.bio && Store.get(CK, null) ? "on" : ""}" role="switch" aria-checked="${!!(o.bio && Store.get(CK, null))}" data-t="bio"><i></i></button></div>
        <div class="vt-row"><b>Session timeout</b><div class="vt-seg sm">${[1, 5, 15].map(m => `<button class="${o.timeout === m ? "on" : ""}" data-t="timeout" data-m="${m}">${m} min</button>`).join("")}</div></div>
        <div class="vt-row"><div><b>Trusted devices</b><div class="muted small">This device (current session)</div></div>${tag("Trusted", "ok")}</div></div>
      <p class="muted small">Agents here can only read and draft. They cannot approve, send, or change limits. Payout mode: ${esc(mode())}.</p>`;
  }

  // ---------- render + events ----------
  function render() {
    if (!root) return;
    const body = S.locked ? lockScreen() : ({ vault, pay, card, tracker, agents }[S.screen] || vault)();
    root.innerHTML = `<div class="vt">${S.locked ? "" : ""}<div class="vt-body">${body}</div>${S.locked ? "" : `<nav class="vt-nav">${nav.map(([id, l, d]) => `<button class="${S.screen === id ? "on" : ""}" data-t="go" data-s="${id}">${ico(d)}<span>${l}</span></button>`).join("")}</nav>`}</div>`;
  }
  const val = id => (root.querySelector("#" + id) || {}).value || "";
  async function onClick(e) {
    const b = e.target.closest("[data-t]"); if (!b) return; touch();
    const a = b.dataset.t, d = b.dataset;
    try {
      if (a === "unlock") { const bio = await canBio(), has = !!Store.get(CK, null);
        if (has) { const ok = await verifyDevice(); if (ok) { S.locked = false; S.msg = ""; } else S.msg = "Could not verify. Try again or use the app PIN."; }
        else if (bio) { if (confirm("Set up fingerprint or device unlock for the vault?")) { await enroll(); S.locked = false; } }
        else S.msg = "This browser has no fingerprint or screen-lock support. Use the app PIN.";
        render(); return; }
      if (a === "pin") { if (Lock.enabled() ? await (async () => { const v = await U.form("Enter your PIN", [{ key: "pin", label: "App PIN", type: "password", required: true }], {}, { submit: "Unlock" }); return v && await Lock.verify(v.pin); })() : await prove("Set a PIN")) S.locked = false; else S.msg = "PIN did not match."; render(); return; }
      if (a === "lock") return lockNow();
      if (a === "go") { S.screen = d.s; S.draft = null; return render(); }
      if (a === "hide") { S.hide = !S.hide; return render(); }
      if (a === "ceiling") { const r = P().rail(), v = await U.form("Reserve ceiling", [{ key: "c", label: `Ceiling (${r.currency || "AUD"}, 0 = none)`, type: "number", step: "any" }], { c: (r.reserveCeilingCents || 0) / 100 }, { submit: "Save" }); if (v) { P().saveRail({ ...r, reserveCeilingCents: Math.round((+v.c || 0) * 100) }); Core.Audit.log("payout", "Ceiling changed in Vault Terminal"); render(); } return; }
      if (a === "log" || a === "rules") { App.go("vault"); return; }
      if (a === "unfreeze") { if (await prove("Confirm unfreeze")) { P().setFrozen(false); render(); } return; }
      if (a === "rail") { S.rail = d.r; return render(); }
      if (a === "draft") {
        const amt = +val("vtAmt"); if (!(amt > 0)) throw new Error("Enter an amount.");
        const dr = { cents: Math.round(amt * 100), name: val("vtName").trim(), ref: val("vtRef").trim(), type: S.rail === "bsb" ? "bsb" : "payid", bsb: val("vtBsb"), acc: val("vtAcc"), payid: val("vtPid").trim() };
        if (!dr.name) throw new Error("Enter the account holder name.");
        dr.dest = dr.type === "payid" ? dr.payid : `${dr.bsb} ${dr.acc}`; const sim = P().simulate({ amount: amt, currency: P().cur() });
        if (!sim.would_succeed) throw new Error(sim.message || "Blocked by a vault limit.");
        S.draft = dr; return render(); }
      if (a === "cancel-draft") { S.draft = null; return render(); }
      if (a === "sign") {
        const dr = S.draft; if (!(await prove("Confirm and sign"))) throw new Error("Not verified. Nothing was sent.");
        const key = "vt-" + U.uid() + U.uid();
        const { transfer } = await P().requestTransfer({ amount: dr.cents / 100, currency: P().cur(), name: dr.name, reference: dr.ref, payid: dr.type === "payid" ? dr.payid : "", bsb: dr.type === "bsb" ? dr.bsb : "", account_number: dr.type === "bsb" ? dr.acc : "", account: dr.type === "bsb" ? dr.acc : "" }, { idemKey: key, source: "owner" });
        const t = await P().approve(transfer.id); S.draft = null; S.screen = "tracker"; S.open = t.id; U.toast(`Sent to the rail (${mode().split(":")[0]}).`); return render(); }
      if (a === "review") { const t = P().transfers().find(x => x.id === d.id); if (!t) return; if (!(await prove("Confirm and sign"))) throw new Error("Not verified. Nothing was sent."); const x = await P().approve(t.id); S.screen = "tracker"; S.open = x.id; U.toast("Sent to the rail."); return render(); }
      if (a === "cancel-tx") { P().cancel(d.id); U.toast("Draft cancelled."); return render(); }
      if (a === "open") { S.open = S.open === d.id ? "" : d.id; return render(); }
      if (a === "f") { S[d.k] = d.v; return render(); }
      if (a === "freeze") { setOpts({ freeze: !opts().freeze }); return render(); }
      if (a === "lim") { setOpts({ limit: Math.max(0, opts().limit + +d.d) }); return render(); }
      if (a === "agent") { const ag = Core.agent(d.id); ag.enabled = !ag.enabled; Core.saveSystems(); Core.Audit.log("security", `${ag.name} ${ag.enabled ? "resumed" : "paused"} in Vault Terminal`); return render(); }
      if (a === "kill") { if (!confirm("Pause every vault agent and freeze payouts?")) return; vagents().forEach(x => x.enabled = false); Core.saveSystems(); P().setFrozen(true); Core.Audit.log("security", "Kill switch used in Vault Terminal"); U.toast("Agents paused. Payouts frozen."); return render(); }
      if (a === "bio") { const o = opts(); if (!Store.get(CK, null)) { if (!(await canBio())) throw new Error("This device has no fingerprint or screen-lock support."); await enroll(); setOpts({ bio: true }); } else setOpts({ bio: !o.bio }); return render(); }
      if (a === "timeout") { setOpts({ timeout: +d.m }); return render(); }
    } catch (err) { U.toast(err.message || String(err)); }
  }

  App.register({ id: "terminal", title: "Vault phone view", short: "Phone", icon: "🛡️",
    mount(el) { root = el; el.classList.add("vt-host"); el.addEventListener("click", onClick); ["pointerdown", "keydown"].forEach(ev => el.addEventListener(ev, touch)); startTimer(); render(); Core.on(t => { if (["finance", "payout", "payouts"].includes(t) && el.classList.contains("active")) render(); }); },
    show() { touch(); render(); } });
})();
