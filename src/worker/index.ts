import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  PERM_MAX_MAP,
  PERM_RANK,
  clampLevel,
  type AppConfig,
  type AuditLog,
  type AutomationJob,
  type GlobalSettings,
  type GrantedLevel,
  type IssuedTokenRecord,
  type PermissionLevel,
  type RepoItem,
  type TokenTemplate,
  type UserInfo,
} from "../shared/types";
import { decryptSecret, encryptSecret, signGitHubAppJwt, signSession, verifySession } from "./crypto";

interface Env {
  ASSETS: Fetcher;
  GH_TOKEN_KV: KVNamespace;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  ENCRYPTION_KEY?: string;
  ALLOWED_GITHUB_USERS?: string;
  GITHUB_API_VERSION?: string;
  DEV_BYPASS_AUTH?: string;
}

interface SessionData {
  user: UserInfo;
  gh_token_enc?: string;
  exp: number;
}

interface StoreData {
  apps: AppConfig[];
  templates: TokenTemplate[];
  automations: AutomationJob[];
  tokens: IssuedTokenRecord[];
  logs: AuditLog[];
  settings: GlobalSettings;
  seq: Record<string, number>;
}

class HttpError extends Error {
  status: ContentfulStatusCode;
  constructor(status: number, message: string) {
    super(message);
    const s = status >= 400 && status <= 599 ? status : 500;
    this.status = s as ContentfulStatusCode;
  }
}

const DEFAULT_SETTINGS: GlobalSettings = {
  api_version: "2026-03-10",
  jwt_duration_min: 5,
  webhook_enabled: false,
  webhook_url: "",
  webhook_headers: {},
};

const STORE_KEY = "studio:state:v1";

function nowIso(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function getSecret(env: Env, key: "SESSION_SECRET" | "ENCRYPTION_KEY"): string {
  const val = env[key];
  if (val && val.length >= 16) return val;
  if (env.DEV_BYPASS_AUTH === "true") return "dev-local-insecure-secret-key-000000";
  throw new HttpError(500, `Missing secret: ${key}`);
}

function safeRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch (e) {
    throw new HttpError(400, `Invalid regex: ${pattern}`);
  }
}

async function loadStore(env: Env): Promise<StoreData> {
  const raw = await env.GH_TOKEN_KV.get(STORE_KEY, "json");
  const d = (raw as Partial<StoreData>) || {};
  return {
    apps: d.apps || [],
    templates: d.templates || [],
    automations: d.automations || [],
    tokens: d.tokens || [],
    logs: d.logs || [],
    settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) },
    seq: d.seq || {},
  };
}

async function saveStore(env: Env, store: StoreData): Promise<void> {
  store.logs = store.logs.slice(0, 200);
  store.tokens = store.tokens.slice(0, 120);
  await env.GH_TOKEN_KV.put(STORE_KEY, JSON.stringify(store));
}

function pushLog(store: StoreData, event: string, target: string, detail: string) {
  store.logs.unshift({ ts: nowIso(), event, target, detail });
}

function apiBase(hostname: string): string {
  const h = (hostname || "api.github.com").trim();
  if (h === "api.github.com") return "https://api.github.com";
  return h.startsWith("http") ? h.replace(/\/+$/, "") : `https://${h}/api/v3`;
}

async function ghFetch(url: string, init: RequestInit, apiVersion: string) {
  return fetch(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "gh-token-studio-worker",
      "X-GitHub-Api-Version": apiVersion || "2026-03-10",
      ...(init.headers || {}),
    },
  });
}

function extractGhErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { message?: string; errors?: Array<{ message?: string } | string> };
    const extra = Array.isArray(parsed.errors)
      ? parsed.errors
          .map((e) => (typeof e === "string" ? e : e.message || JSON.stringify(e)))
          .filter(Boolean)
          .join("; ")
      : "";
    if (parsed.message) {
      return extra ? `GitHub HTTP ${status}: ${parsed.message} | ${extra}` : `GitHub HTTP ${status}: ${parsed.message}`;
    }
  } catch {
    // fallback to raw text
  }
  return `GitHub HTTP ${status}: ${bodyText.slice(0, 300)}`;
}

async function fetchUserRepos(oauthToken: string, apiVersion: string): Promise<RepoItem[]> {
  const res = await ghFetch(
    "https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member",
    { headers: { Authorization: `Bearer ${oauthToken}` } },
    apiVersion
  );
  if (!res.ok) throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
  const data = (await res.json()) as Array<Record<string, unknown>>;
  return data.map((r) => ({
    name: String(r.name || ""),
    full_name: String(r.full_name || r.name || ""),
    private: Boolean(r.private),
    archived: Boolean(r.archived),
    fork: Boolean(r.fork),
  }));
}

