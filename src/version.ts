// Single source of truth for the identity of this package:
//   - APP_VERSION: the "version" field of packages/loadscript/chat/package.json;
//   - BUILD_STAMP: the moment this UI was built, formatted MM.DD.HHMMSS.
//
// vite.config.ts and vitest.config.ts read the version field and the build clock
// and inject them as the `__APP_VERSION__` / `__APP_BUILD_STAMP__` defines
// (esbuild substitutes the identifiers in the vite build, the dev server, and
// vitest — plain globals survive all three, whereas `import.meta.env.*` defines
// get swallowed by vitest's runtime env). No hardcoded duplicate of either value
// ever lives in the UI source; `tsc --noEmit` typechecks because the identifiers
// are declared below, and the typeof guards keep this module safe in any context
// that skips the defines.
import { formatChatProductTitle, formatChatUiLabel } from './build-label';

declare const __APP_VERSION__: string;

export const APP_VERSION: string =
    typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';

// The deployed artifact's stamp. A host that consumes the published source
// without this package's Vite config has no build stamp, so the labels below
// drop it rather than printing the visitor's clock.
declare const __APP_BUILD_STAMP__: string | undefined;

export const BUILD_STAMP: string =
    typeof __APP_BUILD_STAMP__ === 'string' ? __APP_BUILD_STAMP__ : '';

// The station-bar title ("Chat <stamp>") and the browser document title
// ("Chat Assistant <stamp>") set by main.tsx.
export const UI_LABEL = BUILD_STAMP === '' ? 'Chat' : formatChatUiLabel(BUILD_STAMP);
export const PRODUCT_TITLE =
    BUILD_STAMP === '' ? 'Chat Assistant' : formatChatProductTitle(BUILD_STAMP);
