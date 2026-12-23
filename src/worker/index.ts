import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  PERM_MAX_MAP,
  PERM_RANK,
  clampLevel,
  type AdminPolicy,
  type AppConfig,
  type GrantedLevel,
  type IssuedTokenRecord,
  type PermissionLevel,
  type QuotaUsage,
  type RepoItem,
  type TokenTemplate,
  type UserInfo,
} from "../shared/types";
import {
  decryptTenantSecret,
  encryptSecret,
  decryptSecret,
  encryptTenantSecret,
  signGitHubAppJwt,
  signSession,
  verifySession,
} from "./crypto";
import {
  acquireGuardSlot,
  computeTtlSec,
  getAdminLogins,
  indexProxyToken,
  isAdminLogin,
  loadAdminPolicy,
  loadCronActiveTenants,
  loadLegacyStoreRaw,
  loadTenantRegistry,
  getTenantRevokedAfter,
  kickTenantSession,
  loadTenantStore,
  lookupProxyTokenIndex,
  normalizeJob,
  normalizeTemplate,
  pruneMap,
  removeProxyTokenIndex,
  saveAdminPolicy,
  saveLegacyStoreRaw,
  saveTenantStore,
  todayUtcDate,
  touchTenantRegistry,
  type StoreData,
  type WorkerEnv,
} from "./storage";

interface SessionData {
  tenant_id: string;
  user: UserInfo;
  gh_token_enc?: string;
  iat: number;
  exp: number; // 0 means persistent until GitHub revokes or admin kicks
  cookie_refreshed_at?: number;
}

class HttpError extends Error {
  status: ContentfulStatusCode;
  constructor(status: number, message: string) {
    super(message);
    const s = status >= 400 && status <= 599 ? status : 500;
    this.status = s as ContentfulStatusCode;
  }
}

const MAX_AUTO_REVOKE_SEC = 59 * 60;
const MAX_LEASE_SEC = 365 * 86400;

// In-isolate hot caches (zero KV cost, eliminates GitHub/KV bottlenecks)
const repoListCache = new Map<string, { ts: number; items: RepoItem[] }>();
const installMetaTokenCache = new Map<string, { token: string; expMs: number }>();
const upstreamProxyCache = new Map<string, { token: string; expires_at: string; expMs: number }>();
const githubAuthCheckCache = new Map<string, { ts: number; valid: boolean }>();
const MAX_COOKIE_AGE_SEC = 400 * 86400; // RFC 6265bis browser max (400 days)

function nowIso(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function generateProxyToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(36));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `ghts_${b64}`;
}

function getSecret(env: WorkerEnv, key: "SESSION_SECRET" | "ENCRYPTION_KEY"): string {
  const val = env[key];
  if (val && val.length >= 16) return val;
  if (env.DEV_BYPASS_AUTH === "true") return "dev-local-insecure-secret-key-000000";
  throw new HttpError(500, `Missing secret: ${key}`);
}

function safeRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    throw new HttpError(400, `Invalid regex: ${pattern}`);
  }
}

function toPublicToken(tok: IssuedTokenRecord): IssuedTokenRecord {
  const { upstream_token: _u, ...rest } = tok;
  return rest;
}

function isTokenExpired(tok: IssuedTokenRecord, nowMs = Date.now()): boolean {
  const exp = new Date(tok.expires_at).getTime();
  return !Number.isFinite(exp) || nowMs >= exp;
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
    // fallback
  }
  return `GitHub HTTP ${status}: ${bodyText.slice(0, 300)}`;
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const parts = linkHeader.split(",");
  for (const part of parts) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

function toSlimRepo(r: Record<string, unknown>): RepoItem {
  return {
    name: String(r.name || ""),
    full_name: String(r.full_name || r.name || ""),
    private: Boolean(r.private),
    archived: Boolean(r.archived),
    fork: Boolean(r.fork),
  };
}

async function decryptAppPem(app: AppConfig, env: WorkerEnv, tenantId: string): Promise<string> {
  if (!app.pem_encrypted) throw new HttpError(400, "GitHub App is missing PEM key");
  const encKey = getSecret(env, "ENCRYPTION_KEY");
  return decryptTenantSecret(app.pem_encrypted, encKey, tenantId, `pem:${app.id}`);
}

async function getInstallationMetadataToken(
  env: WorkerEnv,
  store: StoreData,
  tenantId: string,
  app: AppConfig,
  apiVersion: string
): Promise<string> {
  if (!app.installation_id) throw new HttpError(400, "GitHub App is missing installation_id");
  const cacheKey = `${tenantId}:${app.id}:${app.installation_id}`;
  const cached = installMetaTokenCache.get(cacheKey);
  if (cached && cached.expMs - Date.now() > 5 * 60_000) {
    return cached.token;
  }

  const pem = await decryptAppPem(app, env, tenantId);
  const jwtDur = store.settings.jwt_duration_min || 5;
  const appJwt = await signGitHubAppJwt(app.client_id, pem, jwtDur);

  // Request a minimal metadata:read installation token (fast, least-privilege, never expires with user OAuth)
  let res = await ghFetch(
    `${apiBase(app.hostname)}/app/installations/${app.installation_id}/access_tokens`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${appJwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ permissions: { metadata: "read" } }),
    },
    apiVersion
  );
  // Fallback: if GitHub rejects explicit metadata-only scope, mint default installation token
  if (!res.ok && (res.status === 422 || res.status === 403)) {
    res = await ghFetch(
      `${apiBase(app.hostname)}/app/installations/${app.installation_id}/access_tokens`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${appJwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      apiVersion
    );
  }
  if (!res.ok) {
    throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
  }
  const data = (await res.json()) as { token: string; expires_at: string };
  const expMs = new Date(data.expires_at).getTime();
  installMetaTokenCache.set(cacheKey, {
    token: data.token,
    expMs: Number.isFinite(expMs) ? expMs : Date.now() + 50 * 60_000,
  });
  pruneMap(installMetaTokenCache);
  return data.token;
}

async function fetchInstallationRepos(
  env: WorkerEnv,
  store: StoreData,
  tenantId: string,
  app: AppConfig,
  apiVersion: string,
  bypassCache = false
): Promise<RepoItem[]> {
  const cacheKey = `${tenantId}:${app.id}`;
  const cached = repoListCache.get(cacheKey);
  if (!bypassCache && cached && Date.now() - cached.ts < 60_000) {
    return cached.items;
  }

  const tok = await getInstallationMetadataToken(env, store, tenantId, app, apiVersion);
  const base = apiBase(app.hostname);
  const seen = new Map<string, RepoItem>();

  const fetchPages = async (perPage: number) => {
    let nextUrl: string | null = `${base}/installation/repositories?per_page=${perPage}&page=1`;
    let pages = 0;
    while (nextUrl && pages < 12) {
      pages++;
      const res = await ghFetch(nextUrl, { headers: { Authorization: `Bearer ${tok}` } }, apiVersion);
      if (!res.ok) {
        if (res.status === 401) {
          installMetaTokenCache.delete(`${tenantId}:${app.id}:${app.installation_id}`);
        }
        throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
      }
      const data = (await res.json()) as { repositories?: Array<Record<string, unknown>> };
      const list = Array.isArray(data.repositories) ? data.repositories : [];
      for (const r of list) {
        const slim = toSlimRepo(r);
        if (slim.full_name) seen.set(slim.full_name, slim);
      }
      nextUrl = parseNextLink(res.headers.get("link"));
      if (list.length < perPage) break;
    }
  };

  try {
    await fetchPages(100);
  } catch (e) {
    // Retry once with smaller page size if upstream chunked transfer hiccupped
    if (!(e instanceof HttpError)) {
      seen.clear();
      await fetchPages(50);
    } else {
      throw e;
    }
  }

  const items = Array.from(seen.values()).sort((a, b) => a.full_name.localeCompare(b.full_name));
  repoListCache.set(cacheKey, { ts: Date.now(), items });
  pruneMap(repoListCache);
  return items;
}

async function fetchUserRepos(oauthToken: string, apiVersion: string): Promise<RepoItem[]> {
  const seen = new Map<string, RepoItem>();
  let nextUrl: string | null =
    "https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=1";
  let pages = 0;
  while (nextUrl && pages < 6) {
    pages++;
    const res = await ghFetch(nextUrl, { headers: { Authorization: `Bearer ${oauthToken}` } }, apiVersion);
    if (!res.ok) throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
    const data = (await res.json()) as Array<Record<string, unknown>>;
    for (const r of data) {
      const slim = toSlimRepo(r);
      if (slim.full_name) seen.set(slim.full_name, slim);
    }
    nextUrl = parseNextLink(res.headers.get("link"));
    if (data.length < 100) break;
  }
  return Array.from(seen.values()).sort((a, b) => a.full_name.localeCompare(b.full_name));
}

