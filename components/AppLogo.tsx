import React from 'react';

interface AppLogoProps {
  className?: string;
}

/**
 * Clowder (fork): the three-cat logo, no tile. One component for every place
 * the app shows its logo (sidebar, lock screen, settings, tray panel, team
 * sync header), so they always match. Source render and the script that
 * builds every app icon from it: docs/clowder/design/logo, scripts/clowder.
 */
export const AppLogo: React.FC<AppLogoProps> = ({ className }) => (
  <img
    src="/clowder-logo.png"
    alt=""
    aria-hidden="true"
    draggable={false}
    className={['object-contain', className].filter(Boolean).join(' ')}
  />
);

export default AppLogo;
