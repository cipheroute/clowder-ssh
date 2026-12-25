/**
 * Clowder identity, renderer side. Mirrors electron/forkInfo.cjs: all release,
 * repository, and issue links point exclusively to cipheroute/clowder-ssh.
 */
export const FORK_NAME = 'clowder';
export const FORK_OWNER = 'cipheroute';
export const FORK_REPO = 'clowder-ssh';
export const FORK_REPOSITORY = 'cipheroute/clowder-ssh';
export const FORK_REPO_URL = 'https://github.com/cipheroute/clowder-ssh';
export const FORK_AUTO_UPDATE_ENABLED = false;
/** Where Clowder builds are published (see .github/workflows/clowder-build.yml). */
export const FORK_RELEASES_URL = 'https://github.com/cipheroute/clowder-ssh/releases';
/** GitHub Releases API endpoint for Clowder update checks. */
export const FORK_RELEASES_API_URL = 'https://api.github.com/repos/cipheroute/clowder-ssh/releases/latest';
/** Where issues with Clowder builds are reported (Settings -> Application -> "Report a problem"). */
export const FORK_ISSUES_URL = 'https://github.com/cipheroute/clowder-ssh/issues';