async function resolveReposForContext(
  env: WorkerEnv,
  store: StoreData,
  tenantId: string,
  appId: string | undefined,
  oauthToken: string | undefined,
  bypassCache = false
): Promise<{ items: RepoItem[]; source: "installation" | "oauth" }> {
  const apiVer = store.settings.api_version || env.GITHUB_API_VERSION || "2026-03-10";
  const targetApp = appId
    ? store.apps.find((a) => a.id === appId)
    : store.apps.find((a) => a.pem_encrypted && a.installation_id);

  let installErr: Error | null = null;
  if (targetApp && targetApp.pem_encrypted && targetApp.installation_id) {
    try {
      const items = await fetchInstallationRepos(env, store, tenantId, targetApp, apiVer, bypassCache);
      return { items, source: "installation" };
    } catch (e) {
      installErr = e instanceof Error ? e : new Error(String(e));
    }
  }

  if (oauthToken) {
    try {
      const items = await fetchUserRepos(oauthToken, apiVer);
      return { items, source: "oauth" };
    } catch (e) {
      if (installErr) throw installErr;
      throw e;
    }
  }

  if (installErr) throw installErr;
  return { items: [], source: "installation" };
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

function computeTargetExpiry(tpl: TokenTemplate, nowMs = Date.now()): { expiresAtIso: string; durationSec: number } {
  if (tpl.expiry_target === "calendar") {
    const parsed = new Date(tpl.expires_on).getTime();
    if (!Number.isFinite(parsed)) {
      throw new HttpError(400, "Invalid calendar expiration date");
    }
    const diffSec = Math.floor((parsed - nowMs) / 1000);
    if (diffSec < 60) {
      throw new HttpError(400, "Calendar expiration must be at least 1 minute in the future");
    }
    if (tpl.expiry_mode === "auto_revoke" && diffSec > MAX_AUTO_REVOKE_SEC) {
      throw new HttpError(400, "Native auto-revoke limit is 59 minutes; switch to Proxy Lease for multi-hour or multi-day validity");
    }
    if (diffSec > MAX_LEASE_SEC) {
      throw new HttpError(400, "Maximum lease duration is 365 days");
    }
    return { expiresAtIso: new Date(parsed).toISOString(), durationSec: diffSec };
  }

  const durationSec = computeTtlSec(tpl.ttl_value, tpl.ttl_unit);
  if (tpl.expiry_mode === "auto_revoke" && durationSec > MAX_AUTO_REVOKE_SEC) {
    throw new HttpError(400, "Native auto-revoke limit is 59 minutes; switch to Proxy Lease for multi-hour or multi-day validity");
  }
  if (durationSec > MAX_LEASE_SEC) {
    throw new HttpError(400, "Maximum lease duration is 365 days");
  }
  return { expiresAtIso: new Date(nowMs + durationSec * 1000).toISOString(), durationSec };
}

function computeNextRunIso(job: ReturnType<typeof normalizeJob>, from: Date): string {
  if (job.trigger_type === "interval") {
    const v = Math.max(1, Number(job.interval_value || 60));
    const ms = job.interval_unit === "days" ? v * 86400000 : job.interval_unit === "hours" ? v * 3600000 : v * 60000;
    return new Date(from.getTime() + ms).toISOString();
  }
  const offsetMin = Number.isFinite(job.timezone_offset_min) ? job.timezone_offset_min : 0;
  const [hh, mm] = (job.time_of_day || "09:00").split(":").map((x) => Number(x) || 0);

  if (job.trigger_type === "once") {
    if (!job.run_date) {
      throw new HttpError(400, "Run date is required for one-time jobs");
    }
    const [y, m, d] = job.run_date.split("-").map((x) => Number(x) || 0);
    if (!y || !m || !d) {
      throw new HttpError(400, "Invalid run date format, expected YYYY-MM-DD");
    }
    const utcMs = Date.UTC(y, m - 1, d, hh, mm, 0, 0) + offsetMin * 60000;
    return new Date(utcMs).toISOString();
  }

  const localNowMs = from.getTime() - offsetMin * 60000;
  const localCand = new Date(localNowMs);
  localCand.setUTCHours(hh, mm, 0, 0);

  if (job.trigger_type === "daily") {
    if (localCand.getTime() <= localNowMs) localCand.setUTCDate(localCand.getUTCDate() + 1);
    return new Date(localCand.getTime() + offsetMin * 60000).toISOString();
  }

  const targetWd = (Number(job.weekday || 0) + 1) % 7;
  const diff = (targetWd - localCand.getUTCDay() + 7) % 7;
  localCand.setUTCDate(localCand.getUTCDate() + diff);
  if (localCand.getTime() <= localNowMs) localCand.setUTCDate(localCand.getUTCDate() + 7);
  return new Date(localCand.getTime() + offsetMin * 60000).toISOString();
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
  if (!token || token.startsWith("ghts_")) return;
  const res = await ghFetch(
    `${apiBase(hostname)}/installation/token`,
    { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
    apiVersion
  );
  if (!res.ok && res.status !== 401) {
    throw new HttpError(res.status, extractGhErrorMessage(res.status, await res.text()));
  }
}

async function notifyWebhook(settings: StoreData["settings"], payload: Record<string, unknown>) {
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

async function mintUpstreamGithubToken(
  env: WorkerEnv,
  store: StoreData,
  tenantId: string,
  app: AppConfig,
  repos: string[],
  requestedPerms: Record<string, PermissionLevel>
): Promise<{
  token: string;
  expires_at: string;
  permissions: Record<string, string>;
  repositories: string[];
  clampedCount: number;
}> {
  if (!app.pem_encrypted) throw new HttpError(400, "GitHub App is missing PEM key");
  if (!app.installation_id) throw new HttpError(400, "GitHub App is missing installation_id");

  const pem = await decryptAppPem(app, env, tenantId);
  const apiVer = store.settings.api_version || env.GITHUB_API_VERSION || "2026-03-10";
  const jwtDur = store.settings.jwt_duration_min || 5;

  let grantedPerms: Record<string, GrantedLevel> | null = null;
  try {
    grantedPerms = await fetchInstallationPermissions(app, pem, apiVer, jwtDur);
  } catch (e) {
    pushLog(store, "perm_probe_skip", app.name, e instanceof Error ? e.message : String(e));
  }

  const { permissions: cleanPerms, clampedCount } = clampPermissions(requestedPerms || {}, grantedPerms);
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

  return {
    token: data.token,
    expires_at: data.expires_at,
    permissions: data.permissions || cleanPerms,
    repositories: (data.repositories || []).map((r) => r.name).length
      ? (data.repositories || []).map((r) => r.name)
      : repos,
    clampedCount,
  };
}

function getDailyIssues(store: StoreData): number {
  const today = todayUtcDate();
  if (store.daily_issue_date !== today) {
    store.daily_issue_date = today;
    store.daily_issues = 0;
  }
  return store.daily_issues || 0;
}

function buildQuotaUsage(store: StoreData, policy: AdminPolicy): QuotaUsage {
  const activeTokens = store.tokens.filter((t) => !t.revoked && !isTokenExpired(t)).length;
  return {
    apps: store.apps.length,
    max_apps: policy.max_apps_per_user,
    templates: store.templates.length,
    max_templates: policy.max_templates_per_user,
    tokens: activeTokens,
    max_tokens: policy.max_tokens_per_user,
    daily_issues: getDailyIssues(store),
    daily_issue_limit: policy.daily_issue_limit,
    rate_limit_rpm: policy.rate_limit_rpm,
    max_concurrency: policy.max_concurrency_per_user,
  };
}

async function ensureFreshUpstreamForProxy(
  env: WorkerEnv,
  store: StoreData,
  tenantId: string,
  rec: IssuedTokenRecord,
  minRemainingMs: number,
  isLegacyStore: boolean,
  forceRefresh = false
): Promise<{ token: string; expires_at: string }> {
  const nowMs = Date.now();
  const memKey = `${tenantId}:${rec.id}`;
  if (!forceRefresh) {
    const memCached = upstreamProxyCache.get(memKey);
    if (memCached && memCached.expMs - nowMs >= minRemainingMs) {
      return { token: memCached.token, expires_at: memCached.expires_at };
    }

    if (rec.upstream_token && rec.upstream_expires_at) {
      const upExp = new Date(rec.upstream_expires_at).getTime();
      if (Number.isFinite(upExp) && upExp - nowMs >= minRemainingMs) {
        upstreamProxyCache.set(memKey, { token: rec.upstream_token, expires_at: rec.upstream_expires_at, expMs: upExp });
        pruneMap(upstreamProxyCache);
        return { token: rec.upstream_token, expires_at: rec.upstream_expires_at };
      }
    }
  } else {
    upstreamProxyCache.delete(memKey);
  }

  const tpl = store.templates.find((t) => t.id === rec.template_id);
  const app = tpl ? store.apps.find((a) => a.id === tpl.app_id) : store.apps[0];
  if (!app || !app.pem_encrypted || !app.installation_id) {
    throw new HttpError(500, "Associated GitHub App, PEM key, or installation_id not found");
  }

  const permsReq: Record<string, PermissionLevel> = {};
  for (const [k, v] of Object.entries(rec.permissions || {})) {
    if (v === "read" || v === "write" || v === "admin") permsReq[k] = v;
  }

  const minted = await mintUpstreamGithubToken(env, store, tenantId, app, rec.repositories || [], permsReq);
  rec.upstream_token = minted.token;
  rec.upstream_expires_at = minted.expires_at;
  const mintedExpMs = new Date(minted.expires_at).getTime();
  upstreamProxyCache.set(memKey, {
    token: minted.token,
    expires_at: minted.expires_at,
    expMs: Number.isFinite(mintedExpMs) ? mintedExpMs : nowMs + 50 * 60_000,
  });
  pruneMap(upstreamProxyCache);
  pushLog(store, "proxy_refresh", rec.batch_name, `upstream_exp=${minted.expires_at}`);
  if (isLegacyStore) {
    await saveLegacyStoreRaw(env, store);
  } else {
    await saveTenantStore(env, tenantId, store, getSecret(env, "ENCRYPTION_KEY"));
  }
  return { token: minted.token, expires_at: minted.expires_at };
}

async function issueFromTemplate(
  env: WorkerEnv,
  store: StoreData,
  tenantId: string,
  policy: AdminPolicy,
  isAdmin: boolean,
  tplId: string,
  trigger: string,
  oauthToken?: string
): Promise<IssuedTokenRecord> {
  const dailyUsed = getDailyIssues(store);
  if (!isAdmin && dailyUsed >= policy.daily_issue_limit) {
    throw new HttpError(429, `Daily token issuance quota exceeded: ${policy.daily_issue_limit} per day`);
  }
  const activeTokens = store.tokens.filter((t) => !t.revoked && !isTokenExpired(t)).length;
  if (!isAdmin && activeTokens >= policy.max_tokens_per_user) {
    throw new HttpError(429, `Active token limit reached: ${policy.max_tokens_per_user}. Revoke or prune old tokens first`);
  }

  const tpl = store.templates.find((t) => t.id === tplId);
  if (!tpl) throw new HttpError(404, `Template not found: ${tplId}`);
  const app = store.apps.find((a) => a.id === tpl.app_id);
  if (!app || !app.pem_encrypted) throw new HttpError(400, "Template must bind a GitHub App with PEM key");
  if (!app.installation_id) throw new HttpError(400, "GitHub App is missing installation_id");

  const apiVer = store.settings.api_version || env.GITHUB_API_VERSION || "2026-03-10";

  let targetExpiry: { expiresAtIso: string; durationSec: number } | null = null;
  if (tpl.expiry_mode === "proxy_lease" || tpl.expiry_mode === "auto_revoke") {
    targetExpiry = computeTargetExpiry(tpl);
  }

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

  // Target repositories: regex mode uses GitHub App installation repos directly (works even in Cron!)
  let repos: string[] = [];
  if (tpl.repo_mode === "manual") {
    repos = (tpl.repositories || []).map((r) => r.trim().split("/").pop() || "").filter(Boolean);
  } else if (tpl.repo_mode === "regex") {
    const { items: all } = await resolveReposForContext(env, store, tenantId, app.id, oauthToken);
    repos = filterReposByRegex(all, {
      include_regex: tpl.repo_include_regex,
      exclude_regex: tpl.repo_exclude_regex,
      visibility: tpl.repo_visibility,
      exclude_archived: tpl.exclude_archived,
      exclude_forks: tpl.exclude_forks,
    });
    if (!repos.length) throw new HttpError(400, "No repositories matched regex filter");
  }

  const minted = await mintUpstreamGithubToken(env, store, tenantId, app, repos, tpl.permissions || {});

  if (tpl.revoke_previous) {
    for (const prev of store.tokens.filter((x) => x.template_id === tpl.id && !x.revoked)) {
      try {
        if (prev.token_kind === "proxy") {
          if (prev.upstream_token) {
            await revokeTokenUpstream(prev.upstream_token, prev.hostname, apiVer);
          }
          await removeProxyTokenIndex(env, prev.token);
          upstreamProxyCache.delete(`${tenantId}:${prev.id}`);
          prev.revoked = true;
          pushLog(store, "auto_revoke_prev", prev.batch_name, "proxy lease revoked");
        } else {
          await revokeTokenUpstream(prev.token, prev.hostname, apiVer);
          prev.revoked = true;
          pushLog(store, "auto_revoke_prev", prev.batch_name, "native token revoked");
        }
      } catch (e) {
        prev.revoked = true;
        pushLog(store, "revoke_error", prev.batch_name, e instanceof Error ? e.message : String(e));
      }
    }
  }

  let rec: IssuedTokenRecord;
  if (tpl.expiry_mode === "proxy_lease" && targetExpiry) {
    rec = {
      id: crypto.randomUUID().slice(0, 12),
      token_kind: "proxy",
      template_id: tpl.id,
      template_name: tpl.name,
      batch_name: batchName,
      hostname: app.hostname || "api.github.com",
      token: generateProxyToken(),
      issued_at: nowIso(),
      expires_at: targetExpiry.expiresAtIso,
      auto_revoke_at: null,
      upstream_token: minted.token,
      upstream_expires_at: minted.expires_at,
      permissions: minted.permissions,
      clamped_count: minted.clampedCount || undefined,
      repositories: minted.repositories,
      revoked: false,
      trigger,
    };
    await indexProxyToken(env, rec.token, tenantId, rec.id, rec.expires_at);
  } else {
    const autoRevokeAt = tpl.expiry_mode === "auto_revoke" && targetExpiry ? targetExpiry.expiresAtIso : null;
    rec = {
      id: crypto.randomUUID().slice(0, 12),
      token_kind: "native",
      template_id: tpl.id,
      template_name: tpl.name,
      batch_name: batchName,
      hostname: app.hostname || "api.github.com",
      token: minted.token,
      issued_at: nowIso(),
      expires_at: autoRevokeAt || minted.expires_at,
      auto_revoke_at: autoRevokeAt,
      permissions: minted.permissions,
      clamped_count: minted.clampedCount || undefined,
      repositories: minted.repositories,
      revoked: false,
      trigger,
    };
  }

  store.tokens.unshift(rec);
  store.daily_issues = dailyUsed + 1;
  pushLog(
    store,
    rec.token_kind === "proxy" ? "proxy_issue" : "issue",
    batchName,
    `trigger=${trigger}, kind=${rec.token_kind}, repos=${rec.repositories.length || "all"}, perms=${Object.keys(rec.permissions).length}, clamped=${minted.clampedCount}`
  );
  await notifyWebhook(store.settings, {
    event: "token_issued",
    token_kind: rec.token_kind,
    batch_name: batchName,
    template: tpl.name,
    expires_at: rec.expires_at,
    clamped_count: minted.clampedCount,
  });
  return rec;
}

type AppBindings = { Bindings: WorkerEnv; Variables: { session: SessionData | null } };
const app = new Hono<AppBindings>();
type AppContext = Context<AppBindings>;

app.onError((err, c) => {
  const status: ContentfulStatusCode = err instanceof HttpError ? err.status : 500;
  const message = err instanceof Error ? err.message : String(err);
  if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/proxy/")) {
    return c.json({ error: message }, status);
  }
  return c.text(message, status);
});

// ==================== PROXY LEASE ENDPOINTS (O(1) MULTI-TENANT, ZERO BOTTLENECK) ====================

function extractBearerToken(req: Request): string {
  const auth = req.headers.get("Authorization") || "";
  const m = auth.match(/^(?:Bearer|token)\s+(.+)$/i);
  if (m) return m[1].trim();
  const alt = req.headers.get("X-Studio-Token");
  return alt ? alt.trim() : "";
}

async function resolveValidProxyLease(
  env: WorkerEnv,
  req: Request
): Promise<{ tenantId: string; store: StoreData; rec: IssuedTokenRecord; isLegacy: boolean }> {
  const presented = extractBearerToken(req);
  if (!presented || !presented.startsWith("ghts_")) {
    throw new HttpError(401, "Missing or invalid Studio Proxy Token");
  }

  // 1. O(1) multi-tenant index lookup
  const idx = await lookupProxyTokenIndex(env, presented);
  if (idx) {
    const store = await loadTenantStore(env, idx.tenant_id, getSecret(env, "ENCRYPTION_KEY"), false);
    const rec = store.tokens.find((t) => t.id === idx.token_id && t.token_kind === "proxy" && t.token === presented);
    if (!rec) throw new HttpError(401, "Studio Proxy Token not found");
    if (rec.revoked) throw new HttpError(401, "Studio Proxy Token has been revoked");
    if (isTokenExpired(rec)) throw new HttpError(401, `Studio Proxy Token expired at ${rec.expires_at}`);
    return { tenantId: idx.tenant_id, store, rec, isLegacy: false };
  }

  // 2. Seamless fallback for legacy single-tenant tokens before owner first re-login
  const legacy = await loadLegacyStoreRaw(env);
  if (legacy) {
    const rec = legacy.tokens.find((t) => t.token_kind === "proxy" && t.token === presented);
    if (rec) {
      if (rec.revoked) throw new HttpError(401, "Studio Proxy Token has been revoked");
      if (isTokenExpired(rec)) throw new HttpError(401, `Studio Proxy Token expired at ${rec.expires_at}`);
      return { tenantId: "legacy", store: legacy, rec, isLegacy: true };
    }
  }

  throw new HttpError(401, "Studio Proxy Token not found");
}

app.options("/proxy/*", () => {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS",
      "Access-Control-Allow-Headers": "Authorization,Content-Type,Accept,X-GitHub-Api-Version,X-Studio-Token",
    },
  });
});

