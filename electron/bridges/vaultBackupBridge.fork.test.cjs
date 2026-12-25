// Fork (Clowder team sync): team-sync protective backups ("before_team_sync")
// have their own cap and never evict the user's own restore points (BK1).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  TEAM_SYNC_BACKUP_MAX_COUNT,
  TEAM_SYNC_BACKUP_REASON,
  createVaultBackupService,
} = require("./vaultBackupBridge.cjs");

function createService(rootDir) {
  return createVaultBackupService({
    app: { getPath: () => rootDir },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
      decryptString: (buffer) => Buffer.from(buffer).toString("utf8").slice(4),
    },
    shell: { openPath: async () => "" },
  });
}

const payload = (id) => ({
  hosts: [{ id, label: id, hostname: id, username: "root", port: 22, os: "linux", group: "", tags: [], protocol: "ssh" }],
  keys: [],
  identities: [],
  snippets: [],
  customGroups: [],
  syncedAt: 1,
});

async function withService(run) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "netcatty-vault-backup-fork-"));
  try {
    await run(createService(rootDir));
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

test("BK1: team-sync backups keep their own small cap and never push out the user's restore points", async () => {
  assert.equal(TEAM_SYNC_BACKUP_REASON, "before_team_sync");
  assert.equal(TEAM_SYNC_BACKUP_MAX_COUNT, 5);
  await withService(async (service) => {
    for (let index = 0; index < 3; index += 1) {
      await service.createBackup({ payload: payload(`own-${index}`), reason: "before_restore", maxCount: 3 });
    }
    // Twenty teammate changes applied later.
    for (let index = 0; index < 20; index += 1) {
      const result = await service.createBackup({ payload: payload(`team-${index}`), reason: "before_team_sync", maxCount: 3 });
      assert.equal(result.backup.reason, "before_team_sync");
    }
    const listed = await service.listBackups();
    const own = listed.filter((item) => item.reason === "before_restore");
    const team = listed.filter((item) => item.reason === "before_team_sync");
    assert.equal(own.length, 3, "every restore point of the user is kept");
    assert.equal(team.length, TEAM_SYNC_BACKUP_MAX_COUNT, "only the newest team-sync backups are kept");
    const newestTeam = await service.readBackup({ id: team[0].id });
    assert.equal(newestTeam.payload.hosts[0].id, "team-19");

    // The retention setting trims the user's own backups only.
    const trimmed = await service.trimBackups({ maxCount: 1 });
    assert.equal(trimmed.deletedCount, 2);
    assert.equal(trimmed.keptCount, 1 + TEAM_SYNC_BACKUP_MAX_COUNT);
    const after = await service.listBackups();
    assert.equal(after.filter((item) => item.reason === "before_restore").length, 1);
    assert.equal(after.filter((item) => item.reason === "before_team_sync").length, TEAM_SYNC_BACKUP_MAX_COUNT);
  });
});

test("BK1: a restore point is never deduplicated against a team-sync backup (that cap may delete it)", async () => {
  await withService(async (service) => {
    const team = await service.createBackup({ payload: payload("same"), reason: "before_team_sync", maxCount: 20 });
    assert.equal(team.created, true);
    const own = await service.createBackup({ payload: payload("same"), reason: "before_restore", maxCount: 20 });
    assert.equal(own.created, true, "written although the newest (team) backup has the same content");
    assert.equal(own.backup.reason, "before_restore");
    const again = await service.createBackup({ payload: payload("same"), reason: "before_team_sync", maxCount: 20 });
    assert.equal(again.created, false, "team-sync backups still dedupe among themselves");
    assert.equal(again.backup.id, team.backup.id);
  });
});

// Fork (clowder projects, projects-design.md 5.2, 10.2 A1d): every project
// keeps its own five "before_team_sync" backups (`scope` = its local id).
test("6 team + 6 p… backups → 5 + 5 kept; backup without scope counts as team", async () => {
  const P = "paaaaaaaaaaaaaaa";
  await withService(async (service) => {
    // An old (1.0.0) Freedom backup: no scope.
    await service.createBackup({ payload: payload("team-0"), reason: "before_team_sync", maxCount: 3 });
    for (let index = 1; index < 6; index += 1) {
      // Freedom writes no scope; an explicit "team" is the same (stored without one).
      const scope = index === 1 ? "team" : undefined;
      const result = await service.createBackup({ payload: payload(`team-${index}`), reason: "before_team_sync", scope, maxCount: 3 });
      assert.equal("scope" in result.backup, false, "a Freedom backup carries no scope");
    }
    for (let index = 0; index < 6; index += 1) {
      const result = await service.createBackup({ payload: payload(`p-${index}`), reason: "before_team_sync", scope: P, maxCount: 3 });
      assert.equal(result.backup.scope, P);
    }
    const listed = await service.listBackups();
    const team = listed.filter((item) => item.reason === "before_team_sync" && !item.scope);
    const project = listed.filter((item) => item.reason === "before_team_sync" && item.scope === P);
    assert.equal(team.length, 5, "Freedom keeps its newest five");
    assert.equal(project.length, 5, "the project keeps its own newest five");
    assert.equal(listed.length, 10);
    // The oldest of each scope went: "team-0" (no scope, counted as team) and "p-0".
    const teamIds = await Promise.all(team.map(async (item) => (await service.readBackup({ id: item.id })).payload.hosts[0].id));
    const projectIds = await Promise.all(project.map(async (item) => (await service.readBackup({ id: item.id })).payload.hosts[0].id));
    assert.deepEqual(teamIds.sort(), ["team-1", "team-2", "team-3", "team-4", "team-5"]);
    assert.deepEqual(projectIds.sort(), ["p-1", "p-2", "p-3", "p-4", "p-5"]);

    // Dedupe stays within a scope: the same content in another project is written.
    const again = await service.createBackup({ payload: payload("p-5"), reason: "before_team_sync", scope: P, maxCount: 3 });
    assert.equal(again.created, false, "the same project's newest backup covers it");
    const other = await service.createBackup({ payload: payload("p-5"), reason: "before_team_sync", maxCount: 3 });
    assert.equal(other.created, true, "Freedom's backups are not covered by a project's");

    // A scope that is no project id is never stored; a scope on another reason neither.
    const bogus = await service.createBackup({ payload: payload("bogus"), reason: "before_team_sync", scope: "../x", maxCount: 3 });
    assert.equal("scope" in bogus.backup, false);
    const own = await service.createBackup({ payload: payload("own"), reason: "before_restore", scope: P, maxCount: 3 });
    assert.equal("scope" in own.backup, false);

    // The retention trim keeps 5 per scope as well.
    const trimmed = await service.trimBackups({ maxCount: 1 });
    assert.equal(trimmed.keptCount, 1 + 5 + 5);
    const after = await service.listBackups();
    assert.equal(after.filter((item) => item.reason === "before_team_sync" && !item.scope).length, 5);
    assert.equal(after.filter((item) => item.scope === P).length, 5);
  });
});

// Fork (clowder projects, projects-design.md 6.1 M3, 10.2 A2c MIG-10): the
// backup «Перед переходом на проекты» keeps its reason and is a restore point
// of the personal queue: team-sync backups never evict it.
test("A2c: a before_project_migration backup keeps its reason, takes no scope and outlives 6 team backups", async () => {
  const { PROJECT_MIGRATION_BACKUP_REASON } = require("./vaultBackupBridge.cjs");
  assert.equal(PROJECT_MIGRATION_BACKUP_REASON, "before_project_migration");
  await withService(async (service) => {
    const point = await service.createBackup({
      payload: payload("before-migration"),
      reason: "before_project_migration",
      scope: "paaaaaaaaaaaaaaa",
      maxCount: 20,
    });
    assert.equal(point.backup.reason, "before_project_migration");
    assert.equal("scope" in point.backup, false, "a personal restore point carries no team scope");
    for (let index = 0; index < 6; index += 1) {
      await service.createBackup({ payload: payload(`team-${index}`), reason: "before_team_sync", maxCount: 20 });
    }
    let listed = await service.listBackups();
    assert.equal(listed.filter((item) => item.reason === "before_team_sync").length, TEAM_SYNC_BACKUP_MAX_COUNT);
    assert.ok(listed.some((item) => item.id === point.backup.id), "not pushed out by the team backups");
    // It counts against (and is kept by) the user's retention setting.
    await service.createBackup({ payload: payload("own"), reason: "before_restore", maxCount: 20 });
    await service.trimBackups({ maxCount: 2 });
    listed = await service.listBackups();
    assert.ok(listed.some((item) => item.id === point.backup.id));
    await service.trimBackups({ maxCount: 1 });
    listed = await service.listBackups();
    assert.equal(listed.some((item) => item.id === point.backup.id), false, "the oldest personal restore point goes first");
    assert.equal(listed.filter((item) => item.reason === "before_team_sync").length, TEAM_SYNC_BACKUP_MAX_COUNT);
  });
});
