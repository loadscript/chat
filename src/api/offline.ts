// Offline (no-app-server) mode for the @loadscript/chat UI.
//
// What this module owns:
//   1. The assistant SETTINGS (mode + offline endpoint configuration),
//      persisted in localStorage so a reload restores the mode and the
//      configured endpoints (components/ChatAssistantApp.tsx reads it once
//      on mount; every settings edit re-persists it immediately).
//   2. A DURABLE BROWSER-LOCAL conversation store with the exact data
//      semantics of the server handlers in
//      ../server/endpoints/chat-assistant/chat-assistant.ts (title
//      derivation, model inheritance, usage aggregation, the append/
//      replace/fork rules, and the 404-equivalent errors) — mirrored here
//      so offline mode works WITHOUT any request to the storage server or
//      the private provider relay. The node store itself is deliberately
//      NOT imported: it uses node:fs/node:path and cannot run in the
//      browser; this module is the semantic reference-based re-implementation.
//
// What offline mode is (and is NOT):
//   - It removes the Chat Assistant APPLICATION server (conversation
//     storage) — the conversations live in this browser's localStorage.
//   - It does NOT make model inference network-free: the single
//     user-configured provider base URL (standard OpenAI-compatible routes:
//     `${base}/models` catalog, `${base}/chat/completions` stream — derived
//     by api/provider.ts) still needs connectivity and CORS from the
//     browser. It also does not bundle a browser model, install a service
//     worker, or execute local tools — only the app's existing server
//     functions are re-implemented.
//
// Persistence keys (all under the same "chat-assistant:" prefix as the
// model memory and agent registry):
//   ASSISTANT_SETTINGS_KEY       — the settings object below
//   LOCAL_CONVERSATIONS_KEY      — the complete record map (id → record)

import type {
    ChatMessage,
    ConversationGetResponse,
    ConversationListResponse,
    ConversationPostRequest,
    ConversationPostResponse,
    ConversationPutRequest,
    ConversationRecord,
    ConversationSummary
} from './conversation';
import { copyChatAttachment, isChatAttachment } from './conversation';

// The two assistant modes: 'online' (default — the existing application
// server + private provider relay behavior, unchanged) and 'offline' (no
// app server: durable browser-local conversations + configured endpoints).
export type AssistantMode = 'online' | 'offline';

// Offline settings surface, kept deliberately minimal: ONE mode selector and
// ONE provider base URL. The standard OpenAI-compatible routes are DERIVED
// from that base (api/provider.ts): GET `${base}/models` for the catalog and
// POST `${base}/chat/completions` for the streamed reply — so exactly one
// endpoint is configured (never two), and there is NO manual model id: the
// catalog is auto-discovered into the existing model picker (remembered-model
// behavior kept) and a catalog failure surfaces in the banner without a
// manual workaround. A blank base means "not configured": NO catalog fetch is
// ever issued (never a silent call to the default relay), and streaming
// explains the configuration need instead of falling back to the default app
// server.
export type AssistantSettings = {
    mode: AssistantMode;
    // Base URL of the OpenAI-compatible provider (e.g.
    // "http://192.168.50.109:8800/providers/private/v1"): the catalog is
    // GET {base}/models and the streamed completions POST to
    // {base}/chat/completions.
    providerBase: string;
};

export const ASSISTANT_SETTINGS_KEY = 'chat-assistant:settings';
export const LOCAL_CONVERSATIONS_KEY = 'chat-assistant:offline-conversations';

// Online is the DEFAULT: an embedded app or a first browser launch keeps the
// existing server-backed behavior exactly (R5 — no behavior change without an
// explicit settings switch).
export const defaultAssistantSettings = (): AssistantSettings => ({
    mode: 'online',
    providerBase: ''
});

// Canonical provider-base form: trimmed and stripped of trailing slashes so
// the derived routes (${base}/models, ${base}/chat/completions) can never
// double-slash and the stored form round-trips byte-identically.
export const normalizeProviderBase = (value: string): string =>
    value.trim().replace(/\/+$/, '');

