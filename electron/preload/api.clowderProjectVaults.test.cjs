"use strict";

// Fork (clowder projects): sub-stage A1b of docs/clowder/projects-design.md
// (5.1), preload side. Before projects, preload sent every vaultId that was
// not "team" as a personal call; now one pattern decides and anything else
// throws before IPC.

const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { createPreloadApi } = require("./api.cjs");

const P_A = "paaaaaaaaaaaaaaa";
const P_B = "pbbbbbbbbbbbbbbb";
const SET = "netcatty:cloudSync:session:setPassword";
const GET = "netcatty:cloudSync:session:getPassword";
const CLEAR = "netcatty:cloudSync:session:clearPassword";
const AVAILABLE = "netcatty:cloudSync:session:passwordAvailable";
const AVAILABLE_TEAM = "netcatty:cloudSync:session:passwordAvailable:team";
const AVAILABLE_PROJECT = "netcatty:cloudSync:session:passwordAvailable:project";

function createApi() {
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invocations = [];
  ipcRenderer.invoke = (...args) => {
    ipcRenderer.invocations.push(args);
    return Promise.resolve(true);
  };
  return { ipcRenderer, api: createPreloadApi({ ipcRenderer, webUtils: {} }) };
}

const totalListeners = (emitter) =>
  emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);

test("preload: non-matching vault id throws, never treated as personal", () => {
  const bad = [
    null,
    "",
    "Team",
    "TEAM",
    "team ",
    "personal ",
    "Personal",
    "../x",
    "team/../a",
    "p123",
    "P" + "a".repeat(15),
    "p" + "a".repeat(16),
    "p" + "a".repeat(14) + "1",
    "pabc:defghijklmn",
    "unknown",
    0,
    false,
    {},
    ["team"],
  ];
  const { ipcRenderer, api } = createApi();
  const listenersBefore = totalListeners(ipcRenderer);
  for (const vaultId of bad) {
    const label = JSON.stringify(vaultId);
    assert.throws(() => api.cloudSyncSetSessionPassword("secret", vaultId), /Unsupported cloud sync vault id/, label);
    assert.throws(() => api.cloudSyncGetSessionPassword(vaultId), /Unsupported cloud sync vault id/, label);
    assert.throws(() => api.cloudSyncClearSessionPassword(vaultId), /Unsupported cloud sync vault id/, label);
    assert.throws(
      () => api.onCloudSyncSessionPasswordAvailable(() => {}, vaultId),
      /Unsupported cloud sync vault id/,
      label,
    );
  }
  // Nothing reached IPC and no listener was added, personal or otherwise.
  assert.deepEqual(ipcRenderer.invocations, []);
  assert.equal(totalListeners(ipcRenderer), listenersBefore);
  // The error never carries the value (a swapped argument could be a password).
  assert.throws(() => api.cloudSyncGetSessionPassword("hunter2-password"), (error) => {
    assert.equal(error.message.includes("hunter2"), false);
    return true;
  });
});

test("preload: personal and team IPC arguments unchanged, p… passes its id", async () => {
  const { ipcRenderer, api } = createApi();
  await api.cloudSyncSetSessionPassword("s1");
  await api.cloudSyncSetSessionPassword("s2", undefined);
  await api.cloudSyncSetSessionPassword("s3", "personal");
  await api.cloudSyncSetSessionPassword("s4", "team");
  await api.cloudSyncSetSessionPassword("s5", P_A);
  await api.cloudSyncGetSessionPassword();
  await api.cloudSyncGetSessionPassword("personal");
  await api.cloudSyncGetSessionPassword("team");
  await api.cloudSyncGetSessionPassword(P_B);
  await api.cloudSyncClearSessionPassword();
  await api.cloudSyncClearSessionPassword("team");
  await api.cloudSyncClearSessionPassword(P_A);
  assert.deepEqual(ipcRenderer.invocations, [
    // Personal: exactly the upstream arguments, no vaultId at all.
    [SET, "s1"],
    [SET, "s2"],
    [SET, "s3"],
    // Freedom: the 1.0.0 argument.
    [SET, "s4", "team"],
    [SET, "s5", P_A],
    [GET],
    [GET],
    [GET, "team"],
    [GET, P_B],
    [CLEAR],
    [CLEAR, "team"],
    [CLEAR, P_A],
  ]);
});

test("preload: passwordAvailable:project reaches only that project's subscribers, without payload", () => {
  const { ipcRenderer, api } = createApi();
  const listenersBefore = totalListeners(ipcRenderer);
  const calls = { personal: [], team: [], a: [], b: [] };
  const offPersonal = api.onCloudSyncSessionPasswordAvailable((...args) => calls.personal.push(args));
  const offTeam = api.onCloudSyncSessionPasswordAvailable((...args) => calls.team.push(args), "team");
  const offA = api.onCloudSyncSessionPasswordAvailable((...args) => calls.a.push(args), P_A);
  const offB = api.onCloudSyncSessionPasswordAvailable((...args) => calls.b.push(args), P_B);
  assert.equal(ipcRenderer.listenerCount(AVAILABLE), 1);
  assert.equal(ipcRenderer.listenerCount(AVAILABLE_TEAM), 1);
  assert.equal(ipcRenderer.listenerCount(AVAILABLE_PROJECT), 2);

  ipcRenderer.emit(AVAILABLE_PROJECT, { sender: "private" }, P_A);
  assert.deepEqual(calls, { personal: [], team: [], a: [[]], b: [] });
  ipcRenderer.emit(AVAILABLE_PROJECT, {}, P_B);
  ipcRenderer.emit(AVAILABLE_PROJECT, {}, "team");
  ipcRenderer.emit(AVAILABLE_PROJECT, {});
  ipcRenderer.emit(AVAILABLE_PROJECT, {}, "paaaaaaaaaaaaaaab");
  assert.deepEqual(calls, { personal: [], team: [], a: [[]], b: [[]] });

  // Personal and team events keep their own channels and carry nothing.
  ipcRenderer.emit(AVAILABLE, {}, P_A);
  ipcRenderer.emit(AVAILABLE_TEAM, {}, "must-not-forward");
  assert.deepEqual(calls, { personal: [[]], team: [[]], a: [[]], b: [[]] });

  offA();
  ipcRenderer.emit(AVAILABLE_PROJECT, {}, P_A);
  assert.deepEqual(calls.a, [[]]);
  assert.equal(ipcRenderer.listenerCount(AVAILABLE_PROJECT), 1);
  offB();
  offTeam();
  offPersonal();
  assert.equal(totalListeners(ipcRenderer), listenersBefore);
});
