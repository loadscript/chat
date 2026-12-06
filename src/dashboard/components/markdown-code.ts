// Fenced-code copy affordance for assistant Markdown (R2 + the code-block half of R3).
//
// SECURITY BOUNDARY: `markdownHtml` (packages/loadscript/harness/src/frontend/ui/
// markdown.ts) sanitizes the model's HTML with DOMPurify and deliberately forbids
// <button>. The chat package therefore may NOT re-render or re-sanitize that HTML;
// it decorates the ALREADY sanitized string with markup this module itself builds.
// The only untrusted values involved are the parser's `code` token text, which travels
// to the clipboard as a string and is never inserted as HTML.
//
// SOURCE OF TRUTH (T2b): the copy payload is the Markdown SOURCE's code block, not
// the rendered <code>. The harness renderer stops highlighting at
// MAX_HIGHLIGHT_CHARS = 40_000 (markdown.ts:243-254), so a longer fence's DOM text
// ends at 40k while the fence itself continues. This module re-tokenizes the exact
// string `markdownHtml` was given with the same parser and dialect the harness uses
// (`new Marked({ gfm: true, breaks: false })`) and pairs each decorated <pre> with
// the parser's `code` token; `token.text` is the complete code payload the renderer
// received, including its original newlines.
//
// PAIRING IS STRUCTURAL (T2c): exact DOM text is not enough to prove a <pre> came
// from a fence. The HTML profile allows <pre>/<code>/class, so a model can emit a
// `pre.code-block` whose text duplicates the next real fence (equal or a shorter
// prefix) and would otherwise consume that fence's source. A truncation match is
// therefore accepted ONLY at the renderer's 40k cap, and both equality and cap
// matches must also have the exact shape `markdownRenderer.code` emits
// (harness/src/frontend/ui/markdown.ts:313-336): `pre.code-block` (plus the
// author-label `data-language` when the info string survives `safeLanguageLabel`)
// containing one direct `code` element with no attributes, or the highlighted
// `class="hljs language-<safe id>"`; code may contain only text and hljs spans.
// A raw node that reproduces that ENTIRE structure (including label and class, and
// hljs spans) is indistinguishable after sanitization by design; that residual
// ambiguity is documented at the guard rather than solved by a second renderer.
// The sources live in a WeakMap keyed by
// the LIVE Markdown wrapper DOM node (registered after React commits the body),
// behind an opaque button block index — never in an attribute, a data URI, or any
// other DOM text — so the sanitizer's DOM guarantees are unchanged and model text is
// not re-embedded as markup. Keying by a button built here is impossible: serializing
// the decorated template to a string and letting React parse it creates NEW nodes,
// so node identity is lost before any click can happen. Keying by the live wrapper is
// both serialization-proof and concurrent-render-safe (no module state is written
// during render).
//
// WHY A WRAPPER: `.code-block` itself is `overflow:auto; max-height:420px`, so a
// child button would scroll with the source and be clipped by the block. The
// decorator wraps each <pre> in `.msg__code` and places the button as its sibling:
// top-right of the well, outside the scrollport (R2). `data-language` stays on the
// <pre>, so the existing caption rendering keeps its contract.
//
// FEEDBACK: one delegated handler drives every injected button. Success flips
// `data-copied`, swaps the copy glyph for the check glyph (CSS), and updates the
// accessible name; a 1000 ms timer (COPY_FEEDBACK_MS) restores it. Failures and
// late settles from an unmounted/re-decorated block never tick.
import { Marked } from 'marked';
import { svgCheck, svgCopy } from '@rightless/icons';
import { COPY_FEEDBACK_MS, copyText } from '../copy';

/** The wrapper created around one sanitized `<pre class="code-block">`. */
export const CODE_SHELL_CLASS = 'msg__code';
/** The injected copy control, and the delegated handler's one target shape. */
export const CODE_COPY_CLASS = 'msg__code-copy';
/** The selector `target.closest()` uses; the `button` tag is part of the guard. */
export const CODE_COPY_SELECTOR = `button.${CODE_COPY_CLASS}`;

