/**
 * The answers of one chain of manual rounds on a project page (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.4а, team-sync.md N5; A8
 * live4-2).
 *
 * The N5 answers («Объединить», «Взять версию проекта», the copies outside
 * the group) and the 3.4а answer («Взять версию проекта, мой — личной
 * копией») are two questions of one round: the round with one of them stops
 * at the other, and nothing is applied. Answered one at a time, each answer's
 * round asked the other question again — forever. So the page keeps the
 * answers of the round that stopped at one of these questions and carries
 * them into the next answer of the other question, for the same group: one
 * round then applies both. Any other outcome (applied, another question, an
 * error, a plain «Синхронизировать») ends the chain. So does any change of
 * this device's vault since the round that asked (g8-3): an answer given
 * before an edit never applies to that edit — the next round asks again.
 */
import { normalizeTeamGroupPath } from '../../../domain/teamSync';
import { TeamSyncSkippedError, type TeamSyncRunOptions, type TeamSyncSkipReason } from '../teamSyncRound';
import { isSameVaultData, type VaultReplaceCollections } from './vaultReplace';

/** The answers that compose: N5 (with its copies question) and 3.4а. */
export type ChainedRoundAnswers = Pick<TeamSyncRunOptions, 'teamMerge' | 'teamTake' | 'teamCopies' | 'teamKeepCollisions'>;

export interface ProjectRoundAnswerChain {
  /** The group the answers were given for (normalized). */
  groupPath: string;
  answers: ChainedRoundAnswers;
  /** g8-3: this device's vault as the round that asked saw it; the chain holds only while it is the same. */
  data?: Partial<VaultReplaceCollections>;
}

const N5_ANSWERS = ['teamMerge', 'teamTake', 'teamCopies'] as const;
const COLLISION_ANSWERS = ['teamKeepCollisions'] as const;
type ChainedKey = (typeof N5_ANSWERS)[number] | (typeof COLLISION_ANSWERS)[number];

/** The questions whose answers compose: a round that stopped at one of them keeps the chain. */
const CHAINED_QUESTIONS: ReadonlySet<TeamSyncSkipReason> = new Set<TeamSyncSkipReason>([
  'joinNeedsConfirmation',
  'copiesNeedConfirmation',
  'idCollision',
]);

const pick = (options: ChainedRoundAnswers, keys: readonly ChainedKey[]): ChainedRoundAnswers => {
  const picked: Record<string, unknown> = {};
  for (const key of keys) if (options[key]) picked[key] = options[key];
  return picked as ChainedRoundAnswers;
};

/** The one group of the chained answers in `options`, or null: none, or answers for different groups. */
function answeredGroup(options: ChainedRoundAnswers | undefined): string | null {
  if (!options) return null;
  const groups = new Set<string>();
  for (const key of [...N5_ANSWERS, ...COLLISION_ANSWERS]) {
    const answer = options[key];
    if (answer) groups.add(normalizeTeamGroupPath(answer.groupPath));
  }
  if (groups.size !== 1) return null;
  const [group] = groups;
  return group || null;
}

const hasAny = (options: ChainedRoundAnswers, keys: readonly ChainedKey[]): boolean =>
  keys.some((key) => Boolean(options[key]));

/**
 * The options of the next round: `options` (an answer the user just gave)
 * with the chain's answers to the OTHER question for the same group — the
 * N5 answers into a 3.4а answer, the 3.4а answer into an N5 answer. Anything
 * else is passed as it is. g8-3: `data` is this device's vault now; a chain
 * of a round that saw another vault carries nothing.
 */
export function withChainedRoundAnswers<O extends ChainedRoundAnswers>(
  chain: ProjectRoundAnswerChain | null,
  options: O | undefined,
  data?: Partial<VaultReplaceCollections>,
): O | undefined {
  if (!chain || !options) return options;
  if (chain.data && (!data || !isSameVaultData(chain.data, data))) return options;
  const group = answeredGroup(options);
  if (!group || group !== chain.groupPath) return options;
  const answersCollision = hasAny(options, COLLISION_ANSWERS);
  const answersN5 = hasAny(options, N5_ANSWERS);
  if (answersCollision && !answersN5) return { ...pick(chain.answers, N5_ANSWERS), ...options };
  if (answersN5 && !answersCollision) return { ...pick(chain.answers, COLLISION_ANSWERS), ...options };
  return options;
}

/**
 * The chain after a round run with `options`: its answers when it stopped at
 * N5, its copies question or 3.4а; null otherwise. `data`: this device's
 * vault the round ran on (g8-3).
 */
export function nextProjectRoundAnswerChain(
  options: ChainedRoundAnswers | undefined,
  error: unknown,
  data?: Partial<VaultReplaceCollections>,
): ProjectRoundAnswerChain | null {
  if (!(error instanceof TeamSyncSkippedError) || !CHAINED_QUESTIONS.has(error.reason)) return null;
  const groupPath = answeredGroup(options);
  if (!groupPath || !options) return null;
  return { groupPath, answers: pick(options, [...N5_ANSWERS, ...COLLISION_ANSWERS]), ...(data ? { data } : {}) };
}