// Conservative migration of the PRIOR persisted shape
// ({ modelEndpoint, streamEndpoint, manualModel }) onto the single provider
// base. A base is derived ONLY from the standard route suffixes on a shared
// origin+path:
//   - modelEndpoint  `${base}/models`           → base
//   - streamEndpoint  `${base}/chat/completions` → base
// When both standard-suffixed fields exist, they must agree (otherwise there
// is no common base to ask for); a single standard-suffixed field derives
// alone. Anything non-standard (unknown path shapes, mismatched bases,
// blank/missing fields) degrades to '' — the settings UI asks for the new
// single base URL. The suffixes are only EVER STRIPPED, so the derived base
// can never concatenate a route suffix twice, and `manualModel` is dropped
// (the single base + auto-discovered catalog supersedes the manual fallback).
export const deriveProviderBase = (raw: {
    providerBase?: unknown;
    modelEndpoint?: unknown;
    streamEndpoint?: unknown;
}): string => {
    // The NEW persisted shape wins verbatim (already canonical).
    if (typeof raw.providerBase === 'string') return normalizeProviderBase(raw.providerBase);
    const modelUrl = typeof raw.modelEndpoint === 'string' ? normalizeProviderBase(raw.modelEndpoint) : '';
    const streamUrl = typeof raw.streamEndpoint === 'string' ? normalizeProviderBase(raw.streamEndpoint) : '';
    const candidates: string[] = [];
    if (modelUrl.endsWith('/models')) candidates.push(modelUrl.slice(0, -'/models'.length));
    if (streamUrl.endsWith('/chat/completions')) candidates.push(streamUrl.slice(0, -'/chat/completions'.length));
    // Mismatched bases are NOT safe to guess: ask for the new single URL.
    if (candidates.length === 2 && candidates[0] !== candidates[1]) return '';
    return candidates[0] ?? '';
};

// Structural guard for one persisted settings object: corrupt or legacy JSON
// must degrade to the defaults instead of crashing the dashboard (the same
// best-effort read style the agent registry uses in ../agents). The mode is
// the only REQUIRED discriminator — the endpoint fields migrate (see
// deriveProviderBase), so a legacy object is readable, not fatal.
const isPersistedAssistantSettings = (value: unknown): value is { mode: AssistantMode; providerBase?: string; modelEndpoint?: string; streamEndpoint?: string } => {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return candidate.mode === 'online' || candidate.mode === 'offline';
};

// Read the persisted settings; anything unreadable/corrupt resolves to the
// online default (the existing behavior is the safe fallback). Prior
// two-endpoint persisted settings migrate onto the single provider base
// (deriveProviderBase) on read, so an old configuration keeps working the
// standard routes without re-entering URLs.
export const loadAssistantSettings = (): AssistantSettings => {
    try {
        const raw = window.localStorage.getItem(ASSISTANT_SETTINGS_KEY);
        if (!raw) return defaultAssistantSettings();
        const parsed: unknown = JSON.parse(raw);
        if (!isPersistedAssistantSettings(parsed)) return defaultAssistantSettings();
        return {
            mode: parsed.mode,
            providerBase: deriveProviderBase(parsed)
        };
    } catch {
        return defaultAssistantSettings();
    }
};

// Persist the settings immediately (every settings edit in the UI funnels
// through here so a reload always restores the same configuration) in the
// canonical single-base form — legacy fields are never re-written. A
// locked-down storage that throws surfaces the write failure to the caller
// instead of silently dropping the configuration.
export const saveAssistantSettings = (settings: AssistantSettings): AssistantSettings => {
    const canonical: AssistantSettings = {
        mode: settings.mode,
        providerBase: normalizeProviderBase(settings.providerBase)
    };
    window.localStorage.setItem(ASSISTANT_SETTINGS_KEY, JSON.stringify(canonical));
    return canonical;
};

// ---------------------------------------------------------------------------
// Local conversation store (the offline mirror of the server handlers)
// ---------------------------------------------------------------------------

// The complete record map as persisted under LOCAL_CONVERSATIONS_KEY.
type LocalConversationMap = Record<string, ConversationRecord>;

// Structural guard so a crashed/corrupt persisted map degrades to a SINGLE
// skipped record (like the server store's isConversationRecord) rather than
// poisoning every operation.
const isLocalConversationRecord = (value: unknown): value is ConversationRecord => {
    // Cast through Record first: the bare object narrowing does not expose
    // property access to TypeScript (the server store's equivalent guard has
    // the same shape, typed against a JSON-parsed unknown).
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return typeof candidate.conversationId === 'string' && Array.isArray(candidate.messages);
};