app.get("/proxy/token", async (c) => {
  const policy = await loadAdminPolicy(c.env);
  const { tenantId, store, rec, isLegacy } = await resolveValidProxyLease(c.env, c.req.raw);
  const guard = await acquireGuardSlot(c.env, `proxy:${tenantId}`, policy.rate_limit_rpm * 2, policy.max_concurrency_per_user * 2);
  if (!guard.ok) {
    const blocked = guard as { ok: false; retryAfter: number; reason: string };
    c.header("Retry-After", String(blocked.retryAfter));
    return c.json({ error: blocked.reason }, 429);
  }
  try {
    const forceRefresh = c.req.query("refresh") === "1";
    const fresh = await ensureFreshUpstreamForProxy(c.env, store, tenantId, rec, 10 * 60_000, isLegacy, forceRefresh);
    c.header("Cache-Control", "no-store");
    if (c.req.query("compact") === "1") {
      return c.json({
        token: fresh.token,
        expires_at: fresh.expires_at,
        lease_expires_at: rec.expires_at,
      });
    }
    return c.json({
      token: fresh.token,
      expires_at: fresh.expires_at,
      lease_expires_at: rec.expires_at,
      batch_name: rec.batch_name,
      repositories: rec.repositories,
      permissions: rec.permissions,
    });
  } finally {
    guard.release();
  }
});

