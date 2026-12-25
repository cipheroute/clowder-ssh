/**
 * Reuse of keys and identities only within their space (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.9, 10.2 A2d).
 *
 * `importOrReuseKey` (a local key file in the host editor) and the plugin
 * importer's merge look for the same path or content only among the keys
 * of the destination space: an existing project key is never reused for a
 * personal host (nor a personal key for a project host). An import creates
 * personal items by default; when its hosts land in a project group, the
 * round asks (3.6 п. 6). Until a project list is in force here everything
 * is reused as in 1.0.0.
 */

import {
  keySpaceFilter,
  PERSONAL_SPACE_ID,
  spaceOfCredentialHere,
  type ProjectSpace,
  type SpaceId,
} from '../../../domain/projectSpaces';
import type { Identity, SSHKey } from '../../../domain/models';
import { readProjectSpaces } from './projectSpaceState';

/** The keys `importOrReuseKey` may reuse for a host of `space`; undefined: every key (1.0.0). */
export function keyReuseFilterFor(
  space: SpaceId,
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): ((key: SSHKey) => boolean) | undefined {
  return keySpaceFilter(space, projects) ?? undefined;
}

/** The plugin importer's reuse (3.9): personal keys and identities only; {}: every one (1.0.0). */
export function personalImportReuse(projects: readonly ProjectSpace[] = readProjectSpaces()): {
  keys?: (key: SSHKey) => boolean;
  identities?: (identity: Identity) => boolean;
} {
  if (!projects.some((project) => project.listInForce !== false)) return {};
  return {
    keys: (key) => spaceOfCredentialHere('keys', key.id, projects) === PERSONAL_SPACE_ID,
    identities: (identity) => spaceOfCredentialHere('identities', identity.id, projects) === PERSONAL_SPACE_ID,
  };
}
