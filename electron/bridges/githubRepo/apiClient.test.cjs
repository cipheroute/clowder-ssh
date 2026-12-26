"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const nodeCrypto = require("node:crypto");

const {
  PERSONAL_REPO_NAME,
  GitHubApiError,
  validateRepoPath,
  mapPermissionsToRole,
  createGitHubApiClient,
} = require("./apiClient.cjs");

function sha1Hex(buf) {
  return nodeCrypto.createHash("sha1").update(buf).digest("hex");
}

/**
 * Stateful local HTTP mock of GitHub REST API v3 for real end-to-end client verification.
 */
async function startMockGitHubApi(t) {
  const usersByToken = new Map([
    ["tok-admin", { login: "alice", id: 101, name: "Alice Lead", avatar_url: "https://avatars.test/alice", email: "alice@test" }],
    ["tok-editor", { login: "bob", id: 102, name: "Bob Editor", avatar_url: "https://avatars.test/bob" }],
    ["tok-viewer", { login: "charlie", id: 103, name: "Charlie Viewer", avatar_url: "https://avatars.test/charlie" }],
  ]);

  const usersByLogin = new Map([
    ["alice", { login: "alice", id: 101, avatar_url: "https://avatars.test/alice" }],
    ["bob", { login: "bob", id: 102, avatar_url: "https://avatars.test/bob" }],
    ["charlie", { login: "charlie", id: 103, avatar_url: "https://avatars.test/charlie" }],
    ["dave", { login: "dave", id: 104, avatar_url: "https://avatars.test/dave" }],
  ]);

  const repos = new Map(); // "owner/repo" -> repo state
  let nextRepoId = 1000;
  let nextInviteId = 5000;
  const requests = [];
  const overrides = {
    nextRateLimitMode: null, // "429" | "403-zero" | "redirect"
    forcePublicOnCreate: false,
    rateLimitRemaining: 4999,
    rateLimitLimit: 5000,
    rateLimitReset: Math.floor(Date.now() / 1000) + 3600,
  };

  function makePermissions(role) {
    if (role === "admin") return { admin: true, push: true, pull: true };
    if (role === "write" || role === "push") return { admin: false, push: true, pull: true };
    return { admin: false, push: false, pull: true };
  }

  function initRepo({ owner, name, description = "", isPrivate = true, empty = false }) {
    const key = `${owner}/${name}`;
    const files = new Map();
    const commits = [];
    const blobs = new Map();
    if (!empty) {
      const readme = Buffer.from("# init\n", "utf8");
      const sha = sha1Hex(readme);
      files.set("README.md", { content: readme, sha });
      blobs.set(sha, readme);
      const commitSha = sha1Hex(Buffer.from(`init:${key}:${Date.now()}`));
      commits.push({
        sha: commitSha,
        treeSha: sha1Hex(Buffer.from(`tree:${commitSha}`)),
        message: "Initial commit",
        authorLogin: owner,
        authorName: owner,
        date: "2026-01-01T00:00:00Z",
        parents: [],
        changedPaths: [{ filename: "README.md", status: "added", sha }],
        snapshot: new Map([["README.md", { content: readme, sha }]]),
      });
    }
    const state = {
      id: nextRepoId++,
      owner,
      name,
      description,
      private: isPrivate,
      defaultBranch: "main",
      empty,
      files,
      blobs,
      commits,
      collaborators: new Map([[owner, "admin"]]),
      invitations: new Map(),
    };
    repos.set(key, state);
    return state;
  }

  function sendJson(res, status, body, extraHeaders = {}) {
    const headers = {
      "Content-Type": "application/json",
      "X-RateLimit-Limit": String(overrides.rateLimitLimit),
      "X-RateLimit-Remaining": String(overrides.rateLimitRemaining),
      "X-RateLimit-Reset": String(overrides.rateLimitReset),
      ...extraHeaders,
    };
    if (status === 204) {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    const text = JSON.stringify(body);
    headers["Content-Length"] = String(Buffer.byteLength(text));
    res.writeHead(status, headers);
    res.end(text);
  }

  function formatRepo(r, viewerLogin) {
    const role = r.collaborators.get(viewerLogin) || "read";
    return {
      id: r.id,
      name: r.name,
      full_name: `${r.owner}/${r.name}`,
      owner: { login: r.owner, id: usersByLogin.get(r.owner)?.id || 1 },
      description: r.description,
      private: r.private,
      default_branch: r.defaultBranch,
      html_url: `https://github.com/${r.owner}/${r.name}`,
      updated_at: "2026-01-02T00:00:00Z",
      permissions: makePermissions(role),
    };
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsedBody = rawBody ? JSON.parse(rawBody) : null;
      const urlObj = new URL(req.url, "http://127.0.0.1");
      requests.push({
        method: req.method,
        pathname: urlObj.pathname,
        query: Object.fromEntries(urlObj.searchParams),
        body: parsedBody,
        headers: req.headers,
      });

      if (overrides.nextRateLimitMode === "redirect") {
        overrides.nextRateLimitMode = null;
        res.writeHead(302, { Location: "https://evil.example.com/leak" });
        res.end();
        return;
      }
      if (overrides.nextRateLimitMode === "429") {
        overrides.nextRateLimitMode = null;
        sendJson(res, 429, { message: "Too Many Requests" }, { "Retry-After": "17" });
        return;
      }
      if (overrides.nextRateLimitMode === "403-zero") {
        overrides.nextRateLimitMode = null;
        sendJson(
          res,
          403,
          { message: "API rate limit exceeded" },
          {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + 45),
          },
        );
        return;
      }

      const authHeader = req.headers.authorization || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      const user = usersByToken.get(token);
      if (!user) {
        sendJson(res, 401, { message: "Bad credentials" });
        return;
      }

      const p = urlObj.pathname;

      if (req.method === "GET" && p === "/user") {
        sendJson(res, 200, { ...user, html_url: `https://github.com/${user.login}` });
        return;
      }

      if (req.method === "GET" && p === "/user/repos") {
        const list = [...repos.values()]
          .filter((r) => r.collaborators.has(user.login))
          .map((r) => formatRepo(r, user.login));
        sendJson(res, 200, list);
        return;
      }

      const orgRepoMatch = p.match(/^\/orgs\/([^/]+)\/repos$/);
      if (req.method === "POST" && (p === "/user/repos" || orgRepoMatch)) {
        const ownerName = orgRepoMatch ? decodeURIComponent(orgRepoMatch[1]) : user.login;
        const name = parsedBody?.name;
        const key = `${ownerName}/${name}`;
        if (repos.has(key)) {
          sendJson(res, 422, {
            message: "Repository creation failed.",
            errors: [{ resource: "Repository", field: "name", code: "custom", message: "name already exists on this account" }],
          });
          return;
        }
        const isPrivate = overrides.forcePublicOnCreate ? false : parsedBody?.private === true;
        const created = initRepo({
          owner: ownerName,
          name,
          description: parsedBody?.description || "",
          isPrivate,
          empty: parsedBody?.auto_init === false,
        });
        created.collaborators.set(user.login, "admin");
        sendJson(res, 201, formatRepo(created, user.login));
        return;
      }

      const repoMatch = p.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
      if (!repoMatch) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      const owner = decodeURIComponent(repoMatch[1]);
      const repoName = decodeURIComponent(repoMatch[2]);
      const rest = repoMatch[3] || "";
      const r = repos.get(`${owner}/${repoName}`);
      if (!r || (r.private && !r.collaborators.has(user.login))) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      const role = r.collaborators.get(user.login) || "read";

      if (req.method === "GET" && rest === "") {
        sendJson(res, 200, formatRepo(r, user.login));
        return;
      }

      // GET /repos/:owner/:repo/git/ref/heads/:branch
      const refMatch = rest.match(/^\/git\/ref\/heads\/(.+)$/);
      if (req.method === "GET" && refMatch) {
        if (r.empty || r.commits.length === 0) {
          sendJson(res, 409, { message: "Git Repository is empty." });
          return;
        }
        const latest = r.commits[r.commits.length - 1];
        sendJson(res, 200, { ref: `refs/heads/${refMatch[1]}`, object: { sha: latest.sha, type: "commit" } });
        return;
      }

      const treeMatch = rest.match(/^\/git\/trees\/(.+)$/);
      if (req.method === "GET" && treeMatch) {
        if (r.empty || r.commits.length === 0) {
          sendJson(res, 409, { message: "Git Repository is empty." });
          return;
        }
        const ref = decodeURIComponent(treeMatch[1]);
        const commit =
          r.commits.find((c) => c.sha === ref || c.treeSha === ref) ||
          r.commits[r.commits.length - 1];
        const tree = [...commit.snapshot.entries()].map(([filePath, entry]) => ({
          path: filePath,
          mode: "100644",
          type: "blob",
          sha: entry.sha,
          size: entry.content.length,
        }));
        sendJson(res, 200, { sha: commit.treeSha, truncated: false, tree });
        return;
      }

      const blobMatch = rest.match(/^\/git\/blobs\/([^/]+)$/);
      if (req.method === "GET" && blobMatch) {
        const blob = r.blobs.get(blobMatch[1]);
        if (!blob) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        sendJson(res, 200, {
          sha: blobMatch[1],
          size: blob.length,
          encoding: "base64",
          content: blob.toString("base64"),
        });
        return;
      }

      const contentMatch = rest.match(/^\/contents\/(.+)$/);
      if (contentMatch) {
        const filePath = contentMatch[1].split("/").map(decodeURIComponent).join("/");

        if (req.method === "GET") {
          if (r.empty || r.commits.length === 0) {
            sendJson(res, 409, { message: "Git Repository is empty." });
            return;
          }
          const ref = urlObj.searchParams.get("ref");
          let fileMap = r.files;
          if (ref && ref !== r.defaultBranch) {
            const commit = r.commits.find((c) => c.sha === ref);
            if (!commit) {
              sendJson(res, 404, { message: "No commit found for SHA" });
              return;
            }
            fileMap = commit.snapshot;
          }
          const existing = fileMap.get(filePath);
          if (!existing) {
            sendJson(res, 404, { message: "Not Found" });
            return;
          }
          if (filePath.startsWith("large/")) {
            sendJson(res, 200, {
              type: "file",
              path: filePath,
              sha: existing.sha,
              size: existing.content.length,
              encoding: "none",
              content: "",
            });
            return;
          }
          const b64 = existing.content.toString("base64").replace(/(.{60})/g, "$1\n");
          sendJson(res, 200, {
            type: "file",
            path: filePath,
            sha: existing.sha,
            size: existing.content.length,
            encoding: "base64",
            content: b64,
          });
          return;
        }

        if (req.method === "PUT") {
          if (role === "read") {
            sendJson(res, 403, { message: "Resource not accessible by integration / read-only collaborator" });
            return;
          }
          if ((r.empty || r.commits.length === 0) && parsedBody?.branch) {
            sendJson(res, 404, { message: `Branch ${parsedBody.branch} not found` });
            return;
          }
          const existing = r.files.get(filePath);
          if (existing && !parsedBody?.sha) {
            sendJson(res, 422, { message: `Invalid request. "sha" wasn't supplied.` });
            return;
          }
          if (existing && parsedBody.sha !== existing.sha) {
            sendJson(res, 409, { message: `${filePath} does not match ${parsedBody.sha}` });
            return;
          }
          if (!existing && parsedBody?.sha) {
            sendJson(res, 409, { message: `${filePath} does not exist for sha ${parsedBody.sha}` });
            return;
          }
          const contentBuf = Buffer.from(parsedBody.content || "", "base64");
          const newSha = sha1Hex(contentBuf);
          r.files.set(filePath, { content: contentBuf, sha: newSha });
          r.blobs.set(newSha, contentBuf);
          r.empty = false;
          const prevSha = r.commits.length ? [r.commits[r.commits.length - 1].sha] : [];
          const commitSha = sha1Hex(Buffer.from(`${filePath}:${newSha}:${r.commits.length}`));
          const snapshot = new Map([...r.files.entries()].map(([k, v]) => [k, { ...v }]));
          r.commits.push({
            sha: commitSha,
            treeSha: sha1Hex(Buffer.from(`tree:${commitSha}`)),
            message: parsedBody.message,
            authorLogin: user.login,
            authorName: user.name,
            date: `2026-01-02T00:00:0${r.commits.length}Z`,
            parents: prevSha,
            changedPaths: [{ filename: filePath, status: existing ? "modified" : "added", sha: newSha }],
            snapshot,
          });
          sendJson(res, existing ? 200 : 201, {
            content: { path: filePath, sha: newSha },
            commit: { sha: commitSha, message: parsedBody.message },
          });
          return;
        }

        if (req.method === "DELETE") {
          if (role === "read") {
            sendJson(res, 403, { message: "Must have push access to delete files" });
            return;
          }
          const existing = r.files.get(filePath);
          if (!existing) {
            sendJson(res, 404, { message: "Not Found" });
            return;
          }
          if (parsedBody?.sha !== existing.sha) {
            sendJson(res, 409, { message: `${filePath} does not match ${parsedBody?.sha}` });
            return;
          }
          r.files.delete(filePath);
          const prevSha = r.commits.length ? [r.commits[r.commits.length - 1].sha] : [];
          const commitSha = sha1Hex(Buffer.from(`del:${filePath}:${r.commits.length}`));
          const snapshot = new Map([...r.files.entries()].map(([k, v]) => [k, { ...v }]));
          r.commits.push({
            sha: commitSha,
            treeSha: sha1Hex(Buffer.from(`tree:${commitSha}`)),
            message: parsedBody.message,
            authorLogin: user.login,
            authorName: user.name,
            date: `2026-01-02T00:01:0${r.commits.length}Z`,
            parents: prevSha,
            changedPaths: [{ filename: filePath, status: "removed", sha: existing.sha }],
            snapshot,
          });
          sendJson(res, 200, { commit: { sha: commitSha, message: parsedBody.message } });
          return;
        }
      }

      if (req.method === "GET" && rest === "/commits") {
        if (r.empty || r.commits.length === 0) {
          sendJson(res, 409, { message: "Git Repository is empty." });
          return;
        }
        const pathFilter = urlObj.searchParams.get("path");
        const perPage = Number.parseInt(urlObj.searchParams.get("per_page") || "30", 10);
        let list = [...r.commits].reverse();
        if (pathFilter) {
          list = list.filter((c) => c.changedPaths.some((f) => f.filename === pathFilter));
        }
        list = list.slice(0, perPage);
        sendJson(
          res,
          200,
          list.map((c) => ({
            sha: c.sha,
            commit: {
              message: c.message,
              tree: { sha: c.treeSha },
              author: { name: c.authorName, date: c.date },
              committer: { name: c.authorName, date: c.date },
            },
            author: { login: c.authorLogin, avatar_url: usersByLogin.get(c.authorLogin)?.avatar_url || "" },
            parents: c.parents.map((sha) => ({ sha })),
          })),
        );
        return;
      }

      const commitMatch = rest.match(/^\/commits\/([^/]+)$/);
      if (req.method === "GET" && commitMatch) {
        const c = r.commits.find((x) => x.sha === commitMatch[1]);
        if (!c) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        sendJson(res, 200, {
          sha: c.sha,
          commit: {
            message: c.message,
            tree: { sha: c.treeSha },
            author: { name: c.authorName, date: c.date },
            committer: { name: c.authorName, date: c.date },
          },
          author: { login: c.authorLogin },
          parents: c.parents.map((sha) => ({ sha })),
          files: c.changedPaths,
        });
        return;
      }

      if (req.method === "GET" && rest === "/collaborators") {
        const out = [...r.collaborators.entries()].map(([login, collabRole]) => ({
          login,
          id: usersByLogin.get(login)?.id || 999,
          avatar_url: usersByLogin.get(login)?.avatar_url || "",
          role_name: collabRole,
          permissions: makePermissions(collabRole),
        }));
        sendJson(res, 200, out);
        return;
      }

      const collabMatch = rest.match(/^\/collaborators\/([^/]+)$/);
      if (collabMatch) {
        const target = decodeURIComponent(collabMatch[1]);
        if (role !== "admin") {
          sendJson(res, 403, { message: "Must have admin rights to Repository." });
          return;
        }
        if (req.method === "PUT") {
          const perm = parsedBody?.permission || "push";
          const mapped = perm === "admin" ? "admin" : perm === "push" ? "write" : "read";
          if (r.collaborators.has(target)) {
            r.collaborators.set(target, mapped);
            sendJson(res, 204, null);
            return;
          }
          const invId = nextInviteId++;
          r.invitations.set(target.toLowerCase(), {
            id: invId,
            invitee: usersByLogin.get(target) || { login: target, id: 888, avatar_url: "" },
            permissions: mapped,
            created_at: "2026-01-03T00:00:00Z",
          });
          sendJson(res, 201, { id: invId, permissions: mapped });
          return;
        }
        if (req.method === "DELETE") {
          r.collaborators.delete(target);
          sendJson(res, 204, null);
          return;
        }
      }

      if (req.method === "GET" && rest === "/invitations") {
        if (role !== "admin") {
          sendJson(res, 403, { message: "Must have admin rights to view invitations." });
          return;
        }
        sendJson(res, 200, [...r.invitations.values()]);
        return;
      }

      const invDelMatch = rest.match(/^\/invitations\/(\d+)$/);
      if (req.method === "DELETE" && invDelMatch) {
        if (role !== "admin") {
          sendJson(res, 403, { message: "Must have admin rights." });
          return;
        }
        const idNum = Number.parseInt(invDelMatch[1], 10);
        for (const [k, inv] of r.invitations.entries()) {
          if (inv.id === idNum) r.invitations.delete(k);
        }
        sendJson(res, 204, null);
        return;
      }

      sendJson(res, 404, { message: `Unhandled ${req.method} ${p}` });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { apiBaseUrl: `http://127.0.0.1:${port}`, repos, requests, overrides, initRepo };
}

test("createPrivateRepo always forces private:true, supports orgs, and handles collisions", async (t) => {
  const mock = await startMockGitHubApi(t);
  const client = createGitHubApiClient({ token: "tok-admin", apiBaseUrl: mock.apiBaseUrl });

  const created = await client.createPrivateRepo({
    name: "team-vault",
    description: "Shared infra",
    private: false, // must be ignored
  });
  assert.equal(created.private, true);
  assert.equal(created.owner, "alice");
  assert.equal(created.repo, "team-vault");
  assert.equal(created.role, "admin");
  assert.equal(created.clowderRole, "owner");
  assert.equal(mock.requests.at(-1).body.private, true);

  // Org repository creation
  const orgRepo = await client.createPrivateRepo({ name: "org-vault", org: "acme-corp" });
  assert.equal(orgRepo.private, true);
  assert.equal(orgRepo.owner, "acme-corp");
  assert.equal(mock.requests.at(-1).pathname, "/orgs/acme-corp/repos");

  // Collision without autoRenameOnCollision throws repo_exists
  await assert.rejects(
    () => client.createPrivateRepo({ name: "team-vault" }),
    (err) => err instanceof GitHubApiError && err.code === "repo_exists" && err.status === 422,
  );

  // Collision with autoRenameOnCollision succeeds with suffixed name and private:true
  const renamed = await client.createPrivateRepo({ name: "team-vault", autoRenameOnCollision: true });
  assert.equal(renamed.private, true);
  assert.match(renamed.repo, /^team-vault-[0-9a-f]{4}$/);

  // Guard if server ever returns public repo
  mock.overrides.forcePublicOnCreate = true;
  await assert.rejects(
    () => client.createPrivateRepo({ name: "bad-public" }),
    (err) => err instanceof GitHubApiError && err.code === "repo_not_private",
  );
});

test("ensurePersonalRepo creates private clowder-personal-vault once, reuses it, and rejects public repo", async (t) => {
  const mock = await startMockGitHubApi(t);
  const client = createGitHubApiClient({ token: "tok-admin", apiBaseUrl: mock.apiBaseUrl });

  const first = await client.ensurePersonalRepo();
  assert.equal(first.created, true);
  assert.equal(first.repo.repo, PERSONAL_REPO_NAME);
  assert.equal(first.repo.private, true);

  const second = await client.ensurePersonalRepo();
  assert.equal(second.created, false);
  assert.equal(second.repo.repo, PERSONAL_REPO_NAME);

  // Reject if pre-existing repo with same name is public!
  mock.initRepo({ owner: "alice", name: "public-personal-vault", isPrivate: false });
  await assert.rejects(
    () => client.ensurePersonalRepo({ repoName: "public-personal-vault" }),
    (err) => err instanceof GitHubApiError && err.code === "repo_not_private",
  );
});

test("CAS putFile, 409 conflict, 403 read_only_forbidden, large blob fallback, deleteFile, commits and snapshot", async (t) => {
  const mock = await startMockGitHubApi(t);
  const admin = createGitHubApiClient({ token: "tok-admin", apiBaseUrl: mock.apiBaseUrl });
  const editor = createGitHubApiClient({ token: "tok-editor", apiBaseUrl: mock.apiBaseUrl });
  const viewer = createGitHubApiClient({ token: "tok-viewer", apiBaseUrl: mock.apiBaseUrl });

  const repo = await admin.createPrivateRepo({ name: "infra-vault" });
  const state = mock.repos.get("alice/infra-vault");
  state.collaborators.set("bob", "write");
  state.collaborators.set("charlie", "read");

  // Verify permissions & clowderRole mapping for all 3 roles
  assert.equal((await admin.getRepoInfo("alice", "infra-vault")).role, "admin");
  assert.equal((await editor.getRepoInfo("alice", "infra-vault")).role, "write");
  assert.equal((await editor.getRepoInfo("alice", "infra-vault")).clowderRole, "editor");
  assert.equal((await viewer.getRepoInfo("alice", "infra-vault")).role, "read");
  assert.equal((await viewer.getRepoInfo("alice", "infra-vault")).clowderRole, "viewer");
  const listedViewer = await viewer.listRepos();
  assert.equal(listedViewer.repos[0].role, "read");

  // Create encrypted item file (base64 & utf8 support)
  const jsonV1 = JSON.stringify({ v: 1, ct: "ciphertext-v1" });
  const payload1 = Buffer.from(jsonV1, "utf8").toString("base64");
  const put1 = await admin.putFile("alice", "infra-vault", ".clowder/items/host-1.enc", payload1, "Add host-1");
  assert.ok(put1.sha);
  assert.ok(put1.commitSha);

  // Tree includes commitSha, treeSha, branch, and new blob
  const tree = await editor.getTree("alice", "infra-vault", repo.defaultBranch);
  assert.equal(tree.commitSha, put1.commitSha);
  assert.ok(tree.treeSha);
  assert.equal(tree.branch, "main");
  assert.ok(tree.entries.some((e) => e.path === ".clowder/items/host-1.enc" && e.sha === put1.sha));

  // Read back strips line-wrapped base64 and decodes UTF-8 JSON cleanly
  const fetched1 = await viewer.getFile("alice", "infra-vault", ".clowder/items/host-1.enc");
  assert.equal(fetched1.exists, true);
  assert.equal(fetched1.contentBase64, payload1);
  assert.equal(fetched1.content, jsonV1);
  assert.equal(fetched1.encoding, "utf8");
  assert.equal(fetched1.sha, put1.sha);

  // Missing file with allowMissing returns exists:false
  const missing = await viewer.getFile("alice", "infra-vault", ".clowder/items/missing.enc", undefined, { allowMissing: true });
  assert.deepEqual(missing, { exists: false, path: ".clowder/items/missing.enc" });

  // Editor updates with matching SHA (using utf8 encoding option) -> succeeds
  const jsonV2 = JSON.stringify({ v: 2, ct: "ciphertext-v2" });
  const put2 = await editor.putFile("alice", "infra-vault", ".clowder/items/host-1.enc", jsonV2, "Update host-1", put1.sha, {
    encoding: "utf8",
  });
  assert.notEqual(put2.sha, put1.sha);

  // Admin writes with STALE SHA -> 409 conflict
  await assert.rejects(
    () => admin.putFile("alice", "infra-vault", ".clowder/items/host-1.enc", jsonV2, "Stale write", put1.sha, { encoding: "utf8" }),
    (err) => err instanceof GitHubApiError && err.code === "conflict" && err.status === 409,
  );

  // Missing SHA on existing file -> 422 mapped to conflict
  await assert.rejects(
    () => admin.putFile("alice", "infra-vault", ".clowder/items/host-1.enc", jsonV2, "Missing sha", undefined, { encoding: "utf8" }),
    (err) => err instanceof GitHubApiError && err.code === "conflict" && err.status === 422,
  );

  // Viewer attempting putFile or deleteFile -> 403 read_only_forbidden!
  await assert.rejects(
    () => viewer.putFile("alice", "infra-vault", ".clowder/items/host-1.enc", jsonV2, "Viewer try", put2.sha, { encoding: "utf8" }),
    (err) => err instanceof GitHubApiError && err.code === "read_only_forbidden" && err.status === 403,
  );
  await assert.rejects(
    () => viewer.deleteFile("alice", "infra-vault", ".clowder/items/host-1.enc", "Viewer del", put2.sha),
    (err) => err instanceof GitHubApiError && err.code === "read_only_forbidden" && err.status === 403,
  );

  // Large file (>1MB encoding:"none") transparently falls back to /git/blobs/:sha
  const largeText = "large-encrypted-blob-content";
  const largePayload = Buffer.from(largeText).toString("base64");
  await admin.putFile("alice", "infra-vault", "large/big.enc", largePayload, "Add large file");
  const largeFetched = await viewer.getFile("alice", "infra-vault", "large/big.enc");
  assert.equal(largeFetched.contentBase64, largePayload);
  assert.equal(largeFetched.content, largeText);

  // Commit history & historical snapshot with pathPrefix filtering
  const { commits } = await admin.listCommits("alice", "infra-vault", ".clowder/items/host-1.enc", 10);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].sha, put2.commitSha);
  assert.equal(commits[1].sha, put1.commitSha);
  assert.ok(commits[0].committedAt);
  assert.deepEqual(commits[0].parents, [put1.commitSha]);

  const snap1 = await admin.getCommitSnapshot("alice", "infra-vault", put1.commitSha, { pathPrefix: ".clowder/" });
  assert.equal(snap1.sha, put1.commitSha);
  assert.equal(snap1.files.length, 1);
  assert.deepEqual(snap1.files[0], { path: ".clowder/items/host-1.enc", sha: put1.sha, content: jsonV1 });

  // Delete file: stale SHA fails with conflict, current SHA succeeds
  await assert.rejects(
    () => admin.deleteFile("alice", "infra-vault", ".clowder/items/host-1.enc", "Delete stale", put1.sha),
    (err) => err instanceof GitHubApiError && err.code === "conflict",
  );
  const deleted = await admin.deleteFile("alice", "infra-vault", ".clowder/items/host-1.enc", "Delete host-1", put2.sha);
  assert.ok(deleted.commitSha);
  await assert.rejects(
    () => admin.getFile("alice", "infra-vault", ".clowder/items/host-1.enc"),
    (err) => err instanceof GitHubApiError && err.code === "not_found",
  );

  // Non-UTF-8 binary payload falls back cleanly to encoding:"base64"
  const rawBinaryB64 = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x99]).toString("base64");
  await admin.putFile("alice", "infra-vault", ".clowder/items/bin.dat", rawBinaryB64, "Add binary");
  const binFetched = await viewer.getFile("alice", "infra-vault", ".clowder/items/bin.dat");
  assert.equal(binFetched.encoding, "base64");
  assert.equal(binFetched.content, rawBinaryB64);

  // onlyClowder filter in listRepos detects repos containing .clowder/meta.enc
  await admin.createPrivateRepo({ name: "non-clowder-repo" });
  await admin.putFile("alice", "infra-vault", ".clowder/meta.enc", JSON.stringify({ v: 1 }), "Add meta", undefined, { encoding: "utf8" });
  const onlyClowder = await admin.listRepos({ onlyClowder: true });
  assert.deepEqual(onlyClowder.repos.map((r) => r.repo), ["infra-vault"]);
  assert.equal(onlyClowder.repos[0].hasClowderMeta, true);
});

