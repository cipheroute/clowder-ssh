// Fork (clowder server): server accounts (B3), IPC clowder:server:* —
// electron/bridges/clowderServerBridge.cjs. Main checks every input and keeps
// tokens and keys; answers carry public data and codes to show once.
import type {
  ClowderServerAccount,
  ClowderServerDevice,
  ClowderServerJoined,
  ClowderServerResult,
} from "../../domain/clowderServer/accounts";
import type { ServerItemKind, ServerPulledItem, ServerPushOp } from "../../domain/clowderServer/projectItems";
import type {
  ClowderServerInviteView,
  ClowderServerMembersView,
  ClowderServerRotation,
} from "../../domain/clowderServer/members";

/** A project of the account as the server lists it (B4). */
interface ClowderServerProjectListed {
  projectId: string;
  role: "owner" | "editor" | "viewer";
  keyVersion: number;
  name: string;
  spaceId: string;
  [unknown: string]: unknown;
}

type ClowderServerRegisterInput = ({ code: string } | { url: string; setupCode: string }) & {
  username: string;
  displayName: string;
  password: string;
  deviceName: string;
};

declare global {
  interface NetcattyBridge {
    clowderServerList?(): Promise<ClowderServerResult<{ accounts: ClowderServerAccount[] }>>;
    /** `serverId`: an invite to a server this device has an account on (B5: it joins that account). */
    clowderServerInspectCode?(input: { text: string }): Promise<ClowderServerResult<{ kind: "setup" | "invite"; url: string; serverId?: string }>>;
    clowderServerRegister?(
      input: ClowderServerRegisterInput,
    ): Promise<ClowderServerResult<{ account: ClowderServerAccount; recoveryCode: string; joined: ClowderServerJoined | null }>>;
    clowderServerLogin?(input: {
      url: string;
      username: string;
      password: string;
      deviceName: string;
    }): Promise<ClowderServerResult<{ account: ClowderServerAccount; pinnedProjectIds?: string[] }>>;
    clowderServerRecover?(input: {
      url: string;
      username: string;
      recoveryCode: string;
      newPassword: string;
      deviceName: string;
    }): Promise<ClowderServerResult<{ account: ClowderServerAccount; recoveryCode: string; pinnedProjectIds?: string[] }>>;
    clowderServerChangePassword?(input: {
      serverId: string;
      currentPassword: string;
      newPassword: string;
      revokeOtherSessions: boolean;
    }): Promise<ClowderServerResult>;
    clowderServerDevices?(input: { serverId: string }): Promise<ClowderServerResult<{ devices: ClowderServerDevice[] }>>;
    clowderServerRevokeDevice?(input: { serverId: string; deviceId: string; lost: boolean }): Promise<ClowderServerResult>;
    /** `force`: forget the account even with project keys the server has not taken (they are lost). */
    /** `noSession`: no session on this device to end it with (an unreadable secret). */
    clowderServerLogout?(input: { serverId: string; force?: boolean }): Promise<ClowderServerResult<{ serverLoggedOut: boolean; noSession?: boolean }>>;
    /**
     * The recovery code kept until the person confirms it is saved (no_recovery_code when none,
     * recovery_code_void when a recovery since made it void; `unchecked`: the server did not answer).
     */
    clowderServerRecoveryCode?(input: { serverId: string }): Promise<ClowderServerResult<{ recoveryCode: string; unchecked?: boolean }>>;
    /** «Я сохранил»: the kept recovery code leaves this device. */
    clowderServerConfirmRecovery?(input: { serverId: string }): Promise<ClowderServerResult>;
    /** «Понятно»: forget the note about projects left after a key change. */
    clowderServerDismissRejoin?(input: { serverId: string }): Promise<ClowderServerResult>;
    // --- B4: the projects of an account (keys stay in main; items come decrypted) ---
    clowderServerProjects?(input: { serverId: string }): Promise<ClowderServerResult<{ projects: ClowderServerProjectListed[] }>>;
    clowderServerProjectCreate?(input: {
      serverId: string;
      name: string;
      spaceId: string;
    }): Promise<ClowderServerResult<{ project: { projectId: string; keyVersion: number } }>>;
    clowderServerProjectOpen?(input: {
      serverId: string;
      projectId: string;
    }): Promise<ClowderServerResult<{ project: { projectId: string; role: string; keyVersion: number; [unknown: string]: unknown } }>>;
    /** The changes after `since`, decrypted; `problem`: the first one that did not open (nothing after it). */
    clowderServerProjectPull?(input: { serverId: string; projectId: string; since: number; fresh?: boolean }): Promise<ClowderServerResult<{
      instanceId: string;
      role: string;
      keyVersion: number;
      items: ServerPulledItem[];
      next: number;
      projectSeq: number;
      complete: boolean;
      problem?: { itemId: string; revision: number; seq: number; reason: string };
    }>>;
    // --- B5: members, roles, invites, the key change ---
    clowderServerMembers?(input: { serverId: string; projectId: string; fresh?: boolean }): Promise<ClowderServerResult<ClowderServerMembersView>>;
    /** A change of who is an owner changes the key too (`rotated`, or `rotateError`: the flag stays on the server). */
    /** `confirmed`: the recipients of the next key the person saw (account id, fingerprint); anyone else — recipients_changed. */
    clowderServerMemberRole?(input: { serverId: string; projectId: string; accountId: string; role: string; confirmed: Array<{ accountId: string; fingerprint: string }> }): Promise<
      ClowderServerResult<{ rotated: ClowderServerRotation | null; rotateError?: { code: string; status?: number } }>
    >;
    clowderServerMemberRemove?(input: { serverId: string; projectId: string; accountId: string; confirmed: Array<{ accountId: string; fingerprint: string }> }): Promise<
      ClowderServerResult<{
        secrets?: {
          items: Array<{ kind: "hosts" | "keys" | "identities" | "proxyProfiles" | "groupConfigs"; id: string; label: string }>;
          complete: boolean;
        } | null;
        rotated: ClowderServerRotation | null;
        rotateError?: { code: string; status?: number };
      }>
    >;
    clowderServerLeave?(input: { serverId: string; projectId: string }): Promise<ClowderServerResult>;
    /** Names no new owner: the role «owner» chosen again on a member («Назвать в ключе») does. */
    clowderServerRotate?(input: {
      serverId: string;
      projectId: string;
      confirmed: Array<{ accountId: string; fingerprint: string }>;
    }): Promise<ClowderServerResult<{ rotated: ClowderServerRotation }>>;
    clowderServerInvites?(input: { serverId: string; projectId: string }): Promise<ClowderServerResult<{ invites: ClowderServerInviteView[] }>>;
    /** The code is shown once; nothing keeps it. */
    clowderServerInviteCreate?(input: { serverId: string; projectId: string; role: string }): Promise<
      ClowderServerResult<{ code: string; invite: { id: string; role: string; keyVersion: number; expiresAt: number } }>
    >;
    clowderServerInviteRevoke?(input: { serverId: string; projectId: string; inviteId: string }): Promise<ClowderServerResult>;
    /** Refused (invite_unknown_signer, invite_unsigned, invite_known_project): `projectId` names the project. */
    clowderServerInviteAccept?(input: { serverId: string; code: string }): Promise<ClowderServerResult<{
      joined: { projectId: string; role: "owner" | "editor" | "viewer"; keyVersion: number; invitedBy: string; name: string; spaceId: string; keyError?: string };
    }>>;
    /** «Приглашён снова»: a member removed from this device may get keys again (removed_still_listed names them). */
    clowderServerLetRemovedBack?(input: { serverId: string; projectId: string; accountId: string }): Promise<ClowderServerResult>;
    clowderServerTrustMemberKey?(input: { serverId: string; projectId: string; accountId: string; fingerprint: string }): Promise<ClowderServerResult>;
    /** «Забыть проект на этом устройстве»: its pins go; the next invite into it is a first contact. */
    clowderServerForgetProject?(input: { serverId: string; projectId: string }): Promise<ClowderServerResult>;
    /** One batch, all or nothing; `conflict` names the items with their revisions on the server. */
    clowderServerProjectPush?(input: { serverId: string; projectId: string; ops: ServerPushOp[] }): Promise<
      | ClowderServerResult<{ seq: number; results: Array<{ kind: ServerItemKind; key: string; revision: number; seq: number }> }>
      | ({ ok: false; error: { code: string; status?: number }; conflicts?: Array<{ kind: string; key: string; revision: number }> })
    >;
  }
}

export {};