/**
 * The harness's exact Markdown dialect. Options only — no renderer override, because
 * this instance never produces HTML and must not become a second rendering path.
 * Cross-reference: `markdownRenderer` in harness/src/frontend/ui/markdown.ts:311.
 */
const markdownLexer = new Marked({ gfm: true, breaks: false });

/**
 * Both glyphs ship in the button and CSS chooses one via `data-copied`. Built by
 * the icon package's string layer, so the injected markup and the React buttons
 * share one geometry source; no consumer string is interpolated here.
 */
const COPY_GLYPH = svgCopy({
    size: 14,
    fill: 'none',
    attributes: { 'data-icon': 'copy', 'aria-hidden': 'true', focusable: 'false' }
});
const CHECK_GLYPH = svgCheck({
    size: 14,
    fill: 'none',
    attributes: { 'data-icon': 'check', 'aria-hidden': 'true', focusable: 'false' }
});

// Full-source payloads, keyed by the live `.msg__markdown` element React committed.
// Weak keys mean the table dies with the node (edit flip, collapse, unmount) without
// any manual bookkeeping; `registerCodeSources` re-points the same node at the newest
// body on every commit. Lookup walks up from the clicked button, so no code text and
// no per-render id ever enters the DOM.
const sourceTables = new WeakMap<Element, readonly string[]>();

// Per-button (per-LIVE-node) state: the latest click's generation, and the live
// revert timer. These are only touched through the node the handler was given, so a
// WeakMap is exactly right here.
const generations = new WeakMap<HTMLButtonElement, number>();
const timers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

/**
 * One parser `code` token: the full payload plus the fence info string (marked's
 * `token.lang`), needed by the structural guard below. `lang` is the raw info
 * string; the renderer only ever reads its first whitespace-separated word.
 */
type CodeBlockToken = {
    text: string;
    language: string | undefined;
};

/**
 * The harness cap, mirrored (not imported) because `MAX_HIGHLIGHT_CHARS` is a
 * module-private const in harness/src/frontend/ui/markdown.ts:246. This is the
 * ONLY length at which `highlightCode` truncates (line 253: `length > 40_000`),
 * so a shorter rendered prefix is never legitimate.
 */
const HARNESS_HIGHLIGHT_CAP = 40_000;