test("collaborators separate active members and pending invitations, map roles accurately, remove cancels invitations", async (t) => {
  const mock = await startMockGitHubApi(t);
  const admin = createGitHubApiClient({ token: "tok-admin", apiBaseUrl: mock.apiBaseUrl });
  const editor = createGitHubApiClient({ token: "tok-editor", apiBaseUrl: mock.apiBaseUrl });

  await admin.createPrivateRepo({ name: "collab-repo" });
  mock.repos.get("alice/collab-repo").collaborators.set("bob", "write");

  // Invite new collaborator dave with read role -> sends permission:"pull"
  const invited = await admin.setCollaboratorRole("alice", "collab-repo", "dave", "read");
  assert.equal(invited.invited, true);
  assert.equal(invited.role, "read");
  assert.ok(invited.invitationId);
  assert.equal(mock.requests.at(-1).body.permission, "pull");

  // Promote existing collaborator bob to admin -> sends permission:"admin"
  const promoted = await admin.setCollaboratorRole("alice", "collab-repo", "bob", "admin");
  assert.equal(promoted.invited, false);
  assert.equal(mock.requests.at(-1).body.permission, "admin");

  // Demote bob back to write -> sends permission:"push"
  await admin.setCollaboratorRole("alice", "collab-repo", "bob", "write");
  assert.equal(mock.requests.at(-1).body.permission, "push");

  // Admin lists both active collaborators and pending invitations cleanly separated
  const listAsAdmin = await admin.listCollaborators("alice", "collab-repo");
  assert.deepEqual(
    listAsAdmin.collaborators.map((m) => ({ login: m.login, role: m.role, clowderRole: m.clowderRole })),
    [
      { login: "alice", role: "admin", clowderRole: "owner" },
      { login: "bob", role: "write", clowderRole: "editor" },
    ],
  );
  assert.equal(listAsAdmin.pendingInvitations.length, 1);
  assert.equal(listAsAdmin.pendingInvitations[0].inviteeLogin, "dave");
  assert.equal(listAsAdmin.pendingInvitations[0].role, "read");
  assert.equal(listAsAdmin.pendingInvitations[0].clowderRole, "viewer");

  // Non-admin listing collaborators ignores 403 on /invitations and still returns active members
  const listAsEditor = await editor.listCollaborators("alice", "collab-repo");
  assert.equal(listAsEditor.collaborators.length, 2);
  assert.equal(listAsEditor.pendingInvitations.length, 0);

  // Remove pending invitee dave also revokes invitation
  const removedDave = await admin.removeCollaborator("alice", "collab-repo", "dave");
  assert.equal(removedDave.removed, true);
  assert.equal(removedDave.cancelledInvitationId, invited.invitationId);

  // Remove active collaborator bob
  await admin.removeCollaborator("alice", "collab-repo", "bob");
  const afterRemove = await admin.listCollaborators("alice", "collab-repo");
  assert.deepEqual(afterRemove.collaborators.map((m) => m.login), ["alice"]);
  assert.deepEqual(afterRemove.pendingInvitations, []);
});

