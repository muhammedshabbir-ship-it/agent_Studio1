# Agent Studio – System Specifications

**Total agents:** 75 · **Systems:** 3 · **Teams:** 20

| System | Agents | Teams |
|---|---|---|
| System 1 · Command & Orchestra | 30 | 9 |
| System 2 · Knowledge & World Intelligence | 22 | 7 |
| System 3 · Finance & Vault | 23 | 4 |

## 1. Architecture (all systems)

- **Layers:** Conductor → system orchestrators → team leads → members. A team run is: lead plans (assigns subtasks) → members work in parallel → lead merges.
- **Orchestra run:** the Conductor reads the catalogue of teams, routes subtasks to the teams it needs, teams run (optionally consulting their linked teams first), the Conductor merges and reports conflicts or gaps.
- **Linking:** the three systems share one message bus, one memory store, one runtime and one ledger. Teams reference each other through links; the Conductor can reach every team.
- **Delivery:** static HTML/CSS/JS web app (GitHub Pages), installable as PWA, packaged as Android APK with Capacitor. No server and no Streamlit.
- **AI providers:** OpenRouter, Ollama (local), OpenAI, Anthropic, Gemini, Groq, DeepSeek, Mistral or any OpenAI-compatible endpoint. The user pastes a key in Settings.
- **Offline / online:** all data lives on the device (IndexedDB). Dashboards, vault, tasks, memory, history and the terminal work offline; agents need a reachable provider (use Ollama on the local network to run agents offline).

## 2. Agent communication protocol

Every inter-agent message is an envelope:

```json
{ "id": "…", "corr": "correlation id", "ts": 0, "from": {"id": "conductor", "name": "GOD AI Conductor"},
  "to": {"id": "news-editor", "name": "Editor-in-Chief", "group": "news"},
  "type": "task | result | request | response | event | handoff | alert",
  "subject": "short text", "body": "content", "status": "delivered | rejected", "runId": "…" }
```

Messages that fail validation (missing sender, recipient, type or body) are stored as `rejected` with the reasons. The bus keeps the latest 1,500 messages.

## 3. Memory

Entries have text, scope (global, a team or a single agent), tags and a pinned flag. Before each agent call the most relevant entries (keyword overlap, plus pinned) are injected into the prompt. Memories can be added manually or extracted from text by the Memory Keeper. Secrets are filtered out.

## 4. Runtime

Per-agent state (idle, running, disabled), run count, error count, average latency and estimated tokens. Agents can be disabled; disabled agents are skipped by teams. A scheduler runs recurring jobs (a team or an agent) while the app is open. A Stop control cancels active runs.

## 5. Security

- Optional app lock (PIN, PBKDF2-hashed) with idle auto-lock.
- Content-Security-Policy blocks inline and third-party scripts.
- Audit log of key changes, API calls, payments, backups and failed unlocks.
- Encrypted backups (AES-GCM with a PBKDF2-derived key).
- API keys stay on the device and are sent only to the provider they belong to.

## 6. Finance platform

Multi-account ledger (immutable entries, reversals instead of deletion), cash vault, gold and silver vault (bars/coins with weight, purity, serial, location and movement log), live wallet prices, payments register with optional API submission, API hub, and a vault terminal. The app records and reconciles; money moves only through the provider APIs the owner connects and approves.

## 7. Four-week plan

| Week | Scope |
|---|---|
| 1 | Roster, core engine, storage, message bus, memory, runtime |
| 2 | Team dashboards, orchestra, tasks, scheduler, security |
| 3 | Finance platform: ledger, vaults, wallet, payments, API hub, terminal |
| 4 | Quality checks, offline/APK packaging, documentation, handover |

## System 1 · Command & Orchestra

The GOD AI orchestra: conductor, chief of staff, assistants, management, memory, communication, runtime, project management and security.

**Agents:** 30 · **Teams:** 9

### Teams

| Team | Lead | Members | Consults first (links) |
|---|---|---|---|
| GOD AI Orchestra | GOD AI Conductor | – | – |
| Chief of Staff | Chief of Staff | – | Management, Project Management, Security, Financial Planning |
| AI Assistants | AI Assistant X1 | Translator, AI Assistant X2 | GOD AI Orchestra |
| Management | Operations Manager | Roles & HR Manager, Task Dispatcher, Quality Controller, Reporting Manager | – |
| Memory & AI Support | Memory Keeper | Context Retriever, Knowledge Base Curator, Session Summariser | – |
| Agent Communication | Message Router | Protocol Validator, Handoff Coordinator | – |
| Agent Runtime | Runtime Supervisor | Scheduler, Offline Mode Coordinator, Health Monitor | – |
| Project Management | Project Management Manager | Role Builder, Task Builder | – |
| Security | Security Chief | Key Guardian, Threat Monitor, API Key Agent, Compliance Officer, Audit Logger | – |

