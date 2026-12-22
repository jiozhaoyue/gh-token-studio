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
  DuplicateIcon,
  TrashIcon,
  UploadIcon,
  WorkflowIcon,
} from "@primer/octicons-react";
import {
  GITHUB_PERMISSIONS,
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

type NavKey = "templates" | "tokens" | "automations" | "apps" | "settings";

interface StudioState {
  user?: UserInfo;
  apps: AppConfig[];
  templates: TokenTemplate[];
  automations: AutomationJob[];
  issued_tokens: IssuedTokenRecord[];
  logs: AuditLog[];
  settings: GlobalSettings;
}

const EMPTY_TEMPLATE = (defaultAppId = ""): Omit<TokenTemplate, "id"> => ({
  name: "",
  app_id: defaultAppId,
  description: "",
  naming_pattern: "{template}-{date}-{seq}",
  name_regex: "",
  expiry_mode: "natural",
  ttl_value: 30,
  ttl_unit: "minutes",
  rotate_interval_min: 45,
  revoke_previous: true,
  repo_mode: "all",
  repo_visibility: "all",
  repo_include_regex: "",
  repo_exclude_regex: "",
  exclude_archived: true,
  exclude_forks: false,
  repositories: [],
  permissions: { contents: "read", metadata: "read" },
});

const EMPTY_APP = {
  id: "",
  name: "",
  client_id: "",
  installation_id: "",
  hostname: "api.github.com",
  pem_content: "",
};

const EMPTY_JOB = (defaultTplId = ""): Omit<AutomationJob, "id" | "last_run_at" | "next_run_at"> => ({
  name: "",
  template_id: defaultTplId,
  trigger_type: "interval",
  interval_value: 60,
  interval_unit: "minutes",
  time_of_day: "09:00",
  weekday: 0,
  enabled: true,
  notify: true,
});

const cardStyle: React.CSSProperties = {
  border: "1px solid var(--borderColor-default)",
  borderRadius: "var(--borderRadius-medium)",
  backgroundColor: "var(--bgColor-default)",
  overflow: "hidden",
};

const cardHeaderStyle: React.CSSProperties = {
  padding: "12px 16px",
  backgroundColor: "var(--bgColor-muted)",
  borderBottom: "1px solid var(--borderColor-default)",
};

const rowStyle: React.CSSProperties = {
  padding: "12px 16px",
  borderBottom: "1px solid var(--borderColor-muted)",
};

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const errObj = data as { error?: string };
    throw new Error(errObj.error || `HTTP ${res.status}`);
  }
  return data as T;
}

