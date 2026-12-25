/**
 * Fork (clowder server): devices for end-to-end tests of server projects —
 * each with its own storage and its own main-process bridge, against a real
 * clowder-server on 127.0.0.1. Rounds of the devices run one after another:
 * `switchTo` swaps the window's storage and bridge.
 *
 * Importing this module gives the window an empty storage and bridge first:
 * some modules read the storage as they load (import them after this one).
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeCrypto from 'node:crypto';

import type { TeamSyncRunOptions } from '../../teamSyncRound.ts';

const require = createRequire(import.meta.url);
const bridgeModule = require('../../../../electron/bridges/clowderServerBridge.cjs');
export const { needsGo, startLocalServer } = require('../../../../electron/bridges/clowderServer/test/localServer.cjs');

export class MemoryStorage {
  readonly map = new Map<string, string>();
  /** Keys whose writes fail (a full or broken storage). */
  readonly failing = new Set<string>();
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string) {
    if (this.failing.has(key)) throw new Error('QuotaExceededError');
    this.map.set(key, String(value));
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  get length() {
    return this.map.size;
  }
}

function fakeSafeStorage() {
  const key = nodeCrypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(text: string) {
      const iv = nodeCrypto.randomBytes(12);
      const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ct]);
    },
    decryptString(buf: Buffer) {
      const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

export type Vault = {
  hosts: Array<Record<string, unknown> & { id: string }>;
  keys: Array<Record<string, unknown> & { id: string }>;
  identities: unknown[];
  proxyProfiles: unknown[];
  snippets: unknown[];
  customGroups: string[];
  snippetPackages: string[];
  groupConfigs: unknown[];
};

export interface Device {
  name: string;
  storage: MemoryStorage;
  win: EventTarget & { netcatty: Record<string, (input?: unknown) => Promise<unknown>> };
  vault: Vault;
  call: (channel: string, input?: unknown) => Promise<Record<string, unknown>>;
  offline: boolean;
  /** Runs once, right before the next push goes to the server. */
  beforePush: (() => Promise<void>) | null;
  /** The next applies of a round that fail (a failed vault import). */
  failApplies: number;
}

/** A device with its own storage and bridge; every clowder:server:<name> is window.netcatty.clowderServer<Name>. */
export function makeDevice(name: string, userData: string): Device {
  const handlers = new Map<string, (event: unknown, input: unknown) => Promise<Record<string, unknown>>>();
  bridgeModule.registerHandlers({ handle: (channel: string, fn: never) => handlers.set(channel, fn) }, {
    app: { getPath: () => userData, getVersion: () => '1.1.1' },
    safeStorage: fakeSafeStorage(),
  });
  const call = (channel: string, input?: unknown) => handlers.get(`clowder:server:${channel}`)!({}, input);
  const device: Device = {
    name,
    storage: new MemoryStorage(),
    win: Object.assign(new EventTarget(), { netcatty: {} as Record<string, (input?: unknown) => Promise<unknown>> }),
    vault: { hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [] },
    call,
    offline: false,
    beforePush: null,
    failApplies: 0,
  };
  const offline = { ok: false, error: { code: 'network' } };
  for (const channel of handlers.keys()) {
    const short = channel.slice('clowder:server:'.length);
    device.win.netcatty[`clowderServer${short[0].toUpperCase()}${short.slice(1)}`] = (input) => call(short, input);
  }
  device.win.netcatty.clowderServerProjectPull = async (input) => (device.offline ? offline : call('projectPull', input));
  device.win.netcatty.clowderServerProjectPush = async (input) => {
    if (device.offline) return offline;
    const hook = device.beforePush;
    device.beforePush = null;
    if (hook) await hook();
    return call('projectPush', input);
  };
  return device;
}

export function switchTo(device: Device): void {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: device.storage });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: device.win });
}

// Some modules read the storage as they load: an empty window until a device is used.
Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: new MemoryStorage() });
Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { netcatty: {} }) });

/** One manual round of a project on `device` (the real round, the real bridge). */
export async function round(device: Device, projectId: string, answers: Partial<TeamSyncRunOptions> = {}) {
  const { runProjectSync } = await import('../projectSyncEnvironment.ts');
  switchTo(device);
  return runProjectSync(projectId as never, {
    ...answers,
    trigger: 'manual',
    getLocalData: () => device.vault as never,
    applyResult: async (result) => {
      if (device.failApplies > 0) {
        device.failApplies -= 1;
        throw new Error('The vault import failed');
      }
      device.vault = { ...device.vault, ...(result as unknown as Partial<Vault>) };
    },
  });
}

export const hostOf = (device: Device, id: string) => device.vault.hosts.find((host) => host.id === id);
export const setHost = (device: Device, id: string, patch: Record<string, unknown>) => {
  device.vault = { ...device.vault, hosts: device.vault.hosts.map((host) => (host.id === id ? { ...host, ...patch } : host)) };
};
export const newHost = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group: 'Infra', tags: [], os: 'linux', ...extra });

/** A personal sync on `device` brings `change` from another device of the account: the vault changes, the marks 3.22 are written. */
export async function personalSync(device: Device, change: () => void) {
  const { recordPersonalApplyMarks } = await import('../projectOtherDevice.ts');
  switchTo(device);
  const before = device.vault;
  change();
  recordPersonalApplyMarks(before as never, device.vault as never);
}

/** A temporary folder for the userData of the devices of one test. */
export function tempRoot(t: { after: (fn: () => void) => void }): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-server-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

export const deviceIn = (root: string, name: string): Device => makeDevice(name, fs.mkdtempSync(path.join(root, `${name}-`)));

/** A setup code pasted into «Подключить сервер». */
export const setupPaste = (url: string, code: string): string =>
  'clowder:setup:1:' + Buffer.from(JSON.stringify({ url, code })).toString('base64url');

/** A new account on `device` (setup code of `role`); its server id here. */
export async function registerOn(device: Device, server: { url: string; setupCode: (role: string) => string }, username: string, role = 'admin'): Promise<string> {
  const registered = await device.call('register', {
    code: setupPaste(server.url, server.setupCode(role)), username, displayName: username, password: `${username} password 1`, deviceName: device.name,
  });
  assert.equal(registered.ok, true, JSON.stringify(registered));
  return (registered.account as { serverId: string }).serverId;
}
