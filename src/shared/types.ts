export type PermissionLevel = "" | "read" | "write" | "admin";

export interface PermissionDef {
  key: string;
  label: string;
  group: "repository" | "organization";
  desc: string;
}

export const GITHUB_PERMISSIONS: PermissionDef[] = [
  { key: "contents", label: "Contents", group: "repository", desc: "Repository contents, commits, branches, downloads, releases, and merges." },
  { key: "metadata", label: "Metadata", group: "repository", desc: "Search repositories, list collaborators, and access repository metadata." },
  { key: "pull_requests", label: "Pull requests", group: "repository", desc: "Pull requests and related comments, assignees, labels, milestones, and merges." },
  { key: "issues", label: "Issues", group: "repository", desc: "Issues and related comments, assignees, labels, and milestones." },
  { key: "actions", label: "Actions", group: "repository", desc: "Workflows, workflow runs and artifacts." },
  { key: "workflows", label: "Workflows", group: "repository", desc: "Update GitHub Action workflow files." },
  { key: "checks", label: "Checks", group: "repository", desc: "Checks on code." },
  { key: "statuses", label: "Commit statuses", group: "repository", desc: "Commit statuses." },
  { key: "deployments", label: "Deployments", group: "repository", desc: "Deployments and deployment statuses." },
  { key: "environments", label: "Environments", group: "repository", desc: "Manage repository environments." },
  { key: "administration", label: "Administration", group: "repository", desc: "Repository creation, deletion, settings, teams, and collaborators." },
  { key: "pages", label: "Pages", group: "repository", desc: "Retrieve Pages statuses, configuration, and builds, as well as create new builds." },
  { key: "packages", label: "Packages", group: "repository", desc: "Packages published to GitHub Packages." },
  { key: "secrets", label: "Secrets", group: "repository", desc: "Manage repository Actions secrets." },
  { key: "variables", label: "Variables", group: "repository", desc: "Manage repository Actions variables." },
  { key: "dependabot_alerts", label: "Dependabot alerts", group: "repository", desc: "Retrieve Dependabot alerts." },
  { key: "dependabot_secrets", label: "Dependabot secrets", group: "repository", desc: "Manage Dependabot secrets." },
  { key: "secret_scanning_alerts", label: "Secret scanning alerts", group: "repository", desc: "Read and write secret scanning alerts." },
  { key: "security_events", label: "Code scanning alerts", group: "repository", desc: "Read and write code scanning alerts." },
  { key: "vulnerability_alerts", label: "Vulnerability alerts", group: "repository", desc: "Receive security advisories." },
  { key: "codespaces", label: "Codespaces", group: "repository", desc: "Ability to create, run and manage codespaces." },
  { key: "codespaces_lifecycle_admin", label: "Codespaces lifecycle admin", group: "repository", desc: "Manage codespaces lifecycle." },
  { key: "codespaces_metadata", label: "Codespaces metadata", group: "repository", desc: "Read codespaces metadata." },
  { key: "codespaces_secrets", label: "Codespaces secrets", group: "repository", desc: "Manage codespaces secrets." },
  { key: "artifact_metadata", label: "Artifact metadata", group: "repository", desc: "Read and write artifact metadata." },
  { key: "attestations", label: "Attestations", group: "repository", desc: "Generate and read artifact attestations." },
  { key: "merge_queues", label: "Merge queues", group: "repository", desc: "Manage merge queues." },
  { key: "repository_custom_properties", label: "Custom properties", group: "repository", desc: "Edit custom property values on repositories." },
  { key: "repository_hooks", label: "Webhooks", group: "repository", desc: "Manage the post-receive hooks for a repository." },
  { key: "repository_projects", label: "Projects", group: "repository", desc: "Manage repository projects, columns, and cards." },
  { key: "single_file", label: "Single file", group: "repository", desc: "Manage just a single file." },
  { key: "members", label: "Members", group: "organization", desc: "Organization members and teams." },
  { key: "organization_administration", label: "Administration", group: "organization", desc: "Manage access to an organization." },
  { key: "organization_hooks", label: "Webhooks", group: "organization", desc: "Manage the post-receive hooks for an organization." },
  { key: "organization_packages", label: "Packages", group: "organization", desc: "Packages published to GitHub Packages." },
  { key: "organization_projects", label: "Projects", group: "organization", desc: "Manage organization projects, columns, and cards." },
  { key: "organization_secrets", label: "Secrets", group: "organization", desc: "Manage organization secrets." },
  { key: "organization_self_hosted_runners", label: "Self-hosted runners", group: "organization", desc: "View and manage Actions self-hosted runners." },
  { key: "organization_variables", label: "Variables", group: "organization", desc: "Manage organization Actions variables." },
  { key: "team_discussions", label: "Team discussions", group: "organization", desc: "Manage team discussions and related comments." }
];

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
  expiry_mode: "natural" | "auto_revoke" | "auto_rotate";
  ttl_value: number;
  ttl_unit: "seconds" | "minutes" | "hours";
  rotate_interval_min: number;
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
  trigger_type: "interval" | "daily" | "weekly";
  interval_value: number;
  interval_unit: "minutes" | "hours" | "days";
  time_of_day: string;
  weekday: number;
  enabled: boolean;
  notify: boolean;
  last_run_at: string;
  next_run_at: string;
}

export interface IssuedTokenRecord {
  id: string;
  template_id: string;
  template_name: string;
  batch_name: string;
  hostname: string;
  token: string;
  issued_at: string;
  expires_at: string;
  auto_revoke_at: string | null;
  rotate_until_ts: number | null;
  next_rotate_ts: number | null;
  permissions: Record<string, string>;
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
  login: string;
  avatar_url: string;
  name: string;
}
