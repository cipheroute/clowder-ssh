import { ruMonitorMessages } from './ru/monitor';
import type { Messages } from './types';
import { ruCoreMessages } from './ru/core';
import { ruVaultMessages } from './ru/vault';
import { ruTerminalMessages } from './ru/terminal';
import { ruAiMessages } from './ru/ai';
import { ruSystemManagerMessages } from './ru/systemManager';
import { ruScriptsMessages } from './ru/scripts';
// Fork (Clowder team sync)
import { ruTeamSyncMessages } from './ru/teamSync';
// Fork (clowder server)
import { ruClowderServerMessages } from './ru/clowderServer';

export type { Messages } from './types';

const ru: Messages = {
  ...ruMonitorMessages,
  ...ruCoreMessages,
  ...ruVaultMessages,
  ...ruTerminalMessages,
  ...ruAiMessages,
  ...ruSystemManagerMessages,
  ...ruScriptsMessages,
  ...ruTeamSyncMessages,
  ...ruClowderServerMessages,
};

export default ru;
