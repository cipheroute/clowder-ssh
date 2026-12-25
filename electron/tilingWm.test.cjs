"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { isLinuxTilingWm, resolveWindowMinSize } = require("./tilingWm.cjs");

test("isLinuxTilingWm detects Hyprland and other Linux tiling WMs", () => {
  assert.equal(
    isLinuxTilingWm("linux", { HYPRLAND_INSTANCE_SIGNATURE: "abc123" }),
    true,
  );
  assert.equal(
    isLinuxTilingWm("linux", { XDG_CURRENT_DESKTOP: "Hyprland" }),
    true,
  );
  assert.equal(
    isLinuxTilingWm("linux", { XDG_CURRENT_DESKTOP: "wlroots:sway" }),
    true,
  );
  assert.equal(
    isLinuxTilingWm("linux", { NIRI_SOCKET: "/run/user/1000/niri.sock" }),
    true,
  );
});

test("isLinuxTilingWm returns false on non-tiling Linux and non-Linux platforms", () => {
  assert.equal(
    isLinuxTilingWm("linux", { XDG_CURRENT_DESKTOP: "GNOME" }),
    false,
  );
  assert.equal(
    isLinuxTilingWm("linux", { XDG_CURRENT_DESKTOP: "KDE" }),
    false,
  );
  assert.equal(
    isLinuxTilingWm("win32", { HYPRLAND_INSTANCE_SIGNATURE: "abc123" }),
    false,
  );
  assert.equal(
    isLinuxTilingWm("darwin", { XDG_CURRENT_DESKTOP: "Hyprland" }),
    false,
  );
});

test("isLinuxTilingWm honors explicit CLOWDER_HIDE_WINDOW_CONTROLS override", () => {
  assert.equal(
    isLinuxTilingWm("linux", {
      XDG_CURRENT_DESKTOP: "GNOME",
      CLOWDER_HIDE_WINDOW_CONTROLS: "1",
    }),
    true,
  );
  assert.equal(
    isLinuxTilingWm("linux", {
      HYPRLAND_INSTANCE_SIGNATURE: "abc123",
      CLOWDER_HIDE_WINDOW_CONTROLS: "0",
    }),
    false,
  );
});

test("resolveWindowMinSize relaxes min dimensions on Linux tiling WMs only", () => {
  assert.deepEqual(
    resolveWindowMinSize({
      width: 1100,
      height: 640,
      tilingWidth: 380,
      tilingHeight: 320,
      platform: "linux",
      env: { HYPRLAND_INSTANCE_SIGNATURE: "sig" },
    }),
    { minWidth: 380, minHeight: 320 },
  );

  assert.deepEqual(
    resolveWindowMinSize({
      width: 1100,
      height: 640,
      tilingWidth: 380,
      tilingHeight: 320,
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "GNOME" },
    }),
    { minWidth: 1100, minHeight: 640 },
  );
});