test("rate-limit headers, 429 Retry-After, 403 X-RateLimit-Remaining:0, 401 auth_expired, redirects and path safety", async (t) => {
  const mock = await startMockGitHubApi(t);
  let unauthorizedCalled = 0;
  const client = createGitHubApiClient({
    token: "tok-admin",
    apiBaseUrl: mock.apiBaseUrl,
    onUnauthorized: () => {
      unauthorizedCalled += 1;
    },
  });

  await client.getViewer();
  const rl = client.getRateLimit();
  assert.equal(rl.limit, 5000);
  assert.equal(rl.remaining, 4999);
  assert.ok(rl.resetAt > Date.now());

  // 429 with Retry-After
  mock.overrides.nextRateLimitMode = "429";
  await assert.rejects(
    () => client.getViewer(),
    (err) => err instanceof GitHubApiError && err.code === "rate_limited" && err.status === 429 && err.retryAfter === 17,
  );

  // 403 with X-RateLimit-Remaining: 0 MUST surface as rate_limited even on putFile!
  mock.overrides.nextRateLimitMode = "403-zero";
  await assert.rejects(
    () => client.putFile("alice", "any-repo", ".clowder/meta.enc", "YQ==", "msg"),
    (err) =>
      err instanceof GitHubApiError &&
      err.code === "rate_limited" &&
      err.status === 403 &&
      err.retryAfter >= 1 &&
      Number.isFinite(err.rateLimitResetAt),
  );

  // Redirect refused
  mock.overrides.nextRateLimitMode = "redirect";
  await assert.rejects(
    () => client.getViewer(),
    (err) => err instanceof GitHubApiError && err.code === "bad_response" && err.status === 302,
  );

  // 401 invokes onUnauthorized with auth_expired
  const badClient = createGitHubApiClient({
    token: "tok-revoked",
    apiBaseUrl: mock.apiBaseUrl,
    onUnauthorized: () => {
      unauthorizedCalled += 1;
    },
  });
  await assert.rejects(
    () => badClient.getViewer(),
    (err) => err instanceof GitHubApiError && err.code === "auth_expired" && err.status === 401,
  );
  assert.equal(unauthorizedCalled, 1);

  // Missing token throws not_authenticated before touching network
  const unauthClient = createGitHubApiClient({ getToken: () => null, apiBaseUrl: mock.apiBaseUrl });
  await assert.rejects(
    () => unauthClient.getViewer(),
    (err) => err instanceof GitHubApiError && err.code === "not_authenticated",
  );

  // Empty repo getTree returns empty entries cleanly
  mock.initRepo({ owner: "alice", name: "empty-vault", empty: true });
  const emptyTree = await client.getTree("alice", "empty-vault", "main");
  assert.deepEqual(emptyTree, { commitSha: "", treeSha: "", branch: "main", truncated: false, entries: [] });

  // Path traversal, invalid base64, and slug injection blocked before hitting network
  for (const badPath of ["../secret", "/etc/passwd", "a/../b", "a\\b", ".clowder/", ""]) {
    assert.throws(() => validateRepoPath(badPath), (err) => err.code === "bad_input", badPath);
  }
  await assert.rejects(
    () => client.putFile("alice", "empty-vault", ".clowder/meta.enc", "not!!valid!!b64", "bad"),
    (err) => err instanceof GitHubApiError && err.code === "bad_input",
  );
  assert.equal(mapPermissionsToRole({ admin: true, push: true, pull: true }), "admin");
  assert.equal(mapPermissionsToRole({ admin: false, push: true, pull: true }), "write");
  assert.equal(mapPermissionsToRole({ admin: false, push: false, pull: true }), "read");
});