app.all("/proxy/api/*", async (c) => {
  const policy = await loadAdminPolicy(c.env);
  const { tenantId, store, rec, isLegacy } = await resolveValidProxyLease(c.env, c.req.raw);
  const guard = await acquireGuardSlot(c.env, `proxy:${tenantId}`, policy.rate_limit_rpm * 2, policy.max_concurrency_per_user * 2);
  if (!guard.ok) {
    const blocked = guard as { ok: false; retryAfter: number; reason: string };
    c.header("Retry-After", String(blocked.retryAfter));
    return c.json({ error: blocked.reason }, 429);
  }
  try {
    const fresh = await ensureFreshUpstreamForProxy(c.env, store, tenantId, rec, 5 * 60_000, isLegacy);
    const reqUrl = new URL(c.req.url);
    const subPath = reqUrl.pathname.replace(/^\/proxy\/api/, "") || "/";
    const targetUrl = `${apiBase(rec.hostname)}${subPath}${reqUrl.search}`;

    const fwdHeaders = new Headers();
    const passthrough = [
      "accept",
      "content-type",
      "if-none-match",
      "if-modified-since",
      "x-github-api-version",
    ];
    for (const h of passthrough) {
      const v = c.req.header(h);
      if (v) fwdHeaders.set(h, v);
    }
    if (!fwdHeaders.has("accept")) fwdHeaders.set("Accept", "application/vnd.github+json");
    if (!fwdHeaders.has("x-github-api-version")) {
      fwdHeaders.set("X-GitHub-Api-Version", store.settings.api_version || "2026-03-10");
    }
    fwdHeaders.set("User-Agent", "gh-token-studio-proxy");
    fwdHeaders.set("Authorization", `Bearer ${fresh.token}`);

    const method = c.req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    let upstreamRes = await fetch(targetUrl, {
      method,
      headers: fwdHeaders,
      body: hasBody ? c.req.raw.body : undefined,
    });

    if (upstreamRes.status === 401) {
      try {
        const refreshed = await ensureFreshUpstreamForProxy(c.env, store, tenantId, rec, 10 * 60_000, isLegacy, true);
        if (!hasBody) {
          fwdHeaders.set("Authorization", `Bearer ${refreshed.token}`);
          upstreamRes = await fetch(targetUrl, { method, headers: fwdHeaders });
        }
      } catch {
        // Return original 401 if forced refresh fails
      }
    }

    const respHeaders = new Headers(upstreamRes.headers);
    respHeaders.set("X-Studio-Lease-Expires-At", rec.expires_at);
    respHeaders.set("Cache-Control", "no-store");
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: respHeaders,
    });
  } finally {
    guard.release();
  }
});

// ==================== OAUTH & MULTI-TENANT SESSION ====================

async function setSessionCookie(c: AppContext, sess: SessionData, ttlSec: number) {
  const origin = new URL(c.req.url).origin;
  const sessSecret = getSecret(c.env, "SESSION_SECRET");
  const cookieMaxAge = ttlSec <= 0 ? MAX_COOKIE_AGE_SEC : Math.min(MAX_COOKIE_AGE_SEC, ttlSec);
  const token = await signSession(sess as unknown as Record<string, unknown>, sessSecret);
  setCookie(c, "gh_studio_session", token, {
    httpOnly: true,
    secure: origin.startsWith("https"),
    sameSite: "Lax",
    path: "/",
    maxAge: cookieMaxAge,
  });
}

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
  const rawUser = (await userRes.json()) as { id?: number | string; login: string; avatar_url: string; name?: string };
  const tenantId = rawUser.id ? String(rawUser.id) : rawUser.login.toLowerCase();
  const loginLower = rawUser.login.toLowerCase();

  const policy = await loadAdminPolicy(c.env);
  const admin = isAdminLogin(c.env, rawUser.login);

  if (!admin && policy.banned_users.includes(loginLower)) {
    return c.text(`403 Forbidden: Account '${rawUser.login}' is disabled by administrator`, 403);
  }
  if (!admin && policy.access_mode === "allowlist") {
    const allowedSet = new Set([...policy.allowed_users, ...getAdminLogins(c.env)]);
    if (!allowedSet.has(loginLower)) {
      return c.text(`403 Forbidden: '${rawUser.login}' is not on the allowlist`, 403);
    }
  }

  // Enforce max_users cap for brand-new non-admin users (protects Serverless Free Tier)
  const reg = await loadTenantRegistry(c.env);
  if (!admin && !reg[tenantId] && Object.keys(reg).length >= policy.max_users) {
    return c.text(`403 Service capacity reached: max ${policy.max_users} users`, 403);
  }

  await touchTenantRegistry(c.env, tenantId, {
    login: rawUser.login,
    name: rawUser.name || rawUser.login,
    avatar_url: rawUser.avatar_url || "",
  });

  const encKey = getSecret(c.env, "ENCRYPTION_KEY");
  const isPersistent = admin || policy.session_ttl_hours <= 0;
  const ttlSec = isPersistent ? 0 : Math.min(MAX_COOKIE_AGE_SEC, Math.max(3600, policy.session_ttl_hours * 3600));
  const nowMs = Date.now();
  githubAuthCheckCache.set(tenantId, { ts: nowMs, valid: true });
  pruneMap(githubAuthCheckCache);
  const sess: SessionData = {
    tenant_id: tenantId,
    user: {
      id: tenantId,
      login: rawUser.login,
      avatar_url: rawUser.avatar_url,
      name: rawUser.name || rawUser.login,
      is_admin: admin,
    },
    gh_token_enc: await encryptSecret(tokenJson.access_token, encKey),
    iat: nowMs,
    exp: isPersistent ? 0 : nowMs + ttlSec * 1000,
    cookie_refreshed_at: nowMs,
  };
  await setSessionCookie(c, sess, ttlSec);
  c.header("Cache-Control", "no-store");
  return c.redirect("/");
}

