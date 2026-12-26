import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import type { Host, ManagedSource } from "../../types";
import { toast } from "../ui/toast";
import { useProjectSpaceGuard } from "../projects/useProjectSpaceGuard"; // Fork (clowder projects, A2d, 3.15)

type DropTarget =
  | { kind: "root" }
  | { kind: "group"; path: string };

interface UseVaultGroupDragHandlersOptions {
  hosts: Host[];
  managedSources: ManagedSource[];
  onUnmanageSource?: (sourceId: string) => void;
  onUpdateHosts: (hosts: Host[]) => void;
  onUpdateManagedSources: (sources: ManagedSource[]) => void;
  t: (key: string, values?: Record<string, unknown>) => string;
}

export function useVaultGroupDragHandlers({
  hosts,
  managedSources,
  onUnmanageSource,
  onUpdateHosts,
  onUpdateManagedSources,
  t,
}: UseVaultGroupDragHandlersOptions) {
  const [dragOverDropTarget, setDragOverDropTarget] = useState<DropTarget | null>(null);
  const spaceGuard = useProjectSpaceGuard(); // Fork (clowder projects, A2d)
  const latestHostsRef = useRef(hosts); // Fork (clowder projects, A2d): a move confirmed in the window uses the hosts of then
  latestHostsRef.current = hosts;
  
  const [confirmedDropTarget, setConfirmedDropTarget] = useState<DropTarget | null>(null);
  
  const dropTargetPulseTimeoutRef = useRef<number | null>(null);
  
  useEffect(() => {
      return () => {
        if (dropTargetPulseTimeoutRef.current !== null) {
          window.clearTimeout(dropTargetPulseTimeoutRef.current);
        }
      };
    }, []);
  
  const managedGroupPaths = useMemo(() => {
      return new Set(managedSources.map(s => s.groupName));
    }, [managedSources]);
  
  const isSameDropTarget = useCallback((a: DropTarget | null, b: DropTarget | null) => {
      if (!a || !b) return a === b;
      if (a.kind !== b.kind) return false;
      if (a.kind === "root") return true;
      if (b.kind === "root") return false;
      return a.path === b.path;
    }, []);
  
  const pulseDropTarget = useCallback((target: DropTarget) => {
      setConfirmedDropTarget(target);
      if (dropTargetPulseTimeoutRef.current !== null) {
        window.clearTimeout(dropTargetPulseTimeoutRef.current);
      }
      dropTargetPulseTimeoutRef.current = window.setTimeout(() => {
        setConfirmedDropTarget((current) => (isSameDropTarget(current, target) ? null : current));
        dropTargetPulseTimeoutRef.current = null;
      }, 900);
    }, [isSameDropTarget]);
  
  const setGroupDragOverDropTarget = useCallback((path: string | null) => {
      setDragOverDropTarget(path ? { kind: "group", path } : null);
    }, []);
  
  const moveHostsToGroupNow = useCallback((
    hostIds: ReadonlySet<string>,
    groupPath: string | null,
    inTargetSpace: (host: Host) => Host = (host) => host,
  ) => {
      const targetGroup = groupPath || "";
      const currentHosts = latestHostsRef.current; // Fork (clowder projects, A2d)
      const targetManagedSource = managedSources
        .filter(s => targetGroup === s.groupName || targetGroup.startsWith(s.groupName + "/"))
        .sort((a, b) => b.groupName.length - a.groupName.length)[0];
      let movedCount = 0;
      const updatedHosts = currentHosts.map(host => {
        if (!hostIds.has(host.id) || (host.group || "") === targetGroup) return host;
        movedCount += 1;
        const canBeManaged = !host.protocol || host.protocol === "ssh";
        return inTargetSpace({
          ...host,
          group: targetGroup,
          label: targetManagedSource && canBeManaged
            ? host.label.replace(/\s/g, '') : host.label,
          managedSourceId: targetManagedSource && canBeManaged ? targetManagedSource.id : undefined,
        });
      });
      setDragOverDropTarget(null);
      if (movedCount === 0) return;
      // Publish the entire selection once; repeated single-host updates would
      // each start from the same render snapshot and overwrite earlier moves.
      onUpdateHosts(updatedHosts);
      pulseDropTarget(groupPath ? { kind: "group", path: groupPath } : { kind: "root" });
      toast.success(t("vault.hosts.moveMultiple.success", {
        count: movedCount,
        group: groupPath || t("vault.hosts.allHosts"),
      }));
    }, [managedSources, onUpdateHosts, pulseDropTarget, t]);

  // Fork (clowder projects, A2d, 3.15): into a project always the window; its personal items are
  // copied into the project («Добавить в проект и переместить»); out of a project: personal copies (3.7).
  const moveHostsToGroup = useCallback((hostIds: ReadonlySet<string>, groupPath: string | null) => {
      const targetGroup = groupPath || "";
      const movingHosts = hosts.filter(
        (host) => hostIds.has(host.id) && (host.group || "") !== targetGroup,
      );
      if (movingHosts.length === 0) {
        setDragOverDropTarget(null);
        return;
      }
      const targetSpace = spaceGuard.spaceOfPath(targetGroup);
      const crossesSpace = movingHosts.some((host) => spaceGuard.spaceOfPath(host.group) !== targetSpace);
      if (!crossesSpace) {
        return moveHostsToGroupNow(hostIds, groupPath);
      }
      setDragOverDropTarget(null);
      void spaceGuard.move({ hosts: movingHosts, targetGroupPath: groupPath }).then((inTargetSpace) => {
        if (inTargetSpace) moveHostsToGroupNow(hostIds, groupPath, inTargetSpace);
      });
    }, [hosts, moveHostsToGroupNow, spaceGuard]);

  const moveHostToGroup = useCallback((hostId: string, groupPath: string | null) => {
      moveHostsToGroup(new Set([hostId]), groupPath);
    }, [moveHostsToGroup]);

  const getDropTargetClasses = (target: DropTarget) =>
      cn(
        isSameDropTarget(dragOverDropTarget, target) &&
          "!bg-[#e7ebf0] dark:!bg-white/[0.10]",
        isSameDropTarget(confirmedDropTarget, target) &&
          "!bg-[#dde3ea] dark:!bg-white/[0.14]",
      );
  
  const handleUnmanageGroup = useCallback((groupPath: string) => {
      const source = managedSources.find(s => s.groupName === groupPath);
      if (!source) return;
  
      // Clear managedSourceId from hosts first
      const updatedHosts = hosts.map(h =>
        h.managedSourceId === source.id
          ? { ...h, managedSourceId: undefined }
          : h
      );
      onUpdateHosts(updatedHosts);
  
      // Remove the source association without modifying the SSH config file
      // This preserves the user's file contents while stopping sync
      if (onUnmanageSource) {
        onUnmanageSource(source.id);
      } else {
        // Fallback if onUnmanageSource not available
        const updatedSources = managedSources.filter(s => s.id !== source.id);
        onUpdateManagedSources(updatedSources);
      }
  
      toast.success(t("vault.managedSource.unmanageSuccess"));
    }, [managedSources, hosts, onUpdateHosts, onUpdateManagedSources, onUnmanageSource, t]);

  return {
    getDropTargetClasses,
    handleUnmanageGroup,
    managedGroupPaths,
    moveHostToGroup,
    moveHostsToGroup,
    setDragOverDropTarget,
    setGroupDragOverDropTarget,
  };
}
