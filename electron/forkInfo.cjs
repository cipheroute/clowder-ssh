"use strict";

/**
 * Clowder identity (main process). This build can replace upstream Netcatty in
 * place (same appId) and migrates <appData>/netcatty into <appData>/Clowder on
 * first start (see clowderDataMigration.cjs). Release and update targets point
 * exclusively to cipheroute/clowder-ssh; in-place auto-update stays disabled
 * while public builds are unsigned / ad-hoc signed.
 */
const FORK_INFO = Object.freeze({
  name: "clowder",
  owner: "cipheroute",
  repo: "clowder-ssh",
  repository: "cipheroute/clowder-ssh",
  releasesUrl: "https://github.com/cipheroute/clowder-ssh/releases",
  releasesApiUrl: "https://api.github.com/repos/cipheroute/clowder-ssh/releases/latest",
  issuesUrl: "https://github.com/cipheroute/clowder-ssh/issues",
  autoUpdateEnabled: false,
});

module.exports = { FORK_INFO };