app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/auth/")) {
    c.header("Cache-Control", "no-store");
  }
  if (c.env.CF_ACCESS_REQUIRED === "true" && !c.req.path.startsWith("/proxy/")) {
    const cfEmail = c.req.header("Cf-Access-Authenticated-User-Email");
    if (!cfEmail) {
      return c.json({ error: "Cloudflare Access authentication required" }, 403);
    }
  }
  if (c.env.DEV_BYPASS_AUTH === "true") {
    const login = (c.env.ADMIN_GITHUB_USERS || c.env.ALLOWED_GITHUB_USERS || "jiozhaoyue").split(",")[0].trim();
    c.set("session", {
      tenant_id: `dev_${login.toLowerCase()}`,
      user: { id: `dev_${login.toLowerCase()}`, login, avatar_url: "", name: "Local Dev", is_admin: true },
      iat: Date.now(),
      exp: Date.now() + 86400000,
    });
    return next();
  }
  const cookie = getCookie(c, "gh_studio_session");
  if (cookie && c.env.SESSION_SECRET) {
    try {
      const sess = await verifySession<SessionData>(cookie, c.env.SESSION_SECRET);
      if (sess && sess.user?.login) {
        // Backfill tenant_id / is_admin for sessions issued before multi-tenant upgrade
        if (!sess.tenant_id) sess.tenant_id = sess.user.id || sess.user.login.toLowerCase();
        sess.user.is_admin = isAdminLogin(c.env, sess.user.login);
        c.set("session", sess);

        // 1. Check admin-initiated kick (only explicit kick invalidates session)
        const revokedAfter = await getTenantRevokedAfter(c.env, sess.tenant_id);
        if (revokedAfter > 0 && (sess.iat || 0) < revokedAfter) {
          deleteCookie(c, "gh_studio_session", { path: "/" });
          c.set("session", null);
          return next();
        }

        // 2. Lazy GitHub revocation check (only if GitHub explicitly returns 401; cached 15 min; network/5xx never kicks)
        if (sess.gh_token_enc && c.env.ENCRYPTION_KEY && c.req.path.startsWith("/api/")) {
          const cachedAuth = githubAuthCheckCache.get(sess.tenant_id);
          if (!cachedAuth || Date.now() - cachedAuth.ts > 15 * 60_000) {
            try {
              const ghTok = await decryptSecret(sess.gh_token_enc, c.env.ENCRYPTION_KEY);
              const checkRes = await ghFetch(
                "https://api.github.com/user",
                { headers: { Authorization: `Bearer ${ghTok}` } },
                "2026-03-10"
              );
              if (checkRes.status === 401) {
                githubAuthCheckCache.set(sess.tenant_id, { ts: Date.now(), valid: false });
                pruneMap(githubAuthCheckCache);
                deleteCookie(c, "gh_studio_session", { path: "/" });
                c.set("session", null);
                return next();
              }
              if (checkRes.ok) {
                githubAuthCheckCache.set(sess.tenant_id, { ts: Date.now(), valid: true });
                pruneMap(githubAuthCheckCache);
              }
            } catch {
              // Transient network error never revokes session
            }
          } else if (!cachedAuth.valid) {
            deleteCookie(c, "gh_studio_session", { path: "/" });
            c.set("session", null);
            return next();
          }
        }

        // 3. Keep browser cookie alive at max 400 days (admin always persistent; non-admin respects policy)
        const policy = await loadAdminPolicy(c.env);
        const isPersistent = Boolean(sess.user.is_admin) || policy.session_ttl_hours <= 0;
        const nowMs = Date.now();
        if (isPersistent) {
          sess.exp = 0;
          if (!sess.cookie_refreshed_at || nowMs - sess.cookie_refreshed_at > 24 * 3600_000) {
            sess.cookie_refreshed_at = nowMs;
            await setSessionCookie(c, sess, 0);
          }
        } else {
          const ttlSec = Math.min(MAX_COOKIE_AGE_SEC, Math.max(3600, policy.session_ttl_hours * 3600));
          const ttlMs = ttlSec * 1000;
          if (!sess.exp || sess.exp - nowMs < ttlMs * 0.5) {
            sess.exp = nowMs + ttlMs;
            sess.cookie_refreshed_at = nowMs;
            await setSessionCookie(c, sess, ttlSec);
          }
        }
      } else {
        c.set("session", null);
      }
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
  redirect.searchParams.set("scope", "read:user");
  redirect.searchParams.set("state", state);
  return c.redirect(redirect.toString());
});

app.get("/auth/callback", (c) => handleOAuthCallback(c));
app.get("/auth/callback/", (c) => handleOAuthCallback(c));

app.post("/auth/logout", (c) => {
  deleteCookie(c, "gh_studio_session", { path: "/" });
  return c.json({ ok: true });
});

app.get("/api/me", async (c) => {
  const sess = c.get("session");
  if (!sess) return c.json({ authenticated: false }, 401);
  const policy = await loadAdminPolicy(c.env);
  return c.json({
    authenticated: true,
    user: sess.user,
    session_expires_at: sess.exp && sess.exp > 0 ? new Date(sess.exp).toISOString() : null,
    access_mode: policy.access_mode,
  });
});

// Enforce auth, ban check, and per-tenant rate/concurrency guard on all /api/*
app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/me") return next();
  const sess = c.get("session");
  if (!sess) return c.json({ error: "Unauthorized" }, 401);

  const policy = await loadAdminPolicy(c.env);
  if (!sess.user.is_admin && policy.banned_users.includes(sess.user.login.toLowerCase())) {
    deleteCookie(c, "gh_studio_session", { path: "/" });
    return c.json({ error: "Account disabled by administrator" }, 403);
  }

  const guard = await acquireGuardSlot(
    c.env,
    `api:${sess.tenant_id}`,
    policy.rate_limit_rpm,
    policy.max_concurrency_per_user
  );
  if (!guard.ok) {
    const blocked = guard as { ok: false; retryAfter: number; reason: string };
    c.header("Retry-After", String(blocked.retryAfter));
    return c.json({ error: blocked.reason }, 429);
  }
  try {
    return await next();
  } finally {
    guard.release();
  }
});

function requireSession(c: AppContext): SessionData {
  const sess = c.get("session");
  if (!sess) throw new HttpError(401, "Unauthorized");
  return sess;
}

async function getOAuthToken(c: AppContext): Promise<string | undefined> {
  const sess = c.get("session");
  if (!sess?.gh_token_enc) return undefined;
  return decryptSecret(sess.gh_token_enc, getSecret(c.env, "ENCRYPTION_KEY"));
}

async function loadCurrentStore(c: AppContext): Promise<{ sess: SessionData; store: StoreData; policy: AdminPolicy }> {
  const sess = requireSession(c);
  const policy = await loadAdminPolicy(c.env);
  const store = await loadTenantStore(
    c.env,
    sess.tenant_id,
    getSecret(c.env, "ENCRYPTION_KEY"),
    Boolean(sess.user.is_admin)
  );
  return { sess, store, policy };
}

async function saveCurrentStore(c: AppContext, sess: SessionData, store: StoreData): Promise<void> {
  await saveTenantStore(c.env, sess.tenant_id, store, getSecret(c.env, "ENCRYPTION_KEY"));
}

// ==================== TENANT STATE & REPOS ====================

