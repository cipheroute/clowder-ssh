import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Cloud } from "lucide-react";

import { ClowderTeamIcon } from "../../icons/ClowderIcons";
import type { PortForwardingRule } from "../../../domain/models";
import type { ProjectAIRules, ProjectSftpBookmark } from "../../../domain/projectCategories";
import type { SyncPayload } from "../../../domain/sync";
import {
  buildCloudSyncPayload,
  prepareSyncPayloadApply,
  getEffectivePortForwardingRulesForSync,
  prepareLocalVaultPayloadApply,
} from "../../../application/syncPayload";
import {
  applyProtectedSyncPayload,
  formatProtectiveBackupFailureMessage,
} from "../../../application/localVaultBackups";
import { buildTeamSyncLocalData } from "../../../application/state/teamSyncApply";
import { usePersonalApplyVault, withPersonalApplyMarks } from "../../../application/state/projects/projectOtherDevice"; // Fork (clowder projects, 3.22, 3.23)
import type { AiSessionSyncBaseline, SyncableVaultData } from "../../../application/syncPayload";
import { useI18n } from "../../../application/i18n/I18nProvider";
import { getEffectiveKnownHosts } from "../../../infrastructure/syncHelpers";
import { CloudSyncSettings } from "../../CloudSyncSettings";
import { ProjectsTab } from "../../projects/ProjectsTab"; // Fork (clowder projects, A4, 7.4): «Проекты»
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { useOptionalSettingsFocus } from "../SettingsFocusContext";
import { SettingsTabContent } from "../settings-ui";

// Fork (Clowder team sync): "Cloud sync" (personal, unchanged) and "Team".
type SyncSection = "personal" | "team";

export interface SettingsSyncTabProps {
  vault: SyncableVaultData;
  portForwardingRules?: PortForwardingRule[];
  sftpBookmarks?: ProjectSftpBookmark[];
  aiRules?: ProjectAIRules;
  settings?: SyncPayload["settings"];
  importDataFromString: (data: string) => void | Promise<void>;
  importPortForwardingRules: (rules: PortForwardingRule[]) => void;
  clearVaultData: () => void;
  onSettingsApplied?: () => void;
  /** Fork (Clowder team sync): this window's vault finished loading. */
  vaultReady?: boolean;
  /** Fork (clowder projects, 1.2): «Новая группа…» of «Создать проект» adds the group to this window's vault. */
  onCreateGroup?: (groupPath: string) => void;
}

export { buildTeamSyncLocalData };

