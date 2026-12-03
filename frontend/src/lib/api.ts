import type {
  AppIconValue,
  CatalogTemplate,
  Deployment,
  TerraformOutputs,
} from "@/types";
import { getSession, signIn } from "next-auth/react";
import { errorBody } from "./errorBody";
import { parseStepUpHint, startStepUp } from "./stepUp";

// Declare runtime config type
declare global {
  interface Window {
    __RUNTIME_CONFIG__?: {
      apiUrl: string;
    };
  }
}

// Use runtime config if available, otherwise fall back to build-time env var
export const getApiUrl = () => {
  if (typeof window !== "undefined" && window.__RUNTIME_CONFIG__) {
    return window.__RUNTIME_CONFIG__.apiUrl;
  }
  return process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000/api";
};

const BASE = getApiUrl();

/**
 * A non-2xx response from the backend.
 *
 * Extends Error, so existing `err instanceof Error` / `err.message` handling
 * keeps working, but carries the status, so callers can tell a 403 (role
 * changed under them) from a 409 (the project's guests group does not exist
 * yet) without matching on the message text.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(body || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** The cloud whose cluster is down, from a 503 `cluster_not_connected` body; accepts an error or its raw message. */
export function isNotConnected(err: unknown): { cloud: string } | null {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  try {
    const body = JSON.parse(text);
    if (body?.detail === "cluster_not_connected" && typeof body.cloud === "string") {
      return { cloud: body.cloud };
    }
  } catch {
    // not JSON: an ordinary error
  }
  return null;
}

/** A 409 whose detail is `{code: "repo_not_managed"}`: the app's repository is not the platform's to write. */
export function isRepoNotManaged(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  try {
    return JSON.parse(err.body)?.detail?.code === "repo_not_managed";
  } catch {
    return false;
  }
}

// ── Access-token cache ────────────────────────────────────────────────────────
// `getSession()` performs a network round-trip to `/api/auth/session` on every
// call. With polling hooks (deployments refresh every 3s, plus the sidebar),
// that doubles the number of requests and gates every data fetch behind a
// session fetch. Cache the token briefly so repeated calls reuse it.
let _tokenCache: { token: string | null; at: number } | null = null;
let _tokenInflight: Promise<string | null> | null = null;
const TOKEN_TTL_MS = 30_000;

export async function getAccessToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  const now = Date.now();
  if (_tokenCache && now - _tokenCache.at < TOKEN_TTL_MS) {
    return _tokenCache.token;
  }
  // De-duplicate the session fetch: on first paint many hooks call this at
  // once, collapse them into a single getSession() round-trip.
  if (_tokenInflight) return _tokenInflight;

  _tokenInflight = (async () => {
    try {
      const session = await getSession();
      // The refresh token itself expired (session max reached): only a new
      // login can produce a usable token.
      if (session?.error === "RefreshAccessTokenError") {
        await signIn("keycloak");
        return null;
      }
      _tokenCache = { token: session?.accessToken ?? null, at: Date.now() };
      return _tokenCache.token;
    } catch {
      // Transient session-endpoint failure (common during dev startup):
      // fall back to the last known token rather than breaking the request.
      return _tokenCache?.token ?? null;
    } finally {
      _tokenInflight = null;
    }
  })();
  return _tokenInflight;
}

/** Drop the cached token (e.g. on logout) so the next call refetches it. */
export function clearTokenCache() {
  _tokenCache = null;
}

