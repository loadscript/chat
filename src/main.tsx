// React entry point for the @loadscript/chat application.
//
// ORDER MATTERS: the seed module runs before `./App` is evaluated. The harness
// client resolves its API root at module load, so a Pages deployment must have
// the chat server's default in localStorage before that import is followed.
import './api/seed-static-api-root';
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