test("empty GitHub repo handles 409 on listCommits/getFile and 404 Branch not found on initial putFile", async (t) => {
  const mock = await startMockGitHubApi(t);
  const client = createGitHubApiClient({ token: "tok-admin", apiBaseUrl: mock.apiBaseUrl });

  mock.initRepo({ owner: "alice", name: "brand-new-empty", empty: true });

  // 1. listCommits on 0-commit repo returns empty list instead of throwing 409 conflict
  const commits = await client.listCommits("alice", "brand-new-empty", { branch: "main" });
  assert.deepEqual(commits, { commits: [], hasMore: false });

  // 2. getFile with allowMissing:true on 0-commit repo returns { exists: false } instead of throwing 409
  const missingMeta = await client.getFile("alice", "brand-new-empty", ".clowder/meta.enc", "main", {
    allowMissing: true,
  });
  assert.deepEqual(missingMeta, { exists: false, path: ".clowder/meta.enc" });

  // 3. putFile with branch:"main" on 0-commit repo gets 404 "Branch main not found" and retries without branch!
  const beforeRetryIdx = mock.requests.length;
  const firstPut = await client.putFile(
    "alice",
    "brand-new-empty",
    ".clowder/meta.enc",
    JSON.stringify({ v: 1 }),
    "Initial metadata",
    undefined,
    { branch: "main", encoding: "utf8" },
  );
  assert.equal(firstPut.path, ".clowder/meta.enc");
  assert.ok(firstPut.sha && firstPut.commitSha);
  const retryPuts = mock.requests.slice(beforeRetryIdx).filter((req) => req.method === "PUT");
  assert.equal(retryPuts.length, 2, "first PUT sends branch (404), retry omits branch (201)");
  assert.equal(retryPuts[0].body.branch, "main");
  assert.equal(retryPuts[1].body.branch, undefined);

  // Subsequent PUT on the now-initialized repo succeeds on the first try with branch
  const afterInitIdx = mock.requests.length;
  const secondPut = await client.putFile(
    "alice",
    "brand-new-empty",
    ".clowder/members.json",
    JSON.stringify({ v: 1, members: [] }),
    "Add members",
    undefined,
    { branch: "main", encoding: "utf8" },
  );
  assert.equal(secondPut.path, ".clowder/members.json");
  const secondPuts = mock.requests.slice(afterInitIdx).filter((req) => req.method === "PUT");
  assert.equal(secondPuts.length, 1);
  assert.equal(secondPuts[0].body.branch, "main");

  // 4. putFile with isEmptyRepo:true omits branch upfront (zero 404s)
  mock.initRepo({ owner: "alice", name: "empty-upfront", empty: true });
  const upfrontIdx = mock.requests.length;
  const upfrontPut = await client.putFile(
    "alice",
    "empty-upfront",
    ".clowder/meta.enc",
    JSON.stringify({ v: 1 }),
    "Initial metadata",
    undefined,
    { branch: "main", encoding: "utf8", isEmptyRepo: true },
  );
  assert.equal(upfrontPut.path, ".clowder/meta.enc");
  const upfrontPuts = mock.requests.slice(upfrontIdx).filter((req) => req.method === "PUT");
  assert.equal(upfrontPuts.length, 1);
  assert.equal(upfrontPuts[0].body.branch, undefined);
});
