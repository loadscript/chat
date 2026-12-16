// Vite client types for this package.
//
// Adds the ambient asset-module declarations (`*.css`, `*.svg`, `?url`, ...) that
// src/main.tsx needs to `import './dashboard/styles/index.css'`, mirroring the
// convention every other frontend package in this workspace uses. Without it,
// `tsc --noEmit` reports TS2307 for the stylesheet import.
/// <reference types="vite/client" />

// The build-time CHAT server root (S-T4). Read by src/api/chat-root.ts; the
// generic VITE_HARNESS_API is deliberately not used by this package.
interface ImportMetaEnv {
    readonly VITE_CHAT_API?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
