// Chat with any agent role: natural-language AI + manual slash commands + safe AI command proposal cards.
(() => {
  "use strict";
  const { $, esc } = U;
  let chat = null, abort = null;

  function options() {
    return Core.systems().map(s => {
      const byG = {};
      s.agents.forEach(a => (byG[a.group] = byG[a.group] || []).push(a));
      return Object.entries(byG).map(([gid, list]) => {
        const g = Core.group(gid);
        return `<optgroup label="${esc((g ? g.icon + " " + g.name : gid))}">${list.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join("")}</optgroup>`;
      }).join("");
    }).join("");
  }
  function newChat(agentId) { chat = { id: U.uid(), type: "chat", title: "New chat", agentId, messages: [], ts: Date.now() }; paint(); }

  function updateGuardPill() {
    const el = $("#chatGuard");
    if (!el || !window.CommandBot) return;
    const gs = CommandBot.guardStatus();
    el.className = `guardpill ${gs.level}`;
    el.textContent = gs.frozen ? "🛑 FROZEN" : `🛡 ${gs.label}`;
    el.title = `Manual safeguards: ${gs.mode}${gs.commsEnabled ? "" : " · agent comms OFF"}. Click to open Security.`;
  }

  function proposalCards(msgIdx, proposals) {
    if (!proposals || !proposals.length) return "";
    const s = CommandBot.safeguards();
    return proposals.map((p, pi) => {
      const info = CommandBot.classify(p.cmd) || { risk: "low" };
      const st = p.status || "pending";
      const cls = st === "done" ? "ok" : st === "rejected" || st === "blocked" ? "bad" : info.risk === "high" ? "warn" : "";
      return `<div class="cmdcard ${cls}" data-mi="${msgIdx}" data-pi="${pi}">
        <div class="row between"><span class="small"><b>Proposed command</b> <span class="tag ${info.risk === "high" ? "bad" : ""}">${esc(info.risk)} risk</span></span>
          <span class="tag">${esc(st === "pending" ? (s.allowAiProposals ? "awaiting approval" : "disabled") : st)}</span></div>
        <input class="cmdedit mono" type="text" value="${esc(p.cmd)}" ${st !== "pending" ? "disabled" : ""} aria-label="Command text">
        ${st === "pending" ? `<div class="row end"><button type="button" class="btn small" data-cmdact="reject">Reject</button><button type="button" class="btn small primary" data-cmdact="exec" ${!s.allowAiProposals ? "disabled" : ""}>Execute</button></div>` : ""}
      </div>`;
    }).join("");
  }

  function paint() {
    const box = $("#chatMessages"), a = chat && Core.agent(chat.agentId);
    updateGuardPill();
    if (!chat || !chat.messages.length) {
      box.innerHTML = `<div class="empty"><b>${esc(a ? a.name : "No agent")}</b>${esc(a ? a.role : "Add an agent in the Agents tab.")}<br><br>Talk naturally, or type <code>/help</code> to run manual role, task, agent-to-agent, and safeguard commands offline.</div>`;
      return;
    }
    box.innerHTML = chat.messages.map((m, i) => {
      if (m.role === "system") return `<div class="msg system">${U.md(m.content)}</div>`;
      const body = m.proposals && m.proposals.length ? CommandBot.stripProposals(m.content) : m.content;
      return `<div class="msg ${m.role}">${body ? U.md(body) : ""}${m.proposals ? proposalCards(i, m.proposals) : ""}</div>`;
    }).join("");
    box.scrollTop = box.scrollHeight;
  }
  function save() {
    if (!chat || !chat.messages.length) return;
    chat.title = (chat.messages.find(m => m.role === "user") || { content: "Chat" }).content.slice(0, 60);
    chat.provider = Core.settings().provider; chat.model = Core.modelName(); chat.updated = Date.now();
    Store.saveItem(U.clone(chat));
  }
  const grow = () => { const t = $("#chatInput"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 140) + "px"; };
  const busy = b => { $("#chatSend").hidden = b; $("#chatStop").hidden = !b; };

  async function runSlash(line, source = "manual") {
    const a = chat && Core.agent(chat.agentId);
    busy(true);
    try {
      const res = await CommandBot.execute(line, { agent: a, source });
      if (res.switchAgentId && Core.agent(res.switchAgentId)) {
        chat.agentId = res.switchAgentId;
        $("#chatAgent").value = res.switchAgentId;
      }
      chat.messages.push({ role: "system", content: res.text });
      paint(); save();
      return res;
    } finally { busy(false); }
  }

  async function send() {
    const input = $("#chatInput"), text = input.value.trim();
    if (!text || abort) return;
    const a = chat && Core.agent(chat.agentId);
    if (!a) return U.toast("Pick an agent first.");

    // Direct manual slash command (works offline / without an AI API key)
    if (text.startsWith("/")) {
      chat.messages.push({ role: "user", content: text });
      input.value = ""; grow(); paint();
      await runSlash(text, "manual");
      return;
    }

    const pre = Engine.preflight();
    if (!pre.ok) { U.toast(pre.reason + " (Tip: /help commands work offline.)"); if (pre.goto) App.go(pre.goto); return; }
    chat.messages.push({ role: "user", content: text });
    input.value = ""; grow(); paint();
    const box = $("#chatMessages");
    const bubble = document.createElement("div"); bubble.className = "msg assistant"; bubble.textContent = "…"; box.appendChild(bubble); box.scrollTop = box.scrollHeight;
    abort = new AbortController(); busy(true);
    let acc = "";
    try {
      const llmMsgs = chat.messages.filter(m => m.role === "user" || m.role === "assistant").map(m => ({ role: m.role, content: m.content }));
      const out = await Engine.call(a, llmMsgs, {
        signal: abort.signal,
        query: text,
        extra: window.CommandBot ? CommandBot.promptHint(a) : "",
        onToken: (t, all) => { acc = all; bubble.innerHTML = U.md(all); box.scrollTop = box.scrollHeight; }
      });
      const finalTxt = out || acc;
      if (finalTxt) {
        const props = window.CommandBot ? CommandBot.extractProposals(finalTxt).map(cmd => ({ cmd, status: "pending" })) : [];
        chat.messages.push({ role: "assistant", content: finalTxt, ...(props.length ? { proposals: props } : {}) });
      }
      if (!finalTxt) bubble.remove();
      paint();
    } catch (e) {
      if (acc) chat.messages.push({ role: "assistant", content: acc });
      if (e.name !== "AbortError") { bubble.className = "msg error"; bubble.textContent = "⚠ " + e.message; }
    } finally { abort = null; busy(false); save(); }
  }

  async function quickFill(kind) {
    const inp = $("#chatInput");
    if (kind === "help") { inp.value = "/help"; await send(); return; }
    if (kind === "role") { inp.value = "/role"; await send(); return; }
    if (kind === "tasks") { inp.value = "/tasks"; await send(); return; }
    if (kind === "safe") { inp.value = "/safe"; await send(); return; }
    if (kind === "ask") {
      inp.value = "/ask ";
      inp.focus(); grow();
      U.toast("Type: /ask <agent-id> <message>  (try /agents for IDs)");
      return;
    }
    if (kind === "taskadd") {
      inp.value = "/task add Title | medium | security-chief | Details";
      inp.focus(); grow();
      return;
    }
    if (kind === "security") App.go("security");
  }

  App.register({
    id: "chat", title: "Chat", icon: "💬",
    mount(el) {
      el.classList.add("chatview");
      el.innerHTML = `
        <div class="toolbar">
          <select id="chatAgent" aria-label="Agent"></select>
          <button id="chatGuard" type="button" class="guardpill info" title="Manual security safeguards"></button>
          <button id="chatNew" class="btn">New chat</button>
          <button id="chatRemember" class="btn" title="Save durable facts from this chat to memory">Remember</button>
        </div>
        <div id="chatMessages" class="messages"></div>
        <div class="qchips">
          <button type="button" class="qchip" data-q="help">/help</button>
          <button type="button" class="qchip" data-q="role">/role</button>
          <button type="button" class="qchip" data-q="tasks">/tasks</button>
          <button type="button" class="qchip" data-q="taskadd">+ /task add</button>
          <button type="button" class="qchip" data-q="ask">/ask agent</button>
          <button type="button" class="qchip" data-q="safe">/safe</button>
          <button type="button" class="qchip" data-q="security">Safeguards ↗</button>
        </div>
        <form id="chatForm" class="composer">
          <textarea id="chatInput" rows="1" placeholder="Talk to the agent or type /help, /task add …, /ask <agent> …, /safe …"></textarea>
          <button id="chatSend" class="btn primary" type="submit">Send</button><button id="chatStop" class="btn danger" type="button" hidden>Stop</button>
        </form>`;
      $("#chatAgent").innerHTML = options();
      newChat(Core.conductor().id); $("#chatAgent").value = chat.agentId;
      $("#chatForm").addEventListener("submit", e => { e.preventDefault(); send(); });
      $("#chatInput").addEventListener("input", grow);
      $("#chatInput").addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
      $("#chatStop").addEventListener("click", () => abort && abort.abort());
      $("#chatNew").addEventListener("click", () => newChat($("#chatAgent").value));
      $("#chatAgent").addEventListener("change", () => newChat($("#chatAgent").value));
      $("#chatGuard").addEventListener("click", () => App.go("security"));
      el.addEventListener("click", async e => {
        const qc = e.target.closest("[data-q]");
        if (qc) { await quickFill(qc.dataset.q); return; }
        const btn = e.target.closest("[data-cmdact]");
        if (!btn) return;
        const card = btn.closest(".cmdcard");
        const mi = Number(card.dataset.mi), pi = Number(card.dataset.pi);
        const msg = chat && chat.messages[mi], prop = msg && msg.proposals && msg.proposals[pi];
        if (!prop || prop.status !== "pending") return;
        const edited = card.querySelector(".cmdedit").value.trim();
        prop.cmd = edited;
        if (btn.dataset.cmdact === "reject") {
          prop.status = "rejected";
          Core.Audit.log("safeguard", `Rejected AI-proposed command: ${edited}`);
          paint(); save();
          return;
        }
        const res = await runSlash(edited, "ai-proposal");
        prop.status = res.blocked ? "blocked" : res.cancelled ? "pending" : res.ok ? "done" : "failed";
        paint(); save();
      });
      $("#chatRemember").addEventListener("click", async () => {
        if (!chat || !chat.messages.length) return U.toast("Nothing to remember yet.");
        const pre = Engine.preflight(); if (!pre.ok) return U.toast(pre.reason);
        U.toast("Extracting memories…");
        try { const n = await Engine.extractMemories(chat.messages.map(m => `${m.role}: ${m.content}`).join("\n")); U.toast(n ? `${n} memories saved.` : "Nothing new to remember."); } catch (e) { U.toast("Could not extract: " + e.message); }
      });
      Core.on(t => {
        if (t === "systems") { const v = $("#chatAgent").value; $("#chatAgent").innerHTML = options(); if (Core.agent(v)) $("#chatAgent").value = v; }
        if (t === "safeguards") updateGuardPill();
      });
    },
    show(el, p) {
      if (p && p.agentId && Core.agent(p.agentId)) { $("#chatAgent").value = p.agentId; newChat(p.agentId); }
      if (p && p.chat) { chat = U.clone(p.chat); if (!Core.agent(chat.agentId)) chat.agentId = Core.conductor().id; $("#chatAgent").value = chat.agentId; paint(); }
      updateGuardPill();
    }
  });
})();
