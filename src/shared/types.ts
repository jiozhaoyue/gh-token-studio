export type PermissionLevel = "" | "read" | "write" | "admin";
export type GrantedLevel = "read" | "write" | "admin";

export interface PermissionDef {
  key: string;
  label: string;
  group: "repository" | "organization";
  levels: GrantedLevel[];
  desc: string;
}

export const PERM_RANK: Record<string, number> = {
  "": 0,
  read: 1,
  write: 2,
  admin: 3,
};

export function clampLevel(requested: PermissionLevel, maxAllowed: GrantedLevel | undefined): PermissionLevel {
  if (!requested || !maxAllowed) return "";
  return PERM_RANK[requested] <= PERM_RANK[maxAllowed] ? requested : maxAllowed;
}

export const GITHUB_PERMISSIONS: PermissionDef[] = [
  { key: "contents", label: "Contents", group: "repository", levels: ["read", "write"], desc: "Repository contents, commits, branches, downloads, releases, and merges." },
  { key: "metadata", label: "Metadata", group: "repository", levels: ["read"], desc: "Search repositories, list collaborators, and access repository metadata." },
  { key: "pull_requests", label: "Pull requests", group: "repository", levels: ["read", "write"], desc: "Pull requests and related comments, assignees, labels, milestones, and merges." },
  { key: "issues", label: "Issues", group: "repository", levels: ["read", "write"], desc: "Issues and related comments, assignees, labels, and milestones." },
  { key: "actions", label: "Actions", group: "repository", levels: ["read", "write"], desc: "Workflows, workflow runs and artifacts." },
  { key: "workflows", label: "Workflows", group: "repository", levels: ["write"], desc: "Update GitHub Action workflow files." },
  { key: "checks", label: "Checks", group: "repository", levels: ["read", "write"], desc: "Checks on code." },
  { key: "statuses", label: "Commit statuses", group: "repository", levels: ["read", "write"], desc: "Commit statuses." },
  { key: "deployments", label: "Deployments", group: "repository", levels: ["read", "write"], desc: "Deployments and deployment statuses." },
  { key: "environments", label: "Environments", group: "repository", levels: ["read", "write"], desc: "Manage repository environments." },
  { key: "administration", label: "Administration", group: "repository", levels: ["read", "write"], desc: "Repository creation, deletion, settings, teams, and collaborators." },
  { key: "pages", label: "Pages", group: "repository", levels: ["read", "write"], desc: "Retrieve Pages statuses, configuration, and builds, as well as create new builds." },
  { key: "packages", label: "Packages", group: "repository", levels: ["read", "write"], desc: "Packages published to GitHub Packages." },
  { key: "secrets", label: "Secrets", group: "repository", levels: ["read", "write"], desc: "Manage repository Actions secrets." },
  { key: "variables", label: "Variables", group: "repository", levels: ["read", "write"], desc: "Manage repository Actions variables." },
  { key: "dependabot_alerts", label: "Dependabot alerts", group: "repository", levels: ["read", "write"], desc: "Retrieve Dependabot alerts." },
  { key: "dependabot_secrets", label: "Dependabot secrets", group: "repository", levels: ["read", "write"], desc: "Manage Dependabot secrets." },
  { key: "secret_scanning_alerts", label: "Secret scanning alerts", group: "repository", levels: ["read", "write"], desc: "Read and write secret scanning alerts." },
  { key: "security_events", label: "Code scanning alerts", group: "repository", levels: ["read", "write"], desc: "Read and write code scanning alerts." },
  { key: "vulnerability_alerts", label: "Vulnerability alerts", group: "repository", levels: ["read", "write"], desc: "Receive security advisories." },
  { key: "codespaces", label: "Codespaces", group: "repository", levels: ["read", "write"], desc: "Ability to create, run and manage codespaces." },
  { key: "codespaces_lifecycle_admin", label: "Codespaces lifecycle admin", group: "repository", levels: ["read", "write"], desc: "Manage codespaces lifecycle." },
  { key: "codespaces_metadata", label: "Codespaces metadata", group: "repository", levels: ["read", "write"], desc: "Read codespaces metadata." },
  { key: "codespaces_secrets", label: "Codespaces secrets", group: "repository", levels: ["read", "write"], desc: "Manage codespaces secrets." },
  { key: "artifact_metadata", label: "Artifact metadata", group: "repository", levels: ["read", "write"], desc: "Read and write artifact metadata." },
  { key: "attestations", label: "Attestations", group: "repository", levels: ["read", "write"], desc: "Generate and read artifact attestations." },
  { key: "merge_queues", label: "Merge queues", group: "repository", levels: ["read", "write"], desc: "Manage merge queues." },
  { key: "repository_custom_properties", label: "Custom properties", group: "repository", levels: ["read", "write"], desc: "Edit custom property values on repositories." },
  { key: "repository_hooks", label: "Webhooks", group: "repository", levels: ["read", "write"], desc: "Manage the post-receive hooks for a repository." },
  { key: "repository_projects", label: "Projects", group: "repository", levels: ["read", "write", "admin"], desc: "Manage repository projects, columns, and cards." },
  { key: "single_file", label: "Single file", group: "repository", levels: ["read", "write"], desc: "Manage just a single file." },
  { key: "members", label: "Members", group: "organization", levels: ["read", "write"], desc: "Organization members and teams." },
  { key: "organization_administration", label: "Administration", group: "organization", levels: ["read", "write"], desc: "Manage access to an organization." },
  { key: "organization_hooks", label: "Webhooks", group: "organization", levels: ["read", "write"], desc: "Manage the post-receive hooks for an organization." },
  { key: "organization_packages", label: "Packages", group: "organization", levels: ["read", "write"], desc: "Packages published to GitHub Packages." },
  { key: "organization_projects", label: "Projects", group: "organization", levels: ["read", "write", "admin"], desc: "Manage organization projects, columns, and cards." },
  { key: "organization_secrets", label: "Secrets", group: "organization", levels: ["read", "write"], desc: "Manage organization secrets." },
  { key: "organization_self_hosted_runners", label: "Self-hosted runners", group: "organization", levels: ["read", "write"], desc: "View and manage Actions self-hosted runners." },
  { key: "organization_variables", label: "Variables", group: "organization", levels: ["read", "write"], desc: "Manage organization Actions variables." },
  { key: "team_discussions", label: "Team discussions", group: "organization", levels: ["read", "write"], desc: "Manage team discussions and related comments." }
];