export default function App() {
  const { colorMode, setColorMode } = useTheme();
  const [authLoading, setAuthLoading] = useState(true);
  const [authRedirecting, setAuthRedirecting] = useState(false);
  const [user, setUser] = useState<UserInfo | null>(null);
  const [nav, setNav] = useState<NavKey>("templates");
  const [state, setState] = useState<StudioState>({
    apps: [],
    templates: [],
    automations: [],
    issued_tokens: [],
    logs: [],
    settings: {
      api_version: "2026-03-10",
      jwt_duration_min: 5,
      webhook_enabled: false,
      webhook_url: "",
      webhook_headers: {},
    },
  });
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [reposLoaded, setReposLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ variant: "success" | "critical" | "info"; text: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string>("");

  // Multi-select states
  const [selectedTplIds, setSelectedTplIds] = useState<Set<string>>(new Set());
  const [selectedTokenIds, setSelectedTokenIds] = useState<Set<string>>(new Set());
  const [selectedPermKeys, setSelectedPermKeys] = useState<Set<string>>(new Set());

  // Template editor state
  const [editingTplId, setEditingTplId] = useState<string | null>(null);
  const [showTplEditor, setShowTplEditor] = useState(false);
  const [tplForm, setTplForm] = useState<Omit<TokenTemplate, "id">>(EMPTY_TEMPLATE());
  const [repoSearch, setRepoSearch] = useState("");
  const [manualRepoText, setManualRepoText] = useState("");
  const [regexPreview, setRegexPreview] = useState<string[] | null>(null);
  const [permSearch, setPermSearch] = useState("");
  const [permGroup, setPermGroup] = useState<"all" | "repository" | "organization">("all");
  const [customPermJson, setCustomPermJson] = useState("");
  const [appGrantedPerms, setAppGrantedPerms] = useState<Record<string, GrantedLevel> | null>(null);
  const [grantedLoading, setGrantedLoading] = useState(false);

  // App editor state
  const [appForm, setAppForm] = useState(EMPTY_APP);
  const [detectedInstalls, setDetectedInstalls] = useState<
    Array<{ id: string; account: string; repository_selection: string }>
  >([]);

  // Automation editor state
  const [jobForm, setJobForm] = useState(EMPTY_JOB());

  // Settings form state
  const [settingsForm, setSettingsForm] = useState<GlobalSettings>(state.settings);
  const [webhookHeadersText, setWebhookHeadersText] = useState("{}");

  const flash = useCallback((variant: "success" | "critical" | "info", text: string) => {
    setNotice({ variant, text });
  }, []);

  const refreshState = useCallback(async () => {
    const data = await apiJson<StudioState>("/api/state");
    setState(data);
    setSettingsForm(data.settings);
    setWebhookHeadersText(JSON.stringify(data.settings.webhook_headers || {}, null, 2));
  }, []);

  const loadRepos = useCallback(async () => {
    try {
      const list = await apiJson<RepoItem[]>("/api/repos");
      setRepos(list);
      setReposLoaded(true);
    } catch {
      setReposLoaded(true);
    }
  }, []);

  const loadAppGrantedPerms = useCallback(async (appId: string) => {
    if (!appId) {
      setAppGrantedPerms(null);
      return;
    }
    setGrantedLoading(true);
    try {
      const res = await apiJson<{ permissions: Record<string, GrantedLevel> }>(`/api/apps/${appId}/permissions`);
      setAppGrantedPerms(res.permissions || {});
    } catch {
      setAppGrantedPerms(null);
    } finally {
      setGrantedLoading(false);
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const me = await apiJson<{ authenticated: boolean; user?: UserInfo }>("/api/me");
        if (me.authenticated && me.user) {
          setUser(me.user);
          await refreshState();
        }
      } catch {
        setUser(null);
      } finally {
        setAuthLoading(false);
      }
    })();
  }, [refreshState]);

  const activeTokens = useMemo(
    () => state.issued_tokens.filter((t) => !t.revoked),
    [state.issued_tokens]
  );

  const filteredPerms = useMemo(() => {
    const q = permSearch.trim().toLowerCase();
    return GITHUB_PERMISSIONS.filter((p) => {
      if (permGroup !== "all" && p.group !== permGroup) return false;
      if (!q) return true;
      return (
        p.key.toLowerCase().includes(q) ||
        p.label.toLowerCase().includes(q) ||
        p.desc.toLowerCase().includes(q)
      );
    });
  }, [permSearch, permGroup]);

  const filteredRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) => r.name.toLowerCase().includes(q) || r.full_name.toLowerCase().includes(q)
    );
  }, [repos, repoSearch]);

  const copyText = async (text: string, tag: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(tag);
    flash("success", "已复制到剪贴板");
    setTimeout(() => setCopiedId((cur) => (cur === tag ? "" : cur)), 1800);
  };

  // --- Template Editor Actions ---
  const openCreateTemplate = () => {
    const defaultAppId = state.apps[0]?.id || "";
    setEditingTplId(null);
    setTplForm(EMPTY_TEMPLATE(defaultAppId));
    setManualRepoText("");
    setCustomPermJson("");
    setRegexPreview(null);
    setSelectedPermKeys(new Set());
    setShowTplEditor(true);
    if (!reposLoaded) void loadRepos();
    void loadAppGrantedPerms(defaultAppId);
  };

  const openEditTemplate = (t: TokenTemplate) => {
    setEditingTplId(t.id);
    const { id: _id, ...rest } = t;
    setTplForm({ ...rest, permissions: { ...(t.permissions || {}) }, repositories: [...(t.repositories || [])] });
    setManualRepoText((t.repositories || []).join(", "));
    setCustomPermJson("");
    setRegexPreview(null);
    setSelectedPermKeys(new Set());
    setShowTplEditor(true);
    if (!reposLoaded) void loadRepos();
    void loadAppGrantedPerms(t.app_id);
  };

  const saveTemplateAsCopy = async () => {
    setBusy(true);
    try {
      const mergedPerms: Record<string, PermissionLevel> = { ...tplForm.permissions };
      if (customPermJson.trim()) {
        Object.assign(mergedPerms, JSON.parse(customPermJson) as Record<string, PermissionLevel>);
      }
      const manualFromText = manualRepoText.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
      const finalRepos =
        tplForm.repo_mode === "manual"
          ? Array.from(new Set([...tplForm.repositories, ...manualFromText]))
          : tplForm.repositories;
      const base = tplForm.name.replace(/-copy(-\d+)?$/, "");
      const copyName = `${base}-copy`;
      await apiJson("/api/templates", {
        method: "POST",
        body: JSON.stringify({ ...tplForm, name: copyName, permissions: mergedPerms, repositories: finalRepos }),
      });
      setShowTplEditor(false);
      await refreshState();
      flash("success", `已另存为副本 ${copyName}`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveTemplate = async () => {
    setBusy(true);
    try {
      const mergedPerms: Record<string, PermissionLevel> = { ...tplForm.permissions };
      if (customPermJson.trim()) {
        const extra = JSON.parse(customPermJson) as Record<string, PermissionLevel>;
        Object.assign(mergedPerms, extra);
      }
      const manualFromText = manualRepoText
        .split(/[\n,]/)
        .map((x) => x.trim())
        .filter(Boolean);
      const finalRepos =
        tplForm.repo_mode === "manual"
          ? Array.from(new Set([...tplForm.repositories, ...manualFromText]))
          : tplForm.repositories;

      const payload = { ...tplForm, permissions: mergedPerms, repositories: finalRepos };
      if (editingTplId) {
        await apiJson(`/api/templates/${editingTplId}`, { method: "PUT", body: JSON.stringify(payload) });
        flash("success", `已更新模板「${tplForm.name}」`);
      } else {
        await apiJson("/api/templates", { method: "POST", body: JSON.stringify(payload) });
        flash("success", `已创建模板「${tplForm.name}」`);
      }
      setShowTplEditor(false);
      await refreshState();
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const getEffectiveMax = (key: string): GrantedLevel | undefined => {
    const staticMax = PERM_MAX_MAP[key];
    if (appGrantedPerms) {
      const liveMax = appGrantedPerms[key];
      if (!liveMax) return undefined;
      if (!staticMax) return liveMax;
      return PERM_RANK[liveMax] < PERM_RANK[staticMax] ? liveMax : staticMax;
    }
    return staticMax;
  };

  const applyBatchPermLevel = (level: PermissionLevel) => {
    if (!selectedPermKeys.size) return;
    setTplForm((prev) => {
      const next = { ...prev.permissions };
      for (const key of selectedPermKeys) {
        if (!level) {
          delete next[key];
          continue;
        }
        const eff = clampLevel(level, getEffectiveMax(key));
        if (!eff) delete next[key];
        else next[key] = eff;
      }
      return { ...prev, permissions: next };
    });
  };

  const applyPermPreset = (preset: "max" | "readonly" | "readwrite" | "ci" | "clear") => {
    if (preset === "clear") {
      setTplForm((p) => ({ ...p, permissions: {} }));
    } else if (preset === "max") {
      const next: Record<string, PermissionLevel> = {};
      for (const perm of GITHUB_PERMISSIONS) {
        const eff = getEffectiveMax(perm.key);
        if (eff) next[perm.key] = eff;
      }
      setTplForm((p) => ({ ...p, permissions: next }));
    } else if (preset === "readonly") {
      setTplForm((p) => ({ ...p, permissions: { contents: "read", metadata: "read", pull_requests: "read", issues: "read" } }));
    } else if (preset === "readwrite") {
      setTplForm((p) => ({ ...p, permissions: { contents: "write", metadata: "read", pull_requests: "write", issues: "write" } }));
    } else if (preset === "ci") {
      setTplForm((p) => ({ ...p, permissions: { contents: "write", metadata: "read", actions: "write", workflows: "write", checks: "write", deployments: "write" } }));
    }
  };

  const previewRegexRepos = async () => {
    setBusy(true);
    try {
      const res = await apiJson<{ matches: string[] }>("/api/repos/preview", {
        method: "POST",
        body: JSON.stringify({
          include_regex: tplForm.repo_include_regex,
          exclude_regex: tplForm.repo_exclude_regex,
          visibility: tplForm.repo_visibility,
          exclude_archived: tplForm.exclude_archived,
          exclude_forks: tplForm.exclude_forks,
        }),
      });
      setRegexPreview(res.matches);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const generateSingleTemplate = async (id: string) => {
    setBusy(true);
    try {
      const rec = await apiJson<IssuedTokenRecord>(`/api/templates/${id}/generate`, { method: "POST" });
      await refreshState();
      setNav("tokens");
      flash("success", `已签发 ${rec.batch_name} · ${rec.expires_at}${rec.clamped_count ? ` · 自动降级 ${rec.clamped_count} 项` : ""}`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const batchGenerateTemplates = async () => {
    const ids = Array.from(selectedTplIds);
    if (!ids.length) return;
    setBusy(true);
    try {
      const res = await apiJson<{ results: IssuedTokenRecord[]; errors: Array<{ id: string; error: string }> }>(
        "/api/templates/batch-generate",
        { method: "POST", body: JSON.stringify({ ids }) }
      );
      await refreshState();
      setSelectedTplIds(new Set());
      setNav("tokens");
      flash(
        res.errors.length ? "info" : "success",
        `批量签发完成：成功 ${res.results.length} 枚，失败 ${res.errors.length} 枚${res.errors.length ? " · " + res.errors[0].error : ""}`
      );
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const batchDeleteTemplates = async () => {
    const ids = Array.from(selectedTplIds);
    if (!ids.length) return;
    setBusy(true);
    try {
      const res = await apiJson<{ deleted: number }>("/api/templates/batch-delete", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      setSelectedTplIds(new Set());
      await refreshState();
      flash("success", `已批量删除 ${res.deleted} 个模板`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const duplicateSingleTemplate = async (id: string) => {
    setBusy(true);
    try {
      const copy = await apiJson<TokenTemplate>(`/api/templates/${id}/duplicate`, { method: "POST" });
      await refreshState();
      flash("success", `已复制模板 ${copy.name}`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const batchDuplicateTemplates = async () => {
    const ids = Array.from(selectedTplIds);
    if (!ids.length) return;
    setBusy(true);
    try {
      const res = await apiJson<{ created: TokenTemplate[] }>("/api/templates/batch-duplicate", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      setSelectedTplIds(new Set());
      await refreshState();
      flash("success", `已批量复制 ${res.created.length} 个模板`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const importTemplatesFile = async (file: File) => {
    setBusy(true);
    try {
      const raw = JSON.parse(await file.text());
      const res = await apiJson<{ imported: number }>("/api/templates/import", {
        method: "POST",
        body: JSON.stringify(raw),
      });
      await refreshState();
      flash("success", `已导入 ${res.imported} 个模板`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const exportSelectedTemplates = () => {
    const list = selectedTplIds.size
      ? state.templates.filter((t) => selectedTplIds.has(t.id))
      : state.templates;
    const blob = new Blob([JSON.stringify(list, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gh-token-templates.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  // --- Tokens Actions ---
  const revokeSingleToken = async (tok: IssuedTokenRecord) => {
    setBusy(true);
    try {
      await apiJson("/api/tokens/revoke", {
        method: "POST",
        body: JSON.stringify({ token: tok.token, hostname: tok.hostname }),
      });
      await refreshState();
      flash("success", `已吊销 ${tok.batch_name}`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const batchRevokeTokens = async () => {
    const ids = Array.from(selectedTokenIds);
    if (!ids.length) return;
    setBusy(true);
    try {
      const res = await apiJson<{ revoked: number }>("/api/tokens/batch-revoke", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      setSelectedTokenIds(new Set());
      await refreshState();
      flash("success", `已批量吊销 ${res.revoked} 枚 Token`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // --- Apps Actions ---
  const saveApp = async () => {
    setBusy(true);
    try {
      if (appForm.id) {
        await apiJson(`/api/apps/${appForm.id}`, { method: "PUT", body: JSON.stringify(appForm) });
        flash("success", `已更新 App「${appForm.name}」`);
      } else {
        await apiJson("/api/apps", { method: "POST", body: JSON.stringify(appForm) });
        flash("success", `已保存 App「${appForm.name}」`);
      }
      setAppForm(EMPTY_APP);
      setDetectedInstalls([]);
      await refreshState();
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const detectInstallations = async () => {
    setBusy(true);
    try {
      const list = await apiJson<Array<{ id: string; account: string; repository_selection: string }>>(
        "/api/installations/detect",
        {
          method: "POST",
          body: JSON.stringify({
            app_id: appForm.id || undefined,
            client_id: appForm.client_id,
            hostname: appForm.hostname,
            pem_content: appForm.pem_content,
          }),
        }
      );
      setDetectedInstalls(list);
      if (list.length === 1) {
        setAppForm((prev) => ({ ...prev, installation_id: list[0].id }));
      }
      flash("info", `检测到 ${list.length} 个 Installation`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const deleteApp = async (id: string) => {
    setBusy(true);
    try {
      await apiJson(`/api/apps/${id}`, { method: "DELETE" });
      await refreshState();
      flash("success", "已删除 App 配置");
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // --- Automations Actions ---
  const createJob = async () => {
    setBusy(true);
    try {
      await apiJson("/api/automations", { method: "POST", body: JSON.stringify(jobForm) });
      setJobForm(EMPTY_JOB(state.templates[0]?.id || ""));
      await refreshState();
      flash("success", "已创建定时自动化任务");
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleJob = async (job: AutomationJob) => {
    await apiJson(`/api/automations/${job.id}`, { method: "PUT", body: JSON.stringify({ enabled: !job.enabled }) });
    await refreshState();
  };

  const runJobNow = async (job: AutomationJob) => {
    setBusy(true);
    try {
      const rec = await apiJson<IssuedTokenRecord>(`/api/automations/${job.id}/run`, { method: "POST" });
      await refreshState();
      flash("success", `任务「${job.name}」已立即签发 ${rec.batch_name}`);
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const runAllJobs = async () => {
    setBusy(true);
    try {
      const res = await apiJson<{ results: IssuedTokenRecord[]; errors: Array<{ job: string; error: string }> }>(
        "/api/automations/run-all",
        { method: "POST" }
      );
      await refreshState();
      flash(
        res.errors.length ? "info" : "success",
        `执行完成：成功 ${res.results.length} 项，失败 ${res.errors.length} 项${res.errors.length ? " · " + res.errors[0].error : ""}`
      );
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const deleteJob = async (id: string) => {
    await apiJson(`/api/automations/${id}`, { method: "DELETE" });
    await refreshState();
  };

  // --- Settings Actions ---
  const saveSettings = async () => {
    setBusy(true);
    try {
      const headers = webhookHeadersText.trim() ? JSON.parse(webhookHeadersText) : {};
      await apiJson("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ ...settingsForm, webhook_headers: headers }),
      });
      await refreshState();
      flash("success", "全局设置已保存");
    } catch (e) {
      flash("critical", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    await fetch("/auth/logout", { method: "POST" });
    setUser(null);
  };

  if (authLoading) {
    return (
      <Stack align="center" justify="center" style={{ minHeight: "100vh" }} gap="normal">
        <Spinner size="large" />
        <Text size="small" style={{ color: "var(--fgColor-muted)" }}>
          正在校验 GitHub 会话...
        </Text>
      </Stack>
    );
  }

  // OAuth Login Gate (GitHub Primer style)
  if (!user) {
    return (
      <Stack
        align="center"
        justify="center"
        style={{ minHeight: "100vh", backgroundColor: "var(--bgColor-muted)", padding: "24px" }}
      >
        <div style={{ ...cardStyle, width: "100%", maxWidth: "420px", padding: "32px" }}>
          <Stack align="center" gap="normal">
            <MarkGithubIcon size={48} />
            <Heading as="h1" style={{ fontSize: "24px", fontWeight: 600 }}>
              GitHub App Token Studio
            </Heading>
            <Text as="p" size="small" style={{ color: "var(--fgColor-muted)", textAlign: "center" }}>
              GitHub App Token 管理台
            </Text>
            <Button
              variant="primary"
              size="large"
              leadingVisual={LockIcon}
              block
              disabled={authRedirecting}
              onClick={() => {
                if (authRedirecting) return;
                setAuthRedirecting(true);
                window.location.assign("/auth/login");
              }}
            >
              {authRedirecting ? "正在前往 GitHub 授权..." : "Sign in with GitHub"}
            </Button>
          </Stack>
        </div>
      </Stack>
    );
  }

  const allTemplatesSelected =
    state.templates.length > 0 && selectedTplIds.size === state.templates.length;
  const allActiveTokensSelected =
    activeTokens.length > 0 && selectedTokenIds.size === activeTokens.length;
  const allVisiblePermsSelected =
    filteredPerms.length > 0 && filteredPerms.every((p) => selectedPermKeys.has(p.key));

  return (
    <div style={{ minHeight: "100vh", backgroundColor: "var(--bgColor-default)" }}>
      <Header>
        <Header.Item>
          <Header.Link href="#" onClick={(e) => { e.preventDefault(); setNav("templates"); }}>
            <MarkGithubIcon size={28} />
            <Text weight="semibold" style={{ marginLeft: "10px", fontSize: "15px" }}>
              Developer settings
            </Text>
            <Text style={{ margin: "0 8px", opacity: 0.5 }}>/</Text>
            <Text weight="semibold">GitHub App Token Studio</Text>
          </Header.Link>
        </Header.Item>
        <Header.Item full />
        <Header.Item>
          <SegmentedControl
            aria-label="Theme mode"
            size="small"
            onChange={(idx) => setColorMode(idx === 0 ? "day" : idx === 1 ? "night" : "auto")}
          >
            <SegmentedControl.IconButton
              aria-label="Light"
              icon={SunIcon}
              selected={colorMode === "day"}
            />
            <SegmentedControl.IconButton
              aria-label="Dark"
              icon={MoonIcon}
              selected={colorMode === "night"}
            />
            <SegmentedControl.Button selected={colorMode === "auto"}>Auto</SegmentedControl.Button>
          </SegmentedControl>
        </Header.Item>
        <Header.Item>
          <Stack direction="horizontal" align="center" gap="condensed">
            {user.avatar_url ? <Avatar src={user.avatar_url} size={24} alt={user.login} /> : null}
            <Text size="small" weight="semibold">
              {user.login}
            </Text>
          </Stack>
        </Header.Item>
        <Header.Item>
          <Button size="small" variant="invisible" leadingVisual={SignOutIcon} onClick={logout} style={{ color: "inherit" }}>
            Sign out
          </Button>
        </Header.Item>
      </Header>

      <PageLayout containerWidth="xlarge" padding="normal">
        <PageLayout.Pane position="start" width="small" divider="line" sticky>
          <NavList aria-label="Developer settings navigation">
            <NavList.Group title="Fine-grained App Tokens">
              <NavList.Item
                aria-current={nav === "templates" ? "page" : undefined}
                onClick={() => { setNav("templates"); setShowTplEditor(false); }}
              >
                <NavList.LeadingVisual><KeyIcon /></NavList.LeadingVisual>
                Token templates
                <NavList.TrailingVisual>
                  <CounterLabel>{state.templates.length}</CounterLabel>
                </NavList.TrailingVisual>
              </NavList.Item>
              <NavList.Item
                aria-current={nav === "tokens" ? "page" : undefined}
                onClick={() => setNav("tokens")}
              >
                <NavList.LeadingVisual><ShieldCheckIcon /></NavList.LeadingVisual>
                Active tokens
                <NavList.TrailingVisual>
                  <CounterLabel>{activeTokens.length}</CounterLabel>
                </NavList.TrailingVisual>
              </NavList.Item>
              <NavList.Item
                aria-current={nav === "automations" ? "page" : undefined}
                onClick={() => setNav("automations")}
              >
                <NavList.LeadingVisual><WorkflowIcon /></NavList.LeadingVisual>
                Automations
                <NavList.TrailingVisual>
                  <CounterLabel>{state.automations.length}</CounterLabel>
                </NavList.TrailingVisual>
              </NavList.Item>
            </NavList.Group>
            <NavList.Divider />
            <NavList.Group title="Configuration">
              <NavList.Item
                aria-current={nav === "apps" ? "page" : undefined}
                onClick={() => setNav("apps")}
              >
                <NavList.LeadingVisual><AppsIcon /></NavList.LeadingVisual>
                GitHub Apps
                <NavList.TrailingVisual>
                  <CounterLabel>{state.apps.length}</CounterLabel>
                </NavList.TrailingVisual>
              </NavList.Item>
              <NavList.Item
                aria-current={nav === "settings" ? "page" : undefined}
                onClick={() => setNav("settings")}
              >
                <NavList.LeadingVisual><GearIcon /></NavList.LeadingVisual>
                Settings &amp; Audit
              </NavList.Item>
            </NavList.Group>
          </NavList>
        </PageLayout.Pane>

        <PageLayout.Content>
          <Stack gap="normal">
            {notice && (
              <Banner
                title={notice.variant === "critical" ? "操作失败" : notice.variant === "success" ? "已完成" : "提示"}
                description={notice.text}
                variant={notice.variant}
                onDismiss={() => setNotice(null)}
              />
            )}

            {/* ===================== TEMPLATES VIEW ===================== */}
            {nav === "templates" && !showTplEditor && (
              <Stack gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title as="h2">Token templates</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Button variant="primary" leadingVisual={PlusIcon} onClick={openCreateTemplate}>
                      New template
                    </Button>
                  </PageHeader.Actions>

                </PageHeader>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                      <Stack direction="horizontal" align="center" gap="condensed">
                        <Checkbox
                          aria-label="Select all templates"
                          checked={allTemplatesSelected}
                          onChange={(e) => {
                            if (e.target.checked) setSelectedTplIds(new Set(state.templates.map((t) => t.id)));
                            else setSelectedTplIds(new Set());
                          }}
                        />
                        <Text size="small" weight="semibold">
                          {selectedTplIds.size > 0
                            ? `已选 ${selectedTplIds.size} / ${state.templates.length} 个模板`
                            : `${state.templates.length} 个预设模板`}
                        </Text>
                      </Stack>
                      <Stack direction="horizontal" gap="condensed" wrap="wrap">
                        <Button
                          size="small"
                          variant="primary"
                          leadingVisual={KeyIcon}
                          disabled={!selectedTplIds.size || busy}
                          onClick={batchGenerateTemplates}
                        >
                          Batch generate{selectedTplIds.size ? ` ${selectedTplIds.size}` : ""}
                        </Button>
                        <Button
                          size="small"
                          leadingVisual={DuplicateIcon}
                          disabled={!selectedTplIds.size || busy}
                          onClick={batchDuplicateTemplates}
                        >
                          Batch duplicate{selectedTplIds.size ? ` ${selectedTplIds.size}` : ""}
                        </Button>
                        <Button
                          size="small"
                          leadingVisual={UploadIcon}
                          disabled={busy}
                          onClick={() => document.getElementById("import-tpl-input")?.click()}
                        >
                          Import JSON
                        </Button>
                        <input
                          id="import-tpl-input"
                          type="file"
                          accept=".json,application/json"
                          style={{ display: "none" }}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void importTemplatesFile(f);
                            e.target.value = "";
                          }}
                        />
                        <Button
                          size="small"
                          leadingVisual={DownloadIcon}
                          disabled={!state.templates.length}
                          onClick={exportSelectedTemplates}
                        >
                          Export JSON
                        </Button>
                        <Button
                          size="small"
                          variant="danger"
                          leadingVisual={TrashIcon}
                          disabled={!selectedTplIds.size || busy}
                          onClick={batchDeleteTemplates}
                        >
                          Batch delete{selectedTplIds.size ? ` ${selectedTplIds.size}` : ""}
                        </Button>
                      </Stack>
                    </Stack>
                  </div>

                  {state.templates.length === 0 ? (
                    <Stack align="center" gap="condensed" style={{ padding: "40px 16px" }}>
                      <KeyIcon size={32} />
                      <Heading as="h3" style={{ fontSize: "16px" }}>
                        暂无 Token 模板
                      </Heading>
                      <Text size="small" style={{ color: "var(--fgColor-muted)" }}>
                        请先在左侧 GitHub Apps 添加 App 与私钥，再新建模板。
                      </Text>
                      <Button variant="primary" size="small" onClick={openCreateTemplate}>
                        New template
                      </Button>
                    </Stack>
                  ) : (
                    state.templates.map((tpl) => {
                      const app = state.apps.find((a) => a.id === tpl.app_id);
                      const permEntries = Object.entries(tpl.permissions || {}).filter(([, v]) => Boolean(v));
                      const checked = selectedTplIds.has(tpl.id);
                      return (
                        <div key={tpl.id} style={rowStyle}>
                          <Stack direction="horizontal" align="start" justify="space-between" gap="normal" wrap="wrap">
                            <Stack direction="horizontal" align="start" gap="condensed" style={{ flex: 1, minWidth: "260px" }}>
                              <Checkbox
                                aria-label={`Select ${tpl.name}`}
                                checked={checked}
                                onChange={(e) => {
                                  const next = new Set(selectedTplIds);
                                  if (e.target.checked) next.add(tpl.id);
                                  else next.delete(tpl.id);
                                  setSelectedTplIds(next);
                                }}
                              />
                              <Stack gap="condensed">
                                <Stack direction="horizontal" align="center" gap="condensed" wrap="wrap">
                                  <Text weight="semibold" style={{ fontSize: "15px" }}>
                                    {tpl.name}
                                  </Text>
                                  <Label variant="accent">{app?.name || "未绑定 App"}</Label>
                                  <Label variant={tpl.expiry_mode === "natural" ? "secondary" : tpl.expiry_mode === "auto_revoke" ? "attention" : "done"}>
                                    {tpl.expiry_mode === "natural"
                                      ? "Natural 1h"
                                      : tpl.expiry_mode === "auto_revoke"
                                        ? `Auto-revoke ${tpl.ttl_value}${tpl.ttl_unit[0]}`
                                        : `Auto-rotate ${tpl.ttl_value}${tpl.ttl_unit[0]} / ${tpl.rotate_interval_min}m`}
                                  </Label>
                                  <Label variant="secondary">
                                    {tpl.repo_mode === "all"
                                      ? "All repos"
                                      : tpl.repo_mode === "manual"
                                        ? `${tpl.repositories.length} repos`
                                        : tpl.repo_include_regex || "*"}
                                  </Label>
                                </Stack>
                                {tpl.description && (
                                  <Text size="small" style={{ color: "var(--fgColor-muted)" }}>
                                    {tpl.description}
                                  </Text>
                                )}
                                <LabelGroup>
                                  {permEntries.slice(0, 8).map(([k, v]) => (
                                    <Label key={k} size="small">
                                      {k}: {v}
                                    </Label>
                                  ))}
                                  {permEntries.length > 8 && (
                                    <Label size="small" variant="secondary">
                                      +{permEntries.length - 8} more
                                    </Label>
                                  )}
                                </LabelGroup>
                              </Stack>
                            </Stack>
                            <Stack direction="horizontal" gap="condensed">
                              <Button
                                size="small"
                                variant="primary"
                                leadingVisual={KeyIcon}
                                disabled={busy}
                                onClick={() => generateSingleTemplate(tpl.id)}
                              >
                                Generate token
                              </Button>
                              <Button
                                size="small"
                                leadingVisual={DuplicateIcon}
                                disabled={busy}
                                onClick={() => duplicateSingleTemplate(tpl.id)}
                              >
                                Duplicate
                              </Button>
                              <Button size="small" onClick={() => openEditTemplate(tpl)}>
                                Edit
                              </Button>
                            </Stack>
                          </Stack>
                        </div>
                      );
                    })
                  )}
                </div>
              </Stack>
            )}

            {/* ===================== TEMPLATE EDITOR ===================== */}
            {nav === "templates" && showTplEditor && (
              <Stack gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title as="h2">
                      {editingTplId ? `Edit template: ${tplForm.name}` : "New fine-grained App token template"}
                    </PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Button onClick={() => setShowTplEditor(false)}>Cancel</Button>
                    {editingTplId && (
                      <Button disabled={busy || !tplForm.name.trim()} onClick={saveTemplateAsCopy}>
                        Save as copy
                      </Button>
                    )}
                    <Button variant="primary" disabled={busy || !tplForm.name.trim()} onClick={saveTemplate}>
                      Save template
                    </Button>
                  </PageHeader.Actions>
                </PageHeader>

                {/* Basic Info */}
                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Text weight="semibold">General &amp; Naming Rules</Text>
                  </div>
                  <div style={{ padding: "16px" }}>
                    <Stack gap="normal">
                      <Stack direction="horizontal" gap="normal" wrap="wrap">
                        <FormControl required style={{ flex: 1, minWidth: "220px" }}>
                          <FormControl.Label>Template name</FormControl.Label>
                          <TextInput
                            block
                            value={tplForm.name}
                            onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })}
                            placeholder="例如: ops-ci-write"
                          />
                        </FormControl>
                        <FormControl required style={{ flex: 1, minWidth: "220px" }}>
                          <FormControl.Label>GitHub App</FormControl.Label>
                          <Select
                            block
                            value={tplForm.app_id}
                            onChange={(e) => {
                              const nextAppId = e.target.value;
                              setTplForm({ ...tplForm, app_id: nextAppId });
                              void loadAppGrantedPerms(nextAppId);
                            }}
                          >
                            <Select.Option value="">Select App</Select.Option>
                            {state.apps.map((a) => (
                              <Select.Option key={a.id} value={a.id}>
                                {a.name} · {a.client_id}
                              </Select.Option>
                            ))}
                          </Select>
                        </FormControl>
                      </Stack>

                      <FormControl>
                        <FormControl.Label>Description</FormControl.Label>
                        <TextInput
                          block
                          value={tplForm.description}
                          onChange={(e) => setTplForm({ ...tplForm, description: e.target.value })}
                          placeholder="Optional"
                        />
                      </FormControl>

                      <Stack direction="horizontal" gap="normal" wrap="wrap">
                        <FormControl style={{ flex: 1, minWidth: "220px" }}>
                          <FormControl.Label>Batch naming pattern</FormControl.Label>
                          <TextInput
                            block
                            value={tplForm.naming_pattern}
                            onChange={(e) => setTplForm({ ...tplForm, naming_pattern: e.target.value })}
                            placeholder="{template}-{date}-{seq}"
                          />
                          <FormControl.Caption>
                            支持占位符: {"{template}"}, {"{date}"}, {"{time}"}, {"{seq}"}
                          </FormControl.Caption>
                        </FormControl>
                        <FormControl style={{ flex: 1, minWidth: "220px" }}>
                          <FormControl.Label>Batch name regex</FormControl.Label>
                          <TextInput
                            block
                            value={tplForm.name_regex}
                            onChange={(e) => setTplForm({ ...tplForm, name_regex: e.target.value })}
                            placeholder="^[a-z0-9-]+$"
                          />
                        </FormControl>
                      </Stack>
                    </Stack>
                  </div>
                </div>

                {/* Configurable Expiration & Lifecycle */}
                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Stack direction="horizontal" align="center" gap="condensed">
                      <ClockIcon />
                      <Text weight="semibold">Expiration &amp; Lifecycle</Text>
                    </Stack>
                  </div>
                  <div style={{ padding: "16px" }}>
                    <Stack gap="normal">
                      <Stack direction="horizontal" gap="normal" wrap="wrap">
                        <FormControl style={{ flex: 1, minWidth: "220px" }}>
                          <FormControl.Label>Expiration mode</FormControl.Label>
                          <Select
                            block
                            value={tplForm.expiry_mode}
                            onChange={(e) =>
                              setTplForm({ ...tplForm, expiry_mode: e.target.value as TokenTemplate["expiry_mode"] })
                            }
                          >
                            <Select.Option value="natural">Natural 1h</Select.Option>
                            <Select.Option value="auto_revoke">Auto-revoke</Select.Option>
                            <Select.Option value="auto_rotate">Auto-rotate</Select.Option>
                          </Select>
                        </FormControl>

                        {tplForm.expiry_mode !== "natural" && (
                          <>
                            <FormControl style={{ width: "130px" }}>
                              <FormControl.Label>Duration</FormControl.Label>
                              <TextInput
                                block
                                type="number"
                                min={1}
                                value={String(tplForm.ttl_value)}
                                onChange={(e) => setTplForm({ ...tplForm, ttl_value: Math.max(1, Number(e.target.value) || 1) })}
                              />
                            </FormControl>
                            <FormControl style={{ width: "140px" }}>
                              <FormControl.Label>Unit</FormControl.Label>
                              <Select
                                block
                                value={tplForm.ttl_unit}
                                onChange={(e) =>
                                  setTplForm({ ...tplForm, ttl_unit: e.target.value as TokenTemplate["ttl_unit"] })
                                }
                              >
                                <Select.Option value="seconds">Seconds</Select.Option>
                                <Select.Option value="minutes">Minutes</Select.Option>
                                <Select.Option value="hours">Hours</Select.Option>
                              </Select>
                            </FormControl>
                          </>
                        )}

                        {tplForm.expiry_mode === "auto_rotate" && (
                          <FormControl style={{ width: "170px" }}>
                            <FormControl.Label>Rotate interval min</FormControl.Label>
                            <TextInput
                              block
                              type="number"
                              min={1}
                              max={55}
                              value={String(tplForm.rotate_interval_min)}
                              onChange={(e) =>
                                setTplForm({
                                  ...tplForm,
                                  rotate_interval_min: Math.max(1, Math.min(55, Number(e.target.value) || 45)),
                                })
                              }
                            />
                          </FormControl>
                        )}
                      </Stack>

                      <FormControl>
                        <Checkbox
                          checked={tplForm.revoke_previous}
                          onChange={(e) => setTplForm({ ...tplForm, revoke_previous: e.target.checked })}
                        />
                        <FormControl.Label>Revoke previous active tokens of this template before issuing a new one</FormControl.Label>
                      </FormControl>
                    </Stack>
                  </div>
                </div>

                {/* Repository Access (Multi-select + Regex) */}
                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                      <Stack direction="horizontal" align="center" gap="condensed">
                        <RepoIcon />
                        <Text weight="semibold">Repository access</Text>
                      </Stack>
                      <Button size="small" leadingVisual={SyncIcon} onClick={loadRepos}>
                        Refresh repos ({repos.length})
                      </Button>
                    </Stack>
                  </div>
                  <div style={{ padding: "16px" }}>
                    <Stack gap="normal">
                      <FormControl>
                        <FormControl.Label>Scope mode</FormControl.Label>
                        <Select
                          block
                          value={tplForm.repo_mode}
                          onChange={(e) =>
                            setTplForm({ ...tplForm, repo_mode: e.target.value as TokenTemplate["repo_mode"] })
                          }
                        >
                          <Select.Option value="all">All repositories</Select.Option>
                          <Select.Option value="manual">Selected repositories</Select.Option>
                          <Select.Option value="regex">Regex filter</Select.Option>
                        </Select>
                      </FormControl>

                      {tplForm.repo_mode === "manual" && (
                        <Stack gap="condensed">
                          <Stack direction="horizontal" gap="condensed" wrap="wrap" align="center">
                            <TextInput
                              leadingVisual={SearchIcon}
                              value={repoSearch}
                              onChange={(e) => setRepoSearch(e.target.value)}
                              placeholder="搜索仓库名..."
                              style={{ flex: 1, minWidth: "200px" }}
                            />
                            <Button
                              size="small"
                              onClick={() =>
                                setTplForm((p) => ({
                                  ...p,
                                  repositories: Array.from(new Set([...p.repositories, ...filteredRepos.map((r) => r.name)])),
                                }))
                              }
                            >
                              Select visible ({filteredRepos.length})
                            </Button>
                            <Button
                              size="small"
                              onClick={() =>
                                setTplForm((p) => {
                                  const cur = new Set(p.repositories);
                                  for (const r of filteredRepos) {
                                    if (cur.has(r.name)) cur.delete(r.name);
                                    else cur.add(r.name);
                                  }
                                  return { ...p, repositories: Array.from(cur) };
                                })
                              }
                            >
                              Invert
                            </Button>
                            <Button size="small" onClick={() => setTplForm((p) => ({ ...p, repositories: [] }))}>
                              Clear ({tplForm.repositories.length})
                            </Button>
                          </Stack>

                          {repos.length > 0 && (
                            <div
                              style={{
                                maxHeight: "220px",
                                overflowY: "auto",
                                border: "1px solid var(--borderColor-default)",
                                borderRadius: "var(--borderRadius-medium)",
                              }}
                            >
                              {filteredRepos.map((r) => {
                                const checked = tplForm.repositories.includes(r.name);
                                return (
                                  <div
                                    key={r.full_name}
                                    style={{
                                      padding: "8px 12px",
                                      borderBottom: "1px solid var(--borderColor-muted)",
                                    }}
                                  >
                                    <Stack direction="horizontal" align="center" justify="space-between">
                                      <Stack direction="horizontal" align="center" gap="condensed">
                                        <Checkbox
                                          aria-label={r.full_name}
                                          checked={checked}
                                          onChange={(e) => {
                                            setTplForm((p) => ({
                                              ...p,
                                              repositories: e.target.checked
                                                ? Array.from(new Set([...p.repositories, r.name]))
                                                : p.repositories.filter((x) => x !== r.name),
                                            }));
                                          }}
                                        />
                                        <Text size="small" weight="semibold">
                                          {r.full_name}
                                        </Text>
                                      </Stack>
                                      <Stack direction="horizontal" gap="condensed">
                                        <Label size="small" variant={r.private ? "attention" : "secondary"}>
                                          {r.private ? "Private" : "Public"}
                                        </Label>
                                        {r.archived && <Label size="small">Archived</Label>}
                                        {r.fork && <Label size="small">Fork</Label>}
                                      </Stack>
                                    </Stack>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          <FormControl>
                            <FormControl.Label>Extra repository names</FormControl.Label>
                            <TextInput
                              block
                              value={manualRepoText}
                              onChange={(e) => setManualRepoText(e.target.value)}
                              placeholder="repo-a, repo-b"
                            />
                          </FormControl>
                        </Stack>
                      )}

                      {tplForm.repo_mode === "regex" && (
                        <Stack gap="condensed">
                          <Stack direction="horizontal" gap="normal" wrap="wrap">
                            <FormControl style={{ flex: 1, minWidth: "200px" }}>
                              <FormControl.Label>Include regex</FormControl.Label>
                              <TextInput
                                block
                                value={tplForm.repo_include_regex}
                                onChange={(e) => setTplForm({ ...tplForm, repo_include_regex: e.target.value })}
                                placeholder="^ops-.*$"
                              />
                            </FormControl>
                            <FormControl style={{ flex: 1, minWidth: "200px" }}>
                              <FormControl.Label>Exclude regex</FormControl.Label>
                              <TextInput
                                block
                                value={tplForm.repo_exclude_regex}
                                onChange={(e) => setTplForm({ ...tplForm, repo_exclude_regex: e.target.value })}
                                placeholder="-archive$"
                              />
                            </FormControl>
                            <FormControl style={{ width: "160px" }}>
                              <FormControl.Label>Visibility</FormControl.Label>
                              <Select
                                block
                                value={tplForm.repo_visibility}
                                onChange={(e) =>
                                  setTplForm({ ...tplForm, repo_visibility: e.target.value as TokenTemplate["repo_visibility"] })
                                }
                              >
                                <Select.Option value="all">All</Select.Option>
                                <Select.Option value="private">Private only</Select.Option>
                                <Select.Option value="public">Public only</Select.Option>
                              </Select>
                            </FormControl>
                          </Stack>
                          <Stack direction="horizontal" gap="normal" align="center" wrap="wrap">
                            <FormControl>
                              <Checkbox
                                checked={tplForm.exclude_archived}
                                onChange={(e) => setTplForm({ ...tplForm, exclude_archived: e.target.checked })}
                              />
                              <FormControl.Label>Exclude archived</FormControl.Label>
                            </FormControl>
                            <FormControl>
                              <Checkbox
                                checked={tplForm.exclude_forks}
                                onChange={(e) => setTplForm({ ...tplForm, exclude_forks: e.target.checked })}
                              />
                              <FormControl.Label>Exclude forks</FormControl.Label>
                            </FormControl>
                            <Button size="small" onClick={previewRegexRepos} disabled={busy}>
                              Preview matches
                            </Button>
                          </Stack>
                          {regexPreview && (
                            <LabelGroup>
                              <Label variant="accent">Matched: {regexPreview.length}</Label>
                              {regexPreview.map((name) => (
                                <Label key={name}>{name}</Label>
                              ))}
                            </LabelGroup>
                          )}
                        </Stack>
                      )}
                    </Stack>
                  </div>
                </div>

                {/* Permissions Matrix with Multi-Select Batch Setter */}
                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Stack gap="condensed">
                      <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                        <Stack direction="horizontal" align="center" gap="condensed">
                          <ShieldCheckIcon />
                          <Text weight="semibold">
                            Permissions {Object.values(tplForm.permissions).filter(Boolean).length}/{GITHUB_PERMISSIONS.length}
                          </Text>
                          {grantedLoading && <Spinner size="small" />}
                          {!grantedLoading && appGrantedPerms && (
                            <Label size="small" variant="success">
                              App granted {Object.keys(appGrantedPerms).length}
                            </Label>
                          )}
                        </Stack>
                        <ButtonGroup>
                          <Button size="small" variant="primary" onClick={() => applyPermPreset("max")}>Max granted</Button>
                          <Button size="small" onClick={() => applyPermPreset("readonly")}>Read-only</Button>
                          <Button size="small" onClick={() => applyPermPreset("readwrite")}>Repo Write</Button>
                          <Button size="small" onClick={() => applyPermPreset("ci")}>CI / Actions</Button>
                          <Button size="small" variant="danger" onClick={() => applyPermPreset("clear")}>Clear all</Button>
                        </ButtonGroup>
                      </Stack>

                      <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                        <Stack direction="horizontal" align="center" gap="condensed" wrap="wrap">
                          <Checkbox
                            aria-label="Select all visible permissions"
                            checked={allVisiblePermsSelected}
                            onChange={(e) => {
                              const next = new Set(selectedPermKeys);
                              for (const p of filteredPerms) {
                                if (e.target.checked) next.add(p.key);
                                else next.delete(p.key);
                              }
                              setSelectedPermKeys(next);
                            }}
                          />
                          <Text size="small">Batch {selectedPermKeys.size}</Text>
                          <ButtonGroup>
                            <Button size="small" disabled={!selectedPermKeys.size} onClick={() => applyBatchPermLevel("read")}>
                              Read
                            </Button>
                            <Button size="small" disabled={!selectedPermKeys.size} onClick={() => applyBatchPermLevel("write")}>
                              Write
                            </Button>
                            <Button size="small" disabled={!selectedPermKeys.size} onClick={() => applyBatchPermLevel("admin")}>
                              Max
                            </Button>
                            <Button size="small" disabled={!selectedPermKeys.size} onClick={() => applyBatchPermLevel("")}>
                              Clear
                            </Button>
                          </ButtonGroup>
                        </Stack>

                        <Stack direction="horizontal" align="center" gap="condensed">
                          <Select
                            size="small"
                            value={permGroup}
                            onChange={(e) => setPermGroup(e.target.value as typeof permGroup)}
                          >
                            <Select.Option value="all">All (40)</Select.Option>
                            <Select.Option value="repository">Repository (31)</Select.Option>
                            <Select.Option value="organization">Organization (9)</Select.Option>
                          </Select>
                          <TextInput
                            size="small"
                            leadingVisual={SearchIcon}
                            value={permSearch}
                            onChange={(e) => setPermSearch(e.target.value)}
                            placeholder="筛选权限..."
                          />
                        </Stack>
                      </Stack>
                    </Stack>
                  </div>

                  <div style={{ maxHeight: "420px", overflowY: "auto" }}>
                    {filteredPerms.map((p) => {
                      const val = tplForm.permissions[p.key] || "";
                      const checked = selectedPermKeys.has(p.key);
                      const effMax = getEffectiveMax(p.key);
                      const allowedLevels = effMax
                        ? p.levels.filter((lv) => PERM_RANK[lv] <= PERM_RANK[effMax])
                        : [];
                      const displayVal = val && effMax ? clampLevel(val, effMax) : "";
                      return (
                        <div key={p.key} style={rowStyle}>
                          <Stack direction="horizontal" align="center" justify="space-between" gap="normal">
                            <Stack direction="horizontal" align="start" gap="condensed" style={{ flex: 1 }}>
                              <Checkbox
                                aria-label={`Select permission ${p.label}`}
                                checked={checked}
                                onChange={(e) => {
                                  const next = new Set(selectedPermKeys);
                                  if (e.target.checked) next.add(p.key);
                                  else next.delete(p.key);
                                  setSelectedPermKeys(next);
                                }}
                              />
                              <Stack gap="none">
                                <Stack direction="horizontal" align="center" gap="condensed">
                                  <Text size="small" weight="semibold">
                                    {p.label}
                                  </Text>
                                  <Label size="small" variant="secondary">
                                    {p.group}
                                  </Label>
                                  {appGrantedPerms && (
                                    <Label size="small" variant={effMax ? "accent" : "secondary"}>
                                      {effMax ? `max ${effMax}` : "unavailable"}
                                    </Label>
                                  )}
                                  {val && (
                                    <Label size="small" variant={displayVal === "admin" ? "danger" : displayVal === "write" ? "attention" : "success"}>
                                      {displayVal || "omitted"}
                                    </Label>
                                  )}
                                </Stack>
                                <Text size="small" style={{ color: "var(--fgColor-muted)" }}>
                                  {p.desc}
                                </Text>
                              </Stack>
                            </Stack>
                            <Select
                              size="small"
                              aria-label={`${p.label} access`}
                              disabled={!allowedLevels.length}
                              value={displayVal}
                              onChange={(e) => {
                                const level = e.target.value as PermissionLevel;
                                setTplForm((prev) => {
                                  const next = { ...prev.permissions };
                                  if (!level) delete next[p.key];
                                  else next[p.key] = level;
                                  return { ...prev, permissions: next };
                                });
                              }}
                            >
                              <Select.Option value="">No access</Select.Option>
                              {allowedLevels.includes("read") && <Select.Option value="read">Read</Select.Option>}
                              {allowedLevels.includes("write") && <Select.Option value="write">Write</Select.Option>}
                              {allowedLevels.includes("admin") && <Select.Option value="admin">Admin</Select.Option>}
                            </Select>
                          </Stack>
                        </div>
                      );
                    })}
                  </div>

                  <div style={{ padding: "12px 16px", backgroundColor: "var(--bgColor-muted)" }}>
                    <FormControl>
                      <FormControl.Label>Custom permissions JSON</FormControl.Label>
                      <TextInput
                        block
                        size="small"
                        value={customPermJson}
                        onChange={(e) => setCustomPermJson(e.target.value)}
                        placeholder='例如: {"actions_variables": "write"}'
                      />
                    </FormControl>
                  </div>
                </div>
              </Stack>
            )}

            {/* ===================== ACTIVE TOKENS VIEW ===================== */}
            {nav === "tokens" && (
              <Stack gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title as="h2">Active &amp; Recent Installation Tokens</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Button leadingVisual={SyncIcon} onClick={refreshState}>
                      Refresh
                    </Button>
                  </PageHeader.Actions>
                </PageHeader>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                      <Stack direction="horizontal" align="center" gap="condensed">
                        <Checkbox
                          aria-label="Select all active tokens"
                          checked={allActiveTokensSelected}
                          onChange={(e) => {
                            if (e.target.checked) setSelectedTokenIds(new Set(activeTokens.map((t) => t.id)));
                            else setSelectedTokenIds(new Set());
                          }}
                        />
                        <Text size="small" weight="semibold">
                          有效 {activeTokens.length} 枚 / 共 {state.issued_tokens.length} 条记录
                        </Text>
                      </Stack>
                      <Stack direction="horizontal" gap="condensed">
                        <Button
                          size="small"
                          leadingVisual={CopyIcon}
                          disabled={!state.issued_tokens.length}
                          onClick={() => {
                            const list = selectedTokenIds.size
                              ? state.issued_tokens.filter((t) => selectedTokenIds.has(t.id))
                              : activeTokens;
                            void copyText(JSON.stringify(list, null, 2), "tokens-json");
                          }}
                        >
                          Copy JSON
                        </Button>
                        <Button
                          size="small"
                          variant="danger"
                          leadingVisual={TrashIcon}
                          disabled={!selectedTokenIds.size || busy}
                          onClick={batchRevokeTokens}
                        >
                          Batch revoke{selectedTokenIds.size ? ` ${selectedTokenIds.size}` : ""}
                        </Button>
                      </Stack>
                    </Stack>
                  </div>

                  {state.issued_tokens.length === 0 ? (
                    <Stack align="center" gap="condensed" style={{ padding: "40px 16px" }}>
                      <Text size="small" style={{ color: "var(--fgColor-muted)" }}>
                        暂无已签发的 ghs_ Token。
                      </Text>
                    </Stack>
                  ) : (
                    state.issued_tokens.map((tok) => (
                      <div key={tok.id} style={rowStyle}>
                        <Stack gap="condensed">
                          <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                            <Stack direction="horizontal" align="center" gap="condensed">
                              <Checkbox
                                aria-label={`Select token ${tok.batch_name}`}
                                disabled={tok.revoked}
                                checked={selectedTokenIds.has(tok.id)}
                                onChange={(e) => {
                                  const next = new Set(selectedTokenIds);
                                  if (e.target.checked) next.add(tok.id);
                                  else next.delete(tok.id);
                                  setSelectedTokenIds(next);
                                }}
                              />
                              <Text weight="semibold">{tok.batch_name}</Text>
                              <Label variant={tok.revoked ? "danger" : "success"}>
                                {tok.revoked ? "Revoked" : "Active"}
                              </Label>
                              <Label variant="secondary">{tok.template_name}</Label>
                              <Label variant="secondary">{tok.trigger}</Label>
                              {tok.clamped_count ? <Label variant="attention">clamped {tok.clamped_count}</Label> : null}
                            </Stack>
                            <Stack direction="horizontal" gap="condensed" wrap="wrap">
                              <ButtonGroup>
                                <Button
                                  size="small"
                                  leadingVisual={copiedId === `${tok.id}-raw` ? CheckIcon : CopyIcon}
                                  onClick={() => copyText(tok.token, `${tok.id}-raw`)}
                                >
                                  Copy token
                                </Button>
                                <Button
                                  size="small"
                                  onClick={() => copyText(`x-access-token:${tok.token}`, `${tok.id}-git`)}
                                >
                                  Git HTTPS
                                </Button>
                                <Button
                                  size="small"
                                  onClick={() => copyText(`export GH_TOKEN="${tok.token}"`, `${tok.id}-env`)}
                                >
                                  export GH_TOKEN
                                </Button>
                              </ButtonGroup>
                              {!tok.revoked && (
                                <Button
                                  size="small"
                                  variant="danger"
                                  disabled={busy}
                                  onClick={() => revokeSingleToken(tok)}
                                >
                                  Revoke
                                </Button>
                              )}
                            </Stack>
                          </Stack>

                          <Text size="small" style={{ fontFamily: "var(--fontStack-monospace)", color: "var(--fgColor-muted)" }}>
                            {tok.token.slice(0, 18)}••••••••••••••••••••{tok.token.slice(-6)} · 签发: {tok.issued_at} · GitHub 到期: {tok.expires_at}
                            {tok.auto_revoke_at ? ` · 自动吊销: ${tok.auto_revoke_at}` : ""}
                          </Text>

                          <LabelGroup>
                            {tok.repositories.length > 0 ? (
                              tok.repositories.slice(0, 6).map((r) => (
                                <Label key={r} size="small" variant="accent">
                                  {r}
                                </Label>
                              ))
                            ) : (
                              <Label size="small" variant="secondary">
                                All authorized repos
                              </Label>
                            )}
                            {Object.entries(tok.permissions || {}).slice(0, 6).map(([k, v]) => (
                              <Label key={k} size="small">
                                {k}:{v}
                              </Label>
                            ))}
                          </LabelGroup>
                        </Stack>
                      </div>
                    ))
                  )}
                </div>
              </Stack>
            )}

            {/* ===================== AUTOMATIONS VIEW ===================== */}
            {nav === "automations" && (
              <Stack gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title as="h2">Automations</PageHeader.Title>
                  </PageHeader.TitleArea>
                  <PageHeader.Actions>
                    <Button
                      variant="primary"
                      leadingVisual={PlayIcon}
                      disabled={busy || !state.automations.some((j) => j.enabled)}
                      onClick={runAllJobs}
                    >
                      Run all enabled
                    </Button>
                  </PageHeader.Actions>
                </PageHeader>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Text weight="semibold">Create automation job</Text>
                  </div>
                  <div style={{ padding: "16px" }}>
                    <Stack gap="normal">
                      <Stack direction="horizontal" gap="normal" wrap="wrap">
                        <FormControl required style={{ flex: 1, minWidth: "180px" }}>
                          <FormControl.Label>Job name</FormControl.Label>
                          <TextInput
                            block
                            value={jobForm.name}
                            onChange={(e) => setJobForm({ ...jobForm, name: e.target.value })}
                            placeholder="例如: daily-ci-token"
                          />
                        </FormControl>
                        <FormControl required style={{ flex: 1, minWidth: "180px" }}>
                          <FormControl.Label>Template</FormControl.Label>
                          <Select
                            block
                            value={jobForm.template_id}
                            onChange={(e) => setJobForm({ ...jobForm, template_id: e.target.value })}
                          >
                            <Select.Option value="">-- 选择模板 --</Select.Option>
                            {state.templates.map((t) => (
                              <Select.Option key={t.id} value={t.id}>
                                {t.name}
                              </Select.Option>
                            ))}
                          </Select>
                        </FormControl>
                        <FormControl style={{ width: "150px" }}>
                          <FormControl.Label>Trigger</FormControl.Label>
                          <Select
                            block
                            value={jobForm.trigger_type}
                            onChange={(e) =>
                              setJobForm({ ...jobForm, trigger_type: e.target.value as AutomationJob["trigger_type"] })
                            }
                          >
                            <Select.Option value="interval">Interval</Select.Option>
                            <Select.Option value="daily">Daily UTC</Select.Option>
                            <Select.Option value="weekly">Weekly UTC</Select.Option>
                          </Select>
                        </FormControl>
                        {jobForm.trigger_type === "interval" ? (
                          <>
                            <FormControl style={{ width: "100px" }}>
                              <FormControl.Label>Every</FormControl.Label>
                              <TextInput
                                block
                                type="number"
                                min={1}
                                value={String(jobForm.interval_value)}
                                onChange={(e) => setJobForm({ ...jobForm, interval_value: Number(e.target.value) || 60 })}
                              />
                            </FormControl>
                            <FormControl style={{ width: "120px" }}>
                              <FormControl.Label>Unit</FormControl.Label>
                              <Select
                                block
                                value={jobForm.interval_unit}
                                onChange={(e) =>
                                  setJobForm({ ...jobForm, interval_unit: e.target.value as AutomationJob["interval_unit"] })
                                }
                              >
                                <Select.Option value="minutes">Minutes</Select.Option>
                                <Select.Option value="hours">Hours</Select.Option>
                                <Select.Option value="days">Days</Select.Option>
                              </Select>
                            </FormControl>
                          </>
                        ) : (
                          <FormControl style={{ width: "130px" }}>
                            <FormControl.Label>Time HH:MM</FormControl.Label>
                            <TextInput
                              block
                              value={jobForm.time_of_day}
                              onChange={(e) => setJobForm({ ...jobForm, time_of_day: e.target.value })}
                            />
                          </FormControl>
                        )}
                      </Stack>
                      <Stack direction="horizontal" justify="end">
                        <Button variant="primary" leadingVisual={PlusIcon} disabled={busy || !jobForm.name || !jobForm.template_id} onClick={createJob}>
                          Add automation
                        </Button>
                      </Stack>
                    </Stack>
                  </div>
                </div>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Text weight="semibold">Configured jobs ({state.automations.length})</Text>
                  </div>
                  {state.automations.length === 0 ? (
                    <div style={{ padding: "24px", textAlign: "center" }}>
                      <Text size="small" style={{ color: "var(--fgColor-muted)" }}>暂无定时任务</Text>
                    </div>
                  ) : (
                    state.automations.map((job) => {
                      const tpl = state.templates.find((t) => t.id === job.template_id);
                      return (
                        <div key={job.id} style={rowStyle}>
                          <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                            <Stack gap="none">
                              <Stack direction="horizontal" align="center" gap="condensed">
                                <Text weight="semibold">{job.name}</Text>
                                <Label variant={job.enabled ? "success" : "secondary"}>
                                  {job.enabled ? "Enabled" : "Paused"}
                                </Label>
                                <Label variant="accent">{tpl?.name || job.template_id}</Label>
                              </Stack>
                              <Text size="small" style={{ color: "var(--fgColor-muted)" }}>
                                下次执行: {job.next_run_at || "-"} · 上次执行: {job.last_run_at || "从未"}
                              </Text>
                            </Stack>
                            <Stack direction="horizontal" gap="condensed">
                              <Button size="small" leadingVisual={PlayIcon} disabled={busy} onClick={() => runJobNow(job)}>
                                Run now
                              </Button>
                              <Button size="small" onClick={() => toggleJob(job)}>
                                {job.enabled ? "Pause" : "Enable"}
                              </Button>
                              <Button size="small" variant="danger" onClick={() => deleteJob(job.id)}>
                                Delete
                              </Button>
                            </Stack>
                          </Stack>
                        </div>
                      );
                    })
                  )}
                </div>
              </Stack>
            )}

            {/* ===================== GITHUB APPS VIEW ===================== */}
            {nav === "apps" && (
              <Stack gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title as="h2">GitHub Apps &amp; Encrypted Private Keys</PageHeader.Title>
                  </PageHeader.TitleArea>

                </PageHeader>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Text weight="semibold">{appForm.id ? "Edit GitHub App" : "Register GitHub App"}</Text>
                  </div>
                  <div style={{ padding: "16px" }}>
                    <Stack gap="normal">
                      <Stack direction="horizontal" gap="normal" wrap="wrap">
                        <FormControl required style={{ flex: 1, minWidth: "200px" }}>
                          <FormControl.Label>Display name</FormControl.Label>
                          <TextInput
                            block
                            value={appForm.name}
                            onChange={(e) => setAppForm({ ...appForm, name: e.target.value })}
                            placeholder="my-private-token-app"
                          />
                        </FormControl>
                        <FormControl required style={{ flex: 1, minWidth: "200px" }}>
                          <FormControl.Label>Client ID or App ID</FormControl.Label>
                          <TextInput
                            block
                            value={appForm.client_id}
                            onChange={(e) => setAppForm({ ...appForm, client_id: e.target.value })}
                            placeholder="Iv23li..."
                          />
                        </FormControl>
                      </Stack>

                      <Stack direction="horizontal" gap="normal" wrap="wrap" align="end">
                        <FormControl style={{ flex: 1, minWidth: "200px" }}>
                          <FormControl.Label>Installation ID</FormControl.Label>
                          <TextInput
                            block
                            value={appForm.installation_id}
                            onChange={(e) => setAppForm({ ...appForm, installation_id: e.target.value })}
                            placeholder="12345678"
                          />
                        </FormControl>
                        <FormControl style={{ flex: 1, minWidth: "200px" }}>
                          <FormControl.Label>GitHub API Hostname</FormControl.Label>
                          <TextInput
                            block
                            value={appForm.hostname}
                            onChange={(e) => setAppForm({ ...appForm, hostname: e.target.value })}
                            placeholder="api.github.com"
                          />
                        </FormControl>
                        <Button onClick={detectInstallations} disabled={busy || !appForm.client_id}>
                          Detect installations
                        </Button>
                      </Stack>

                      {detectedInstalls.length > 0 && (
                        <LabelGroup>
                          {detectedInstalls.map((inst) => (
                            <Button
                              key={inst.id}
                              size="small"
                              onClick={() => setAppForm((p) => ({ ...p, installation_id: inst.id }))}
                            >
                              {inst.account} (#{inst.id} · {inst.repository_selection})
                            </Button>
                          ))}
                        </LabelGroup>
                      )}

                      <FormControl>
                        <FormControl.Label>Private Key (.pem)</FormControl.Label>
                        <Stack gap="condensed">
                          <input
                            type="file"
                            accept=".pem,.key,text/plain"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (!f) return;
                              const reader = new FileReader();
                              reader.onload = () => setAppForm((p) => ({ ...p, pem_content: String(reader.result || "") }));
                              reader.readAsText(f);
                            }}
                          />
                          <Textarea
                            block
                            rows={4}
                            value={appForm.pem_content}
                            onChange={(e) => setAppForm({ ...appForm, pem_content: e.target.value })}
                            placeholder="-----BEGIN RSA PRIVATE KEY----- ..."
                          />
                        </Stack>
                      </FormControl>

                      <Stack direction="horizontal" justify="end" gap="condensed">
                        {appForm.id && <Button onClick={() => setAppForm(EMPTY_APP)}>Cancel edit</Button>}
                        <Button variant="primary" disabled={busy || !appForm.name || !appForm.client_id} onClick={saveApp}>
                          Save App
                        </Button>
                      </Stack>
                    </Stack>
                  </div>
                </div>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Text weight="semibold">Saved GitHub Apps ({state.apps.length})</Text>
                  </div>
                  {state.apps.map((a) => (
                    <div key={a.id} style={rowStyle}>
                      <Stack direction="horizontal" align="center" justify="space-between" wrap="wrap" gap="condensed">
                        <Stack gap="none">
                          <Stack direction="horizontal" align="center" gap="condensed">
                            <Text weight="semibold">{a.name}</Text>
                            <Label variant={a.has_pem ? "success" : "danger"}>
                              {a.has_pem ? "PEM Encrypted" : "Missing PEM"}
                            </Label>
                          </Stack>
                          <Text size="small" style={{ color: "var(--fgColor-muted)" }}>
                            Client/App ID: {a.client_id} · Installation ID: {a.installation_id || "未设置"} · Host: {a.hostname}
                          </Text>
                        </Stack>
                        <Stack direction="horizontal" gap="condensed">
                          <Button
                            size="small"
                            onClick={() =>
                              setAppForm({
                                id: a.id,
                                name: a.name,
                                client_id: a.client_id,
                                installation_id: a.installation_id,
                                hostname: a.hostname,
                                pem_content: "",
                              })
                            }
                          >
                            Edit
                          </Button>
                          <Button size="small" variant="danger" onClick={() => deleteApp(a.id)}>
                            Delete
                          </Button>
                        </Stack>
                      </Stack>
                    </div>
                  ))}
                </div>
              </Stack>
            )}

            {/* ===================== SETTINGS & AUDIT VIEW ===================== */}
            {nav === "settings" && (
              <Stack gap="normal">
                <PageHeader>
                  <PageHeader.TitleArea>
                    <PageHeader.Title as="h2">Global Settings &amp; Audit Logs</PageHeader.Title>
                  </PageHeader.TitleArea>
                </PageHeader>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Text weight="semibold">API &amp; Webhook Notifications</Text>
                  </div>
                  <div style={{ padding: "16px" }}>
                    <Stack gap="normal">
                      <Stack direction="horizontal" gap="normal" wrap="wrap">
                        <FormControl style={{ flex: 1, minWidth: "200px" }}>
                          <FormControl.Label>X-GitHub-Api-Version</FormControl.Label>
                          <TextInput
                            block
                            value={settingsForm.api_version}
                            onChange={(e) => setSettingsForm({ ...settingsForm, api_version: e.target.value })}
                          />
                        </FormControl>
                        <FormControl style={{ width: "200px" }}>
                          <FormControl.Label>JWT duration min</FormControl.Label>
                          <TextInput
                            block
                            type="number"
                            min={1}
                            max={10}
                            value={String(settingsForm.jwt_duration_min)}
                            onChange={(e) =>
                              setSettingsForm({
                                ...settingsForm,
                                jwt_duration_min: Math.max(1, Math.min(10, Number(e.target.value) || 5)),
                              })
                            }
                          />
                        </FormControl>
                      </Stack>

                      <FormControl>
                        <Checkbox
                          checked={settingsForm.webhook_enabled}
                          onChange={(e) => setSettingsForm({ ...settingsForm, webhook_enabled: e.target.checked })}
                        />
                        <FormControl.Label>Enable Webhook alerts on token issue / auto-revoke</FormControl.Label>
                      </FormControl>

                      {settingsForm.webhook_enabled && (
                        <>
                          <FormControl>
                            <FormControl.Label>Webhook URL</FormControl.Label>
                            <TextInput
                              block
                              value={settingsForm.webhook_url}
                              onChange={(e) => setSettingsForm({ ...settingsForm, webhook_url: e.target.value })}
                              placeholder="https://..."
                            />
                          </FormControl>
                          <FormControl>
                            <FormControl.Label>Webhook headers JSON</FormControl.Label>
                            <Textarea
                              block
                              rows={3}
                              value={webhookHeadersText}
                              onChange={(e) => setWebhookHeadersText(e.target.value)}
                            />
                          </FormControl>
                        </>
                      )}

                      <Stack direction="horizontal" justify="end">
                        <Button variant="primary" disabled={busy} onClick={saveSettings}>
                          Save settings
                        </Button>
                      </Stack>
                    </Stack>
                  </div>
                </div>

                <div style={cardStyle}>
                  <div style={cardHeaderStyle}>
                    <Text weight="semibold">Audit Logs ({state.logs.length})</Text>
                  </div>
                  <div style={{ maxHeight: "360px", overflowY: "auto" }}>
                    {state.logs.map((log, i) => (
                      <div key={`${log.ts}-${i}`} style={rowStyle}>
                        <Stack direction="horizontal" align="center" justify="space-between" gap="condensed" wrap="wrap">
                          <Stack direction="horizontal" align="center" gap="condensed">
                            <Label size="small" variant="secondary">{log.event}</Label>
                            <Text size="small" weight="semibold">{log.target}</Text>
                            <Text size="small" style={{ color: "var(--fgColor-muted)" }}>{log.detail}</Text>
                          </Stack>
                          <Text size="small" style={{ fontFamily: "var(--fontStack-monospace)", color: "var(--fgColor-muted)" }}>
                            {log.ts}
                          </Text>
                        </Stack>
                      </div>
                    ))}
                  </div>
                </div>
              </Stack>
            )}
          </Stack>
        </PageLayout.Content>
      </PageLayout>
    </div>
  );
}
