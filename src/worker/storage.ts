import {
  type AccessMode,
  type AdminPolicy,
  type AppConfig,
  type AuditLog,
  type AutomationJob,
  type ExpiryMode,
  type ExpiryTarget,
  type GlobalSettings,
  type IssuedTokenRecord,
  type PermissionLevel,
  type TenantSummary,
  type TokenTemplate,
  type TtlUnit,
} from "../shared/types";
import { decryptSecret, decryptTenantSecret, encryptTenantSecret, sha256Hex } from "./crypto";

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface KeyValueStore {
  get(key: string, type?: "text" | "json"): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface WorkerEnv {
  ASSETS: Fetcher;
  GH_TOKEN_KV: KVNamespace;
  RATE_LIMITER?: RateLimitBinding;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  ENCRYPTION_KEY?: string;
  ALLOWED_GITHUB_USERS?: string;
  ADMIN_GITHUB_USERS?: string;
  ACCESS_MODE?: string;
  MAX_USERS?: string;
  MAX_CONCURRENCY_PER_USER?: string;
  RATE_LIMIT_RPM?: string;
  DAILY_ISSUE_LIMIT?: string;
  SESSION_TTL_HOURS?: string;
  GITHUB_API_VERSION?: string;
  CF_ACCESS_REQUIRED?: string;
  DEV_BYPASS_AUTH?: string;
}

export interface StoreData {
  apps: AppConfig[];
  templates: TokenTemplate[];
  automations: AutomationJob[];
  tokens: IssuedTokenRecord[];
  logs: AuditLog[];
  settings: GlobalSettings;
  seq: Record<string, number>;
  daily_issue_date?: string;
  daily_issues?: number;
}

export interface ProxyIndexEntry {
  tenant_id: string;
  token_id: string;
  expires_at: string;
}

export const LEGACY_STORE_KEY = "studio:state:v1";
const ADMIN_POLICY_KEY = "admin:policy:v1";
const ADMIN_USERS_KEY = "admin:users:v1";
const CRON_TENANTS_KEY = "cron:active_tenants:v1";

export const DEFAULT_SETTINGS: GlobalSettings = {
  api_version: "2026-03-10",
  jwt_duration_min: 5,
  webhook_enabled: false,
  webhook_url: "",
  webhook_headers: {},
};

export const MAX_AUDIT_LOGS = 150;
export const MAX_STORED_TOKENS = 100;
const MAX_CACHE_ENTRIES = 500;

export function pruneMap<K, V>(map: Map<K, V>, maxEntries = MAX_CACHE_ENTRIES): void {
  if (map.size <= maxEntries) return;
  const excess = map.size - maxEntries;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed++;
    if (removed >= excess) break;
  }
}

export function trimTokensPreservingActive(tokens: IssuedTokenRecord[], limit = MAX_STORED_TOKENS): IssuedTokenRecord[] {
  if (tokens.length <= limit) return tokens;
  const nowMs = Date.now();
  const active: IssuedTokenRecord[] = [];
  const inactive: IssuedTokenRecord[] = [];
  for (const tok of tokens) {
    const expMs = new Date(tok.expires_at).getTime();
    const expired = !Number.isFinite(expMs) || nowMs >= expMs;
    if (!tok.revoked && !expired) active.push(tok);
    else inactive.push(tok);
  }
  if (active.length >= limit) return active;
  return [...active, ...inactive.slice(0, limit - active.length)];
}

export function tenantStateKey(tenantId: string): string {
  return `tenant:${tenantId}:state:v2`;
}