// Mirrors `SAFE_LANGUAGE_ID` / `SAFE_LANGUAGE_LABEL` in
// harness/src/frontend/ui/markdown.ts:212-213. The label is what `data-language`
// carries; the id is what the `hljs language-*` class carries.
const SAFE_LANGUAGE_ID = /^[a-z0-9_-]{1,32}$/;
const SAFE_LANGUAGE_LABEL = /[^A-Za-z0-9_+#./-]/g;

/**
 * The author label the harness renderer puts in `data-language`, computed with
 * the same first-word / trim / strip / cap operations as `markdownRenderer.code`
 * (markdown.ts:316, 324-325, 333-335) and `safeLanguageLabel` (220-224).
 * An empty result means the renderer emits NO `data-language` attribute at all.
 */
const languageLabel = (language: string | undefined): string => {
    // `lang.split(/\s+/)[0]` exactly as the renderer does it (including the
    // empty first element a leading space produces).
    const requested = language === undefined ? undefined : language.split(/\s+/)[0];
    return (requested ?? '').trim().replace(SAFE_LANGUAGE_LABEL, '').slice(0, 32);
};

/**
 * True only when `block` has the exact shape the harness `code` renderer emits for
 * `token` (markdown.ts:313-338). This is the T2c discriminator: raw model HTML can
 * copy a fence's TEXT, but an ordinary `<pre class="code-block"><code>…</code></pre>`
 * has neither the author label nor the highlighted class, so it cannot claim a
 * fence token.
 *
 * Exact shape enforced:
 *   - `<pre class="code-block">` with no attributes other than that class and an
 *     optional `data-language` equal to {@link languageLabel} (the renderer emits
 *     `data-language` iff the label is non-empty; lines 333-335);
 *   - exactly one direct child, a `<code>` element, with no attributes except an
 *     optional class (lines 326-335 concatenate only class);
 *   - when the fence has no language label, `<code>` must be class-less (the
 *     renderer's `resolved === undefined` branch);
 *   - any code class must be the renderer's exact `hljs language-<safe id>`;
 *   - code content may only be text or highlight.js `<span>`s (every `code`
 *     branch returns escaped text and/or hljs markup; lines 258-277).
 *
 * RESIDUAL AMBIGUITY: this guard verifies the renderer's observable shape and the
 * author label, but it deliberately does not duplicate the harness's language-alias
 * table. An ordinary raw node (the confirmed repros: bare `<pre><code>`, with or
 * without a forged `hljs` class) is rejected. A raw node that ALSO forges the
 * matching `data-language` can still claim a class-less fence token, and one that
 * reproduces the class and exact hljs markup is byte-identical after DOMPurify.
 * Separating either would mean importing/duplicating the alias table or re-running
 * the harness renderer/sanitizer here, which this module deliberately does not do.
 */
const isHarnessCodeBlock = (block: HTMLPreElement, token: CodeBlockToken): boolean => {
    // The renderer writes exactly this class; extra classes are not renderer output.
    if (block.className !== 'code-block') return false;

    // Only `class` + optional `data-language` may be present on a harness <pre>.
    if (block.getAttributeNames().some((name) => name !== 'class' && name !== 'data-language')) {
        return false;
    }

    // `data-language` is present iff the sanitized author label is non-empty.
    const label = languageLabel(token.language);
    const dataLanguage = block.getAttribute('data-language');
    if (label.length === 0 ? dataLanguage !== null : dataLanguage !== label) return false;

    // The renderer emits one direct <code> child and no stray text/whitespace.
    const children = Array.from(block.childNodes);
    if (children.length !== 1) return false;
    const [code] = children;
    if (!(code instanceof HTMLElement) || code.tagName !== 'CODE') return false;

    // <code> carries no attribute except its optional class.
    if (code.getAttributeNames().some((name) => name !== 'class')) return false;

    const codeClass = code.getAttribute('class');
    if (label.length === 0) {
        // No fence language: the renderer leaves <code> class-less (auto-detect
        // still adds spans, but never a class).
        if (codeClass !== null) return false;
    } else if (codeClass !== null) {
        // With a language, the only class the renderer writes is this pair.
        const languageClass = /^hljs language-(.+)$/.exec(codeClass);
        if (languageClass === null || !SAFE_LANGUAGE_ID.test(languageClass[1])) return false;
    }

    // The renderer's content is escaped text and/or hljs <span> elements only.
    return Array.from(code.childNodes).every(
        (child) =>
            child.nodeType === Node.TEXT_NODE ||
            (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName === 'SPAN')
    );
};

/**
 * Collect every block-level code token, with its fence info string, in the order
 * the parser emits its HTML. `walkTokens` visits a parent before its children, and
 * marked's renderer emits a list/blockquote wrapper before the blocks inside it,
 * so this order matches `querySelectorAll('pre.code-block')` document order —
 * including fences nested in lists and blockquotes.
 *
 * Inline code is a `codespan` token, never `code`, so it cannot leak in here.
 * `token.text` is the same string the harness `code` renderer receives; marked has
 * already applied its own tab/CRLF normalization, exactly as it did for rendering.
 */
const codeBlockTokens = (markdown: string): CodeBlockToken[] => {
    const tokens: CodeBlockToken[] = [];
    markdownLexer.walkTokens(markdownLexer.lexer(markdown), (token) => {
        if (token.type === 'code') {
            tokens.push({
                text: token.text,
                language: token.lang
            });
        }
    });
    return tokens;
};

/** The full source strings of every block-level code token, in render order. */
export function codeBlockSources(markdown: string): string[] {
    return codeBlockTokens(markdown).map((token) => token.text);
}

/** Reflect one button's copy state into its glyph, accessible name and title. */
const paint = (button: HTMLButtonElement, copied: boolean): void => {
    button.dataset.copied = copied ? 'true' : 'false';
    const label = copied ? 'Copied' : 'Copy code';
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
};

/**
 * Point one live Markdown wrapper at the full sources of the body it now holds.
 * Called from MessageTurn's post-commit effect, never during render: a discarded
 * concurrent render therefore cannot swap the payload under the committed DOM.
 * An empty array clears the table (no fence in this body).
 */
export function registerCodeSources(root: Element, sources: readonly string[]): void {
    if (sources.length === 0) sourceTables.delete(root);
    else sourceTables.set(root, sources);
}

/** Drop a wrapper's table (MessageTurn's effect cleanup; WeakMap handles GC too). */
export function releaseCodeSources(root: Element): void {
    sourceTables.delete(root);
}

/**
 * Copy the source mapped to one injected button.
 *
 * The DOM lookup walks up to the nearest registered wrapper, so it survives the
 * HTML string round-trip and needs no code text in the DOM. A miss can only mean a
 * foreign node carrying our class (or a body React has already replaced). In that
 * case copy nothing: falling back to `textContent` would reintroduce exactly the
 * 40k-truncated approximation this module removes.
 */
const activateCopy = (button: HTMLButtonElement): boolean => {
    const blockIndex = Number(button.dataset.codeBlock);
    if (!Number.isInteger(blockIndex)) return false;

    let node: Element | null = button.parentElement;
    let sources: readonly string[] | undefined;
    while (node !== null) {
        sources = sourceTables.get(node);
        if (sources !== undefined) break;
        node = node.parentElement;
    }
    const source = sources?.[blockIndex];
    if (source === undefined) return false;
    copyCodeBlock(button, source);
    return true;
};

/**
 * Create the trusted button for one block. Both glyph wrappers are static markup
 * from @rightless/icons; `data-testid` is namespaced by the turn and control order
 * so the component suite can address a specific fence.
 *
 * `data-code-block` is an OPAQUE LOCATOR (an array index) — not code, not a hash of
 * code, not a payload. It, plus the nearest registered wrapper, is the only link
 * between this serialized DOM and the full source held in memory.
 */
const createCopyButton = (turnIndex: number, controlIndex: number): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = CODE_COPY_CLASS;
    button.dataset.testid = `copy-code-${turnIndex}-${controlIndex}`;
    button.dataset.codeBlock = String(controlIndex);
    button.dataset.copied = 'false';
    button.setAttribute('aria-label', 'Copy code');
    button.setAttribute('title', 'Copy code');

    const copyGlyph = document.createElement('span');
    copyGlyph.className = 'msg__code-copy-glyph msg__code-copy-glyph--copy';
    copyGlyph.innerHTML = COPY_GLYPH;

    const checkGlyph = document.createElement('span');
    checkGlyph.className = 'msg__code-copy-glyph msg__code-copy-glyph--check';
    checkGlyph.innerHTML = CHECK_GLYPH;

    button.append(copyGlyph, checkGlyph);
    return button;
};