// Read the persisted map; corrupt JSON degrades to an empty store (a
// partially corrupt map can never recover its lost records, and a hard
// failure here would deadlock EVERY offline flow — the read path therefore
// degrades while the WRITE path below re-throws, so failures still surface).
const readLocalMap = (): LocalConversationMap => {
    try {
        const raw = window.localStorage.getItem(LOCAL_CONVERSATIONS_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null) return {};
        const map: LocalConversationMap = {};
        for (const [id, candidate] of Object.entries(parsed)) {
            if (isLocalConversationRecord(candidate)) map[id] = candidate;
        }
        return map;
    } catch {
        return {};
    }
};

// Persist the whole map; storage failures (quota, locked-down profile) are
// RE-THROWN so the owning flow's catch can surface them in the error banner —
// offline mode must never report a successful write it did not perform.
const writeLocalMap = (map: LocalConversationMap): void => {
    window.localStorage.setItem(LOCAL_CONVERSATIONS_KEY, JSON.stringify(map));
};

// Exposed raw accessors (deterministic test seams + the "restore on reload"
// contract): tests seed records and assert on the persisted state directly.
export const readLocalConversations = (): LocalConversationMap => readLocalMap();

// Seed/replace one full record in the local store (the offline analogue of
// the server store's upsert — used to seed deterministic fixtures).
export const upsertLocalConversation = (record: ConversationRecord): ConversationRecord => {
    const map = readLocalMap();
    map[record.conversationId] = record;
    writeLocalMap(map);
    // Detached copy so callers cannot alias the just-persisted record
    // (mirrors createChatStore's upsert in ../server/endpoints/chat-assistant/chat-store.ts).
    return { ...record, messages: [...record.messages] };
};

// The server's default model only exists to fill server-side records created
// without one; offline records are browser-local, so an unmodeled record
// keeps an EMPTY string instead of pretending a model (the UI always
// supplies the concrete provider model it used for a turn).
const LOCAL_DEFAULT_MODEL = '';

// Title rule mirrored from the server handler (chat-assistant.ts):
// first LINE (trimmed) of the first user turn, with NO length cap,
// "New conversation" when no user turn contributes a title.
// BLANK user placeholders (an added-but-untyped turn) are skipped: persisting
// one must never rename the conversation.
const localTitleFromMessages = (messages: ChatMessage[]): string => {
    const firstUser = messages.find(
        (message) => message.role === 'user' && message.content.trim().length > 0
    );
    const firstLine = (firstUser?.content.trim().split('\n', 1)[0] ?? '').trim();
    return firstLine || 'New conversation';
};

// Message role whitelist (the server accepts exactly these three roles).
const isLocalChatRole = (value: unknown): value is ChatMessage['role'] =>
    value === 'system' || value === 'user' || value === 'assistant';

// Message validation mirrored from the server's parseMessages: role +
// non-blank string content are required; an optional model attribution must
// be a non-blank string. Content and model are trimmed on persistence.
//
// PLACEHOLDER ROWS: a blank content row is accepted ONLY when it carries the
// literal `included: false` (an added-but-untyped turn manipulated into the
// context tree). The exclusion flag is preserved so the provider filter and the
// harness projection can keep it out of model context. A blank UNFLAGGED row is
// still rejected — the pre-existing rule that empty messages never persist.
//
// Attachments (R4) are USER-only and must all be valid seven-field records; a
// history rewrite round-trips them unchanged so an offline record that somehow
// carries attachments (a seeded fixture, a future import) never loses them on an
// edit. The transport itself still refuses to SEND attachments offline.
const localParseMessages = (value: unknown): ChatMessage[] | null => {
    if (!Array.isArray(value)) return null;
    const messages: ChatMessage[] = [];
    for (const candidate of value) {
        if (typeof candidate !== 'object' || candidate === null) return null;
        const role = (candidate as ChatMessage).role;
        const content = (candidate as ChatMessage).content;
        // Only the literal `false` is meaningful; `included: true` is ignored
        // and never written (the stored key must stay absent on normal rows).
        const excluded = (candidate as ChatMessage).included === false;
        if (!isLocalChatRole(role) || typeof content !== 'string') return null;
        if (content.trim().length === 0 && !excluded) return null;
        const model = (candidate as ChatMessage).model;
        if (model !== undefined && (typeof model !== 'string' || model.trim().length === 0)) return null;
        const rawAttachments = (candidate as ChatMessage).attachments;
        if (rawAttachments !== undefined) {
            if (role !== 'user' || !Array.isArray(rawAttachments) || !rawAttachments.every(isChatAttachment)) {
                return null;
            }
        }
        messages.push({
            role,
            content: content.trim(),
            ...(excluded ? { included: false as const } : {}),
            ...(model !== undefined ? { model: model.trim() } : {}),
            ...(rawAttachments === undefined || rawAttachments.length === 0
                ? {}
                : { attachments: rawAttachments.map(copyChatAttachment) })
        });
    }
    return messages;
};