app.get("/api/state", async (c) => {
  const { sess, store, policy } = await loadCurrentStore(c);
  return c.json({
    user: sess.user,
    session_expires_at: sess.exp && sess.exp > 0 ? new Date(sess.exp).toISOString() : null,
    quota: buildQuotaUsage(store, policy),
    apps: store.apps.map(({ pem_encrypted: _p, ...rest }) => rest),
    templates: store.templates,
    automations: store.automations,
    issued_tokens: store.tokens.map(toPublicToken),
    logs: store.logs,
    settings: store.settings,
  });
});

app.get("/api/repos", async (c) => {
  const { sess, store } = await loadCurrentStore(c);
  const appId = c.req.query("app_id") || undefined;
  const bypass = c.req.query("refresh") === "1";
  const oauthTok = await getOAuthToken(c);
  const { items, source } = await resolveReposForContext(c.env, store, sess.tenant_id, appId, oauthTok, bypass);
  c.header("X-Repo-Source", source);
  return c.json(items);
});

app.post("/api/repos/preview", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  const { sess, store } = await loadCurrentStore(c);
  const oauthTok = await getOAuthToken(c);
  const { items } = await resolveReposForContext(c.env, store, sess.tenant_id, body.app_id ? String(body.app_id) : undefined, oauthTok);
  return c.json({ matches: filterReposByRegex(items, body) });
});

// ==================== APPS CRUD ====================

app.get("/api/apps/:id/permissions", async (c) => {
  const { sess, store } = await loadCurrentStore(c);
  const item = store.apps.find((a) => a.id === c.req.param("id"));
  if (!item || !item.pem_encrypted) throw new HttpError(404, "App or PEM not found");
  const pem = await decryptAppPem(item, c.env, sess.tenant_id);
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
  const { sess, store, policy } = await loadCurrentStore(c);
  if (!sess.user.is_admin && store.apps.length >= policy.max_apps_per_user) {
    return c.json({ error: `App quota reached: max ${policy.max_apps_per_user}` }, 429);
  }
  const appId = crypto.randomUUID().slice(0, 12);
  const encKey = getSecret(c.env, "ENCRYPTION_KEY");
  const item: AppConfig = {
    id: appId,
    name: String(body.name || "").trim(),
    client_id: String(body.client_id || "").trim(),
    installation_id: String(body.installation_id || "").trim(),
    hostname: String(body.hostname || "api.github.com").trim(),
    has_pem: Boolean(body.pem_content || body.pem),
    pem_encrypted: (body.pem_content || body.pem)
      ? await encryptTenantSecret(String(body.pem_content || body.pem), encKey, sess.tenant_id, `pem:${appId}`)
      : undefined,
  };
  if (!item.name || !item.client_id) return c.json({ error: "Name and Client/App ID required" }, 400);
  store.apps.push(item);
  pushLog(store, "app_create", item.name, `ID=${item.client_id}`);
  await saveCurrentStore(c, sess, store);
  const { pem_encrypted: _p, ...pub } = item;
  return c.json(pub);
});

app.put("/api/apps/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as Record<string, any>;
  const { sess, store } = await loadCurrentStore(c);
  const item = store.apps.find((a) => a.id === id);
  if (!item) return c.json({ error: "App not found" }, 404);
  if (body.name !== undefined) item.name = String(body.name).trim();
  if (body.client_id !== undefined) item.client_id = String(body.client_id).trim();
  if (body.installation_id !== undefined) item.installation_id = String(body.installation_id).trim();
  if (body.hostname !== undefined) item.hostname = String(body.hostname).trim() || "api.github.com";
  const pemInput = body.pem_content || body.pem;
  if (pemInput) {
    item.pem_encrypted = await encryptTenantSecret(
      String(pemInput),
      getSecret(c.env, "ENCRYPTION_KEY"),
      sess.tenant_id,
      `pem:${item.id}`
    );
    item.has_pem = true;
  }
  repoListCache.delete(`${sess.tenant_id}:${item.id}`);
  await saveCurrentStore(c, sess, store);
  const { pem_encrypted: _p, ...pub } = item;
  return c.json(pub);
});

app.delete("/api/apps/:id", async (c) => {
  const id = c.req.param("id");
  const { sess, store } = await loadCurrentStore(c);
  const affectedTemplates = store.templates.filter((t) => t.app_id === id).length;
  store.apps = store.apps.filter((a) => a.id !== id);
  repoListCache.delete(`${sess.tenant_id}:${id}`);
  pushLog(store, "app_delete", id, `affected_templates=${affectedTemplates}`);
  await saveCurrentStore(c, sess, store);
  return c.json({ ok: true, affected_templates: affectedTemplates });
});

app.post("/api/installations/detect", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  const { sess, store } = await loadCurrentStore(c);
  let pem = String(body.pem_content || body.pem || "");
  if (!pem && body.app_id) {
    const existing = store.apps.find((a) => a.id === body.app_id);
    if (existing?.pem_encrypted) pem = await decryptAppPem(existing, c.env, sess.tenant_id);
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

// ==================== TEMPLATES CRUD ====================

app.post("/api/templates", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  if (!body.name?.trim()) return c.json({ error: "Template name required" }, 400);
  if (body.repo_include_regex) safeRegex(body.repo_include_regex);
  if (body.repo_exclude_regex) safeRegex(body.repo_exclude_regex);
  if (body.name_regex) safeRegex(body.name_regex);
  const { sess, store, policy } = await loadCurrentStore(c);
  if (!sess.user.is_admin && store.templates.length >= policy.max_templates_per_user) {
    return c.json({ error: `Template quota reached: max ${policy.max_templates_per_user}` }, 429);
  }
  const item = normalizeTemplate({ ...body, id: crypto.randomUUID().slice(0, 12) });
  if (item.expiry_mode === "auto_revoke" || item.expiry_mode === "proxy_lease") {
    computeTargetExpiry(item);
  }
  store.templates.push(item);
  pushLog(store, "template_create", item.name, `mode=${item.expiry_mode}`);
  await saveCurrentStore(c, sess, store);
  return c.json(item);
});

app.put("/api/templates/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as Record<string, any>;
  if (body.repo_include_regex) safeRegex(body.repo_include_regex);
  if (body.repo_exclude_regex) safeRegex(body.repo_exclude_regex);
  if (body.name_regex) safeRegex(body.name_regex);
  const { sess, store } = await loadCurrentStore(c);
  const idx = store.templates.findIndex((t) => t.id === id);
  if (idx < 0) return c.json({ error: "Template not found" }, 404);
  const updated = normalizeTemplate({ ...store.templates[idx], ...body, id });
  if (updated.expiry_mode === "auto_revoke" || updated.expiry_mode === "proxy_lease") {
    computeTargetExpiry(updated);
  }
  store.templates[idx] = updated;
  pushLog(store, "template_update", updated.name, `mode=${updated.expiry_mode}`);
  await saveCurrentStore(c, sess, store);
  return c.json(updated);
});

app.post("/api/templates/:id/duplicate", async (c) => {
  const { sess, store, policy } = await loadCurrentStore(c);
  if (!sess.user.is_admin && store.templates.length >= policy.max_templates_per_user) {
    return c.json({ error: `Template quota reached: max ${policy.max_templates_per_user}` }, 429);
  }
  const src = store.templates.find((t) => t.id === c.req.param("id"));
  if (!src) return c.json({ error: "Template not found" }, 404);
  const existingNames = new Set(store.templates.map((t) => t.name));
  const copy = cloneTemplate(src, existingNames);
  store.templates.push(copy);
  pushLog(store, "template_duplicate", copy.name, `from=${src.name}`);
  await saveCurrentStore(c, sess, store);
  return c.json(copy);
});

app.post("/api/templates/batch-duplicate", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const { sess, store, policy } = await loadCurrentStore(c);
  const existingNames = new Set(store.templates.map((t) => t.name));
  const created: TokenTemplate[] = [];
  for (const id of ids || []) {
    if (!sess.user.is_admin && store.templates.length >= policy.max_templates_per_user) break;
    const src = store.templates.find((t) => t.id === id);
    if (!src) continue;
    const copy = cloneTemplate(src, existingNames);
    store.templates.push(copy);
    created.push(copy);
  }
  pushLog(store, "template_batch_duplicate", `${created.length}`, "batch duplicate");
  await saveCurrentStore(c, sess, store);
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
  const { sess, store, policy } = await loadCurrentStore(c);
  const existingNames = new Set(store.templates.map((t) => t.name));
  const defaultAppId = store.apps[0]?.id || "";
  const appIds = new Set(store.apps.map((a) => a.id));
  const imported: TokenTemplate[] = [];
  for (const raw of list) {
    if (!sess.user.is_admin && store.templates.length >= policy.max_templates_per_user) break;
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, any>;
    if (b.repo_include_regex) safeRegex(String(b.repo_include_regex));
    if (b.repo_exclude_regex) safeRegex(String(b.repo_exclude_regex));
    if (b.name_regex) safeRegex(String(b.name_regex));
    let name = String(b.name || "imported").trim();
    if (existingNames.has(name)) name = uniqueTemplateName(name, existingNames);
    else existingNames.add(name);
    const appId = appIds.has(String(b.app_id || "")) ? String(b.app_id) : defaultAppId;
    const item = normalizeTemplate({ ...b, id: crypto.randomUUID().slice(0, 12), name, app_id: appId });
    store.templates.push(item);
    imported.push(item);
  }
  pushLog(store, "template_import", `${imported.length}`, "JSON import");
  await saveCurrentStore(c, sess, store);
  return c.json({ imported: imported.length, items: imported });
});

