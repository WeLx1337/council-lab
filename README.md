# Council Lab (مختبر المجلس)

[![Try Council Lab Live](https://img.shields.io/badge/Try%20It%20Live-council--lab.pages.dev-8b5cf6?style=for-the-badge)](https://council-lab.pages.dev)
[![Bilingual EN & AR](https://img.shields.io/badge/Bilingual-English%20%26%20Arabic%20(RTL)-059669?style=for-the-badge)](https://council-lab.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-334155?style=for-the-badge)](./LICENSE)

**Council Lab** (**مختبر المجلس**) is a bilingual (**English & Arabic + full RTL**) multi-perspective AI decision & debate platform. Instead of relying on a single agreeable AI assistant, pit **2 to 6 conflicting AI personas** against your startup idea, SaaS pricing, technical architecture, or career crossroads—and get a structured **Actionable Decision Brief** in under 30 seconds.

---

## Key Features

- **9 Specialized Councils + AI Council Architect**  
  Start immediately with ready panels (**Startup & Idea Board**, **Life & Career Council**, **Pricing & Offer Check (SAR/USD)**, **4 Inner Voices**, **SaaS Pricing**, **Marketing & Hooks**, **Architecture & Security**, **Deep Study**) or answer 4 quick questions and let AI design a custom 2–6 persona council for your exact goal.
- **Live Debate + Mid-Stream Plot Twists**  
  Watch personas challenge each other turn-by-turn, pause or step +1 turn at any point, and inject sudden constraints mid-debate (e.g., *"Budget just dropped to \$0"* or *"A competitor launched today"*).
- **Actionable Decision Brief & Persona Interrogation**  
  Synthesizes every debate into a crisp Verdict, Influence Breakdown, Risk vs. Reward Matrix, **Next 3 Concrete Steps**, Blind Spots, and Unusual Sparks—followed by live Q&A with the whole council or any individual persona.
- **Side-by-Side Arena Mode**  
  Pit two completely different councils against the exact same dilemma and receive an independent **Arena Judge** synthesis comparing where they agreed and clashed.
- **Zero-Signup Sharing & Social Verdict Cards**  
  Export **1200×675 PNG Verdict Cards** (HTML5 Canvas, Dark/Light & RTL/LTR aware), zero-database URL-hash share links (`#brief=...`), Markdown transcripts, and clean print/PDF briefs.
- **Dual AI Execution Engines**  
  1. **Batched Cloud API (`batched-api`)**: Simulates an entire multi-persona round in a single structured JSON call (~75% fewer requests) using your own **Gemini, OpenAI, OpenRouter, Groq, or Anthropic** API key. Provider charges and limits apply; Council Lab does not provide free cloud API calls.
  2. **In-Browser WebGPU AI (`browser-webllm`)**: Runs quantized 1B–3B models (`Llama-3.2`, `Qwen2.5-3B` for Arabic) locally inside the browser. It needs no API key, but performance depends on your GPU and can lag on low-end hardware.

---

## Engineering & Architecture

Designed as a zero-framework, dependency-free full-stack web application that runs identically on **Cloudflare Pages + Edge Functions (Workers/D1)** and on a **zero-dependency Python 3 standard-library server**:

```mermaid
flowchart LR
  User["Browser UI (ES Modules · EN/AR RTL)"] --> LocalAI["In-Browser WebGPU (@mlc-ai/web-llm)"]
  User --> Edge["Cloudflare Pages Functions / Python Server"]
  Edge --> D1[("Cloudflare D1 / SQLite (Scoped History)")]
  Edge --> Gemini["Gemini 2.5 Fallback Chain"]
  Edge --> Compat["SSRF-Guarded OpenAI / Groq Proxy"]
  Edge --> Anthropic["Anthropic Messages API"]
```

### Technical & Security Highlights
- **Zero-Build Vanilla ES Modules:** Modular client architecture (`app.js`, `aiEngine.js`, `prompts.js`, `render.js`, `shareCard.js`, `templates.js`, `i18n.js`, `state.js`) with incremental DOM updates, accessible focus-trapped modals, and mixed-script `unicode-bidi: plaintext` isolation.
- **SSRF & Proxy Hardening:** Strict `https://` enforcement, upstream host allowlisting (`ALLOWED_OPENAI_HOSTS`), redirect blocking, private/loopback IPv4 & IPv6 resolution checks (Python backend), and strict Content-Security-Policy (`CSP`) headers.
- **Provider API Support:** Gemini uses its native API; OpenAI, OpenRouter, and Groq use the guarded OpenAI-compatible proxy; Anthropic uses its Messages API. User keys stay in browser storage and are not written to the app database.
- **Resilient Structured Output Parser:** Custom JSON repair & candidate extraction state machine (`repairJsonCandidate`) plus multi-model `429`/`503` automatic fallback across `gemini-2.5-flash-lite`, `gemini-2.5-flash`, and `gemini-2.0-flash`.

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | Vanilla ES2022 Modules, Custom CSS Variables (Dark/Light + RTL), HTML5 Canvas Share Cards |
| **In-Browser AI** | WebGPU, `@mlc-ai/web-llm` (`Llama-3.2-3B`, `Qwen2.5-3B`) |
| **Edge Runtime** | Cloudflare Pages Functions (Workers), Web Crypto API (`HMAC-SHA256`), Cloudflare D1 |
| **Self-Hosted Runtime** | Python 3.11+ Standard Library (`ThreadingHTTPServer`, `sqlite3` WAL, `urllib`), Docker |

---

## Repository Overview

```text
├── static/                   # Zero-build ES module frontend, bilingual i18n, Canvas PNG exporter
├── functions/api/[[path]].js # Cloudflare Pages Functions Edge API (LLM proxies, D1 sync)
├── cloudflare/schema.sql     # Cloudflare D1 SQLite schema for edge deployments
├── backend/                  # Zero-dependency Python 3 server, SQLite history/metrics, SSRF guards
├── tests/test_backend.py     # Unit & in-memory HTTP integration test suite
├── wrangler.toml             # Cloudflare Pages & D1 configuration
└── Dockerfile / render.yaml  # Container & Render self-hosting definitions
```

---

## Quick Start (Local Development)

```bash
# 1. Clone the repository
git clone https://github.com/WeLx1337/council-lab.git
cd council-lab

# 2. (Optional) Configure .env for local server key
cp .env.example .env

# 3. Run the zero-dependency Python server (http://127.0.0.1:8766)
python server.py

# 4. Run the test suite
python -m unittest discover -s tests -v
```

### Deploy to Cloudflare Pages

```bash
# Deploy static frontend + Edge API functions
npx wrangler pages deploy static --project-name council-lab

# No shared free-trial API key is needed; users configure their own provider key in the app.
```

---

## Author

Built by **Abdullah Salem** ([@WeLx1337](https://github.com/WeLx1337/)) · Also check out [X Reader (`WeLx1337/X.com-reader`)](https://github.com/WeLx1337/X.com-reader)

## License

MIT License — see [LICENSE](./LICENSE).
