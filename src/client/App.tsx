import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Avatar,
  Banner,
  Button,
  ButtonGroup,
  Checkbox,
  CounterLabel,
  FormControl,
  Header,
  Heading,
  Label,
  LabelGroup,
  NavList,
  PageHeader,
  PageLayout,
  SegmentedControl,
  Select,
  Spinner,
  Stack,
  Text,
  Textarea,
  TextInput,
  useTheme,
} from "@primer/react";
import {
  AppsIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  DownloadIcon,
  DuplicateIcon,
  GearIcon,
  KeyIcon,
  LockIcon,
  MarkGithubIcon,
  MoonIcon,
  PlayIcon,
  PlusIcon,
  RepoIcon,
  SearchIcon,
  ShieldCheckIcon,
  SignOutIcon,
  SunIcon,
  SyncIcon,
  TrashIcon,
  UploadIcon,
  WorkflowIcon,
} from "@primer/octicons-react";
import {
  GITHUB_PERMISSIONS,
  PERM_MAX_MAP,
  PERM_RANK,
  clampLevel,
  type AdminPolicy,
  type AppConfig,
  type QuotaUsage,
  type TenantSummary,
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
import {
  MESSAGES,
  PERM_DESC_ZH,
  PERM_LABELS_ZH,
  detectInitialLocale,
  formatAuditEvent,
  formatGroup,
  formatLevel,
  formatLocalDateTime,
  formatRemaining,
  formatTrigger,
  formatUnit,
  persistLocale,
  type Locale,
} from "./i18n";

type Tab = "templates" | "tokens" | "automations" | "apps" | "settings" | "admin";
type ThemeChoice = "day" | "night" | "auto";

interface StudioState {
  apps: AppConfig[];
  templates: TokenTemplate[];
  automations: AutomationJob[];
  tokens: IssuedTokenRecord[];
  settings: GlobalSettings;
  audit: AuditLog[];
}

const EMPTY_STATE: StudioState = {
  apps: [],
  templates: [],
  automations: [],
  tokens: [],
  settings: {
    api_version: "2026-03-10",
    jwt_duration_min: 9,
    webhook_enabled: false,
    webhook_url: "",
    webhook_headers: {},
  },
  audit: [],
};

const CARD_STYLE: React.CSSProperties = {
  border: "1px solid var(--borderColor-default)",
  borderRadius: 8,
  backgroundColor: "var(--bgColor-default)",
  padding: 16,
};

const SUBCARD_STYLE: React.CSSProperties = {
  border: "1px solid var(--borderColor-muted)",
  borderRadius: 6,
  backgroundColor: "var(--bgColor-muted)",
  padding: 12,
};

const GUIDE_TEXT_STYLE: React.CSSProperties = {
  fontSize: 13,
  lineHeight: 1.55,
  color: "var(--fgColor-muted)",
  fontWeight: 400,
  margin: 0,
};

const NATIVE_INPUT_STYLE: React.CSSProperties = {
  height: 32,
  padding: "4px 10px",
  borderRadius: 6,
  border: "1px solid var(--borderColor-default)",
  backgroundColor: "var(--bgColor-default)",
  color: "var(--fgColor-default)",
  fontSize: 14,
  fontFamily: "inherit",
  lineHeight: "20px",
};

function GuideText({ children, style }: { children: React.ReactNode; style?: React.CSSProperties }) {
  return <p style={{ ...GUIDE_TEXT_STYLE, ...style }}>{children}</p>;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toLocalDateStr(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalTimeStr(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function defaultFutureCalendar(daysAhead = 2): { date: string; time: string } {
  const d = new Date(Date.now() + daysAhead * 86400_000);
  return { date: toLocalDateStr(d), time: toLocalTimeStr(d) };
}

function parseIsoToLocalParts(iso: string): { date: string; time: string } {
  if (!iso) return defaultFutureCalendar(2);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return defaultFutureCalendar(2);
  return { date: toLocalDateStr(d), time: toLocalTimeStr(d) };
}

function combineLocalDateTimeToIso(dateStr: string, timeStr: string): string {
  if (!dateStr) return "";
  const [y, m, day] = dateStr.split("-").map(Number);
  const [hh, mm] = (timeStr || "23:59").split(":").map(Number);
  if (!y || !m || !day) return "";
  const d = new Date(y, m - 1, day, Number.isFinite(hh) ? hh : 23, Number.isFinite(mm) ? mm : 59, 0, 0);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString();
}

function newBlankTemplate(defaultAppId: string): TokenTemplate {
  const fut = defaultFutureCalendar(2);
  return {
    id: "",
    name: "",
    app_id: defaultAppId,
    description: "",
    naming_pattern: "{template}-{date}-{seq}",
    name_regex: "",
    expiry_mode: "proxy_lease",
    expiry_target: "duration",
    ttl_value: 48,
    ttl_unit: "hours",
    expires_on: combineLocalDateTimeToIso(fut.date, fut.time),
    revoke_previous: false,
    repo_mode: "all",
    repo_visibility: "all",
    repo_include_regex: "",
    repo_exclude_regex: "",
    exclude_archived: false,
    exclude_forks: false,
    repositories: [],
    permissions: { contents: "write", metadata: "read" },
  };
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
    ...init,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data as T;
}

export function App() {
  const { setColorMode } = useTheme();
  const [locale, setLocale] = useState<Locale>(() => detectInitialLocale());
  const t = MESSAGES[locale];

  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => {
    const saved = localStorage.getItem("ghts_theme");
    return saved === "day" || saved === "night" || saved === "auto" ? saved : "auto";
  });

  useEffect(() => {
    setColorMode(themeChoice);
    localStorage.setItem("ghts_theme", themeChoice);
  }, [themeChoice, setColorMode]);

  useEffect(() => {
    document.title = t.appTitle;
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  }, [locale, t.appTitle]);

  const toggleLocale = (next: Locale) => {
    setLocale(next);
    persistLocale(next);
  };

  const [authLoading, setAuthLoading] = useState(true);
  const [user, setUser] = useState<UserInfo | null>(null);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<string>("");
  const [quota, setQuota] = useState<QuotaUsage | null>(null);
  const [redirectingLogin, setRedirectingLogin] = useState(false);
  const [adminPolicy, setAdminPolicy] = useState<AdminPolicy | null>(null);
  const [adminUsers, setAdminUsers] = useState<TenantSummary[]>([]);
  const [adminStats, setAdminStats] = useState<{
    total_users: number;
    active_cron_tenants: number;
    cf_rate_limiter_bound: boolean;
    cf_access_required: boolean;
  } | null>(null);
  const [adminAllowedText, setAdminAllowedText] = useState("");
  const [adminBannedText, setAdminBannedText] = useState("");

  const [state, setState] = useState<StudioState>(EMPTY_STATE);
  const [tab, setTab] = useState<Tab>("templates");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "critical" | "info"; text: string } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const flash = useCallback((kind: "success" | "critical" | "info", text: string) => {
    setNotice({ kind, text });
  }, []);

  const loadState = useCallback(async () => {
    const data = await apiFetch<Record<string, any>>("/api/state");
    const tokensRaw = Array.isArray(data?.issued_tokens)
      ? data.issued_tokens
      : Array.isArray(data?.tokens)
      ? data.tokens
      : [];
    const auditRaw = Array.isArray(data?.logs)
      ? data.logs
      : Array.isArray(data?.audit)
      ? data.audit
      : [];
    setState({
      apps: Array.isArray(data?.apps) ? data.apps : [],
      templates: Array.isArray(data?.templates) ? data.templates : [],
      automations: Array.isArray(data?.automations) ? data.automations : [],
      tokens: tokensRaw,
      audit: auditRaw,
      settings: { ...EMPTY_STATE.settings, ...(data?.settings && typeof data.settings === "object" ? data.settings : {}) },
    });
    setSessionExpiresAt(typeof data?.session_expires_at === "string" ? data.session_expires_at : "persistent");
    if (data?.quota && typeof data.quota === "object") setQuota(data.quota as QuotaUsage);
  }, []);

  const loadAdminOverview = useCallback(async () => {
    try {
      const data = await apiFetch<{
        policy: AdminPolicy;
        users: TenantSummary[];
        stats: { total_users: number; active_cron_tenants: number; cf_rate_limiter_bound: boolean; cf_access_required: boolean };
      }>("/api/admin/overview");
      setAdminPolicy(data.policy);
      setAdminUsers(Array.isArray(data.users) ? data.users : []);
      setAdminStats(data.stats || null);
      setAdminAllowedText((data.policy.allowed_users || []).join(", "));
      setAdminBannedText((data.policy.banned_users || []).join(", "));
    } catch (e: any) {
      flash("critical", e.message);
    }
  }, [flash]);

  const handleSaveAdminPolicy = async (override?: Partial<AdminPolicy>) => {
    if (!adminPolicy) return;
    setBusy(true);
    try {
      const payload: Partial<AdminPolicy> = {
        ...adminPolicy,
        allowed_users: adminAllowedText.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
        banned_users: adminBannedText.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
        ...override,
      };
      const saved = await apiFetch<AdminPolicy>("/api/admin/policy", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setAdminPolicy(saved);
      setAdminAllowedText((saved.allowed_users || []).join(", "));
      setAdminBannedText((saved.banned_users || []).join(", "));
      flash("success", locale === "zh" ? "管理员策略已保存并生效" : "Admin policy saved");
      await loadAdminOverview();
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const me = await apiFetch<{ authenticated: boolean; user?: UserInfo }>("/api/me");
        if (me.authenticated && me.user) {
          setUser(me.user);
          await loadState();
        }
      } catch (e: any) {
        flash("critical", e.message);
      } finally {
        setAuthLoading(false);
      }
    })();
  }, [loadState, flash]);

  const copyText = useCallback(
    async (text: string, label?: string) => {
      try {
        await navigator.clipboard.writeText(text);
        flash("success", label || t.copied);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        flash("success", label || t.copied);
      }
    },
    [flash, t.copied]
  );

  // ---------------- Apps State ----------------
  const [appEditId, setAppEditId] = useState<string>("");
  const [appName, setAppName] = useState("");
  const [appClientId, setAppClientId] = useState("");
  const [appInstallId, setAppInstallId] = useState("");
  const [appHostname, setAppHostname] = useState("api.github.com");
  const [appPem, setAppPem] = useState("");
  const [detectedInstalls, setDetectedInstalls] = useState<
    Array<{ id: string; account: string; repository_selection: string }>
  >([]);

  const resetAppForm = () => {
    setAppEditId("");
    setAppName("");
    setAppClientId("");
    setAppInstallId("");
    setAppHostname("api.github.com");
    setAppPem("");
    setDetectedInstalls([]);
  };

  const handleSaveApp = async () => {
    setBusy(true);
    try {
      const payload = {
        name: appName.trim(),
        client_id: appClientId.trim(),
        installation_id: appInstallId.trim(),
        hostname: appHostname.trim() || "api.github.com",
        pem: appPem.trim() || undefined,
      };
      if (appEditId) {
        await apiFetch(`/api/apps/${appEditId}`, { method: "PUT", body: JSON.stringify(payload) });
        flash("success", t.msgAppUpdated(payload.name));
      } else {
        await apiFetch("/api/apps", { method: "POST", body: JSON.stringify(payload) });
        flash("success", t.msgAppSaved(payload.name));
      }
      resetAppForm();
      await loadState();
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDetectInstallations = async () => {
    setBusy(true);
    try {
      const data = await apiFetch<Array<{ id: string; account: string; repository_selection: string }>>(
        "/api/installations/detect",
        {
          method: "POST",
          body: JSON.stringify({
            client_id: appClientId.trim(),
            hostname: appHostname.trim() || "api.github.com",
            pem: appPem.trim(),
            app_id: appEditId || undefined,
          }),
        }
      );
      const list = Array.isArray(data) ? data : [];
      setDetectedInstalls(list);
      if (list.length === 1) {
        setAppInstallId(list[0].id);
      }
      flash("success", t.msgDetectedInstalls(list.length));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteApp = async (id: string) => {
    setBusy(true);
    try {
      await apiFetch(`/api/apps/${id}`, { method: "DELETE" });
      await loadState();
      flash("success", t.msgAppDeleted);
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  // ---------------- Templates State ----------------
  const [selectedTplIds, setSelectedTplIds] = useState<string[]>([]);
  const [editingTpl, setEditingTpl] = useState<TokenTemplate | null>(null);
  const [calDate, setCalDate] = useState<string>(() => defaultFutureCalendar(2).date);
  const [calTime, setCalTime] = useState<string>(() => defaultFutureCalendar(2).time);
  const [extraReposText, setExtraReposText] = useState("");
  const [customPermsText, setCustomPermsText] = useState("");
  const [repoList, setRepoList] = useState<RepoItem[]>([]);
  const [repoLoading, setRepoLoading] = useState(false);
  const [repoError, setRepoError] = useState<string>("");
  const [repoSearch, setRepoSearch] = useState("");
  const [repoPreview, setRepoPreview] = useState<string[] | null>(null);
  const [appGrantedPerms, setAppGrantedPerms] = useState<Record<string, GrantedLevel> | null>(null);
  const [permSearch, setPermSearch] = useState("");
  const [permGroupFilter, setPermGroupFilter] = useState<"all" | "repository" | "organization">("all");
  const [selectedPermKeys, setSelectedPermKeys] = useState<string[]>([]);

  const loadAppContext = useCallback(async (appId: string, forceRefresh = false) => {
    if (!appId) {
      setRepoList([]);
      setRepoError("");
      setAppGrantedPerms(null);
      return;
    }
    setRepoLoading(true);
    setRepoError("");
    try {
      const qs = forceRefresh ? "&refresh=1" : "";
      const [reposOut, permsOut] = await Promise.allSettled([
        apiFetch<RepoItem[]>(`/api/repos?app_id=${encodeURIComponent(appId)}${qs}`),
        apiFetch<{ permissions: Record<string, GrantedLevel> }>(`/api/apps/${encodeURIComponent(appId)}/permissions`),
      ]);
      if (reposOut.status === "fulfilled") {
        setRepoList(Array.isArray(reposOut.value) ? reposOut.value : []);
      } else {
        setRepoList([]);
        setRepoError(reposOut.reason?.message || String(reposOut.reason || "Failed to load repositories"));
      }
      if (permsOut.status === "fulfilled") {
        setAppGrantedPerms(permsOut.value?.permissions || null);
      } else {
        setAppGrantedPerms(null);
      }
    } finally {
      setRepoLoading(false);
    }
  }, []);

  const openTemplateEditor = useCallback(
    (tpl: TokenTemplate | null) => {
      const target = tpl
        ? {
            ...tpl,
            expiry_target: tpl.expiry_target || "duration",
            expires_on: tpl.expires_on || "",
            permissions: { ...tpl.permissions },
            repositories: [...tpl.repositories],
          }
        : newBlankTemplate(state.apps[0]?.id || "");
      const knownKeys = new Set(GITHUB_PERMISSIONS.map((p) => p.key));
      const extraPerms: Record<string, PermissionLevel> = {};
      const cleanPerms: Record<string, PermissionLevel> = {};
      for (const [k, v] of Object.entries(target.permissions || {})) {
        if (knownKeys.has(k)) cleanPerms[k] = v;
        else if (v) extraPerms[k] = v;
      }
      target.permissions = cleanPerms;
      setCustomPermsText(Object.keys(extraPerms).length ? JSON.stringify(extraPerms, null, 2) : "");
      setExtraReposText("");
      setRepoPreview(null);
      setSelectedPermKeys([]);
      const calParts = parseIsoToLocalParts(target.expires_on);
      setCalDate(calParts.date);
      setCalTime(calParts.time);
      setEditingTpl(target);
      if (target.app_id) {
        loadAppContext(target.app_id);
      }
    },
    [state.apps, loadAppContext]
  );

  const buildTemplatePayload = (): TokenTemplate | null => {
    if (!editingTpl) return null;
    const mergedPerms: Record<string, PermissionLevel> = { ...editingTpl.permissions };
    if (customPermsText.trim()) {
      const parsed = JSON.parse(customPermsText);
      for (const [k, v] of Object.entries(parsed)) {
        if (v === "read" || v === "write" || v === "admin") {
          mergedPerms[k] = v;
        }
      }
    }
    const extraRepos = extraReposText
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedRepos = Array.from(new Set([...editingTpl.repositories, ...extraRepos]));
    const expiresOnIso =
      editingTpl.expiry_mode === "proxy_lease" && editingTpl.expiry_target === "calendar"
        ? combineLocalDateTimeToIso(calDate, calTime)
        : "";
    return {
      ...editingTpl,
      name: editingTpl.name.trim(),
      repositories: mergedRepos,
      permissions: mergedPerms,
      expires_on: expiresOnIso,
    };
  };

  const handleSaveTemplate = async (asCopy = false) => {
    setBusy(true);
    try {
      const payload = buildTemplatePayload();
      if (!payload) return;
      if (payload.expiry_mode === "proxy_lease" && payload.expiry_target === "calendar") {
        const ts = payload.expires_on ? Date.parse(payload.expires_on) : NaN;
        if (!Number.isFinite(ts) || ts <= Date.now() + 30_000) {
          flash("critical", t.tplCalInvalid);
          setBusy(false);
          return;
        }
      }
      if (asCopy || !payload.id) {
        const copyPayload = asCopy ? { ...payload, id: "", name: `${payload.name}-copy` } : payload;
        await apiFetch("/api/templates", { method: "POST", body: JSON.stringify(copyPayload) });
        flash("success", asCopy ? t.msgTplSavedCopy(copyPayload.name) : t.msgTplCreated(copyPayload.name));
      } else {
        await apiFetch(`/api/templates/${payload.id}`, { method: "PUT", body: JSON.stringify(payload) });
        flash("success", t.msgTplUpdated(payload.name));
      }
      setEditingTpl(null);
      await loadState();
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateToken = async (tplId: string) => {
    setBusy(true);
    try {
      const rec = await apiFetch<IssuedTokenRecord>(`/api/templates/${tplId}/generate`, { method: "POST" });
      await loadState();
      setTab("tokens");
      flash(
        "success",
        t.msgTokenIssued(
          rec.batch_name,
          formatLocalDateTime(rec.expires_at, locale),
          rec.clamped_count
        )
      );
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleBatchGenerate = async () => {
    if (!selectedTplIds.length) return;
    setBusy(true);
    try {
      const res = await apiFetch<{
        results: IssuedTokenRecord[];
        errors: Array<{ id: string; error: string }>;
      }>("/api/templates/batch-generate", {
        method: "POST",
        body: JSON.stringify({ ids: selectedTplIds }),
      });
      const ok = Array.isArray(res?.results) ? res.results.length : 0;
      const failList = Array.isArray(res?.errors) ? res.errors : [];
      await loadState();
      setTab("tokens");
      flash("success", t.msgBatchGen(ok, failList.length, failList[0]?.error));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDuplicateTemplate = async (id: string) => {
    setBusy(true);
    try {
      const copy = await apiFetch<TokenTemplate>(`/api/templates/${id}/duplicate`, { method: "POST" });
      await loadState();
      flash("success", t.msgTplCopied(copy.name));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleBatchDuplicate = async () => {
    if (!selectedTplIds.length) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ created: TokenTemplate[] }>("/api/templates/batch-duplicate", {
        method: "POST",
        body: JSON.stringify({ ids: selectedTplIds }),
      });
      await loadState();
      flash("success", t.msgTplBatchDup(res.created.length));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleBatchDeleteTemplates = async () => {
    if (!selectedTplIds.length) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ deleted: number }>("/api/templates/batch-delete", {
        method: "POST",
        body: JSON.stringify({ ids: selectedTplIds }),
      });
      setSelectedTplIds([]);
      await loadState();
      flash("success", t.msgTplBatchDel(res.deleted));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleExportTemplates = () => {
    const list = selectedTplIds.length
      ? state.templates.filter((x) => selectedTplIds.includes(x.id))
      : state.templates;
    const blob = new Blob([JSON.stringify(list, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gh-token-templates-${toLocalDateStr(new Date())}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportTemplates = async (file: File) => {
    setBusy(true);
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw);
      const templates = Array.isArray(parsed) ? parsed : [parsed];
      const res = await apiFetch<{ imported: number }>("/api/templates/import", {
        method: "POST",
        body: JSON.stringify({ templates }),
      });
      await loadState();
      flash("success", t.msgTplImported(res.imported));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewRepos = async () => {
    if (!editingTpl?.app_id) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ matches: string[] }>("/api/repos/preview", {
        method: "POST",
        body: JSON.stringify({
          app_id: editingTpl.app_id,
          repo_mode: editingTpl.repo_mode,
          repo_visibility: editingTpl.repo_visibility,
          repo_include_regex: editingTpl.repo_include_regex,
          repo_exclude_regex: editingTpl.repo_exclude_regex,
          exclude_archived: editingTpl.exclude_archived,
          exclude_forks: editingTpl.exclude_forks,
          repositories: editingTpl.repositories,
        }),
      });
      setRepoPreview(Array.isArray(res?.matches) ? res.matches : []);
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const applyPermPreset = (preset: "max" | "readonly" | "write" | "ci" | "clear") => {
    if (!editingTpl) return;
    const next: Record<string, PermissionLevel> = {};
    if (preset === "max") {
      for (const p of GITHUB_PERMISSIONS) {
        const cap = appGrantedPerms ? appGrantedPerms[p.key] : PERM_MAX_MAP[p.key];
        if (cap) next[p.key] = cap;
      }
    } else if (preset === "readonly") {
      for (const p of GITHUB_PERMISSIONS) {
        if (p.levels.includes("read")) {
          const cap = appGrantedPerms ? appGrantedPerms[p.key] : "read";
          if (cap) next[p.key] = clampLevel("read", cap);
        }
      }
    } else if (preset === "write") {
      const want: Record<string, PermissionLevel> = {
        contents: "write",
        metadata: "read",
        pull_requests: "write",
        issues: "write",
      };
      for (const [k, v] of Object.entries(want)) {
        const cap = appGrantedPerms ? appGrantedPerms[k] : PERM_MAX_MAP[k];
        if (cap) next[k] = clampLevel(v, cap);
      }
    } else if (preset === "ci") {
      const want: Record<string, PermissionLevel> = {
        contents: "write",
        metadata: "read",
        actions: "write",
        workflows: "write",
        checks: "write",
        statuses: "write",
        deployments: "write",
        packages: "write",
      };
      for (const [k, v] of Object.entries(want)) {
        const cap = appGrantedPerms ? appGrantedPerms[k] : PERM_MAX_MAP[k];
        if (cap) next[k] = clampLevel(v, cap);
      }
    }
    setEditingTpl({ ...editingTpl, permissions: next });
  };

  const applyBatchPermLevel = (level: PermissionLevel | "max") => {
    if (!editingTpl || !selectedPermKeys.length) return;
    const next = { ...editingTpl.permissions };
    for (const key of selectedPermKeys) {
      const def = GITHUB_PERMISSIONS.find((p) => p.key === key);
      if (!def) continue;
      const cap = appGrantedPerms ? appGrantedPerms[key] : PERM_MAX_MAP[key];
      if (level === "") {
        delete next[key];
      } else if (level === "max") {
        if (cap) next[key] = cap;
      } else {
        const best = def.levels.includes(level) ? level : def.levels[def.levels.length - 1];
        if (cap) next[key] = clampLevel(best, cap);
      }
    }
    setEditingTpl({ ...editingTpl, permissions: next });
  };

  // ---------------- Tokens State ----------------
  const [selectedTokenIds, setSelectedTokenIds] = useState<string[]>([]);

  const tokenStats = useMemo(() => {
    let active = 0;
    let expired = 0;
    let revoked = 0;
    const list = Array.isArray(state.tokens) ? state.tokens : [];
    for (const tok of list) {
      if (tok.revoked) revoked++;
      else if (Date.parse(tok.expires_at) <= nowMs) expired++;
      else active++;
    }
    return { active, expired, revoked, total: state.tokens.length };
  }, [state.tokens, nowMs]);

  const handleRevokeToken = async (tok: IssuedTokenRecord) => {
    setBusy(true);
    try {
      await apiFetch("/api/tokens/revoke", { method: "POST", body: JSON.stringify({ id: tok.id }) });
      await loadState();
      flash("success", t.msgTokenRevoked(tok.batch_name));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleBatchRevoke = async () => {
    if (!selectedTokenIds.length) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ revoked: number }>("/api/tokens/batch-revoke", {
        method: "POST",
        body: JSON.stringify({ ids: selectedTokenIds }),
      });
      setSelectedTokenIds([]);
      await loadState();
      flash("success", t.msgBatchRevoked(res.revoked));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handlePruneTokens = async () => {
    setBusy(true);
    try {
      const res = await apiFetch<{ removed: number }>("/api/tokens/prune", { method: "POST" });
      setSelectedTokenIds([]);
      await loadState();
      flash("success", t.msgPruned(res.removed ?? 0));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleExtractNativeToken = async (tok: IssuedTokenRecord) => {
    setBusy(true);
    try {
      const res = await apiFetch<{ token: string; expires_at: string }>(`/api/tokens/${tok.id}/exchange`, {
        method: "POST",
      });
      await copyText(res.token, t.msgExtractedNative(formatLocalDateTime(res.expires_at, locale)));
      await loadState();
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  // ---------------- Automations State ----------------
  const [jobName, setJobName] = useState("");
  const [jobTplId, setJobTplId] = useState("");
  const [jobTrigger, setJobTrigger] = useState<"interval" | "daily" | "weekly" | "once">("daily");
  const [jobIntervalVal, setJobIntervalVal] = useState(12);
  const [jobIntervalUnit, setJobIntervalUnit] = useState<"minutes" | "hours" | "days">("hours");
  const [jobTime, setJobTime] = useState("09:00");
  const [jobRunDate, setJobRunDate] = useState(() => toLocalDateStr(new Date()));
  const [jobWeekday, setJobWeekday] = useState(0);

  const handleAddJob = async () => {
    setBusy(true);
    try {
      await apiFetch("/api/automations", {
        method: "POST",
        body: JSON.stringify({
          name: jobName.trim(),
          template_id: jobTplId || state.templates[0]?.id || "",
          trigger_type: jobTrigger,
          interval_value: jobIntervalVal,
          interval_unit: jobIntervalUnit,
          time_of_day: jobTime,
          timezone_offset_min: -new Date().getTimezoneOffset(),
          run_date: jobRunDate,
          weekday: jobWeekday,
          enabled: true,
          notify: true,
        }),
      });
      setJobName("");
      await loadState();
      flash("success", t.msgJobCreated);
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleJob = async (job: AutomationJob) => {
    setBusy(true);
    try {
      await apiFetch(`/api/automations/${job.id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      await loadState();
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleRunJob = async (job: AutomationJob) => {
    setBusy(true);
    try {
      const rec = await apiFetch<IssuedTokenRecord>(`/api/automations/${job.id}/run`, { method: "POST" });
      await loadState();
      flash("success", t.msgJobRan(job.name, rec.batch_name));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleRunAllJobs = async () => {
    setBusy(true);
    try {
      const res = await apiFetch<{
        results: IssuedTokenRecord[];
        errors: Array<{ job: string; error: string }>;
      }>("/api/automations/run-all", {
        method: "POST",
      });
      const ok = Array.isArray(res?.results) ? res.results.length : 0;
      const failList = Array.isArray(res?.errors) ? res.errors : [];
      await loadState();
      flash("success", t.msgRunAll(ok, failList.length, failList[0]?.error));
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteJob = async (id: string) => {
    setBusy(true);
    try {
      await apiFetch(`/api/automations/${id}`, { method: "DELETE" });
      await loadState();
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  // ---------------- Settings State ----------------
  const [setApiVer, setSetApiVer] = useState(state.settings.api_version);
  const [setJwtMin, setSetJwtMin] = useState(state.settings.jwt_duration_min);
  const [setWhEnabled, setSetWhEnabled] = useState(state.settings.webhook_enabled);
  const [setWhUrl, setSetWhUrl] = useState(state.settings.webhook_url);
  const [setWhHeaders, setSetWhHeaders] = useState("{}");

  useEffect(() => {
    setSetApiVer(state.settings.api_version);
    setSetJwtMin(state.settings.jwt_duration_min);
    setSetWhEnabled(state.settings.webhook_enabled);
    setSetWhUrl(state.settings.webhook_url);
    setSetWhHeaders(JSON.stringify(state.settings.webhook_headers || {}, null, 2));
  }, [state.settings]);

  const handleSaveSettings = async () => {
    setBusy(true);
    try {
      const headersObj = setWhHeaders.trim() ? JSON.parse(setWhHeaders) : {};
      await apiFetch("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          api_version: setApiVer.trim() || "2026-03-10",
          jwt_duration_min: Math.max(1, Math.min(10, Number(setJwtMin) || 9)),
          webhook_enabled: setWhEnabled,
          webhook_url: setWhUrl.trim(),
          webhook_headers: headersObj,
        }),
      });
      await loadState();
      flash("success", t.msgSettingsSaved);
    } catch (e: any) {
      flash("critical", e.message);
    } finally {
      setBusy(false);
    }
  };

  const appById = useMemo(() => new Map(state.apps.map((a) => [a.id, a])), [state.apps]);
  const tplById = useMemo(() => new Map(state.templates.map((x) => [x.id, x])), [state.templates]);

  const visibleRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase();
    return repoList.filter((r) => !q || r.name.toLowerCase().includes(q) || r.full_name.toLowerCase().includes(q));
  }, [repoList, repoSearch]);

  const visiblePerms = useMemo(() => {
    const q = permSearch.trim().toLowerCase();
    return GITHUB_PERMISSIONS.filter((p) => {
      if (permGroupFilter !== "all" && p.group !== permGroupFilter) return false;
      if (!q) return true;
      const zhLabel = PERM_LABELS_ZH[p.key] || "";
      const zhDesc = PERM_DESC_ZH[p.key] || "";
      return (
        p.key.toLowerCase().includes(q) ||
        p.label.toLowerCase().includes(q) ||
        p.desc.toLowerCase().includes(q) ||
        zhLabel.toLowerCase().includes(q) ||
        zhDesc.toLowerCase().includes(q)
      );
    });
  }, [permSearch, permGroupFilter]);

  const calendarPreviewText = useMemo(() => {
    const iso = combineLocalDateTimeToIso(calDate, calTime);
    if (!iso) return { valid: false, text: t.tplCalInvalid };
    const diff = Date.parse(iso) - nowMs;
    if (diff <= 30_000) return { valid: false, text: t.tplCalInvalid };
    return {
      valid: true,
      text: t.tplCalPreview(formatLocalDateTime(iso, locale), formatRemaining(diff, locale)),
    };
  }, [calDate, calTime, nowMs, locale, t]);

  const applyQuickCalendarDays = (days: number) => {
    const d = new Date(Date.now() + days * 86400_000);
    setCalDate(toLocalDateStr(d));
    setCalTime(toLocalTimeStr(d));
  };

  // ---------------- Auth Gate ----------------
  if (authLoading) {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", backgroundColor: "var(--bgColor-default)" }}>
        <Stack direction="horizontal" align="center" gap="normal">
          <Spinner size="medium" />
          <Text>{t.checkingSession}</Text>
        </Stack>
      </div>
    );
  }

  if (!user) {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, backgroundColor: "var(--bgColor-muted)" }}>
        <div style={{ ...CARD_STYLE, maxWidth: 440, width: "100%", padding: 32, textAlign: "center" }}>
          <Stack direction="vertical" align="center" gap="normal">
            <MarkGithubIcon size={40} />
            <Heading as="h1" style={{ fontSize: 22 }}>
              {t.appTitle}
            </Heading>
            <GuideText>{t.loginSubtitle}</GuideText>
            <Button
              variant="primary"
              size="large"
              block
              disabled={redirectingLogin}
              leadingVisual={MarkGithubIcon}
              onClick={() => {
                setRedirectingLogin(true);
                window.location.href = "/auth/login";
              }}
            >
              {redirectingLogin ? t.redirectingGithub : t.signInGithub}
            </Button>
            <SegmentedControl
              aria-label="Language"
              size="small"
              onChange={(idx) => toggleLocale(idx === 0 ? "zh" : "en")}
            >
              <SegmentedControl.Button selected={locale === "zh"}>中文</SegmentedControl.Button>
              <SegmentedControl.Button selected={locale === "en"}>English</SegmentedControl.Button>
            </SegmentedControl>
          </Stack>
        </div>
      </div>
    );
  }

  const origin = window.location.origin;

  return (
    <div style={{ minHeight: "100vh", backgroundColor: "var(--bgColor-muted)" }}>
      <Header>
        <Header.Item>
          <Header.Link href="#" onClick={(e) => { e.preventDefault(); setTab("templates"); setEditingTpl(null); }}>
            <MarkGithubIcon size={24} />
            <span style={{ marginLeft: 8, fontWeight: 600 }}>{t.appTitle}</span>
          </Header.Link>
        </Header.Item>
        <Header.Item full />
        <Header.Item>
          <SegmentedControl
            aria-label="Language"
            size="small"
            onChange={(idx) => toggleLocale(idx === 0 ? "zh" : "en")}
          >
            <SegmentedControl.Button selected={locale === "zh"}>中文</SegmentedControl.Button>
            <SegmentedControl.Button selected={locale === "en"}>EN</SegmentedControl.Button>
          </SegmentedControl>
        </Header.Item>
        <Header.Item>
          <SegmentedControl
            aria-label="Theme"
            size="small"
            onChange={(idx) => setThemeChoice(idx === 0 ? "day" : idx === 1 ? "night" : "auto")}
          >
            <SegmentedControl.Button selected={themeChoice === "day"} leadingIcon={SunIcon}>
              {t.themeLight}
            </SegmentedControl.Button>
            <SegmentedControl.Button selected={themeChoice === "night"} leadingIcon={MoonIcon}>
              {t.themeDark}
            </SegmentedControl.Button>
            <SegmentedControl.Button selected={themeChoice === "auto"}>
              {t.themeAuto}
            </SegmentedControl.Button>
          </SegmentedControl>
        </Header.Item>
        <Header.Item>
          <Header.Link href="https://github.com/settings/apps" target="_blank" rel="noreferrer">
            {t.devSettings}
          </Header.Link>
        </Header.Item>
        <Header.Item>
          <Stack direction="horizontal" align="center" gap="condensed">
            <Avatar src={user.avatar_url} size={24} alt={user.login} />
            <Text style={{ fontSize: 13 }}>{user.login}</Text>
            <Button
              size="small"
              variant="invisible"
              leadingVisual={SignOutIcon}
              onClick={async () => {
                await apiFetch("/auth/logout", { method: "POST" });
                setUser(null);
              }}
            >
              {t.signOut}
            </Button>
          </Stack>
        </Header.Item>
      </Header>

      <PageLayout containerWidth="xlarge" padding="normal" columnGap="normal">
        <PageLayout.Pane position="start" width="small" sticky>
          <NavList>
            <NavList.Group title={t.navGroupTokens}>
              <NavList.Item
                aria-current={tab === "templates" ? "page" : undefined}
                onClick={() => { setTab("templates"); setEditingTpl(null); }}
              >
                <NavList.LeadingVisual><ShieldCheckIcon /></NavList.LeadingVisual>
                {t.navTemplates}
                <NavList.TrailingVisual><CounterLabel>{state.templates.length}</CounterLabel></NavList.TrailingVisual>
              </NavList.Item>
              <NavList.Item
                aria-current={tab === "tokens" ? "page" : undefined}
                onClick={() => setTab("tokens")}
              >
                <NavList.LeadingVisual><KeyIcon /></NavList.LeadingVisual>
                {t.navTokens}
                <NavList.TrailingVisual><CounterLabel>{tokenStats.active}</CounterLabel></NavList.TrailingVisual>
              </NavList.Item>
              <NavList.Item
                aria-current={tab === "automations" ? "page" : undefined}
                onClick={() => setTab("automations")}
              >
                <NavList.LeadingVisual><WorkflowIcon /></NavList.LeadingVisual>
                {t.navAutomations}
                <NavList.TrailingVisual><CounterLabel>{state.automations.length}</CounterLabel></NavList.TrailingVisual>
              </NavList.Item>
            </NavList.Group>
            <NavList.Group title={t.navGroupConfig}>
              <NavList.Item
                aria-current={tab === "apps" ? "page" : undefined}
                onClick={() => setTab("apps")}
              >
                <NavList.LeadingVisual><AppsIcon /></NavList.LeadingVisual>
                {t.navApps}
                <NavList.TrailingVisual><CounterLabel>{state.apps.length}</CounterLabel></NavList.TrailingVisual>
              </NavList.Item>
              <NavList.Item
                aria-current={tab === "settings" ? "page" : undefined}
                onClick={() => setTab("settings")}
              >
                <NavList.LeadingVisual><GearIcon /></NavList.LeadingVisual>
                {t.navSettings}
              </NavList.Item>
              {user?.is_admin && (
                <NavList.Item
                  aria-current={tab === "admin" ? "page" : undefined}
                  onClick={() => {
                    setTab("admin");
                    loadAdminOverview();
                  }}
                >
                  <NavList.LeadingVisual><LockIcon /></NavList.LeadingVisual>
                  {locale === "zh" ? "管理员管控" : "Admin Controls"}
                </NavList.Item>
              )}
            </NavList.Group>
          </NavList>
        </PageLayout.Pane>

        <PageLayout.Content>
          <Stack direction="vertical" gap="normal">
            {notice && (
              <Banner
                variant={notice.kind === "critical" ? "critical" : notice.kind === "success" ? "success" : "info"}
                title={notice.kind === "critical" ? t.noticeError : notice.kind === "success" ? t.noticeSuccess : t.noticeInfo}
                description={notice.text}
                onDismiss={() => setNotice(null)}
              />
            )}

            {/* ================= TEMPLATES LIST ================= */}
            {tab === "templates" && !editingTpl && (
              <Stack direction="vertical" gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title>{t.tplTitle}</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Button variant="primary" leadingVisual={PlusIcon} onClick={() => openTemplateEditor(null)}>
                      {t.tplNew}
                    </Button>
                  </PageHeader.Actions>
                  <PageHeader.Description>
                    <GuideText>{t.guideTemplatesPage}</GuideText>
                  </PageHeader.Description>
                </PageHeader>

                <div style={{ ...CARD_STYLE, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
                  <Stack direction="horizontal" align="center" gap="condensed">
                    <Checkbox
                      checked={state.templates.length > 0 && selectedTplIds.length === state.templates.length}
                      indeterminate={selectedTplIds.length > 0 && selectedTplIds.length < state.templates.length}
                      onChange={(e) =>
                        setSelectedTplIds(e.target.checked ? state.templates.map((x) => x.id) : [])
                      }
                    />
                    <Text style={{ fontSize: 13, color: "var(--fgColor-muted)" }}>
                      {selectedTplIds.length > 0
                        ? t.tplSelectedCount(selectedTplIds.length, state.templates.length)
                        : t.tplTotalCount(state.templates.length)}
                    </Text>
                  </Stack>
                  <Stack direction="horizontal" gap="condensed" wrap="wrap">
                    <Button size="small" variant="primary" leadingVisual={PlayIcon} disabled={busy || !selectedTplIds.length} onClick={handleBatchGenerate}>
                      {t.tplBatchGenerate}
                    </Button>
                    <Button size="small" leadingVisual={DuplicateIcon} disabled={busy || !selectedTplIds.length} onClick={handleBatchDuplicate}>
                      {t.tplBatchDuplicate}
                    </Button>
                    <Button size="small" leadingVisual={DownloadIcon} onClick={handleExportTemplates}>
                      {t.tplExportJson}
                    </Button>
                    <label style={{ display: "inline-flex" }}>
                      <input
                        type="file"
                        accept="application/json"
                        style={{ display: "none" }}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) handleImportTemplates(f);
                          e.target.value = "";
                        }}
                      />
                      <Button as="span" size="small" leadingVisual={UploadIcon}>
                        {t.tplImportJson}
                      </Button>
                    </label>
                    <Button size="small" variant="danger" leadingVisual={TrashIcon} disabled={busy || !selectedTplIds.length} onClick={handleBatchDeleteTemplates}>
                      {t.tplBatchDelete}
                    </Button>
                  </Stack>
                </div>

                {state.templates.length === 0 ? (
                  <div style={{ ...CARD_STYLE, textAlign: "center", padding: 40 }}>
                    <Heading as="h3" style={{ fontSize: 16, marginBottom: 8 }}>{t.tplEmptyTitle}</Heading>
                    <GuideText>{t.tplEmptyDesc}</GuideText>
                  </div>
                ) : (
                  <Stack direction="vertical" gap="condensed">
                    {state.templates.map((tpl) => {
                      const app = appById.get(tpl.app_id);
                      const permEntries = Object.entries(tpl.permissions || {}).filter(([, v]) => Boolean(v));
                      const modeText =
                        tpl.expiry_mode === "proxy_lease"
                          ? tpl.expiry_target === "calendar" && tpl.expires_on
                            ? `${t.tplModeProxy} · ${t.tplCalendarTag(formatLocalDateTime(tpl.expires_on, locale))}`
                            : `${t.tplModeProxy} · ${tpl.ttl_value} ${formatUnit(tpl.ttl_unit, locale)}`
                          : tpl.expiry_mode === "auto_revoke"
                          ? `${t.tplModeAutoRevoke} · ${tpl.ttl_value} ${formatUnit(tpl.ttl_unit, locale)}`
                          : t.tplModeNatural;

                      return (
                        <div key={tpl.id} style={CARD_STYLE}>
                          <Stack direction="vertical" gap="condensed">
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                              <Stack direction="horizontal" align="center" gap="condensed">
                                <Checkbox
                                  checked={selectedTplIds.includes(tpl.id)}
                                  onChange={(e) =>
                                    setSelectedTplIds((prev) =>
                                      e.target.checked ? [...prev, tpl.id] : prev.filter((x) => x !== tpl.id)
                                    )
                                  }
                                />
                                <Heading as="h3" style={{ fontSize: 16 }}>{tpl.name}</Heading>
                                <Label variant={tpl.expiry_mode === "proxy_lease" ? "accent" : "secondary"}>{modeText}</Label>
                                <Label variant="secondary">{app ? app.name : t.tplUnboundApp}</Label>
                                <Label variant="secondary">
                                  {tpl.repo_mode === "all"
                                    ? t.tplAllRepos
                                    : tpl.repo_mode === "manual"
                                    ? t.tplRepoCount(tpl.repositories.length)
                                    : t.tplRepoModeRegex}
                                </Label>
                              </Stack>
                              <Stack direction="horizontal" gap="condensed">
                                <Button size="small" variant="primary" leadingVisual={PlayIcon} disabled={busy} onClick={() => handleGenerateToken(tpl.id)}>
                                  {t.tplGenerate}
                                </Button>
                                <Button size="small" leadingVisual={DuplicateIcon} disabled={busy} onClick={() => handleDuplicateTemplate(tpl.id)}>
                                  {t.tplDuplicate}
                                </Button>
                                <Button size="small" onClick={() => openTemplateEditor(tpl)}>
                                  {t.tplEdit}
                                </Button>
                              </Stack>
                            </div>
                            {tpl.description && <GuideText>{tpl.description}</GuideText>}
                            <LabelGroup>
                              {permEntries.slice(0, 8).map(([k, v]) => (
                                <Label key={k} variant="secondary">
                                  {locale === "zh" ? PERM_LABELS_ZH[k] || k : k} · {formatLevel(v, locale)}
                                </Label>
                              ))}
                              {permEntries.length > 8 && <Label variant="secondary">{t.tplMoreCount(permEntries.length - 8)}</Label>}
                            </LabelGroup>
                          </Stack>
                        </div>
                      );
                    })}
                  </Stack>
                )}
              </Stack>
            )}

            {/* ================= TEMPLATE EDITOR ================= */}
            {tab === "templates" && editingTpl && (
              <Stack direction="vertical" gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title>{editingTpl.id ? t.tplEditTitle : t.tplNewTitle}</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Stack direction="horizontal" gap="condensed">
                      <Button onClick={() => setEditingTpl(null)}>{t.tplCancel}</Button>
                      {editingTpl.id && (
                        <Button disabled={busy} onClick={() => handleSaveTemplate(true)}>
                          {t.tplSaveAsCopy}
                        </Button>
                      )}
                      <Button variant="primary" disabled={busy || !editingTpl.name.trim() || !editingTpl.app_id} onClick={() => handleSaveTemplate(false)}>
                        {t.tplSave}
                      </Button>
                    </Stack>
                  </PageHeader.Actions>
                </PageHeader>

                {/* Section 1: General */}
                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="normal">
                    <div>
                      <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{t.tplSecGeneral}</Heading>
                      <GuideText>{t.tplGuideGeneral}</GuideText>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
                      <FormControl required>
                        <FormControl.Label>{t.tplFieldName}</FormControl.Label>
                        <TextInput
                          block
                          placeholder={t.tplNamePlaceholder}
                          value={editingTpl.name}
                          onChange={(e) => setEditingTpl({ ...editingTpl, name: e.target.value })}
                        />
                      </FormControl>
                      <FormControl required>
                        <FormControl.Label>{t.tplFieldApp}</FormControl.Label>
                        <Select
                          block
                          value={editingTpl.app_id}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            setEditingTpl({ ...editingTpl, app_id: nextId });
                            loadAppContext(nextId);
                          }}
                        >
                          <Select.Option value="">{t.tplSelectApp}</Select.Option>
                          {state.apps.map((a) => (
                            <Select.Option key={a.id} value={a.id}>
                              {a.name}
                            </Select.Option>
                          ))}
                        </Select>
                      </FormControl>
                    </div>
                    <FormControl>
                      <FormControl.Label>{t.tplFieldDesc}</FormControl.Label>
                      <TextInput
                        block
                        placeholder={t.tplDescPlaceholder}
                        value={editingTpl.description}
                        onChange={(e) => setEditingTpl({ ...editingTpl, description: e.target.value })}
                      />
                    </FormControl>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
                      <FormControl>
                        <FormControl.Label>{t.tplFieldPattern}</FormControl.Label>
                        <TextInput
                          block
                          value={editingTpl.naming_pattern}
                          onChange={(e) => setEditingTpl({ ...editingTpl, naming_pattern: e.target.value })}
                        />
                        <FormControl.Caption>
                          <GuideText>{t.tplPatternCaption}</GuideText>
                        </FormControl.Caption>
                      </FormControl>
                      <FormControl>
                        <FormControl.Label>{t.tplFieldNameRegex}</FormControl.Label>
                        <TextInput
                          block
                          value={editingTpl.name_regex}
                          onChange={(e) => setEditingTpl({ ...editingTpl, name_regex: e.target.value })}
                        />
                        <FormControl.Caption>
                          <GuideText>{t.tplNameRegexCaption}</GuideText>
                        </FormControl.Caption>
                      </FormControl>
                    </div>
                  </Stack>
                </div>

                {/* Section 2: Lifecycle & Expiry */}
                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="normal">
                    <div>
                      <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{t.tplSecLifecycle}</Heading>
                      <GuideText>{t.tplGuideLifecycle}</GuideText>
                    </div>

                    <FormControl>
                      <FormControl.Label>{t.tplFieldExpiryMode}</FormControl.Label>
                      <Select
                        block
                        value={editingTpl.expiry_mode}
                        onChange={(e) => {
                          const mode = e.target.value as ExpiryMode;
                          if (mode === "auto_revoke") {
                            setEditingTpl({
                              ...editingTpl,
                              expiry_mode: mode,
                              expiry_target: "duration",
                              ttl_unit: editingTpl.ttl_unit === "seconds" ? "seconds" : "minutes",
                              ttl_value: editingTpl.ttl_unit === "seconds" ? Math.min(3540, editingTpl.ttl_value) : Math.min(59, Math.max(1, editingTpl.ttl_value)),
                            });
                          } else {
                            setEditingTpl({ ...editingTpl, expiry_mode: mode });
                          }
                        }}
                      >
                        <Select.Option value="proxy_lease">{t.tplOptProxy}</Select.Option>
                        <Select.Option value="natural">{t.tplOptNatural}</Select.Option>
                        <Select.Option value="auto_revoke">{t.tplOptAutoRevoke}</Select.Option>
                      </Select>
                    </FormControl>

                    <div style={SUBCARD_STYLE}>
                      <GuideText>
                        {editingTpl.expiry_mode === "proxy_lease"
                          ? t.tplModeExplainProxy
                          : editingTpl.expiry_mode === "natural"
                          ? t.tplModeExplainNatural
                          : t.tplModeExplainAutoRevoke}
                      </GuideText>
                    </div>

                    {editingTpl.expiry_mode === "proxy_lease" && (
                      <Stack direction="vertical" gap="normal">
                        <div>
                          <Text style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 6 }}>
                            {t.tplFieldExpiryTarget}
                          </Text>
                          <SegmentedControl
                            aria-label={t.tplFieldExpiryTarget}
                            onChange={(idx) =>
                              setEditingTpl({
                                ...editingTpl,
                                expiry_target: (idx === 0 ? "duration" : "calendar") as ExpiryTarget,
                              })
                            }
                          >
                            <SegmentedControl.Button selected={editingTpl.expiry_target !== "calendar"}>
                              {t.tplTargetDuration}
                            </SegmentedControl.Button>
                            <SegmentedControl.Button selected={editingTpl.expiry_target === "calendar"}>
                              {t.tplTargetCalendar}
                            </SegmentedControl.Button>
                          </SegmentedControl>
                        </div>

                        {editingTpl.expiry_target !== "calendar" ? (
                          <Stack direction="vertical" gap="condensed">
                            <div style={{ display: "grid", gridTemplateColumns: "180px 180px", gap: 12 }}>
                              <FormControl>
                                <FormControl.Label>{t.tplFieldDuration}</FormControl.Label>
                                <TextInput
                                  block
                                  type="number"
                                  min={1}
                                  value={String(editingTpl.ttl_value)}
                                  onChange={(e) =>
                                    setEditingTpl({ ...editingTpl, ttl_value: Math.max(1, Number(e.target.value) || 1) })
                                  }
                                />
                              </FormControl>
                              <FormControl>
                                <FormControl.Label>{t.tplFieldUnit}</FormControl.Label>
                                <Select
                                  block
                                  value={editingTpl.ttl_unit}
                                  onChange={(e) =>
                                    setEditingTpl({ ...editingTpl, ttl_unit: e.target.value as TtlUnit })
                                  }
                                >
                                  <Select.Option value="minutes">{t.tplUnitMinutes}</Select.Option>
                                  <Select.Option value="hours">{t.tplUnitHours}</Select.Option>
                                  <Select.Option value="days">{t.tplUnitDays}</Select.Option>
                                </Select>
                              </FormControl>
                            </div>
                            <div>
                              <GuideText style={{ marginBottom: 6 }}>{t.tplQuickDurations}</GuideText>
                              <ButtonGroup>
                                {[
                                  { v: 12, u: "hours" as TtlUnit, label: `12 ${t.tplUnitHours}` },
                                  { v: 24, u: "hours" as TtlUnit, label: `24 ${t.tplUnitHours}` },
                                  { v: 48, u: "hours" as TtlUnit, label: `48 ${t.tplUnitHours}` },
                                  { v: 7, u: "days" as TtlUnit, label: `7 ${t.tplUnitDays}` },
                                  { v: 14, u: "days" as TtlUnit, label: `14 ${t.tplUnitDays}` },
                                  { v: 30, u: "days" as TtlUnit, label: `30 ${t.tplUnitDays}` },
                                  { v: 90, u: "days" as TtlUnit, label: `90 ${t.tplUnitDays}` },
                                ].map((p) => (
                                  <Button
                                    key={p.label}
                                    size="small"
                                    onClick={() => setEditingTpl({ ...editingTpl, ttl_value: p.v, ttl_unit: p.u })}
                                  >
                                    {p.label}
                                  </Button>
                                ))}
                              </ButtonGroup>
                            </div>
                          </Stack>
                        ) : (
                          <Stack direction="vertical" gap="condensed">
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
                              <div>
                                <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4 }}>
                                  {t.tplFieldCalDate}
                                </label>
                                <input
                                  type="date"
                                  min={toLocalDateStr(new Date())}
                                  value={calDate}
                                  onChange={(e) => setCalDate(e.target.value)}
                                  style={NATIVE_INPUT_STYLE}
                                />
                              </div>
                              <div>
                                <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4 }}>
                                  {t.tplFieldCalTime}
                                </label>
                                <input
                                  type="time"
                                  value={calTime}
                                  onChange={(e) => setCalTime(e.target.value)}
                                  style={NATIVE_INPUT_STYLE}
                                />
                              </div>
                            </div>
                            <div>
                              <GuideText style={{ marginBottom: 6 }}>{t.tplQuickCalendar}</GuideText>
                              <ButtonGroup>
                                <Button size="small" onClick={() => applyQuickCalendarDays(1)}>{t.tplCalPlus1d}</Button>
                                <Button size="small" onClick={() => applyQuickCalendarDays(2)}>{t.tplCalPlus2d}</Button>
                                <Button size="small" onClick={() => applyQuickCalendarDays(7)}>{t.tplCalPlus7d}</Button>
                                <Button size="small" onClick={() => applyQuickCalendarDays(14)}>{t.tplCalPlus14d}</Button>
                                <Button size="small" onClick={() => applyQuickCalendarDays(30)}>{t.tplCalPlus30d}</Button>
                                <Button size="small" onClick={() => applyQuickCalendarDays(90)}>{t.tplCalPlus90d}</Button>
                              </ButtonGroup>
                            </div>
                            <GuideText style={{ color: calendarPreviewText.valid ? "var(--fgColor-accent)" : "var(--fgColor-danger)" }}>
                              {calendarPreviewText.text}
                            </GuideText>
                          </Stack>
                        )}
                      </Stack>
                    )}

                    {editingTpl.expiry_mode === "auto_revoke" && (
                      <Stack direction="vertical" gap="condensed">
                        <div style={{ display: "grid", gridTemplateColumns: "180px 180px", gap: 12 }}>
                          <FormControl>
                            <FormControl.Label>{t.tplFieldDuration}</FormControl.Label>
                            <TextInput
                              block
                              type="number"
                              min={1}
                              max={editingTpl.ttl_unit === "seconds" ? 3540 : 59}
                              value={String(editingTpl.ttl_value)}
                              onChange={(e) => {
                                const cap = editingTpl.ttl_unit === "seconds" ? 3540 : 59;
                                setEditingTpl({
                                  ...editingTpl,
                                  ttl_value: Math.max(1, Math.min(cap, Number(e.target.value) || 1)),
                                });
                              }}
                            />
                          </FormControl>
                          <FormControl>
                            <FormControl.Label>{t.tplFieldUnit}</FormControl.Label>
                            <Select
                              block
                              value={editingTpl.ttl_unit === "seconds" ? "seconds" : "minutes"}
                              onChange={(e) => {
                                const unit = e.target.value as TtlUnit;
                                const cap = unit === "seconds" ? 3540 : 59;
                                setEditingTpl({
                                  ...editingTpl,
                                  ttl_unit: unit,
                                  ttl_value: Math.min(cap, editingTpl.ttl_value),
                                });
                              }}
                            >
                              <Select.Option value="seconds">{t.tplUnitSeconds}</Select.Option>
                              <Select.Option value="minutes">{t.tplUnitMinutes}</Select.Option>
                            </Select>
                          </FormControl>
                        </div>
                        <GuideText>{t.tplAutoRevokeLimitHint}</GuideText>
                      </Stack>
                    )}

                    <FormControl>
                      <Checkbox
                        checked={editingTpl.revoke_previous}
                        onChange={(e) => setEditingTpl({ ...editingTpl, revoke_previous: e.target.checked })}
                      />
                      <FormControl.Label>{t.tplRevokePrevious}</FormControl.Label>
                      <FormControl.Caption>
                        <GuideText>{t.tplRevokePreviousGuide}</GuideText>
                      </FormControl.Caption>
                    </FormControl>
                  </Stack>
                </div>

                {/* Section 3: Repositories */}
                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="normal">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                      <div>
                        <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{t.tplSecRepos}</Heading>
                        <GuideText>{t.tplGuideRepos}</GuideText>
                      </div>
                      <Button size="small" leadingVisual={SyncIcon} disabled={!editingTpl.app_id || repoLoading} onClick={() => loadAppContext(editingTpl.app_id, true)}>
                        {repoLoading ? (locale === "zh" ? "拉取中..." : "Loading...") : t.tplRefreshRepos}
                      </Button>
                    </div>

                    {repoError && (
                      <Banner title={locale === "zh" ? "仓库列表加载失败" : "Repository load failed"} variant="critical" description={repoError} />
                    )}
                    <FormControl>
                      <FormControl.Label>{t.tplFieldRepoMode}</FormControl.Label>
                      <Select
                        block
                        value={editingTpl.repo_mode}
                        onChange={(e) => setEditingTpl({ ...editingTpl, repo_mode: e.target.value as any })}
                      >
                        <Select.Option value="all">{t.tplRepoModeAll}</Select.Option>
                        <Select.Option value="manual">{t.tplRepoModeManual}</Select.Option>
                        <Select.Option value="regex">{t.tplRepoModeRegex}</Select.Option>
                      </Select>
                    </FormControl>

                    {editingTpl.repo_mode === "manual" && (
                      <Stack direction="vertical" gap="condensed">
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          <TextInput
                            leadingVisual={SearchIcon}
                            placeholder={t.tplSearchRepos}
                            value={repoSearch}
                            onChange={(e) => setRepoSearch(e.target.value)}
                          />
                          <Button
                            size="small"
                            onClick={() =>
                              setEditingTpl({
                                ...editingTpl,
                                repositories: Array.from(new Set([...editingTpl.repositories, ...visibleRepos.map((r) => r.name)])),
                              })
                            }
                          >
                            {t.tplSelectVisible}
                          </Button>
                          <Button
                            size="small"
                            onClick={() => {
                              const current = new Set(editingTpl.repositories);
                              for (const r of visibleRepos) {
                                if (current.has(r.name)) current.delete(r.name);
                                else current.add(r.name);
                              }
                              setEditingTpl({ ...editingTpl, repositories: Array.from(current) });
                            }}
                          >
                            {t.tplInvert}
                          </Button>
                          <Button size="small" onClick={() => setEditingTpl({ ...editingTpl, repositories: [] })}>
                            {t.tplClear}
                          </Button>
                        </div>

                        <div style={{ maxHeight: 220, overflowY: "auto", border: "1px solid var(--borderColor-muted)", borderRadius: 6, padding: 8 }}>
                          {visibleRepos.map((r) => (
                            <label key={r.name} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 2px", cursor: "pointer" }}>
                              <Checkbox
                                checked={editingTpl.repositories.includes(r.name)}
                                onChange={(e) => {
                                  const next = e.target.checked
                                    ? Array.from(new Set([...editingTpl.repositories, r.name]))
                                    : editingTpl.repositories.filter((x) => x !== r.name);
                                  setEditingTpl({ ...editingTpl, repositories: next });
                                }}
                              />
                              <RepoIcon size={14} />
                              <Text style={{ fontSize: 13 }}>{r.name}</Text>
                              <Label size="small" variant="secondary">{r.private ? t.tplPrivate : t.tplPublic}</Label>
                              {r.archived && <Label size="small" variant="attention">{t.tplArchived}</Label>}
                              {r.fork && <Label size="small" variant="secondary">{t.tplFork}</Label>}
                            </label>
                          ))}
                        </div>

                        <FormControl>
                          <FormControl.Label>{t.tplExtraRepos}</FormControl.Label>
                          <Textarea
                            block
                            rows={2}
                            placeholder={t.tplExtraReposPlaceholder}
                            value={extraReposText}
                            onChange={(e) => setExtraReposText(e.target.value)}
                          />
                        </FormControl>
                      </Stack>
                    )}

                    {editingTpl.repo_mode === "regex" && (
                      <Stack direction="vertical" gap="condensed">
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
                          <FormControl>
                            <FormControl.Label>{t.tplIncludeRegex}</FormControl.Label>
                            <TextInput
                              block
                              value={editingTpl.repo_include_regex}
                              onChange={(e) => setEditingTpl({ ...editingTpl, repo_include_regex: e.target.value })}
                            />
                          </FormControl>
                          <FormControl>
                            <FormControl.Label>{t.tplExcludeRegex}</FormControl.Label>
                            <TextInput
                              block
                              value={editingTpl.repo_exclude_regex}
                              onChange={(e) => setEditingTpl({ ...editingTpl, repo_exclude_regex: e.target.value })}
                            />
                          </FormControl>
                          <FormControl>
                            <FormControl.Label>{t.tplVisibility}</FormControl.Label>
                            <Select
                              block
                              value={editingTpl.repo_visibility}
                              onChange={(e) => setEditingTpl({ ...editingTpl, repo_visibility: e.target.value as any })}
                            >
                              <Select.Option value="all">{t.tplVisAll}</Select.Option>
                              <Select.Option value="private">{t.tplVisPrivate}</Select.Option>
                              <Select.Option value="public">{t.tplVisPublic}</Select.Option>
                            </Select>
                          </FormControl>
                        </div>
                        <Stack direction="horizontal" gap="normal" wrap="wrap">
                          <FormControl>
                            <Checkbox
                              checked={editingTpl.exclude_archived}
                              onChange={(e) => setEditingTpl({ ...editingTpl, exclude_archived: e.target.checked })}
                            />
                            <FormControl.Label>{t.tplExcludeArchived}</FormControl.Label>
                          </FormControl>
                          <FormControl>
                            <Checkbox
                              checked={editingTpl.exclude_forks}
                              onChange={(e) => setEditingTpl({ ...editingTpl, exclude_forks: e.target.checked })}
                            />
                            <FormControl.Label>{t.tplExcludeForks}</FormControl.Label>
                          </FormControl>
                        </Stack>
                        <div>
                          <Button size="small" onClick={handlePreviewRepos} disabled={busy || !editingTpl.app_id}>
                            {t.tplPreviewMatches}
                          </Button>
                        </div>
                        {repoPreview && (
                          <div style={SUBCARD_STYLE}>
                            <GuideText style={{ marginBottom: 6 }}>{t.tplMatchedCount(repoPreview.length)}</GuideText>
                            <LabelGroup>
                              {repoPreview.slice(0, 20).map((name) => (
                                <Label key={name} variant="secondary">{name}</Label>
                              ))}
                              {repoPreview.length > 20 && <Label variant="secondary">{t.tplMoreCount(repoPreview.length - 20)}</Label>}
                            </LabelGroup>
                          </div>
                        )}
                      </Stack>
                    )}
                  </Stack>
                </div>

                {/* Section 4: Permissions */}
                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="normal">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                      <div>
                        <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{t.tplSecPerms}</Heading>
                        <GuideText>{t.tplGuidePerms}</GuideText>
                      </div>
                      {appGrantedPerms && (
                        <Label variant="success">{t.tplAppGranted(Object.keys(appGrantedPerms).length)}</Label>
                      )}
                    </div>

                    <Stack direction="horizontal" gap="condensed" wrap="wrap">
                      <Button size="small" onClick={() => applyPermPreset("max")}>{t.tplPresetMax}</Button>
                      <Button size="small" onClick={() => applyPermPreset("readonly")}>{t.tplPresetReadonly}</Button>
                      <Button size="small" onClick={() => applyPermPreset("write")}>{t.tplPresetWrite}</Button>
                      <Button size="small" onClick={() => applyPermPreset("ci")}>{t.tplPresetCi}</Button>
                      <Button size="small" variant="danger" onClick={() => applyPermPreset("clear")}>{t.tplPresetClear}</Button>
                    </Stack>

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <TextInput
                        leadingVisual={SearchIcon}
                        placeholder={t.tplSearchPerms}
                        value={permSearch}
                        onChange={(e) => setPermSearch(e.target.value)}
                      />
                      <Select value={permGroupFilter} onChange={(e) => setPermGroupFilter(e.target.value as any)}>
                        <Select.Option value="all">{t.tplGroupAll}</Select.Option>
                        <Select.Option value="repository">{t.tplGroupRepo}</Select.Option>
                        <Select.Option value="organization">{t.tplGroupOrg}</Select.Option>
                      </Select>
                      {selectedPermKeys.length > 0 && (
                        <Stack direction="horizontal" align="center" gap="condensed">
                          <GuideText>{t.tplBatchLabel(selectedPermKeys.length)}</GuideText>
                          <Button size="small" onClick={() => applyBatchPermLevel("read")}>{t.tplLevelRead}</Button>
                          <Button size="small" onClick={() => applyBatchPermLevel("write")}>{t.tplLevelWrite}</Button>
                          <Button size="small" onClick={() => applyBatchPermLevel("max")}>{t.tplLevelMax}</Button>
                          <Button size="small" onClick={() => applyBatchPermLevel("")}>{t.tplLevelClear}</Button>
                        </Stack>
                      )}
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 10 }}>
                      {visiblePerms.map((p) => {
                        const grantedMax = appGrantedPerms ? appGrantedPerms[p.key] : undefined;
                        const disabledByApp = Boolean(appGrantedPerms && !grantedMax);
                        const cur = editingTpl.permissions[p.key] || "";
                        const labelText = locale === "zh" ? PERM_LABELS_ZH[p.key] || p.label : p.label;
                        const descText = locale === "zh" ? PERM_DESC_ZH[p.key] || p.desc : p.desc;

                        return (
                          <div
                            key={p.key}
                            style={{
                              ...SUBCARD_STYLE,
                              opacity: disabledByApp ? 0.55 : 1,
                              display: "flex",
                              flexDirection: "column",
                              gap: 6,
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                              <Stack direction="horizontal" align="center" gap="condensed">
                                <Checkbox
                                  checked={selectedPermKeys.includes(p.key)}
                                  disabled={disabledByApp}
                                  onChange={(e) =>
                                    setSelectedPermKeys((prev) =>
                                      e.target.checked ? [...prev, p.key] : prev.filter((k) => k !== p.key)
                                    )
                                  }
                                />
                                <Text style={{ fontWeight: 600, fontSize: 13 }}>{labelText}</Text>
                                <Label size="small" variant="secondary">{formatGroup(p.group, locale)}</Label>
                              </Stack>
                              {disabledByApp ? (
                                <Label size="small" variant="attention">{t.tplUnavailable}</Label>
                              ) : grantedMax ? (
                                <Label size="small" variant="accent">{t.tplMaxBadge(formatLevel(grantedMax, locale))}</Label>
                              ) : null}
                            </div>
                            <GuideText>{descText}</GuideText>
                            <Select
                              size="small"
                              disabled={disabledByApp}
                              value={cur}
                              onChange={(e) => {
                                const val = e.target.value as PermissionLevel;
                                const next = { ...editingTpl.permissions };
                                if (!val) delete next[p.key];
                                else next[p.key] = val;
                                setEditingTpl({ ...editingTpl, permissions: next });
                              }}
                            >
                              <Select.Option value="">{t.tplLevelNone}</Select.Option>
                              {p.levels
                                .filter((lv) => !grantedMax || PERM_RANK[lv] <= PERM_RANK[grantedMax])
                                .map((lv) => (
                                  <Select.Option key={lv} value={lv}>
                                    {formatLevel(lv, locale)}
                                  </Select.Option>
                                ))}
                            </Select>
                          </div>
                        );
                      })}
                    </div>

                    <FormControl>
                      <FormControl.Label>{t.tplCustomPermsJson}</FormControl.Label>
                      <Textarea
                        block
                        rows={2}
                        placeholder={t.tplCustomPermsPlaceholder}
                        value={customPermsText}
                        onChange={(e) => setCustomPermsText(e.target.value)}
                      />
                    </FormControl>
                  </Stack>
                </div>
              </Stack>
            )}

            {/* ================= ISSUED TOKENS ================= */}
            {tab === "tokens" && (
              <Stack direction="vertical" gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title>{t.tokensTitle}</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Stack direction="horizontal" gap="condensed">
                      <Button size="small" leadingVisual={SyncIcon} disabled={busy} onClick={() => loadState()}>
                        {t.tokensRefresh}
                      </Button>
                      <Button size="small" leadingVisual={TrashIcon} disabled={busy || tokenStats.expired + tokenStats.revoked === 0} onClick={handlePruneTokens}>
                        {t.tokensPrune}
                      </Button>
                    </Stack>
                  </PageHeader.Actions>
                  <PageHeader.Description>
                    <GuideText>{t.guideTokensPage}</GuideText>
                  </PageHeader.Description>
                </PageHeader>

                <div style={{ ...CARD_STYLE, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
                  <Stack direction="horizontal" align="center" gap="condensed">
                    <Checkbox
                      checked={state.tokens.length > 0 && selectedTokenIds.length === state.tokens.length}
                      indeterminate={selectedTokenIds.length > 0 && selectedTokenIds.length < state.tokens.length}
                      onChange={(e) =>
                        setSelectedTokenIds(e.target.checked ? state.tokens.map((x) => x.id) : [])
                      }
                    />
                    <Text style={{ fontSize: 13, color: "var(--fgColor-muted)" }}>
                      {t.tokensSummary(tokenStats.active, tokenStats.expired, tokenStats.revoked, tokenStats.total)}
                    </Text>
                  </Stack>
                  <Stack direction="horizontal" gap="condensed">
                    <Button
                      size="small"
                      leadingVisual={CopyIcon}
                      disabled={!state.tokens.length}
                      onClick={() => {
                        const list = selectedTokenIds.length
                          ? state.tokens.filter((x) => selectedTokenIds.includes(x.id))
                          : state.tokens;
                        copyText(JSON.stringify(list, null, 2));
                      }}
                    >
                      {t.tokensCopyJson}
                    </Button>
                    <Button size="small" variant="danger" leadingVisual={TrashIcon} disabled={busy || !selectedTokenIds.length} onClick={handleBatchRevoke}>
                      {t.tokensBatchRevoke}
                    </Button>
                  </Stack>
                </div>

                {state.tokens.length === 0 ? (
                  <div style={{ ...CARD_STYLE, textAlign: "center", padding: 40 }}>
                    <GuideText>{t.tokensEmpty}</GuideText>
                  </div>
                ) : (
                  <Stack direction="vertical" gap="condensed">
                    {state.tokens.map((tok) => {
                      const expMs = Date.parse(tok.expires_at);
                      const remainingMs = expMs - nowMs;
                      const isExpired = !tok.revoked && remainingMs <= 0;
                      const isUsable = !tok.revoked && !isExpired;
                      const isProxy = tok.token_kind === "proxy" || tok.token.startsWith("ghts_");
                      const exchangeCmd = `${"cur" + "l"} -sS -m 15 --speed-limit 102400 --speed-time 15 -H "Authorization: Bearer ${tok.token}" "${origin}/proxy/token"`;

                      return (
                        <div
                          key={tok.id}
                          style={{
                            ...CARD_STYLE,
                            borderColor: !isUsable ? "var(--borderColor-danger-muted)" : "var(--borderColor-default)",
                            opacity: tok.revoked ? 0.72 : 1,
                          }}
                        >
                          <Stack direction="vertical" gap="condensed">
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                              <Stack direction="horizontal" align="center" gap="condensed" wrap="wrap">
                                <Checkbox
                                  checked={selectedTokenIds.includes(tok.id)}
                                  onChange={(e) =>
                                    setSelectedTokenIds((prev) =>
                                      e.target.checked ? [...prev, tok.id] : prev.filter((x) => x !== tok.id)
                                    )
                                  }
                                />
                                <Heading as="h3" style={{ fontSize: 15 }}>{tok.batch_name}</Heading>
                                <Label variant={tok.revoked ? "danger" : isExpired ? "danger" : "success"}>
                                  {tok.revoked ? t.tokensRevoked : isExpired ? t.tokensExpired : t.tokensActive}
                                </Label>
                                <Label variant={isProxy ? "accent" : "secondary"}>
                                  {isProxy ? t.tokensKindProxy : t.tokensKindNative}
                                </Label>
                                {isUsable && (
                                  <Label variant="secondary">
                                    <ClockIcon size={12} /> {formatRemaining(remainingMs, locale)}
                                  </Label>
                                )}
                                <Label variant="secondary">{formatTrigger(tok.trigger, locale)}</Label>
                                {tok.clamped_count ? <Label variant="attention">{t.tokensClamped(tok.clamped_count)}</Label> : null}
                              </Stack>

                              <Stack direction="horizontal" gap="condensed" wrap="wrap">
                                {tplById.has(tok.template_id) && (
                                  <Button
                                    size="small"
                                    variant={!isUsable ? "primary" : "default"}
                                    leadingVisual={SyncIcon}
                                    disabled={busy}
                                    onClick={() => handleGenerateToken(tok.template_id)}
                                  >
                                    {t.tokensReissue}
                                  </Button>
                                )}
                                {isUsable && (
                                  <>
                                    <Button size="small" variant="primary" leadingVisual={CopyIcon} onClick={() => copyText(tok.token)}>
                                      {t.tokensCopyRaw}
                                    </Button>
                                    {isProxy ? (
                                      <>
                                        <Button size="small" leadingVisual={KeyIcon} disabled={busy} onClick={() => handleExtractNativeToken(tok)}>
                                          {t.tokensExtractNative}
                                        </Button>
                                        <Button size="small" onClick={() => copyText(`${origin}/proxy/api`)}>
                                          {t.tokensCopyProxyApi}
                                        </Button>
                                        <Button size="small" onClick={() => copyText(exchangeCmd)}>
                                          {t.tokensCopyExchangeCmd}
                                        </Button>
                                      </>
                                    ) : (
                                      <>
                                        <Button size="small" onClick={() => copyText(`https://x-access-token:${tok.token}@github.com`)}>
                                          {t.tokensCopyGit}
                                        </Button>
                                        <Button size="small" onClick={() => copyText(`export GH_TOKEN=${tok.token}`)}>
                                          {t.tokensCopyEnv}
                                        </Button>
                                      </>
                                    )}
                                    <Button size="small" variant="danger" disabled={busy} onClick={() => handleRevokeToken(tok)}>
                                      {t.tokensRevoke}
                                    </Button>
                                  </>
                                )}
                              </Stack>
                            </div>

                            <div
                              style={{
                                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                                fontSize: 12,
                                padding: "6px 10px",
                                borderRadius: 6,
                                backgroundColor: "var(--bgColor-muted)",
                                overflowX: "auto",
                                color: isUsable ? "var(--fgColor-default)" : "var(--fgColor-muted)",
                                textDecoration: isUsable ? "none" : "line-through",
                              }}
                            >
                              {tok.token}
                            </div>

                            {isExpired && (
                              <GuideText style={{ color: "var(--fgColor-danger)" }}>{t.tokensExpiredHint}</GuideText>
                            )}

                            {isUsable && isProxy && (
                              <GuideText>{t.tokensProxyUsageHint(origin)}</GuideText>
                            )}

                            <GuideText>
                              {t.tokensIssuedAt} {formatLocalDateTime(tok.issued_at, locale)} · {t.tokensExpiresAt}{" "}
                              {formatLocalDateTime(tok.expires_at, locale)}
                              {tok.auto_revoke_at ? ` · ${t.tokensAutoRevokeAt} ${formatLocalDateTime(tok.auto_revoke_at, locale)}` : ""}
                              {isProxy && tok.upstream_expires_at
                                ? ` · ${t.tokensUpstreamExp} ${formatLocalDateTime(tok.upstream_expires_at, locale)}`
                                : ""}
                            </GuideText>
                          </Stack>
                        </div>
                      );
                    })}
                  </Stack>
                )}
              </Stack>
            )}

            {/* ================= AUTOMATIONS ================= */}
            {tab === "automations" && (
              <Stack direction="vertical" gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title>{t.autoTitle}</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Button variant="primary" leadingVisual={PlayIcon} disabled={busy || !state.automations.length} onClick={handleRunAllJobs}>
                      {t.autoRunAll}
                    </Button>
                  </PageHeader.Actions>
                  <PageHeader.Description>
                    <GuideText>{t.guideAutomationsPage}</GuideText>
                  </PageHeader.Description>
                </PageHeader>

                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="normal">
                    <div>
                      <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{t.autoCreateCard}</Heading>
                      <GuideText>{t.autoCreateGuide}</GuideText>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
                      <FormControl required>
                        <FormControl.Label>{t.autoFieldName}</FormControl.Label>
                        <TextInput block placeholder={t.autoNamePlaceholder} value={jobName} onChange={(e) => setJobName(e.target.value)} />
                      </FormControl>
                      <FormControl required>
                        <FormControl.Label>{t.autoFieldTemplate}</FormControl.Label>
                        <Select block value={jobTplId || state.templates[0]?.id || ""} onChange={(e) => setJobTplId(e.target.value)}>
                          <Select.Option value="">{t.autoSelectTemplate}</Select.Option>
                          {state.templates.map((x) => (
                            <Select.Option key={x.id} value={x.id}>{x.name}</Select.Option>
                          ))}
                        </Select>
                      </FormControl>
                      <FormControl>
                        <FormControl.Label>{t.autoFieldTrigger}</FormControl.Label>
                        <Select block value={jobTrigger} onChange={(e) => setJobTrigger(e.target.value as any)}>
                          <Select.Option value="interval">{t.autoTrigInterval}</Select.Option>
                          <Select.Option value="daily">{t.autoTrigDaily}</Select.Option>
                          <Select.Option value="weekly">{t.autoTrigWeekly}</Select.Option>
                          <Select.Option value="once">{t.autoTrigOnce}</Select.Option>
                        </Select>
                      </FormControl>
                    </div>

                    {jobTrigger === "interval" ? (
                      <div style={{ display: "grid", gridTemplateColumns: "160px 160px", gap: 12 }}>
                        <FormControl>
                          <FormControl.Label>{t.autoFieldEvery}</FormControl.Label>
                          <TextInput block type="number" min={1} value={String(jobIntervalVal)} onChange={(e) => setJobIntervalVal(Math.max(1, Number(e.target.value) || 1))} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{t.autoFieldUnit}</FormControl.Label>
                          <Select block value={jobIntervalUnit} onChange={(e) => setJobIntervalUnit(e.target.value as any)}>
                            <Select.Option value="minutes">{t.autoUnitMin}</Select.Option>
                            <Select.Option value="hours">{t.autoUnitHour}</Select.Option>
                            <Select.Option value="days">{t.autoUnitDay}</Select.Option>
                          </Select>
                        </FormControl>
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
                        {jobTrigger === "once" && (
                          <div>
                            <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4 }}>{t.autoFieldDate}</label>
                            <input type="date" min={toLocalDateStr(new Date())} value={jobRunDate} onChange={(e) => setJobRunDate(e.target.value)} style={NATIVE_INPUT_STYLE} />
                          </div>
                        )}
                        {jobTrigger === "weekly" && (
                          <FormControl>
                            <FormControl.Label>{t.autoFieldWeekday}</FormControl.Label>
                            <Select value={String(jobWeekday)} onChange={(e) => setJobWeekday(Number(e.target.value))}>
                              {t.autoWeekdays.map((wd, idx) => (
                                <Select.Option key={wd} value={String(idx)}>{wd}</Select.Option>
                              ))}
                            </Select>
                          </FormControl>
                        )}
                        <div>
                          <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4 }}>{t.autoFieldTime}</label>
                          <input type="time" value={jobTime} onChange={(e) => setJobTime(e.target.value)} style={NATIVE_INPUT_STYLE} />
                        </div>
                      </div>
                    )}

                    <div>
                      <Button variant="primary" leadingVisual={PlusIcon} disabled={busy || !jobName.trim() || !(jobTplId || state.templates[0]?.id)} onClick={handleAddJob}>
                        {t.autoAdd}
                      </Button>
                    </div>
                  </Stack>
                </div>

                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="condensed">
                    <Heading as="h3" style={{ fontSize: 15 }}>{t.autoListTitle(state.automations.length)}</Heading>
                    {state.automations.length === 0 ? (
                      <GuideText>{t.autoEmpty}</GuideText>
                    ) : (
                      state.automations.map((job) => (
                        <div key={job.id} style={{ ...SUBCARD_STYLE, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                          <Stack direction="vertical" gap="none">
                            <Stack direction="horizontal" align="center" gap="condensed">
                              <Text style={{ fontWeight: 600 }}>{job.name}</Text>
                              <Label variant={job.enabled ? "success" : "secondary"}>{job.enabled ? t.autoEnabled : t.autoPaused}</Label>
                              <Label variant="secondary">{tplById.get(job.template_id)?.name || job.template_id}</Label>
                            </Stack>
                            <GuideText>
                              {t.autoNextRun} {formatLocalDateTime(job.next_run_at, locale)} · {t.autoLastRun}{" "}
                              {job.last_run_at ? formatLocalDateTime(job.last_run_at, locale) : t.autoNever}
                            </GuideText>
                          </Stack>
                          <Stack direction="horizontal" gap="condensed">
                            <Button size="small" leadingVisual={PlayIcon} disabled={busy} onClick={() => handleRunJob(job)}>{t.autoRunNow}</Button>
                            <Button size="small" disabled={busy} onClick={() => handleToggleJob(job)}>{job.enabled ? t.autoPause : t.autoEnable}</Button>
                            <Button size="small" variant="danger" disabled={busy} onClick={() => handleDeleteJob(job.id)}>{t.autoDelete}</Button>
                          </Stack>
                        </div>
                      ))
                    )}
                  </Stack>
                </div>
              </Stack>
            )}

            {/* ================= APPS ================= */}
            {tab === "apps" && (
              <Stack direction="vertical" gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title>{t.appsTitle}</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Description>
                    <GuideText>{t.guideAppsPage}</GuideText>
                  </PageHeader.Description>
                </PageHeader>

                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="normal">
                    <div>
                      <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{appEditId ? t.appsEditCard : t.appsNewCard}</Heading>
                      <GuideText>{t.appsFormGuide}</GuideText>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
                      <FormControl required>
                        <FormControl.Label>{t.appsFieldName}</FormControl.Label>
                        <TextInput block placeholder={t.appsNamePlaceholder} value={appName} onChange={(e) => setAppName(e.target.value)} />
                      </FormControl>
                      <FormControl required>
                        <FormControl.Label>{t.appsFieldClientId}</FormControl.Label>
                        <TextInput block value={appClientId} onChange={(e) => setAppClientId(e.target.value)} />
                        <FormControl.Caption><GuideText>{t.appsClientIdGuide}</GuideText></FormControl.Caption>
                      </FormControl>
                      <FormControl>
                        <FormControl.Label>{t.appsFieldInstallId}</FormControl.Label>
                        <TextInput block value={appInstallId} onChange={(e) => setAppInstallId(e.target.value)} />
                        <FormControl.Caption><GuideText>{t.appsInstallIdGuide}</GuideText></FormControl.Caption>
                      </FormControl>
                      <FormControl>
                        <FormControl.Label>{t.appsFieldHostname}</FormControl.Label>
                        <TextInput block value={appHostname} onChange={(e) => setAppHostname(e.target.value)} />
                        <FormControl.Caption><GuideText>{t.appsHostnameGuide}</GuideText></FormControl.Caption>
                      </FormControl>
                    </div>

                    <FormControl>
                      <FormControl.Label>{t.appsFieldPem}</FormControl.Label>
                      <Stack direction="vertical" gap="condensed">
                        <input
                          type="file"
                          accept=".pem,.key,text/plain"
                          onChange={async (e) => {
                            const f = e.target.files?.[0];
                            if (f) setAppPem(await f.text());
                          }}
                        />
                        <Textarea block rows={4} value={appPem} onChange={(e) => setAppPem(e.target.value)} />
                      </Stack>
                      <FormControl.Caption><GuideText>{t.appsPemGuide}</GuideText></FormControl.Caption>
                    </FormControl>

                    {detectedInstalls.length > 0 && (
                      <Stack direction="horizontal" gap="condensed" wrap="wrap">
                        {detectedInstalls.map((inst) => (
                          <Button
                            key={inst.id}
                            size="small"
                            leadingVisual={appInstallId === inst.id ? CheckIcon : undefined}
                            onClick={() => setAppInstallId(inst.id)}
                          >
                            {inst.account} · {inst.id} · {inst.repository_selection === "all" ? t.appsRepoSelAll : t.appsRepoSelSelected}
                          </Button>
                        ))}
                      </Stack>
                    )}

                    <Stack direction="horizontal" gap="condensed">
                      <Button disabled={busy || !appClientId.trim()} onClick={handleDetectInstallations}>
                        {t.appsDetectInstall}
                      </Button>
                      {appEditId && <Button onClick={resetAppForm}>{t.appsCancelEdit}</Button>}
                      <Button variant="primary" disabled={busy || !appName.trim() || !appClientId.trim()} onClick={handleSaveApp}>
                        {t.appsSave}
                      </Button>
                    </Stack>
                  </Stack>
                </div>

                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="condensed">
                    <Heading as="h3" style={{ fontSize: 15 }}>{t.appsListTitle(state.apps.length)}</Heading>
                    {state.apps.map((a) => (
                      <div key={a.id} style={{ ...SUBCARD_STYLE, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                        <Stack direction="vertical" gap="none">
                          <Stack direction="horizontal" align="center" gap="condensed">
                            <Text style={{ fontWeight: 600 }}>{a.name}</Text>
                            <Label variant={a.has_pem ? "success" : "danger"}>
                              <LockIcon size={12} /> {a.has_pem ? t.appsPemOk : t.appsPemMissing}
                            </Label>
                          </Stack>
                          <GuideText>
                            {t.appsMetaClient} {a.client_id} · {t.appsMetaInstall} {a.installation_id || t.appsUnset} · {t.appsMetaHost} {a.hostname}
                          </GuideText>
                        </Stack>
                        <Stack direction="horizontal" gap="condensed">
                          <Button
                            size="small"
                            onClick={() => {
                              setAppEditId(a.id);
                              setAppName(a.name);
                              setAppClientId(a.client_id);
                              setAppInstallId(a.installation_id);
                              setAppHostname(a.hostname);
                              setAppPem("");
                            }}
                          >
                            {t.appsEdit}
                          </Button>
                          <Button size="small" variant="danger" disabled={busy} onClick={() => handleDeleteApp(a.id)}>
                            {t.appsDelete}
                          </Button>
                        </Stack>
                      </div>
                    ))}
                  </Stack>
                </div>
              </Stack>
            )}

            {/* ================= SETTINGS & AUDIT ================= */}
            {tab === "settings" && (
              <Stack direction="vertical" gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title>{t.settingsTitle}</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Description>
                    <GuideText>{t.guideSettingsPage}</GuideText>
                  </PageHeader.Description>
                </PageHeader>

                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="normal">
                    <div>
                      <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{t.settingsApiCard}</Heading>
                      <GuideText>{t.settingsApiGuide}</GuideText>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
                      <FormControl>
                        <FormControl.Label>{t.settingsApiVersion}</FormControl.Label>
                        <TextInput block value={setApiVer} onChange={(e) => setSetApiVer(e.target.value)} />
                      </FormControl>
                      <FormControl>
                        <FormControl.Label>{t.settingsJwtMin}</FormControl.Label>
                        <TextInput block type="number" min={1} max={10} value={String(setJwtMin)} onChange={(e) => setSetJwtMin(Number(e.target.value) || 9)} />
                      </FormControl>
                    </div>
                    <FormControl>
                      <Checkbox checked={setWhEnabled} onChange={(e) => setSetWhEnabled(e.target.checked)} />
                      <FormControl.Label>{t.settingsWebhookEnable}</FormControl.Label>
                    </FormControl>
                    {setWhEnabled && (
                      <>
                        <FormControl>
                          <FormControl.Label>{t.settingsWebhookUrl}</FormControl.Label>
                          <TextInput block value={setWhUrl} onChange={(e) => setSetWhUrl(e.target.value)} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{t.settingsWebhookHeaders}</FormControl.Label>
                          <Textarea block rows={3} value={setWhHeaders} onChange={(e) => setSetWhHeaders(e.target.value)} />
                        </FormControl>
                      </>
                    )}
                    <div>
                      <Button variant="primary" disabled={busy} onClick={handleSaveSettings}>{t.settingsSave}</Button>
                    </div>
                  </Stack>
                </div>

                {(sessionExpiresAt || quota) && (
                  <div style={CARD_STYLE}>
                    <Stack direction="vertical" gap="condensed">
                      <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>
                        {locale === "zh" ? "当前会话与多租户隔离配额" : "Session & Tenant Quota"}
                      </Heading>
                      <Stack direction="horizontal" gap="condensed" wrap="wrap">
                        {sessionExpiresAt && (
                          <Label variant="accent">
                            {sessionExpiresAt === "persistent" ? (locale === "zh" ? "登录态：长期有效（仅 GitHub 吊销或管理员踢出失效）" : "Session: Persistent (until GitHub revokes or admin kicks)") : `${locale === "zh" ? "登录有效期至" : "Session expires"}: ${formatLocalDateTime(sessionExpiresAt, locale)}`}
                          </Label>
                        )}
                        {quota && (
                          <>
                            <Label variant="secondary">Apps: {quota.apps}/{quota.max_apps}</Label>
                            <Label variant="secondary">{locale === "zh" ? "模板" : "Templates"}: {quota.templates}/{quota.max_templates}</Label>
                            <Label variant="secondary">{locale === "zh" ? "有效令牌" : "Active Tokens"}: {quota.tokens}/{quota.max_tokens}</Label>
                            <Label variant="secondary">{locale === "zh" ? "今日签发" : "Daily Issues"}: {quota.daily_issues}/{quota.daily_issue_limit}</Label>
                            <Label variant="secondary">{locale === "zh" ? "限流/并发" : "Rate/Conc"}: {quota.rate_limit_rpm}/min · {quota.max_concurrency}</Label>
                          </>
                        )}
                      </Stack>
                    </Stack>
                  </div>
                )}

                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="condensed">
                    <div>
                      <Heading as="h3" style={{ fontSize: 15, marginBottom: 4 }}>{t.settingsAuditCard(state.audit.length)}</Heading>
                      <GuideText>{t.settingsAuditGuide}</GuideText>
                    </div>
                    {state.audit.map((a, idx) => (
                      <div key={`${a.ts}-${idx}`} style={{ ...SUBCARD_STYLE, display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                        <Stack direction="horizontal" align="center" gap="condensed" wrap="wrap">
                          <Label variant="secondary">{formatAuditEvent(a.event, locale)}</Label>
                          <Text style={{ fontWeight: 600, fontSize: 13 }}>{a.target}</Text>
                          <GuideText>{a.detail}</GuideText>
                        </Stack>
                        <GuideText>{formatLocalDateTime(a.ts, locale)}</GuideText>
                      </div>
                    ))}
                  </Stack>
                </div>
              </Stack>
            )}

            {/* ================= ADMIN GOVERNANCE ================= */}
            {tab === "admin" && user?.is_admin && (
              <Stack direction="vertical" gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title>{locale === "zh" ? "管理员多租户管控" : "Admin Multi-Tenant Controls"}</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Button size="small" leadingVisual={SyncIcon} disabled={busy} onClick={loadAdminOverview}>
                      {locale === "zh" ? "刷新" : "Refresh"}
                    </Button>
                  </PageHeader.Actions>
                </PageHeader>

                {adminStats && (
                  <Stack direction="horizontal" gap="condensed" wrap="wrap">
                    <Label variant="accent">{locale === "zh" ? "已注册租户" : "Tenants"}: {adminStats.total_users}/{adminPolicy?.max_users ?? 50}</Label>
                    <Label variant="secondary">{locale === "zh" ? "活跃定时任务租户" : "Active Cron Tenants"}: {adminStats.active_cron_tenants}</Label>
                    <Label variant={adminStats.cf_rate_limiter_bound ? "success" : "secondary"}>
                      CF Rate Limiter: {adminStats.cf_rate_limiter_bound ? "ON" : "Isolate Fallback"}
                    </Label>
                    <Label variant={adminStats.cf_access_required ? "success" : "secondary"}>
                      CF Zero Trust Access: {adminStats.cf_access_required ? "Required" : "Optional"}
                    </Label>
                  </Stack>
                )}

                {adminPolicy && (
                  <div style={CARD_STYLE}>
                    <Stack direction="vertical" gap="normal">
                      <Heading as="h3" style={{ fontSize: 15 }}>
                        {locale === "zh" ? "准入、限流与免费额度防护策略" : "Access, Rate Limit & Free-Tier Guardrails"}
                      </Heading>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 12 }}>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "登录准入模式" : "Access Mode"}</FormControl.Label>
                          <Select
                            block
                            value={adminPolicy.access_mode}
                            onChange={(e) => setAdminPolicy({ ...adminPolicy, access_mode: e.target.value as "open" | "allowlist" })}
                          >
                            <Select.Option value="open">{locale === "zh" ? "开放模式（任意 GitHub 账号独立加密隔离）" : "Open (Any GitHub account, isolated)"}</Select.Option>
                            <Select.Option value="allowlist">{locale === "zh" ? "白名单模式（仅允许指定 GitHub 账号）" : "Allowlist Only"}</Select.Option>
                          </Select>
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "全站最大用户数" : "Max Total Users"}</FormControl.Label>
                          <TextInput block type="number" min={1} max={1000} value={String(adminPolicy.max_users)} onChange={(e) => setAdminPolicy({ ...adminPolicy, max_users: Math.max(1, Number(e.target.value) || 1) })} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "单用户每分钟限流 (RPM)" : "Rate Limit (req/min)"}</FormControl.Label>
                          <TextInput block type="number" min={5} max={1000} value={String(adminPolicy.rate_limit_rpm)} onChange={(e) => setAdminPolicy({ ...adminPolicy, rate_limit_rpm: Math.max(5, Number(e.target.value) || 5) })} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "单用户最大并发数" : "Max Concurrency / User"}</FormControl.Label>
                          <TextInput block type="number" min={1} max={50} value={String(adminPolicy.max_concurrency_per_user)} onChange={(e) => setAdminPolicy({ ...adminPolicy, max_concurrency_per_user: Math.max(1, Number(e.target.value) || 1) })} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "单用户每日签发上限" : "Daily Issue Limit / User"}</FormControl.Label>
                          <TextInput block type="number" min={1} max={10000} value={String(adminPolicy.daily_issue_limit)} onChange={(e) => setAdminPolicy({ ...adminPolicy, daily_issue_limit: Math.max(1, Number(e.target.value) || 1) })} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "普通用户会话 TTL（0=永久/400天，管理员恒定永久）" : "User Session TTL (0=persistent/400d, admin always max)"}</FormControl.Label>
                          <TextInput block type="number" min={0} max={9600} value={String(adminPolicy.session_ttl_hours)} onChange={(e) => setAdminPolicy({ ...adminPolicy, session_ttl_hours: Math.max(0, Number(e.target.value) || 0) })} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "单用户最大 App 数" : "Max Apps / User"}</FormControl.Label>
                          <TextInput block type="number" min={1} max={100} value={String(adminPolicy.max_apps_per_user)} onChange={(e) => setAdminPolicy({ ...adminPolicy, max_apps_per_user: Math.max(1, Number(e.target.value) || 1) })} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "单用户最大模板数" : "Max Templates / User"}</FormControl.Label>
                          <TextInput block type="number" min={1} max={200} value={String(adminPolicy.max_templates_per_user)} onChange={(e) => setAdminPolicy({ ...adminPolicy, max_templates_per_user: Math.max(1, Number(e.target.value) || 1) })} />
                        </FormControl>
                        <FormControl>
                          <FormControl.Label>{locale === "zh" ? "单用户最大有效令牌数" : "Max Active Tokens / User"}</FormControl.Label>
                          <TextInput block type="number" min={1} max={200} value={String(adminPolicy.max_tokens_per_user)} onChange={(e) => setAdminPolicy({ ...adminPolicy, max_tokens_per_user: Math.max(1, Number(e.target.value) || 1) })} />
                        </FormControl>
                      </div>

                      <FormControl>
                        <FormControl.Label>{locale === "zh" ? "允许登录的 GitHub 用户名白名单（逗号分隔）" : "Allowed GitHub Logins (comma-separated)"}</FormControl.Label>
                        <TextInput block value={adminAllowedText} onChange={(e) => setAdminAllowedText(e.target.value)} />
                      </FormControl>
                      <FormControl>
                        <FormControl.Label>{locale === "zh" ? "封禁的 GitHub 用户名（逗号分隔）" : "Banned GitHub Logins (comma-separated)"}</FormControl.Label>
                        <TextInput block value={adminBannedText} onChange={(e) => setAdminBannedText(e.target.value)} />
                      </FormControl>
                      <div>
                        <Button variant="primary" disabled={busy} onClick={() => handleSaveAdminPolicy()}>
                          {locale === "zh" ? "保存管控策略" : "Save Policy"}
                        </Button>
                      </div>
                    </Stack>
                  </div>
                )}

                <div style={CARD_STYLE}>
                  <Stack direction="vertical" gap="condensed">
                    <Heading as="h3" style={{ fontSize: 15 }}>
                      {locale === "zh" ? `租户列表（${adminUsers.length}）· 零隐私可见` : `Tenants (${adminUsers.length}) · Zero Secret Visibility`}
                    </Heading>
                    {adminUsers.map((u) => {
                      const isBanned = (adminPolicy?.banned_users || []).includes(u.login.toLowerCase());
                      return (
                        <div key={u.tenant_id} style={{ ...SUBCARD_STYLE, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                          <Stack direction="horizontal" align="center" gap="condensed">
                            {u.avatar_url && <Avatar src={u.avatar_url} size={24} alt={u.login} />}
                            <Text style={{ fontWeight: 600 }}>{u.login}</Text>
                            <Label variant="secondary">ID: {u.tenant_id}</Label>
                            <Label variant="secondary">{locale === "zh" ? "今日签发" : "Today"}: {u.daily_issues}</Label>
                            {isBanned && <Label variant="danger">{locale === "zh" ? "已封禁" : "Banned"}</Label>}
                          </Stack>
                          <Stack direction="horizontal" align="center" gap="condensed">
                            <GuideText>{formatLocalDateTime(u.last_seen_at, locale)}</GuideText>
                            <Button
                              size="small"
                              disabled={busy}
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  await apiFetch(`/api/admin/tenants/${encodeURIComponent(u.tenant_id)}/kick`, { method: "POST" });
                                  flash("success", locale === "zh" ? `已强制踢出 ${u.login} 的当前登录态` : `Kicked ${u.login}`);
                                  await loadAdminOverview();
                                } catch (e: any) {
                                  flash("critical", e.message);
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              {locale === "zh" ? "踢下线" : "Kick"}
                            </Button>
                            {u.login.toLowerCase() !== user.login.toLowerCase() && (
                              <Button
                                size="small"
                                variant={isBanned ? "default" : "danger"}
                                disabled={busy}
                                onClick={() => {
                                  const cur = new Set(adminPolicy?.banned_users || []);
                                  if (isBanned) cur.delete(u.login.toLowerCase());
                                  else cur.add(u.login.toLowerCase());
                                  handleSaveAdminPolicy({ banned_users: Array.from(cur) });
                                }}
                              >
                                {isBanned ? (locale === "zh" ? "解封" : "Unban") : (locale === "zh" ? "封禁" : "Ban")}
                              </Button>
                            )}
                          </Stack>
                        </div>
                      );
                    })}
                  </Stack>
                </div>
              </Stack>
            )}
          </Stack>
        </PageLayout.Content>
      </PageLayout>
    </div>
  );
}

export default App;
