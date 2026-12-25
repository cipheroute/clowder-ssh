/**
 * The cloud and master key fields of «Создать проект» and «Войти вручную»
 * (fork: Clowder projects, docs/clowder/projects-design.md 7.5, 10.2 A4).
 * Pure: the form's draft as the cloud of projectLifecycle.ts, the generated
 * master key, the file name of a project id.
 */

import { clowderProjectFileNameForUid } from '../../../domain/clowderProjects';
import type { S3Config, WebDAVAuthType, WebDAVConfig } from '../../../domain/sync';
import type { ProjectCloudInput } from './projectLifecycle';

/** Stage A: S3/B2 or WebDAV (№ 12). */
export type ProjectCloudProvider = 's3' | 'webdav';

export interface ProjectCloudDraft {
  provider: ProjectCloudProvider;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    forcePathStyle: boolean;
    allowInsecure: boolean;
  };
  webdav: {
    endpoint: string;
    authType: WebDAVAuthType;
    username: string;
    password: string;
    token: string;
    allowInsecure: boolean;
  };
}

export const EMPTY_PROJECT_CLOUD_DRAFT: ProjectCloudDraft = {
  provider: 's3',
  s3: {
    endpoint: '',
    region: '',
    bucket: '',
    prefix: '',
    accessKeyId: '',
    secretAccessKey: '',
    sessionToken: '',
    forcePathStyle: false,
    allowInsecure: false,
  },
  webdav: { endpoint: '', authType: 'basic', username: '', password: '', token: '', allowInsecure: false },
};

/** As the provider dialogs do: `https://` when no scheme. */
export function normalizeProjectCloudEndpoint(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export type ProjectCloudDraftResult =
  | { status: 'ok'; cloud: ProjectCloudInput }
  /** The key of the text: what is missing. */
  | { status: 'invalid'; key: 'projects.cloud.form.s3Required' | 'projects.cloud.form.webdavEndpoint' | 'projects.cloud.form.webdavCredentials' | 'projects.cloud.form.webdavToken' };

/** The draft as a project cloud, or what is missing. */
export function readProjectCloudDraft(draft: ProjectCloudDraft): ProjectCloudDraftResult {
  if (draft.provider === 's3') {
    const s3 = draft.s3;
    const endpoint = normalizeProjectCloudEndpoint(s3.endpoint);
    if (!endpoint || !s3.region.trim() || !s3.bucket.trim() || !s3.accessKeyId.trim() || !s3.secretAccessKey.trim()) {
      return { status: 'invalid', key: 'projects.cloud.form.s3Required' };
    }
    const config: S3Config = {
      endpoint,
      region: s3.region.trim(),
      bucket: s3.bucket.trim(),
      accessKeyId: s3.accessKeyId.trim(),
      secretAccessKey: s3.secretAccessKey.trim(),
      ...(s3.sessionToken.trim() ? { sessionToken: s3.sessionToken.trim() } : {}),
      ...(s3.prefix.trim() ? { prefix: s3.prefix.trim() } : {}),
      forcePathStyle: s3.forcePathStyle,
      allowInsecure: s3.allowInsecure,
    };
    return { status: 'ok', cloud: { provider: 's3', config } };
  }
  const webdav = draft.webdav;
  const endpoint = normalizeProjectCloudEndpoint(webdav.endpoint);
  if (!endpoint) return { status: 'invalid', key: 'projects.cloud.form.webdavEndpoint' };
  if (webdav.authType === 'token') {
    if (!webdav.token.trim()) return { status: 'invalid', key: 'projects.cloud.form.webdavToken' };
  } else if (!webdav.username.trim() || !webdav.password) {
    return { status: 'invalid', key: 'projects.cloud.form.webdavCredentials' };
  }
  const config: WebDAVConfig = {
    endpoint,
    authType: webdav.authType,
    ...(webdav.authType === 'token'
      ? { token: webdav.token.trim() }
      : { username: webdav.username.trim(), password: webdav.password }),
    allowInsecure: webdav.allowInsecure,
  };
  return { status: 'ok', cloud: { provider: 'webdav', config } };
}

/** Letters without look-alikes (no 0/O, 1/l/I). */
const KEY_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/**
 * «Сгенерировать» (7.5): 6 groups of 4 characters from a 32-letter alphabet
 * (120 bits), e.g. `k7mq-…`. `randomBytes` is the platform's CSPRNG.
 */
export function generateProjectMasterKey(
  randomBytes: (length: number) => Uint8Array = (length) => globalThis.crypto.getRandomValues(new Uint8Array(length)),
): string {
  const bytes = randomBytes(24);
  const chars = [...bytes].map((byte) => KEY_ALPHABET[byte % KEY_ALPHABET.length]);
  const groups: string[] = [];
  for (let index = 0; index < chars.length; index += 4) groups.push(chars.slice(index, index + 4).join(''));
  return groups.join('-');
}

/** The file name a project id has (`team` → Freedom's 1.0.0 file), or '' for an id that is not one. */
export function projectFileNameForId(uid: string): string {
  return clowderProjectFileNameForUid(uid.trim()) ?? '';
}