async function doRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  // Inject JWT token from NextAuth session (cached, see getAccessToken)
  const token = await getAccessToken();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const res = await fetch(`${BASE}${path}`, {
    headers: { ...headers, ...options?.headers },
    credentials: "include",
    ...options,
  });

  if (!res.ok) {
    const err = errorBody(res.status, res.headers.get("content-type"), await res.text());
    const stepUp = parseStepUpHint(res.status, err);
    if (stepUp && (await startStepUp(stepUp))) {
      // The page is leaving for Keycloak: settling would flash an error.
      return new Promise<T>(() => {});
    }
    throw new ApiError(res.status, err);
  }

  // 204 No Content (e.g. DELETE endpoints) and empty bodies have no JSON to
  // parse, return undefined instead of throwing on res.json().
  if (res.status === 204) {
    return undefined as T;
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

// Collapses concurrent identical GETs into a single network call (e.g. the
// sidebar and the page both load projects/deployments on mount).
const _inflight = new Map<string, Promise<unknown>>();

// Recent GET answers, stamped with the time their request STARTED: a poller
// reads again when the answer it holds reaches its interval (hooks.ts pollDue).
const _answers = new Map<string, { at: number; data: unknown }>();
const _stamps = new WeakMap<object, number>();
let _mutatedAt = 0;

/** The last stored answer for a path (initial hook state), younger than maxAgeMs if given. */
export function cachedAnswer<T>(path: string, maxAgeMs?: number): T | undefined {
  const hit = _answers.get(path);
  if (!hit || (maxAgeMs !== undefined && Date.now() - hit.at >= maxAgeMs)) return undefined;
  return hit.data as T;
}

export function forgetAnswer(path: string) {
  _answers.delete(path);
}

/** When the request behind a cached GET answer started, if it was one. */
export function answerStamp(data: unknown): number | undefined {
  return typeof data === "object" && data !== null ? _stamps.get(data) : undefined;
}

/** A mutation may change any list: the next read of every answer refetches. */
function markAnswersStale() {
  for (const answer of _answers.values()) answer.at = -Infinity;
  _inflight.clear();
  _mutatedAt = Date.now();
}

/** GET served from the last answer when younger than maxAgeMs, else fetched. */
export function cachedGet<T>(path: string, maxAgeMs: number): Promise<T> {
  const hit = _answers.get(path);
  if (maxAgeMs > 0 && hit && Date.now() - hit.at < maxAgeMs) {
    return Promise.resolve(hit.data as T);
  }
  const startedAt = Date.now();
  return request<T>(path).then((data) => {
    // A joiner of an in-flight request gets the same object: keep the first stamp.
    if (answerStamp(data) !== undefined) return data;
    // Skip an answer older than a stored one, or from before a mutation.
    if (startedAt > _mutatedAt && startedAt >= (_answers.get(path)?.at ?? 0)) {
      _answers.set(path, { at: startedAt, data });
      if (typeof data === "object" && data !== null) _stamps.set(data, startedAt);
    }
    return data;
  });
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const method = (options?.method ?? "GET").toUpperCase();
  if (method !== "GET" || options?.body) {
    const result = await doRequest<T>(path, options);
    markAnswersStale();
    return result;
  }

  const existing = _inflight.get(path);
  if (existing) return existing as Promise<T>;

  const promise = doRequest<T>(path, options);
  _inflight.set(path, promise);
  // Clean up on settle. Use then(handler, handler), NOT .finally(), so this
  // bookkeeping branch handles rejection itself instead of leaving a floating
  // rejected promise (which surfaces as an unhandledRejection). The original
  // `promise` is returned to the caller, which handles its own errors.
  const cleanup = () => {
    // A mutation may have cleared the map and a newer request taken the slot.
    if (_inflight.get(path) === promise) _inflight.delete(path);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

// Catalog
export const getCatalog = () => request<CatalogTemplate[]>("/catalog/");

export const getTemplate = (id: string) =>
  request<CatalogTemplate>(`/catalog/${id}`);

export const syncCatalog = () =>
  request<{ message: string }>("/catalog/sync", { method: "POST" });

// Deployments
function securityQuery(params: Record<string, string | undefined | null>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) query.set(key, value);
  }
  return query.toString();
}

export const getSecurityOverview = (maxAgeMs = 0) =>
  cachedGet<import("@/types").SecurityProjectOverview[]>(
    "/security/overview",
    maxAgeMs,
  );

export const getSecuritySummary = (
  project: string,
  app?: string | null,
  view: import("@/types").SecurityView = "developer",
) =>
  request<import("@/types").SecuritySummary>(
    `/security/summary?${securityQuery({ project, app, view })}`,
  );

export const getSecurityFindings = (
  project: string,
  app?: string | null,
  view: import("@/types").SecurityView = "developer",
  state: "open" | "excepted" | "resolved" = "open",
) =>
  request<import("@/types").SecurityFinding[]>(
    `/security/findings?${securityQuery({ project, app, view, state })}`,
  );

export const getSecurityTrend = (project: string, app?: string | null) =>
  request<import("@/types").SecurityTrendPoint[]>(
    `/security/trend?${securityQuery({ project, app, days: "90" })}`,
  );

export const getSecurityExceptions = (project: string, app?: string | null) =>
  request<import("@/types").SecurityException[]>(
    `/security/exceptions?${securityQuery({ project, app })}`,
  );

export const getSecurityRole = (project: string) =>
  request<{
    role: "admin" | "member" | "guest" | null;
    cnp_admin: boolean;
    auditor?: boolean;
    username: string;
  }>(
    `/security/me?${securityQuery({ project })}`,
  );

export const getPendingSecurityExceptions = () =>
  request<import("@/types").SecurityException[]>("/security/exceptions/pending");

export const requestSecurityScan = (
  project: string,
  app: string,
  source: "ci" | "trivy-operator",
) =>
  request<import("@/types").SecurityScan>("/security/scans", {
    method: "POST",
    body: JSON.stringify({ project, app, source }),
  });

export const requestSecurityBackup = (project: string, app: string) =>
  request<{ backups: string[] }>("/security/backups", {
    method: "POST",
    body: JSON.stringify({ project, app }),
  });

export const createSecurityException = (
  fingerprint: string,
  payload: import("@/types").SecurityExceptionRequest,
) =>
  request<import("@/types").SecurityException>(
    `/security/findings/${encodeURIComponent(fingerprint)}/exception`,
    { method: "POST", body: JSON.stringify(payload) },
  );

export const approveSecurityException = (id: number) =>
  request<import("@/types").SecurityException>(
    `/security/exceptions/${id}/approve`,
    { method: "POST" },
  );

export const revokeSecurityException = (id: number) =>
  request<import("@/types").SecurityException>(`/security/exceptions/${id}`, {
    method: "DELETE",
  });

export const getDeployments = (maxAgeMs = 0) =>
  cachedGet<Deployment[]>("/deployments/", maxAgeMs);

export const getDeployment = (id: number, maxAgeMs = 0) =>
  cachedGet<Deployment>(`/deployments/${id}`, maxAgeMs);

export const createDeployment = (payload: {
  name: string;
  template_id: string;
  project_id?: string | null;
  app_config: Record<string, unknown>;
}) =>
  request<Deployment>("/deployments/", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const deleteDeployment = (id: number) =>
  request<{ message: string; id: number }>(`/deployments/${id}`, {
    method: "DELETE",
  });

export const getPower = (id: number) =>
  request<{ asleep: boolean; scheduled: boolean; paused: boolean }>(
    `/deployments/${id}/power`,
  );

export const sleepDeployment = (id: number) =>
  request<{ schedules: number }>(`/deployments/${id}/sleep`, { method: "POST" });

export const wakeDeployment = (id: number) =>
  request<{ schedules: number }>(`/deployments/${id}/wake`, { method: "POST" });

export const pauseDeployment = (id: number) =>
  request<{ schedules: number }>(`/deployments/${id}/pause`, { method: "POST" });

export const resumeDeployment = (id: number) =>
  request<{ schedules: number }>(`/deployments/${id}/resume`, { method: "POST" });

export const restartDeployment = (id: number) =>
  request<{ restarted: string[] }>(`/deployments/${id}/restart`, { method: "POST" });

export const getDeploymentOutputs = (id: number) =>
  request<TerraformOutputs>(`/deployments/${id}/outputs`);

// Infrastructure Monitoring
export const getGlobalHealth = () =>
  request<import("@/types").GlobalHealthResponse>("/infra/health");

export const getAppHealth = (deploymentId: number, maxAgeMs = 0) =>
  cachedGet<import("@/types").AppHealthResponse>(
    `/infra/deployments/${deploymentId}/health`,
    maxAgeMs,
  );

/** Health of several Kubernetes apps in one call, keyed by deployment id. */
export const getAppsHealth = (ids: number[], maxAgeMs = 0) =>
  cachedGet<Record<string, import("@/types").AppHealthResponse>>(
    `/infra/deployments/health?${[...ids]
      .sort((a, b) => a - b)
      .map((id) => `ids=${id}`)
      .join("&")}`,
    maxAgeMs,
  );

export const getAppEvents = (deploymentId: number, limit = 10, env: AppEnv = "prod") =>
  request<import("@/types").AppEvent[]>(
    `/deployments/${deploymentId}/events${obsQuery({ limit, env: envParam(env) })}`,
  );

// Account & Profile
export const getCurrentUser = () =>
  request<import("@/types").UserProfile>("/account/me");

export const updatePreferences = (preferences: {
  locale: import("@/i18n/config").Locale | null;
}) =>
  request<{ locale: import("@/i18n/config").Locale | null }>(
    "/account/preferences",
    { method: "PUT", body: JSON.stringify(preferences) },
  );

export interface Favorites {
  projects: string[];
  apps: number[];
}

export const getFavorites = () =>
  request<{ favorites: Favorites }>("/account/preferences").then(
    (r) => r.favorites,
  );

export const updateFavorites = (favorites: Favorites) =>
  request<Favorites>("/account/favorites", {
    method: "PUT",
    body: JSON.stringify(favorites),
  });

export const getGitHubConnectionStatus = () =>
  request<import("@/types").GitHubConnectionStatus>("/account/github");

export const connectGitHubInstallation = (installation_id: string) =>
  request<import("@/types").GitHubInstallationResponse>(
    "/account/github-installation",
    {
      method: "POST",
      body: JSON.stringify({ installation_id }),
    },
  );

export const unlinkGitHub = () =>
  request<void>("/account/github", { method: "DELETE" });

// Goes through the Next.js bridge, which keeps the OAuth binding cookie.
export async function startGitHubLink(
  mode: "authorize" | "install" = "authorize",
): Promise<{ authorization_url: string }> {
  const response = await fetch("/api/auth/github/link", {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) {
    throw new ApiError(response.status, "GitHub linking is unavailable");
  }
  return response.json();
}

// Projects (Phase 4)
export const getProjects = (maxAgeMs = 0) =>
  cachedGet<import("@/types").Project[]>("/projects/", maxAgeMs);

export const getProjectsHealth = () =>
  request<import("@/types").ProjectHealth[]>("/projects/health");

export const createProject = (
  project_name: string,
  target_cloud: import("@/types").TargetCloud | "public" = "onprem",
) =>
  request<import("@/types").ProjectCreateResponse>("/projects/", {
    method: "POST",
    body: JSON.stringify({ project_name, target_cloud }),
  });

export const projectAppsPath = (project_name: string) =>
  `/projects/${project_name}/apps`;

export const getProjectApps = (project_name: string, maxAgeMs = 0) =>
  cachedGet<import("@/types").Deployment[]>(
    projectAppsPath(project_name),
    maxAgeMs,
  );

export const searchKeycloakUsers = (q: string) =>
  request<import("@/types").KeycloakUserResult[]>(
    `/projects/users/search?q=${encodeURIComponent(q)}`,
  );

// Project Members (Phase 4)
export const getProjectMembers = (project_name: string) =>
  request<import("@/types").ProjectMembersResponse>(
    `/projects/${project_name}/members`,
  );

/**
 * Add a user to a project, or change the role they already hold.
 *
 * Throws an ApiError with status 409 when the project has no
 * `project-<name>-guests` group yet; its message is written for the user and
 * can be shown as-is.
 */
export const addProjectMember = (
  project_name: string,
  username: string,
  role: import("@/types").AssignableRole = "member",
) =>
  request<import("@/types").AddMemberResponse>(
    `/projects/${project_name}/members`,
    {
      method: "POST",
      body: JSON.stringify({ username, role }),
    },
  );

export const removeProjectMember = async (
  project_name: string,
  username: string,
) => {
  const token = await getAccessToken();
  const res = await fetch(
    `${BASE}/projects/${project_name}/members/${username}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      credentials: "include",
    },
  );

  if (!res.ok) throw new ApiError(res.status, await res.text());
  markAnswersStale();
  return Promise.resolve();
};

// Day-2 GitOps Config (Phase 4)
const configPath = (id: number, component?: string) =>
  `/deployments/${id}/config` +
  (component ? `?component=${encodeURIComponent(component)}` : "");

export const getDeploymentConfig = (id: number, component?: string) =>
  request<import("@/types").DeploymentConfig>(configPath(id, component));

export const updateDeploymentConfig = (
  id: number,
  payload: Record<string, unknown> & { _sha: string },
  component?: string,
) =>
  request<import("@/types").DeploymentConfigUpdateResponse>(
    configPath(id, component),
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );

export const getSecurityData = (id: number) =>
  request<import("@/types").SecurityData>(`/deployments/${id}/security-data`);

export const getScorecard = (id: number) =>
  request<import("@/types").Scorecard>(`/deployments/${id}/scorecard`);

export const getSecretPresence = (id: number, env: AppEnv = "prod") =>
  request<import("@/types").SecretPresence>(
    `/deployments/${id}/secrets/presence${env === "staging" ? "?env=staging" : ""}`,
  );

export const setSecretValue = (
  id: number,
  name: string,
  value: string,
  env: AppEnv = "prod",
) =>
  request<void>(
    `/deployments/${id}/secrets/${encodeURIComponent(name)}${env === "staging" ? "?env=staging" : ""}`,
    { method: "PUT", body: JSON.stringify({ value }) },
  );

export const updateSecurityData = (
  id: number,
  payload: import("@/types").SecurityDataUpdate,
) =>
  request<{ repo: string; commits: Record<string, string> }>(
    `/deployments/${id}/security-data`,
    { method: "PUT", body: JSON.stringify(payload) },
  );

/** What saving would commit, file by file, without writing anything. */
export const previewSecurityData = (
  id: number,
  payload: import("@/types").SecurityDataUpdate,
) =>
  request<{
    repo: string;
    previews: Record<string, { message: string; diff: string }>;
  }>(`/deployments/${id}/security-data?dry_run=true`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });

export const uploadProfilePicture = async (file: File) => {
  const formData = new FormData();
  formData.append("file", file);

  // Get session to include JWT token
  const token = await getAccessToken();
  const headers: Record<string, string> = {};

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const res = await fetch(`${BASE}/account/picture`, {
    method: "POST",
    body: formData,
    headers,
    credentials: "include",
  });

  if (!res.ok) {
    const err = await res.text();
    throw new ApiError(res.status, err);
  }
  markAnswersStale();
  return res.json() as Promise<import("@/types").PictureUploadResponse>;
};

export const deleteProject = (project_name: string) =>
  request<void>(`/projects/${project_name}`, {
    method: "DELETE",
  });

export const getDeletionProtection = (project: string) =>
  request<{ enabled: boolean }>(`/projects/${project}/deletion-protection`);

export const setDeletionProtection = (project: string, enabled: boolean) =>
  request<{ enabled: boolean }>(`/projects/${project}/deletion-protection`, {
    method: "PUT",
    body: JSON.stringify({ enabled }),
  });

export type CustomerAccess = "closed" | "companies" | "open";

export const getCustomerAccess = (project: string) =>
  request<{ mode: CustomerAccess }>(`/projects/${project}/customer-access`);

export const setCustomerAccess = (project: string, mode: CustomerAccess) =>
  request<{ mode: CustomerAccess }>(`/projects/${project}/customer-access`, {
    method: "PUT",
    body: JSON.stringify({ mode }),
  });

// ── FinOps ────────────────────────────────────────────────────────────────────

function finopsQuery(params: Record<string, string | number | undefined>): string {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "" && v !== null)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  return qs ? `?${qs}` : "";
}

export const getFinopsOverview = (opts: {
  project?: string;
  period?: string;
  granularity?: string;
  cloud?: string;
  app?: number;
} = {}) =>
  request<import("@/types").FinopsOverview>(
    `/finops/overview${finopsQuery(opts)}`,
  );

export const getFinopsSummary = () =>
  request<import("@/types").FinopsOverview["summary"]>("/finops/summary");

export const getFinopsSavings = (opts: { project?: string; period?: string } = {}) =>
  request<import("@/types").FinopsSavings>(
    `/finops/savings${finopsQuery(opts)}`,
  );

export const getFinopsCarbon = (opts: { project?: string; period?: string } = {}) =>
  request<import("@/types").FinopsCarbon>(
    `/finops/carbon${finopsQuery(opts)}`,
  );

export const getFinopsEstimates = (opts: { project?: string } = {}) =>
  request<import("@/types").FinopsCloudEstimate[]>(
    `/finops/estimates${finopsQuery(opts)}`,
  );

export const getFinopsPlatform = (period = "30d") =>
  request<import("@/types").PlatformReport>(
    `/finops/platform${finopsQuery({ period })}`,
  );

export const getFinopsMeta = () =>
  request<import("@/types").FinopsMeta>("/finops/meta");

export const getFinopsAnomalies = (
  opts: { project?: string; period?: string } = {},
) =>
  request<import("@/types").CostAnomaly[]>(
    `/finops/anomalies${finopsQuery(opts)}`,
  );

/** The endpoint needs the bearer token, so a plain link cannot download it. */
export async function downloadFinopsCsv(opts: {
  project?: string;
  period?: string;
  cloud?: string;
}): Promise<void> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}/finops/export.csv${finopsQuery(opts)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
  });
  if (!res.ok) {
    throw new ApiError(res.status, await res.text());
  }
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `finops-${opts.project || "tous"}-${opts.period ?? "30d"}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export type FinopsFileKind = "xlsx" | "parquet" | "statement";

/** Same bearer-token download as the CSV, for the finance pack files. */
export async function downloadFinopsFile(
  kind: FinopsFileKind,
  period: string,
  project?: string,
): Promise<void> {
  const token = await getAccessToken();
  const path = {
    xlsx: "export.xlsx",
    parquet: "export.parquet",
    statement: "statement.pdf",
  }[kind];
  const res = await fetch(
    `${BASE}/finops/${path}${finopsQuery({ period, project })}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: "include",
    },
  );
  if (!res.ok) {
    throw new ApiError(res.status, await res.text());
  }
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download =
    kind === "statement"
      ? `releve-${project}-${period}.pdf`
      : `finops-${period}.${kind}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export const getFinopsCloses = () =>
  request<import("@/types").FinopsMonthClose[]>("/finops/closes");

export const closeFinopsMonth = (period: string, force = false) =>
  request<import("@/types").FinopsMonthClose>(
    `/finops/close/${encodeURIComponent(period)}${finopsQuery({ force: force ? "true" : undefined })}`,
    { method: "POST" },
  );

export const getFinopsCostCenters = () =>
  request<import("@/types").FinopsCostCenter[]>("/finops/cost-centers");

export const putFinopsCostCenters = (
  centers: import("@/types").FinopsCostCenter[],
) =>
  request<import("@/types").FinopsCostCenter[]>("/finops/cost-centers", {
    method: "PUT",
    body: JSON.stringify({ centers }),
  });

export const getFinopsTimeline = (opts: {
  project?: string;
  app?: number;
  resource?: string;
  granularity?: string;
  period?: string;
} = {}) =>
  request<import("@/types").CostSeriesPoint[]>(
    `/finops/timeline${finopsQuery(opts)}`,
  );

export const getFinopsBreakdown = (opts: { project?: string; app?: number } = {}) =>
  request<import("@/types").CostBreakdown>(
    `/finops/breakdown${finopsQuery(opts)}`,
  );

export const getFinopsApps = (project?: string, env: AppEnv = "prod") =>
  request<import("@/types").AppCostRow[]>(
    `/finops/apps${finopsQuery({ project, env: envParam(env) })}`,
  );

export const getRecommendations = (project?: string, app?: number) =>
  request<import("@/types").Recommendation[]>(
    `/finops/recommendations${finopsQuery({ project, app })}`,
  );

export const applyRecommendation = (recId: string) =>
  request<import("@/types").FinopsActionResponse>(
    `/finops/recommendations/${encodeURIComponent(recId)}/apply`,
    { method: "POST" },
  );

export const ignoreRecommendation = (recId: string) =>
  request<import("@/types").FinopsActionResponse>(
    `/finops/recommendations/${encodeURIComponent(recId)}/ignore`,
    { method: "POST" },
  );

export const notifyRecommendation = (recId: string) =>
  request<import("@/types").FinopsActionResponse>(
    `/finops/recommendations/${encodeURIComponent(recId)}/notify`,
    { method: "POST" },
  );

export const getBudget = (project_name: string) =>
  request<import("@/types").Budget | null>(
    `/finops/budgets/${encodeURIComponent(project_name)}`,
  );

export const putBudget = (
  project_name: string,
  payload: {
    monthly_amount_eur: number;
    threshold_warn: number;
    threshold_critical: number;
    currency?: string;
  },
) =>
  request<import("@/types").Budget>(
    `/finops/budgets/${encodeURIComponent(project_name)}`,
    { method: "PUT", body: JSON.stringify(payload) },
  );

export const getFinopsAlerts = (project?: string) =>
  request<import("@/types").CostAlert[]>(
    `/finops/alerts${finopsQuery({ project })}`,
  );

export interface SecurityPolicy {
  ci_fail_on: { value: "none" | "critical"; locked: boolean } | null;
}

export const getSecuritySettings = (project: string, app: string) =>
  request<{
    ci_fail_on: { value: "none" | "critical"; source: string; locked: boolean };
    policy: SecurityPolicy;
  }>(`/security/settings?${securityQuery({ project, app })}`);

export const updateSecuritySettings = (
  project: string,
  app: string,
  ciFailOn: "none" | "critical",
  dryRun: boolean,
) =>
  request<{ message: string; diff?: string; commit?: string }>(
    `/security/settings${dryRun ? "?dry_run=true" : ""}`,
    {
      method: "PUT",
      body: JSON.stringify({ project, app, ci_fail_on: ciFailOn }),
    },
  );

export const getSecurityPolicy = (project: string) =>
  request<SecurityPolicy>(`/security/policy?${securityQuery({ project })}`);

export const updateSecurityPolicy = (project: string, policy: SecurityPolicy) =>
  request<{ updated: string[]; failed: string[] }>("/security/policy", {
    method: "PUT",
    body: JSON.stringify({ project, policy }),
  });

export interface SecurityBackup {
  name: string;
  database: string;
  phase: string;
  method: string;
  started_at: string | null;
  stopped_at: string | null;
  error: string | null;
  manual: boolean;
  backup_id: string | null;
  restorable: boolean;
}

export interface SecurityDatabase {
  name: string;
  phase: string;
  healthy: boolean;
  instances: number;
  ready_instances: number;
  backups_enabled: boolean;
  restored_from: string | null;
  restored_backup: string | null;
  restored_to: string | null;
}

export const getSecurityDatabases = (project: string, app: string) =>
  request<SecurityDatabase[]>(`/security/databases?${securityQuery({ project, app })}`);

export const requestSecurityRestore = (
  payload: { project: string; app: string; backup: string; target_time?: string },
  dryRun: boolean,
) =>
  request<{ message: string; diff?: string; commit?: string }>(
    `/security/restores${dryRun ? "?dry_run=true" : ""}`,
    { method: "POST", body: JSON.stringify(payload) },
  );

export const requestSecurityRestoreLatest = (project: string, app: string) =>
  request<{ message: string; commit?: string }>("/security/restores/latest", {
    method: "POST",
    body: JSON.stringify({ project, app }),
  });

export const getSecurityBackups = (project: string, app: string) =>
  request<SecurityBackup[]>(`/security/backups?${securityQuery({ project, app })}`);

export interface SecurityWebhook {
  configured: boolean;
  hint: string | null;
}

export interface SecurityAlertTargets {
  project: SecurityWebhook;
  app: SecurityWebhook | null;
  platform: SecurityWebhook;
  effective: "app" | "project" | "platform" | null;
}

export const getSecurityAlertTargets = (project: string, app: string | null) =>
  request<SecurityAlertTargets>(
    `/security/alerts?${securityQuery(app ? { project, app } : { project })}`,
  );

export const setSecurityAlertTarget = (
  project: string,
  app: string | null,
  webhookUrl: string | null,
) =>
  request<SecurityAlertTargets>("/security/alerts", {
    method: "PUT",
    body: JSON.stringify({ project, app, webhook_url: webhookUrl }),
  });

export const testSecurityAlertTarget = (project: string, app: string | null) =>
  request<void>("/security/alerts/test", {
    method: "POST",
    body: JSON.stringify({ project, app }),
  });

// ── Activity tab ──────────────────────────────────────────────────────────────

function activityQuery(
  project: string | null,
  f: import("@/types").ActivityFilters,
) {
  const params = new URLSearchParams(project ? { project } : {});
  if (f.source) params.set("source", f.source);
  if (f.actor) params.set("actor", f.actor);
  if (f.action) params.set("action", f.action);
  if (f.app) params.set("app", f.app);
  if (f.include_reads) params.set("include_reads", "true");
  if (f.notable_only) params.set("notable_only", "true");
  // The cursor keeps the server's own timestamp: a Date would cut it to ms and lose ties.
  params.set("until", f.until ?? new Date().toISOString());
  if (f.before_id) params.set("before_id", f.before_id);
  const since = new Date(Date.now() - (f.days ?? 7) * 86_400_000);
  params.set("since", since.toISOString());
  return params.toString();
}

export const getActivity = (
  project: string | null,
  filters: import("@/types").ActivityFilters,
  limit = 100,
) =>
  request<import("@/types").ActivityFeed>(
    `/activity?${activityQuery(project, filters)}&limit=${limit}`,
  );

export const getActivitySummary = (project: string | null, days = 7) =>
  request<import("@/types").ActivitySummary>(
    `/activity/summary?${new URLSearchParams({
      ...(project ? { project } : {}),
      days: String(days),
    })}`,
  );

export const getDeniedFlows = (project: string, days = 1) =>
  request<import("@/types").DeniedFlow[]>(
    `/activity/network?${new URLSearchParams({ project, days: String(days) })}`,
  );

export const getPlatformStatus = () =>
  request<import("@/types").PlatformStatus>("/activity/platform");

export async function downloadActivity(
  project: string | null,
  filters: import("@/types").ActivityFilters,
  format: "csv" | "json",
) {
  const token = await getAccessToken();
  const res = await fetch(
    // The export covers the whole filter, never the current page.
    `${BASE}/activity/export?${activityQuery(project, { ...filters, until: null, before_id: null })}&format=${format}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: "include",
    },
  );
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `activity-${project ?? "platform"}.${format}`;
  link.click();
  URL.revokeObjectURL(url);
}

// Periodic access review (infra and security auditors, owners for /mine)
export const getAccessReviews = () =>
  request<import("@/types/accessReview").AccessReviewOverview>(
    "/access-reviews",
  );

export const getAccessReview = (id: number) =>
  request<import("@/types/accessReview").AccessReviewDetail>(
    `/access-reviews/campaigns/${id}`,
  );

export const startAccessReview = (deadlineDays?: number) =>
  request<import("@/types/accessReview").AccessReviewCampaign>(
    "/access-reviews/campaigns",
    {
      method: "POST",
      body: JSON.stringify(
        deadlineDays ? { deadline_days: deadlineDays } : {},
      ),
    },
  );

export const closeAccessReview = (id: number) =>
  request<import("@/types/accessReview").AccessReviewCampaign>(
    `/access-reviews/campaigns/${id}/close`,
    { method: "POST" },
  );

export const getMyAccessReview = (project: string) =>
  request<import("@/types/accessReview").MyAccessReview>(
    `/access-reviews/mine?project=${encodeURIComponent(project)}`,
  );

export const decideAccessReview = (
  itemId: number,
  body: {
    decision: import("@/types/accessReview").ReviewDecision;
    role?: string;
    note?: string;
  },
) =>
  request<import("@/types/accessReview").AccessReviewItem>(
    `/access-reviews/items/${itemId}/decision`,
    { method: "POST", body: JSON.stringify(body) },
  );

export const markReviewTaskDone = (itemId: number) =>
  request<import("@/types/accessReview").AccessReviewItem>(
    `/access-reviews/items/${itemId}/task-done`,
    { method: "POST" },
  );

export const enableInactiveAccount = (userId: string) =>
  request<import("@/types/accessReview").InactiveAccount>(
    `/access-reviews/accounts/${encodeURIComponent(userId)}/enable`,
    { method: "POST" },
  );

export async function downloadAccessReview(
  id: number,
  format: "csv" | "json",
) {
  const token = await getAccessToken();
  const res = await fetch(
    `${BASE}/access-reviews/campaigns/${id}/export?format=${format}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: "include",
    },
  );
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `access-review-${id}.${format}`;
  link.click();
  URL.revokeObjectURL(url);
}

export const getProjectLogs = (
  project: string,
  f: import("@/types").LogFilters,
) => {
  const params = new URLSearchParams({ project });
  for (const key of [
    "namespace",
    "pod",
    "container",
    "search",
    "level",
    "since",
    "until",
  ] as const) {
    const value = f[key];
    if (value) params.set(key, value);
  }
  params.set("limit", String(f.limit ?? 500));
  return request<import("@/types").LogLine[]>(`/activity/logs?${params}`);
};

export const getLogTargets = (project: string) =>
  request<import("@/types").LogTargets>(
    `/activity/logs/targets?${new URLSearchParams({ project })}`,
  );

export const getLogVolume = (project: string, hours: number, namespace?: string) =>
  request<import("@/types").LogVolume>(
    `/activity/logs/volume?${new URLSearchParams({
      project,
      hours: String(hours),
      ...(namespace ? { namespace } : {}),
    })}`,
  );

// ── Alerts tab ────────────────────────────────────────────────────────────────

function alertingQuery(project: string, app?: string | null) {
  return new URLSearchParams({ project, ...(app ? { app } : {}) }).toString();
}

export const getAlertCatalog = (project: string, app?: string | null) =>
  request<import("@/types").AlertCatalog>(`/alerting?${alertingQuery(project, app)}`);

export const getProjectLinks = (project: string) =>
  request<import("@/types").ProjectLink[]>(
    `/projects/${encodeURIComponent(project)}/links`,
  );

export const getDeploymentLinks = (id: number) =>
  request<import("@/types").ProjectLink[]>(`/deployments/${id}/links`);

export const updateCatalogAlert = (
  project: string,
  app: string | null | undefined,
  alertId: string,
  enabled: boolean,
  params: Record<string, number>,
) =>
  request<import("@/types").CatalogAlert>(
    `/alerting/${alertId}?${alertingQuery(project, app)}`,
    { method: "PUT", body: JSON.stringify({ enabled, params }) },
  );

// ── Environments tab ──────────────────────────────────────────────────────────

export const getEnvironments = (deploymentId: number) =>
  request<import("@/types").EnvironmentsView>(`/deployments/${deploymentId}/environments`);

export const getEnvironmentsDiff = (deploymentId: number) =>
  request<import("@/types").EnvDiff>(`/deployments/${deploymentId}/environments/diff`);

export const enableStaging = (deploymentId: number, offhours: import("@/types").StagingOffhours) =>
  request<import("@/types").StagingStatus>(`/deployments/${deploymentId}/environments/staging`, {
    method: "POST",
    body: JSON.stringify({ offhours }),
  });

export const disableStaging = (deploymentId: number) =>
  request<import("@/types").StagingStatus>(`/deployments/${deploymentId}/environments/staging`, {
    method: "DELETE",
  });

export const getStagingOffhours = (deploymentId: number) =>
  request<import("@/types").StagingOffhours>(
    `/deployments/${deploymentId}/environments/staging/offhours`,
  );

export const updateStagingOffhours = (
  deploymentId: number,
  offhours: import("@/types").StagingOffhours,
) =>
  request<{ commit: string }>(`/deployments/${deploymentId}/environments/staging/offhours`, {
    method: "PUT",
    body: JSON.stringify(offhours),
  });

export const wakeStaging = (deploymentId: number) =>
  request<{ woken: number }>(`/deployments/${deploymentId}/environments/staging/wake`, {
    method: "POST",
  });

export const updatePromotionPolicy = (
  deploymentId: number,
  policy: import("@/types").PromotionPolicy,
) =>
  request<import("@/types").PromotionPolicy>(`/deployments/${deploymentId}/promotion-policy`, {
    method: "PUT",
    body: JSON.stringify(policy),
  });

export const listRuns = (deploymentId: number, environment: import("@/types").EnvironmentName) =>
  request<import("@/types").VerificationRun[]>(
    `/deployments/${deploymentId}/environments/${environment}/runs`,
  );

export const startRun = (
  deploymentId: number,
  environment: import("@/types").EnvironmentName,
  suite: string,
) =>
  request<import("@/types").VerificationRun>(
    `/deployments/${deploymentId}/environments/${environment}/runs`,
    { method: "POST", body: JSON.stringify({ suite }) },
  );

export const cancelRun = (deploymentId: number, runId: number) =>
  request<import("@/types").VerificationRun>(`/deployments/${deploymentId}/runs/${runId}/cancel`, {
    method: "POST",
  });

export const listPromotions = (deploymentId: number) =>
  request<import("@/types").Promotion[]>(`/deployments/${deploymentId}/promotions`);

export const startPromotion = (
  deploymentId: number,
  body: { emergency?: boolean; reason?: string | null; rollbackTo?: number | null },
) =>
  request<import("@/types").Promotion>(`/deployments/${deploymentId}/promotions`, {
    method: "POST",
    body: JSON.stringify(body),
  });

export const approvePromotion = (deploymentId: number, promotionId: number) =>
  request<import("@/types").Promotion>(
    `/deployments/${deploymentId}/promotions/${promotionId}/approve`,
    { method: "POST" },
  );

export const acceptPromotionStep = (deploymentId: number, promotionId: number, index: number) =>
  request<import("@/types").Promotion>(
    `/deployments/${deploymentId}/promotions/${promotionId}/steps/${index}/accept`,
    { method: "POST" },
  );

export const cancelPromotion = (deploymentId: number, promotionId: number) =>
  request<import("@/types").Promotion>(
    `/deployments/${deploymentId}/promotions/${promotionId}/cancel`,
    { method: "POST" },
  );

// ── Release tab ───────────────────────────────────────────────────────────────

export const getRelease = (deploymentId: number) =>
  request<import("@/types").ReleaseView>(`/deployments/${deploymentId}/release`);

export const getReleaseHistory = (
  deploymentId: number,
  filters: { environment?: string; component?: string; version?: string } = {},
) => {
  const qs = new URLSearchParams(
    Object.entries(filters).filter((entry): entry is [string, string] => !!entry[1]),
  ).toString();
  return request<import("@/types").ReleaseEvent[]>(
    `/deployments/${deploymentId}/releases${qs ? `?${qs}` : ""}`,
  );
};

export const promoteRelease = (
  deploymentId: number,
  mode: "next" | "full",
  reason: string | null,
) =>
  request<import("@/types").ReleaseView>(
    `/deployments/${deploymentId}/release/promote`,
    { method: "POST", body: JSON.stringify({ mode, reason }) },
  );

export const skipReleaseStep = (deploymentId: number, reason: string) =>
  request<import("@/types").ReleaseView>(
    `/deployments/${deploymentId}/release/skip`,
    { method: "POST", body: JSON.stringify({ reason }) },
  );

export const abortRelease = (deploymentId: number, reason: string | null) =>
  request<import("@/types").ReleaseView>(
    `/deployments/${deploymentId}/release/abort`,
    { method: "POST", body: JSON.stringify({ reason }) },
  );

export const getReleaseChoices = (deploymentId: number) =>
  request<import("@/types").ReleaseChoices>(
    `/deployments/${deploymentId}/release/choices`,
  );

export const createReleaseTag = (deploymentId: number, tag: string, sha: string) =>
  request<import("@/types").ReleaseTagCreated>(
    `/deployments/${deploymentId}/release/tags`,
    { method: "POST", body: JSON.stringify({ tag, sha }) },
  );

export const getReleaseSettings = (deploymentId: number) =>
  request<import("@/types").ReleaseSettingsRead>(
    `/deployments/${deploymentId}/release/settings`,
  );

export const updateReleaseSettings = (
  deploymentId: number,
  settings: import("@/types").ReleaseSettings,
  migrationsCommand: string[] | null = null,
) =>
  request<import("@/types").ReleaseSettingsSaved>(
    `/deployments/${deploymentId}/release/settings`,
    { method: "PUT", body: JSON.stringify({ ...settings, migrationsCommand }) },
  );

export const startTraffic = (deploymentId: number, rps: number, minutes: number) =>
  request<import("@/types").TrafficFrame>(`/deployments/${deploymentId}/release/traffic`, {
    method: "POST",
    body: JSON.stringify({ rps, minutes }),
  });

export const stopTraffic = (deploymentId: number) =>
  request<{ stopped: boolean }>(`/deployments/${deploymentId}/release/traffic`, {
    method: "DELETE",
  });

/** Read the demo traffic stream until the run ends or `signal` aborts. */
export async function streamTraffic(
  deploymentId: number,
  onFrame: (frame: import("@/types").TrafficFrame) => void,
  signal: AbortSignal,
): Promise<void> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}/deployments/${deploymentId}/release/traffic/stream`, {
    headers: {
      Accept: "text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    credentials: "include",
    cache: "no-store",
    signal,
  });
  if (!res.ok || !res.body) {
    throw new ApiError(res.status, res.ok ? "empty stream" : await res.text());
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value.replace(/\r\n?/g, "\n");
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const data = buffer
        .slice(0, boundary)
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      buffer = buffer.slice(boundary + 2);
      if (data) onFrame(JSON.parse(data));
      boundary = buffer.indexOf("\n\n");
    }
  }
}

/**
 * Read the release SSE stream until it ends or `signal` aborts.
 *
 * Uses fetch rather than EventSource: the backend authenticates with a Bearer
 * header, which EventSource cannot send. Resolves when the server closes the
 * stream; rejects on a non-2xx answer or a network error.
 */
export async function streamRelease(
  deploymentId: number,
  onView: (view: import("@/types").ReleaseView) => void,
  signal: AbortSignal,
): Promise<void> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}/deployments/${deploymentId}/release/stream`, {
    headers: {
      Accept: "text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    credentials: "include",
    cache: "no-store",
    signal,
  });
  if (!res.ok || !res.body) {
    throw new ApiError(res.status, res.ok ? "empty stream" : await res.text());
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value.replace(/\r\n?/g, "\n");
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) onView(JSON.parse(data));
      boundary = buffer.indexOf("\n\n");
    }
  }
}

// AI assistants (MCP)

export const getAgentAuthRequest = (requestId: string) =>
  request<import("@/types").AgentAuthRequest>(
    `/agents/requests/${encodeURIComponent(requestId)}`,
  );

export const approveAgentAuthRequest = (requestId: string, scopes: string[]) =>
  request<{ redirect_url: string }>(
    `/agents/requests/${encodeURIComponent(requestId)}/approve`,
    { method: "POST", body: JSON.stringify({ scopes }) },
  );

export const denyAgentAuthRequest = (requestId: string) =>
  request<{ redirect_url: string }>(
    `/agents/requests/${encodeURIComponent(requestId)}/deny`,
    { method: "POST" },
  );

export const getAgentGrants = () =>
  request<import("@/types").AgentGrant[]>("/agents/grants");

export const revokeAgentGrant = (grantId: number) =>
  request<void>(`/agents/grants/${grantId}`, { method: "DELETE" });

export const getAgentSummary = () =>
  request<import("@/types").AgentSummary>("/agents/summary");

export const getAgentConfirmation = (id: string) =>
  request<import("@/types").AgentConfirmation>(
    `/agents/confirmations/${encodeURIComponent(id)}`,
  );

export const decideAgentConfirmation = (
  id: string,
  decision: "approve" | "deny",
) =>
  request<import("@/types").AgentConfirmation>(
    `/agents/confirmations/${encodeURIComponent(id)}/${decision}`,
    { method: "POST" },
  );

export const getProjectAgentConfirmations = (project: string) =>
  request<import("@/types").AgentConfirmation[]>(
    `/agents/confirmations?project=${encodeURIComponent(project)}`,
  );

export const getAgentSettings = (project: string) =>
  request<import("@/types").AgentSettings>(
    `/projects/${encodeURIComponent(project)}/agent-settings`,
  );

export const updateAgentSettings = (
  project: string,
  body: { level?: import("@/types").StakeLevel; autonomous_hours?: number },
) =>
  request<import("@/types").AgentSettings>(
    `/projects/${encodeURIComponent(project)}/agent-settings`,
    { method: "PUT", body: JSON.stringify(body) },
  );


export const getAgentPublicStats = () =>
  request<import("@/types").AgentPublicStats>("/agents/stats");

export const setBuiltinAppIcon = (
  id: number,
  icon: { name: string; color: string },
) =>
  request<AppIconValue>(`/deployments/${id}/icon`, {
    method: "PUT",
    body: JSON.stringify({ kind: "builtin", ...icon }),
  });

export const resetAppIcon = (id: number) =>
  request<void>(`/deployments/${id}/icon`, { method: "DELETE" });

export async function uploadAppIcon(
  id: number,
  file: File,
): Promise<AppIconValue> {
  const form = new FormData();
  form.append("file", file);
  const token = await getAccessToken();
  const res = await fetch(`${BASE}/deployments/${id}/icon`, {
    method: "PUT",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
    body: form,
  });
  if (!res.ok) throw new ApiError(res.status, await res.text());
  markAnswersStale();
  return res.json();
}

export async function fetchAppIconBlob(id: number): Promise<Blob> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}/deployments/${id}/icon`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
  });
  if (!res.ok) throw new ApiError(res.status, await res.text());
  return res.blob();
}

export type NotificationKind =
  | "deployment_succeeded"
  | "deployment_failed"
  | "app_deleted"
  | "alert"
  | "member_added"
  | "approval_request"
  | "access"
  | "access_review"
  | "move";

export interface AppNotification {
  id: number;
  project: string | null;
  app: string | null;
  kind: NotificationKind;
  title_key: string;
  params: Record<string, string | number>;
  link: string | null;
  created_at: string;
  read_at: string | null;
}

export const getNotifications = (
  options: { unread?: boolean; limit?: number; before?: number } = {},
) => {
  const query = new URLSearchParams();
  if (options.unread) query.set("unread", "true");
  if (options.limit) query.set("limit", String(options.limit));
  if (options.before) query.set("before", String(options.before));
  const qs = query.toString();
  return request<AppNotification[]>(`/notifications${qs ? `?${qs}` : ""}`);
};

export const getUnreadNotificationCount = () =>
  request<{ count: number }>("/notifications/unread-count").then(
    (r) => r.count,
  );

export const markNotificationRead = (id: number) =>
  request<AppNotification>(`/notifications/${id}/read`, { method: "POST" });

export const markAllNotificationsRead = () =>
  request<{ updated: number }>("/notifications/read-all", { method: "POST" });

// Just-in-time access (platform admins only)
export const getAccessOverview = () =>
  request<import("@/types").AccessOverview>("/access");

export const requestAccess = (body: {
  elevation: string;
  reason: string;
  duration_minutes: number;
}) =>
  request<import("@/types").AccessRequest>("/access/requests", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const decideAccess = (
  id: number,
  action: "approve" | "deny" | "cancel" | "end",
  reason?: string,
) =>
  request<import("@/types").AccessRequest>(
    `/access/requests/${id}/${action}`,
    {
      method: "POST",
      body: action === "deny" ? JSON.stringify({ reason: reason ?? "" }) : undefined,
    },
  );

export const getPlatformRoles = () =>
  request<import("@/types").PlatformRole[]>("/platform-roles");

const platformMemberPath = (group: string, username: string) =>
  `/platform-roles/${encodeURIComponent(group)}/members/${encodeURIComponent(username)}`;

export const addPlatformRoleMember = (group: string, username: string) =>
  request<void>(platformMemberPath(group, username), { method: "PUT" });

export const removePlatformRoleMember = (group: string, username: string) =>
  request<void>(platformMemberPath(group, username), { method: "DELETE" });

// Topology (CNP-242)
const projectPath = (project: string) =>
  `/projects/${encodeURIComponent(project)}`;

export const getTopology = (project: string, fresh = false) =>
  request<import("@/types").Topology>(
    `${projectPath(project)}/topology${fresh ? "?fresh=true" : ""}`,
  );

export const linkApps = (
  project: string,
  link: { from: string; to: string; port: number; alias?: string | null },
) =>
  request<{ from: string; app: string; port: number; alias: string }>(
    `${projectPath(project)}/topology/links`,
    { method: "POST", body: JSON.stringify(link) },
  );

export const unlinkApps = (
  project: string,
  link: { from: string; to: string; alias?: string | null },
) => {
  const query = new URLSearchParams({ from: link.from, to: link.to });
  if (link.alias) query.set("alias", link.alias);
  return request<{ commit: string }>(
    `${projectPath(project)}/topology/links?${query}`,
    { method: "DELETE" },
  );
};

// Repository import (CNP-241)
/** The caller's importable repositories, before any project exists. */
export const getMyImportableRepos = () =>
  request<{ repositories: import("@/types").ImportableRepo[] }>(
    "/account/github/repos",
  ).then((r) => r.repositories);

export const getImportableRepos = (project: string) =>
  request<{ repositories: import("@/types").ImportableRepo[] }>(
    `${projectPath(project)}/import/repos`,
  ).then((r) => r.repositories);

export const startImport = (
  project: string,
  repo_full_name: string,
  branch: string | null,
  source_mode: import("@/types").ImportSourceMode = "in_place",
) =>
  request<{ run: import("@/types").ImportRun }>(
    `${projectPath(project)}/imports`,
    { method: "POST", body: JSON.stringify({ repo_full_name, branch, source_mode }) },
  ).then((r) => r.run);

export const pullImportOrigin = (project: string, sourceId: string) =>
  request<{ run: import("@/types").ImportRun }>(
    `${projectPath(project)}/imports/${encodeURIComponent(sourceId)}/pull-origin`,
    { method: "POST" },
  ).then((r) => r.run);

export const getImportTasks = (deploymentId: number, maxAgeMs = 30_000) =>
  cachedGet<import("@/types").ImportTasks>(
    `/deployments/${deploymentId}/import-tasks`,
    maxAgeMs,
  );

export const getImports = (project: string) =>
  request<{ imports: import("@/types").ImportSourceView[] }>(
    `${projectPath(project)}/imports`,
  ).then((r) => r.imports);

export const getImportRun = (project: string, runId: string) =>
  request<import("@/types").ImportRunDetail>(
    `${projectPath(project)}/imports/runs/${encodeURIComponent(runId)}`,
  );

export const applyImport = (
  project: string,
  sourceId: string,
  runId: string,
  edits: import("@/types").ImportPlanEdits,
  draft?: string | null,
) =>
  request<{ run: import("@/types").ImportRun }>(
    `${projectPath(project)}/imports/${encodeURIComponent(sourceId)}/apply` +
      `?run_id=${encodeURIComponent(runId)}` +
      (draft ? `&draft=${encodeURIComponent(draft)}` : ""),
    { method: "POST", body: JSON.stringify(edits) },
  ).then((r) => r.run);

export const updateImportSettings = (
  project: string,
  sourceId: string,
  settings: { auto_rebuild: boolean },
) =>
  request<import("@/types").ImportSourceView>(
    `${projectPath(project)}/imports/${encodeURIComponent(sourceId)}/settings`,
    { method: "PUT", body: JSON.stringify(settings) },
  );

export const rebuildImport = (project: string, sourceId: string) =>
  request<{ run: import("@/types").ImportRun }>(
    `${projectPath(project)}/imports/${encodeURIComponent(sourceId)}/rebuild`,
    { method: "POST" },
  ).then((r) => r.run);

export const openStandardPr = (project: string, sourceId: string) =>
  request<import("@/types").ImportSourceView>(
    `${projectPath(project)}/imports/${encodeURIComponent(sourceId)}/standard-pr`,
    { method: "POST" },
  );

export const estimateImport = (
  project: string,
  runId: string,
  edits: import("@/types").ImportPlanEdits,
) =>
  request<import("@/types").ImportEstimate>(
    `${projectPath(project)}/imports/runs/${encodeURIComponent(runId)}/estimate`,
    { method: "POST", body: JSON.stringify(edits) },
  );

export const getManagedServices = (project: string, app?: string) =>
  request<import("@/types").ManagedServicesView>(
    `${projectPath(project)}/imports/recommendations` +
      (app ? `?app=${encodeURIComponent(app)}` : ""),
  );

const recommendationPath = (project: string, id: string) =>
  `${projectPath(project)}/imports/recommendations/${encodeURIComponent(id)}/dismiss`;

export const dismissRecommendation = (project: string, id: string) =>
  request<void>(recommendationPath(project, id), { method: "POST" });

export const restoreRecommendation = (project: string, id: string) =>
  request<void>(recommendationPath(project, id), { method: "DELETE" });

export const deleteImport = (project: string, sourceId: string) =>
  request<{ message: string }>(
    `${projectPath(project)}/imports/${encodeURIComponent(sourceId)}`,
    { method: "DELETE" },
  );

// Observability of an app (CNP-185 V5). A store not configured yet answers
// 503 {"detail": {"code": "not_available"}}: see isObsNotAvailable.
const obs = (deploymentId: number, path = "") =>
  `/deployments/${deploymentId}/observability${path}`;

export type AppEnv = "prod" | "staging";

/** Prod is the backend default: only staging goes on the wire. */
const envParam = (env?: AppEnv) => (env === "staging" ? env : undefined);

function obsQuery(params: Record<string, string | number | boolean | null | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

export function isObsNotAvailable(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 503) return false;
  try {
    return JSON.parse(err.body)?.detail?.code === "not_available";
  } catch {
    return false;
  }
}

export const getObsCapabilities = (deploymentId: number) =>
  request<import("@/types/observability").ObsCapabilities>(obs(deploymentId));

export const getObsSlo = (deploymentId: number, range: string) =>
  request<import("@/types/observability").SloStatus>(
    obs(deploymentId, `/slo${obsQuery({ range })}`),
  );

export type SummaryRange = "1h" | "6h" | "24h" | "7d";
export type AppSummaryKind = "web" | "datastore" | "worker";
export type AppHealthStatus = "healthy" | "degraded" | "down" | "unknown";
type Series = (number | null)[];

/** Optional fields are absent when their store has no data or no answer. */
export type AppSummary = {
  kind: AppSummaryKind;
  status: AppHealthStatus;
  status_reason?: string;
  tiles: {
    availability_pct?: number;
    requests_total?: number;
    errors_5xx?: number;
    error_pct?: number;
    p50_ms?: number;
    p95_ms?: number;
    restarts: number;
    cpu_ratio?: number;
    mem_ratio?: number;
    cpu_cores?: number;
    cpu_request_cores?: number;
    mem_bytes?: number;
    mem_limit_bytes?: number;
    disk_bytes?: number;
    disk_capacity_bytes?: number;
    last_backup_at?: string;
    replicas_ready: number;
    replicas_desired: number;
  };
  /** t in epoch ms; log_* in lines per minute, empty without a logs store. */
  series: {
    t: number[];
    rps?: Series;
    err_rps?: Series;
    p95_ms?: Series;
    log_info: Series;
    log_warn: Series;
    log_error: Series;
    cpu_cores?: Series;
    mem_bytes?: Series;
  };
  deploys: {
    version: string;
    at: string;
    outcome: "live" | "replaced" | "failed" | "running" | "unknown";
    ready_seconds?: number;
    live_seconds?: number;
    by?: string;
  }[];
  clients: { app: string; verdict: "allowed" | "denied"; flows: number }[];
  denied_flows_24h: number;
  top_errors: { message: string; count: number }[];
  alerts_firing: number;
};

export const getAppSummary = (
  deploymentId: number,
  range: SummaryRange = "24h",
  maxAgeMs = 0,
  env: AppEnv = "prod",
) =>
  cachedGet<AppSummary>(
    `/deployments/${deploymentId}/summary${obsQuery({ range, env: envParam(env) })}`,
    maxAgeMs,
  );

export type AppHealthRow = {
  id: number;
  name: string;
  kind: AppSummaryKind;
  status: AppHealthStatus;
  status_reason?: string;
  rps?: number;
  error_pct?: number;
  p95_ms?: number;
  cpu_ratio?: number;
  mem_ratio?: number;
  disk_ratio?: number;
  /** 24 points: requests/s for web apps, CPU cores for the others. */
  spark: Series;
  last_deploy?: { version: string; at: string };
};

/** Apps sorted down, degraded, unknown, healthy, then by name. */
export type ProjectAppsHealth = {
  apps: AppHealthRow[];
};

export const getProjectAppsHealth = (
  project: string,
  range: SummaryRange = "24h",
  maxAgeMs = 0,
) =>
  cachedGet<ProjectAppsHealth>(
    `/projects/${encodeURIComponent(project)}/apps-health${obsQuery({ range })}`,
    maxAgeMs,
  );

export const getObsDora = (deploymentId: number, days = 30, env: AppEnv = "prod") =>
  request<import("@/types/observability").Dora>(
    obs(deploymentId, `/dora${obsQuery({ days, env: envParam(env) })}`),
  );

export const getObsTopErrors = (deploymentId: number, range: string, limit = 5, env: AppEnv = "prod") =>
  request<import("@/types/observability").ErrorPattern[]>(
    obs(deploymentId, `/logs/top-errors${obsQuery({ range, limit, env: envParam(env) })}`),
  );

export const searchObsLogs = (
  deploymentId: number,
  params: { range: string; level?: string; q?: string; trace_id?: string; limit?: number; env?: AppEnv },
) =>
  request<import("@/types/observability").ObsLogLine[]>(
    obs(deploymentId, `/logs${obsQuery({ ...params, env: envParam(params.env) })}`),
  );

export const listObsTraces = (
  deploymentId: number,
  params: { range: string; errors_only?: boolean; min_duration_ms?: number; limit?: number },
) =>
  request<import("@/types/observability").TraceSummary[]>(
    obs(deploymentId, `/traces${obsQuery(params)}`),
  );

export const getObsTrace = (deploymentId: number, traceId: string) =>
  request<import("@/types/observability").TraceDetail>(
    obs(deploymentId, `/traces/${encodeURIComponent(traceId)}`),
  );

export const getObsAlerts = (deploymentId: number) =>
  request<import("@/types/observability").AppAlerts>(obs(deploymentId, "/alerts"));

export const getObsCosts = (deploymentId: number) =>
  request<import("@/types/observability").AppCosts>(obs(deploymentId, "/costs"));

export const updateSloTargets = (body: {
  project: string;
  app: string;
  availability: number;
  latency: number;
}) =>
  request<import("@/types/observability").SloSettings>("/observability/slo", {
    method: "PUT",
    body: JSON.stringify(body),
  });

export const createSilence = (body: {
  project: string;
  matchers: Record<string, string>;
  hours: number;
  comment: string;
}) =>
  request<{ id: string }>("/observability/silences", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const expireSilence = (project: string, id: string) =>
  request<void>(
    `/observability/silences/${encodeURIComponent(id)}${obsQuery({ project })}`,
    { method: "DELETE" },
  );

export const getSloTargets = (project: string, app: string) =>
  request<import("@/types/observability").SloSettings>(
    `/observability/slo${obsQuery({ project, app })}`,
  );

export interface ProjectExport {
  id: string;
  project: string;
  status: string;
  requested_by: string;
  created_at: string;
  finished_at: string | null;
  expires_at: string | null;
  size: number | null;
  sha256: string | null;
  problems: Record<string, string>[];
}

export const listProjectExports = (project: string) =>
  request<ProjectExport[]>(`/projects/${encodeURIComponent(project)}/exports`);

export const requestProjectExport = (project: string) =>
  request<ProjectExport>(`/projects/${encodeURIComponent(project)}/export`, {
    method: "POST",
  });

export const projectExportLink = (project: string, exportId: string) =>
  request<{ url: string; expires_in: number; sha256: string }>(
    `/projects/${encodeURIComponent(project)}/exports/${encodeURIComponent(exportId)}/link`,
    { method: "POST" },
  );

export type MoveStep = {
  name: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  detail: string | null;
  /** Skipped now, runs when the source cloud is back. */
  deferred?: boolean;
  started_at: string | null;
  finished_at: string | null;
};

export type ProjectMove = {
  id: number;
  source: string;
  target: string;
  status: "running" | "failed" | "cancelling" | "done" | "cancelled";
  steps: MoveStep[];
  detail: string | null;
  actor: string;
  created_at: string;
  finished_at: string | null;
  /** Start response only: the target may be short of room (estimated need). */
  warning?: string | null;
};

export const getCurrentMove = (project: string) =>
  request<ProjectMove | null>(`/projects/${project}/moves/current`);

/** Apps whose data would start empty on the other cloud. */
export const getMoveDataLoss = (project: string) =>
  request<string[]>(`/projects/${project}/moves/data-loss`);

/** Per prod database: newest archived WAL on the on-prem bucket . */
export type LastWal = {
  database: string;
  last_wal_at: string | null;
  reason: string | null;
};

export const getLastWal = (project: string) =>
  request<LastWal[]>(`/projects/${project}/moves/last-wal`);

/** Target room against the project's need; `basis` says where the need comes from when the source cannot be read live. */
export type MoveCapacity = {
  target: string;
  need_cpu: number;
  need_memory_bytes: number;
  free_cpu: number | null;
  free_memory_bytes: number | null;
  basis: "live" | "cache" | "estimate";
  /** ISO time of the oldest cached measure; null unless basis is "cache". */
  measured_at: string | null;
  estimated: boolean;
  fits: boolean;
};

export const getMoveCapacity = (project: string, target: "onprem" | "public") =>
  request<MoveCapacity>(`/projects/${project}/moves/capacity?target=${target}`);

export const startMove = (
  project: string,
  confirm_data_loss: boolean,
  target: "onprem" | "public",
) =>
  request<ProjectMove>(`/projects/${project}/move`, {
    method: "POST",
    body: JSON.stringify({ confirm_data_loss, target }),
  });

export const moveAction = (
  project: string,
  id: number,
  action: "retry" | "cancel",
) =>
  request<ProjectMove>(`/projects/${project}/moves/${id}/${action}`, {
    method: "POST",
  });

// Platform issue reports sent by assistants (platform admins only)
export const getIssueReports = (status?: import("@/types/issueReport").IssueReportStatus) =>
  request<import("@/types/issueReport").IssueReport[]>(
    status ? `/issue-reports?status=${status}` : "/issue-reports",
  );

export const setIssueReportStatus = (
  id: number,
  status: import("@/types/issueReport").IssueReportStatus,
) =>
  request<import("@/types/issueReport").IssueReport>(`/issue-reports/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });

