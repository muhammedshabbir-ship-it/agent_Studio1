// Commodity register tab: gold, silver and energy holdings with reference codes. Records only: no prices, no money movement.
// Uses the connection held by VaultService. Agents can propose entries through MCP; only the owner confirms them here.
window.Commodities = (() => {
  "use strict";
  const V = VaultService, { esc } = V, D = () => V.S.data;
  const num = n => Number(n).toLocaleString(undefined, { maximumFractionDigits: 6 });
  const TAG = { CONFIRMED: "ok", PROPOSED: "warn", VOID: "" };

  function tab() {
    if (!V.url() || !V.S.secret) return `<div class="card"><h3>Commodity register</h3><p>Connect to your vault service on the <b>Live service</b> tab first. The register is kept on the service so agents can read it through MCP.</p></div>`;
    const d = D(); if (!d) return `<div class="card">Loading…</div>`;
    const rows = d.commodities || [], tot = d.commodity_totals || [], prop = rows.filter(c => c.status === "PROPOSED");
    return `<div class="card"><div class="row between"><h3>Commodity register</h3><button class="btn small primary" data-cm="add">Add entry</button></div>
      <p class="muted small">Each entry gets a reference code such as CMD-GLD-${new Date().getFullYear()}-0001. This is a record of what is held and where, with its custodian and certificate number. It holds no prices and moves no money. Entries are never deleted: a mistake is voided with a reason.</p>
      ${tot.length ? `<div class="tiles">${tot.map(t => `<div class="tile"><div class="l">${esc(t.name)}</div><div class="v">${num(t.quantity)} ${esc(t.unit)}</div><div class="s muted small">confirmed only</div></div>`).join("")}</div>` : `<p class="muted">No confirmed entries yet.</p>`}</div>
    ${prop.length ? `<div class="alert warn"><b>${prop.length} proposed by an agent</b>: not counted until you confirm.</div>` : ""}
    <div class="card"><div class="tblwrap"><table class="tbl"><thead><tr><th>Reference</th><th>Commodity</th><th class="num">Quantity</th><th>Where</th><th>Status</th><th></th></tr></thead><tbody>
      ${rows.map(c => `<tr class="${c.status === "VOID" ? "struck" : ""}"><td class="mono">${esc(c.ref)}</td><td>${esc(c.name)}</td><td class="num">${num(c.quantity)} ${esc(c.unit)}</td>
        <td>${esc(c.location || "–")}<div class="muted small">${esc(c.custodian || "")}${c.external_ref ? " · " + esc(c.external_ref) : ""}</div></td>
        <td><span class="tag ${TAG[c.status] || ""}">${c.status}</span><div class="muted small">${esc(c.proposed_by)}</div>${c.voided_reason ? `<div class="muted small">${esc(c.voided_reason)}</div>` : ""}</td>
        <td>${c.status === "PROPOSED" ? `<button class="btn small" data-cm="confirm" data-id="${c.ref}">Confirm</button> ` : ""}${c.status !== "VOID" ? `<button class="btn small" data-cm="void" data-id="${c.ref}">Void</button>` : ""}</td></tr>`).join("") || `<tr><td colspan="6" class="muted">Nothing recorded yet.</td></tr>`}
    </tbody></table></div></div>
    <p class="muted small">Agents with the treasury role can propose entries and read the register through the MCP tools <span class="mono">commodity_list_register</span>, <span class="mono">commodity_get_by_reference</span> and <span class="mono">commodity_propose_entry</span>. They cannot confirm or void.</p>`;
  }

  async function act(a, id) {
    try {
      if (a === "add") {
        const kinds = d => Object.entries(D().commodity_kinds || {}).map(([k, v]) => ({ value: k, label: `${v.name} (${v.units.join(", ")})` }));
        const v = await U.form("Add a register entry", [{ key: "kind", label: "Commodity", type: "select", options: kinds(), required: true }, { key: "quantity", label: "Quantity", type: "number", step: "any", required: true }, { key: "unit", label: "Unit (t, kg, ozt, bbl, MMBtu, MWh)", required: true }, { key: "location", label: "Where it is held" }, { key: "custodian", label: "Custodian" }, { key: "external_ref", label: "Certificate or receipt number" }, { key: "note", label: "Note" }], { unit: "t" }, { submit: "Add" });
        if (!v) return; if (await V.write("POST", "/admin/commodities", { ...v, quantity: +v.quantity })) U.toast("Recorded."); await V.refresh(); return;
      }
      if (a === "confirm") { if (await V.write("POST", `/admin/commodities/${id}/confirm`, {})) U.toast("Confirmed."); await V.refresh(); return; }
      if (a === "void") { const v = await U.form("Void " + id, [{ key: "reason", label: "Reason (kept in the record)", required: true }], {}, { submit: "Void" }); if (!v) return; if (await V.write("POST", `/admin/commodities/${id}/void`, v)) U.toast("Voided."); await V.refresh(); }
    } catch (e) { U.toast(e.message || String(e)); }
  }
  return { tab, act };
})();
