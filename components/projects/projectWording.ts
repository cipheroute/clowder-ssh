/**
 * Project wording (fork: Clowder projects, docs/clowder/projects-design.md
 * 7.4, 10.2 A8: the 1.1.0 text pass).
 *
 * A `p…` project's page is Freedom's 1.0.0 team page on that project's
 * channel, so it shows the same `teamSync.*` messages (the round, the
 * manager and the view build them). Freedom keeps the team wording of
 * 1.0.0; a `p…` project gets `projects.wording.<rest>` for every
 * `teamSync.<rest>` that has one («Синхронизация проекта», «Мастер-ключ
 * проекта», «Взять версию проекта», «В файле проекта…»). The other keys
 * pass through. The wording keys are in the fork locale chunks
 * (`locales/{en,ru}/teamSync.ts`), with the same placeholders.
 */
import { enTeamSyncMessages } from '../../application/i18n/locales/en/teamSync';
import { FREEDOM_PROJECT_ID } from '../../domain/clowderProjects';

const TEAM_PREFIX = 'teamSync.';
const WORDING_PREFIX = 'projects.wording.';

const WORDED = new Set(
  Object.keys(enTeamSyncMessages)
    .filter((key) => key.startsWith(WORDING_PREFIX))
    .map((key) => `${TEAM_PREFIX}${key.slice(WORDING_PREFIX.length)}`),
);

/** The key a `p…` project shows for `key`: its project wording when there is one, else `key`. */
export function projectWordingKey(key: string): string {
  return WORDED.has(key) ? `${WORDING_PREFIX}${key.slice(TEAM_PREFIX.length)}` : key;
}

/** `t` for a `p…` project's page: the team strings in project wording. */
export function withProjectWording<V>(t: (key: string, values?: V) => string): (key: string, values?: V) => string {
  return (key, values) => t(projectWordingKey(key), values);
}

/** `t` for `projectId`: Freedom as in 1.0.0, a `p…` project in project wording. */
export function translateForProject<V>(t: (key: string, values?: V) => string, projectId: string): (key: string, values?: V) => string {
  return projectId === FREEDOM_PROJECT_ID ? t : withProjectWording(t);
}
