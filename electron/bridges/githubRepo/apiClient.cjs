"use strict";

/**
 * GitHub REST API v3 client for Clowder GitHub Private Repo Sync.
 *
 * Aligned with `types/global/netcatty-bridge-github-repo.d.ts` and `domain/githubRepoContract.ts`.
 * - Always creates repositories with `private: true`.
 * - Enforces strict owner/repo/path/ref validation to block traversal and URL injection.
 * - Maps GitHub HTTP status codes cleanly:
 *     - 409 (or missing SHA 422 on file write) -> `conflict`
 *     - 403 viewer write on putFile/deleteFile -> `read_only_forbidden`
 *     - 429 or 403 with X-RateLimit-Remaining: 0 / Retry-After -> `rate_limited`
 *     - 401 -> `auth_expired` (or `not_authenticated` when no token stored)
 * - Tracks rate-limit headers (X-RateLimit-Limit / Remaining / Reset / Retry-After).
 * - Never follows redirects so the Bearer token cannot leak to another host.
 */

const nodeCrypto = require("node:crypto");

const DEFAULT_API_BASE_URL = "https://api.github.com";
const PERSONAL_REPO_NAME = "clowder-personal-vault";
const PERSONAL_REPO_DESCRIPTION = "Clowder encrypted personal vault";
const GITHUB_API_VERSION = "2022-11-28";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 500;
const SNAPSHOT_CONCURRENCY = 6;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
const SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const VALID_ROLES = new Set(["admin", "write", "read"]);

const ROLE_TO_GITHUB_PERMISSION = {
  admin: "admin",
  write: "push",
  read: "pull",
};

const ROLE_TO_CLOWDER_ROLE = {
  admin: "owner",
  write: "editor",
  read: "viewer",
};

class GitHubApiError extends Error {
  constructor({ status = 0, code, message, retryAfter, rateLimit, documentationUrl }) {
    super(message || code);
    this.name = "GitHubApiError";
    this.status = status;
    this.code = code;
    if (Number.isFinite(retryAfter)) this.retryAfter = retryAfter;
    if (rateLimit) this.rateLimit = rateLimit;
    if (Number.isFinite(rateLimit?.resetAt)) this.rateLimitResetAt = rateLimit.resetAt;
    if (typeof documentationUrl === "string" && documentationUrl) {
      this.documentationUrl = documentationUrl;
    }
  }
}