// Placement views (platform admins only)
export type PlacementPod = {
  name: string;
  namespace: string;
  status: string;
  kind: "web" | "api" | "db" | "job" | "tunnel" | "monitor" | "system";
};

export type ProjectPlacement = {
  current_cloud: "onprem" | "aws" | "gcp";
  clusters: {
    cloud: "onprem" | "aws" | "gcp";
    state: string;
    console_url: string;
    nodes: { name: string; instance_type: string | null; pods: PlacementPod[] }[];
  }[];
  database: {
    name: string;
    generation: number | null;
    last_archived_wal: string | null;
    archiving: boolean | null;
  } | null;
  backups: { claim: string; bucket: string | null; uid: string | null }[];
};

export type PlatformPlacement = {
  clusters: {
    cloud: "onprem" | "aws" | "gcp";
    state: string;
    console_url: string;
    nodes: number;
    memory_requested_pct: number | null;
    projects: {
      name: string;
      apps: number;
      moving_to: string | null;
      moving_from: string | null;
    }[];
  }[];
};

export const getProjectPlacement = (project: string) =>
  request<ProjectPlacement>(
    `/projects/${encodeURIComponent(project)}/placement`,
  );

export const getPlatformPlacement = () =>
  request<PlatformPlacement>("/placement");

export type EmergencyMove = {
  id: number;
  project: string;
  source: string;
  target: string;
  step: string | null;
  status: string;
  started_at: string;
  auto: boolean;
};

