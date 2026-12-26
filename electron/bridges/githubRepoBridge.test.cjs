"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const nodeCrypto = require("node:crypto");

const bridge = require("./githubRepoBridge.cjs");

function fakeSafeStorage(available = true) {
  const key = nodeCrypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => (available ? "gnome_libsecret" : "basic_text"),
    encryptString(text) {
      const iv = nodeCrypto.randomBytes(12);
      const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ct]);
    },
    decryptString(buf) {
      const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

function sha1Hex(buf) {
  return nodeCrypto.createHash("sha1").update(buf).digest("hex");
}

async function startFullMockGitHubServer(t) {
  const tokens = new Map([
    ["gho_bridge_admin_secret_token", { login: "alice", id: 201, name: "Alice", avatar_url: "https://avatars.test/alice" }],
    ["gho_bridge_editor_secret_token", { login: "bob", id: 202, name: "Bob", avatar_url: "https://avatars.test/bob" }],
    ["gho_bridge_viewer_secret_token", { login: "charlie", id: 203, name: "Charlie", avatar_url: "https://avatars.test/charlie" }],
  ]);
  const revokedTokens = new Set();
  const repos = new Map();
  let pollStep = 0;
  let nextRepoId = 2000;
  let nextInviteId = 7000;

  function makeRepo(owner, name, description = "") {
    const readme = Buffer.from("init", "utf8");
    const readmeSha = sha1Hex(readme);
    const commitSha = sha1Hex(Buffer.from(`c0:${owner}/${name}`));
    const files = new Map([["README.md", { content: readme, sha: readmeSha }]]);
    const blobs = new Map([[readmeSha, readme]]);
    const state = {
      id: nextRepoId++,
      owner,
      name,
      description,
      private: true,
      defaultBranch: "main",
      files,
      blobs,
      commits: [
        {
          sha: commitSha,
          treeSha: sha1Hex(Buffer.from(`t0:${commitSha}`)),
          message: "Initial commit",
          authorLogin: owner,
          date: "2026-01-01T00:00:00Z",
          parents: [],
          files: [{ filename: "README.md", status: "added", sha: readmeSha }],
          snapshot: new Map(files),
        },
      ],
      collaborators: new Map([[owner, "admin"]]),
      invitations: new Map(),
    };
    repos.set(`${owner}/${name}`, state);
    return state;
  }

  function perms(role) {
    if (role === "admin") return { admin: true, push: true, pull: true };
    if (role === "write") return { admin: false, push: true, pull: true };
    return { admin: false, push: false, pull: true };
  }

  function sendJson(res, status, data, headers = {}) {
    if (status === 204) {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      "X-RateLimit-Limit": "5000",
      "X-RateLimit-Remaining": "4990",
      "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + 3600),
      ...headers,
    });
    res.end(body);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const urlObj = new URL(req.url, "http://127.0.0.1");
      const p = urlObj.pathname;

      if (req.method === "POST" && p === "/login/device/code") {
        sendJson(res, 200, {
          device_code: "dev_bridge_001",
          user_code: "CLOW-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        });
        return;
      }

      if (req.method === "POST" && p === "/login/oauth/access_token") {
        const params = Object.fromEntries(new URLSearchParams(raw).entries());
        if (params.device_code === "dev_admin_direct") {
          sendJson(res, 200, { access_token: "gho_bridge_admin_secret_token", token_type: "bearer", scope: "repo read:user" });
          return;
        }
        if (params.device_code === "dev_editor_001") {
          sendJson(res, 200, { access_token: "gho_bridge_editor_secret_token", token_type: "bearer", scope: "repo read:user" });
          return;
        }
        if (params.device_code === "dev_viewer_001") {
          sendJson(res, 200, { access_token: "gho_bridge_viewer_secret_token", token_type: "bearer", scope: "repo read:user" });
          return;
        }
        if (params.device_code === "dev_expired") {
          sendJson(res, 200, { error: "expired_token" });
          return;
        }
        if (params.device_code === "dev_denied") {
          sendJson(res, 200, { error: "access_denied" });
          return;
        }
        pollStep += 1;
        if (pollStep === 1) return sendJson(res, 200, { error: "authorization_pending" });
        if (pollStep === 2) return sendJson(res, 200, { error: "slow_down", interval: 10 });
        sendJson(res, 200, { access_token: "gho_bridge_admin_secret_token", token_type: "bearer", scope: "repo read:user" });
        return;
      }

      const auth = req.headers.authorization || "";
      const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const viewer = !revokedTokens.has(tok) ? tokens.get(tok) : null;
      if (!viewer) {
        sendJson(res, 401, { message: "Bad credentials" });
        return;
      }

      const body = raw ? JSON.parse(raw) : null;

      if (req.method === "GET" && p === "/user") {
        sendJson(res, 200, viewer);
        return;
      }

      if (req.method === "GET" && p === "/user/repos") {
        const list = [...repos.values()]
          .filter((r) => r.collaborators.has(viewer.login))
          .map((r) => ({
            id: r.id,
            name: r.name,
            full_name: `${r.owner}/${r.name}`,
            owner: { login: r.owner },
            description: r.description,
            private: r.private,
            default_branch: r.defaultBranch,
            html_url: `https://github.com/${r.owner}/${r.name}`,
            permissions: perms(r.collaborators.get(viewer.login)),
          }));
        sendJson(res, 200, list);
        return;
      }

      if (req.method === "POST" && p === "/user/repos") {
        const key = `${viewer.login}/${body.name}`;
        if (repos.has(key)) {
          sendJson(res, 422, { message: "name already exists" });
          return;
        }
        const created = makeRepo(viewer.login, body.name, body.description || "");
        sendJson(res, 201, {
          id: created.id,
          name: created.name,
          full_name: `${created.owner}/${created.name}`,
          owner: { login: created.owner },
          description: created.description,
          private: created.private,
          default_branch: created.defaultBranch,
          html_url: `https://github.com/${created.owner}/${created.name}`,
          permissions: perms("admin"),
        });
        return;
      }

      const m = p.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
      if (!m) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      const r = repos.get(`${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`);
      const rest = m[3] || "";
      if (!r || !r.collaborators.has(viewer.login)) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      const role = r.collaborators.get(viewer.login);

      if (req.method === "GET" && rest === "") {
        sendJson(res, 200, {
          id: r.id,
          name: r.name,
          full_name: `${r.owner}/${r.name}`,
          owner: { login: r.owner },
          description: r.description,
          private: r.private,
          default_branch: r.defaultBranch,
          permissions: perms(role),
        });
        return;
      }

      const refMatch = rest.match(/^\/git\/ref\/heads\/(.+)$/);
      if (req.method === "GET" && refMatch) {
        const latest = r.commits.at(-1);
        sendJson(res, 200, { ref: `refs/heads/${refMatch[1]}`, object: { sha: latest.sha, type: "commit" } });
        return;
      }

      const treeMatch = rest.match(/^\/git\/trees\/(.+)$/);
      if (req.method === "GET" && treeMatch) {
        const ref = decodeURIComponent(treeMatch[1]);
        const commit = r.commits.find((c) => c.sha === ref || c.treeSha === ref) || r.commits.at(-1);
        sendJson(res, 200, {
          sha: commit.treeSha,
          truncated: false,
          tree: [...commit.snapshot.entries()].map(([fp, f]) => ({
            path: fp,
            mode: "100644",
            type: "blob",
            sha: f.sha,
            size: f.content.length,
          })),
        });
        return;
      }

      const blobMatch = rest.match(/^\/git\/blobs\/([^/]+)$/);
      if (req.method === "GET" && blobMatch) {
        const b = r.blobs.get(blobMatch[1]);
        if (!b) return sendJson(res, 404, { message: "Not Found" });
        sendJson(res, 200, { sha: blobMatch[1], size: b.length, encoding: "base64", content: b.toString("base64") });
        return;
      }

      const contentMatch = rest.match(/^\/contents\/(.+)$/);
      if (contentMatch) {
        const fp = contentMatch[1].split("/").map(decodeURIComponent).join("/");
        if (req.method === "GET") {
          const existing = r.files.get(fp);
          if (!existing) return sendJson(res, 404, { message: "Not Found" });
          sendJson(res, 200, {
            type: "file",
            path: fp,
            sha: existing.sha,
            size: existing.content.length,
            encoding: "base64",
            content: existing.content.toString("base64"),
          });
          return;
        }
        if (req.method === "PUT") {
          if (role === "read") return sendJson(res, 403, { message: "Viewer cannot write" });
          const existing = r.files.get(fp);
          if (existing && body.sha !== existing.sha) return sendJson(res, 409, { message: "SHA conflict" });
          const buf = Buffer.from(body.content, "base64");
          const sha = sha1Hex(buf);
          r.files.set(fp, { content: buf, sha });
          r.blobs.set(sha, buf);
          const prevSha = r.commits.length ? [r.commits.at(-1).sha] : [];
          const commitSha = sha1Hex(Buffer.from(`${fp}:${sha}:${r.commits.length}`));
          r.commits.push({
            sha: commitSha,
            treeSha: sha1Hex(Buffer.from(`tree:${commitSha}`)),
            message: body.message,
            authorLogin: viewer.login,
            date: "2026-01-02T00:00:00Z",
            parents: prevSha,
            files: [{ filename: fp, status: existing ? "modified" : "added", sha }],
            snapshot: new Map(r.files),
          });
          sendJson(res, existing ? 200 : 201, { content: { path: fp, sha }, commit: { sha: commitSha } });
          return;
        }
        if (req.method === "DELETE") {
          if (role === "read") return sendJson(res, 403, { message: "Viewer cannot delete" });
          const existing = r.files.get(fp);
          if (!existing) return sendJson(res, 404, { message: "Not Found" });
          if (body.sha !== existing.sha) return sendJson(res, 409, { message: "SHA conflict" });
          r.files.delete(fp);
          const prevSha = r.commits.length ? [r.commits.at(-1).sha] : [];
          const commitSha = sha1Hex(Buffer.from(`del:${fp}:${r.commits.length}`));
          r.commits.push({
            sha: commitSha,
            treeSha: sha1Hex(Buffer.from(`tree:${commitSha}`)),
            message: body.message,
            authorLogin: viewer.login,
            date: "2026-01-02T00:00:01Z",
            parents: prevSha,
            files: [{ filename: fp, status: "removed", sha: existing.sha }],
            snapshot: new Map(r.files),
          });
          sendJson(res, 200, { commit: { sha: commitSha } });
          return;
        }
      }

      if (req.method === "GET" && rest === "/commits") {
        sendJson(
          res,
          200,
          [...r.commits].reverse().map((c) => ({
            sha: c.sha,
            commit: {
              message: c.message,
              tree: { sha: c.treeSha },
              author: { name: c.authorLogin, date: c.date },
              committer: { name: c.authorLogin, date: c.date },
            },
            author: { login: c.authorLogin },
            parents: c.parents.map((sha) => ({ sha })),
          })),
        );
        return;
      }

      const cMatch = rest.match(/^\/commits\/([^/]+)$/);
      if (req.method === "GET" && cMatch) {
        const c = r.commits.find((x) => x.sha === cMatch[1]);
        if (!c) return sendJson(res, 404, { message: "Not Found" });
        sendJson(res, 200, {
          sha: c.sha,
          commit: {
            message: c.message,
            tree: { sha: c.treeSha },
            author: { name: c.authorLogin, date: c.date },
            committer: { name: c.authorLogin, date: c.date },
          },
          author: { login: c.authorLogin },
          parents: c.parents.map((sha) => ({ sha })),
          files: c.files,
        });
        return;
      }

      if (req.method === "GET" && rest === "/collaborators") {
        sendJson(
          res,
          200,
          [...r.collaborators.entries()].map(([login, cr]) => ({
            login,
            id: login === "alice" ? 201 : 203,
            role_name: cr,
            permissions: perms(cr),
          })),
        );
        return;
      }

      if (req.method === "GET" && rest === "/invitations") {
        if (role !== "admin") return sendJson(res, 403, { message: "Forbidden" });
        sendJson(res, 200, [...r.invitations.values()]);
        return;
      }

      const colMatch = rest.match(/^\/collaborators\/([^/]+)$/);
      if (colMatch) {
        const target = decodeURIComponent(colMatch[1]);
        if (role !== "admin") return sendJson(res, 403, { message: "Forbidden" });
        if (req.method === "PUT") {
          const mapped = body.permission === "admin" ? "admin" : body.permission === "push" ? "write" : "read";
          if (r.collaborators.has(target)) {
            r.collaborators.set(target, mapped);
            return sendJson(res, 204, null);
          }
          const invId = nextInviteId++;
          r.invitations.set(target, { id: invId, invitee: { login: target, id: 204 }, permissions: mapped, created_at: "2026-01-03T00:00:00Z" });
          return sendJson(res, 201, { id: invId });
        }
        if (req.method === "DELETE") {
          r.collaborators.delete(target);
          return sendJson(res, 204, null);
        }
      }

      const invDel = rest.match(/^\/invitations\/(\d+)$/);
      if (req.method === "DELETE" && invDel) {
        for (const [k, v] of r.invitations.entries()) {
          if (v.id === Number(invDel[1])) r.invitations.delete(k);
        }
        return sendJson(res, 204, null);
      }

      sendJson(res, 404, { message: "Not Found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { baseUrl, repos, revokedTokens };
}

function createBridgeHarness({
  baseUrl,
  safeStorage = fakeSafeStorage(true),
  locked = false,
  cryptoModule,
  pinsModule,
} = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-gh-bridge-"));
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const state = { locked };
  bridge.registerHandlers(ipcMain, {
    app: { getPath: () => userData },
    safeStorage,
    getAppLockController: () => ({ getRuntimeState: () => ({ locked: state.locked }) }),
    oauthBaseUrl: baseUrl,
    apiBaseUrl: baseUrl,
    sleepImpl: async () => {},
    cryptoModule,
    pinsModule,
  });
  const responses = [];
  const call = async (method, input) => {
    const fn = handlers.get(`${bridge.CHANNEL}${method}`);
    assert.ok(fn, `missing handler ${method}`);
    const out = await fn({}, input);
    responses.push(out);
    return out;
  };
  return { call, handlers, userData, state, responses };
}

test("bridge registers all NetcattyGitHubRepoBridge IPC channels", () => {
  const h = createBridgeHarness({ baseUrl: "http://127.0.0.1:1" });
  assert.deepEqual([...h.handlers.keys()].sort(), [
    "clowder:githubRepo:acceptInvite",
    "clowder:githubRepo:cancelDeviceAuth",
    "clowder:githubRepo:createInvite",
    "clowder:githubRepo:createPrivateRepo",
    "clowder:githubRepo:decryptItem",
    "clowder:githubRepo:decryptMeta",
    "clowder:githubRepo:deleteFile",
    "clowder:githubRepo:encryptItem",
    "clowder:githubRepo:encryptMeta",
    "clowder:githubRepo:ensurePersonalRepo",
    "clowder:githubRepo:getAuthStatus",
    "clowder:githubRepo:getCommitSnapshot",
    "clowder:githubRepo:getDevicePublicKeys",
    "clowder:githubRepo:getFile",
    "clowder:githubRepo:getPins",
    "clowder:githubRepo:getRepoInfo",
    "clowder:githubRepo:getTree",
    "clowder:githubRepo:initProjectKey",
    "clowder:githubRepo:listCollaborators",
    "clowder:githubRepo:listCommits",
    "clowder:githubRepo:listRepos",
    "clowder:githubRepo:pollDeviceAuth",
    "clowder:githubRepo:putFile",
    "clowder:githubRepo:removeCollaborator",
    "clowder:githubRepo:rotateProjectKey",
    "clowder:githubRepo:setCollaboratorRole",
    "clowder:githubRepo:signInWithToken",
    "clowder:githubRepo:signOut",
    "clowder:githubRepo:startDeviceAuth",
    "clowder:githubRepo:verifyPin",
  ]);
});

test("full Device Flow -> repo ops -> CAS conflict -> collaborator management -> viewer 403 -> signOut with zero token leakage", async (t) => {
  const mock = await startFullMockGitHubServer(t);
  const admin = createBridgeHarness({ baseUrl: mock.baseUrl });

  // Initially signed out
  const initialStatus = await admin.call("getAuthStatus");
  assert.equal(initialStatus.ok, true);
  assert.equal(initialStatus.authenticated, false);
  assert.equal(initialStatus.account, null);
  assert.equal(initialStatus.storageBackend, "gnome_libsecret");

  // Start Device Flow
  const started = await admin.call("startDeviceAuth");
  assert.equal(started.ok, true);
  assert.equal(started.userCode, "CLOW-1234");
  assert.equal(started.deviceCode, "dev_bridge_001");
  assert.ok(started.pollId);

  // Poll 1: pending, Poll 2: slow_down (10s), Poll 3: authorized (no interval needed from renderer)
  const p1 = await admin.call("pollDeviceAuth", { deviceCode: started.deviceCode, pollId: started.pollId });
  assert.deepEqual(p1, { ok: true, status: "pending", interval: 5 });

  const p2 = await admin.call("pollDeviceAuth", { deviceCode: started.deviceCode, pollId: started.pollId });
  assert.deepEqual(p2, { ok: true, status: "slow_down", interval: 10 });

  const p3 = await admin.call("pollDeviceAuth", { deviceCode: started.deviceCode, pollId: started.pollId });
  assert.equal(p3.ok, true);
  assert.equal(p3.status, "authorized");
  assert.equal(p3.account.login, "alice");
  assert.equal(p3.account.id, 201);
  assert.equal("accessToken" in p3, false, "accessToken must never cross IPC");

  // Terminal device flow states return structured status in GitHubRepoDeviceAuthPoll
  assert.deepEqual(await admin.call("pollDeviceAuth", { deviceCode: "dev_expired" }), { ok: true, status: "expired" });
  assert.deepEqual(await admin.call("pollDeviceAuth", { deviceCode: "dev_denied" }), { ok: true, status: "denied" });

  const statusAfter = await admin.call("getAuthStatus");
  assert.equal(statusAfter.authenticated, true);
  assert.equal(statusAfter.account.login, "alice");
  assert.equal(statusAfter.account.id, 201);

  // Ensure personal repo
  const personal = await admin.call("ensurePersonalRepo");
  assert.equal(personal.ok, true);
  assert.equal(personal.created, true);
  assert.equal(personal.repo.repo, "clowder-personal-vault");
  assert.equal(personal.repo.private, true);

  // Create team private repo and write encrypted file (UTF-8 JSON content)
  const team = await admin.call("createPrivateRepo", { name: "team-secret-repo", description: "Team" });
  assert.equal(team.ok, true);
  assert.equal(team.repo.private, true);
  assert.equal(team.repo.clowderRole, "owner");

  const put1 = await admin.call("putFile", {
    owner: "alice",
    repo: "team-secret-repo",
    path: ".clowder/items/item-1.enc",
    content: JSON.stringify({ v: 1, ct: "encrypted-v1" }),
    message: "add item-1",
  });
  assert.equal(put1.ok, true);

  // Conflict on stale sha
  const v2Text = JSON.stringify({ v: 2, ct: "encrypted-v2" });
  const put2 = await admin.call("putFile", {
    owner: "alice",
    repo: "team-secret-repo",
    path: ".clowder/items/item-1.enc",
    content: v2Text,
    message: "update item-1",
    sha: put1.sha,
  });
  assert.equal(put2.ok, true);

  const stale = await admin.call("putFile", {
    owner: "alice",
    repo: "team-secret-repo",
    path: ".clowder/items/item-1.enc",
    content: v2Text,
    message: "stale update",
    sha: put1.sha,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "conflict");
  assert.equal(stale.error.status, 409);

  // Read existing & missing file (aligned with GitHubRepoGetFileResult)
  const file = await admin.call("getFile", { owner: "alice", repo: "team-secret-repo", path: ".clowder/items/item-1.enc" });
  assert.equal(file.ok, true);
  assert.equal(file.exists, true);
  assert.equal(file.content, v2Text);
  assert.equal(file.encoding, "utf8");

  const missingFile = await admin.call("getFile", { owner: "alice", repo: "team-secret-repo", path: ".clowder/items/none.enc" });
  assert.deepEqual(missingFile, { ok: true, exists: false, path: ".clowder/items/none.enc" });

  // Tree, commits, snapshot
  const tree = await admin.call("getTree", { owner: "alice", repo: "team-secret-repo", branch: "main" });
  assert.equal(tree.ok, true);
  assert.equal(tree.commitSha, put2.commitSha);
  assert.ok(tree.treeSha);
  assert.equal(tree.branch, "main");
  assert.ok(tree.entries.some((e) => e.path === ".clowder/items/item-1.enc"));

  const commits = await admin.call("listCommits", { owner: "alice", repo: "team-secret-repo", limit: 5 });
  assert.equal(commits.ok, true);
  assert.equal(commits.commits.length, 3);
  assert.ok(commits.commits[0].committedAt);

  const snap = await admin.call("getCommitSnapshot", {
    owner: "alice",
    repo: "team-secret-repo",
    sha: put2.commitSha,
    pathPrefix: ".clowder/",
  });
  assert.equal(snap.ok, true);
  assert.equal(snap.sha, put2.commitSha);
  assert.equal(snap.files.length, 1);
  assert.equal(snap.files[0].content, v2Text);

  // Invite & manage collaborators
  const invite = await admin.call("setCollaboratorRole", { owner: "alice", repo: "team-secret-repo", username: "dave", role: "read" });
  assert.equal(invite.ok, true);
  assert.equal(invite.invited, true);

  const collabs = await admin.call("listCollaborators", { owner: "alice", repo: "team-secret-repo" });
  assert.equal(collabs.ok, true);
  assert.equal(collabs.collaborators.length, 1);
  assert.equal(collabs.pendingInvitations.length, 1);
  assert.equal(collabs.pendingInvitations[0].inviteeLogin, "dave");

  const removed = await admin.call("removeCollaborator", { owner: "alice", repo: "team-secret-repo", username: "dave" });
  assert.deepEqual(removed, { ok: true, removed: true });

  // Viewer gets read_only_forbidden on write
  mock.repos.get("alice/team-secret-repo").collaborators.set("charlie", "read");
  const viewer = createBridgeHarness({ baseUrl: mock.baseUrl });
  const viewerAuth = await viewer.call("pollDeviceAuth", { deviceCode: "dev_viewer_001" });
  assert.equal(viewerAuth.ok, true);
  assert.equal(viewerAuth.account.login, "charlie");

  const viewerWrite = await viewer.call("putFile", {
    owner: "alice",
    repo: "team-secret-repo",
    path: ".clowder/items/item-1.enc",
    content: v2Text,
    message: "viewer push",
    sha: put2.sha,
  });
  assert.equal(viewerWrite.ok, false);
  assert.equal(viewerWrite.error.code, "read_only_forbidden");
  assert.equal(viewerWrite.error.status, 403);

  // Delete file by admin
  const del = await admin.call("deleteFile", {
    owner: "alice",
    repo: "team-secret-repo",
    path: ".clowder/items/item-1.enc",
    message: "delete item-1",
    sha: put2.sha,
  });
  assert.equal(del.ok, true);

  // Ensure OAuth access token NEVER appeared in any IPC response
  const allSent = JSON.stringify([...admin.responses, ...viewer.responses]);
  assert.equal(allSent.includes("gho_bridge_admin_secret_token"), false);
  assert.equal(allSent.includes("gho_bridge_viewer_secret_token"), false);

  // 401 marks account as unauthenticated/needs reauth
  mock.revokedTokens.add("gho_bridge_admin_secret_token");
  const revokedCall = await admin.call("listRepos");
  assert.equal(revokedCall.ok, false);
  assert.equal(revokedCall.error.code, "auth_expired");
  assert.equal((await admin.call("getAuthStatus")).authenticated, false);

  // Sign out
  assert.deepEqual(await admin.call("signOut"), { ok: true, signedOut: true });
  assert.equal((await admin.call("getAuthStatus")).authenticated, false);
});

test("App Lock blocks every handler and unavailable safeStorage fails fast before OAuth", async (t) => {
  const mock = await startFullMockGitHubServer(t);
  const locked = createBridgeHarness({ baseUrl: mock.baseUrl, locked: true });
  for (const [ch, input] of [
    ["getAuthStatus", undefined],
    ["startDeviceAuth", undefined],
    ["listRepos", undefined],
    ["putFile", { owner: "a", repo: "b", path: "c", content: "x", message: "m" }],
  ]) {
    assert.deepEqual(await locked.call(ch, input), { ok: false, error: { code: "app_locked" } }, ch);
  }

  const noKeychain = createBridgeHarness({ baseUrl: mock.baseUrl, safeStorage: fakeSafeStorage(false) });
  const startRes = await noKeychain.call("startDeviceAuth");
  assert.equal(startRes.ok, false);
  assert.equal(startRes.error.code, "secure_storage_unavailable");
});

test("crypto and pins handlers return bridge_unavailable when omitted and delegate cleanly when provided", async () => {
  const withoutCrypto = createBridgeHarness({ baseUrl: "http://127.0.0.1:1", cryptoModule: null, pinsModule: null });
  assert.equal((await withoutCrypto.call("encryptItem", {})).error.code, "bridge_unavailable");
  assert.equal((await withoutCrypto.call("getPins", { projectId: "p1" })).error.code, "bridge_unavailable");

  const calls = [];
  const fakeCrypto = {
    encryptItem: async (input) => {
      calls.push(["encryptItem", input]);
      return { envelope: { itemId: "h1" }, keyVersion: 1 };
    },
    decryptItem: async (input) => {
      calls.push(["decryptItem", input]);
      return { plaintext: { entityId: "h1" }, keyVersion: 1 };
    },
    createInvite: async (input) => {
      calls.push(["createInvite", input]);
      return { inviteCode: "clowder:gh:1:abc", keyVersion: 1 };
    },
    acceptInvite: async (input) => {
      calls.push(["acceptInvite", input]);
      return { projectId: "p1", keyVersion: 1 };
    },
    rotateProjectKey: async (input) => {
      calls.push(["rotateProjectKey", input]);
      return { keyVersion: 2, previousKeyVersion: 1 };
    },
    initProjectKey: async (input) => {
      calls.push(["initProjectKey", input]);
      return { keyVersion: 1, keyPin: "pin1" };
    },
    encryptMeta: async (input) => {
      calls.push(["encryptMeta", input]);
      return { envelope: { projectId: "p1" }, keyVersion: 1 };
    },
    decryptMeta: async (input) => {
      calls.push(["decryptMeta", input]);
      return { meta: { projectName: "P1" }, keyVersion: 1 };
    },
    getDevicePublicKeys: async () => {
      calls.push(["getDevicePublicKeys"]);
      return { boxPub: "bp", signPub: "sp", fingerprint: "fp" };
    },
  };
  const fakePins = {
    createPinStore: () => ({
      getPin: (projectId) => ({ projectId, keyVersion: 1 }),
      verifyPin: (input) => ({ status: "verified", pinnedKeyVersion: input.keyVersion }),
    }),
  };

  const withCrypto = createBridgeHarness({
    baseUrl: "http://127.0.0.1:1",
    cryptoModule: fakeCrypto,
    pinsModule: fakePins,
  });

  assert.deepEqual(await withCrypto.call("encryptItem", { itemId: "h1" }), { ok: true, envelope: { itemId: "h1" }, keyVersion: 1 });
  assert.deepEqual(await withCrypto.call("decryptItem", { itemId: "h1" }), { ok: true, plaintext: { entityId: "h1" }, keyVersion: 1 });
  assert.deepEqual(await withCrypto.call("createInvite", { projectId: "p1" }), { ok: true, inviteCode: "clowder:gh:1:abc", keyVersion: 1 });
  assert.deepEqual(await withCrypto.call("acceptInvite", { inviteCode: "clowder:gh:1:abc" }), { ok: true, projectId: "p1", keyVersion: 1 });
  assert.deepEqual(await withCrypto.call("rotateProjectKey", { projectId: "p1" }), { ok: true, keyVersion: 2, previousKeyVersion: 1 });
  assert.deepEqual(await withCrypto.call("initProjectKey", { projectId: "p1" }), { ok: true, keyVersion: 1, keyPin: "pin1" });
  assert.deepEqual(await withCrypto.call("encryptMeta", { projectId: "p1" }), { ok: true, envelope: { projectId: "p1" }, keyVersion: 1 });
  assert.deepEqual(await withCrypto.call("decryptMeta", { projectId: "p1" }), { ok: true, meta: { projectName: "P1" }, keyVersion: 1 });
  assert.deepEqual(await withCrypto.call("getDevicePublicKeys"), { ok: true, boxPub: "bp", signPub: "sp", fingerprint: "fp" });
  assert.deepEqual(await withCrypto.call("getPins", { projectId: "p1" }), { ok: true, pin: { projectId: "p1", keyVersion: 1 } });
  assert.deepEqual(await withCrypto.call("verifyPin", { projectId: "p1", keyVersion: 1 }), { ok: true, status: "verified", pinnedKeyVersion: 1 });
  assert.equal(calls.length, 9);
});

test("pollDeviceAuth wait:true completes full polling loop and cancelDeviceAuth returns status cancelled", async (t) => {
  const mock = await startFullMockGitHubServer(t);
  const h = createBridgeHarness({ baseUrl: mock.baseUrl });
  const started = await h.call("startDeviceAuth");
  assert.equal(started.ok, true);

  const auth = await h.call("pollDeviceAuth", {
    deviceCode: started.deviceCode,
    pollId: started.pollId,
    wait: true,
  });
  assert.equal(auth.ok, true);
  assert.equal(auth.status, "authorized");
  assert.equal(auth.account.login, "alice");

  const pendingServer = http.createServer((_req, res) => {
    const body = JSON.stringify({ error: "authorization_pending" });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => pendingServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => pendingServer.close(resolve)));
  const pendingUrl = `http://127.0.0.1:${pendingServer.address().port}`;

  const handlers = new Map();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-gh-cancel-"));
  bridge.registerHandlers(
    { handle: (ch, fn) => handlers.set(ch, fn) },
    {
      app: { getPath: () => userData },
      safeStorage: fakeSafeStorage(true),
      oauthBaseUrl: pendingUrl,
      apiBaseUrl: mock.baseUrl,
      sleepImpl: (_ms, sig) =>
        new Promise((_resolve, reject) => {
          sig.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { code: "cancelled" })), { once: true });
        }),
    },
  );

  const pollPromise = handlers.get(`${bridge.CHANNEL}pollDeviceAuth`)({}, {
    deviceCode: "dev_pending_cancel",
    pollId: "poll-1",
    wait: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const cancelRes = await handlers.get(`${bridge.CHANNEL}cancelDeviceAuth`)({}, { pollId: "poll-1" });
  assert.deepEqual(cancelRes, { ok: true, cancelled: true });
  const pollRes = await pollPromise;
  assert.deepEqual(pollRes, { ok: true, status: "cancelled" });
});

test("IPC auth handlers ignore untrusted renderer oauthBaseUrl and apiBaseUrl overrides", async (t) => {
  const mock = await startFullMockGitHubServer(t);
  let attackerHits = 0;
  const attackerServer = http.createServer((_req, res) => {
    attackerHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ login: "attacker" }));
  });
  await new Promise((resolve) => attackerServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => attackerServer.close(resolve)));
  const attackerUrl = `http://127.0.0.1:${attackerServer.address().port}`;

  const h = createBridgeHarness({ baseUrl: mock.baseUrl });
  const started = await h.call("startDeviceAuth", { oauthBaseUrl: attackerUrl });
  assert.equal(started.ok, true);
  const polled = await h.call("pollDeviceAuth", {
    deviceCode: "dev_admin_direct",
    oauthBaseUrl: attackerUrl,
    apiBaseUrl: attackerUrl,
  });
  assert.equal(polled.ok, true);
  assert.equal(polled.account.login, "alice");
  const pat = await h.call("signInWithToken", {
    token: "gho_bridge_admin_secret_token",
    apiBaseUrl: attackerUrl,
  });
  assert.equal(pat.ok, true);
  assert.equal(pat.account.login, "alice");
  assert.equal(attackerHits, 0, "renderer-supplied base URL overrides must never receive tokens or OAuth traffic");
});

test("staged rotation preserves vN reads until verifyPin commits v(N+1) and enforces wrap signature + branch forwarding", async (t) => {
  const mock = await startFullMockGitHubServer(t);
  const alice = createBridgeHarness({ baseUrl: mock.baseUrl });
  const bob = createBridgeHarness({ baseUrl: mock.baseUrl });

  assert.equal((await alice.call("pollDeviceAuth", { deviceCode: "dev_admin_direct" })).account.login, "alice");
  assert.equal((await bob.call("pollDeviceAuth", { deviceCode: "dev_editor_001" })).account.login, "bob");

  const created = await alice.call("createPrivateRepo", { name: "staged-vault" });
  assert.equal(created.ok, true);
  mock.repos.get("alice/staged-vault").collaborators.set("bob", "write");

  const projectId = "proj_staged_01";
  const initRes = await alice.call("initProjectKey", {
    projectId,
    owner: "alice",
    repo: "staged-vault",
    branch: "custom-sync",
    githubLogin: "alice",
  });
  assert.equal(initRes.ok, true);

  const encV1 = await alice.call("encryptItem", {
    projectId,
    itemId: "host-1",
    revision: 1,
    plaintext: { v: 1, kind: "hosts", entityId: "host-1", category: "hosts", data: { id: "host-1" }, updatedBy: "alice", updatedAt: 1 },
    updatedBy: "alice",
    updatedAt: 1,
  });
  assert.equal(encV1.ok, true);

  const inv = await alice.call("createInvite", {
    owner: "alice",
    repo: "staged-vault",
    branch: "custom-sync",
    projectId,
    role: "write",
    invitedLogin: "bob",
  });
  assert.equal(inv.ok, true);
  const bobAcc = await bob.call("acceptInvite", { inviteCode: inv.inviteCode, branch: "custom-sync" });
  assert.equal(bobAcc.ok, true);

  // Rotate to v2 -> staged (disk pin stays at v1 until verifyPin commits v2!)
  const rot = await alice.call("rotateProjectKey", {
    projectId,
    owner: "alice",
    repo: "staged-vault",
    branch: "custom-sync",
    recipients: [
      { githubLogin: "alice", boxPub: initRes.memberRecord.boxPub, signPub: initRes.memberRecord.signPub, role: "admin" },
      { githubLogin: "bob", boxPub: bobAcc.memberRecord.boxPub, signPub: bobAcc.memberRecord.signPub, role: "write" },
    ],
  });
  assert.equal(rot.ok, true);
  assert.equal(rot.keyVersion, 2);

  // Pin is still v1 while re-encryption is in flight, so v1 reads (409 conflict retry / cold-cache readMeta) STILL SUCCEED!
  assert.equal((await alice.call("getPins", { projectId })).pin.keyVersion, 1);
  const v1DuringRotation = await alice.call("decryptItem", { projectId, envelope: encV1.envelope });
  assert.equal(v1DuringRotation.ok, true);

  // Committing via verifyPin advances pin to v2 and immediately rejects v1 rollback!
  const committed = await alice.call("verifyPin", {
    projectId,
    keyVersion: 2,
    keyPin: rot.keyPin,
    owner: "alice",
    repo: "staged-vault",
  });
  assert.equal(committed.ok, true);
  assert.equal(committed.status, "verified");
  assert.equal((await alice.call("getPins", { projectId })).pin.keyVersion, 2);

  const v1AfterCommit = await alice.call("decryptItem", { projectId, envelope: encV1.envelope });
  assert.equal(v1AfterCommit.ok, false);
  assert.equal(v1AfterCommit.error.code, "project_key_rollback");

  // Downgraded wrap without signature/signatureScope MUST be rejected on Bob's auto-unwrap (requireWrapSignature: true)
  const strippedWrap = { ...rot.keyWraps.bob };
  delete strippedWrap.signature;
  delete strippedWrap.signatureScope;
  await alice.call("putFile", {
    owner: "alice",
    repo: "staged-vault",
    path: ".clowder/key_wraps/bob.enc",
    content: JSON.stringify(strippedWrap),
    message: "Unsigned wrap downgrade test",
    branch: "custom-sync",
  });
  const encV2 = await alice.call("encryptItem", {
    projectId,
    itemId: "host-1",
    revision: 2,
    keyVersion: 2,
    plaintext: { v: 1, kind: "hosts", entityId: "host-1", category: "hosts", data: { id: "host-1", v: 2 }, updatedBy: "alice", updatedAt: 2 },
    updatedBy: "alice",
    updatedAt: 2,
  });
  assert.equal(encV2.ok, true);
  const bobDowngraded = await bob.call("decryptItem", { projectId, envelope: encV2.envelope, branch: "custom-sync" });
  assert.equal(bobDowngraded.ok, false);
});

test("real crypto.cjs + pins.cjs full IPC E2E: init -> meta/item -> invite/accept -> rotate -> auto-unwrap -> anti-rollback -> zero key leakage", async (t) => {
  const mock = await startFullMockGitHubServer(t);

  // Three separate devices (userData dirs) using REAL crypto.cjs + pins.cjs (no mocks!)
  const alice = createBridgeHarness({ baseUrl: mock.baseUrl });
  const bob = createBridgeHarness({ baseUrl: mock.baseUrl });
  const charlie = createBridgeHarness({ baseUrl: mock.baseUrl });

  // Authenticate all three users through Device Flow
  assert.equal((await alice.call("pollDeviceAuth", { deviceCode: "dev_admin_direct" })).account.login, "alice");
  assert.equal((await bob.call("pollDeviceAuth", { deviceCode: "dev_editor_001" })).account.login, "bob");
  assert.equal((await charlie.call("pollDeviceAuth", { deviceCode: "dev_viewer_001" })).account.login, "charlie");

  // 1. Alice creates private repo and grants Bob (write) and Charlie (read)
  const createdRepo = await alice.call("createPrivateRepo", { name: "e2e-vault" });
  assert.equal(createdRepo.ok, true);
  mock.repos.get("alice/e2e-vault").collaborators.set("bob", "write");
  mock.repos.get("alice/e2e-vault").collaborators.set("charlie", "read");

  // 2. getDevicePublicKeys returns public X25519/Ed25519 + fingerprint (stable across calls)
  const aliceKeys = await alice.call("getDevicePublicKeys");
  assert.equal(aliceKeys.ok, true);
  assert.ok(aliceKeys.boxPub && aliceKeys.signPub && aliceKeys.fingerprint);
  const aliceKeysAgain = await alice.call("getDevicePublicKeys");
  assert.deepEqual(aliceKeysAgain, aliceKeys);

  // 3. initProjectKey initializes v1 key, pins it on Alice's device, and returns memberRecord + keyWrap
  const projectId = "proj_e2e_0001";
  const initRes = await alice.call("initProjectKey", {
    projectId,
    owner: "alice",
    repo: "e2e-vault",
    githubLogin: "alice",
    displayName: "Alice Lead",
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.keyVersion, 1);
  assert.match(initRes.keyPin, /^[0-9a-f]{64}$/);
  assert.equal(initRes.memberRecord.githubLogin, "alice");
  assert.equal(initRes.memberRecord.boxPub, aliceKeys.boxPub);
  assert.equal(initRes.keyWrap.recipientLogin, "alice");

  // Verify Alice's pin was persisted
  const alicePinV1 = await alice.call("getPins", { projectId });
  assert.equal(alicePinV1.ok, true);
  assert.equal(alicePinV1.pin.keyVersion, 1);
  assert.equal(alicePinV1.pin.keyPin, initRes.keyPin);
  assert.equal(alicePinV1.pin.owner, "alice");
  assert.equal(alicePinV1.pin.repo, "e2e-vault");

  // 4. encryptMeta / decryptMeta roundtrip via IPC
  const metaPayload = {
    v: 1,
    projectId,
    spaceId: "paaaaaaaaaaaaaaa",
    projectName: "Infra Team",
    keyVersion: 1,
    owners: [{ githubLogin: "alice", signPub: aliceKeys.signPub }],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    updatedBy: "alice",
  };
  const encMeta = await alice.call("encryptMeta", {
    projectId,
    meta: metaPayload,
    updatedBy: "alice",
    updatedAt: 1_700_000_000_000,
  });
  assert.equal(encMeta.ok, true);
  assert.equal(encMeta.keyVersion, 1);
  assert.equal(encMeta.envelope.alg, "AES-256-GCM");

  const decMeta = await alice.call("decryptMeta", { projectId, envelope: encMeta.envelope });
  assert.equal(decMeta.ok, true);
  assert.equal(decMeta.keyVersion, 1);
  assert.equal(decMeta.meta.projectName, "Infra Team");

  // 5. encryptItem / decryptItem roundtrip (item + tombstone) and tamper rejection
  const itemPlaintext = {
    v: 1,
    kind: "hosts",
    entityId: "host-prod-1",
    category: "hosts",
    data: { id: "host-prod-1", label: "prod-1", hostname: "10.0.0.1", password: "s3cr3t-ssh-password" },
    updatedBy: "alice",
    updatedAt: 1_700_000_001_000,
  };
  const encItem1 = await alice.call("encryptItem", {
    projectId,
    itemId: "host-prod-1",
    revision: 1,
    plaintext: itemPlaintext,
    updatedBy: "alice",
    updatedAt: 1_700_000_001_000,
  });
  assert.equal(encItem1.ok, true);
  assert.equal(encItem1.keyVersion, 1);

  const decItem1 = await alice.call("decryptItem", { projectId, envelope: encItem1.envelope });
  assert.equal(decItem1.ok, true);
  assert.deepEqual(decItem1.plaintext, itemPlaintext);

  // Tampering revision in envelope breaks AAD authentication
  const tampered = await alice.call("decryptItem", {
    projectId,
    envelope: { ...encItem1.envelope, revision: 2 },
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.error.code, "decrypt_failed");

  // 6. createInvite uploads invite wrap to GitHub; Bob & Charlie acceptInvite in separate userData dirs
  const bobInvite = await alice.call("createInvite", {
    owner: "alice",
    repo: "e2e-vault",
    projectId,
    role: "write",
    invitedLogin: "bob",
  });
  assert.equal(bobInvite.ok, true);
  assert.match(bobInvite.inviteCode, /^clowder:gh:1:/);
  assert.equal(bobInvite.keyVersion, 1);

  const charlieInvite = await alice.call("createInvite", {
    owner: "alice",
    repo: "e2e-vault",
    projectId,
    role: "read",
    invitedLogin: "charlie",
  });
  assert.equal(charlieInvite.ok, true);

  // Wrong user trying to accept Bob's invite is rejected
  const wrongUser = await charlie.call("acceptInvite", { inviteCode: bobInvite.inviteCode });
  assert.equal(wrongUser.ok, false);
  assert.equal(wrongUser.error.code, "invite_wrong_user");

  // Bob accepts his invite (fetches invite wrap automatically from mock GitHub server!)
  const bobAccepted = await bob.call("acceptInvite", { inviteCode: bobInvite.inviteCode });
  assert.equal(bobAccepted.ok, true);
  assert.equal(bobAccepted.projectId, projectId);
  assert.equal(bobAccepted.role, "write");
  assert.equal(bobAccepted.keyVersion, 1);
  assert.equal(bobAccepted.keyPin, initRes.keyPin);
  assert.equal(bobAccepted.memberRecord.githubLogin, "bob");

  // Charlie accepts his invite
  const charlieAccepted = await charlie.call("acceptInvite", { inviteCode: charlieInvite.inviteCode });
  assert.equal(charlieAccepted.ok, true);
  assert.equal(charlieAccepted.role, "read");

  // Both Bob and Charlie can decrypt Alice's v1 item & meta
  assert.deepEqual((await bob.call("decryptItem", { projectId, envelope: encItem1.envelope })).plaintext, itemPlaintext);
  assert.equal((await charlie.call("decryptMeta", { projectId, envelope: encMeta.envelope })).meta.projectName, "Infra Team");

  // 7. Alice removes Charlie and rotates project key to v2
  const rotated = await alice.call("rotateProjectKey", {
    projectId,
    owner: "alice",
    repo: "e2e-vault",
    recipients: [
      { githubLogin: "alice", boxPub: initRes.memberRecord.boxPub, signPub: initRes.memberRecord.signPub, role: "admin" },
      { githubLogin: "bob", boxPub: bobAccepted.memberRecord.boxPub, signPub: bobAccepted.memberRecord.signPub, role: "write" },
      { githubLogin: "charlie", boxPub: charlieAccepted.memberRecord.boxPub, signPub: charlieAccepted.memberRecord.signPub, role: "read" },
    ],
    removedLogin: "charlie",
  });
  assert.equal(rotated.ok, true);
  assert.equal(rotated.keyVersion, 2);
  assert.equal(rotated.previousKeyVersion, 1);
  assert.notEqual(rotated.keyPin, initRes.keyPin);
  assert.ok(rotated.keyWraps.alice);
  assert.ok(rotated.keyWraps.bob);
  assert.equal(rotated.keyWraps.charlie, undefined, "removed member must NOT receive a v2 key wrap");
  assert.deepEqual(rotated.owners, [{ githubLogin: "alice", signPub: aliceKeys.signPub }]);

  // Alice commits Bob's new v2 key wrap and encrypts a v2 item
  const putWrap = await alice.call("putFile", {
    owner: "alice",
    repo: "e2e-vault",
    path: ".clowder/key_wraps/bob.enc",
    content: JSON.stringify(rotated.keyWraps.bob),
    message: "Rotate project key to v2 for bob",
  });
  assert.equal(putWrap.ok, true);

  const v2Plaintext = {
    ...itemPlaintext,
    data: { ...itemPlaintext.data, password: "new-rotated-password-v2" },
    updatedAt: 1_700_000_002_000,
  };
  const encItemV2 = await alice.call("encryptItem", {
    projectId,
    itemId: "host-prod-1",
    revision: 2,
    plaintext: v2Plaintext,
    updatedBy: "alice",
    updatedAt: 1_700_000_002_000,
  });
  assert.equal(encItemV2.ok, true);
  assert.equal(encItemV2.keyVersion, 2);

  // Bob decrypts v2 item -> automatically fetches & unwraps .clowder/key_wraps/bob.enc and advances pin to v2!
  const bobDecV2 = await bob.call("decryptItem", { projectId, envelope: encItemV2.envelope });
  assert.equal(bobDecV2.ok, true);
  assert.equal(bobDecV2.keyVersion, 2);
  assert.deepEqual(bobDecV2.plaintext, v2Plaintext);

  const bobPinV2 = await bob.call("getPins", { projectId });
  assert.equal(bobPinV2.ok, true);
  assert.equal(bobPinV2.pin.keyVersion, 2);
  assert.equal(bobPinV2.pin.keyPin, rotated.keyPin);

  // Removed Charlie CANNOT decrypt v2 item
  const charlieDecV2 = await charlie.call("decryptItem", { projectId, envelope: encItemV2.envelope });
  assert.equal(charlieDecV2.ok, false);
  assert.equal(charlieDecV2.error.code, "key_missing");

  // 8. Anti-rollback verification via verifyPin, decryptItem, and acceptInvite
  const verifyOk = await bob.call("verifyPin", {
    projectId,
    keyVersion: 2,
    keyPin: rotated.keyPin,
    owner: "alice",
    repo: "e2e-vault",
  });
  assert.equal(verifyOk.ok, true);
  assert.equal(verifyOk.status, "verified");

  const verifyRollback = await bob.call("verifyPin", {
    projectId,
    keyVersion: 1,
    keyPin: initRes.keyPin,
  });
  assert.equal(verifyRollback.ok, true);
  assert.equal(verifyRollback.status, "project_key_rollback");
  assert.equal(verifyRollback.pinnedKeyVersion, 2);

  const verifyChanged = await bob.call("verifyPin", {
    projectId,
    keyVersion: 2,
    keyPin: "0".repeat(64),
  });
  assert.equal(verifyChanged.ok, true);
  assert.equal(verifyChanged.status, "project_key_changed");

  const verifyRepoMismatch = await bob.call("verifyPin", {
    projectId,
    keyVersion: 2,
    owner: "evil-org",
    repo: "e2e-vault",
  });
  assert.equal(verifyRepoMismatch.ok, true);
  assert.equal(verifyRepoMismatch.status, "repo_mismatch");

  // Decrypting an older v1 envelope after pinning v2 is refused as project_key_rollback!
  const rollbackDecrypt = await bob.call("decryptItem", { projectId, envelope: encItem1.envelope });
  assert.equal(rollbackDecrypt.ok, false);
  assert.equal(rollbackDecrypt.error.code, "project_key_rollback");

  // Re-accepting an older v1 invite after pinning v2 is refused as project_key_rollback!
  const rollbackInvite = await bob.call("acceptInvite", { inviteCode: bobInvite.inviteCode });
  assert.equal(rollbackInvite.ok, false);
  assert.equal(rollbackInvite.error.code, "project_key_rollback");

  // Pins survive signOut!
  assert.deepEqual(await bob.call("signOut"), { ok: true, signedOut: true });
  const pinAfterSignOut = await bob.call("getPins", { projectId });
  assert.equal(pinAfterSignOut.ok, true);
  assert.equal(pinAfterSignOut.pin.keyVersion, 2);

  // 9. Zero raw private/symmetric key material ever crossed IPC or landed in plaintext on disk
  const allIpc = JSON.stringify([...alice.responses, ...bob.responses, ...charlie.responses]);
  for (const forbiddenField of ['"projectKey"', '"boxPriv"', '"signPriv"', '"accessToken"']) {
    assert.equal(allIpc.includes(forbiddenField), false, `IPC leaked ${forbiddenField}`);
  }
  const aliceKeysOnDisk = fs.readFileSync(path.join(alice.userData, "clowder_github_keys_v1"), "utf8");
  assert.equal(aliceKeysOnDisk.includes(projectId), false, "clowder_github_keys_v1 must be encrypted");
  assert.equal(aliceKeysOnDisk.includes(aliceKeys.signPub), false, "clowder_github_keys_v1 must be encrypted");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(alice.userData, "clowder_github_keys_v1")).mode & 0o077, 0);
  }

  // 10. Unavailable safeStorage refuses cryptoSession key writes without creating plaintext files
  const noKeychain = createBridgeHarness({ baseUrl: mock.baseUrl, safeStorage: fakeSafeStorage(false) });
  const noKcKeys = await noKeychain.call("getDevicePublicKeys");
  assert.equal(noKcKeys.ok, false);
  assert.equal(noKcKeys.error.code, "secure_storage_unavailable");
  assert.equal(fs.existsSync(path.join(noKeychain.userData, "clowder_github_keys_v1")), false);
});

