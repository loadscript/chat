// React entry point for the @loadscript/chat application.
//
// ORDER MATTERS: the chat-root bootstrap runs before `./App` is evaluated. It
// resolves the Chat-only root and pins it into `@loadscript/harness` before any
// REST/WS request or static-host probe. The bootstrap itself imports the harness
// client (whose module-load resolution issues no request), so this import must
// stay above `./App` — do not move it below.
import './api/chat-root-bootstrap';
import React from 'react';
import ReactDOM from 'react-dom/client';
// The vendored workstation skin: one stylesheet entry (styles/index.css) that
// pulls in the token layer, the shell structure and the per-area files. Kept
// explicit for the standalone app bundle; ChatAssistantApp imports the SAME
// module (dashboard/ChatAssistantApp.tsx) so an embedder of the export gets the
// skin too, and Vite resolves the duplicate into one CSS asset.
import './dashboard/styles/index.css';
import { App } from './App';
import { PRODUCT_TITLE } from './version';

// The browser document title represents the app name; upgrade the static
// index.html <title> to the build-stamped product title
// ("Chat Assistant <MM.DD.HHMMSS>") from src/version.ts. index.html keeps the
// plain name as the pre-JS fallback.
document.title = PRODUCT_TITLE;

// Mount the application inside StrictMode so lifecycle mistakes are visible in development.
const root = ReactDOM.createRoot(document.getElementById('root')!);
root.render(
    <React.StrictMode>
        <App />
    </React.StrictMode>
);