/** Inputs for {@link decorateCodeBlocks}: the sanitized HTML and its source. */
export type DecorateCodeBlocksOptions = {
    /** Output of `markdownHtml(markdown).trim()`. */
    html: string;
    /** The exact Markdown string passed to `markdownHtml`. */
    markdown: string;
    /**
     * Turn index: namespaces the button testids (`copy-code-<turn>-<block>`) so a
     * suite can address one fence. The source table is keyed by the live Markdown
     * DOM node, not by this value.
     */
    turnIndex: number;
};

/** The decorated HTML plus the full sources its injected buttons index into. */
export type DecorateCodeBlocksResult = {
    /** Sanitized HTML with each fenced block wrapped and its control appended. */
    html: string;
    /** `sources[i]` is the complete Markdown source of `copy-code-<turn>-<i>`. */
    sources: string[];
};

/**
 * Wrap every sanitized fenced block in a positioned shell and append its copy
 * button. The input is the output of `markdownHtml`; only the wrapper, button and
 * two static SVG glyphs are added, so the sanitizer's guarantees are untouched.
 *
 * PAIRING: each rendered <pre> is matched to the next parser code token by exact
 * text, or by a cap-length prefix when the harness truncated the DOM copy at
 * 40_000 chars. An untruncated block is byte-identical to its token; a truncated
 * one is exactly `token.text.slice(0, 40_000)` (highlightCode slices BEFORE
 * highlighting/escaping; markdown.ts:253-254), so a shorter prefix is never a
 * legitimate match (T2c). A raw model-supplied `<pre class="code-block">` — the
 * HTML profile allows <pre> and class — must additionally pass
 * {@link isHarnessCodeBlock}: its text can duplicate a fence, but an ordinary raw
 * node lacks the renderer's `data-language` / `hljs language-*` structure and is
 * left undecorated rather than being handed a later fence's source.
 *
 * PURE: it parses and builds strings, and returns the source table for the caller
 * to register against the committed DOM node (see `registerCodeSources`).
 *
 * Called once per rendered body (memoized by MessageTurn); re-running it on an
 * already decorated string is harmless because each <pre> is wrapped once in the
 * pass and there is no string-marker/idempotence check to spoof.
 */
