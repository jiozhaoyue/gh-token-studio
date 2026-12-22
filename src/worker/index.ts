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
  type ExpiryMode,
  type ExpiryTarget,
  type GlobalSettings,
  type GrantedLevel,
  type IssuedTokenRecord,
  type PermissionLevel,
  type RepoItem,
  type TokenTemplate,
  type TtlUnit,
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
const MAX_AUTO_REVOKE_SEC = 59 * 60;
const MAX_LEASE_SEC = 365 * 86400;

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

function getSecret(env: Env, key: "SESSION_SECRET" | "ENCRYPTION_KEY"): string {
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

function computeTtlSec(val: number, unit: TtlUnit): number {
  const v = Math.max(1, Number(val || 1));
  if (unit === "seconds") return v;
  if (unit === "minutes") return v * 60;
  if (unit === "hours") return v * 3600;
  return v * 86400;
}

function normalizeUnit(raw: unknown): TtlUnit {
  if (raw === "seconds" || raw === "minutes" || raw === "hours" || raw === "days") return raw;
  return "hours";
}

function normalizeTemplate(raw: Partial<TokenTemplate> & Record<string, unknown>): TokenTemplate {
  const ttlUnit = normalizeUnit(raw.ttl_unit);
  const ttlValue = Math.max(1, Number(raw.ttl_value || 48));
  let expiryMode: ExpiryMode = "proxy_lease";
  if (raw.expiry_mode === "natural") {
    expiryMode = "natural";
  } else if (raw.expiry_mode === "auto_revoke") {
    const sec = computeTtlSec(ttlValue, ttlUnit);
    expiryMode = sec > MAX_AUTO_REVOKE_SEC ? "proxy_lease" : "auto_revoke";
  } else if (raw.expiry_mode === "proxy_lease" || raw.expiry_mode === "auto_rotate") {
    expiryMode = "proxy_lease";
  }
  const expiryTarget: ExpiryTarget = raw.expiry_target === "calendar" ? "calendar" : "duration";
  return {
    id: String(raw.id || crypto.randomUUID().slice(0, 12)),
    name: String(raw.name || "").trim(),
    app_id: String(raw.app_id || ""),
    description: String(raw.description || ""),
    naming_pattern: String(raw.naming_pattern || "{template}-{date}-{seq}"),
    name_regex: String(raw.name_regex || ""),
    expiry_mode: expiryMode,
    expiry_target: expiryTarget,
    ttl_value: ttlValue,
    ttl_unit: ttlUnit,
    expires_on: String(raw.expires_on || ""),
    revoke_previous: raw.revoke_previous !== false,
    repo_mode: raw.repo_mode === "manual" || raw.repo_mode === "regex" ? raw.repo_mode : "all",
    repo_visibility: raw.repo_visibility === "private" || raw.repo_visibility === "public" ? raw.repo_visibility : "all",
    repo_include_regex: String(raw.repo_include_regex || ""),
    repo_exclude_regex: String(raw.repo_exclude_regex || ""),
    exclude_archived: raw.exclude_archived !== false,
    exclude_forks: Boolean(raw.exclude_forks),
    repositories: Array.isArray(raw.repositories) ? raw.repositories.map(String) : [],
    permissions: raw.permissions && typeof raw.permissions === "object" ? (raw.permissions as Record<string, PermissionLevel>) : {},
  };
}

function normalizeToken(raw: Partial<IssuedTokenRecord> & Record<string, unknown>): IssuedTokenRecord {
  const kind = raw.token_kind === "proxy" || String(raw.token || "").startsWith("ghts_") ? "proxy" : "native";
  return {
    id: String(raw.id || crypto.randomUUID().slice(0, 12)),
    token_kind: kind,
    template_id: String(raw.template_id || ""),
    template_name: String(raw.template_name || ""),
    batch_name: String(raw.batch_name || ""),
    hostname: String(raw.hostname || "api.github.com"),
    token: String(raw.token || ""),
    issued_at: String(raw.issued_at || ""),
    expires_at: String(raw.expires_at || ""),
    auto_revoke_at: raw.auto_revoke_at ? String(raw.auto_revoke_at) : null,
    upstream_token: raw.upstream_token ? String(raw.upstream_token) : undefined,
    upstream_expires_at: raw.upstream_expires_at ? String(raw.upstream_expires_at) : undefined,
    permissions: raw.permissions && typeof raw.permissions === "object" ? (raw.permissions as Record<string, string>) : {},
    clamped_count: typeof raw.clamped_count === "number" ? raw.clamped_count : undefined,
    repositories: Array.isArray(raw.repositories) ? raw.repositories.map(String) : [],
    revoked: Boolean(raw.revoked),
    trigger: String(raw.trigger || "manual"),
  };
}

function normalizeJob(raw: Partial<AutomationJob> & Record<string, unknown>): AutomationJob {
  const tt = raw.trigger_type === "daily" || raw.trigger_type === "weekly" || raw.trigger_type === "once" ? raw.trigger_type : "interval";
  const unit = raw.interval_unit === "hours" || raw.interval_unit === "days" ? raw.interval_unit : "minutes";
  return {
    id: String(raw.id || crypto.randomUUID().slice(0, 12)),
    name: String(raw.name || "").trim(),
    template_id: String(raw.template_id || ""),
    trigger_type: tt,
    interval_value: Math.max(1, Number(raw.interval_value || 60)),
    interval_unit: unit,
    time_of_day: String(raw.time_of_day || "09:00"),
    timezone_offset_min: Number.isFinite(Number(raw.timezone_offset_min)) ? Number(raw.timezone_offset_min) : 0,
    run_date: String(raw.run_date || ""),
    weekday: Number(raw.weekday || 0),
    enabled: raw.enabled !== false,
    notify: raw.notify !== false,
    last_run_at: String(raw.last_run_at || ""),
    next_run_at: String(raw.next_run_at || ""),
  };
}

function toPublicToken(tok: IssuedTokenRecord): IssuedTokenRecord {
  const { upstream_token: _u, ...rest } = tok;
  return rest;
}

function isTokenExpired(tok: IssuedTokenRecord, nowMs = Date.now()): boolean {
  const exp = new Date(tok.expires_at).getTime();
  return !Number.isFinite(exp) || nowMs >= exp;
}

async function loadStore(env: Env): Promise<StoreData> {
  const raw = await env.GH_TOKEN_KV.get(STORE_KEY, "json");
  const d = (raw as Partial<StoreData>) || {};
  return {
    apps: d.apps || [],
    templates: (d.templates || []).map((t) => normalizeTemplate(t as unknown as Record<string, unknown>)),
    automations: (d.automations || []).map((j) => normalizeJob(j as unknown as Record<string, unknown>)),
    tokens: (d.tokens || []).map((tk) => normalizeToken(tk as unknown as Record<string, unknown>)),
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
    // fallback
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

function computeNextRunIso(job: AutomationJob, from: Date): string {
  if (job.trigger_type === "interval") {
    const v = Math.max(1, Number(job.interval_value || 60));
    const ms = job.interval_unit === "days" ? v * 86400000 : job.interval_unit === "hours" ? v * 3600000 : v * 60000;
    return new Date(from.getTime() + ms).toISOString();
  }
  const offsetMin = Number.isFinite(job.timezone_offset_min) ? job.timezone_offset_min : 0;
  const [hh, mm] = (job.time_of_day || "09:00").split(":").map((x) => Number(x) || 0);

  if (job.trigger_type === "once" && job.run_date) {
    const [y, m, d] = job.run_date.split("-").map((x) => Number(x) || 0);
    if (y && m && d) {
      const utcMs = Date.UTC(y, m - 1, d, hh, mm, 0, 0) + offsetMin * 60000;
      return new Date(utcMs).toISOString();
    }
  }

  // Shift into user's local clock by subtracting timezoneOffset (JS getTimezoneOffset: UTC - local)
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

async function mintUpstreamGithubToken(
  env: Env,
  store: StoreData,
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

  const encKey = getSecret(env, "ENCRYPTION_KEY");
  const pem = await decryptSecret(app.pem_encrypted, encKey);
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

async function ensureFreshUpstreamForProxy(
  env: Env,
  store: StoreData,
  rec: IssuedTokenRecord,
  minRemainingMs: number
): Promise<{ token: string; expires_at: string }> {
  const nowMs = Date.now();
  if (rec.upstream_token && rec.upstream_expires_at) {
    const upExp = new Date(rec.upstream_expires_at).getTime();
    if (Number.isFinite(upExp) && upExp - nowMs >= minRemainingMs) {
      return { token: rec.upstream_token, expires_at: rec.upstream_expires_at };
    }
  }

  const tpl = store.templates.find((t) => t.id === rec.template_id);
  const app = tpl ? store.apps.find((a) => a.id === tpl.app_id) : store.apps[0];
  if (!app || !app.pem_encrypted) {
    throw new HttpError(500, "Associated GitHub App or PEM key not found");
  }

  const permsReq: Record<string, PermissionLevel> = {};
  for (const [k, v] of Object.entries(rec.permissions || {})) {
    if (v === "read" || v === "write" || v === "admin") permsReq[k] = v;
  }

  const minted = await mintUpstreamGithubToken(env, store, app, rec.repositories || [], permsReq);
  rec.upstream_token = minted.token;
  rec.upstream_expires_at = minted.expires_at;
  pushLog(store, "proxy_refresh", rec.batch_name, `upstream_exp=${minted.expires_at}`);
  await saveStore(env, store);
  return { token: minted.token, expires_at: minted.expires_at };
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

  const apiVer = store.settings.api_version || env.GITHUB_API_VERSION || "2026-03-10";

  // Validate expiry before calling GitHub
  let targetExpiry: { expiresAtIso: string; durationSec: number } | null = null;
  if (tpl.expiry_mode === "proxy_lease" || tpl.expiry_mode === "auto_revoke") {
    targetExpiry = computeTargetExpiry(tpl);
  }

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

  // Revoke previous active tokens of same template
  if (tpl.revoke_previous) {
    for (const prev of store.tokens.filter((x) => x.template_id === tpl.id && !x.revoked)) {
      try {
        if (prev.token_kind === "proxy") {
          if (prev.upstream_token) {
            await revokeTokenUpstream(prev.upstream_token, prev.hostname, apiVer);
          }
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

  // Mint initial upstream native ghs_ token (validates permissions & repos immediately)
  const minted = await mintUpstreamGithubToken(env, store, app, repos, tpl.permissions || {});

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

type AppBindings = { Bindings: Env; Variables: { session: SessionData | null } };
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

// ==================== PROXY LEASE ENDPOINTS (NO OAUTH COOKIE REQUIRED) ====================

function extractBearerToken(req: Request): string {
  const auth = req.headers.get("Authorization") || "";
  const m = auth.match(/^(?:Bearer|token)\s+(.+)$/i);
  if (m) return m[1].trim();
  const alt = req.headers.get("X-Studio-Token");
  return alt ? alt.trim() : "";
}

async function resolveValidProxyLease(env: Env, req: Request): Promise<{ store: StoreData; rec: IssuedTokenRecord }> {
  const presented = extractBearerToken(req);
  if (!presented || !presented.startsWith("ghts_")) {
    throw new HttpError(401, "Missing or invalid Studio Proxy Token");
  }
  const store = await loadStore(env);
  const rec = store.tokens.find((t) => t.token_kind === "proxy" && t.token === presented);
  if (!rec) {
    throw new HttpError(401, "Studio Proxy Token not found");
  }
  if (rec.revoked) {
    throw new HttpError(401, "Studio Proxy Token has been revoked");
  }
  if (isTokenExpired(rec)) {
    throw new HttpError(401, `Studio Proxy Token expired at ${rec.expires_at}`);
  }
  return { store, rec };
}

app.options("/proxy/*", (c) => {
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
  const { store, rec } = await resolveValidProxyLease(c.env, c.req.raw);
  const fresh = await ensureFreshUpstreamForProxy(c.env, store, rec, 10 * 60000);
  c.header("Cache-Control", "no-store");
  return c.json({
    token: fresh.token,
    expires_at: fresh.expires_at,
    lease_expires_at: rec.expires_at,
    batch_name: rec.batch_name,
    repositories: rec.repositories,
    permissions: rec.permissions,
  });
});

app.all("/proxy/api/*", async (c) => {
  const { store, rec } = await resolveValidProxyLease(c.env, c.req.raw);
  const fresh = await ensureFreshUpstreamForProxy(c.env, store, rec, 5 * 60000);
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
  const upstreamRes = await fetch(targetUrl, {
    method,
    headers: fwdHeaders,
    body: hasBody ? c.req.raw.body : undefined,
  });

  const respHeaders = new Headers(upstreamRes.headers);
  respHeaders.set("X-Studio-Lease-Expires-At", rec.expires_at);
  respHeaders.set("Cache-Control", "no-store");
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: respHeaders,
  });
});

// ==================== OAUTH & SESSION ====================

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
    issued_tokens: store.tokens.map(toPublicToken),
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
  const item = normalizeTemplate({ ...body, id: crypto.randomUUID().slice(0, 12) });
  if (item.expiry_mode === "auto_revoke" || item.expiry_mode === "proxy_lease") {
    computeTargetExpiry(item);
  }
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
  const updated = normalizeTemplate({ ...store.templates[idx], ...body, id });
  if (updated.expiry_mode === "auto_revoke" || updated.expiry_mode === "proxy_lease") {
    computeTargetExpiry(updated);
  }
  store.templates[idx] = updated;
  pushLog(store, "template_update", updated.name, `mode=${updated.expiry_mode}`);
  await saveStore(c.env, store);
  return c.json(updated);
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
    const item = normalizeTemplate({ ...b, id: crypto.randomUUID().slice(0, 12), name, app_id: appId });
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
      results.push(toPublicToken(await issueFromTemplate(c.env, store, id, "batch-manual", oauthTok)));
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
  return c.json(toPublicToken(rec));
});

// Tokens revoke / exchange / prune
app.post("/api/tokens/:id/exchange", async (c) => {
  const store = await loadStore(c.env);
  const rec = store.tokens.find((t) => t.id === c.req.param("id"));
  if (!rec || rec.token_kind !== "proxy") throw new HttpError(404, "Proxy lease token not found");
  if (rec.revoked) throw new HttpError(400, "Proxy lease token has been revoked");
  if (isTokenExpired(rec)) throw new HttpError(400, "Proxy lease token has expired");
  const fresh = await ensureFreshUpstreamForProxy(c.env, store, rec, 15 * 60000);
  return c.json({
    token: fresh.token,
    expires_at: fresh.expires_at,
    lease_expires_at: rec.expires_at,
  });
});

app.post("/api/tokens/revoke", async (c) => {
  const { id, token, hostname } = (await c.req.json()) as { id?: string; token?: string; hostname?: string };
  const store = await loadStore(c.env);
  const target = store.tokens.find((t) => (id && t.id === id) || (token && t.token === token));
  if (target) {
    if (target.token_kind === "proxy") {
      if (target.upstream_token) {
        await revokeTokenUpstream(target.upstream_token, target.hostname, store.settings.api_version);
      }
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
        if (t.token_kind === "proxy") {
          if (t.upstream_token) await revokeTokenUpstream(t.upstream_token, t.hostname, store.settings.api_version);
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
  await saveStore(c.env, store);
  return c.json({ revoked });
});

app.post("/api/tokens/prune", async (c) => {
  const store = await loadStore(c.env);
  const nowMs = Date.now();
  const before = store.tokens.length;
  store.tokens = store.tokens.filter((t) => !t.revoked && !isTokenExpired(t, nowMs));
  const removed = before - store.tokens.length;
  pushLog(store, "tokens_prune", `${removed}`, "removed expired and revoked");
  await saveStore(c.env, store);
  return c.json({ removed });
});

// Automations CRUD + Run all
app.post("/api/automations", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  if (!body.name?.trim() || !body.template_id) return c.json({ error: "Name and template required" }, 400);
  const store = await loadStore(c.env);
  const item = normalizeJob({ ...body, id: crypto.randomUUID().slice(0, 12) });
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
  store.automations[idx] = normalizeJob({ ...store.automations[idx], ...body, id });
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
  return c.json(toPublicToken(rec));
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
      results.push(toPublicToken(rec));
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
      if (tok.auto_revoke_at && nowTs >= new Date(tok.auto_revoke_at).getTime()) {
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
        if (job.trigger_type === "once") {
          job.enabled = false;
          job.next_run_at = "";
        } else {
          job.next_run_at = computeNextRunIso(job, now);
        }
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
