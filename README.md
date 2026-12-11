# @loadscript/chat

The chat application UI for the underload harness.

`@loadscript/chat` composes the reusable browser client from
[`@loadscript/harness`](../harness) into the Chat Assistant workstation: the
plugin-composed dashboard (sidebar, transcript, composer, inspector), the
`harness.v1` live-stream client, the offline provider transport, and the built
application shell.

The companion server lives in
[`@underload/chat`](../../underload/chat): it hosts the harness listener the UI
talks to at `/v1/harness` (same origin in development through the Vite proxy and
in production when its static root is the built `dist/` from this package).

## Install

```bash
yarn add @loadscript/chat
```

The package publishes TypeScript source (the same policy as the rest of the
workspace): `main`, `module` and `types` all name `src/index.ts`, so consumers
resolve the sources directly.

## Usage

```tsx
import { App, ChatAssistantApp } from '@loadscript/chat';

// The deployment shell (no props: same-origin harness API, offline provider
// default).
export const Chat = () => <App />;

// An embed with explicit endpoints: `baseUrl` is the harness API ROOT ('' =
// automatic, same origin); `providerUrl` is the OFFLINE-mode provider base.
export const Embedded = () => (
    <ChatAssistantApp baseUrl="/v1/harness" providerUrl="http://localhost:8800/providers/private/v1" />
);
```

`ChatAssistantApp` imports the workstation skin as a side effect, so an embed
gets the styled station without a separate stylesheet import.

## Online server

Online mode dials the **Chat server URL**: the `@underload/chat` listener on its
own port, default **5182**, at its locally built `/v1/harness` mount —
`http://192.168.50.109:5182/v1/harness` in the reference LAN deployment. That
`/v1/harness` is the chat server's wrapped functionality (the `chat` preset, the
`chat-preload` plugin and the regenerate shaper), not the generic standalone
harness server on port 5181 and not the generic Pages gateway on :5000. The two
servers can run side by side; their settings are independent.

This app resolves its root with chat-only precedence
([`src/api/chat-root.ts`](src/api/chat-root.ts)):

1. `?chatApiRoot=<root>` on the page URL;
2. the saved `chat-assistant:api-root` value (this browser);
3. `VITE_CHAT_API` at build time;
4. the relative `/v1/harness` when the page is served by the Chat UI itself —
   the Vite dev server on :4500 or the chat listener on :5182;
5. the LAN chat default `http://192.168.50.109:5182/v1/harness`.

The same-origin step applies only to the Chat UI's own default ports — the Vite
dev server (:4500) and the chat listener (:5182). A chat listener moved to a
non-default port must be named explicitly (query, saved setting or
`VITE_CHAT_API`).

The generic harness sources — `?apiRoot=`, the
`underload-harness-app:api-root` storage key, `VITE_HARNESS_API`,
`__HARNESS_CONFIG__`, the generic `<meta name="harness-api-root">` tag and the
Pages :5000 candidate chain — are **ignored**. Existing browser values under the
generic key are left untouched rather than migrated or deleted: pointing this UI
at that server would silently switch stores.

The Settings dialog's **Chat server URL** field writes the chat key above. The
value outranks the compiled default on the next load; a change takes effect
after a reload because the transport is pinned once per page and every REST,
regenerate-SSE and WebSocket URL follows it. `ChatAssistantApp`'s `baseUrl`
prop writes the same chat key.

The bootstrap ([`src/api/chat-root-bootstrap.ts`](src/api/chat-root-bootstrap.ts))
runs before the app and pins the resolved root into `@loadscript/harness` via
`pinApiRoot`, clearing the generic probe chain so no :5000 candidate is dialed.
The harness transport is a singleton: standalone Chat is isolated, but a page
that co-embeds the Chat UI and the generic Harness UI shares one root and the
last pin wins.

## Development

```bash
yarn dev     # Vite dev server on :4500, proxying /v1/harness (REST + WS) to :5182
yarn test
yarn typecheck
yarn build   # emits dist/
```

`CHAT_DEV_TARGET` overrides the dev proxy upstream (default
`http://127.0.0.1:5182`); the generic `HARNESS_DEV_TARGET` is not used.

Run the chat server in another terminal:

```bash
yarn workspace @underload/chat start
```

A generic harness server, if needed for its own UI, is a separate process on its
own port (default 5181) with its own store and settings.

## Deployment

Build this package and point the server's static root at the emitted `dist/`:

```bash
yarn build
CHAT_ASSISTANT_STATIC_ROOT="$(pwd)/dist" yarn workspace @underload/chat start
```

The server answers the REST mount, the `harness.v1` WebSocket and the UI from
one listener, so the browser's default same-origin `/v1/harness` needs no
configuration.

## License

ISC