### Agents and responsibilities

| # | Agent | Layer | Team | Role |
|---|---|---|---|---|
| 1 | GOD AI Conductor | conductor | GOD AI Orchestra | Master orchestrator of all teams |
| 2 | Chief of Staff | lead | Chief of Staff | Executive coordinator and daily briefings |
| 3 | AI Assistant X1 | lead | AI Assistants | Personal assistant linked to the Conductor |
| 4 | Translator | worker | AI Assistants | Translates and localises between languages |
| 5 | AI Assistant X2 | worker | AI Assistants | Second assistant: scheduling, drafting, follow-ups |
| 6 | Operations Manager | lead | Management | Runs day-to-day operations across teams |
| 7 | Roles & HR Manager | worker | Management | Defines agent roles, duties and handovers |
| 8 | Task Dispatcher | worker | Management | Routes tasks to the right agent or team |
| 9 | Quality Controller | worker | Management | Reviews outputs against requirements |
| 10 | Reporting Manager | worker | Management | Compiles status and performance reports |
| 11 | Memory Keeper | lead | Memory & AI Support | Curates long-term memory |
| 12 | Context Retriever | worker | Memory & AI Support | Finds relevant past context |
| 13 | Knowledge Base Curator | worker | Memory & AI Support | Organises documents and knowledge |
| 14 | Session Summariser | worker | Memory & AI Support | Summarises conversations and runs |
| 15 | Message Router | lead | Agent Communication | Routes structured messages between agents |
| 16 | Protocol Validator | worker | Agent Communication | Validates message envelopes |
| 17 | Handoff Coordinator | worker | Agent Communication | Manages handoffs between agents |
| 18 | Runtime Supervisor | lead | Agent Runtime | Oversees agent execution |
| 19 | Scheduler | worker | Agent Runtime | Plans recurring and timed jobs |
| 20 | Offline Mode Coordinator | worker | Agent Runtime | Keeps the work going without internet |
| 21 | Health Monitor | worker | Agent Runtime | Watches agent health and failures |
| 22 | Project Management Manager | lead | Project Management | Plans projects and coordinates roles and tasks |
| 23 | Role Builder | worker (manual input) | Project Management | Helps the owner write roles that are entered manually |
| 24 | Task Builder | worker (manual input) | Project Management | Helps the owner write tasks that are entered manually |
| 25 | Security Chief | lead | Security | Safeguards the app and all agents |
| 26 | Key Guardian | worker | Security | Protects API keys and secrets |
| 27 | Threat Monitor | worker | Security | Looks for abuse, prompt injection and anomalies |
| 28 | API Key Agent | worker | Security | Works out which APIs a goal needs and sets up the keys and secrets |
| 29 | Compliance Officer | worker | Security | Checks work against rules, limits and approvals |
| 30 | Audit Logger | worker | Security | Maintains the audit trail |

### Dashboards

- **GOD AI Orchestra** – Top-level conductor. Routes goals to the right teams across all three systems. Shows agent status, run statistics, a task box to run the whole team, and a `orchestra` panel.
- **Chief of Staff** – Executive coordination and daily briefings. Shows agent status, run statistics, a task box to run the whole team (optionally consulting linked teams first), and a `brief` panel.
- **AI Assistants** – Two personal assistants linked to the Conductor. Shows agent status, run statistics, a task box to run the whole team (optionally consulting linked teams first), and a `assist` panel.
- **Management** – Operations, roles, dispatch, quality and reporting. Shows agent status, run statistics, a task box to run the whole team, and a `tasks` panel.
- **Memory & AI Support** – Long-term memory, context retrieval and knowledge curation. Shows agent status, run statistics, a task box to run the whole team, and a `memory` panel.
- **Agent Communication** – Structured messages, routing, validation and handoffs. Shows agent status, run statistics, a task box to run the whole team, and a `bus` panel.
- **Agent Runtime** – Execution, scheduling and health of all agents. Shows agent status, run statistics, a task box to run the whole team, and a `runtime` panel.
- **Project Management** – Projects, plus two agents whose roles and tasks you enter manually. Shows agent status, run statistics, a task box to run the whole team, and a `pm` panel.
- **Security** – Safeguards the app, its keys and its agents. Plans which APIs are needed and sets up keys and secrets. Shows agent status, run statistics, a task box to run the whole team, and a `security` panel.

