// CommandBot: manual slash commands, AI command proposals, agent-to-agent dispatch, and manual security safeguards.
// Works offline / without an AI API key for all manual slash commands.
// AI responses may ONLY propose commands inside ```cmd blocks; nothing is ever auto-executed.
window.CommandBot = (() => {
  "use strict";
  const { esc } = U;
  const K_SAFE = "bot.safeguards";
  const K_COMMS = "bot.commsLog";
  const K_TASKS = "tasks";
  const VALID_STATUS = ["todo", "doing", "blocked", "done"];
  const VALID_PRIO = ["low", "medium", "high"];
  const SECRET_RE = /(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{20,}|(api[_ -]?key|secret|password|passphrase|private[_ -]?key)\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{8,})/i;

  const DEFAULTS = {
    frozen: false,
    confirmMode: "confirm", // confirm | strict | off
    commsEnabled: true,
    allowAiProposals: true,
    maxCommsPerHour: 20,
    confirmPhrase: "CONFIRM",
    requirePinForHigh: false,
    blockedAgents: [],
    blockedTerms: [],
    secretGuard: true
  };

  function safeguards() {
    const saved = Store.get(K_SAFE, {}) || {};
    return {
      ...DEFAULTS,
      ...saved,
      blockedAgents: Array.isArray(saved.blockedAgents) ? saved.blockedAgents : [],
      blockedTerms: Array.isArray(saved.blockedTerms) ? saved.blockedTerms : [],
      maxCommsPerHour: Math.max(0, parseInt(saved.maxCommsPerHour ?? DEFAULTS.maxCommsPerHour, 10) || 0),
      confirmPhrase: String(saved.confirmPhrase || DEFAULTS.confirmPhrase).trim() || DEFAULTS.confirmPhrase
    };
  }
  function saveSafeguards(patch) {
    const next = { ...safeguards(), ...patch };
    if (next.blockedAgents) next.blockedAgents = [...new Set(next.blockedAgents.map(x => U.slug(x)).filter(Boolean))];
    if (next.blockedTerms) next.blockedTerms = [...new Set(next.blockedTerms.map(x => String(x).trim()).filter(Boolean))];
    if (!["confirm", "strict", "off"].includes(next.confirmMode)) next.confirmMode = "confirm";
    next.maxCommsPerHour = Math.max(0, parseInt(next.maxCommsPerHour, 10) || 0);
    next.confirmPhrase = String(next.confirmPhrase || "CONFIRM").trim() || "CONFIRM";
    Store.set(K_SAFE, next);
    Core.emit("safeguards");
    return next;
  }
  function resetSafeguards() {
    Store.set(K_SAFE, { ...DEFAULTS });
    Core.Audit.log("safeguard", "Reset command & agent safeguards to defaults");
    Core.emit("safeguards");
    return safeguards();
  }

  function guardStatus() {
    const s = safeguards();
    if (s.frozen) return { label: "FROZEN", level: "fail", frozen: true, mode: s.confirmMode, commsEnabled: s.commsEnabled };
    if (s.confirmMode === "strict") return { label: "Guard: strict", level: "ok", frozen: false, mode: s.confirmMode, commsEnabled: s.commsEnabled };
    if (s.confirmMode === "confirm") return { label: "Guard: confirm", level: "info", frozen: false, mode: s.confirmMode, commsEnabled: s.commsEnabled };
    return { label: "Guard: off", level: "warn", frozen: false, mode: s.confirmMode, commsEnabled: s.commsEnabled };
  }

  // ---------- comms rate limit ----------
  function commsWindow() {
    const cut = Date.now() - 3600000;
    return (Store.get(K_COMMS, []) || []).filter(ts => ts >= cut);
  }
  function recordComms() {
    const list = commsWindow();
    list.push(Date.now());
    Store.set(K_COMMS, list);
  }

  // ---------- content guard ----------
  function checkContent(text) {
    const s = safeguards(), str = String(text || "");
    if (!str) return { ok: true };
    if (s.secretGuard && SECRET_RE.test(str)) {
      return { ok: false, code: "SECRET_BLOCKED", reason: "Blocked by secret guard: the text looks like an API key, token, password, or private key." };
    }
    const low = str.toLowerCase();
    for (const term of s.blockedTerms) {
      if (term && low.includes(term.toLowerCase())) {
        return { ok: false, code: "TERM_BLOCKED", reason: `Blocked by manual term filter: "${term}".` };
      }
    }
    return { ok: true };
  }

  // ---------- lookups ----------
  const tasks = () => Store.get(K_TASKS, []) || [];
  const saveTasks = list => { Store.set(K_TASKS, list); Core.emit("tasks"); };

  function findAgent(tok) {
    const q = String(tok || "").trim().toLowerCase(), slug = U.slug(q);
    if (!q) return null;
    const all = Core.agents();
    return all.find(a => a.id.toLowerCase() === q || a.id === slug)
      || all.find(a => a.name.toLowerCase() === q || U.slug(a.name) === slug)
      || all.find(a => a.id.includes(slug) || a.name.toLowerCase().includes(q))
      || null;
  }
  function findGroup(tok) {
    const q = String(tok || "").trim().toLowerCase(), slug = U.slug(q);
    if (!q) return null;
    const all = Core.groups();
    return all.find(g => g.id.toLowerCase() === q || g.id === slug)
      || all.find(g => g.name.toLowerCase() === q || U.slug(g.name) === slug)
      || all.find(g => g.id.includes(slug) || g.name.toLowerCase().includes(q))
      || null;
  }
  function findTask(tok) {
    const q = String(tok || "").trim().toLowerCase();
    if (!q) return null;
    const all = tasks();
    return all.find(t => t.id.toLowerCase() === q)
      || all.find(t => t.title.toLowerCase() === q)
      || all.find(t => t.id.toLowerCase().startsWith(q) || t.title.toLowerCase().includes(q))
      || null;
  }
  function assigneeLabel(t) {
    if (!t.assignee) return "Unassigned";
    const x = t.assignee.type === "group" ? Core.group(t.assignee.id) : Core.agent(t.assignee.id);
    return x ? `${t.assignee.type === "group" ? "Team" : "Agent"} · ${x.name}` : "(removed)";
  }

  // ---------- parsing & risk classification ----------
  function parseCmd(raw) {
    const line = String(raw || "").trim();
    if (!line.startsWith("/")) return null;
    const m = line.match(/^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
    if (!m) return null;
    return { raw: line, cmd: m[1].toLowerCase(), rest: (m[2] || "").trim() };
  }

  function classify(raw) {
    const p = parseCmd(raw);
    if (!p) return null;
    const sub = (p.rest.split(/\s+/)[0] || "").toLowerCase();
    if (["help", "agents", "comms", "audit", "security"].includes(p.cmd)) return { ...p, risk: "low", isMutating: false, isComms: false };
    if (p.cmd === "role" && (!sub || sub === "show" || sub === "info")) return { ...p, risk: "low", isMutating: false, isComms: false };
    if (p.cmd === "tasks" || (p.cmd === "task" && (!sub || sub === "list"))) return { ...p, risk: "low", isMutating: false, isComms: false };
    if (p.cmd === "safe" && (!sub || sub === "status")) return { ...p, risk: "low", isMutating: false, isComms: false };
    if (["ask", "tell", "handoff"].includes(p.cmd)) return { ...p, risk: p.cmd === "tell" ? "medium" : "high", isMutating: true, isComms: true };
    if (p.cmd === "team") return { ...p, risk: "high", isMutating: true, isComms: true };
    if (p.cmd === "role" && sub === "set") return { ...p, risk: "low", isMutating: false, isComms: false };
    if (p.cmd === "role" && ["edit", "create"].includes(sub)) return { ...p, risk: "high", isMutating: true, isComms: false };
    if (p.cmd === "task" && ["run", "delete", "del", "rm"].includes(sub)) return { ...p, risk: "high", isMutating: true, isComms: false };
    if (p.cmd === "task" && ["add", "assign", "status", "mv", "move"].includes(sub)) return { ...p, risk: "medium", isMutating: true, isComms: false };
    if (p.cmd === "remember") return { ...p, risk: "medium", isMutating: true, isComms: false };
    if (p.cmd === "safe") return { ...p, risk: sub === "freeze" ? "low" : "high", isMutating: true, isComms: false };
    return { ...p, risk: "low", isMutating: false, isComms: false };
  }

  function extractProposals(text) {
    const out = [];
    const re = /```cmd\s*\n([\s\S]*?)```/gi;
    let m;
    while ((m = re.exec(String(text || "")))) {
      for (const line of m[1].split(/\r?\n/)) {
        const clean = line.trim();
        if (clean.startsWith("/") && classify(clean)) out.push(clean);
      }
    }
    return [...new Set(out)].slice(0, 8);
  }

  function stripProposals(text) {
    return String(text || "").replace(/```cmd\s*\n[\s\S]*?```/gi, "").trim();
  }

  // ---------- manual confirmation gate ----------
  async function approve(info, summary, opts = {}) {
    const s = safeguards();
    if (!info.isMutating) return true;
    // Always allow immediate emergency freeze
    if (info.cmd === "safe" && /^freeze$/i.test(info.rest)) return true;

    const needPin = s.requirePinForHigh && info.risk === "high" && window.Lock && Lock.enabled();
    const needPhrase = s.confirmMode === "strict" && (info.risk === "high" || info.isComms);
    const needDialog = !opts.skipConfirm && (
      needPin ||
      needPhrase ||
      s.confirmMode === "strict" ||
      (s.confirmMode === "confirm" && (info.risk === "high" || info.isComms || /^task\s+(delete|del|rm|run)/i.test(info.raw.slice(1)) || /^role\s+(edit|create)/i.test(info.raw.slice(1))))
    );
    if (!needDialog) return true;

    if (!needPhrase && !needPin) {
      return confirm(`${summary}\n\nCommand:\n${info.raw}\n\nExecute this command?`);
    }

    const fields = [];
    if (needPhrase) fields.push({ key: "phrase", label: `Type ${s.confirmPhrase} to approve`, required: true, placeholder: s.confirmPhrase });
    if (needPin) fields.push({ key: "pin", label: "App Lock PIN", type: "password", required: true });
    const v = await U.form("Security safeguard approval", fields, {}, {
      intro: `${summary}\nCommand: ${info.raw}`,
      submit: "Approve & execute"
    });
    if (!v) return false;
    if (needPhrase && v.phrase !== s.confirmPhrase) {
      U.toast(`Confirmation phrase did not match "${s.confirmPhrase}".`, 5000);
      Core.Audit.log("safeguard", `Rejected command (wrong phrase): ${info.raw}`);
      return false;
    }
    if (needPin && !(await Lock.verify(v.pin))) {
      U.toast("Wrong App Lock PIN. Command blocked.", 5000);
      Core.Audit.log("safeguard", `Rejected command (wrong PIN): ${info.raw}`);
      return false;
    }
    return true;
  }

  function helpText() {
    return [
      "**Manual Command Reference** (works offline & with AI)",
      "",
      "**Roles & Agents**",
      "- `/role` — show active agent role & team",
      "- `/role set <agent>` — switch chatbot to another agent role",
      "- `/role edit <new role description>` — update active agent role",
      "- `/role create <name> | <role> | <team>` — create a new agent role",
      "- `/agents [filter]` — list agents",
      "",
      "**Tasks**",
      "- `/tasks [todo|doing|blocked|done]` — list tasks",
      "- `/task add <title> | [low|medium|high] | [agent/team] | [details]` — create task",
      "- `/task assign <task> -> <agent/team>` — assign task",
      "- `/task status <task> <todo|doing|blocked|done>` — move task",
      "- `/task run <task>` — run task with assigned agent/team",
      "- `/task delete <task>` — delete task",
      "",
      "**Manual Agent-to-Agent Comms**",
      "- `/ask <agent> <message>` — send on Comms bus and wait for reply",
      "- `/tell <agent> <message>` — send envelope only (no auto reply)",
      "- `/handoff <agent> <context>` — hand off context & switch active agent",
      "- `/team <team> <task>` — manually run a team",
      "- `/comms [limit]` — show recent agent messages",
      "",
      "**Security Safeguards (Manual Input)**",
      "- `/safe` or `/security` — show safeguard status",
      "- `/safe freeze` / `/safe unfreeze` — emergency kill switch",
      "- `/safe mode <confirm|strict|off>` — confirmation safeguard mode",
      "- `/safe comms <on|off>` — allow or block agent-to-agent commands",
      "- `/safe block <agent>` / `/safe unblock <agent>` — agent blocklist",
      "- `/safe limit <num>` — max agent-to-agent commands per hour",
      "- `/safe reset` — restore default safeguards",
      "- `/audit [limit]` — show recent audit events",
      "- `/remember <fact>` — save a fact to long-term memory"
    ].join("\n");
  }

  function safeSummary() {
    const s = safeguards(), used = commsWindow().length;
    return [
      "**Command & Agent Security Safeguards**",
      `- Kill switch: **${s.frozen ? "FROZEN (all commands paused)" : "active"}**`,
      `- Confirmation mode: **${s.confirmMode}** (phrase: \`${s.confirmPhrase}\`)`,
      `- Manual agent-to-agent comms: **${s.commsEnabled ? "allowed" : "blocked"}** (${used}/${s.maxCommsPerHour || "unlimited"} this hour)`,
      `- AI command proposals: **${s.allowAiProposals ? "manual approve cards" : "disabled"}**`,
      `- Secret guard: **${s.secretGuard ? "on" : "off"}**`,
      `- Require PIN for high-risk: **${s.requirePinForHigh ? (window.Lock && Lock.enabled() ? "on" : "on (set App Lock PIN in Security)") : "off"}**`,
      `- Blocked agents: ${s.blockedAgents.length ? s.blockedAgents.map(x => `\`${x}\``).join(", ") : "none"}`,
      `- Blocked terms: ${s.blockedTerms.length ? s.blockedTerms.map(x => `\`${x}\``).join(", ") : "none"}`
    ].join("\n");
  }

  // ---------- main executor ----------
  async function execute(rawLine, ctx = {}) {
    const info = classify(rawLine);
    if (!info) return { ok: false, text: "Commands must start with `/` (try `/help`)." };

    const s = safeguards();
    const activeAgent = ctx.agent || Core.conductor();
    const source = ctx.source || "manual";

    // Allow viewing status / unfreezing / help even when frozen
    const isFreezeBypass = info.cmd === "help" || info.cmd === "security" || info.cmd === "audit"
      || (info.cmd === "safe" && (!info.rest || /^(status|unfreeze|freeze)$/i.test(info.rest)));

    if (s.frozen && !isFreezeBypass) {
      Core.Audit.log("safeguard", `Blocked (${source}) while FROZEN: ${info.raw}`);
      return { ok: false, blocked: true, text: "🛑 **Safeguard active: FROZEN.** All commands and agent-to-agent actions are paused. Run `/safe unfreeze` or unfreeze in **Security** first." };
    }

    // Content guard on mutating commands (except safe config edits)
    if (info.isMutating && info.cmd !== "safe") {
      const cc = checkContent(info.rest);
      if (!cc.ok) {
        Core.Audit.log("safeguard", `${cc.code} (${source}): ${info.cmd}`);
        return { ok: false, blocked: true, text: `🛡 **${cc.reason}**` };
      }
    }

    // Comms toggle + hourly rate limit
    if (info.isComms) {
      if (!s.commsEnabled) {
        Core.Audit.log("safeguard", `Blocked comms (${source}): ${info.raw}`);
        return { ok: false, blocked: true, text: "🛡 **Agent-to-agent commands are turned off.** Enable them with `/safe comms on` or in **Security**." };
      }
      const used = commsWindow().length;
      if (s.maxCommsPerHour > 0 && used >= s.maxCommsPerHour) {
        Core.Audit.log("safeguard", `Rate limit hit (${used}/${s.maxCommsPerHour}): ${info.raw}`);
        return { ok: false, blocked: true, text: `🛡 **Hourly limit reached** (${used}/${s.maxCommsPerHour} agent-to-agent commands this hour). Raise the limit in **Security** or with \`/safe limit <number>\`.` };
      }
    }

    // -------- read-only / help --------
    if (info.cmd === "help") return { ok: true, text: helpText() };
    if (info.cmd === "security") return { ok: true, text: safeSummary() };

    if (info.cmd === "audit") {
      const n = Math.min(50, Math.max(1, parseInt(info.rest, 10) || 12));
      const rows = Core.Audit.list().slice(0, n);
      return { ok: true, text: rows.length ? `**Recent audit log (${rows.length})**\n` + rows.map(a => `- \`${a.type}\` ${a.detail} _(${U.ago(a.ts)})_`).join("\n") : "Audit log is empty." };
    }

    if (info.cmd === "agents") {
      const q = info.rest.toLowerCase();
      const list = Core.agents().filter(a => !q || (a.id + " " + a.name + " " + a.role + " " + a.group).toLowerCase().includes(q));
      if (!list.length) return { ok: true, text: `No agents match "${info.rest}".` };
      const shown = list.slice(0, 30);
      return { ok: true, text: `**Agents (${list.length})**\n` + shown.map(a => `- \`${a.id}\` **${a.name}** (${a.group}${a.enabled === false ? ", disabled" : ""}${s.blockedAgents.includes(a.id) ? ", BLOCKED" : ""}) — ${a.role || "no role"}`).join("\n") + (list.length > 30 ? `\n\n_Showing first 30. Filter with \`/agents <keyword>\`._` : "") };
    }

    if (info.cmd === "comms") {
      const n = Math.min(40, Math.max(1, parseInt(info.rest, 10) || 10));
      const list = Core.Bus.list().slice(0, n);
      return { ok: true, text: list.length ? `**Recent Comms (${list.length})**\n` + list.map(m => `- \`${m.type}\` **${(m.from && m.from.name) || "?"}** → **${(m.to && (m.to.name || m.to.group)) || "?"}** _(${U.ago(m.ts)})_: ${U.trim(m.body, 140)}`).join("\n") : "No agent messages yet." };
    }

    // -------- /safe --------
    if (info.cmd === "safe") {
      const parts = info.rest.split(/\s+/).filter(Boolean);
      const sub = (parts[0] || "status").toLowerCase();
      const arg = parts.slice(1).join(" ").trim();
      if (sub === "status") return { ok: true, text: safeSummary() };
      if (sub === "freeze") {
        saveSafeguards({ frozen: true });
        Core.Audit.log("safeguard", "Emergency FREEZE activated");
        return { ok: true, text: "🛑 **Emergency freeze ON.** All commands and agent-to-agent communications are paused." };
      }
      if (sub === "unfreeze") {
        if (!(await approve(info, "Unfreeze all command & agent safeguards"))) return { ok: false, cancelled: true, text: "Cancelled — safeguards remain frozen." };
        saveSafeguards({ frozen: false });
        Core.Audit.log("safeguard", "Safeguards UNFROZEN");
        return { ok: true, text: "✅ **Safeguards unfrozen.** Manual commands are active again." };
      }
      if (sub === "mode") {
        const m = arg.toLowerCase();
        if (!["confirm", "strict", "off"].includes(m)) return { ok: false, text: "Usage: `/safe mode confirm | strict | off`" };
        if (!(await approve(info, `Change confirmation mode to "${m}"`))) return { ok: false, cancelled: true, text: "Cancelled." };
        saveSafeguards({ confirmMode: m });
        Core.Audit.log("safeguard", `Confirmation mode set to ${m}`);
        return { ok: true, text: `🛡 Confirmation mode set to **${m}**.` };
      }
      if (sub === "comms") {
        const on = /^(on|true|enable|allow|1)$/i.test(arg), off = /^(off|false|disable|block|0)$/i.test(arg);
        if (!on && !off) return { ok: false, text: "Usage: `/safe comms on | off`" };
        if (!(await approve(info, `${on ? "Enable" : "Disable"} manual agent-to-agent comms`))) return { ok: false, cancelled: true, text: "Cancelled." };
        saveSafeguards({ commsEnabled: on });
        Core.Audit.log("safeguard", `Agent-to-agent comms set to ${on ? "on" : "off"}`);
        return { ok: true, text: `🛡 Manual agent-to-agent comms are now **${on ? "allowed" : "blocked"}**.` };
      }
      if (sub === "block" || sub === "unblock") {
        const a = findAgent(arg);
        const aid = a ? a.id : U.slug(arg);
        if (!aid) return { ok: false, text: `Usage: \`/safe ${sub} <agent-id>\`` };
        if (!(await approve(info, `${sub === "block" ? "Block" : "Unblock"} agent ${aid}`))) return { ok: false, cancelled: true, text: "Cancelled." };
        const next = sub === "block" ? [...s.blockedAgents, aid] : s.blockedAgents.filter(x => x !== aid);
        saveSafeguards({ blockedAgents: next });
        Core.Audit.log("safeguard", `${sub === "block" ? "Blocked" : "Unblocked"} agent ${aid}`);
        return { ok: true, text: `🛡 Agent \`${aid}\` is now **${sub === "block" ? "blocked" : "unblocked"}**.` };
      }
      if (sub === "limit") {
        const n = parseInt(arg, 10);
        if (isNaN(n) || n < 0) return { ok: false, text: "Usage: `/safe limit <number>` (0 = unlimited)" };
        if (!(await approve(info, `Set max agent-to-agent commands/hour to ${n}`))) return { ok: false, cancelled: true, text: "Cancelled." };
        saveSafeguards({ maxCommsPerHour: n });
        Core.Audit.log("safeguard", `Set hourly comms limit to ${n}`);
        return { ok: true, text: `🛡 Hourly agent-to-agent limit set to **${n === 0 ? "unlimited" : n}**.` };
      }
      if (sub === "reset") {
        if (!(await approve(info, "Reset all command safeguards to defaults"))) return { ok: false, cancelled: true, text: "Cancelled." };
        resetSafeguards();
        return { ok: true, text: "✅ Safeguards reset to defaults.\n\n" + safeSummary() };
      }
      return { ok: false, text: "Unknown `/safe` option. Try `/safe`, `/safe freeze`, `/safe unfreeze`, `/safe mode`, `/safe comms`, `/safe block`, `/safe unblock`, `/safe limit`, `/safe reset`." };
    }

    // -------- /role --------
    if (info.cmd === "role") {
      const m = info.rest.match(/^([a-z]+)(?:\s+([\s\S]*))?$/i);
      const sub = m ? m[1].toLowerCase() : "show";
      const arg = m ? (m[2] || "").trim() : "";

      if (sub === "show" || sub === "info") {
        const g = Core.groupOf(activeAgent);
        return { ok: true, text: `**Active Agent Role**\n- Name: **${activeAgent.name}** (\`${activeAgent.id}\`)\n- Team: ${g ? g.name : activeAgent.group}\n- Layer: ${activeAgent.layer}\n- Status: ${activeAgent.enabled === false ? "disabled" : "enabled"}${s.blockedAgents.includes(activeAgent.id) ? " · **BLOCKED by safeguard**" : ""}\n- Role: ${activeAgent.role || "(not set)"}\n- Instructions: ${U.trim(activeAgent.prompt || "(none)", 260)}` };
      }
      if (sub === "set") {
        const target = findAgent(arg);
        if (!target) return { ok: false, text: `Agent "${arg}" not found. Try \`/agents\`.` };
        if (s.blockedAgents.includes(target.id)) return { ok: false, blocked: true, text: `🛡 Agent \`${target.id}\` is blocked by your manual safeguards.` };
        Core.Audit.log("command", `Switched chat role to ${target.name} (${target.id})`);
        return { ok: true, switchAgentId: target.id, text: `🎭 Switched active role to **${target.name}** (\`${target.id}\`) — ${target.role || "no role description"}.` };
      }
      if (sub === "edit") {
        if (!arg) return { ok: false, text: "Usage: `/role edit <new role description>`" };
        if (!(await approve(info, `Update role description for ${activeAgent.name} to: "${arg}"`))) return { ok: false, cancelled: true, text: "Cancelled." };
        activeAgent.role = arg;
        Core.saveSystems();
        Core.Audit.log("agents", `Updated role for ${activeAgent.name}: ${arg}`);
        return { ok: true, text: `✅ Updated **${activeAgent.name}** role to: ${arg}` };
      }
      if (sub === "create") {
        const parts = arg.split("|").map(x => x.trim());
        const name = parts[0], role = parts[1] || "", team = U.slug(parts[2] || "mgmt") || "mgmt";
        if (!name) return { ok: false, text: "Usage: `/role create <name> | <role> | [team-id]`" };
        if (!(await approve(info, `Create new agent role "${name}" in team "${team}"`))) return { ok: false, cancelled: true, text: "Cancelled." };
        let nid = U.slug(name) || U.uid();
        while (Core.agent(nid)) nid += "-" + Math.floor(Math.random() * 99);
        const sys = Core.systems()[0];
        const a = { id: nid, name, role, group: team, layer: "worker", manual: true, enabled: true, prompt: role ? `You are ${name}. Role: ${role}.` : "" };
        sys.agents.push(a);
        Core.saveSystems();
        Core.Audit.log("agents", `Created agent role ${name} (${nid}) via command`);
        return { ok: true, switchAgentId: nid, text: `✅ Created and switched to new role **${name}** (\`${nid}\`) in team \`${team}\`.` };
      }
      return { ok: false, text: "Usage: `/role` | `/role set <agent>` | `/role edit <description>` | `/role create <name> | <role> | [team]`" };
    }

    // -------- /tasks & /task --------
    if (info.cmd === "tasks" || (info.cmd === "task" && (!info.rest || /^list\b/i.test(info.rest)))) {
      const f = info.cmd === "tasks" ? info.rest.toLowerCase() : info.rest.replace(/^list\s*/i, "").toLowerCase();
      const list = tasks().filter(t => !f || t.status === f);
      if (!list.length) return { ok: true, text: f ? `No tasks with status "${f}".` : "No tasks yet. Create one with `/task add <title> | [priority] | [agent/team]`." };
      return { ok: true, text: `**Tasks (${list.length})**\n` + list.slice(0, 25).map(t => `- \`${t.id.slice(-6)}\` [${t.status}] **${t.title}** (${t.priority}, ${assigneeLabel(t)})`).join("\n") };
    }

    if (info.cmd === "task") {
      const m = info.rest.match(/^([a-z]+)(?:\s+([\s\S]*))?$/i);
      const sub = m ? m[1].toLowerCase() : "";
      const arg = m ? (m[2] || "").trim() : "";

      if (sub === "add" || sub === "new") {
        const parts = arg.split("|").map(x => x.trim());
        const title = parts[0];
        if (!title) return { ok: false, text: "Usage: `/task add <title> | [low|medium|high] | [agent/team] | [details]`" };
        const priority = VALID_PRIO.includes((parts[1] || "").toLowerCase()) ? parts[1].toLowerCase() : "medium";
        let assignee = null;
        if (parts[2]) {
          const g = findGroup(parts[2]), a = findAgent(parts[2]);
          if (a) assignee = { type: "agent", id: a.id };
          else if (g) assignee = { type: "group", id: g.id };
        }
        const desc = parts.slice(3).join(" | ");
        if (!(await approve(info, `Create task "${title}" (${priority})`))) return { ok: false, cancelled: true, text: "Cancelled." };
        const item = { id: U.uid(), title, desc, status: "todo", priority, assignee, due: "", created: Date.now(), updated: Date.now(), source: source === "ai-proposal" ? "ai" : "command", result: "" };
        saveTasks([item, ...tasks()]);
        Core.Audit.log("command", `Created task: ${title}`);
        return { ok: true, text: `✅ Task created: **${item.title}** (\`${item.id.slice(-6)}\`, ${item.priority}, ${assigneeLabel(item)}).` };
      }

      if (sub === "assign") {
        const [tPart, toPart] = arg.split(/\s*->\s*/);
        const t = findTask(tPart);
        if (!t || !toPart) return { ok: false, text: "Usage: `/task assign <task-id-or-title> -> <agent-or-team>`" };
        const a = findAgent(toPart), g = findGroup(toPart);
        if (!a && !g) return { ok: false, text: `Assignee "${toPart}" not found.` };
        if (a && s.blockedAgents.includes(a.id)) return { ok: false, blocked: true, text: `🛡 Agent \`${a.id}\` is blocked by safeguards.` };
        if (!(await approve(info, `Assign task "${t.title}" to ${a ? a.name : g.name}`))) return { ok: false, cancelled: true, text: "Cancelled." };
        const assignee = a ? { type: "agent", id: a.id } : { type: "group", id: g.id };
        saveTasks(tasks().map(x => x.id === t.id ? { ...x, assignee, updated: Date.now() } : x));
        Core.Audit.log("command", `Assigned task "${t.title}" to ${a ? a.id : g.id}`);
        return { ok: true, text: `✅ Assigned **${t.title}** to **${a ? a.name : g.name}**.` };
      }

      if (sub === "status" || sub === "mv" || sub === "move") {
        const sm = arg.match(/^([\s\S]+?)\s+(todo|doing|blocked|done)$/i);
        if (!sm) return { ok: false, text: "Usage: `/task status <task-id-or-title> <todo|doing|blocked|done>`" };
        const t = findTask(sm[1]), st = sm[2].toLowerCase();
        if (!t) return { ok: false, text: `Task "${sm[1]}" not found.` };
        if (!(await approve(info, `Move task "${t.title}" to ${st}`))) return { ok: false, cancelled: true, text: "Cancelled." };
        saveTasks(tasks().map(x => x.id === t.id ? { ...x, status: st, updated: Date.now() } : x));
        Core.Audit.log("command", `Moved task "${t.title}" -> ${st}`);
        return { ok: true, text: `✅ Task **${t.title}** moved to **${st}**.` };
      }

      if (sub === "delete" || sub === "del" || sub === "rm") {
        const t = findTask(arg);
        if (!t) return { ok: false, text: `Task "${arg}" not found.` };
        if (!(await approve(info, `Delete task "${t.title}"`))) return { ok: false, cancelled: true, text: "Cancelled." };
        saveTasks(tasks().filter(x => x.id !== t.id));
        Core.Audit.log("command", `Deleted task "${t.title}"`);
        return { ok: true, text: `🗑 Deleted task **${t.title}**.` };
      }

      if (sub === "run") {
        const t = findTask(arg);
        if (!t) return { ok: false, text: `Task "${arg}" not found.` };
        if (!t.assignee) return { ok: false, text: `Task "${t.title}" is unassigned. Run \`/task assign ${t.id.slice(-6)} -> <agent>\` first.` };
        if (t.assignee.type === "agent" && s.blockedAgents.includes(t.assignee.id)) {
          return { ok: false, blocked: true, text: `🛡 Agent \`${t.assignee.id}\` is blocked by safeguards.` };
        }
        const pre = Engine.preflight();
        if (!pre.ok) return { ok: false, text: `Cannot run task yet: ${pre.reason}` };
        if (!(await approve(info, `Run task "${t.title}" using ${assigneeLabel(t)}`))) return { ok: false, cancelled: true, text: "Cancelled." };
        const g = t.assignee.type === "group" ? Core.group(t.assignee.id) : null;
        const a = t.assignee.type === "agent" ? Core.agent(t.assignee.id) : null;
        if (!g && !a) return { ok: false, text: "The assignee no longer exists." };
        saveTasks(tasks().map(x => x.id === t.id ? { ...x, status: "doing", updated: Date.now() } : x));
        Core.Audit.log("command", `Started task "${t.title}" (${t.id.slice(-6)})`);
        const prompt = `Task: ${t.title}\n${t.desc || ""}\nPriority: ${t.priority}\n\nComplete this task and give the deliverable.`;
        const h = g ? Engine.runTeam(g.id, prompt) : Engine.runAgent(a, prompt);
        h.run.type = "task"; h.run.title = `Task: ${t.title}`;
        const r = await h.done;
        saveTasks(tasks().map(x => x.id === t.id ? { ...x, status: r.status === "done" ? "done" : "blocked", result: r.final || ("Failed: " + (r.error || r.status)), runId: r.id, updated: Date.now() } : x));
        return { ok: r.status === "done", text: r.status === "done" ? `✅ **Task completed: ${t.title}**\n\n${U.trim(r.final, 2000)}` : `⚠ Task stopped/failed: ${r.error || r.status}` };
      }
      return { ok: false, text: "Usage: `/task add|assign|status|run|delete` (try `/help`)" };
    }

    // -------- /ask, /tell, /handoff (manual agent-to-agent comms) --------
    if (["ask", "tell", "handoff"].includes(info.cmd)) {
      const m = info.rest.match(/^(\S+)\s+([\s\S]+)$/);
      if (!m) return { ok: false, text: `Usage: \`/${info.cmd} <agent-id-or-name> <message>\`` };
      const target = findAgent(m[1]), msg = m[2].trim();
      if (!target) return { ok: false, text: `Agent "${m[1]}" not found. Try \`/agents\`.` };
      if (s.blockedAgents.includes(target.id)) {
        Core.Audit.log("safeguard", `Blocked comms to ${target.id} (${source})`);
        return { ok: false, blocked: true, text: `🛡 **Blocked:** Agent \`${target.id}\` is on your manual blocklist.` };
      }
      if (target.enabled === false) return { ok: false, text: `Agent **${target.name}** is disabled.` };
      const label = info.cmd === "ask" ? "Send manual message & request reply" : info.cmd === "tell" ? "Post manual message (no auto reply)" : "Hand off context & switch role";
      if (!(await approve(info, `${label}: ${activeAgent.name} → ${target.name}`))) return { ok: false, cancelled: true, text: "Cancelled — nothing sent." };

      recordComms();
      const env = Core.Bus.post({
        from: Core.ref(activeAgent),
        to: Core.ref(target),
        type: info.cmd === "handoff" ? "handoff" : "request",
        subject: `Manual ${info.cmd}`,
        body: msg
      });
      Core.Audit.log("comms", `${source} /${info.cmd}: ${activeAgent.id} -> ${target.id} (${env.id})`);

      if (info.cmd === "tell") {
        return { ok: true, text: `📨 Sent to **${target.name}** on the Comms bus (\`corr ${env.corr}\`). No automatic reply triggered.` };
      }
      if (info.cmd === "handoff") {
        return { ok: true, switchAgentId: target.id, text: `🤝 Handed off to **${target.name}** (\`corr ${env.corr}\`). Active role switched to **${target.name}**.` };
      }

      // /ask -> invoke target agent and log response envelope
      const pre = Engine.preflight();
      if (!pre.ok) return { ok: false, text: `Envelope posted (\`corr ${env.corr}\`), but ${target.name} could not reply yet: ${pre.reason}` };
      try {
        const reply = await Engine.call(target, [{ role: "user", content: `Manual command message from ${activeAgent.name}:\n${msg}\n\nRespond clearly as ${target.name}.` }]);
        Core.Bus.post({ from: Core.ref(target), to: Core.ref(activeAgent), type: "response", subject: "Re: Manual ask", body: reply, corr: env.corr });
        return { ok: true, text: `📡 **${target.name}** replied _(\`corr ${env.corr}\`)_:\n\n${reply}` };
      } catch (e) {
        return { ok: false, text: `Envelope sent (\`corr ${env.corr}\`), but ${target.name} failed to reply: ${e.message}` };
      }
    }

    // -------- /team --------
    if (info.cmd === "team") {
      const m = info.rest.match(/^(\S+)\s+([\s\S]+)$/);
      if (!m) return { ok: false, text: "Usage: `/team <team-id-or-name> <task>`" };
      const g = findGroup(m[1]), task = m[2].trim();
      if (!g) return { ok: false, text: `Team "${m[1]}" not found.` };
      const pre = Engine.preflight();
      if (!pre.ok) return { ok: false, text: `Cannot run team: ${pre.reason}` };
      if (!(await approve(info, `Run team "${g.name}" with task: "${U.trim(task, 120)}"`))) return { ok: false, cancelled: true, text: "Cancelled." };
      recordComms();
      Core.Audit.log("command", `${source} /team: ${g.id}`);
      const h = Engine.runTeam(g.id, task);
      const r = await h.done;
      return { ok: r.status === "done", text: r.status === "done" ? `✅ **Team ${g.name} finished**\n\n${U.trim(r.final, 2000)}` : `⚠ Team run ${r.status}: ${r.error || ""}` };
    }

    // -------- /remember --------
    if (info.cmd === "remember") {
      if (!info.rest) return { ok: false, text: "Usage: `/remember <fact to store in long-term memory>`" };
      if (!(await approve(info, `Save to memory: "${U.trim(info.rest, 120)}"`))) return { ok: false, cancelled: true, text: "Cancelled." };
      const item = Core.Memory.add({ text: info.rest, scope: "global", source: "command" });
      Core.Audit.log("memory", `Saved via command: ${U.trim(info.rest, 100)}`);
      return { ok: true, text: item ? `🧠 Saved to long-term memory: "${item.text}"` : "That exact memory is already saved." };
    }

    return { ok: false, text: `Unknown command \`/${info.cmd}\`. Type \`/help\` to list all commands.` };
  }

  function promptHint(agent) {
    const s = safeguards();
    if (!s.allowAiProposals) return "Command execution is disabled by the owner. Do not output ```cmd blocks.";
    return [
      `You can execute tasks, switch/create roles, communicate with other agents, and inspect safeguards ONLY by proposing manual slash commands for the user to approve.`,
      `To propose a command, put it inside a fenced block tagged \`cmd\`. Never claim a command already executed — the user must click Execute.`,
      `Available commands:`,
      `- /role set <agent-id> | /role edit <new role> | /role create <name> | <role> | <team>`,
      `- /task add <title> | <low|medium|high> | <agent-or-team> | <details>`,
      `- /task assign <task-title> -> <agent-or-team> | /task status <task> <todo|doing|blocked|done> | /task run <task>`,
      `- /ask <agent-id> <message> | /tell <agent-id> <message> | /handoff <agent-id> <context> | /team <team-id> <task>`,
      `- /safe | /safe freeze | /remember <fact>`,
      `Current safeguard mode: ${s.confirmMode}${s.frozen ? " (FROZEN)" : ""}. Active role: ${agent ? agent.name : "none"}.`
    ].join("\n");
  }

  return { DEFAULTS, safeguards, saveSafeguards, resetSafeguards, guardStatus, checkContent, classify, parseCmd, extractProposals, stripProposals, execute, promptHint, findAgent, findGroup, findTask, helpText, safeSummary, commsWindow, esc };
})();