app.delete("/api/templates/:id", async (c) => {
  const id = c.req.param("id");
  const { sess, store } = await loadCurrentStore(c);
  store.templates = store.templates.filter((t) => t.id !== id);
  await saveCurrentStore(c, sess, store);
  return c.json({ ok: true });
});

app.post("/api/templates/batch-delete", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const set = new Set(ids || []);
  const { sess, store } = await loadCurrentStore(c);
  const before = store.templates.length;
  store.templates = store.templates.filter((t) => !set.has(t.id));
  pushLog(store, "template_batch_delete", `${before - store.templates.length}`, "batch delete");
  await saveCurrentStore(c, sess, store);
  return c.json({ deleted: before - store.templates.length });
});

app.post("/api/templates/batch-generate", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const { sess, store, policy } = await loadCurrentStore(c);
  const oauthTok = await getOAuthToken(c);
  const results: IssuedTokenRecord[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  for (const id of ids || []) {
    try {
      results.push(
        toPublicToken(
          await issueFromTemplate(c.env, store, sess.tenant_id, policy, Boolean(sess.user.is_admin), id, "batch-manual", oauthTok)
        )
      );
    } catch (e) {
      errors.push({ id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  await saveCurrentStore(c, sess, store);
  await touchTenantRegistry(c.env, sess.tenant_id, sess.user, store.daily_issues);
  return c.json({ results, errors });
});

app.post("/api/templates/:id/generate", async (c) => {
  const { sess, store, policy } = await loadCurrentStore(c);
  const rec = await issueFromTemplate(
    c.env,
    store,
    sess.tenant_id,
    policy,
    Boolean(sess.user.is_admin),
    c.req.param("id"),
    "manual",
    await getOAuthToken(c)
  );
  await saveCurrentStore(c, sess, store);
  await touchTenantRegistry(c.env, sess.tenant_id, sess.user, store.daily_issues);
  return c.json(toPublicToken(rec));
});

// ==================== TOKENS REVOKE / EXCHANGE / PRUNE ====================

app.post("/api/tokens/:id/exchange", async (c) => {
  const { sess, store } = await loadCurrentStore(c);
  const rec = store.tokens.find((t) => t.id === c.req.param("id"));
  if (!rec || rec.token_kind !== "proxy") throw new HttpError(404, "Proxy lease token not found");
  if (rec.revoked) throw new HttpError(400, "Proxy lease token has been revoked");
  if (isTokenExpired(rec)) throw new HttpError(400, "Proxy lease token has expired");
  const fresh = await ensureFreshUpstreamForProxy(c.env, store, sess.tenant_id, rec, 15 * 60_000, false);
  return c.json({
    token: fresh.token,
    expires_at: fresh.expires_at,
    lease_expires_at: rec.expires_at,
  });
});

app.post("/api/tokens/revoke", async (c) => {
  const { id, token, hostname } = (await c.req.json()) as { id?: string; token?: string; hostname?: string };
  const { sess, store } = await loadCurrentStore(c);
  const target = store.tokens.find((t) => (id && t.id === id) || (token && t.token === token));
  if (target) {
    if (target.token_kind === "proxy") {
      if (target.upstream_token) {
        await revokeTokenUpstream(target.upstream_token, target.hostname, store.settings.api_version);
      }
      await removeProxyTokenIndex(c.env, target.token);
      upstreamProxyCache.delete(`${sess.tenant_id}:${target.id}`);
      target.revoked = true;
    } else {
      await revokeTokenUpstream(target.token, target.hostname, store.settings.api_version);
      target.revoked = true;
    }
    pushLog(store, "manual_revoke", target.batch_name, target.token_kind);
  } else if (token) {
    await revokeTokenUpstream(String(token), String(hostname || "api.github.com"), store.settings.api_version);
    pushLog(store, "manual_revoke", String(token).slice(0, 12) + "...", "manual");
  }
  await saveCurrentStore(c, sess, store);
  return c.json({ ok: true });
});

app.post("/api/tokens/batch-revoke", async (c) => {
  const { ids } = (await c.req.json()) as { ids: string[] };
  const set = new Set(ids || []);
  const { sess, store } = await loadCurrentStore(c);
  let revoked = 0;
  for (const t of store.tokens) {
    if (!t.revoked && set.has(t.id)) {
      try {
        if (t.token_kind === "proxy") {
          if (t.upstream_token) await revokeTokenUpstream(t.upstream_token, t.hostname, store.settings.api_version);
          await removeProxyTokenIndex(c.env, t.token);
          upstreamProxyCache.delete(`${sess.tenant_id}:${t.id}`);
        } else {
          await revokeTokenUpstream(t.token, t.hostname, store.settings.api_version);
        }
        t.revoked = true;
        revoked++;
      } catch {
        t.revoked = true;
        revoked++;
      }
    }
  }
  pushLog(store, "batch_revoke", `${revoked}`, "batch revoke");
  await saveCurrentStore(c, sess, store);
  return c.json({ revoked });
});

app.post("/api/tokens/prune", async (c) => {
  const { sess, store } = await loadCurrentStore(c);
  const nowMs = Date.now();
  const before = store.tokens.length;
  const removedTokens = store.tokens.filter((t) => t.revoked || isTokenExpired(t, nowMs));
  for (const t of removedTokens) {
    if (t.token_kind === "proxy") {
      await removeProxyTokenIndex(c.env, t.token);
      upstreamProxyCache.delete(`${sess.tenant_id}:${t.id}`);
    }
  }
  store.tokens = store.tokens.filter((t) => !t.revoked && !isTokenExpired(t, nowMs));
  const removed = before - store.tokens.length;
  pushLog(store, "tokens_prune", `${removed}`, "removed expired and revoked");
  await saveCurrentStore(c, sess, store);
  return c.json({ removed });
});

// ==================== AUTOMATIONS CRUD ====================

app.post("/api/automations", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  if (!body.name?.trim() || !body.template_id) return c.json({ error: "Name and template required" }, 400);
  const { sess, store } = await loadCurrentStore(c);
  const item = normalizeJob({ ...body, id: crypto.randomUUID().slice(0, 12) });
  item.next_run_at = computeNextRunIso(item, new Date());
  store.automations.push(item);
  pushLog(store, "automation_create", item.name, `next=${item.next_run_at}`);
  await saveCurrentStore(c, sess, store);
  return c.json(item);
});

app.put("/api/automations/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as Record<string, any>;
  const { sess, store } = await loadCurrentStore(c);
  const idx = store.automations.findIndex((a) => a.id === id);
  if (idx < 0) return c.json({ error: "Job not found" }, 404);
  store.automations[idx] = normalizeJob({ ...store.automations[idx], ...body, id });
  store.automations[idx].next_run_at = computeNextRunIso(store.automations[idx], new Date());
  await saveCurrentStore(c, sess, store);
  return c.json(store.automations[idx]);
});

app.delete("/api/automations/:id", async (c) => {
  const id = c.req.param("id");
  const { sess, store } = await loadCurrentStore(c);
  store.automations = store.automations.filter((a) => a.id !== id);
  await saveCurrentStore(c, sess, store);
  return c.json({ ok: true });
});

app.post("/api/automations/:id/run", async (c) => {
  const { sess, store, policy } = await loadCurrentStore(c);
  const job = store.automations.find((a) => a.id === c.req.param("id"));
  if (!job) return c.json({ error: "Job not found" }, 404);
  const rec = await issueFromTemplate(
    c.env,
    store,
    sess.tenant_id,
    policy,
    Boolean(sess.user.is_admin),
    job.template_id,
    `manual-job:${job.name}`,
    await getOAuthToken(c)
  );
  job.last_run_at = nowIso();
  await saveCurrentStore(c, sess, store);
  await touchTenantRegistry(c.env, sess.tenant_id, sess.user, store.daily_issues);
  return c.json(toPublicToken(rec));
});

app.post("/api/automations/run-all", async (c) => {
  const { sess, store, policy } = await loadCurrentStore(c);
  const oauthTok = await getOAuthToken(c);
  const results: IssuedTokenRecord[] = [];
  const errors: Array<{ job: string; error: string }> = [];
  for (const job of store.automations.filter((j) => j.enabled)) {
    try {
      const rec = await issueFromTemplate(
        c.env,
        store,
        sess.tenant_id,
        policy,
        Boolean(sess.user.is_admin),
        job.template_id,
        `batch-job:${job.name}`,
        oauthTok
      );
      job.last_run_at = nowIso();
      results.push(toPublicToken(rec));
    } catch (e) {
      errors.push({ job: job.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  await saveCurrentStore(c, sess, store);
  await touchTenantRegistry(c.env, sess.tenant_id, sess.user, store.daily_issues);
  return c.json({ results, errors });
});

// ==================== SETTINGS ====================

app.put("/api/settings", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  const { sess, store } = await loadCurrentStore(c);
  const apiVersion = String(body.api_version || "2026-03-10").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(apiVersion)) {
    throw new HttpError(400, "Invalid GitHub API version format, expected YYYY-MM-DD");
  }
  const webhookEnabled = Boolean(body.webhook_enabled);
  const webhookUrl = String(body.webhook_url || "").trim();
  if (webhookEnabled && !/^https?:\/\//i.test(webhookUrl)) {
    throw new HttpError(400, "Webhook URL must start with http:// or https://");
  }
  const webhookHeaders =
    body.webhook_headers && typeof body.webhook_headers === "object" && !Array.isArray(body.webhook_headers)
      ? body.webhook_headers
      : {};
  store.settings = {
    api_version: apiVersion,
    jwt_duration_min: Math.max(1, Math.min(10, Number(body.jwt_duration_min || 5))),
    webhook_enabled: webhookEnabled,
    webhook_url: webhookUrl,
    webhook_headers: webhookHeaders,
  };
  await saveCurrentStore(c, sess, store);
  return c.json(store.settings);
});

// ==================== ADMIN CONTROLS (ZERO-VISIBILITY PRIVACY) ====================

app.use("/api/admin/*", async (c, next) => {
  const sess = requireSession(c);
  if (!sess.user.is_admin) return c.json({ error: "Admin privileges required" }, 403);
  return next();
});

app.get("/api/admin/overview", async (c) => {
  const policy = await loadAdminPolicy(c.env, true);
  const reg = await loadTenantRegistry(c.env);
  const cronTenants = await loadCronActiveTenants(c.env);
  const users = Object.values(reg).sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
  return c.json({
    policy,
    users,
    stats: {
      total_users: users.length,
      active_cron_tenants: cronTenants.length,
      cf_rate_limiter_bound: Boolean(c.env.RATE_LIMITER),
      cf_access_required: c.env.CF_ACCESS_REQUIRED === "true",
    },
  });
});

app.put("/api/admin/policy", async (c) => {
  const body = (await c.req.json()) as Partial<AdminPolicy>;
  const current = await loadAdminPolicy(c.env, true);
  const cleanList = (arr: unknown): string[] =>
    Array.isArray(arr)
      ? Array.from(new Set(arr.map((x) => String(x).trim().toLowerCase()).filter(Boolean)))
      : [];
  const next: AdminPolicy = {
    access_mode: body.access_mode === "allowlist" ? "allowlist" : body.access_mode === "open" ? "open" : current.access_mode,
    allowed_users: body.allowed_users !== undefined ? cleanList(body.allowed_users) : current.allowed_users,
    banned_users: body.banned_users !== undefined ? cleanList(body.banned_users) : current.banned_users,
    max_users: Math.max(1, Math.min(1000, Number(body.max_users ?? current.max_users))),
    max_apps_per_user: Math.max(1, Math.min(100, Number(body.max_apps_per_user ?? current.max_apps_per_user))),
    max_templates_per_user: Math.max(1, Math.min(200, Number(body.max_templates_per_user ?? current.max_templates_per_user))),
    max_tokens_per_user: Math.max(1, Math.min(200, Number(body.max_tokens_per_user ?? current.max_tokens_per_user))),
    daily_issue_limit: Math.max(1, Math.min(10000, Number(body.daily_issue_limit ?? current.daily_issue_limit))),
    rate_limit_rpm: Math.max(5, Math.min(1000, Number(body.rate_limit_rpm ?? current.rate_limit_rpm))),
    max_concurrency_per_user: Math.max(1, Math.min(50, Number(body.max_concurrency_per_user ?? current.max_concurrency_per_user))),
    session_ttl_hours: Math.max(0, Math.min(9600, Number(body.session_ttl_hours ?? current.session_ttl_hours))),
  };
  await saveAdminPolicy(c.env, next);
  return c.json(next);
});

app.post("/api/admin/tenants/:tenant_id/kick", async (c) => {
  const targetId = c.req.param("tenant_id");
  const kickedAt = await kickTenantSession(c.env, targetId);
  githubAuthCheckCache.delete(targetId);
  return c.json({ ok: true, tenant_id: targetId, session_revoked_after: kickedAt });
});

// ==================== STATIC ASSETS ====================

app.get("/", (c) => {
  if (c.req.query("code") && c.req.query("state")) return handleOAuthCallback(c);
  return c.env.ASSETS.fetch(c.req.raw);
});
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

// ==================== FREE-TIER-SAFE MULTI-TENANT CRON ====================

async function processTenantCron(
  env: WorkerEnv,
  tenantId: string,
  policy: AdminPolicy,
  isTenantAdmin: boolean,
  now: Date
) {
  const encKey = getSecret(env, "ENCRYPTION_KEY");
  const store = await loadTenantStore(env, tenantId, encKey, false);
  const nowTs = now.getTime();
  let dirty = false;

  for (const tok of store.tokens.filter((x) => !x.revoked)) {
    if (tok.auto_revoke_at && nowTs >= new Date(tok.auto_revoke_at).getTime()) {
      try {
        await revokeTokenUpstream(tok.token, tok.hostname, store.settings.api_version);
        tok.revoked = true;
        tok.auto_revoke_at = null;
        pushLog(store, "cron_auto_revoke", tok.batch_name, "auto revoked");
        await notifyWebhook(store.settings, { event: "token_revoked", batch_name: tok.batch_name });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        pushLog(store, "cron_revoke_error", tok.batch_name, msg);
        const issuedMs = new Date(tok.issued_at).getTime();
        const pastUpstreamLifetime = Number.isFinite(issuedMs) && nowTs - issuedMs > 65 * 60_000;
        if (pastUpstreamLifetime) {
          tok.revoked = true;
          tok.auto_revoke_at = null;
        }
      }
      dirty = true;
    }
  }

  for (const job of store.automations) {
    if (!job.enabled) continue;
    if (!job.next_run_at || nowTs >= new Date(job.next_run_at).getTime()) {
      job.last_run_at = nowIso();
      dirty = true;
      try {
        await issueFromTemplate(env, store, tenantId, policy, isTenantAdmin, job.template_id, `cron:${job.name}`);
        if (job.trigger_type === "once") {
          job.enabled = false;
          job.next_run_at = "";
        } else {
          job.next_run_at = computeNextRunIso(job, now);
        }
      } catch (e) {
        pushLog(store, "cron_job_error", job.name, e instanceof Error ? e.message : String(e));
        if (job.trigger_type !== "once") {
          try {
            job.next_run_at = computeNextRunIso(job, now);
          } catch {
            job.enabled = false;
          }
        }
      }
    }
  }

  if (dirty) await saveTenantStore(env, tenantId, store, encKey);
}

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: WorkerEnv, _ctx: ExecutionContext) {
    const policy = await loadAdminPolicy(env);
    const activeTenants = await loadCronActiveTenants(env);
    const reg = await loadTenantRegistry(env);
    const now = new Date();
    for (const tenantId of activeTenants) {
      try {
        const isTenantAdmin = Boolean(reg[tenantId]?.login && isAdminLogin(env, reg[tenantId].login));
        await processTenantCron(env, tenantId, policy, isTenantAdmin, now);
      } catch {
        // Isolate tenant cron failures so one tenant never blocks others
      }
    }
  },
};
