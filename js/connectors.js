// Connectors tab: MCP servers and API keys at a glance. Only masked previews are stored on this device.
window.Connectors = (() => {
  "use strict";
  const { esc } = U, KEY = "conn.list";
  const TOOLS = [
  {
    "name": "vault_get_balance_and_ceilings",
    "roles": [
      "treasury",
      "routing",
      "settlement",
      "auditor"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_simulate_payout",
    "roles": [
      "treasury",
      "routing"
    ],
    "about": "Read-only dry run."
  },
  {
    "name": "vault_validate_recipient",
    "roles": [
      "routing"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_queue_npp_payout",
    "roles": [
      "routing"
    ],
    "about": "Request an outbound payout."
  },
  {
    "name": "vault_track_delivery_and_receipt",
    "roles": [
      "settlement",
      "routing",
      "archivist",
      "auditor"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_list_pending_rails",
    "roles": [
      "settlement",
      "routing",
      "auditor"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_verify_receipt_hash",
    "roles": [
      "archivist"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_export_receipt_bundle",
    "roles": [
      "archivist"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_audit_invariants",
    "roles": [
      "auditor"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_create_expectation",
    "roles": [
      "treasury",
      "settlement"
    ],
    "about": "Record that an incoming payment is expected (payer, amount, reference)."
  },
  {
    "name": "vault_list_quarantine",
    "roles": [
      "treasury",
      "settlement",
      "auditor"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_validate_swift_beneficiary",
    "roles": [
      "routing"
    ],
    "about": "Read-only."
  },
  {
    "name": "vault_emergency_freeze",
    "roles": [
      "auditor"
    ],
    "about": "Stops all new payouts immediately."
  }
];
  const ROLES = { treasury: "Reads balances and expected deposits", routing: "Asks for payouts (cannot approve)", settlement: "Tracks transfers and incoming money", archivist: "Verifies and exports receipts", auditor: "Runs health checks, can freeze" };
  const STATE = ["Configured", "Sandbox", "Read-only", "Not connected"];
  const list = () => Store.get(KEY, null) || [{ id: "c1", name: "Ledger store", state: "Not connected", preview: "", synced: 0 }, { id: "c2", name: "Statement import", state: "Not connected", preview: "", synced: 0 }, { id: "c3", name: "Payment gateway", state: "Not connected", preview: "", synced: 0 }, { id: "c4", name: "Vault MCP server", state: "Not connected", preview: "", synced: 0 }];
  const save = l => { Store.set(KEY, l); Core.emit("finance"); };
  const maskOf = v => v.length <= 10 ? "••••" + v.slice(-2) : v.slice(0, v.indexOf("_", 4) > 0 ? v.indexOf("_", 4) + 1 : 4) + "••••_" + v.slice(-4);
  const cfg = role => JSON.stringify({ mcpServers: { "agent-studio-vault": { command: "node", args: ["server/vault-mcp.js"], env: { VAULT_URL: "http://127.0.0.1:8443", AGENT_TOKEN: "<token from AGENT_TOKENS>", AGENT_ROLE: role } } } }, null, 2);

  function tab() {
    const net = navigator.onLine ? "online" : "offline", n = Store.get("kf.keys", []).length;
    return `<div class="alert ${navigator.onLine ? "ok" : "warn"}">You are <b>${net}</b>. The whole app, your ledger, history and keys work offline. Live calls (AI providers, bank APIs, the vault service) need a connection or a service on your own network.</div>
    <div class="card"><div class="row between"><h3>Connectors</h3><button class="btn small" data-cn="add">Add</button></div>
      ${list().map(c => `<div class="li row between"><div><b>${esc(c.name)}</b> <span class="tag ${c.state === "Configured" ? "ok" : c.state === "Not connected" ? "" : "warn"}">${esc(c.state)}</span><div class="muted small">${c.preview ? `<span class="mono">${esc(c.preview)}</span> · ` : "No key stored · "}${c.synced ? "Last sync " + new Date(c.synced).toLocaleString() : "Never synced"}</div></div><div class="row nowrap"><button class="btn small" data-cn="edit" data-id="${c.id}">Edit</button><button class="btn small" data-cn="synced" data-id="${c.id}">Mark synced</button><button class="btn small danger" data-cn="del" data-id="${c.id}">Remove</button></div></div>`).join("")}
      <p class="muted small">Only a masked preview is kept here. Full secrets belong on your server (environment variables) and are never shown. The app key manager (${n} keys) holds keys you create for your own apps.</p></div>
    <div class="card"><h3>Vault MCP server</h3>
      <p class="small">Agents connect to <span class="mono">server/vault-mcp.js</span>, which talks to your vault service with a role token. Each role sees only its own tools.</p>
      ${Object.entries(ROLES).map(([r, d]) => `<div class="li"><div class="row between"><div><b>${r}</b> <span class="muted small">${esc(d)}</span><div class="small muted">${TOOLS.filter(t => t.roles.includes(r)).map(t => t.name.replace("vault_", "")).join(", ")}</div></div><button class="btn small" data-cn="cfg" data-id="${r}">Copy config</button></div></div>`).join("")}
      <p class="muted small">No tool can approve, cancel, unfreeze, change limits, add recipients or credit money. Tokens are set on the service with <span class="mono">AGENT_TOKENS</span>. The Live service tab shows which roles have tokens.</p></div>
    <div class="card"><h3>All ${TOOLS.length} tools</h3>${TOOLS.map(t => `<div class="li small"><b class="mono">${t.name}</b> <span class="muted">${esc(t.roles.join(", "))}</span><div>${esc(t.about)}</div></div>`).join("")}</div>`;
  }

  async function act(a, id) {
    const l = list();
    if (a === "cfg") { U.copy(cfg(id)); U.toast("Config copied for the " + id + " role. Add your token."); return; }
    if (a === "del") { if (confirm("Remove this connector?")) save(l.filter(x => x.id !== id)); return; }
    if (a === "synced") { const c = l.find(x => x.id === id); c.synced = Date.now(); save(l); return; }
    const c = a === "edit" ? l.find(x => x.id === id) : { id: "c" + U.uid(), name: "", state: "Not connected", preview: "", synced: 0 };
    const v = await U.form(a === "edit" ? "Edit connector" : "Add connector", [{ key: "name", label: "Name", required: true }, { key: "state", label: "State", type: "select", options: STATE.map(s => ({ value: s, label: s })) }, { key: "key", label: "Key (only a masked preview is kept)", type: "password", hint: "Leave empty to keep the current preview. The full key is discarded." }], c, { submit: "Save" }); if (!v) return;
    c.name = v.name.trim(); c.state = v.state; if (v.key) { c.preview = maskOf(v.key.trim()); if (c.state === "Not connected") c.state = "Configured"; }
    if (a !== "edit") l.push(c); save(l);
  }
  return { tab, act, list };
})();