export type AppFootprint = {
  project: string;
  app: string;
  cloud: string;
  cpu: number;
  memory_bytes: number;
  pods: number;
  measured_at: string;
  /** Live cAdvisor usage on the project's current cloud; absent elsewhere. */
  usage?: { cpu_cores: number; mem_bytes: number } | null;
};

export const getProjectFootprint = (project: string) =>
  request<AppFootprint[]>(`/projects/${encodeURIComponent(project)}/moves/footprint`);

export type Emergency = {
  clusters: { cloud: string; state: string }[];
  projects: {
    name: string;
    cloud: string;
    cloud_state: string;
    apps: string[];
    favorite_apps: string[];
    footprint: AppFootprint[];
    protected: boolean;
    favorite: boolean;
  }[];
  moves: EmergencyMove[];
};

export const getEmergency = () => request<Emergency>("/emergency");

// AI landing zone: model access, hosted agents

const agentPath = (project: string, agent: string) =>
  `${projectPath(project)}/agents/${encodeURIComponent(agent)}`;

export const getProjectAi = (project: string) =>
  request<import("@/types/ai").ProjectAi>(`${projectPath(project)}/ai`);

export const putProjectAi = (
  project: string,
  body: { enabled: boolean; models: string[]; web_search: boolean; daily_token_budget: number },
) =>
  request<import("@/types/ai").ProjectAi>(`${projectPath(project)}/ai`, {
    method: "PUT",
    body: JSON.stringify(body),
  });