async function fetchInstallationPermissions(
  app: AppConfig,
  pem: string,
  apiVersion: string,
  jwtDurationMin: number
): Promise<Record<string, GrantedLevel>> {
  if (!app.installation_id) throw new HttpError(400, "Missing installation_id");
  const appJwt = await signGitHubAppJwt(app.client_id, pem, jwtDurationMin);
  const res = await ghFetch(
    `${apiBase(app.hostname)}/app/installations/${app.installation_id}`,
    { headers: { Authorization: `Bearer ${appJwt}` } },
    apiVersion
  );
  if (!res.ok) {
    throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
  }
  const data = (await res.json()) as { permissions?: Record<string, string> };
  const out: Record<string, GrantedLevel> = {};
  for (const [k, v] of Object.entries(data.permissions || {})) {
    if (v === "read" || v === "write" || v === "admin") {
      out[k] = v;
    }
  }
  return out;
}

function clampPermissions(
  requested: Record<string, PermissionLevel>,
  granted: Record<string, GrantedLevel> | null
): { permissions: Record<string, GrantedLevel>; clampedCount: number } {
  const out: Record<string, GrantedLevel> = {};
  let clampedCount = 0;
  for (const [k, rawVal] of Object.entries(requested || {})) {
    if (rawVal !== "read" && rawVal !== "write" && rawVal !== "admin") continue;
    let maxAllowed: GrantedLevel | undefined = granted ? granted[k] : PERM_MAX_MAP[k];
    if (granted && maxAllowed && PERM_MAX_MAP[k] && PERM_RANK[PERM_MAX_MAP[k]] < PERM_RANK[maxAllowed]) {
      maxAllowed = PERM_MAX_MAP[k];
    }
    if (!maxAllowed) {
      if (granted) {
        clampedCount++;
        continue;
      }
      // unknown custom key without live grant info: pass through
      out[k] = rawVal;
      continue;
    }
    const finalLevel = clampLevel(rawVal, maxAllowed);
    if (finalLevel) {
      if (finalLevel !== rawVal) clampedCount++;
      out[k] = finalLevel as GrantedLevel;
    } else {
      clampedCount++;
    }
  }
  return { permissions: out, clampedCount };
}

function filterReposByRegex(
  repos: RepoItem[],
  opts: { include_regex?: string; exclude_regex?: string; visibility?: string; exclude_archived?: boolean; exclude_forks?: boolean }
): string[] {
  const inc = opts.include_regex ? safeRegex(opts.include_regex) : null;
  const exc = opts.exclude_regex ? safeRegex(opts.exclude_regex) : null;
  const out: string[] = [];
  for (const r of repos) {
    if (opts.exclude_archived && r.archived) continue;
    if (opts.exclude_forks && r.fork) continue;
    if (opts.visibility === "private" && !r.private) continue;
    if (opts.visibility === "public" && r.private) continue;
    if (inc && !inc.test(r.name) && !inc.test(r.full_name)) continue;
    if (exc && (exc.test(r.name) || exc.test(r.full_name))) continue;
    out.push(r.name);
  }
  return Array.from(new Set(out)).sort();
}

function computeTtlSec(tpl: TokenTemplate): number {
  const v = Math.max(1, Number(tpl.ttl_value || 30));
  if (tpl.ttl_unit === "seconds") return v;
  if (tpl.ttl_unit === "hours") return v * 3600;
  return v * 60;
}

function computeNextRunIso(job: AutomationJob, from: Date): string {
  if (job.trigger_type === "interval") {
    const v = Math.max(1, Number(job.interval_value || 60));
    const ms = job.interval_unit === "days" ? v * 86400000 : job.interval_unit === "hours" ? v * 3600000 : v * 60000;
    return new Date(from.getTime() + ms).toISOString();
  }
  const [hh, mm] = (job.time_of_day || "09:00").split(":").map((x) => Number(x) || 0);
  const cand = new Date(from.getTime());
  cand.setUTCHours(hh, mm, 0, 0);
  if (job.trigger_type === "daily") {
    if (cand <= from) cand.setUTCDate(cand.getUTCDate() + 1);
    return cand.toISOString();
  }
  const targetWd = (Number(job.weekday || 0) + 1) % 7;
  const diff = (targetWd - cand.getUTCDay() + 7) % 7;
  cand.setUTCDate(cand.getUTCDate() + diff);
  if (cand <= from) cand.setUTCDate(cand.getUTCDate() + 7);
  return cand.toISOString();
}

function uniqueTemplateName(baseName: string, existingNames: Set<string>): string {
  const clean = baseName.replace(/-copy(-\d+)?$/, "");
  let candidate = `${clean}-copy`;
  let n = 2;
  while (existingNames.has(candidate)) {
    candidate = `${clean}-copy-${n}`;
    n++;
  }
  existingNames.add(candidate);
  return candidate;
}

function cloneTemplate(src: TokenTemplate, existingNames: Set<string>): TokenTemplate {
  return {
    ...src,
    id: crypto.randomUUID().slice(0, 12),
    name: uniqueTemplateName(src.name, existingNames),
    repositories: [...(src.repositories || [])],
    permissions: { ...(src.permissions || {}) },
  };
}

async function revokeTokenUpstream(token: string, hostname: string, apiVersion: string): Promise<void> {
  const res = await ghFetch(
    `${apiBase(hostname)}/installation/token`,
    { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
    apiVersion
  );
  if (!res.ok && res.status !== 401) {
    throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
  }
}

async function notifyWebhook(settings: GlobalSettings, payload: Record<string, unknown>) {
  if (!settings.webhook_enabled || !settings.webhook_url) return;
  try {
    await fetch(settings.webhook_url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(settings.webhook_headers || {}) },
      body: JSON.stringify(payload),
    });
  } catch {
    // ignore webhook transient error
  }
}

