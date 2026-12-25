// Fork (clowder server, B4): a server project in the registry and its channel
// (projects-design.md 5.4, server-design.md 9).

import test from "node:test";
import assert from "node:assert/strict";

import {
  addClowderProject,
  addClowderServerProject,
  findClowderProjectEntry,
  listClowderBucketProjects,
  listClowderProjectEntries,
  listClowderSyncProjects,
  withClowderProjectName,
  withClowderServerProjectRole,
  type ClowderProject,
  type ClowderProjectsRegistry,
  type ClowderServerProject,
} from "./clowderProjects.ts";
import { isSameSyncVaultChannel, resolveSyncVault, SyncVaultResolveError } from "./syncVault.ts";

const P_A = "paaaaaaaaaaaaaaa";
const P_SRV = "psrvsrvsrvsrvsrv";
const SPACE = "pspacespacespace";
const SERVER_ID = "sabcdefghijklmno";
const PROJECT_ID = "0123456789abcdef0123456789abcdef";

const bucket = (id: string): ClowderProject => ({
  id: id as ClowderProject["id"], uid: id as ClowderProject["uid"], type: "bucket", name: id, fileName: `clowder-project-${id}.json`, createdAt: 1,
});

const serverProject = (extra: Record<string, unknown> = {}): ClowderServerProject => ({
  id: P_SRV, uid: SPACE, type: "server", name: "Проект 2", createdAt: 2,
  server: { serverId: SERVER_ID, projectId: PROJECT_ID, role: "editor" },
  ...extra,
} as ClowderServerProject);

const registryWith = (...projects: unknown[]): ClowderProjectsRegistry => ({ v: 1, projects });

test("a server entry is a project here: listed with the bucket projects in order, never as a bucket", () => {
  const registry = registryWith(bucket(P_A), serverProject());
  assert.deepEqual(listClowderProjectEntries(registry).map((entry) => entry.status), ["bucket", "server"]);
  assert.deepEqual(listClowderBucketProjects(registry).map((project) => project.id), [P_A]);
  assert.deepEqual(listClowderSyncProjects(registry).map((project) => [project.id, project.type]), [[P_A, "bucket"], [P_SRV, "server"]]);
  const entry = findClowderProjectEntry(registry, P_SRV);
  assert.equal(entry?.status, "server");
  assert.deepEqual(entry?.status === "server" ? entry.project.server : null, { serverId: SERVER_ID, projectId: PROJECT_ID, role: "editor" });
});

test("a malformed server entry is never used (and kept as is)", () => {
  const cases: unknown[] = [
    serverProject({ id: "team" }),
    serverProject({ uid: "team" }),
    serverProject({ uid: "nope" }),
    serverProject({ server: undefined }),
    serverProject({ server: { serverId: "s1", projectId: PROJECT_ID, role: "editor" } }),
    serverProject({ server: { serverId: SERVER_ID, projectId: "x", role: "editor" } }),
    serverProject({ server: { serverId: SERVER_ID, projectId: PROJECT_ID, role: "admin" } }),
    serverProject({ createdAt: undefined }),
    serverProject({ name: 5 }),
  ];
  for (const entry of cases) {
    const registry = registryWith(entry);
    assert.deepEqual(listClowderProjectEntries(registry).map((e) => e.status), ["invalid"], JSON.stringify(entry));
    assert.deepEqual(listClowderSyncProjects(registry), []);
    assert.throws(() => resolveSyncVault((entry as { id: string }).id === "team" ? P_SRV : P_SRV, registry), (error: unknown) =>
      error instanceof SyncVaultResolveError, JSON.stringify(entry));
  }
});

test("the channel of a server project: the device-local strings of its local id, the space of its uid, no clouds", () => {
  const registry = registryWith(serverProject());
  const channel = resolveSyncVault(P_SRV, registry);
  assert.equal(channel.kind, "project");
  assert.equal(channel.id, P_SRV);
  assert.equal(channel.uid, SPACE);
  assert.equal(channel.isFreedom, false);
  assert.deepEqual({ ...channel.server }, { serverId: SERVER_ID, projectId: PROJECT_ID });
  assert.deepEqual([...channel.builtinProviders], []);
  assert.equal(channel.managerStoragePrefix, `clowder_project_v1:${P_SRV}::`);
  assert.equal(channel.teamSyncConfigStorageKey, `clowder_project_local_v1:${P_SRV}::team_sync_config_v1`);
  assert.equal(channel.teamSyncAgreementStorageKey, `clowder_project_local_v1:${P_SRV}::team_sync_agreement_v1`);
  assert.equal(channel.projectLocalStoragePrefix, `clowder_project_local_v1:${P_SRV}::`);
  assert.deepEqual({ ...channel.teamBackup }, { reason: "before_team_sync", scope: P_SRV });
  // Bucket channels carry no server link (the golden strings are untouched).
  assert.equal("server" in resolveSyncVault(P_A, registryWith(bucket(P_A))), false);
  assert.equal("server" in resolveSyncVault("team", null), false);
  // The same local id as a bucket project and as a server project are different channels.
  const asBucket = resolveSyncVault(P_SRV, registryWith(bucket(P_SRV)));
  assert.equal(isSameSyncVaultChannel(asBucket, channel), false);
  const otherProject = resolveSyncVault(P_SRV, registryWith(serverProject({ server: { serverId: SERVER_ID, projectId: "f".repeat(32), role: "editor" } })));
  assert.equal(isSameSyncVaultChannel(otherProject, channel), false);
});

test("adding a server project: checked, once per server project and space; bucket adding refuses it", () => {
  const added = addClowderServerProject(registryWith(bucket(P_A)), serverProject());
  assert.deepEqual(listClowderSyncProjects(added).map((project) => project.id), [P_A, P_SRV]);
  assert.throws(() => addClowderServerProject(added, serverProject()), /already in the registry/);
  assert.throws(() => addClowderServerProject(added, serverProject({ id: "pzzzzzzzzzzzzzzz" })), /already here/);
  assert.throws(() => addClowderServerProject(added, serverProject({ id: "pzzzzzzzzzzzzzzz", server: { serverId: SERVER_ID, projectId: "e".repeat(32), role: "owner" } })), /space/);
  assert.throws(() => addClowderServerProject(null, serverProject({ server: { serverId: SERVER_ID, projectId: "x", role: "owner" } })), TypeError);
  assert.throws(() => addClowderProject(null, serverProject() as unknown as ClowderProject), TypeError);
  const left = addClowderServerProject({ v: 1, projects: [], left: [P_SRV] }, serverProject());
  assert.equal(left.left, undefined, "joining again leaves `left`");
});

test("the name and role of a server project follow the server", () => {
  const registry = registryWith(serverProject());
  assert.equal((withClowderProjectName(registry, P_SRV, " Новое имя ")?.projects[0] as { name: string }).name, "Новое имя");
  const viewer = withClowderServerProjectRole(registry, P_SRV, "viewer");
  assert.deepEqual((viewer?.projects[0] as ClowderServerProject).server, { serverId: SERVER_ID, projectId: PROJECT_ID, role: "viewer" });
  assert.equal(withClowderServerProjectRole(registry, P_SRV, "editor"), null, "the same role: nothing to write");
  assert.equal(withClowderServerProjectRole(registry, P_SRV, "admin" as never), null);
  assert.equal(withClowderServerProjectRole(registryWith(bucket(P_A)), P_A, "viewer"), null);
});
