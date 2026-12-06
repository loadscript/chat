// Build identity shown by the station bar: "Chat 12.06.143022".
//
// WHY THIS IS COMPUTED AT BUILD TIME (vite.config.ts / vitest.config.ts), NOT
// HERE: the label names the ARTIFACT that was deployed, and the stamp must be
// the moment the build ran — a `new Date()` in the browser would print the
// VISITOR's clock and drift away from the deployed artifact. The Vite configs
// compose the stamp once per build and inline it as `__APP_BUILD_STAMP__`.
//
// This module stays pure so the format is testable with a pinned timestamp
// (build-label.test.ts) instead of freezing the clock.
//
// The package version is deliberately NOT part of the label: the build stamp
// alone names the deployment. It stays exported as `APP_VERSION` for hosts that
// want the published package version itself.

/**
 * Month, day, hour, minute and second (MM.DD.HHMMSS) of the machine running
 * the build: 2026-12-06 14:30:22 -> "12.06.143022".
 *
 * Reads the LOCAL clock, i.e. "now" on the build host.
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
