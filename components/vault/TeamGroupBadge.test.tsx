import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { GroupNode } from "../../types.ts";
import { HostTreeView } from "../HostTreeView.tsx";
import { isTeamGroupPath } from "./TeamGroupBadge.tsx";

const installLocalStorageMock = () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });
};

test("only the exact configured team group path gets the badge", () => {
  assert.equal(isTeamGroupPath("Freedom", "Freedom"), true);
  assert.equal(isTeamGroupPath(" Freedom/ ", "Freedom"), true);
  assert.equal(isTeamGroupPath("Freedom/eu", "Freedom"), false);
  assert.equal(isTeamGroupPath("Free", "Freedom"), false);
  assert.equal(isTeamGroupPath("Freedom", null), false);
  assert.equal(isTeamGroupPath("", "Freedom"), false);
});

const renderTree = (teamGroupPath: string | null) => {
  const child: GroupNode = { name: "eu", path: "Freedom/eu", children: {}, hosts: [], totalHostCount: 0 };
  const groupTree: GroupNode[] = [
    { name: "Freedom", path: "Freedom", children: { eu: child }, hosts: [], totalHostCount: 0 },
    { name: "Home", path: "Home", children: {}, hosts: [], totalHostCount: 0 },
  ];
  return renderToStaticMarkup(
    <HostTreeView
      groupTree={groupTree}
      hosts={[]}
      expandedPaths={new Set<string>(["Freedom"])}
      onTogglePath={() => undefined}
      onConnect={() => undefined}
      onEditHost={() => undefined}
      onDuplicateHost={() => undefined}
      onDeleteHost={() => undefined}
      onCopyCredentials={() => undefined}
      onNewGroup={() => undefined}
      onRenameGroup={() => undefined}
      onEditGroup={() => undefined}
      onDeleteGroup={() => undefined}
      moveHostToGroup={() => undefined}
      moveGroup={() => undefined}
      teamGroupPath={teamGroupPath}
    />,
  );
};

test("the host tree marks the team group row, not its subgroups or other groups", () => {
  installLocalStorageMock();

  const markup = renderTree("Freedom");
  assert.equal(markup.split('data-team-group-badge="true"').length - 1, 1);
  const labelIndex = markup.indexOf(">Freedom<");
  const badgeIndex = markup.indexOf('data-team-group-badge="true"');
  const editIndex = markup.indexOf('data-host-tree-group-edit-button="Freedom"');
  assert.ok(labelIndex >= 0 && badgeIndex > labelIndex && editIndex > badgeIndex);
  assert.ok(markup.indexOf('data-host-tree-group-edit-button="Freedom/eu"') > editIndex);

  assert.equal(renderTree(null).includes("data-team-group-badge"), false);
});