function normalizeApiBaseUrl(rawUrl) {
  const input = rawUrl || process.env.CLOWDER_GITHUB_API_BASE_URL || DEFAULT_API_BASE_URL;
  if (typeof input !== "string" || !input.trim()) {
    throw new GitHubApiError({ code: "bad_url", message: "invalid GitHub API base URL" });
  }
  let parsed;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new GitHubApiError({ code: "bad_url", message: "invalid GitHub API base URL" });
  }
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (
    (parsed.protocol !== "https:" && !isLoopbackHttp) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new GitHubApiError({ code: "bad_url", message: "GitHub API base URL must be https or loopback http" });
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${trimmedPath}`;
}

function validateSlug(value, fieldName) {
  if (
    typeof value !== "string" ||
    !SLUG_RE.test(value) ||
    value === "." ||
    value === ".." ||
    value.includes("..")
  ) {
    throw new GitHubApiError({ code: "bad_input", message: `invalid ${fieldName}` });
  }
  return value;
}

function validateRef(ref) {
  if (
    typeof ref !== "string" ||
    !ref.trim() ||
    ref.length > 256 ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.includes("..") ||
    ref.includes("\\") ||
    /[\s?#~^:*[\x00-\x1f\x7f]/.test(ref)
  ) {
    throw new GitHubApiError({ code: "bad_input", message: "invalid git ref or branch" });
  }
  return ref;
}

function validateSha(sha, fieldName = "sha") {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) {
    throw new GitHubApiError({ code: "bad_input", message: `invalid ${fieldName}` });
  }
  return sha;
}

function validateRepoPath(filePath) {
  if (
    typeof filePath !== "string" ||
    !filePath ||
    filePath.length > 1024 ||
    filePath.startsWith("/") ||
    filePath.endsWith("/") ||
    filePath.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(filePath)
  ) {
    throw new GitHubApiError({ code: "bad_input", message: "invalid repository file path" });
  }
  const segments = filePath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new GitHubApiError({ code: "bad_input", message: "path traversal is not allowed" });
    }
  }
  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

function encodeRefSegments(ref) {
  return validateRef(ref)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function mapPermissionsToRole(permissions, roleName) {
  if (permissions && typeof permissions === "object") {
    if (permissions.admin === true) return "admin";
    if (permissions.push === true || permissions.maintain === true) return "write";
    if (permissions.pull === true || permissions.triage === true) return "read";
  }
  if (typeof roleName === "string") {
    const r = roleName.toLowerCase();
    if (r === "admin") return "admin";
    if (r === "write" || r === "push" || r === "maintain") return "write";
    if (r === "read" || r === "pull" || r === "triage") return "read";
  }
  return "read";
}

function githubRoleToClowderRole(role) {
  return ROLE_TO_CLOWDER_ROLE[role] || "viewer";
}

function normalizeRepo(raw, fallbackOwner, fallbackRepo) {
  const perms = {
    admin: raw?.permissions?.admin === true,
    ...(typeof raw?.permissions?.maintain === "boolean" ? { maintain: raw.permissions.maintain } : {}),
    push: raw?.permissions?.push === true || raw?.permissions?.maintain === true,
    ...(typeof raw?.permissions?.triage === "boolean" ? { triage: raw.permissions.triage } : {}),
    pull: raw?.permissions?.pull === true || raw?.permissions?.push === true || raw?.permissions?.admin === true,
  };
  const owner = raw?.owner?.login || fallbackOwner || "";
  const repo = raw?.name || fallbackRepo || "";
  const role = mapPermissionsToRole(raw?.permissions, raw?.role_name);
  return {
    id: raw?.id ?? 0,
    owner,
    repo,
    fullName: raw?.full_name || (owner && repo ? `${owner}/${repo}` : ""),
    description: typeof raw?.description === "string" ? raw.description : null,
    private: raw?.private === true,
    defaultBranch: typeof raw?.default_branch === "string" && raw.default_branch ? raw.default_branch : "main",
    htmlUrl: typeof raw?.html_url === "string" ? raw.html_url : "",
    ...(typeof raw?.updated_at === "string" && raw.updated_at ? { updatedAt: raw.updated_at } : {}),
    role,
    clowderRole: githubRoleToClowderRole(role),
    permissions: perms,
  };
}

function parseRetryAfter(headerValue) {
  if (!headerValue) return undefined;
  const trimmed = String(headerValue).trim();
  const asInt = Number.parseInt(trimmed, 10);
  if (Number.isFinite(asInt) && String(asInt) === trimmed && asInt >= 0) return asInt;
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, Math.ceil((parsedDate - Date.now()) / 1000));
  }
  return undefined;
}

function hasNextLink(headers) {
  const link = headers.get("link");
  return typeof link === "string" && /rel="next"/i.test(link);
}

function extractRateLimit(headers) {
  const limitRaw = headers.get("x-ratelimit-limit");
  const remainingRaw = headers.get("x-ratelimit-remaining");
  const resetRaw = headers.get("x-ratelimit-reset");
  const retryAfter = parseRetryAfter(headers.get("retry-after"));

  const limit = limitRaw !== null ? Number.parseInt(limitRaw, 10) : NaN;
  const remaining = remainingRaw !== null ? Number.parseInt(remainingRaw, 10) : NaN;
  const resetSec = resetRaw !== null ? Number.parseInt(resetRaw, 10) : NaN;

  if (!Number.isFinite(limit) && !Number.isFinite(remaining) && !Number.isFinite(resetSec) && retryAfter === undefined) {
    return null;
  }
  return {
    limit: Number.isFinite(limit) ? limit : null,
    remaining: Number.isFinite(remaining) ? remaining : null,
    resetAt: Number.isFinite(resetSec) ? resetSec * 1000 : null,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

function isRateLimitResponse(status, rateLimit, bodyMessage) {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (rateLimit?.remaining === 0) return true;
  if (Number.isFinite(rateLimit?.retryAfter)) return true;
  if (typeof bodyMessage === "string" && /rate limit|secondary rate limit|abuse detection/i.test(bodyMessage)) {
    return true;
  }
  return false;
}

function computeRetryAfterSeconds(rateLimit) {
  if (Number.isFinite(rateLimit?.retryAfter)) return rateLimit.retryAfter;
  if (Number.isFinite(rateLimit?.resetAt)) {
    return Math.max(1, Math.ceil((rateLimit.resetAt - Date.now()) / 1000));
  }
  return 60;
}

function isRepoCollisionError(data) {
  const msg = typeof data?.message === "string" ? data.message : "";
  if (/already exists/i.test(msg)) return true;
  if (Array.isArray(data?.errors)) {
    return data.errors.some(
      (e) =>
        (typeof e?.message === "string" && /already exists/i.test(e.message)) ||
        (e?.field === "name" && e?.code === "custom"),
    );
  }
  return false;
}

function isMissingShaConflict(data) {
  const msg = typeof data?.message === "string" ? data.message : "";
  return /"sha" wasn't supplied|sha.*does not match|sha.*must be/i.test(msg);
}

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeBase64PreferUtf8(contentBase64) {
  const buf = Buffer.from(contentBase64, "base64");
  try {
    return { content: strictUtf8Decoder.decode(buf), encoding: "utf8" };
  } catch {
    return { content: contentBase64, encoding: "base64" };
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function lane() {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const lanes = Array.from({ length: Math.min(concurrency, items.length) }, () => lane());
  await Promise.all(lanes);
  return results;
}

async function readBoundedText(res, maxBytes, controller) {
  const declared = Number.parseInt(res.headers.get("content-length") || "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort();
    throw new GitHubApiError({ status: res.status, code: "bad_response", message: "GitHub API response too large" });
  }
  if (!res.body?.getReader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new GitHubApiError({ status: res.status, code: "bad_response", message: "GitHub API response too large" });
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      controller.abort();
      await reader.cancel().catch(() => {});
      throw new GitHubApiError({ status: res.status, code: "bad_response", message: "GitHub API response too large" });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

function createGitHubApiClient({
  token,
  getToken,
  apiBaseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onUnauthorized,
  onRateLimit,
} = {}) {
  const baseUrl = normalizeApiBaseUrl(apiBaseUrl);
  let lastRateLimit = null;

  async function resolveAccessToken() {
    const t = typeof getToken === "function" ? await getToken() : token;
    if (typeof t !== "string" || !t.trim()) {
      throw new GitHubApiError({ status: 401, code: "not_authenticated", message: "GitHub account is not authenticated" });
    }
    return t.trim();
  }

  async function request({ method, path, query, body, writeOp = null, signal } = {}) {
    const accessToken = await resolveAccessToken();
    const qs = query ? new URLSearchParams(
      Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== ""),
    ).toString() : "";
    const url = `${baseUrl}${path}${qs ? `?${qs}` : ""}`;

    const controller = new AbortController();
    let timedOut = false;
    let cancelled = false;
    const onExternalAbort = () => {
      cancelled = true;
      controller.abort();
    };
    if (signal) {
      if (signal.aborted) throw new GitHubApiError({ code: "auth_cancelled", message: "request cancelled" });
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const headers = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "Clowder",
      };
      if (body !== undefined) headers["Content-Type"] = "application/json";

      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        if (cancelled) throw new GitHubApiError({ code: "auth_cancelled", message: "request cancelled" });
        if (timedOut) throw new GitHubApiError({ code: "timeout", message: "GitHub API request timed out" });
        throw new GitHubApiError({ code: "network", message: err?.message || "network error contacting GitHub API" });
      }

      const rateLimit = extractRateLimit(res.headers);
      if (rateLimit) {
        lastRateLimit = rateLimit;
        if (typeof onRateLimit === "function") onRateLimit(rateLimit);
      }

      if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
        throw new GitHubApiError({
          status: res.status,
          code: "bad_response",
          message: "GitHub API returned an unexpected redirect",
          rateLimit,
        });
      }

      let text;
      try {
        text = await readBoundedText(res, MAX_RESPONSE_BYTES, controller);
      } catch (err) {
        if (err instanceof GitHubApiError) throw err;
        if (cancelled) throw new GitHubApiError({ code: "auth_cancelled", message: "request cancelled" });
        if (timedOut) throw new GitHubApiError({ code: "timeout", message: "GitHub API response timed out" });
        throw new GitHubApiError({ status: res.status, code: "network", message: "GitHub API response interrupted" });
      }

      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = undefined;
        }
      }

      if (!res.ok) {
        const message = typeof data?.message === "string" ? data.message : `GitHub API error (${res.status})`;
        const documentationUrl = typeof data?.documentation_url === "string" ? data.documentation_url : undefined;

        if (res.status === 401) {
          if (typeof onUnauthorized === "function") onUnauthorized();
          throw new GitHubApiError({ status: 401, code: "auth_expired", message, rateLimit, documentationUrl });
        }

        if (isRateLimitResponse(res.status, rateLimit, message)) {
          throw new GitHubApiError({
            status: res.status,
            code: "rate_limited",
            message,
            retryAfter: computeRetryAfterSeconds(rateLimit),
            rateLimit,
            documentationUrl,
          });
        }

        if (res.status === 403) {
          throw new GitHubApiError({
            status: 403,
            code: writeOp === "file" ? "read_only_forbidden" : "forbidden",
            message,
            rateLimit,
            documentationUrl,
          });
        }

        if (res.status === 404) {
          throw new GitHubApiError({ status: 404, code: "not_found", message, rateLimit, documentationUrl });
        }

        if (res.status === 409) {
          throw new GitHubApiError({ status: 409, code: "conflict", message, rateLimit, documentationUrl });
        }

        if (res.status === 422) {
          if (writeOp === "create_repo" && isRepoCollisionError(data)) {
            throw new GitHubApiError({ status: 422, code: "repo_exists", message, rateLimit, documentationUrl });
          }
          if (writeOp === "file" && isMissingShaConflict(data)) {
            throw new GitHubApiError({ status: 422, code: "conflict", message, rateLimit, documentationUrl });
          }
          throw new GitHubApiError({ status: 422, code: "bad_input", message, rateLimit, documentationUrl });
        }

        throw new GitHubApiError({
          status: res.status,
          code: `http_${res.status}`,
          message,
          rateLimit,
          documentationUrl,
        });
      }

      if (res.status === 204) return { status: 204, data: null, headers: res.headers, rateLimit };
      if (data === undefined) {
        throw new GitHubApiError({
          status: res.status,
          code: "bad_response",
          message: "GitHub API returned invalid JSON",
          rateLimit,
        });
      }
      return { status: res.status, data, headers: res.headers, rateLimit };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    }
  }

  async function getViewer() {
    const { data } = await request({ method: "GET", path: "/user" });
    if (!data || typeof data.login !== "string" || !data.login) {
      throw new GitHubApiError({ code: "bad_response", message: "GitHub /user response missing login" });
    }
    const out = {
      id: data.id,
      login: data.login,
    };
    if (typeof data.name === "string" && data.name) out.name = data.name;
    if (typeof data.avatar_url === "string" && data.avatar_url) out.avatarUrl = data.avatar_url;
    if (typeof data.email === "string" && data.email) out.email = data.email;
    return out;
  }

  async function createPrivateRepo({
    name,
    description = "",
    org,
    autoInit = true,
    autoRenameOnCollision = false,
  } = {}) {
    const baseName = validateSlug(name, "repo name");
    const targetOrg = org ? validateSlug(org, "org") : null;
    const desc = typeof description === "string" ? description.slice(0, 350) : "";
    const maxAttempts = autoRenameOnCollision ? 5 : 1;
    const createPath = targetOrg ? `/orgs/${encodeURIComponent(targetOrg)}/repos` : "/user/repos";

    let candidateName = baseName;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const { data } = await request({
          method: "POST",
          path: createPath,
          writeOp: "create_repo",
          body: {
            name: candidateName,
            description: desc,
            // Hardcoded private: true — Clowder vault repos must NEVER be public.
            private: true,
            auto_init: autoInit !== false,
          },
        });
        if (data?.private !== true) {
          throw new GitHubApiError({
            code: "repo_not_private",
            message: "GitHub created a repository without private visibility",
          });
        }
        return normalizeRepo(data, data?.owner?.login || targetOrg || "", candidateName);
      } catch (err) {
        if (err?.code === "repo_exists" && autoRenameOnCollision && attempt + 1 < maxAttempts) {
          const suffix = nodeCrypto.randomBytes(2).toString("hex");
          candidateName = `${baseName.slice(0, 94)}-${suffix}`;
          continue;
        }
        throw err;
      }
    }
    throw new GitHubApiError({ code: "repo_exists", status: 422, message: `repository ${baseName} already exists` });
  }

  async function getRepoInfo(owner, repo) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const { data } = await request({
      method: "GET",
      path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}`,
    });
    return normalizeRepo(data, o, r);
  }

  async function ensurePersonalRepo({
    repoName,
    name,
    description = PERSONAL_REPO_DESCRIPTION,
    owner,
  } = {}) {
    const targetName = validateSlug(repoName || name || PERSONAL_REPO_NAME, "repo name");
    const resolvedOwner = owner ? validateSlug(owner, "owner") : (await getViewer()).login;

    try {
      const existing = await getRepoInfo(resolvedOwner, targetName);
      if (existing.private !== true) {
        throw new GitHubApiError({
          code: "repo_not_private",
          message: `existing repository ${resolvedOwner}/${targetName} is public; refusing to use it for vault sync`,
        });
      }
      return { repo: existing, created: false };
    } catch (err) {
      if (err?.code !== "not_found") throw err;
    }

    try {
      const created = await createPrivateRepo({ name: targetName, description, autoInit: true });
      return { repo: created, created: true };
    } catch (err) {
      if (err?.code !== "repo_exists") throw err;
      const raced = await getRepoInfo(resolvedOwner, targetName);
      if (raced.private !== true) {
        throw new GitHubApiError({
          code: "repo_not_private",
          message: `existing repository ${resolvedOwner}/${targetName} is public; refusing to use it for vault sync`,
        });
      }
      return { repo: raced, created: false };
    }
  }

  async function checkHasClowderMeta(owner, repo, branch) {
    try {
      await request({
        method: "GET",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.clowder/meta.enc`,
        query: branch ? { ref: branch } : undefined,
      });
      return true;
    } catch (err) {
      if (err?.code === "not_found" || err?.code === "conflict") return false;
      throw err;
    }
  }

  async function listRepos({
    page = 1,
    perPage = 100,
    affiliation = "all",
    onlyClowder = false,
  } = {}) {
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safePerPage = Math.min(100, Math.max(1, Math.floor(Number(perPage) || 100)));
    const mappedAffiliation =
      affiliation === "all" || !affiliation ? "owner,collaborator,organization_member" : affiliation;

    const { data, headers } = await request({
      method: "GET",
      path: "/user/repos",
      query: {
        affiliation: mappedAffiliation,
        sort: "updated",
        per_page: String(safePerPage),
        page: String(safePage),
      },
    });
    if (!Array.isArray(data)) {
      throw new GitHubApiError({ code: "bad_response", message: "GitHub /user/repos did not return an array" });
    }
    let repos = data.map((r) => normalizeRepo(r));
    if (onlyClowder) {
      const checked = await runWithConcurrency(repos, SNAPSHOT_CONCURRENCY, async (r) => {
        const hasClowderMeta = await checkHasClowderMeta(r.owner, r.repo, r.defaultBranch);
        return { ...r, hasClowderMeta };
      });
      repos = checked.filter((r) => r.hasClowderMeta);
    }
    const hasMore = hasNextLink(headers) || data.length === safePerPage;
    return { repos, hasMore };
  }

  async function getTree(owner, repo, branch = "main", { recursive = true } = {}) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const targetBranch = branch || "main";
    const encodedRef = encodeRefSegments(targetBranch);

    let commitSha = SHA_RE.test(targetBranch) ? targetBranch : "";
    if (!commitSha) {
      try {
        const refRes = await request({
          method: "GET",
          path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/git/ref/heads/${encodedRef}`,
        });
        if (typeof refRes.data?.object?.sha === "string") {
          commitSha = refRes.data.object.sha;
        }
      } catch (err) {
        if (err?.code === "conflict" && /empty/i.test(err.message || "")) {
          return { commitSha: "", treeSha: "", branch: targetBranch, truncated: false, entries: [] };
        }
        // Fallback to direct tree lookup if ref endpoint is unavailable or ref is a tag/commit.
        if (err?.code !== "not_found") throw err;
      }
    }

    try {
      const treeRef = commitSha ? encodeURIComponent(commitSha) : encodedRef;
      const { data } = await request({
        method: "GET",
        path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/git/trees/${treeRef}`,
        query: recursive ? { recursive: "1" } : undefined,
      });
      const treeSha = typeof data?.sha === "string" ? data.sha : "";
      const entries = (Array.isArray(data?.tree) ? data.tree : [])
        .filter((entry) => entry && (entry.type === "blob" || entry.type === "tree"))
        .map((entry) => ({
          path: entry.path,
          sha: entry.sha,
          ...(typeof entry.size === "number" ? { size: entry.size } : {}),
          type: entry.type,
          mode: entry.mode,
        }));
      return {
        commitSha: commitSha || treeSha,
        treeSha,
        branch: targetBranch,
        truncated: data?.truncated === true,
        entries,
      };
    } catch (err) {
      if (err?.code === "conflict" && /empty/i.test(err.message || "")) {
        return { commitSha: "", treeSha: "", branch: targetBranch, truncated: false, entries: [] };
      }
      throw err;
    }
  }

  async function getFile(owner, repo, filePath, ref, { allowMissing = false } = {}) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const encodedPath = validateRepoPath(filePath);
    const validatedRef = ref !== undefined && ref !== null && ref !== "" ? validateRef(ref) : undefined;

    let data;
    try {
      const res = await request({
        method: "GET",
        path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/contents/${encodedPath}`,
        query: validatedRef ? { ref: validatedRef } : undefined,
      });
      data = res.data;
    } catch (err) {
      if (
        allowMissing &&
        (err?.code === "not_found" || (err?.code === "conflict" && /empty/i.test(err.message || "")))
      ) {
        return { exists: false, path: filePath };
      }
      throw err;
    }

    if (Array.isArray(data) || !data || typeof data !== "object" || data.type !== "file") {
      throw new GitHubApiError({ code: "bad_response", message: `path ${filePath} is not a file` });
    }

    let contentBase64 = typeof data.content === "string" ? data.content.replace(/\s+/g, "") : "";
    if (!contentBase64 && data.encoding === "none" && typeof data.sha === "string" && SHA_RE.test(data.sha)) {
      const blob = await request({
        method: "GET",
        path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/git/blobs/${encodeURIComponent(data.sha)}`,
      });
      if (typeof blob.data?.content === "string") {
        contentBase64 = blob.data.content.replace(/\s+/g, "");
      }
    }

    const decoded = decodeBase64PreferUtf8(contentBase64);
    return {
      exists: true,
      path: data.path || filePath,
      sha: data.sha || "",
      size: typeof data.size === "number" ? data.size : Buffer.from(contentBase64, "base64").length,
      contentBase64,
      content: decoded.content,
      encoding: decoded.encoding,
    };
  }

  async function putFile(owner, repo, filePath, content, message, sha, options = {}) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const encodedPath = validateRepoPath(filePath);
    if (typeof content !== "string") {
      throw new GitHubApiError({ code: "bad_input", message: "content must be a string" });
    }
    const encoding = options?.encoding === "utf8" ? "utf8" : "base64";
    let cleanBase64;
    if (encoding === "utf8") {
      cleanBase64 = Buffer.from(content, "utf8").toString("base64");
    } else {
      cleanBase64 = content.replace(/\s+/g, "");
      if (cleanBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64)) {
        throw new GitHubApiError({ code: "bad_input", message: "contentBase64 is not valid base64" });
      }
    }
    if (typeof message !== "string" || !message.trim()) {
      throw new GitHubApiError({ code: "bad_input", message: "commit message is required" });
    }

    const body = {
      message: message.trim(),
      content: cleanBase64,
    };
    const hasExistingSha = sha !== undefined && sha !== null && sha !== "";
    if (hasExistingSha) {
      body.sha = validateSha(sha, "file sha");
    }
    const validatedBranch = options?.branch ? validateRef(options.branch) : undefined;
    if (validatedBranch && (hasExistingSha || options?.isEmptyRepo !== true)) {
      body.branch = validatedBranch;
    }

    const putPath = `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/contents/${encodedPath}`;
    let data;
    try {
      ({ data } = await request({
        method: "PUT",
        path: putPath,
        body,
        writeOp: "file",
      }));
    } catch (err) {
      // On a brand-new empty repository (0 commits), refs/heads/<branch> does not exist yet so
      // GitHub returns 404 "Branch <name> not found"; retrying without `branch` creates the
      // initial commit on the repository's default branch.
      if (
        !hasExistingSha &&
        body.branch &&
        err?.code === "not_found" &&
        /branch\b.*not found/i.test(err.message || "")
      ) {
        const retryBody = { message: body.message, content: body.content };
        ({ data } = await request({
          method: "PUT",
          path: putPath,
          body: retryBody,
          writeOp: "file",
        }));
      } else {
        throw err;
      }
    }

    return {
      path: data?.content?.path || filePath,
      sha: data?.content?.sha || "",
      commitSha: data?.commit?.sha || "",
    };
  }

  async function deleteFile(owner, repo, filePath, message, sha, options = {}) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const encodedPath = validateRepoPath(filePath);
    if (typeof message !== "string" || !message.trim()) {
      throw new GitHubApiError({ code: "bad_input", message: "commit message is required" });
    }
    const validSha = validateSha(sha, "file sha");

    const body = {
      message: message.trim(),
      sha: validSha,
    };
    if (options?.branch) {
      body.branch = validateRef(options.branch);
    }

    const { data } = await request({
      method: "DELETE",
      path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/contents/${encodedPath}`,
      body,
      writeOp: "file",
    });

    return {
      path: filePath,
      commitSha: data?.commit?.sha || "",
    };
  }

  async function listCommits(owner, repo, pathOrOptions, maybeLimit) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");

    let filePath;
    let limit = 30;
    let page = 1;
    let branch;
    if (pathOrOptions && typeof pathOrOptions === "object") {
      filePath = pathOrOptions.path;
      if (pathOrOptions.perPage !== undefined) limit = pathOrOptions.perPage;
      else if (pathOrOptions.limit !== undefined) limit = pathOrOptions.limit;
      if (pathOrOptions.page !== undefined) page = pathOrOptions.page;
      branch = pathOrOptions.branch || pathOrOptions.sha;
    } else {
      filePath = pathOrOptions;
      if (maybeLimit !== undefined) limit = maybeLimit;
    }

    if (filePath !== undefined && filePath !== null && filePath !== "") {
      validateRepoPath(filePath);
    }
    if (branch !== undefined && branch !== null && branch !== "") {
      validateRef(branch);
    }
    const perPage = Math.min(100, Math.max(1, Math.floor(Number(limit) || 30)));
    const safePage = Math.max(1, Math.floor(Number(page) || 1));

    let data;
    let headers;
    try {
      ({ data, headers } = await request({
        method: "GET",
        path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/commits`,
        query: {
          per_page: String(perPage),
          page: String(safePage),
          ...(filePath ? { path: filePath } : {}),
          ...(branch ? { sha: branch } : {}),
        },
      }));
    } catch (err) {
      if (err?.code === "conflict" && /empty/i.test(err.message || "")) {
        return { commits: [], hasMore: false };
      }
      throw err;
    }
    if (!Array.isArray(data)) {
      throw new GitHubApiError({ code: "bad_response", message: "GitHub commits endpoint did not return an array" });
    }
    const commits = data.map((c) => {
      const authorLogin = c.author?.login || c.committer?.login || undefined;
      return {
        sha: c.sha,
        message: c.commit?.message || "",
        ...(authorLogin ? { authorLogin } : {}),
        authorName: c.commit?.author?.name || c.commit?.committer?.name || authorLogin || "",
        committedAt: c.commit?.committer?.date || c.commit?.author?.date || "",
        parents: Array.isArray(c.parents) ? c.parents.map((p) => p?.sha).filter(Boolean) : [],
      };
    });
    const hasMore = hasNextLink(headers) || data.length === perPage;
    return { commits, hasMore };
  }

  async function getCommitSnapshot(owner, repo, sha, { pathPrefix } = {}) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const validSha = validateSha(sha, "commit sha");

    const { data: commit } = await request({
      method: "GET",
      path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/commits/${encodeURIComponent(validSha)}`,
    });

    const treeSha = commit?.commit?.tree?.sha || validSha;
    const tree = await getTree(o, r, treeSha, { recursive: true });

    let blobs = tree.entries.filter((entry) => entry.type === "blob");
    if (typeof pathPrefix === "string" && pathPrefix) {
      blobs = blobs.filter((entry) => entry.path.startsWith(pathPrefix));
    }
    blobs = blobs.slice(0, MAX_SNAPSHOT_FILES);

    const files = await runWithConcurrency(blobs, SNAPSHOT_CONCURRENCY, async (entry) => {
      try {
        const blobRes = await request({
          method: "GET",
          path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/git/blobs/${encodeURIComponent(entry.sha)}`,
        });
        const rawB64 = typeof blobRes.data?.content === "string" ? blobRes.data.content.replace(/\s+/g, "") : "";
        const decoded = decodeBase64PreferUtf8(rawB64);
        return { path: entry.path, sha: entry.sha, content: decoded.content };
      } catch (err) {
        if (err?.code !== "not_found") throw err;
        const fileRes = await getFile(o, r, entry.path, validSha);
        return { path: entry.path, sha: fileRes.sha || entry.sha, content: fileRes.content };
      }
    });

    const committedAt = commit?.commit?.committer?.date || commit?.commit?.author?.date || undefined;
    return {
      sha: commit?.sha || validSha,
      ...(committedAt ? { committedAt } : {}),
      files,
    };
  }

  async function listCollaborators(owner, repo) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");

    const { data: collabs } = await request({
      method: "GET",
      path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/collaborators`,
      query: { affiliation: "all", per_page: "100" },
    });
    if (!Array.isArray(collabs)) {
      throw new GitHubApiError({ code: "bad_response", message: "GitHub collaborators endpoint did not return an array" });
    }

    let invitations = [];
    try {
      const invRes = await request({
        method: "GET",
        path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/invitations`,
        query: { per_page: "100" },
      });
      if (Array.isArray(invRes.data)) invitations = invRes.data;
    } catch (err) {
      // Non-admin collaborators receive 403/404 on /invitations; keep active collaborator list intact.
      if (err?.code !== "forbidden" && err?.code !== "not_found") throw err;
    }

    const activeLogins = new Set();
    const collaborators = [];

    for (const c of collabs) {
      if (typeof c?.login !== "string" || !c.login) continue;
      activeLogins.add(c.login.toLowerCase());
      const role = mapPermissionsToRole(c.permissions, c.role_name);
      collaborators.push({
        id: c.id ?? 0,
        login: c.login,
        ...(typeof c.avatar_url === "string" && c.avatar_url ? { avatarUrl: c.avatar_url } : {}),
        role,
        clowderRole: githubRoleToClowderRole(role),
        ...(typeof c.site_admin === "boolean" ? { siteAdmin: c.site_admin } : {}),
      });
    }

    const pendingInvitations = [];
    for (const inv of invitations) {
      const inviteeLogin = inv?.invitee?.login;
      if (typeof inviteeLogin !== "string" || !inviteeLogin || activeLogins.has(inviteeLogin.toLowerCase())) continue;
      const role = mapPermissionsToRole(null, inv.permissions);
      pendingInvitations.push({
        id: inv.id,
        inviteeLogin,
        ...(typeof inv?.invitee?.avatar_url === "string" && inv.invitee.avatar_url
          ? { inviteeAvatarUrl: inv.invitee.avatar_url }
          : {}),
        role,
        clowderRole: githubRoleToClowderRole(role),
        createdAt: typeof inv.created_at === "string" ? inv.created_at : "",
        ...(typeof inv.expired === "boolean" ? { expired: inv.expired } : {}),
      });
    }

    return { collaborators, pendingInvitations };
  }

  async function setCollaboratorRole(owner, repo, username, role) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const u = validateSlug(username, "username");
    if (typeof role !== "string" || !VALID_ROLES.has(role)) {
      throw new GitHubApiError({ code: "bad_input", message: "role must be admin, write, or read" });
    }
    const permission = ROLE_TO_GITHUB_PERMISSION[role];
    const { status, data } = await request({
      method: "PUT",
      path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/collaborators/${encodeURIComponent(u)}`,
      body: { permission },
      writeOp: "collaborator",
    });

    return {
      invited: status === 201,
      role,
      ...(status === 201 && data?.id !== undefined ? { invitationId: data.id } : {}),
    };
  }

  async function removeCollaborator(owner, repo, username) {
    const o = validateSlug(owner, "owner");
    const r = validateSlug(repo, "repo");
    const u = validateSlug(username, "username");

    await request({
      method: "DELETE",
      path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/collaborators/${encodeURIComponent(u)}`,
      writeOp: "collaborator",
    });

    // Also revoke any pending repository invitation for this username.
    let cancelledInvitationId;
    try {
      const invRes = await request({
        method: "GET",
        path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/invitations`,
        query: { per_page: "100" },
      });
      if (Array.isArray(invRes.data)) {
        const target = invRes.data.find(
          (inv) => typeof inv?.invitee?.login === "string" && inv.invitee.login.toLowerCase() === u.toLowerCase(),
        );
        if (target?.id !== undefined) {
          await request({
            method: "DELETE",
            path: `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}/invitations/${encodeURIComponent(String(target.id))}`,
            writeOp: "collaborator",
          });
          cancelledInvitationId = target.id;
        }
      }
    } catch (err) {
      if (err?.code !== "forbidden" && err?.code !== "not_found") throw err;
    }

    return {
      removed: true,
      ...(cancelledInvitationId !== undefined ? { cancelledInvitationId } : {}),
    };
  }

  return {
    getViewer,
    createPrivateRepo,
    ensurePersonalRepo,
    listRepos,
    getRepoInfo,
    getTree,
    getFile,
    putFile,
    deleteFile,
    listCommits,
    getCommitSnapshot,
    listCollaborators,
    setCollaboratorRole,
    removeCollaborator,
    getRateLimit: () => (lastRateLimit ? { ...lastRateLimit } : null),
  };
}

module.exports = {
  DEFAULT_API_BASE_URL,
  PERSONAL_REPO_NAME,
  PERSONAL_REPO_DESCRIPTION,
  GitHubApiError,
  normalizeApiBaseUrl,
  validateSlug,
  validateRef,
  validateSha,
  validateRepoPath,
  mapPermissionsToRole,
  githubRoleToClowderRole,
  createGitHubApiClient,
};
