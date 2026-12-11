// Deployment defaults — legacy import path, kept for public compatibility.
//
// The Chat-owned root configuration now lives in ./chat-root.ts (S-T4). This
// module stays because `DEFAULT_HARNESS_API_ROOT` is a published export with
// existing importers (src/index.ts and the settings tests), but its VALUE is now
// the chat default:
//
//     http://192.168.50.109:5182/v1/harness
//
// That is the CHAT server's own listener (`@underload/chat`, default port 5182)
// serving its locally built `/v1/harness` wrapper — the chat preset, the
// chat-preload plugin and the regenerate shaper. It is NOT the generic harness
// standalone on port 5181 and NOT the generic Pages gateway chain on :5000.
//
// New code should import `DEFAULT_CHAT_API_ROOT` from ./chat-root.ts.
export { DEFAULT_CHAT_API_ROOT, DEFAULT_CHAT_API_ROOT as DEFAULT_HARNESS_API_ROOT } from './chat-root';