## System 2 · Knowledge & World Intelligence

World news agency, research, analytics, longevity, biology and business development.

**Agents:** 22 · **Teams:** 7

### Teams

| Team | Lead | Members | Consults first (links) |
|---|---|---|---|
| Knowledge Direction | Knowledge Director | – | World News Agency, Research, Analytics, Longevity Solutions, Professor of Biology, Business Development |
| World News Agency | Editor-in-Chief | Global Correspondent, Markets Reporter, Fact Checker, News AI Assistant | – |
| Research | Research Lead | Literature Scout, Regulatory Analyst, Methodology Reviewer | – |
| Analytics | Analytics Lead | Data Analyst, Trend Forecaster, Visualisation Analyst | – |
| Longevity Solutions | Longevity Lead | Lifestyle & Nutrition Analyst, Healthspan Researcher | Professor of Biology |
| Professor of Biology | Professor of Biology | – | – |
| Business Development | Business Development Manager | Market Opportunity Scout, Partnership Liaison, Proposal Writer | Research, Analytics, World News Agency, Financial Planning |

### Agents and responsibilities

| # | Agent | Layer | Team | Role |
|---|---|---|---|---|
| 1 | Knowledge Director | orchestrator | Knowledge Direction | Orchestrates all knowledge and intelligence work |
| 2 | Editor-in-Chief | lead | World News Agency | Runs the World News Agency |
| 3 | Global Correspondent | worker | World News Agency | Covers world affairs and geopolitics |
| 4 | Markets Reporter | worker | World News Agency | Covers economy and markets |
| 5 | Fact Checker | worker | World News Agency | Checks claims and sources |
| 6 | News AI Assistant | worker | World News Agency | Personal news assistant |
| 7 | Research Lead | lead | Research | Leads research projects |
| 8 | Literature Scout | worker | Research | Finds and summarises sources |
| 9 | Regulatory Analyst | worker | Research | Explains rules, regulators and compliance duties |
| 10 | Methodology Reviewer | worker | Research | Checks research methods |
| 11 | Analytics Lead | lead | Analytics | Leads data analysis |
| 12 | Data Analyst | worker | Analytics | Analyses data and finds patterns |
| 13 | Trend Forecaster | worker | Analytics | Projects trends with stated assumptions |
| 14 | Visualisation Analyst | worker | Analytics | Designs charts and dashboards |
| 15 | Longevity Lead | lead | Longevity Solutions | Leads healthy-ageing research |
| 16 | Lifestyle & Nutrition Analyst | worker | Longevity Solutions | Analyses lifestyle and nutrition evidence |
| 17 | Healthspan Researcher | worker | Longevity Solutions | Tracks ageing biology research |
| 18 | Professor of Biology | lead | Professor of Biology | Explains biology at university level |
| 19 | Business Development Manager | lead | Business Development | Finds growth opportunities and links other teams |
| 20 | Market Opportunity Scout | worker | Business Development | Scans markets for opportunities |
| 21 | Partnership Liaison | worker | Business Development | Plans partnerships and outreach |
| 22 | Proposal Writer | worker | Business Development | Writes proposals and pitches |

### Dashboards

- **Knowledge Direction** – Directs news, research, analytics, longevity, biology and business development. Shows agent status, run statistics, a task box to run the whole team (optionally consulting linked teams first).
- **World News Agency** – Editorial team with its own AI assistant. Shows agent status, run statistics, a task box to run the whole team, and a `news` panel.
- **Research** – Question framing, sources and methodology. Shows agent status, run statistics, a task box to run the whole team.
- **Analytics** – Data analysis and visualisation. Attach a CSV or text file to analyse it. Shows agent status, run statistics, a task box to run the whole team.
- **Longevity Solutions** – Healthy-ageing evidence (educational, not medical advice). Shows agent status, run statistics, a task box to run the whole team (optionally consulting linked teams first).
- **Professor of Biology** – University-level biology teaching and explanation. Shows agent status, run statistics, a task box to run the whole team.
- **Business Development** – Growth, partnerships and proposals. Can consult several other teams. Shows agent status, run statistics, a task box to run the whole team (optionally consulting linked teams first).

## System 3 · Finance & Vault

Financial planning, treasury, live wallet, payments, API integrations, cash vault and gold and silver vault.

**Agents:** 23 · **Teams:** 4

### Teams

