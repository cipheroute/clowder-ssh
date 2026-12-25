"use strict";

const TILING_WM_RE = /(?:^|[:\s,])(hyprland|sway|i3|bspwm|niri|river|dwl|awesome|qtile|xmonad)(?:$|[:\s,])/i;

function isLinuxTilingWm(platform = process.platform, env = process.env) {
  if (platform !== "linux") return false;
  const source = env && typeof env === "object" ? env : {};

  if (source.CLOWDER_HIDE_WINDOW_CONTROLS === "1") return true;
  if (source.CLOWDER_HIDE_WINDOW_CONTROLS === "0") return false;

  if (
    source.HYPRLAND_INSTANCE_SIGNATURE ||
    source.SWAYSOCK ||
    source.I3SOCK ||
    source.NIRI_SOCKET
  ) {
    return true;
  }

  const desktopHint = [
    source.XDG_CURRENT_DESKTOP,
    source.XDG_SESSION_DESKTOP,
    source.DESKTOP_SESSION,
  ]
    .filter(Boolean)
    .join(":");

  return TILING_WM_RE.test(desktopHint);
}

function resolveWindowMinSize({
  width,
  height,
  tilingWidth,
  tilingHeight,
  platform = process.platform,
  env = process.env,
}) {
  if (isLinuxTilingWm(platform, env)) {
    return {
      minWidth: tilingWidth,
      minHeight: tilingHeight,
    };
  }
  return {
    minWidth: width,
    minHeight: height,
  };
}

module.exports = {
  isLinuxTilingWm,
  resolveWindowMinSize,
};
