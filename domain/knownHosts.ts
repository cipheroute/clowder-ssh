import type { KnownHost } from "./models";
import { extractCertificatePublicKey } from "@/domain/sshPublicKey.shared.cjs";
import { sha256Bytes } from "./sha256"; // Fork (clowder projects): shared SHA-256

const normalizeHost = (value: string) => value.trim().toLowerCase();

const sameKnownHostSelector = (a: KnownHost, b: KnownHost) =>
  normalizeHost(a.hostname) === normalizeHost(b.hostname) &&
  a.port === b.port &&
  a.keyType === b.keyType;

export const upsertKnownHost = (
  knownHosts: KnownHost[],
  incoming: KnownHost,
): KnownHost[] => {
  const idIndex = knownHosts.findIndex((existing) => existing.id === incoming.id);
  const index = idIndex !== -1
    ? idIndex
    : knownHosts.findIndex((existing) => sameKnownHostSelector(existing, incoming));

  if (index === -1) {
    return [...knownHosts, incoming];
  }

  const existing = knownHosts[index];
  const updated: KnownHost = {
    ...existing,
    ...incoming,
    id: existing.id,
    discoveredAt: existing.discoveredAt,
    convertedToHostId: existing.convertedToHostId ?? incoming.convertedToHostId,
    lastSeen: incoming.lastSeen ?? incoming.discoveredAt,
  };

  return [
    ...knownHosts.slice(0, index),
    updated,
    ...knownHosts.slice(index + 1),
  ];
};

const SSH_KEY_TYPE_PREFIX = /^(?:ssh-|ecdsa-|sk-)/;

const stripPadding = (value: string) => value.replace(/=+$/g, "");

// Pure-JS SHA-256 used to migrate stored knownHosts records on hydration.
// crypto.subtle is async and would force the migration through useEffect; for
// a one-shot read-and-rewrite of a typically-small list, the sync path keeps
// the call sites simple. Runs at most a handful of times per app start.
// Fork (clowder projects): the implementation moved unchanged to
// domain/sha256.ts, shared with the project copy ids and item hashes.

const base64Decode = (value: string): Uint8Array | null => {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
};

const base64Encode = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};

/**
 * Compute the SHA-256 base64 fingerprint (no padding, no SHA256: prefix) from
 * a stored `publicKey` field. Mirrors `fingerprintFromPublicKey` in
 * electron/bridges/hostKeyVerifier.cjs so renderer-side migration produces the
 * same value the verifier compares against at connect time.
 */
export const fingerprintFromPublicKey = (publicKey: string | undefined | null): string => {
  if (typeof publicKey !== "string") return "";
  const trimmed = publicKey.trim();
  if (!trimmed) return "";

  if (/^SHA256:/i.test(trimmed)) {
    return stripPadding(trimmed.replace(/^SHA256:/i, ""));
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2 && SSH_KEY_TYPE_PREFIX.test(parts[0])) {
    const bytes = base64Decode(parts[1]);
    if (bytes) return stripPadding(base64Encode(sha256Bytes(extractCertificatePublicKey(bytes) || bytes)));
  }

  return stripPadding(trimmed);
};

const extractKeyTypeFromPublicKey = (publicKey: string | undefined | null): string => {
  if (typeof publicKey !== "string") return "";
  const first = publicKey.trim().split(/\s+/)[0] ?? "";
  return SSH_KEY_TYPE_PREFIX.test(first) ? first : "";
};

/**
 * Backfill missing `fingerprint` / `keyType` and migrate full-certificate
 * fingerprints to the underlying key when the certificate body is available.
 * Returns the same reference when nothing changes so callers can skip
 * persistence writes and React re-renders.
 */
export const normalizeKnownHost = (knownHost: KnownHost): KnownHost => {
  const hasFingerprint = typeof knownHost.fingerprint === "string" && knownHost.fingerprint.length > 0;
  const hasKeyType = typeof knownHost.keyType === "string"
    && knownHost.keyType.length > 0
    && knownHost.keyType !== "unknown";

  const parts = knownHost.publicKey?.trim().split(/\s+/) ?? [];
  const certBytes = /-cert-v0[01]@openssh\.com$/.test(parts[0]) && parts[1]
    ? base64Decode(parts[1]) : null;
  const legacyCertFingerprint = certBytes && extractCertificatePublicKey(certBytes)
    ? stripPadding(base64Encode(sha256Bytes(certBytes))) : "";
  const migrateCertificate = legacyCertFingerprint
    && stripPadding((knownHost.fingerprint ?? "").replace(/^SHA256:/i, "")) === legacyCertFingerprint;

  if (hasFingerprint && hasKeyType && !migrateCertificate) return knownHost;

  const derivedFingerprint = hasFingerprint && !migrateCertificate
    ? knownHost.fingerprint!
    : fingerprintFromPublicKey(knownHost.publicKey);
  const derivedKeyType = hasKeyType
    ? knownHost.keyType
    : extractKeyTypeFromPublicKey(knownHost.publicKey);

  const fingerprintChanged = derivedFingerprint && derivedFingerprint !== knownHost.fingerprint;
  const keyTypeChanged = derivedKeyType && derivedKeyType !== knownHost.keyType;
  if (!fingerprintChanged && !keyTypeChanged) return knownHost;

  return {
    ...knownHost,
    fingerprint: fingerprintChanged ? derivedFingerprint : knownHost.fingerprint,
    keyType: keyTypeChanged ? derivedKeyType : knownHost.keyType,
  };
};

/**
 * Normalize a whole list. Returns the same array reference when no entries
 * needed migration so referential-equality consumers (React.memo, prop
 * comparisons in TerminalLayer) don't re-render on every hydration.
 */
export const normalizeKnownHosts = (knownHosts: KnownHost[]): KnownHost[] => {
  let changed = false;
  const next = knownHosts.map((entry) => {
    const normalized = normalizeKnownHost(entry);
    if (normalized !== entry) changed = true;
    return normalized;
  });
  return changed ? next : knownHosts;
};

/** Minimal host-key shape shared by terminal / SFTP / port-forward verification. */
export type HostKeyInfoLike = {
  hostname: string;
  port?: number;
  keyType: string;
  fingerprint: string;
  publicKey?: string;
  knownHostId?: string;
};

/**
 * Create a KnownHost record from verified host-key info.
 * Call sites may supply a fallback port (e.g. the SSH host's configured port).
 */
export const createKnownHostFromHostKeyInfo = (
  hostKeyInfo: HostKeyInfoLike,
  options?: {
    defaultPort?: number;
    now?: number;
    idSuffix?: string;
  },
): KnownHost => {
  const now = options?.now ?? Date.now();
  const idSuffix = options?.idSuffix ?? Math.random().toString(36).slice(2, 11);
  return {
    id: hostKeyInfo.knownHostId || `kh-${now}-${idSuffix}`,
    hostname: hostKeyInfo.hostname,
    port: hostKeyInfo.port || options?.defaultPort || 22,
    keyType: hostKeyInfo.keyType,
    publicKey: hostKeyInfo.publicKey || `SHA256:${hostKeyInfo.fingerprint}`,
    fingerprint: hostKeyInfo.fingerprint,
    discoveredAt: now,
  };
};