export function decorateCodeBlocks({ html, markdown, turnIndex }: DecorateCodeBlocksOptions): DecorateCodeBlocksResult {
    // Non-browser hosts (SSR, a bare import) get the sanitized HTML unchanged.
    if (typeof document === 'undefined') return { html, sources: [] };

    const template = document.createElement('template');
    template.innerHTML = html;

    const tokenSources = codeBlockTokens(markdown);
    const blocks = template.content.querySelectorAll<HTMLPreElement>('pre.code-block');
    const pairedSources: string[] = [];

    // Two cursors: one advances over parser tokens, the other numbers controls.
    // Keeping them separate means a skipped raw <pre> never leaves a gap in the
    // testids of the controls that do exist.
    let tokenIndex = 0;
    blocks.forEach((block) => {
        const rendered = block.textContent ?? '';
        const token = tokenSources[tokenIndex];
        if (token === undefined) return;
        const candidate = token.text;

        // `rendered === candidate` covers every untruncated block. The second
        // branch is the 40k case, and ONLY at the harness's actual cap: a shorter
        // prefix is not renderer output, so a raw <pre> containing the beginning
        // of the next fence cannot claim that fence's token (T2c). The cap and
        // `candidate.length > cap` mirror `highlightCode`'s truncation condition.
        const truncated =
            rendered.length === HARNESS_HIGHLIGHT_CAP &&
            candidate.length > HARNESS_HIGHLIGHT_CAP &&
            candidate.startsWith(rendered);
        if (rendered !== candidate && !truncated) return;

        // Text equality is not provenance: require the renderer's exact structure.
        // A rejected raw <pre> leaves the token cursor untouched, so the next real
        // fence still pairs with this token and later controls do not shift.
        if (!isHarnessCodeBlock(block, token)) return;
        tokenIndex += 1;
        const controlIndex = pairedSources.length;
        pairedSources.push(candidate);

        const shell = document.createElement('div');
        shell.className = CODE_SHELL_CLASS;
        // `replaceWith` detaches the <pre>; appending it to the shell restores the
        // exact sanitized node (same attributes, same highlighted children).
        block.replaceWith(shell);
        shell.append(block, createCopyButton(turnIndex, controlIndex));
    });

    return { html: template.innerHTML, sources: pairedSources };
}