export const grantAppAi = (
  project: string,
  app: string,
  body: { enabled: boolean; daily_token_budget: number },
) =>
  request<{
    client_id: string;
    gateway_url: string;
    secret_ref: string;
    pull_request: import("@/types/ai").PullRequestRef | null;
  }>(`${projectPath(project)}/ai/apps/${encodeURIComponent(app)}`, {
    method: "POST",
    body: JSON.stringify(body),
  });

export interface AiReconcileReport {
  project: string;
  changed: boolean;
  items: { kind: "agent" | "app"; name: string; client_id: string; changes: string[]; error: string | null }[];
  orphans: string[];
  deleted: string[];
  errors: number;
}

export const reconcileProjectAi = (project: string) =>
  request<AiReconcileReport>(`${projectPath(project)}/ai/reconcile`, {
    method: "POST",
    body: JSON.stringify({ prune: false }),
  });

export const getProjectAiUsage = (project: string, period: "1d" | "7d" | "30d" = "1d") =>
  request<import("@/types/ai").AiUsage>(`${projectPath(project)}/ai/usage?period=${period}`);

export const getProjectAiTools = (project: string) =>
  request<import("@/types/ai").Items<import("@/types/ai").AiTool>>(`${projectPath(project)}/ai/tools`).then(
    (answer) => answer.items,
  );

