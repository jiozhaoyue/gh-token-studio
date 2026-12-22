# GitHub App Token Studio

**简体中文** | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![GitHub Primer](https://img.shields.io/badge/UI-GitHub%20Primer-24292F?logo=github&logoColor=white)](https://primer.style/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

基于 **GitHub Primer (`@primer/react`)** 与 **Cloudflare Workers** 的无服务器自托管 **GitHub App Installation Access Token (`ghs_`) 模板管理与生命周期控制台**。

GitHub Fine-grained PAT 存在单账号 50 个上限、无创建 API、URL 无法预填仓库等限制。本项目将私有 GitHub App 封装为可复用的权限与仓库预设引擎：无限模板、一键/批量签发、真实权限自动降级、复制与 JSON 导入导出、定时续签/吊销与 Webhook 通知。

## 核心能力

- **中英双语界面 (`i18n`)**：顶部 `中 / EN` 一键切换，自动识别浏览器语言并持久化至 `localStorage`。
- **原生 GitHub Primer 界面**：直接基于 `@primer/react`、`@primer/primitives` 与 `@primer/octicons-react`，支持浅色 / 深色 / 跟随系统。
- **全面批量化操作**：
  - **模板管理**：单项 `复制`、多选 `批量复制`、`批量签发`、`批量删除`、编辑器 `另存为副本`、`导入 JSON` 与 `导出 JSON`。
  - **仓库范围**：全量仓库、手动多选（搜索 / 全选当前 / 反选 / 清空），或动态正则匹配（包含 / 排除正则、可见性、排除归档 / Fork、实时预览）。
  - **权限矩阵（40 项官方权限）**：按仓库 31 项 / 组织 9 项分组，支持中英检索、自定义 JSON、多选批量设权，以及 **`实授最高`** 一键预设。
  - **有效令牌**：多选 `批量吊销`、`复制 JSON`，单条支持一键复制裸 `ghs_` 令牌、`x-access-token:<token>`、`export GH_TOKEN="..."`。
- **真实权限自动探测与降级**：
  - 打开或切换模板绑定 App 时自动请求 `GET /api/apps/:id/permissions`，实时拉取该 Installation 实际获授权限。
  - 签发时自动按 `min(请求级别, 真实授予上限)` 降级（未授予项自动剔除），避免 `admin` 越界触发 GitHub HTTP 422。
  - 全局 `app.onError` 统一返回结构化 JSON 错误与真实 HTTP 状态码，不返回纯文本 `Internal Server Error`。
- **可配置生命周期与 Cron 自动化**：
  - 过期模式：`natural`（自然 1 小时）、`auto_revoke`（自定义秒 / 分钟 / 小时到点自动吊销）、`auto_rotate`（超 1 小时窗口按 1–55 分钟间隔自动续签轮换）。
  - 批次命名模板 `{template}-{date}-{seq}` 与正则校验。
  - `interval` / `daily UTC` / `weekly UTC` 定时任务，支持 **`执行全部启用`** 与可选 Webhook 通知。
- **安全架构**：
  - GitHub OAuth 登录与 `ALLOWED_GITHUB_USERS` 白名单，HMAC-SHA256 签名 `HttpOnly` Cookie 保护全部 `/api/*`。
  - `.pem` 私钥在 Worker 侧经 Web Crypto **AES-GCM-256** 加密存入 Cloudflare KV，前端不回显明文。
  - Worker 原生 Web Crypto **RS256** 签发 JWT（内置 PKCS#1 → PKCS#8 ASN.1 自动包装）。
- **可选本地 CLI 版 (`local-cli/`)**：封装 `Link-/gh-token` 扩展，仅监听 `127.0.0.1:8765`。

## 架构

| 层级 | 技术栈 | 职责 |
|---|---|---|
| 前端 | React 19 + TypeScript + Vite 8 + `@primer/react` | 静态资源托管（Workers Static Assets）与中英 i18n 控制台 |
| 后端 | Hono + Cloudflare Workers (`src/worker/index.ts`) | OAuth、REST API、权限探测与自动降级、Web Crypto 加解密与签发 |
| 存储 | Cloudflare KV (`GH_TOKEN_KV`) | 加密 App 配置、模板、定时任务、令牌记录与审计日志 |
| 调度 | Cloudflare Cron Triggers (`*/1 * * * *`) | 到点自动吊销、轮换续签与定时任务触发 |

## 部署至 Cloudflare Workers

### 前置依赖

- Node.js 20+ 与 `pnpm`
- [Cloudflare](https://dash.cloudflare.com/) 账号
- 私有 [GitHub App](https://github.com/settings/apps/new)（已下载 `.pem` 私钥并安装至目标仓库）

### 1. 安装依赖

```bash
git clone https://github.com/jiozhaoyue/gh-token-studio.git
cd gh-token-studio
pnpm install
```

### 2. 登录 Wrangler 并创建 KV

```bash
npx wrangler login
npx wrangler kv namespace create GH_TOKEN_KV
```

将返回的 `id` 填入 `wrangler.toml`，并设置允许登录的 GitHub 用户名白名单：

```toml
[[kv_namespaces]]
binding = "GH_TOKEN_KV"
id = "<YOUR_KV_NAMESPACE_ID>"

[vars]
ALLOWED_GITHUB_USERS = "your-github-username"
GITHUB_API_VERSION = "2026-03-10"
```

### 3. 创建 GitHub OAuth App

进入 **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**：

- **Homepage URL**: `https://gh-token-studio.<your-subdomain>.workers.dev`
- **Authorization callback URL**: `https://gh-token-studio.<your-subdomain>.workers.dev/auth/callback`

### 4. 写入 Secrets

使用 `openssl rand -hex 32` 生成 `SESSION_SECRET` 与 `ENCRYPTION_KEY`，随后上传全部 4 项 Secret：

```bash
npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET
npx wrangler secret put ENCRYPTION_KEY
```

### 5. 构建与部署

```bash
pnpm run deploy
```

访问部署后的地址，使用 GitHub 登录，在 **GitHub Apps** 添加 App 与 `.pem` 私钥并自动检测 Installation ID，再在 **令牌模板** 中创建模板并签发。

## 本地开发

```bash
cp .dev.vars.example .dev.vars
pnpm run build
pnpm run dev
```

前端热重载：

```bash
pnpm run dev:client
```

## 本地 CLI 版

```bash
gh extension install Link-/gh-token
python3 local-cli/gh-token-studio serve --host 127.0.0.1 --port 8765
```

systemd 用户级单元参考：`local-cli/gh-token-studio.service`。

## API 概览

除 `/api/me` 外，所有 `/api/*` 接口均需有效 GitHub OAuth 会话 Cookie；异常统一返回 JSON `{ "error": "..." }` 与真实 HTTP 状态码。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/auth/login` | 跳转 GitHub OAuth 授权 |
| `GET` | `/auth/callback` | 换取令牌、校验白名单并签发 Cookie |
| `POST` | `/auth/logout` | 退出登录 |
| `GET` | `/api/me` | 获取当前登录用户 |
| `GET` | `/api/state` | 获取控制台全量状态（脱敏私钥） |
| `GET` | `/api/repos` | 拉取当前账号可访问仓库 |
| `POST` | `/api/repos/preview` | 预览正则与属性过滤结果 |
| `POST/PUT/DELETE` | `/api/apps[/:id]` | 管理 GitHub App 与加密私钥 |
| `GET` | `/api/apps/:id/permissions` | 实时探测 Installation 实际获授权限 |
| `POST` | `/api/installations/detect` | 使用 App JWT 自动检测 Installation ID |
| `POST/PUT/DELETE` | `/api/templates[/:id]` | 管理令牌模板 |
| `POST` | `/api/templates/:id/duplicate` | 复制单个模板 |
| `POST` | `/api/templates/batch-duplicate` | 批量复制选中模板 |
| `POST` | `/api/templates/import` | 从 JSON 批量导入模板 |
| `POST` | `/api/templates/:id/generate` | 按模板签发（自动降级越界权限） |
| `POST` | `/api/templates/batch-generate` | 批量签发选中模板 |
| `POST` | `/api/templates/batch-delete` | 批量删除选中模板 |
| `POST` | `/api/tokens/revoke` | 吊销单枚令牌 |
| `POST` | `/api/tokens/batch-revoke` | 批量吊销选中令牌 |
| `POST/PUT/DELETE` | `/api/automations[/:id]` | 管理定时任务（`POST /:id/run` 立即执行） |
| `POST` | `/api/automations/run-all` | 一键执行全部启用任务 |
| `PUT` | `/api/settings` | 更新 API 版本、JWT 时长与 Webhook 设置 |

## 安全说明

- 严禁提交 `.pem` 或 `.dev.vars` 文件（已加入 `.gitignore`）。
- 公网部署务必在 `ALLOWED_GITHUB_USERS` 限定可信账号。
- 新版无状态 `ghs_` 令牌长度可达 520+ 字符，请按不透明字符串处理。

## 许可协议

[MIT](LICENSE) © 2026 jiozhaoyue
