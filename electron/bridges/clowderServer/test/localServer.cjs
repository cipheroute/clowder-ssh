"use strict";

// Test helper (not packaged: electron-builder skips **/test/**): a real
// clowder-server built from server/ and run on 127.0.0.1 with a throwaway
// data folder. Tests skip when Go is not installed.

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const SERVER_SOURCE = path.resolve(__dirname, "../../../../server");

let built = null;

function goAvailable() {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    return fs.existsSync(path.join(SERVER_SOURCE, "go.mod"));
  } catch {
    return false;
  }
}

/** node:test option: skip without Go. */
const needsGo = goAvailable() ? {} : { skip: "Go is not installed: no local clowder-server to test against" };

function buildServer() {
  if (built) return built;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-server-bin-"));
  const bin = path.join(dir, "clowder-server");
  execFileSync("go", ["build", "-ldflags", "-X main.version=0.0.0-test", "-o", bin, "./cmd/clowder-server"], {
    cwd: SERVER_SOURCE,
    stdio: ["ignore", "ignore", "inherit"],
  });
  built = bin;
  return bin;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitUp(url, child) {
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`clowder-server exited with ${child.exitCode}`);
    try {
      const res = await fetch(`${url}/v1/info`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("clowder-server did not start");
}

/**
 * Start a server; `t.after` stops it. Returns { url, data, setupCode(role) }.
 */
async function startLocalServer(t) {
  const bin = buildServer();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-server-data-"));
  const env = { ...process.env, CLOWDER_DATA: data };
  delete env.CLOWDER_URL;
  execFileSync(bin, ["migrate"], { env, stdio: "ignore" });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(bin, ["serve", "--listen", `127.0.0.1:${port}`], { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
    fs.rmSync(data, { recursive: true, force: true });
  });
  try {
    await waitUp(url, child);
  } catch (err) {
    err.message += `\n${stderr}`;
    throw err;
  }
  return {
    url,
    data,
    /** A one-time registration code from the CLI (what install.sh prints). */
    setupCode(role = "admin") {
      return execFileSync(bin, ["setup-code", "--role", role, "--plain"], { env, encoding: "utf8" }).trim();
    },
  };
}

module.exports = { needsGo, startLocalServer, buildServer };