/**
 * Delegated KEYBOARD activation for the Markdown wrapper.
 *
 * Why delegation instead of a listener on the button: the decorated HTML is
 * serialized to a string and parsed again by React, so any listener attached to the
 * node this module built would be gone by click time. Handling Enter/Space on the
 * wrapper makes activation explicit and environment-independent — jsdom does not
 * synthesize a native button click from those keys — and `preventDefault`
 * suppresses the browser's synthetic click so copy runs exactly once. The
 * `stopPropagation` keeps the key from reaching the bubble's edit shortcut (R2:
 * copying never opens the editor). Mouse/touch/AT-generated clicks still use the
 * delegated click handler below.
 *
 * Returns true when the event belonged to a copy control and was consumed.
 */
export function handleCodeCopyKey(event: {
    target: EventTarget | null;
    key: string;
    preventDefault: () => void;
    stopPropagation: () => void;
}): boolean {
    if (event.key !== 'Enter' && event.key !== ' ') return false;
    const target = event.target;
    if (!(target instanceof Element)) return false;
    const button = target.closest<HTMLButtonElement>(CODE_COPY_SELECTOR);
    if (button === null || button.closest(`.${CODE_SHELL_CLASS}`) === null) return false;

    event.preventDefault();
    event.stopPropagation();
    activateCopy(button);
    return true;
}

/**
 * Start copying one block's exact source, with the shared tick feedback.
 *
 * The caller supplies the full Markdown-derived payload (see `decorateCodeBlocks`);
 * this function never reads the DOM, so a truncated rendered block cannot shorten
 * what the operator copies.
 */
export function copyCodeBlock(button: HTMLButtonElement, content: string): void {
    const generation = (generations.get(button) ?? 0) + 1;
    generations.set(button, generation);

    // A repeat click restarts the hold; no timer may survive to clear a newer tick.
    const previous = timers.get(button);
    if (previous !== undefined) {
        clearTimeout(previous);
        timers.delete(button);
    }
    paint(button, false);

    void copyText(content).then(
        (success) => {
            // A superseded click, a failed copy, or a block React has already
            // replaced (streamed/edited/unmounted) must never paint a tick.
            if (!success || !button.isConnected || generations.get(button) !== generation) return;
            paint(button, true);
            const timer = setTimeout(() => {
                timers.delete(button);
                if (!button.isConnected || generations.get(button) !== generation) return;
                paint(button, false);
            }, COPY_FEEDBACK_MS);
            timers.set(button, timer);
        },
        () => {
            // The fallback/API rejection is a truthful failure: the copy glyph stays.
        }
    );
}

/**
 * Cancel every pending code-copy hold inside `root` (the Markdown wrapper). Used
 * by MessageTurn's unmount cleanup so a reply removed while its tick is showing
 * does not leave a timer behind. A replaced/re-decorated block is already covered
 * by the `isConnected` guard, but explicit cleanup is cheap and keeps the timer
 * table from outliving the row.
 */
export function clearCodeCopyFeedback(root: ParentNode): void {
    root.querySelectorAll<HTMLButtonElement>(CODE_COPY_SELECTOR).forEach((button) => {
        const timer = timers.get(button);
        if (timer !== undefined) {
            clearTimeout(timer);
            timers.delete(button);
        }
    });
}

/**
 * Delegated click handling for the Markdown wrapper. Returns true when the event
 * belonged to a code-copy button (and was therefore consumed); the caller's own
 * click-to-edit handler then never sees it.
 */
export function handleCodeCopyClick(event: {
    target: EventTarget | null;
    preventDefault: () => void;
    stopPropagation: () => void;
}): boolean {
    const target = event.target;
    if (!(target instanceof Element)) return false;
    const button = target.closest<HTMLButtonElement>(CODE_COPY_SELECTOR);
    if (button === null || button.closest(`.${CODE_SHELL_CLASS}`) === null) return false;

    // Consume the event before the clipboard call: even a failed copy must not
    // bubble into `.msg__text`, where a click opens the inline editor.
    event.preventDefault();
    event.stopPropagation();
    activateCopy(button);
    return true;
}