async function issueFromTemplate(
  env: Env,
  store: StoreData,
  tplId: string,
  trigger: string,
  oauthToken?: string
): Promise<IssuedTokenRecord> {
  const tpl = store.templates.find((t) => t.id === tplId);
  if (!tpl) throw new HttpError(404, `Template not found: ${tplId}`);
  const app = store.apps.find((a) => a.id === tpl.app_id);
  if (!app || !app.pem_encrypted) throw new HttpError(400, "Template must bind a GitHub App with PEM key");
  if (!app.installation_id) throw new HttpError(400, "GitHub App is missing installation_id");

  const encKey = getSecret(env, "ENCRYPTION_KEY");
  const pem = await decryptSecret(app.pem_encrypted, encKey);
  const apiVer = store.settings.api_version || env.GITHUB_API_VERSION || "2026-03-10";
  const jwtDur = store.settings.jwt_duration_min || 5;

  // Batch naming and regex check
  store.seq[tpl.id] = (store.seq[tpl.id] || 0) + 1;
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStr = now.toISOString().slice(11, 19).replace(/:/g, "");
  const batchName = (tpl.naming_pattern || "{template}-{date}-{seq}")
    .replaceAll("{template}", tpl.name)
    .replaceAll("{date}", dateStr)
    .replaceAll("{time}", timeStr)
    .replaceAll("{seq}", String(store.seq[tpl.id]));

  if (tpl.name_regex && !safeRegex(tpl.name_regex).test(batchName)) {
    throw new HttpError(400, `Batch name '${batchName}' does not match ${tpl.name_regex}`);
  }

  // Target repositories
  let repos: string[] = [];
  if (tpl.repo_mode === "manual") {
    repos = (tpl.repositories || []).map((r) => r.trim().split("/").pop() || "").filter(Boolean);
  } else if (tpl.repo_mode === "regex") {
    if (!oauthToken) {
      repos = (tpl.repositories || []).map((r) => r.trim().split("/").pop() || "").filter(Boolean);
    } else {
      const all = await fetchUserRepos(oauthToken, apiVer);
      repos = filterReposByRegex(all, {
        include_regex: tpl.repo_include_regex,
        exclude_regex: tpl.repo_exclude_regex,
        visibility: tpl.repo_visibility,
        exclude_archived: tpl.exclude_archived,
        exclude_forks: tpl.exclude_forks,
      });
    }
    if (!repos.length) throw new HttpError(400, "No repositories matched regex filter");
  }

  // Fetch real granted permissions from GitHub installation to clamp automatically
  let grantedPerms: Record<string, GrantedLevel> | null = null;
  try {
    grantedPerms = await fetchInstallationPermissions(app, pem, apiVer, jwtDur);
  } catch (e) {
    pushLog(store, "perm_probe_skip", app.name, e instanceof Error ? e.message : String(e));
  }

  const { permissions: cleanPerms, clampedCount } = clampPermissions(tpl.permissions || {}, grantedPerms);

  // Revoke previous active tokens of same template
  if (tpl.revoke_previous) {
    for (const prev of store.tokens.filter((x) => x.template_id === tpl.id && !x.revoked)) {
      try {
        await revokeTokenUpstream(prev.token, prev.hostname, apiVer);
        prev.revoked = true;
        pushLog(store, "auto_revoke_prev", prev.batch_name, "Revoked before re-issue");
      } catch (e) {
        pushLog(store, "revoke_error", prev.batch_name, e instanceof Error ? e.message : String(e));
      }
    }
  }

  const appJwt = await signGitHubAppJwt(app.client_id, pem, jwtDur);
  const body: Record<string, unknown> = {};
  if (repos.length) body.repositories = repos;
  if (Object.keys(cleanPerms).length) body.permissions = cleanPerms;

  const res = await ghFetch(
    `${apiBase(app.hostname)}/app/installations/${app.installation_id}/access_tokens`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${appJwt}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    apiVer
  );
  if (!res.ok) {
    throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
  }
  const data = (await res.json()) as {
    token: string;
    expires_at: string;
    permissions?: Record<string, string>;
    repositories?: Array<{ name: string }>;
  };

  let autoRevokeAt: string | null = null;
  let rotateUntilTs: number | null = null;
  let nextRotateTs: number | null = null;
  if (tpl.expiry_mode === "auto_revoke") {
    autoRevokeAt = new Date(Date.now() + computeTtlSec(tpl) * 1000).toISOString();
  } else if (tpl.expiry_mode === "auto_rotate") {
    const totalSec = computeTtlSec(tpl);
    const rotMin = Math.max(1, Math.min(55, Number(tpl.rotate_interval_min || 45)));
    rotateUntilTs = Date.now() + totalSec * 1000;
    nextRotateTs = Date.now() + rotMin * 60000;
    autoRevokeAt = new Date(Date.now() + Math.min(totalSec, rotMin * 60 + 60) * 1000).toISOString();
  }

  const rec: IssuedTokenRecord = {
    id: crypto.randomUUID().slice(0, 12),
    template_id: tpl.id,
    template_name: tpl.name,
    batch_name: batchName,
    hostname: app.hostname || "api.github.com",
    token: data.token,
    issued_at: nowIso(),
    expires_at: data.expires_at,
    auto_revoke_at: autoRevokeAt,
    rotate_until_ts: rotateUntilTs,
    next_rotate_ts: nextRotateTs,
    permissions: data.permissions || cleanPerms,
    clamped_count: clampedCount || undefined,
    repositories: (data.repositories || []).map((r) => r.name).length ? (data.repositories || []).map((r) => r.name) : repos,
    revoked: false,
    trigger,
  };
  store.tokens.unshift(rec);
  pushLog(
    store,
    "issue",
    batchName,
    `trigger=${trigger}, repos=${rec.repositories.length || "all"}, perms=${Object.keys(rec.permissions).length}, clamped=${clampedCount}`
  );
  await notifyWebhook(store.settings, {
    event: "token_issued",
    batch_name: batchName,
    template: tpl.name,
    expires_at: rec.expires_at,
    clamped_count: clampedCount,
  });
  return rec;
}