export const getAiBackends = () =>
  request<import("@/types/ai").Items<import("@/types/ai").AiBackend>>("/ai/backends");

export const getAiBudget = () => request<import("@/types/ai").AiGlobalBudget>("/ai/budget");

export const getAgentTemplates = () =>
  request<import("@/types/ai").Items<import("@/types/ai").AgentTemplate>>("/ai/templates").then(
    (answer) => answer.items,
  );

export const draftAgent = (project: string, prompt: string) =>
  request<import("@/types/ai").AgentDraft>("/ai/draft-agent", {
    method: "POST",
    body: JSON.stringify({ project, prompt }),
  });

export const getProjectAgents = (project: string) =>
  request<import("@/types/ai").Items<import("@/types/ai").Agent>>(`${projectPath(project)}/agents`).then(
    (answer) => answer.items,
  );

export const getAdminAgents = () =>
  request<import("@/types/ai").Items<import("@/types/ai").Agent>>("/admin/agents").then((answer) => answer.items);

export const getAdminMcpServers = () =>
  request<import("@/types/ai").Items<import("@/types/ai").AdminMcpServer>>("/admin/mcp-servers").then(
    (answer) => answer.items,
  );

export const createAgent = (project: string, body: import("@/types/ai").CreateAgentRequest) =>
  request<import("@/types/ai").CreateAgentResult>(`${projectPath(project)}/agents`, {
    method: "POST",
    body: JSON.stringify(body),
  });