export function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function computeTtlSec(val: number, unit: TtlUnit): number {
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

export function normalizeTemplate(raw: Partial<TokenTemplate> & Record<string, unknown>): TokenTemplate {
  const ttlUnit = normalizeUnit(raw.ttl_unit);
  const ttlValue = Math.max(1, Number(raw.ttl_value || 48));
  let expiryMode: ExpiryMode = "proxy_lease";
  if (raw.expiry_mode === "natural") {
    expiryMode = "natural";
  } else if (raw.expiry_mode === "auto_revoke") {
    expiryMode = "auto_revoke";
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

export function normalizeToken(raw: Partial<IssuedTokenRecord> & Record<string, unknown>): IssuedTokenRecord {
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

export function normalizeJob(raw: Partial<AutomationJob> & Record<string, unknown>): AutomationJob {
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

function normalizeStore(d: Partial<StoreData> | null | undefined): StoreData {
  const src = d || {};
  return {
    apps: src.apps || [],
    templates: (src.templates || []).map((t) => normalizeTemplate(t as unknown as Record<string, unknown>)),
    automations: (src.automations || []).map((j) => normalizeJob(j as unknown as Record<string, unknown>)),
    tokens: (src.tokens || []).map((tk) => normalizeToken(tk as unknown as Record<string, unknown>)),
    logs: src.logs || [],
    settings: { ...DEFAULT_SETTINGS, ...(src.settings || {}) },
    seq: src.seq || {},
    daily_issue_date: src.daily_issue_date || todayUtcDate(),
    daily_issues: Number(src.daily_issues || 0),
  };
}

export function getAdminLogins(env: WorkerEnv): string[] {
  const raw = env.ADMIN_GITHUB_USERS || env.ALLOWED_GITHUB_USERS || "";
  return raw
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminLogin(env: WorkerEnv, login: string): boolean {
  const admins = getAdminLogins(env);
  if (!admins.length) return false;
  return admins.includes(login.trim().toLowerCase());
}

function envDefaultPolicy(env: WorkerEnv): AdminPolicy {
  const allowed = (env.ALLOWED_GITHUB_USERS || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const rawMode = (env.ACCESS_MODE || "open").trim().toLowerCase();
  const accessMode: AccessMode = rawMode === "allowlist" ? "allowlist" : "open";
  return {
    access_mode: accessMode,
    allowed_users: allowed,
    banned_users: [],
    max_users: Math.max(1, Number(env.MAX_USERS || 50)),
    max_apps_per_user: 10,
    max_templates_per_user: 30,
    max_tokens_per_user: 50,
    daily_issue_limit: Math.max(1, Number(env.DAILY_ISSUE_LIMIT || 100)),
    rate_limit_rpm: Math.max(5, Number(env.RATE_LIMIT_RPM || 60)),
    max_concurrency_per_user: Math.max(1, Number(env.MAX_CONCURRENCY_PER_USER || 5)),
    session_ttl_hours: Math.max(0, Math.min(9600, Number(env.SESSION_TTL_HOURS ?? 0))),
  };
}

// Isolate-level caches (zero KV cost on warm hits)
let policyCache: { ts: number; data: AdminPolicy } | null = null;
const proxyIndexCache = new Map<string, { ts: number; entry: ProxyIndexEntry }>();
const cronActiveSetCache: { ts: number; set: Set<string> | null } = { ts: 0, set: null };

export async function loadAdminPolicy(env: WorkerEnv, bypassCache = false): Promise<AdminPolicy> {
  const now = Date.now();
  if (!bypassCache && policyCache && now - policyCache.ts < 30_000) {
    return policyCache.data;
  }
  const base = envDefaultPolicy(env);
  try {
    const raw = (await env.GH_TOKEN_KV.get(ADMIN_POLICY_KEY, "json")) as Partial<AdminPolicy> | null;
    if (raw && typeof raw === "object") {
      const merged: AdminPolicy = {
        access_mode: raw.access_mode === "allowlist" ? "allowlist" : raw.access_mode === "open" ? "open" : base.access_mode,
        allowed_users: Array.isArray(raw.allowed_users)
          ? Array.from(new Set(raw.allowed_users.map((x) => String(x).trim().toLowerCase()).filter(Boolean)))
          : base.allowed_users,
        banned_users: Array.isArray(raw.banned_users)
          ? Array.from(new Set(raw.banned_users.map((x) => String(x).trim().toLowerCase()).filter(Boolean)))
          : base.banned_users,
        max_users: Math.max(1, Math.min(1000, Number(raw.max_users ?? base.max_users))),
        max_apps_per_user: Math.max(1, Math.min(100, Number(raw.max_apps_per_user ?? base.max_apps_per_user))),
        max_templates_per_user: Math.max(1, Math.min(200, Number(raw.max_templates_per_user ?? base.max_templates_per_user))),
        max_tokens_per_user: Math.max(1, Math.min(200, Number(raw.max_tokens_per_user ?? base.max_tokens_per_user))),
        daily_issue_limit: Math.max(1, Math.min(10000, Number(raw.daily_issue_limit ?? base.daily_issue_limit))),
        rate_limit_rpm: Math.max(5, Math.min(1000, Number(raw.rate_limit_rpm ?? base.rate_limit_rpm))),
        max_concurrency_per_user: Math.max(1, Math.min(50, Number(raw.max_concurrency_per_user ?? base.max_concurrency_per_user))),
        session_ttl_hours: Math.max(0, Math.min(9600, Number(raw.session_ttl_hours ?? base.session_ttl_hours))),
      };
      policyCache = { ts: now, data: merged };
      return merged;
    }
  } catch {
    // fallback to env defaults
  }
  policyCache = { ts: now, data: base };
  return base;
}

export async function saveAdminPolicy(env: WorkerEnv, policy: AdminPolicy): Promise<AdminPolicy> {
  await env.GH_TOKEN_KV.put(ADMIN_POLICY_KEY, JSON.stringify(policy));
  policyCache = { ts: Date.now(), data: policy };
  return policy;
}

export async function loadTenantRegistry(env: WorkerEnv): Promise<Record<string, TenantSummary>> {
  try {
    const raw = (await env.GH_TOKEN_KV.get(ADMIN_USERS_KEY, "json")) as Record<string, TenantSummary> | null;
    if (raw && typeof raw === "object") return raw;
  } catch {
    // empty registry
  }
  return {};
}

export async function kickTenantSession(env: WorkerEnv, tenantId: string): Promise<number> {
  const reg = await loadTenantRegistry(env);
  const now = Date.now();
  if (reg[tenantId]) {
    reg[tenantId].session_revoked_after = now;
  } else {
    reg[tenantId] = {
      tenant_id: tenantId,
      login: tenantId,
      name: tenantId,
      avatar_url: "",
      created_at: new Date(now).toISOString(),
      last_seen_at: new Date(now).toISOString(),
      daily_issue_date: todayUtcDate(),
      daily_issues: 0,
      session_revoked_after: now,
    };
  }
  await env.GH_TOKEN_KV.put(ADMIN_USERS_KEY, JSON.stringify(reg));
  registryCache = { ts: now, data: reg };
  return now;
}

let registryCache: { ts: number; data: Record<string, TenantSummary> } | null = null;

export async function getTenantRevokedAfter(env: WorkerEnv, tenantId: string): Promise<number> {
  const now = Date.now();
  if (!registryCache || now - registryCache.ts > 30_000) {
    registryCache = { ts: now, data: await loadTenantRegistry(env) };
  }
  return Number(registryCache.data[tenantId]?.session_revoked_after || 0);
}

export async function touchTenantRegistry(
  env: WorkerEnv,
  tenantId: string,
  profile: { login: string; name: string; avatar_url: string },
  dailyIssues?: number
): Promise<TenantSummary> {
  const reg = await loadTenantRegistry(env);
  const nowIso = new Date().toISOString();
  const today = todayUtcDate();
  const existing = reg[tenantId];
  const next: TenantSummary = {
    tenant_id: tenantId,
    login: profile.login,
    name: profile.name || profile.login,
    avatar_url: profile.avatar_url || "",
    created_at: existing?.created_at || nowIso,
    last_seen_at: nowIso,
    daily_issue_date: today,
    session_revoked_after: existing?.session_revoked_after,
    daily_issues:
      dailyIssues !== undefined
        ? dailyIssues
        : existing?.daily_issue_date === today
          ? existing.daily_issues
          : 0,
  };
  // Only write KV if new user, login/name changed, dailyIssues updated, or >15 min since last_seen_at
  const lastSeenMs = existing ? new Date(existing.last_seen_at).getTime() : 0;
  const shouldWrite =
    !existing ||
    existing.login !== next.login ||
    existing.daily_issues !== next.daily_issues ||
    Date.now() - lastSeenMs > 15 * 60_000;
  if (shouldWrite) {
    reg[tenantId] = next;
    await env.GH_TOKEN_KV.put(ADMIN_USERS_KEY, JSON.stringify(reg));
    registryCache = { ts: Date.now(), data: reg };
  }
  return next;
}

export async function indexProxyToken(
  env: WorkerEnv,
  rawToken: string,
  tenantId: string,
  tokenId: string,
  expiresAtIso: string
): Promise<void> {
  const hash = await sha256Hex(rawToken);
  const key = `proxy:${hash}`;
  const entry: ProxyIndexEntry = { tenant_id: tenantId, token_id: tokenId, expires_at: expiresAtIso };
  const expMs = new Date(expiresAtIso).getTime();
  const ttlSec = Number.isFinite(expMs) ? Math.max(60, Math.ceil((expMs - Date.now()) / 1000) + 300) : 86400;
  await env.GH_TOKEN_KV.put(key, JSON.stringify(entry), { expirationTtl: ttlSec });
  proxyIndexCache.set(hash, { ts: Date.now(), entry });
  pruneMap(proxyIndexCache);
}

export async function removeProxyTokenIndex(env: WorkerEnv, rawToken: string): Promise<void> {
  if (!rawToken || !rawToken.startsWith("ghts_")) return;
  const hash = await sha256Hex(rawToken);
  proxyIndexCache.delete(hash);
  await env.GH_TOKEN_KV.delete(`proxy:${hash}`);
}

export async function lookupProxyTokenIndex(env: WorkerEnv, rawToken: string): Promise<ProxyIndexEntry | null> {
  const hash = await sha256Hex(rawToken);
  const cached = proxyIndexCache.get(hash);
  if (cached && Date.now() - cached.ts < 30_000) {
    return cached.entry;
  }
  const entry = (await env.GH_TOKEN_KV.get(`proxy:${hash}`, "json")) as ProxyIndexEntry | null;
  if (entry && entry.tenant_id && entry.token_id) {
    proxyIndexCache.set(hash, { ts: Date.now(), entry });
    pruneMap(proxyIndexCache);
    return entry;
  }
  return null;
}

export async function loadCronActiveTenants(env: WorkerEnv): Promise<string[]> {
  const now = Date.now();
  if (cronActiveSetCache.set && now - cronActiveSetCache.ts < 60_000) {
    return Array.from(cronActiveSetCache.set);
  }
  const list = (await env.GH_TOKEN_KV.get(CRON_TENANTS_KEY, "json")) as string[] | null;
  const arr = Array.isArray(list) ? list.map(String) : [];
  cronActiveSetCache.set = new Set(arr);
  cronActiveSetCache.ts = now;
  return arr;
}

async function syncCronActiveFlag(env: WorkerEnv, tenantId: string, store: StoreData): Promise<void> {
  const needsCron =
    store.automations.some((j) => j.enabled) ||
    store.tokens.some((t) => !t.revoked && Boolean(t.auto_revoke_at));
  const current = new Set(await loadCronActiveTenants(env));
  const had = current.has(tenantId);
  if (needsCron && !had) {
    current.add(tenantId);
    await env.GH_TOKEN_KV.put(CRON_TENANTS_KEY, JSON.stringify(Array.from(current)));
    cronActiveSetCache.set = current;
    cronActiveSetCache.ts = Date.now();
  } else if (!needsCron && had) {
    current.delete(tenantId);
    await env.GH_TOKEN_KV.put(CRON_TENANTS_KEY, JSON.stringify(Array.from(current)));
    cronActiveSetCache.set = current;
    cronActiveSetCache.ts = Date.now();
  }
}

export async function loadTenantStore(
  env: WorkerEnv,
  tenantId: string,
  encKey: string,
  allowLegacyMigration = false
): Promise<StoreData> {
  const rawCipher = (await env.GH_TOKEN_KV.get(tenantStateKey(tenantId), "text")) as string | null;
  if (rawCipher) {
    const plain = await decryptTenantSecret(rawCipher, encKey, tenantId, "state");
    return normalizeStore(JSON.parse(plain) as Partial<StoreData>);
  }

  // Seamless one-time migration from legacy single-tenant `studio:state:v1` into the admin/owner's encrypted tenant space
  if (allowLegacyMigration) {
    const legacy = (await env.GH_TOKEN_KV.get(LEGACY_STORE_KEY, "json")) as Partial<StoreData> | null;
    if (legacy && typeof legacy === "object") {
      const migrated = normalizeStore(legacy);
      // Re-encrypt legacy PEMs with per-tenant HKDF + AAD
      for (const app of migrated.apps) {
        if (app.pem_encrypted && !app.pem_encrypted.startsWith("v2.")) {
          try {
            const pemPlain = await decryptSecret(app.pem_encrypted, encKey);
            app.pem_encrypted = await encryptTenantSecret(pemPlain, encKey, tenantId, `pem:${app.id}`);
          } catch {
            // Keep as-is; decryptTenantSecret falls back to legacy
          }
        }
      }
      await saveTenantStore(env, tenantId, migrated, encKey);
      // Index all active proxy tokens for O(1) lookup
      for (const tok of migrated.tokens) {
        if (tok.token_kind === "proxy" && !tok.revoked && tok.token.startsWith("ghts_")) {
          const expMs = new Date(tok.expires_at).getTime();
          if (Number.isFinite(expMs) && expMs > Date.now()) {
            await indexProxyToken(env, tok.token, tenantId, tok.id, tok.expires_at);
          }
        }
      }
      return migrated;
    }
  }

  return normalizeStore(null);
}

export async function saveTenantStore(
  env: WorkerEnv,
  tenantId: string,
  store: StoreData,
  encKey: string
): Promise<void> {
  store.logs = store.logs.slice(0, MAX_AUDIT_LOGS);
  store.tokens = trimTokensPreservingActive(store.tokens, MAX_STORED_TOKENS);
  const cipher = await encryptTenantSecret(JSON.stringify(store), encKey, tenantId, "state");
  await env.GH_TOKEN_KV.put(tenantStateKey(tenantId), cipher);
  await syncCronActiveFlag(env, tenantId, store);
}

export async function loadLegacyStoreRaw(env: WorkerEnv): Promise<StoreData | null> {
  const raw = (await env.GH_TOKEN_KV.get(LEGACY_STORE_KEY, "json")) as Partial<StoreData> | null;
  if (!raw || typeof raw !== "object") return null;
  return normalizeStore(raw);
}

export async function saveLegacyStoreRaw(env: WorkerEnv, store: StoreData): Promise<void> {
  store.logs = store.logs.slice(0, MAX_AUDIT_LOGS);
  store.tokens = trimTokensPreservingActive(store.tokens, MAX_STORED_TOKENS);
  await env.GH_TOKEN_KV.put(LEGACY_STORE_KEY, JSON.stringify(store));
}

// ==================== ZERO-COST PER-TENANT RATE LIMIT & CONCURRENCY GUARD ====================

const inFlightByKey = new Map<string, number>();
const rateWindowByKey = new Map<string, { windowStart: number; count: number }>();

export async function acquireGuardSlot(
  env: WorkerEnv,
  key: string,
  rpmLimit: number,
  maxConcurrency: number
): Promise<{ ok: true; release: () => void } | { ok: false; status: 429; retryAfter: number; reason: string }> {
  // 1. Cloudflare native Rate Limiting binding (if bound in wrangler.toml)
  if (env.RATE_LIMITER) {
    try {
      const res = await env.RATE_LIMITER.limit({ key });
      if (!res.success) {
        return { ok: false, status: 429, retryAfter: 10, reason: "Rate limit exceeded via Cloudflare Rate Limiter" };
      }
    } catch {
      // Fall through to isolate limiter
    }
  }

  // 2. Isolate sliding-window RPM check (zero KV cost)
  const now = Date.now();
  const win = rateWindowByKey.get(key);
  if (!win || now - win.windowStart >= 60_000) {
    rateWindowByKey.set(key, { windowStart: now, count: 1 });
    pruneMap(rateWindowByKey);
  } else {
    if (win.count >= rpmLimit) {
      const retryAfter = Math.max(1, Math.ceil((60_000 - (now - win.windowStart)) / 1000));
      return { ok: false, status: 429, retryAfter, reason: `Rate limit exceeded: ${rpmLimit} req/min` };
    }
    win.count += 1;
  }

  // 3. Per-tenant in-flight concurrency guard (zero KV cost)
  const active = inFlightByKey.get(key) || 0;
  if (active >= maxConcurrency) {
    return { ok: false, status: 429, retryAfter: 2, reason: `Concurrency limit exceeded: max ${maxConcurrency}` };
  }
  inFlightByKey.set(key, active + 1);

  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      const cur = (inFlightByKey.get(key) || 1) - 1;
      if (cur <= 0) inFlightByKey.delete(key);
      else inFlightByKey.set(key, cur);
    },
  };
}