| Team | Lead | Members | Consults first (links) |
|---|---|---|---|
| Financial Planning | Finance Director | Financial Planner, Asset Valuation Analyst | Treasury & Wallet, Cash, Gold & Silver Vault |
| Treasury & Wallet | Treasury Manager | Wallet Monitor, Payments Agent, API Integration Agent | – |
| Cash, Gold & Silver Vault | Cash Vault Keeper | Gold Vault Keeper, Reconciliation Agent, Silver Vault Keeper | – |
| Vault Sub-Cluster (12) | Vault Master Conductor | Manual Release Preparer, Reserve Ceiling Enforcer, Keyring Custodian, Domestic Rail Preparer, International & FX Preparer, Yield & Liquidity Analyst, Transfer Tracker, Ledger Clerk, Ecosystem Bridge, Gas & Network Cost Optimiser, Biometric & Anomaly Sentinel | Cash, Gold & Silver Vault, Treasury & Wallet, Security, Agent Communication |

### Agents and responsibilities

| # | Agent | Layer | Team | Role |
|---|---|---|---|---|
| 1 | Finance Director | orchestrator | Financial Planning | Leads financial planning and the finance system |
| 2 | Financial Planner | worker | Financial Planning | Builds budgets, goals and scenarios |
| 3 | Asset Valuation Analyst | worker | Financial Planning | Values cash, metals and crypto holdings |
| 4 | Treasury Manager | lead | Treasury & Wallet | Manages liquidity and cash flow |
| 5 | Wallet Monitor | worker | Treasury & Wallet | Watches the live wallet |
| 6 | Payments Agent | worker | Treasury & Wallet | Prepares and checks payments |
| 7 | API Integration Agent | worker | Treasury & Wallet | Designs and checks API connections |
| 8 | Cash Vault Keeper | lead | Cash, Gold & Silver Vault | Keeps the cash vault ledger accurate |
| 9 | Gold Vault Keeper | worker | Cash, Gold & Silver Vault | Keeps the gold vault records |
| 10 | Reconciliation Agent | worker | Cash, Gold & Silver Vault | Matches ledger entries to bank statements and receipts |
| 11 | Silver Vault Keeper | worker | Cash, Gold & Silver Vault | Keeps the silver vault records |
| 12 | Vault Master Conductor | lead | Vault Sub-Cluster (12) | VLT-01 · Sequences the vault agents and routes intents |
| 13 | Manual Release Preparer | worker | Vault Sub-Cluster (12) | VLT-02 · Prepares the owner's manual releases for signing |
| 14 | Reserve Ceiling Enforcer | worker | Vault Sub-Cluster (12) | VLT-03 · Works out headroom above the reserve floor |
| 15 | Keyring Custodian | worker | Vault Sub-Cluster (12) | VLT-04 · Advises on key custody, rotation and backups |
| 16 | Domestic Rail Preparer | worker | Vault Sub-Cluster (12) | VLT-05 · Prepares AUD PayID and BSB payments |
| 17 | International & FX Preparer | worker | Vault Sub-Cluster (12) | VLT-06 · Prepares SWIFT instructions and compares FX |
| 18 | Yield & Liquidity Analyst | worker | Vault Sub-Cluster (12) | VLT-07 · Analyses surplus above the floor (analysis only) |
| 19 | Transfer Tracker | worker | Vault Sub-Cluster (12) | VLT-08 · Tracks transfers and flags stalled ones |
| 20 | Ledger Clerk | worker | Vault Sub-Cluster (12) | VLT-09 · Checks the double-entry journal and hash chain |
| 21 | Ecosystem Bridge | worker | Vault Sub-Cluster (12) | VLT-10 · Links the vault team to the other teams |
| 22 | Gas & Network Cost Optimiser | worker | Vault Sub-Cluster (12) | VLT-11 · Compares network and fee costs (analysis only) |
| 23 | Biometric & Anomaly Sentinel | worker | Vault Sub-Cluster (12) | VLT-12 · Watches approvals and unusual activity |

### Dashboards

- **Financial Planning** – Budgets, goals, scenarios and valuation. Shows agent status, run statistics, a task box to run the whole team (optionally consulting linked teams first), and a `finance` panel.
- **Treasury & Wallet** – Liquidity, live wallet, payments and API integrations. Shows agent status, run statistics, a task box to run the whole team, and a `finance` panel.
- **Cash, Gold & Silver Vault** – Cash vault ledger and the gold and silver vault records. Shows agent status, run statistics, a task box to run the whole team, and a `finance` panel.
- **Vault Sub-Cluster (12)** – Twelve vault agents that prepare, check and track payments. They propose; only the owner approves. Shows agent status, run statistics, a task box to run the whole team (optionally consulting linked teams first), and a `finance` panel.