// Usage validation + the counter set the server persists (chat-assistant.ts
// parseUsage): only the three numeric token counters survive; anything else
// invalidates the payload (the 400-equivalent rejection below).
const USAGE_KEYS = ['prompt_tokens', 'completion_tokens', 'total_tokens'] as const;
const localParseUsage = (value: unknown): ConversationRecord['usage'] | null | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'object' || value === null) return null;
    const usage: NonNullable<ConversationRecord['usage']> = {};
    for (const key of USAGE_KEYS) {
        const candidate = (value as Record<string, unknown>)[key];
        if (candidate !== undefined) {
            if (typeof candidate !== 'number') return null;
            usage[key] = candidate;
        }
    }
    return usage;
};

// Turn-level usage folded into the conversation aggregate, mirrored from
// the server's accumulateUsage: omitted counters keep their previous value
// (providers may report only one side of the accounting data).
const localAccumulateUsage = (
    previous: ConversationRecord['usage'] | undefined,
    current: NonNullable<ConversationRecord['usage']>
): NonNullable<ConversationRecord['usage']> => {
    const aggregate: NonNullable<ConversationRecord['usage']> = { ...(previous ?? {}) };
    for (const key of USAGE_KEYS) {
        const value = current[key];
        if (value !== undefined) aggregate[key] = (aggregate[key] ?? 0) + value;
    }
    return aggregate;
};

// Deterministic conversation ids: cryptographically random when the modern
// API exists (every current browser + Node's webcrypto), with a Math.random
// fallback for locked-down environments. The format stays the uuid-ish
// "conversation-N" style the local store is addressable by.
let localIdCounter = 0;
const localConversationId = (): string => {
    const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
    localIdCounter += 1;
    return `local-${Date.now().toString(36)}-${localIdCounter}-${Math.random().toString(16).slice(2)}`;
};

// Option-field validation mirrored from the server's validateOptions
// (create/append): model/systemPrompt must be non-blank strings when
// present; usage must be numeric-only when present; status, when present,
// must be one of the two client-requestable values.
const localValidateOptions = (body: ConversationPostRequest): string | undefined => {
    if (body.model !== undefined && (typeof body.model !== 'string' || body.model.trim().length === 0)) {
        return 'model must be a non-empty string';
    }
    if (body.systemPrompt !== undefined && (typeof body.systemPrompt !== 'string' || body.systemPrompt.trim().length === 0)) {
        return 'systemPrompt must be a non-empty string';
    }
    if (localParseUsage(body.usage) === null) {
        return 'usage must contain only numeric token counters';
    }
    if (body.status !== undefined && body.status !== 'pending' && body.status !== 'complete') {
        return 'status must be either "pending" or "complete"';
    }
    return undefined;
};

// The local store's 404-equivalent: the exact message text the server
// handler returns for a missing identifier, so the UI's error banner reads
// the same in both modes.
const notFound = (conversationId: string): Error => new Error(`Conversation '${conversationId}' not found`);