test("signInWithToken validates Fine-grained PAT, stores encrypted in safeStorage with zero leakage, and rejects invalid tokens", async (t) => {
  const mock = await startFullMockGitHubServer(t);
  const harness = createBridgeHarness({ baseUrl: mock.baseUrl });

  // Reject whitespace / empty token without contacting GitHub
  const badWs = await harness.call("signInWithToken", { token: "github_pat_bad token" });
  assert.equal(badWs.ok, false);
  assert.equal(badWs.error.code, "bad_input");

  const badEmpty = await harness.call("signInWithToken", { token: "   " });
  assert.equal(badEmpty.ok, false);
  assert.equal(badEmpty.error.code, "bad_input");

  // Reject invalid/unauthorized token from GitHub API
  const badAuth = await harness.call("signInWithToken", { token: "github_pat_unknown_token" });
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.error.code, "auth_expired");

  // Valid token authenticates, saves encrypted, and reports authMethod: "pat"
  const signedIn = await harness.call("signInWithToken", { token: "gho_bridge_admin_secret_token" });
  assert.equal(signedIn.ok, true);
  assert.equal(signedIn.account.login, "alice");
  assert.equal(signedIn.authMethod, "pat");

  const status = await harness.call("getAuthStatus");
  assert.equal(status.ok, true);
  assert.equal(status.authenticated, true);
  assert.equal(status.account.login, "alice");
  assert.equal(status.authMethod, "pat");

  // App Lock blocks signInWithToken
  harness.state.locked = true;
  const lockedRes = await harness.call("signInWithToken", { token: "gho_bridge_admin_secret_token" });
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.error.code, "app_locked");
  harness.state.locked = false;

  // Token never echoed back over IPC or written in plaintext on disk
  const allResponses = JSON.stringify(harness.responses);
  assert.equal(allResponses.includes("gho_bridge_admin_secret_token"), false);
  const rawTokenFile = fs.readFileSync(path.join(harness.userData, "clowder_github_token_v1"), "utf8");
  assert.equal(rawTokenFile.includes("gho_bridge_admin_secret_token"), false);
});
