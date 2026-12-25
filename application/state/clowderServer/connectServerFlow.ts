/**
 * Fork (clowder server): the steps of «Подключить сервер» as a pure reducer
 * (docs/clowder/server-design.md 5.1, 5.5).
 *
 *   code ──inspected──▶ register ──registered──▶ recovery ──finish──▶ done
 *     ├──inspected (an invite to a server with an account here, B5)──▶ accept ──accepted──▶ done
 *     ├──choose login──▶ login ──loggedIn──────────────────────────▶ done
 *     └──choose recover▶ recover ──recovered──▶ recovery ──finish──▶ done
 *
 * The recovery code is shown once: the dialog cannot be closed on that step
 * until «Я сохранил код восстановления» is ticked, and the code leaves the
 * state when the flow finishes. Nothing can be closed while a request runs.
 */
import type { ClowderServerAccount, ClowderServerError, ClowderServerJoined } from '../../../domain/clowderServer/accounts';

export type ConnectFlowStep = 'code' | 'register' | 'accept' | 'login' | 'recover' | 'recovery' | 'done';

export interface ConnectFlowState {
  step: ConnectFlowStep;
  busy: boolean;
  error?: ClowderServerError;
  /** What the pasted code is (register step). */
  kind?: 'setup' | 'invite';
  url?: string;
  code?: string;
  /** B5: the account here an invite goes into (accept step). */
  serverId?: string;
  /** B5: the project the accepted invite joined (done). */
  joinedProject?: { projectId: string; name: string; keyUpload?: boolean };
  account?: ClowderServerAccount;
  joined?: ClowderServerJoined | null;
  recoveryCode?: string;
  /** The code comes with a failure: the server applied the request ("yes") or may have ("maybe"). */
  applied?: 'yes' | 'maybe';
  savedRecoveryCode: boolean;
  /** What the person was doing before the recovery step (titles). */
  origin?: 'register' | 'recover';
}

export type ConnectFlowAction =
  | { type: 'inspected'; kind: 'setup' | 'invite'; url: string; code: string; serverId?: string }
  | { type: 'accepted'; projectId: string; name: string; keyUpload?: boolean }
  | { type: 'choose'; step: 'login' | 'recover' }
  | { type: 'back' }
  /** The dialog opened again: a fresh flow (at «Войти» from an account card). */
  | { type: 'reset'; step?: 'login' }
  | { type: 'submit' }
  | { type: 'failed'; error: ClowderServerError; recoveryCode?: string; applied?: 'yes' | 'maybe' }
  | { type: 'registered'; account: ClowderServerAccount; recoveryCode: string; joined: ClowderServerJoined | null }
  | { type: 'loggedIn'; account: ClowderServerAccount }
  | { type: 'recovered'; account: ClowderServerAccount; recoveryCode: string }
  | { type: 'savedRecoveryCode'; saved: boolean }
  | { type: 'finish' };

export const initialConnectFlow = (): ConnectFlowState => ({ step: 'code', busy: false, savedRecoveryCode: false });

export function connectFlowReducer(state: ConnectFlowState, action: ConnectFlowAction): ConnectFlowState {
  if (action.type === 'reset') return action.step ? { ...initialConnectFlow(), step: action.step } : initialConnectFlow();
  // While a request runs only its answer lands.
  const answers: ConnectFlowAction['type'][] = ['inspected', 'failed', 'registered', 'loggedIn', 'recovered', 'accepted'];
  if (state.busy && !answers.includes(action.type)) return state;
  switch (action.type) {
    case 'inspected':
      return action.kind === 'invite' && action.serverId
        ? { ...initialConnectFlow(), step: 'accept', kind: action.kind, url: action.url, code: action.code, serverId: action.serverId }
        : { ...initialConnectFlow(), step: 'register', kind: action.kind, url: action.url, code: action.code };
    case 'accepted':
      return {
        ...state, busy: false, error: undefined, step: 'done',
        joinedProject: { projectId: action.projectId, name: action.name, ...(action.keyUpload ? { keyUpload: true } : {}) },
      };
    case 'choose':
      return { ...initialConnectFlow(), step: action.step };
    case 'back':
      return state.step === 'recovery' || state.step === 'done' ? state : initialConnectFlow();
    case 'submit':
      return { ...state, busy: true, error: undefined };
    case 'failed':
      if (action.recoveryCode) {
        // Nothing kept on this device, but the code may be the only way back in.
        return {
          ...state, busy: false, error: action.error, step: 'recovery', origin: state.step === 'recover' ? 'recover' : 'register',
          account: undefined, joined: null, recoveryCode: action.recoveryCode, applied: action.applied ?? 'maybe', savedRecoveryCode: false,
        };
      }
      return { ...state, busy: false, error: action.error };
    case 'registered':
      return {
        ...state, busy: false, error: undefined, step: 'recovery', origin: 'register',
        account: action.account, recoveryCode: action.recoveryCode, joined: action.joined, savedRecoveryCode: false,
      };
    case 'recovered':
      return {
        ...state, busy: false, error: undefined, step: 'recovery', origin: 'recover',
        account: action.account, recoveryCode: action.recoveryCode, joined: null, savedRecoveryCode: false,
      };
    case 'loggedIn':
      return { ...state, busy: false, error: undefined, step: 'done', account: action.account };
    case 'savedRecoveryCode':
      return state.step === 'recovery' ? { ...state, savedRecoveryCode: action.saved } : state;
    case 'finish':
      if (state.step === 'recovery' && !state.savedRecoveryCode) return state;
      return { ...state, step: 'done', recoveryCode: undefined };
    default:
      return state;
  }
}

/** The dialog may close (Esc, outside click, ✕): never mid-request, never over an unsaved recovery code. */
export function canCloseConnectFlow(state: ConnectFlowState): boolean {
  if (state.busy) return false;
  if (state.step === 'recovery') return state.savedRecoveryCode;
  return true;
}