export const getAgent = (project: string, agent: string) =>
  request<import("@/types/ai").AgentDetail>(agentPath(project, agent));

export const suspendAgent = (project: string, agent: string) =>
  request<import("@/types/ai").Agent>(`${agentPath(project, agent)}/suspend`, { method: "POST" });

export const resumeAgent = (project: string, agent: string) =>
  request<import("@/types/ai").Agent>(`${agentPath(project, agent)}/resume`, { method: "POST" });

export const getAgentUsage = (project: string, agent: string, period: "1d" | "7d" | "30d" = "1d") =>
  request<import("@/types/ai").AgentUsage>(`${agentPath(project, agent)}/usage?period=${period}`);

export const getAgentTraces = (project: string, agent: string) =>
  request<import("@/types/ai").AgentTraces>(`${agentPath(project, agent)}/traces?limit=20`);

/**
 * An artifact the agent produced, as an object URL: the backend serves it
 * behind the Bearer header, which an <img src> cannot send.
 */
export async function fetchAgentArtifact(url: string, signal: AbortSignal): Promise<string> {
  if (/^(data|blob):/.test(url)) return url;
  const token = await getAccessToken();
  const absolute = /^https?:/.test(url) ? url : `${BASE.replace(/\/api\/?$/, "")}${url}`;
  const res = await fetch(absolute, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
    signal,
  });
  if (!res.ok) throw new ApiError(res.status, await res.text());
  return URL.createObjectURL(await res.blob());
}

/**
 * Run one test turn and hand each SSE frame to `onEvent` until the server
 * closes the stream or `signal` aborts. fetch, not EventSource: the request is
 * a POST with a Bearer header. The frame's `event:` line names its type.
 */
export async function streamAgentTest(
  project: string,
  agent: string,
  body: { message: string; history: { role: "user" | "assistant"; content: string }[] },
  onEvent: (event: import("@/types/ai").AgentTestEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}${agentPath(project, agent)}/test`, {
    method: "POST",
    headers: {
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    credentials: "include",
    cache: "no-store",
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new ApiError(
      res.status,
      res.ok ? "empty stream" : errorBody(res.status, res.headers.get("content-type"), await res.text()),
    );
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value.replace(/\r\n?/g, "\n");
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const lines = buffer.slice(0, boundary).split("\n");
      buffer = buffer.slice(boundary + 2);
      const type = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) {
        const payload = JSON.parse(data);
        onEvent({ ...payload, type: type ?? payload.type });
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
}