export const PERM_MAX_MAP: Record<string, GrantedLevel> = Object.fromEntries(
  GITHUB_PERMISSIONS.map((p) => {
    const top = p.levels.reduce<GrantedLevel>(
      (acc, cur) => (PERM_RANK[cur] > PERM_RANK[acc] ? cur : acc),
      p.levels[0]
    );
    return [p.key, top];
  })
);

export type ExpiryMode = "proxy_lease" | "natural" | "auto_revoke";
export type ExpiryTarget = "duration" | "calendar";
export type TtlUnit = "seconds" | "minutes" | "hours" | "days";
export type TokenKind = "proxy" | "native";
export type AccessMode = "open" | "allowlist";

export interface AppConfig {
  id: string;
  name: string;
  client_id: string;
  installation_id: string;
  hostname: string;
  has_pem: boolean;
  pem_encrypted?: string;
}

export interface TokenTemplate {
  id: string;
  name: string;
  app_id: string;
  description: string;
  naming_pattern: string;
  name_regex: string;
  expiry_mode: ExpiryMode;
  expiry_target: ExpiryTarget;
  ttl_value: number;
  ttl_unit: TtlUnit;
  expires_on: string;
  revoke_previous: boolean;
  repo_mode: "all" | "manual" | "regex";
  repo_visibility: "all" | "private" | "public";
  repo_include_regex: string;
  repo_exclude_regex: string;
  exclude_archived: boolean;
  exclude_forks: boolean;
  repositories: string[];
  permissions: Record<string, PermissionLevel>;
}

export interface AutomationJob {
  id: string;
  name: string;
  template_id: string;
  trigger_type: "interval" | "daily" | "weekly" | "once";
  interval_value: number;
  interval_unit: "minutes" | "hours" | "days";
  time_of_day: string;
  timezone_offset_min: number;
  run_date: string;
  weekday: number;
  enabled: boolean;
  notify: boolean;
  last_run_at: string;
  next_run_at: string;
}

export interface IssuedTokenRecord {
  id: string;
  token_kind: TokenKind;
  template_id: string;
  template_name: string;
  batch_name: string;
  hostname: string;
  token: string;
  issued_at: string;
  expires_at: string;
  auto_revoke_at: string | null;
  upstream_token?: string;
  upstream_expires_at?: string;
  permissions: Record<string, string>;
  clamped_count?: number;
  repositories: string[];
  revoked: boolean;
  trigger: string;
}

export interface GlobalSettings {
  api_version: string;
  jwt_duration_min: number;
  webhook_enabled: boolean;
  webhook_url: string;
  webhook_headers: Record<string, string>;
}

export interface AuditLog {
  ts: string;
  event: string;
  target: string;
  detail: string;
}

export interface RepoItem {
  name: string;
  full_name: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
}

export interface UserInfo {
  id?: string;
  login: string;
  avatar_url: string;
  name: string;
  is_admin?: boolean;
}

export interface AdminPolicy {
  access_mode: AccessMode;
  allowed_users: string[];
  banned_users: string[];
  max_users: number;
  max_apps_per_user: number;
  max_templates_per_user: number;
  max_tokens_per_user: number;
  daily_issue_limit: number;
  rate_limit_rpm: number;
  max_concurrency_per_user: number;
  session_ttl_hours: number;
}

export interface TenantSummary {
  tenant_id: string;
  login: string;
  name: string;
  avatar_url: string;
  created_at: string;
  last_seen_at: string;
  daily_issue_date: string;
  daily_issues: number;
  session_revoked_after?: number;
}

export interface QuotaUsage {
  apps: number;
  max_apps: number;
  templates: number;
  max_templates: number;
  tokens: number;
  max_tokens: number;
  daily_issues: number;
  daily_issue_limit: number;
  rate_limit_rpm: number;
  max_concurrency: number;
}