export default function SettingsSyncTab(props: SettingsSyncTabProps) {
  const {
    vault,
    portForwardingRules = [],
    sftpBookmarks,
    aiRules,
    settings,
    importDataFromString,
    importPortForwardingRules,
    clearVaultData,
    onSettingsApplied,
    vaultReady = false,
  } = props;
  const { t } = useI18n();
  const [section, setSection] = useState<SyncSection>("personal");
  const settingsFocus = useOptionalSettingsFocus();

  useEffect(() => {
    const request = settingsFocus?.request;
    if (request?.tab !== "sync" || !request.syncSubTab) return;
    setSection(request.syncSubTab === "team" ? "team" : "personal");
  }, [settingsFocus?.request]);

  const effectivePortForwardingRules = useMemo(
    () => getEffectivePortForwardingRulesForSync(portForwardingRules) ?? [],
    [portForwardingRules],
  );

  const getEffectivePortForwardingRules = useCallback((): PortForwardingRule[] => {
    return effectivePortForwardingRules;
  }, [effectivePortForwardingRules]);

  const onBuildPayload = useCallback((): Promise<SyncPayload> => {
    return buildCloudSyncPayload(vault, getEffectivePortForwardingRules());
  }, [vault, getEffectivePortForwardingRules]);

  const onBuildLocalPayload = useCallback(async (): Promise<SyncPayload> => {
    const effectiveKnownHosts = getEffectiveKnownHosts(vault.knownHosts);
    const { buildLocalVaultPayloadAsync } = await import('../../../application/syncPayload');
    return buildLocalVaultPayloadAsync(
      { ...vault, knownHosts: effectiveKnownHosts ?? [] },
      getEffectivePortForwardingRules(),
    );
  }, [vault, getEffectivePortForwardingRules]);

  // Fork (clowder projects, 3.22, 3.23): the three personal applies below go
  // through withPersonalApplyMarks — the vault replace lock (once each: it is
  // not re-entrant, so it wraps the protective apply) and the marks «с
  // другого устройства» written right before the apply.
  // The vault the marks compare with: none until this window's vault loaded,
  // and only once this window shows the last vault writes.
  const readPersonalApplyVault = usePersonalApplyVault(vaultReady ? vault : null);

  const onPrepareMigrationPayload = useCallback(
    async (payload: SyncPayload, aiSessionBaseline?: AiSessionSyncBaseline) => {
      const applyPreparedPayload = await prepareSyncPayloadApply(payload, {
        importVaultData: importDataFromString,
        importPortForwardingRules,
        onSettingsApplied,
      }, { currentHosts: vault.hosts, aiSessionBaseline });
      return () => withPersonalApplyMarks({ payload, readVault: readPersonalApplyVault }, applyPreparedPayload);
    },
    [importDataFromString, importPortForwardingRules, onSettingsApplied, readPersonalApplyVault, vault.hosts],
  );

  const applyPersonalPayload = useCallback(
    (
      payload: SyncPayload,
      aiSessionBaseline?: AiSessionSyncBaseline,
      commitReplica?: () => Promise<void>,
    ) =>
      withPersonalApplyMarks({ payload, readVault: readPersonalApplyVault }, () =>
        applyProtectedSyncPayload({
          buildPreApplyPayload: onBuildLocalPayload,
          prepareApply: async () => {
            const applyPreparedPayload = await prepareSyncPayloadApply(payload, {
              importVaultData: importDataFromString,
              importPortForwardingRules,
              onSettingsApplied,
            }, { currentHosts: vault.hosts, aiSessionBaseline });
            return async () => {
              await applyPreparedPayload();
              await commitReplica?.();
            };
          },
          translateProtectiveBackupFailure: (message) =>
            formatProtectiveBackupFailureMessage(t, message),
        }),
      ),
    [importDataFromString, importPortForwardingRules, onBuildLocalPayload, onSettingsApplied, readPersonalApplyVault, t, vault.hosts],
  );

  const onApplyPayload = useCallback(
    (payload: SyncPayload, aiSessionBaseline?: AiSessionSyncBaseline) =>
      applyPersonalPayload(payload, aiSessionBaseline),
    [applyPersonalPayload],
  );

  const onApplyConvergentPayload = useCallback(
    (
      payload: SyncPayload,
      commitReplica: () => Promise<void>,
      aiSessionBaseline?: AiSessionSyncBaseline,
    ) => applyPersonalPayload(payload, aiSessionBaseline, commitReplica),
    [applyPersonalPayload],
  );

  const onApplyLocalPayload = useCallback(
    (payload: SyncPayload) =>
      applyProtectedSyncPayload({
        buildPreApplyPayload: onBuildLocalPayload,
        prepareApply: () =>
          prepareLocalVaultPayloadApply(payload, {
            importVaultData: importDataFromString,
            importPortForwardingRules,
            onSettingsApplied,
          }),
        translateProtectiveBackupFailure: (message) =>
          formatProtectiveBackupFailureMessage(t, message),
      }),
    [importDataFromString, importPortForwardingRules, onBuildLocalPayload, onSettingsApplied, t],
  );

  const clearAllLocalData = useCallback(() => {
    clearVaultData();
    importPortForwardingRules([]);
  }, [clearVaultData, importPortForwardingRules]);

  return (
    <SettingsTabContent value="sync">
      <Tabs
        value={section}
        onValueChange={(value) => setSection(value as SyncSection)}
        className="space-y-6"
      >
        <TabsList>
          <TabsTrigger value="personal" className="gap-1.5">
            <Cloud size={14} />
            {t("teamSync.section.personal")}
          </TabsTrigger>
          <TabsTrigger value="team" className="gap-1.5">
            <ClowderTeamIcon size={15} />
            {t("teamSync.section.projects") /* Fork (clowder projects, A4, 7.4): the tab id stays "team" */}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="personal" className="mt-0">
          <CloudSyncSettings
            onBuildPayload={onBuildPayload}
            onBuildLocalPayload={onBuildLocalPayload as unknown as () => SyncPayload}
            onPrepareMigrationPayload={onPrepareMigrationPayload}
            onApplyPayload={onApplyPayload}
            onApplyConvergentPayload={onApplyConvergentPayload}
            onApplyLocalPayload={onApplyLocalPayload}
            onClearLocalData={clearAllLocalData}
          />
        </TabsContent>
        <TabsContent value="team" className="mt-0">
          <ProjectsTab
            vault={vault}
            portForwardingRules={effectivePortForwardingRules}
            sftpBookmarks={sftpBookmarks}
            aiRules={aiRules}
            settings={settings}
            importDataFromString={importDataFromString}
            importPortForwardingRules={importPortForwardingRules}
            onSettingsApplied={onSettingsApplied}
            onBuildLocalPayload={onBuildLocalPayload}
            vaultReady={vaultReady}
            onRestoreBackupPayload={onApplyLocalPayload} // Fork (clowder projects, A3a, 6.2)
            onCreateGroup={props.onCreateGroup} // Fork (clowder projects, 1.2 «Новая группа…»)
          />
        </TabsContent>
      </Tabs>
    </SettingsTabContent>
  );
}
