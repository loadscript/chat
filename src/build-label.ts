// Build identity shown by the station bar: "Chat 12.06.143022".
//
// WHY THE BUILD INJECTS ONLY A TIMESTAMP (vite.config.ts / vitest.config.ts):
// the label names the ARTIFACT that was deployed, so the instant is the moment
// the build ran. But the calendar fields are rendered in the VIEWER's local
// timezone, not the build host's; a CI machine usually runs in UTC, which made
// the stamp read hours off local time. The Vite configs inline the UNIX
// timestamp as `__APP_BUILD_TIMESTAMP__` and src/version.ts formats it at
// startup with formatBuildStamp.
//
// This module stays pure so the format is testable with a pinned timestamp
// (build-label.test.ts) instead of freezing the clock.
//
// The package version is deliberately NOT part of the label: the build stamp
// alone names the deployment. It stays exported as `APP_VERSION` for hosts that
// want the published package version itself.

/**
 * Month, day, hour, minute and second (MM.DD.HHMMSS) of the given instant in
 * the LOCAL timezone of the environment running this code:
 * 2026-12-06 14:30:22 local -> "12.06.143022".
 *
 * In the browser that is the viewer's clock, so a build timestamp injected by a
 * UTC CI machine still renders as the correct local wall-clock time.
 */
export const formatBuildStamp = (date: Date): string => {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hour = String(date.getHours()).padStart(2, '0');
    const minute = String(date.getMinutes()).padStart(2, '0');
    const second = String(date.getSeconds()).padStart(2, '0');
    return `${month}.${day}.${hour}${minute}${second}`;
};

/** The station-bar title shape: `Chat <build stamp>` (e.g. "Chat 12.06.143022"). */
export const formatChatUiLabel = (stamp: string): string => `Chat ${stamp}`;

/** The document-title shape: `Chat Assistant <build stamp>`. */
export const formatChatProductTitle = (stamp: string): string => `Chat Assistant ${stamp}`;
