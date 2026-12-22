# GitHub App Token Studio

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![GitHub Primer](https://img.shields.io/badge/UI-GitHub%20Primer-24292F?logo=github&logoColor=white)](https://primer.style/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

A serverless, self-hosted **GitHub App Installation Access Token (`ghs_`) template studio & lifecycle manager** built with **GitHub Primer (`@primer/react`)** and **Cloudflare Workers**.

GitHub Fine-grained PATs have hard limits (50 tokens per account, no creation API, no repo pre-fill in URL). **GitHub App Token Studio** turns a private GitHub App into a reusable permission & repository preset engine: save unlimited templates, issue scoped `ghs_` tokens in one click (or batch), and automate expiration, revocation, rotation, and webhook alerts.

---

## Features

- **Native GitHub Developer Settings UI**: Built strictly with GitHub's official `@primer/react` + `@primer/primitives` + `@primer/octicons-react` (light / dark / auto themes, zero hand-rolled CSS).
- **Multi-Select Everywhere**:
  - **Templates**: Select all / multi-select for batch token generation, batch deletion, and JSON export.
  - **Repositories**: Manual multi-select with search, select-visible, invert, and clear; or dynamic regex include/exclude matching with visibility, archived, and fork filters plus live preview.
  - **Permissions (40 Official Scopes)**: 31 Repository + 9 Organization permissions grouped like GitHub, with search, quick presets, custom JSON extension, and **multi-select batch level assignment** (`Read` / `Write` / `Admin` / `No access`).
  - **Active Tokens**: Multi-select batch revocation + one-click copy in multiple formats (raw `ghs_` token, `x-access-token:<token>`, `export GH_TOKEN="..."`).
- **Zero-Hardcoded Lifecycle & Cron Automation**:
  - Per-template configurable expiration modes:
    - `natural` — standard GitHub 1-hour expiry.
    - `auto_revoke` — custom TTL in **seconds / minutes / hours** with automatic upstream revocation.
    - `auto_rotate` — extended window with configurable rotation interval (1–55 min).
  - Batch naming patterns (`{template}-{date}-{seq}`) with optional regex validation.
  - Scheduled jobs (`interval` / `daily` / `weekly`) executed by Cloudflare Workers Cron Triggers (`*/1 * * * *`) with optional Webhook notifications.
- **Serverless Security Model**:
  - **GitHub OAuth Authentication** with strict `ALLOWED_GITHUB_USERS` allowlist and HMAC-SHA256 signed `HttpOnly` session cookies (all `/api/*` endpoints return `401` when unauthenticated).
  - **Encrypted Private Keys**: GitHub App `.pem` private keys are encrypted at rest in Cloudflare KV using **Web Crypto AES-GCM-256** and never returned to the browser.
  - **Native Web Crypto RS256**: Signs GitHub App JWTs directly inside Workers (including automatic PKCS#1 → PKCS#8 ASN.1 wrapping for GitHub-downloaded `.pem` files).
- **Local CLI-Wrapper Edition Included (`local-cli/`)**: Optional localhost-only Python wrapper around `gh extension install Link-/gh-token` for air-gapped / LAN-only desktop usage.

---

## Architecture

| Layer | Technology | Purpose |
|---|---|---|
| Frontend | React 19 + TypeScript + Vite 8 + `@primer/react` | GitHub Developer Settings UI served via Workers Static Assets (`[assets]`) |
| Backend | Hono + Cloudflare Workers (`src/worker/index.ts`) | GitHub OAuth, REST API, Web Crypto RS256/AES-GCM-256, GitHub API client |
| Storage | Cloudflare KV (`GH_TOKEN_KV`) | Encrypted App configs, templates, automation jobs, recent token metadata, audit logs |
| Scheduler | Cloudflare Cron Triggers (`*/1 * * * *`) | Auto-revoke, auto-rotate, and scheduled token issuance |

---

## Quick Start: Deploy to Cloudflare Workers

### Prerequisites

- Node.js 20+ and `pnpm`
- A [Cloudflare](https://dash.cloudflare.com/) account (Free tier is sufficient)
- A private [GitHub App](https://github.com/settings/apps/new) (with `.pem` private key downloaded and installed on your target repositories)

### 1. Clone & Install

```bash
git clone https://github.com/jiozhaoyue/gh-token-studio.git
cd gh-token-studio
pnpm install
```

### 2. Authenticate Wrangler & Create KV Namespace

```bash
npx wrangler login
npx wrangler kv namespace create GH_TOKEN_KV
```

Copy the returned `id` into `wrangler.toml`:

```toml
[[kv_namespaces]]
binding = "GH_TOKEN_KV"
id = "<YOUR_KV_NAMESPACE_ID>"
```

Also set your GitHub username allowlist in `wrangler.toml`:

```toml
[vars]
ALLOWED_GITHUB_USERS = "your-github-username"
GITHUB_API_VERSION = "2026-03-10"
```

### 3. Create a GitHub OAuth App

Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**:

- **Application name**: `GitHub App Token Studio`
- **Homepage URL**: `https://gh-token-studio.<your-subdomain>.workers.dev`
- **Authorization callback URL**: `https://gh-token-studio.<your-subdomain>.workers.dev/auth/callback`

Generate a Client Secret and save both the Client ID and Client Secret.

### 4. Configure Worker Secrets

Generate two strong random secrets (32+ bytes, e.g. `openssl rand -hex 32`) and upload all four secrets to Cloudflare:

```bash
npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET
npx wrangler secret put ENCRYPTION_KEY
```

### 5. Build & Deploy

```bash
pnpm run deploy
```

Visit your deployed `https://gh-token-studio.<your-subdomain>.workers.dev` URL, sign in with GitHub, register your GitHub App + `.pem` key under **GitHub Apps**, and create your first token template.

---

## Local Development

Copy `.dev.vars.example` to `.dev.vars` and fill in your local dev values (or set `DEV_BYPASS_AUTH=true` for offline UI testing):

```bash
cp .dev.vars.example .dev.vars
pnpm run build
pnpm run dev
```

For hot-reloading the Primer React frontend against a running `wrangler dev` worker:

```bash
pnpm run dev:client
```

---

## Optional: Local CLI-Wrapper Edition (`local-cli/`)

If you prefer a localhost-only service wrapping `Link-/gh-token` directly on Linux without Cloudflare:

```bash
gh extension install Link-/gh-token
python3 local-cli/gh-token-studio serve --host 127.0.0.1 --port 8765
```

A reference systemd user unit is provided at `local-cli/gh-token-studio.service`.

---

## API Overview

All `/api/*` endpoints (except `/api/me`) require a valid GitHub OAuth session cookie.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/auth/login` | Redirect to GitHub OAuth authorize |
| `GET` | `/auth/callback` | Exchange OAuth code, verify allowlist, issue signed cookie |
| `POST` | `/auth/logout` | Clear session cookie |
| `GET` | `/api/me` | Current authenticated user (`401` if unauthenticated) |
| `GET` | `/api/state` | Full dashboard state (apps without PEM, templates, automations, tokens, logs, settings) |
| `GET` | `/api/repos` | Fetch accessible repositories via OAuth token |
| `POST` | `/api/repos/preview` | Preview regex/visibility/archive/fork repository filter |
| `POST/PUT/DELETE` | `/api/apps[/:id]` | Manage GitHub App configs & encrypted `.pem` keys |
| `POST` | `/api/installations/detect` | Auto-detect Installation IDs using App JWT |
| `POST/PUT/DELETE` | `/api/templates[/:id]` | Manage token templates |
| `POST` | `/api/templates/:id/generate` | Issue a scoped `ghs_` token from a template |
| `POST` | `/api/templates/batch-generate` | Batch-issue tokens for multiple selected templates |
| `POST` | `/api/templates/batch-delete` | Batch-delete selected templates |
| `POST` | `/api/tokens/revoke` | Revoke a single token upstream |
| `POST` | `/api/tokens/batch-revoke` | Batch-revoke selected active tokens |
| `POST/PUT/DELETE` | `/api/automations[/:id]` | Manage scheduled Cron jobs (`POST /:id/run` for immediate execution) |
| `PUT` | `/api/settings` | Update GitHub API version, JWT duration, and Webhook settings |

---

## Security Notes

- **Never commit `.pem` files or `.dev.vars`** (already ignored in `.gitignore`).
- Always restrict `ALLOWED_GITHUB_USERS` to trusted GitHub logins before exposing a public Workers URL.
- GitHub App installation tokens (`ghs_`) using the newer stateless embedded-JWT format can be ~520+ characters long; treat them as opaque strings.

## License

[MIT](LICENSE) © 2026 jiozhaoyue