type AppBindings = { Bindings: Env; Variables: { session: SessionData | null } };
const app = new Hono<AppBindings>();
type AppContext = Context<AppBindings>;

// Global error handler: never leak raw plain-text Internal Server Error
app.onError((err, c) => {
  const status: ContentfulStatusCode = err instanceof HttpError ? err.status : 500;
  const message = err instanceof Error ? err.message : String(err);
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: message }, status);
  }
  return c.text(message, status);
});

async function handleOAuthCallback(c: AppContext) {
  const url = new URL(c.req.url);
  const origin = url.origin;
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    return c.text(`GitHub OAuth error: ${oauthError} ${url.searchParams.get("error_description") || ""}`.trim(), 400);
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const savedState = getCookie(c, "gh_oauth_state");
  deleteCookie(c, "gh_oauth_state", { path: "/" });
  if (!code || !state || !savedState || state !== savedState) {
    return c.text("OAuth state validation failed", 400);
  }

  let tokenJson: { access_token?: string; error_description?: string };
  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: c.env.GITHUB_OAUTH_CLIENT_ID,
        client_secret: c.env.GITHUB_OAUTH_CLIENT_SECRET,
        code,
        redirect_uri: `${origin}/auth/callback`,
      }),
    });
    tokenJson = (await tokenRes.json()) as { access_token?: string; error_description?: string };
  } catch (e) {
    return c.text(`OAuth token exchange error: ${e instanceof Error ? e.message : String(e)}`, 502);
  }
  if (!tokenJson.access_token) return c.text(`OAuth token exchange failed: ${tokenJson.error_description || "unknown"}`, 400);

  const userRes = await ghFetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${tokenJson.access_token}` } }, "2026-03-10");
  if (!userRes.ok) return c.text("Failed to fetch GitHub user", 401);
  const u = (await userRes.json()) as UserInfo;

  const allowed = (c.env.ALLOWED_GITHUB_USERS || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length && !allowed.includes(u.login.toLowerCase())) {
    return c.text(`403 Forbidden: ${u.login}`, 403);
  }

  const encKey = getSecret(c.env, "ENCRYPTION_KEY");
  const sessSecret = getSecret(c.env, "SESSION_SECRET");
  const sessionToken = await signSession(
    {
      user: { login: u.login, avatar_url: u.avatar_url, name: u.name || u.login },
      gh_token_enc: await encryptSecret(tokenJson.access_token, encKey),
      exp: Date.now() + 7 * 86400000,
    },
    sessSecret
  );
  setCookie(c, "gh_studio_session", sessionToken, {
    httpOnly: true,
    secure: origin.startsWith("https"),
    sameSite: "Lax",
    path: "/",
    maxAge: 7 * 86400,
  });
  c.header("Cache-Control", "no-store");
  return c.redirect("/");
}

app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/auth/")) {
    c.header("Cache-Control", "no-store");
  }
  if (c.env.DEV_BYPASS_AUTH === "true") {
    c.set("session", {
      user: { login: (c.env.ALLOWED_GITHUB_USERS || "jiozhaoyue").split(",")[0].trim(), avatar_url: "", name: "Local Dev" },
      exp: Date.now() + 86400000,
    });
    return next();
  }
  const cookie = getCookie(c, "gh_studio_session");
  if (cookie && c.env.SESSION_SECRET) {
    try {
      const sess = await verifySession<SessionData>(cookie, c.env.SESSION_SECRET);
      c.set("session", sess);
    } catch {
      c.set("session", null);
    }
  } else {
    c.set("session", null);
  }
  return next();
});

app.get("/auth/login", async (c) => {
  const url = new URL(c.req.url);
  if (url.searchParams.has("code") && url.searchParams.has("state")) {
    return handleOAuthCallback(c);
  }
  if (c.get("session")) return c.redirect("/");
  if (!c.env.GITHUB_OAUTH_CLIENT_ID) return c.text("Missing GITHUB_OAUTH_CLIENT_ID", 500);
  const state = crypto.randomUUID();
  const origin = url.origin;
  setCookie(c, "gh_oauth_state", state, { httpOnly: true, secure: origin.startsWith("https"), sameSite: "Lax", path: "/", maxAge: 600 });
  const redirect = new URL("https://github.com/login/oauth/authorize");
  redirect.searchParams.set("client_id", c.env.GITHUB_OAUTH_CLIENT_ID);
  redirect.searchParams.set("redirect_uri", `${origin}/auth/callback`);
  redirect.searchParams.set("scope", "read:user repo");
  redirect.searchParams.set("state", state);
  return c.redirect(redirect.toString());
});

app.get("/auth/callback", (c) => handleOAuthCallback(c));
app.get("/auth/callback/", (c) => handleOAuthCallback(c));

app.post("/auth/logout", (c) => {
  deleteCookie(c, "gh_studio_session", { path: "/" });
  return c.json({ ok: true });
});

app.get("/api/me", (c) => {
  const sess = c.get("session");
  if (!sess) return c.json({ authenticated: false }, 401);
  return c.json({ authenticated: true, user: sess.user });
});

app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/me") return next();
  if (!c.get("session")) return c.json({ error: "Unauthorized" }, 401);
  return next();
});

async function getOAuthToken(c: { env: Env; get: (k: "session") => SessionData | null }): Promise<string | undefined> {
  const sess = c.get("session");
  if (!sess?.gh_token_enc) return undefined;
  return decryptSecret(sess.gh_token_enc, getSecret(c.env, "ENCRYPTION_KEY"));
}

app.get("/api/state", async (c) => {
  const store = await loadStore(c.env);
  return c.json({
    user: c.get("session")?.user,
    apps: store.apps.map(({ pem_encrypted: _p, ...rest }) => rest),
    templates: store.templates,
    automations: store.automations,
    issued_tokens: store.tokens,
    logs: store.logs,
    settings: store.settings,
  });
});

app.get("/api/repos", async (c) => {
  const tok = await getOAuthToken(c);
  if (!tok) return c.json([]);
  const store = await loadStore(c.env);
  return c.json(await fetchUserRepos(tok, store.settings.api_version));
});

app.post("/api/repos/preview", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  const tok = await getOAuthToken(c);
  if (!tok) return c.json({ matches: [] });
  const store = await loadStore(c.env);
  const repos = await fetchUserRepos(tok, store.settings.api_version);
  return c.json({ matches: filterReposByRegex(repos, body) });
});

// Apps CRUD + live permissions probe
app.get("/api/apps/:id/permissions", async (c) => {
  const store = await loadStore(c.env);
  const item = store.apps.find((a) => a.id === c.req.param("id"));
  if (!item || !item.pem_encrypted) throw new HttpError(404, "App or PEM not found");
  const pem = await decryptSecret(item.pem_encrypted, getSecret(c.env, "ENCRYPTION_KEY"));
  const permissions = await fetchInstallationPermissions(
    item,
    pem,
    store.settings.api_version || c.env.GITHUB_API_VERSION || "2026-03-10",
    store.settings.jwt_duration_min || 5
  );
  return c.json({ permissions });
});

app.post("/api/apps", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  const store = await loadStore(c.env);
  const encKey = getSecret(c.env, "ENCRYPTION_KEY");
  const item: AppConfig = {
    id: crypto.randomUUID().slice(0, 12),
    name: String(body.name || "").trim(),
    client_id: String(body.client_id || "").trim(),
    installation_id: String(body.installation_id || "").trim(),
    hostname: String(body.hostname || "api.github.com").trim(),
    has_pem: Boolean(body.pem_content),
    pem_encrypted: body.pem_content ? await encryptSecret(String(body.pem_content), encKey) : undefined,
  };
  if (!item.name || !item.client_id) return c.json({ error: "Name and Client/App ID required" }, 400);
  store.apps.push(item);
  pushLog(store, "app_create", item.name, `ID=${item.client_id}`);
  await saveStore(c.env, store);
  const { pem_encrypted: _p, ...pub } = item;
  return c.json(pub);
});

app.put("/api/apps/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as Record<string, any>;
  const store = await loadStore(c.env);
  const item = store.apps.find((a) => a.id === id);
  if (!item) return c.json({ error: "App not found" }, 404);
  if (body.name !== undefined) item.name = String(body.name).trim();
  if (body.client_id !== undefined) item.client_id = String(body.client_id).trim();
  if (body.installation_id !== undefined) item.installation_id = String(body.installation_id).trim();
  if (body.hostname !== undefined) item.hostname = String(body.hostname).trim() || "api.github.com";
  if (body.pem_content) {
    item.pem_encrypted = await encryptSecret(String(body.pem_content), getSecret(c.env, "ENCRYPTION_KEY"));
    item.has_pem = true;
  }
  await saveStore(c.env, store);
  const { pem_encrypted: _p, ...pub } = item;
  return c.json(pub);
});

app.delete("/api/apps/:id", async (c) => {
  const id = c.req.param("id");
  const store = await loadStore(c.env);
  store.apps = store.apps.filter((a) => a.id !== id);
  await saveStore(c.env, store);
  return c.json({ ok: true });
});

app.post("/api/installations/detect", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  const store = await loadStore(c.env);
  let pem = String(body.pem_content || "");
  if (!pem && body.app_id) {
    const existing = store.apps.find((a) => a.id === body.app_id);
    if (existing?.pem_encrypted) pem = await decryptSecret(existing.pem_encrypted, getSecret(c.env, "ENCRYPTION_KEY"));
  }
  if (!pem) return c.json({ error: "PEM key required" }, 400);
  const jwt = await signGitHubAppJwt(String(body.client_id || ""), pem, store.settings.jwt_duration_min || 5);
  const res = await ghFetch(
    `${apiBase(String(body.hostname || "api.github.com"))}/app/installations`,
    { headers: { Authorization: `Bearer ${jwt}` } },
    store.settings.api_version
  );
  if (!res.ok) return c.json({ error: extractGhErrorMessage(res.status, await res.text()) }, 400);
  const list = (await res.json()) as Array<{ id: number; account?: { login?: string }; repository_selection?: string }>;
  return c.json(list.map((i) => ({ id: String(i.id), account: i.account?.login || "", repository_selection: i.repository_selection || "" })));
});

// Templates CRUD + Duplicate + Import + Batch
app.post("/api/templates", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  if (!body.name?.trim()) return c.json({ error: "Template name required" }, 400);
  if (body.repo_include_regex) safeRegex(body.repo_include_regex);
  if (body.repo_exclude_regex) safeRegex(body.repo_exclude_regex);
  if (body.name_regex) safeRegex(body.name_regex);
  const store = await loadStore(c.env);
  const item: TokenTemplate = {
    id: crypto.randomUUID().slice(0, 12),
    name: String(body.name).trim(),
    app_id: String(body.app_id || ""),
    description: String(body.description || ""),
    naming_pattern: String(body.naming_pattern || "{template}-{date}-{seq}"),
    name_regex: String(body.name_regex || ""),
    expiry_mode: body.expiry_mode || "natural",
    ttl_value: Math.max(1, Number(body.ttl_value || 30)),
    ttl_unit: body.ttl_unit || "minutes",
    rotate_interval_min: Math.max(1, Math.min(55, Number(body.rotate_interval_min || 45))),
    revoke_previous: body.revoke_previous !== false,
    repo_mode: body.repo_mode || "all",
    repo_visibility: body.repo_visibility || "all",
    repo_include_regex: String(body.repo_include_regex || ""),
    repo_exclude_regex: String(body.repo_exclude_regex || ""),
    exclude_archived: body.exclude_archived !== false,
    exclude_forks: Boolean(body.exclude_forks),
    repositories: Array.isArray(body.repositories) ? body.repositories : [],
    permissions: body.permissions || {},
  };
  store.templates.push(item);
  pushLog(store, "template_create", item.name, `mode=${item.expiry_mode}`);
  await saveStore(c.env, store);
  return c.json(item);
});

app.put("/api/templates/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as Record<string, any>;
  if (body.repo_include_regex) safeRegex(body.repo_include_regex);
  if (body.repo_exclude_regex) safeRegex(body.repo_exclude_regex);
  if (body.name_regex) safeRegex(body.name_regex);
  const store = await loadStore(c.env);
  const idx = store.templates.findIndex((t) => t.id === id);
  if (idx < 0) return c.json({ error: "Template not found" }, 404);
  store.templates[idx] = { ...store.templates[idx], ...body, id };
  pushLog(store, "template_update", store.templates[idx].name, `mode=${store.templates[idx].expiry_mode}`);
  await saveStore(c.env, store);
  return c.json(store.templates[idx]);
});

app.post("/api/templates/:id/duplicate", async (c) => {
  const store = await loadStore(c.env);
  const src = store.templates.find((t) => t.id === c.req.param("id"));
  if (!src) return c.json({ error: "Template not found" }, 404);
  const existingNames = new Set(store.templates.map((t) => t.name));
  const copy = cloneTemplate(src, existingNames);
  store.templates.push(copy);
  pushLog(store, "template_duplicate", copy.name, `from=${src.name}`);
  await saveStore(c.env, store);
  return c.json(copy);
});

app.post("/api/templates/batch-duplicate", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const store = await loadStore(c.env);
  const existingNames = new Set(store.templates.map((t) => t.name));
  const created: TokenTemplate[] = [];
  for (const id of ids || []) {
    const src = store.templates.find((t) => t.id === id);
    if (!src) continue;
    const copy = cloneTemplate(src, existingNames);
    store.templates.push(copy);
    created.push(copy);
  }
  pushLog(store, "template_batch_duplicate", `${created.length}`, "batch duplicate");
  await saveStore(c.env, store);
  return c.json({ created });
});

app.post("/api/templates/import", async (c) => {
  const payload = (await c.req.json()) as unknown;
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { templates?: unknown[] })?.templates)
      ? (payload as { templates: unknown[] }).templates
      : [];
  if (!list.length) return c.json({ error: "No templates in JSON" }, 400);
  const store = await loadStore(c.env);
  const existingNames = new Set(store.templates.map((t) => t.name));
  const defaultAppId = store.apps[0]?.id || "";
  const appIds = new Set(store.apps.map((a) => a.id));
  const imported: TokenTemplate[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, any>;
    if (b.repo_include_regex) safeRegex(String(b.repo_include_regex));
    if (b.repo_exclude_regex) safeRegex(String(b.repo_exclude_regex));
    if (b.name_regex) safeRegex(String(b.name_regex));
    let name = String(b.name || "imported").trim();
    if (existingNames.has(name)) name = uniqueTemplateName(name, existingNames);
    else existingNames.add(name);
    const appId = appIds.has(String(b.app_id || "")) ? String(b.app_id) : defaultAppId;
    const item: TokenTemplate = {
      id: crypto.randomUUID().slice(0, 12),
      name,
      app_id: appId,
      description: String(b.description || ""),
      naming_pattern: String(b.naming_pattern || "{template}-{date}-{seq}"),
      name_regex: String(b.name_regex || ""),
      expiry_mode: b.expiry_mode === "auto_revoke" || b.expiry_mode === "auto_rotate" ? b.expiry_mode : "natural",
      ttl_value: Math.max(1, Number(b.ttl_value || 30)),
      ttl_unit: b.ttl_unit === "seconds" || b.ttl_unit === "hours" ? b.ttl_unit : "minutes",
      rotate_interval_min: Math.max(1, Math.min(55, Number(b.rotate_interval_min || 45))),
      revoke_previous: b.revoke_previous !== false,
      repo_mode: b.repo_mode === "manual" || b.repo_mode === "regex" ? b.repo_mode : "all",
      repo_visibility: b.repo_visibility === "private" || b.repo_visibility === "public" ? b.repo_visibility : "all",
      repo_include_regex: String(b.repo_include_regex || ""),
      repo_exclude_regex: String(b.repo_exclude_regex || ""),
      exclude_archived: b.exclude_archived !== false,
      exclude_forks: Boolean(b.exclude_forks),
      repositories: Array.isArray(b.repositories) ? b.repositories.map(String) : [],
      permissions: b.permissions && typeof b.permissions === "object" ? b.permissions : {},
    };
    store.templates.push(item);
    imported.push(item);
  }
  pushLog(store, "template_import", `${imported.length}`, "JSON import");
  await saveStore(c.env, store);
  return c.json({ imported: imported.length, items: imported });
});

app.delete("/api/templates/:id", async (c) => {
  const id = c.req.param("id");
  const store = await loadStore(c.env);
  store.templates = store.templates.filter((t) => t.id !== id);
  await saveStore(c.env, store);
  return c.json({ ok: true });
});

app.post("/api/templates/batch-delete", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const set = new Set(ids || []);
  const store = await loadStore(c.env);
  const before = store.templates.length;
  store.templates = store.templates.filter((t) => !set.has(t.id));
  pushLog(store, "template_batch_delete", `${before - store.templates.length}`, "batch delete");
  await saveStore(c.env, store);
  return c.json({ deleted: before - store.templates.length });
});

app.post("/api/templates/batch-generate", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const store = await loadStore(c.env);
  const oauthTok = await getOAuthToken(c);
  const results: IssuedTokenRecord[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  for (const id of ids || []) {
    try {
      results.push(await issueFromTemplate(c.env, store, id, "batch-manual", oauthTok));
    } catch (e) {
      errors.push({ id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  await saveStore(c.env, store);
  return c.json({ results, errors });
});

app.post("/api/templates/:id/generate", async (c) => {
  const store = await loadStore(c.env);
  const rec = await issueFromTemplate(c.env, store, c.req.param("id"), "manual", await getOAuthToken(c));
  await saveStore(c.env, store);
  return c.json(rec);
});

// Tokens revoke
app.post("/api/tokens/revoke", async (c) => {
  const { token, hostname } = (await c.req.json()) as { token?: string; hostname?: string };
  const store = await loadStore(c.env);
  await revokeTokenUpstream(String(token), String(hostname || "api.github.com"), store.settings.api_version);
  for (const t of store.tokens) if (t.token === token) t.revoked = true;
  pushLog(store, "manual_revoke", String(token).slice(0, 12) + "...", "manual");
  await saveStore(c.env, store);
  return c.json({ ok: true });
});

app.post("/api/tokens/batch-revoke", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const set = new Set(ids || []);
  const store = await loadStore(c.env);
  let revoked = 0;
  for (const t of store.tokens) {
    if (!t.revoked && set.has(t.id)) {
      try {
        await revokeTokenUpstream(t.token, t.hostname, store.settings.api_version);
        t.revoked = true;
        revoked++;
      } catch {
        // continue
      }
    }
  }
  pushLog(store, "batch_revoke", `${revoked}`, "batch revoke");
  await saveStore(c.env, store);
  return c.json({ revoked });
});

// Automations CRUD + Run all
app.post("/api/automations", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  if (!body.name?.trim() || !body.template_id) return c.json({ error: "Name and template required" }, 400);
  const store = await loadStore(c.env);
  const item: AutomationJob = {
    id: crypto.randomUUID().slice(0, 12),
    name: String(body.name).trim(),
    template_id: String(body.template_id),
    trigger_type: body.trigger_type || "interval",
    interval_value: Math.max(1, Number(body.interval_value || 60)),
    interval_unit: body.interval_unit || "minutes",
    time_of_day: String(body.time_of_day || "09:00"),
    weekday: Number(body.weekday || 0),
    enabled: body.enabled !== false,
    notify: body.notify !== false,
    last_run_at: "",
    next_run_at: "",
  };
  item.next_run_at = computeNextRunIso(item, new Date());
  store.automations.push(item);
  pushLog(store, "automation_create", item.name, `next=${item.next_run_at}`);
  await saveStore(c.env, store);
  return c.json(item);
});

app.put("/api/automations/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as Record<string, any>;
  const store = await loadStore(c.env);
  const idx = store.automations.findIndex((a) => a.id === id);
  if (idx < 0) return c.json({ error: "Job not found" }, 404);
  store.automations[idx] = { ...store.automations[idx], ...body, id };
  store.automations[idx].next_run_at = computeNextRunIso(store.automations[idx], new Date());
  await saveStore(c.env, store);
  return c.json(store.automations[idx]);
});

app.delete("/api/automations/:id", async (c) => {
  const id = c.req.param("id");
  const store = await loadStore(c.env);
  store.automations = store.automations.filter((a) => a.id !== id);
  await saveStore(c.env, store);
  return c.json({ ok: true });
});

app.post("/api/automations/:id/run", async (c) => {
  const store = await loadStore(c.env);
  const job = store.automations.find((a) => a.id === c.req.param("id"));
  if (!job) return c.json({ error: "Job not found" }, 404);
  const rec = await issueFromTemplate(c.env, store, job.template_id, `manual-job:${job.name}`, await getOAuthToken(c));
  job.last_run_at = nowIso();
  await saveStore(c.env, store);
  return c.json(rec);
});

app.post("/api/automations/run-all", async (c) => {
  const store = await loadStore(c.env);
  const oauthTok = await getOAuthToken(c);
  const results: IssuedTokenRecord[] = [];
  const errors: Array<{ job: string; error: string }> = [];
  for (const job of store.automations.filter((j) => j.enabled)) {
    try {
      const rec = await issueFromTemplate(c.env, store, job.template_id, `batch-job:${job.name}`, oauthTok);
      job.last_run_at = nowIso();
      results.push(rec);
    } catch (e) {
      errors.push({ job: job.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  await saveStore(c.env, store);
  return c.json({ results, errors });
});

// Settings
app.put("/api/settings", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  const store = await loadStore(c.env);
  store.settings = {
    api_version: String(body.api_version || "2026-03-10").trim(),
    jwt_duration_min: Math.max(1, Math.min(10, Number(body.jwt_duration_min || 5))),
    webhook_enabled: Boolean(body.webhook_enabled),
    webhook_url: String(body.webhook_url || "").trim(),
    webhook_headers: body.webhook_headers || {},
  };
  await saveStore(c.env, store);
  return c.json(store.settings);
});

// Static assets
app.get("/", (c) => {
  if (c.req.query("code") && c.req.query("state")) return handleOAuthCallback(c);
  return c.env.ASSETS.fetch(c.req.raw);
});
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext) {
    const store = await loadStore(env);
    const now = new Date();
    const nowTs = now.getTime();
    let dirty = false;

    for (const tok of store.tokens.filter((x) => !x.revoked)) {
      if (tok.next_rotate_ts && tok.rotate_until_ts && nowTs >= tok.next_rotate_ts && nowTs < tok.rotate_until_ts) {
        tok.next_rotate_ts = null;
        try {
          const next = await issueFromTemplate(env, store, tok.template_id, "cron-rotate");
          next.rotate_until_ts = tok.rotate_until_ts;
          dirty = true;
        } catch (e) {
          pushLog(store, "cron_rotate_error", tok.batch_name, e instanceof Error ? e.message : String(e));
          dirty = true;
        }
      }
      if (tok.auto_revoke_at && !tok.revoked && nowTs >= new Date(tok.auto_revoke_at).getTime()) {
        try {
          await revokeTokenUpstream(tok.token, tok.hostname, store.settings.api_version);
          tok.revoked = true;
          pushLog(store, "cron_auto_revoke", tok.batch_name, "auto revoked");
          await notifyWebhook(store.settings, { event: "token_revoked", batch_name: tok.batch_name });
        } catch (e) {
          pushLog(store, "cron_revoke_error", tok.batch_name, e instanceof Error ? e.message : String(e));
        }
        tok.auto_revoke_at = null;
        dirty = true;
      }
    }

    for (const job of store.automations) {
      if (!job.enabled) continue;
      if (!job.next_run_at || nowTs >= new Date(job.next_run_at).getTime()) {
        job.last_run_at = nowIso();
        job.next_run_at = computeNextRunIso(job, now);
        dirty = true;
        try {
          await issueFromTemplate(env, store, job.template_id, `cron:${job.name}`);
        } catch (e) {
          pushLog(store, "cron_job_error", job.name, e instanceof Error ? e.message : String(e));
        }
      }
    }

    if (dirty) await saveStore(env, store);
  },
};