// List every locally persisted conversation as a compact summary, ordered by
// most recent activity (updatedAt descending) — the server collection GET's
// ordering rule. (The UI re-sorts nothing; the sidebar renders list order.)
export const listLocalConversations = async (): Promise<ConversationListResponse> => {
    const conversations: ConversationSummary[] = Object.values(readLocalMap())
        .map(({ conversationId, title, model, status, messageCount, createdAt, updatedAt }) => ({
            conversationId,
            title,
            model,
            status,
            messageCount,
            createdAt,
            updatedAt
        }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { conversations };
};

// Read one complete locally persisted conversation (identified GET);
// missing identifiers reject with the server 404 message.
export const getLocalConversation = async (conversationId: string): Promise<ConversationGetResponse> => {
    const conversation = readLocalMap()[conversationId];
    if (!conversation) throw notFound(conversationId);
    // Detached copy (the server handler's records are fresh file-parsed copies).
    return {
        conversationId,
        conversation: { ...conversation, messages: [...conversation.messages] }
    };
};

// Create a local conversation, mirroring the server POST:
// - an explicit `messages` history is the FORK payload and must contain at
//   least one user turn (a system-prompt-only history cannot be continued);
// - an optional systemPrompt seeds a prompt-only conversation;
// - a blank creation starts EMPTY (the UI's new-chat surface).
export const createLocalConversation = async (request: ConversationPostRequest): Promise<ConversationPostResponse> => {
    const optionError = localValidateOptions(request);
    if (optionError) throw new Error(optionError);

    const now = new Date().toISOString();
    let messages: ChatMessage[];
    if (request.messages !== undefined) {
        const parsed = localParseMessages(request.messages);
        if (parsed === null || !parsed.some((message) => message.role === 'user')) {
            throw new Error('messages must include at least one valid user message');
        }
        messages = parsed;
    } else {
        messages = request.systemPrompt
            ? [{ role: 'system', content: request.systemPrompt.trim() }]
            : [];
    }
    const conversation: ConversationRecord = {
        conversationId: localConversationId(),
        title: localTitleFromMessages(messages),
        model: request.model?.trim() || LOCAL_DEFAULT_MODEL,
        // Mirrors the server: a declared in-flight turn keeps the record
        // pending, everything else is already settled.
        status: request.status ?? 'complete',
        messageCount: messages.length,
        messages,
        createdAt: now,
        updatedAt: now
    };
    const map = readLocalMap();
    map[conversation.conversationId] = conversation;
    writeLocalMap(map);
    return { conversationId: conversation.conversationId };
};

// The append payload rules mirrored from the server's POST handler:
// explicit `messages` plus an optional single `message` (appended last as a
// user turn); at least one user message in the incoming set is required.
const localBuildIncomingMessages = (body: ConversationPostRequest): { messages: ChatMessage[]; error?: string } => {
    const explicitMessages = body.messages === undefined ? [] : localParseMessages(body.messages);
    if (explicitMessages === null) return { messages: [], error: 'messages must be an array of valid chat messages' };

    const hasMessage = typeof body.message === 'string' && body.message.trim().length > 0;
    if (!hasMessage && explicitMessages.length === 0) {
        return { messages: [], error: 'message or messages is required' };
    }

    const messages = hasMessage
        ? [...explicitMessages, { role: 'user' as const, content: body.message!.trim() }]
        : explicitMessages;

    // A real (NONBLANK) user row is the requirement: an added placeholder is
    // durable transcript state, not a turn that can complete an append.
    if (!messages.some((message) => message.role === 'user' && message.content.trim().length > 0)) {
        return { messages: [], error: 'at least one user message is required' };
    }

    return { messages };
};

// Append completed turns to a local conversation (identified POST),
// mirroring the server append semantics: model inheritance, usage
// aggregation, system-prompt prepend, and the title rule (a conversation
// that already has a user turn keeps its title; the system-prompt-only
// variant gains its title from the first appended user turn).
export const appendToLocalConversation = async (
    conversationId: string,
    request: ConversationPostRequest
): Promise<ConversationPostResponse> => {
    const map = readLocalMap();
    const existing = map[conversationId];
    if (!existing) throw notFound(conversationId);

    const optionError = localValidateOptions(request);
    if (optionError) throw new Error(optionError);
    const messageResult = localBuildIncomingMessages(request);
    if (messageResult.error) throw new Error(messageResult.error);

    const model = request.model?.trim() || existing.model;
    const turnUsage = localParseUsage(request.usage) ?? undefined;
    const usage = turnUsage ? localAccumulateUsage(existing.usage, turnUsage) : existing.usage;
    const messages = [
        ...existing.messages,
        ...(request.systemPrompt ? [{ role: 'system' as const, content: request.systemPrompt.trim() }] : []),
        ...messageResult.messages
    ];
    const updated: ConversationRecord = {
        ...existing,
        // Only a NONBLANK user row means the conversation already had a title
        // source. A blank placeholder (the add-turn flow) must not block the
        // first real append from deriving one.
        title: existing.messages.some(
            (message) => message.role === 'user' && message.content.trim().length > 0
        )
            ? existing.title
            : localTitleFromMessages(messageResult.messages),
        model,
        // The append settles the conversation unless the caller keeps it in
        // flight (mirrors the server handler).
        status: request.status ?? 'complete',
        messages,
        messageCount: messages.length,
        updatedAt: new Date().toISOString(),
        // A completed append clears any stored failure marker (the server
        // handler sets error: undefined on every successful append).
        error: undefined,
        ...(usage ? { usage } : {})
    };
    map[conversationId] = updated;
    writeLocalMap(map);
    return { conversationId };
};

// Replace the COMPLETE message history of a local conversation (identified
// PUT), mirroring the server's replace semantics: an explicit title wins
// over the first-line derivation; an explicit model overrides the recorded
// one; usage is a lifetime aggregate (omitted usage keeps the stored total,
// supplied usage accumulates onto it).
//
// MODEL SEMANTICS (N-T3): the recorded `model` is the conversation's last-used
// model, not a locked choice. An absent `model` field INHERITS the stored value
// (a transcript-only rewrite — edit/delete/rename — must never forget the model
// the conversation last ran), while a nonblank one is what a successful
// regenerate-with-another-model states so every later reader sees that pick.
export const replaceLocalConversationMessages = async (
    conversationId: string,
    request: ConversationPutRequest
): Promise<ConversationGetResponse> => {
    const map = readLocalMap();
    const existing = map[conversationId];
    if (!existing) throw notFound(conversationId);

    if (request.model !== undefined && (typeof request.model !== 'string' || request.model.trim().length === 0)) {
        throw new Error('model must be a non-empty string');
    }
    if (request.title !== undefined && (typeof request.title !== 'string' || request.title.trim().length === 0)) {
        throw new Error('title must be a non-empty string');
    }
    if (localParseUsage(request.usage) === null) {
        throw new Error('usage must contain only numeric token counters');
    }
    if (request.status !== undefined && request.status !== 'pending' && request.status !== 'complete') {
        throw new Error('status must be either "pending" or "complete"');
    }
    if (request.messages === undefined) {
        throw new Error('messages must be an array of valid chat messages');
    }
    const messages = localParseMessages(request.messages);
    if (messages === null) {
        throw new Error('messages must be an array of valid chat messages');
    }

    const updated: ConversationRecord = {
        ...existing,
        // A blank PLACEHOLDER user row contributes no title: when the replacement
        // carries only placeholders the recorded title survives (an added-but-
        // untyped turn must never rename the conversation).
        title: request.title?.trim()
            || (messages.some(
                (message) => message.role === 'user' && message.content.trim().length > 0
            )
                ? localTitleFromMessages(messages)
                : existing.title),
        model: request.model?.trim() || existing.model,
        // A history rewrite settles the conversation unless the caller keeps it
        // in flight (mirrors the server handler).
        status: request.status ?? 'complete',
        messages,
        messageCount: messages.length,
        updatedAt: new Date().toISOString(),
        error: undefined,
        usage: request.usage === undefined
            ? existing.usage
            : localAccumulateUsage(existing.usage, localParseUsage(request.usage)!)
    };
    map[conversationId] = updated;
    writeLocalMap(map);
    return { conversationId, conversation: { ...updated, messages: [...updated.messages] } };
};

// Permanently remove a local conversation; a missing identifier rejects with
// the server 404 message (deleting an already-deleted chat cannot silently
// pretend success — the UI's delete guard surfaces it).
export const deleteLocalConversation = async (conversationId: string): Promise<{ conversationId: string }> => {
    const map = readLocalMap();
    if (!map[conversationId]) throw notFound(conversationId);
    delete map[conversationId];
    writeLocalMap(map);
    return { conversationId };
};
