// Deployment defaults shared by the browser bundle and its Vite config.
//
// THE ONLINE SERVER IS A SEPARATE PROCESS, not the page origin: `@underload/chat`
// is bootstrapped by `@underload/service` on its own listener (port 5181) and is
// reachable over the LAN. A GitHub Pages (or any other static) deployment serves
// no API at all, so it must be told which server to dial. The generic
// `@loadscript/harness` Pages chain targets the service gateway on port 5000,
// which hosts a DIFFERENT harness runtime; the chat UI needs the chat mount.
//
// This is the compiled default for that root, used when the operator has not
// saved a server URL in the settings dialog. It is deliberately a LAN address,
// not localhost: the server is a separate machine/port from the static UI in
// the reference deployment. `vite.config.ts` injects the same value through
// `VITE_HARNESS_API` for production builds, and the settings surface can
// override it at runtime (the saved setting outranks this default).
export const DEFAULT_HARNESS_API_ROOT = 'http://192.168.50.109:5181/v1/harness';
