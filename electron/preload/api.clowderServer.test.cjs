"use strict";

// Fork (clowder server): the preload side of server accounts — one method per
// clowder:server:* channel, the input passed as is (main checks everything).

const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { createPreloadApi } = require("./api.cjs");

test("preload: clowderServer* methods invoke their clowder:server:* channel", async () => {
  const ipcRenderer = new EventEmitter();
  const calls = [];
  ipcRenderer.invoke = (...args) => {
    calls.push(args);
    return Promise.resolve({ ok: true });
  };
  const api = createPreloadApi({ ipcRenderer, webUtils: {} });
  const methods = {
    clowderServerList: ["list", undefined],
    clowderServerInspectCode: ["inspectCode", { text: "clowder:srv:1:x" }],
    clowderServerRegister: ["register", { code: "c", username: "u" }],
    clowderServerLogin: ["login", { url: "https://x.y" }],
    clowderServerRecover: ["recover", { url: "https://x.y" }],
    clowderServerChangePassword: ["changePassword", { serverId: "sabcdefghijklmno" }],
    clowderServerDevices: ["devices", { serverId: "sabcdefghijklmno" }],
    clowderServerRevokeDevice: ["revokeDevice", { serverId: "sabcdefghijklmno", deviceId: "d", lost: true }],
    clowderServerLogout: ["logout", { serverId: "sabcdefghijklmno" }],
    clowderServerRecoveryCode: ["recoveryCode", { serverId: "sabcdefghijklmno" }],
    clowderServerConfirmRecovery: ["confirmRecovery", { serverId: "sabcdefghijklmno" }],
    clowderServerDismissRejoin: ["dismissRejoin", { serverId: "sabcdefghijklmno" }],
    clowderServerProjects: ["projects", { serverId: "sabcdefghijklmno" }],
    clowderServerProjectCreate: ["projectCreate", { serverId: "sabcdefghijklmno", name: "P", spaceId: "pabcdefghijklmno" }],
    clowderServerProjectOpen: ["projectOpen", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32) }],
    clowderServerProjectPull: ["projectPull", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), since: 0 }],
    clowderServerProjectPush: ["projectPush", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), ops: [] }],
    // B5: members, roles, invites, the key change.
    clowderServerMembers: ["members", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32) }],
    clowderServerMemberRole: ["memberRole", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), accountId: "1".repeat(32), role: "viewer" }],
    clowderServerMemberRemove: ["memberRemove", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), accountId: "1".repeat(32) }],
    clowderServerLeave: ["leave", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32) }],
    clowderServerRotate: ["rotate", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32) }],
    clowderServerInvites: ["invites", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32) }],
    clowderServerInviteCreate: ["inviteCreate", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), role: "editor" }],
    clowderServerInviteRevoke: ["inviteRevoke", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), inviteId: "2".repeat(32) }],
    clowderServerInviteAccept: ["inviteAccept", { serverId: "sabcdefghijklmno", code: "clowder:srv:1:x" }],
    clowderServerLetRemovedBack: ["letRemovedBack", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), accountId: "1".repeat(32) }],
    clowderServerTrustMemberKey: ["trustMemberKey", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32), accountId: "1".repeat(32), fingerprint: "0000 1111 2222 3333 4444 5555 6666 7777" }],
    clowderServerForgetProject: ["forgetProject", { serverId: "sabcdefghijklmno", projectId: "0".repeat(32) }],
  };
  for (const [method, [channel, input]] of Object.entries(methods)) {
    assert.equal(typeof api[method], "function", method);
    assert.deepEqual(await api[method](input), { ok: true });
    assert.deepEqual(calls.pop(), input === undefined ? [`clowder:server:${channel}`] : [`clowder:server:${channel}`, input], method);
  }
  assert.deepEqual(Object.keys(api).filter((k) => k.startsWith("clowderServer")).sort(), Object.keys(methods).sort());
});
