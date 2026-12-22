# GitHub App Token Studio

[简体中文](README.md) | **English**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![GitHub Primer](https://img.shields.io/badge/UI-GitHub%20Primer-24292F?logo=github&logoColor=white)](https://primer.style/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

A serverless, self-hosted **GitHub App Installation Access Token (`ghs_`) template studio and lifecycle manager** built with **GitHub Primer (`@primer/react`)** and **Cloudflare Workers**.

GitHub Fine-grained PATs have strict limits (50 tokens per account, no creation API, no repo pre-fill via URL). **GitHub App Token Studio** turns a private GitHub App into a reusable permission and repository preset engine with unlimited templates, batch operations, automatic permission clamping, duplication/JSON import-export, and Cron-driven rotation and revocation.

## Features

- **Bilingual UI (`i18n`)**: Instant `中 / EN` toggle in the header, auto-detected from browser language and persisted in `localStorage`.
- **Native GitHub Primer UI**: Built strictly with `@primer/react`, `@primer/primitives`, and `@primer/octicons-react` (light / dark / auto themes).
- **Batch-First Workflow**:
  - **Templates**: Single `Duplicate`, multi-select `Batch duplicate`, `Batch generate`, `Batch delete`, editor `Save as copy`, `Import JSON`, and `Export JSON`.
  - **Repositories**: All repositories, manual multi-select (search, select visible, invert, clear), or dynamic regex filter (include/exclude regex, visibility, exclude archived/forks, live preview).
  - **Permissions (40 Official Scopes)**: 31 Repository + 9 Organization permissions with bilingual search, custom JSON, multi-select batch assignment, and a one-click **`Max granted`** preset.
  - **Active Tokens**: Multi-select `Batch revoke`, `Copy JSON`, and one-click copy in multiple formats (raw `ghs_` token, `x-access-token:<token>`, `export GH_TOKEN="..."`).
- **Live Permission Probing & Auto-Clamping**:
  - Automatically queries `GET /api/apps/:id/permissions` when opening or switching a template's bound GitHub App.
  - Clamps requested levels to `min(requested, installation_granted)` on issue and omits ungranted scopes instead of failing with GitHub HTTP 422.
  - Global `app.onError` handler returns structured JSON errors with real HTTP status codes instead of plain-text `Internal Server Error`.
- **Configurable Lifecycle & Cron Automation**:
  - Expiration modes: `natural` (standard 1-hour expiry), `auto_revoke` (custom TTL in seconds/minutes/hours), and `auto_rotate` (extended window with 1–55 min rotation interval).
  - Batch naming pattern `{template}-{date}-{seq}` with optional regex validation.
  - Scheduled jobs (`interval` / `daily UTC` / `weekly UTC`), **`Run all enabled`**, and optional Webhook notifications.
- **Serverless Security**:
  - GitHub OAuth login with `ALLOWED_GITHUB_USERS` allowlist and HMAC-SHA256 signed `HttpOnly` session cookies protecting all `/api/*` endpoints.
  - `.pem` private keys encrypted at rest in Cloudflare KV via Web Crypto **AES-GCM-256** and never returned to the browser.
  - Native Web Crypto **RS256** JWT signing with automatic PKCS#1 → PKCS#8 ASN.1 wrapping.
- **Optional Local CLI Edition (`local-cli/`)**: Localhost-only wrapper (`127.0.0.1:8765`) around `Link-/gh-token`.

## Architecture

| Layer | Technology | Purpose |
|---|---|---|
| Frontend | React 19 + TypeScript + Vite 8 + `@primer/react` | Workers Static Assets + bilingual i18n console |
| Backend | Hono + Cloudflare Workers (`src/worker/index.ts`) | OAuth, REST API, permission probing & clamping, Web Crypto |
| Storage | Cloudflare KV (`GH_TOKEN_KV`) | Encrypted App configs, templates, jobs, token records, audit logs |
| Scheduler | Cloudflare Cron Triggers (`*/1 * * * *`) | Auto-revoke, auto-rotate, and scheduled issuance |

## Deploy to Cloudflare Workers

### Prerequisites

- Node.js 20+ and `pnpm`
- A [Cloudflare](https://dash.cloudflare.com/) account
- A private [GitHub App](https://github.com/settings/apps/new) with its `.pem` key downloaded and installed on target repositories

### 1. Clone & Install

```bash
git clone https://github.com/jiozhaoyue/gh-token-studio.git
cd gh-token-studio
pnpm install
```

### 2. Create KV Namespace & Configure `wrangler.toml`

```bash
npx wrangler login
npx wrangler kv namespace create GH_TOKEN_KV
```

Update `wrangler.toml` with the returned `id` and your allowed GitHub username:

```toml
[[kv_namespaces]]
binding = "GH_TOKEN_KV"
id = "<YOUR_KV_NAMESPACE_ID>"

[vars]
ALLOWED_GITHUB_USERS = "your-github-username"
GITHUB_API_VERSION = "2026-03-10"
```

### 3. Create a GitHub OAuth App

Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**:

- **Homepage URL**: `https://gh-token-studio.<your-subdomain>.workers.dev`
- **Authorization callback URL**: `https://gh-token-studio.<your-subdomain>.workers.dev/auth/callback`

### 4. Configure Secrets

Generate random 32-byte keys (e.g. `openssl rand -hex 32`) and upload all four secrets:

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

Open your deployed URL, sign in with GitHub, register your App + `.pem` key under **GitHub Apps**, detect your Installation ID, and create templates.

## Local Development

```bash
cp .dev.vars.example .dev.vars
pnpm run build
pnpm run dev
```

Frontend HMR:

```bash
pnpm run dev:client
```

## Optional Local CLI Edition

```bash
gh extension install Link-/gh-token
python3 local-cli/gh-token-studio serve --host 127.0.0.1 --port 8765
```

A reference systemd user unit is included at `local-cli/gh-token-studio.service`.

## API Overview

All `/api/*` endpoints (except `/api/me`) require a valid OAuth session cookie and return structured JSON `{ "error": "..." }` on failure.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/auth/login` | Redirect to GitHub OAuth authorize |
| `GET` | `/auth/callback` | Exchange OAuth code, verify allowlist, issue signed cookie |
| `POST` | `/auth/logout` | Clear session cookie |
| `GET` | `/api/me` | Current authenticated user |
| `GET` | `/api/state` | Full dashboard state (apps without PEM) |
| `GET` | `/api/repos` | Accessible repositories via OAuth token |
| `POST` | `/api/repos/preview` | Preview regex/visibility/archive/fork filter |
| `POST/PUT/DELETE` | `/api/apps[/:id]` | Manage GitHub Apps and encrypted `.pem` keys |
| `GET` | `/api/apps/:id/permissions` | Probe live installation permissions |
| `POST` | `/api/installations/detect` | Auto-detect Installation IDs via App JWT |
| `POST/PUT/DELETE` | `/api/templates[/:id]` | Manage token templates |
| `POST` | `/api/templates/:id/duplicate` | Duplicate a single template |
| `POST` | `/api/templates/batch-duplicate` | Batch-duplicate selected templates |
| `POST` | `/api/templates/import` | Batch-import templates from JSON |
| `POST` | `/api/templates/:id/generate` | Issue a scoped `ghs_` token (auto-clamped) |
| `POST` | `/api/templates/batch-generate` | Batch-issue tokens for selected templates |
| `POST` | `/api/templates/batch-delete` | Batch-delete selected templates |
| `POST` | `/api/tokens/revoke` | Revoke a single token upstream |
| `POST` | `/api/tokens/batch-revoke` | Batch-revoke selected active tokens |
| `POST/PUT/DELETE` | `/api/automations[/:id]` | Manage scheduled Cron jobs (`POST /:id/run` runs now) |
| `POST` | `/api/automations/run-all` | Execute all enabled jobs |
| `PUT` | `/api/settings` | Update API version, JWT duration, and Webhook settings |

## Security Notes

- Never commit `.pem` files or `.dev.vars` (ignored in `.gitignore`).
- Always restrict `ALLOWED_GITHUB_USERS` before exposing a public URL.
- Treat stateless `ghs_` tokens (~520+ chars) as opaque strings.

## License

[MIT](LICENSE) © 2026 jiozhaoyue
