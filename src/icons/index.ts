// Icon barrel — now a thin RE-EXPORT of @rightless/icons.
//
// The stroke-based SVG family that used to live in this directory (24×24
// grid, currentColor, strokeWidth 2, round caps — the Feather/Lucide visual
// system) moved into the workspace icon package
// (packages/rightless/icons/src/components/react) so every package in the
// monorepo draws its icons from ONE source. The re-export keeps this
// package's public API stable: `export * from './icons'` in src/index.ts and
// every `from '../icons'` import (ChatAssistantApp.tsx) resolve exactly as
// before, and the names below are the same components with the same
// geometry — pinned by icons.test.tsx.
//
// Only the glyphs this package actually uses are re-exported; the remaining
// built-ins of @rightless/icons stay out of this package's API. `SettingsIcon`
// joined the list with the header's configuration dialog (the bar's gear control,
// see dashboard/components/SettingsDialog.tsx) and is pinned by icons.test.tsx.
export { IconBase } from '@rightless/icons';
export type { IconBaseProps, IconProps } from '@rightless/icons';
export { MenuIcon } from '@rightless/icons';
export { MicIcon } from '@rightless/icons';
export { CloseIcon } from '@rightless/icons';
export { PlusIcon } from '@rightless/icons';
export { EditIcon } from '@rightless/icons';
export { CopyIcon } from '@rightless/icons';
// The success glyph for the copy controls' one-second tick (components/
// MessageTurn.tsx, components/TranscriptStream.tsx, components/markdown-code.ts
// uses the package's string factory directly for injected blocks).
export { CheckIcon } from '@rightless/icons';
export { ChevronRightIcon } from '@rightless/icons';
export { ChevronDownIcon } from '@rightless/icons';
export { ChevronUpIcon } from '@rightless/icons';
export { SwitchIcon } from '@rightless/icons';
export { ForkIcon } from '@rightless/icons';
// The regenerate control's refresh glyph (dashboard/components/MessageTurn.tsx,
// W3 replace-only regeneration of an assistant turn).
export { RefreshIcon } from '@rightless/icons';
// The bar's configuration control (dashboard/components/SettingsDialog.tsx).
export { SettingsIcon } from '@rightless/icons';
// T3 preload source: the System block's "use another conversation as a preset"
// control (dashboard/components/PreloadControl.tsx) and the sidebar row's
// non-interactive "Preloaded" badge (dashboard/components/SessionsBoard.tsx).
export { BookIcon } from '@rightless/icons';
