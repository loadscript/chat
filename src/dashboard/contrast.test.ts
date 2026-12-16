// WCAG 2.2 contrast guard for the DARK (base `.station`) palette in styles/tokens.css.
//
// WHY THIS TEST EXISTS: the skin is a colour system nobody in this suite renders, so a
// palette edit is invisible to every other test. The brief is now an accessible
// white/neutral-on-dark scheme: near-white primary text, secondary/placeholder text
// that still clears 4.5:1 on every surface it actually paints on, and a restrained
// accent whose focus ring and status use stay above the 3:1 non-text floor. Every
// pair is pinned at its EXACT measured two-decimal ratio, not merely above a floor:
// a palette edit has to be made deliberately and this table updated with it. The
// floors below encode the conformance/design target each pinned ratio serves
// (normal text >=4.5:1, large/meaningful non-text >=3:1, primary text >=7:1).
// APCA is not used and no conformance claim is made from it.
//
// WHY `node:fs` AND NOT `./tokens.css?raw`: vitest stubs CSS requests (default
// `test.css: false`), so a raw import yields an empty string; see
// src/dashboard/styles/skin.test.ts:13-17 for the full rationale. This file sits one
// level ABOVE styles/ so that skin.test.ts's sorted stylesheet listing (its :59-70)
// is not disturbed by a new `*.test.ts` neighbour.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** A resolved sRGB colour as 0-255 encoded (non-linear) channels. */
type Channels = [number, number, number];

/** The palette's source of truth. */
const TOKENS = readFileSync(join(__dirname, 'styles', 'tokens.css'), 'utf-8');

/**
 * The base `.station` block body, i.e. the DARK theme. The pattern is anchored on
 * `^` at both ends so the light override (`.station[data-theme='slate'] {`), the
 * density block and the descendant rules (`.station .rail {`) can never be mistaken
 * for it — only the bare `.station {` selector matches.
 */
const darkBlock = (): string => {
    const match = /^\.station\s*\{([\s\S]*?)^\}/m.exec(TOKENS);
    if (match === null) throw new Error('tokens.css: the base `.station` dark block is gone');
    return match[1];
};

/** One 6-digit hex token from the dark block; a missing/renamed token throws. */
const hexOf = (block: string, name: string): string => {
    const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(block);
    if (match === null) throw new Error(`tokens.css: --${name} is missing from the dark block`);
    return match[1].toLowerCase();
};

/**
 * The `--accent-soft` mix percentage, read out of the real `color-mix()` declaration
 * rather than hardcoded, so raising or lowering the tint is followed by the guard.
 * The declaration's shape is pinned by the pattern itself: reformatting it fails loudly
 * instead of silently dropping the pair.
 */
const accentSoftPercent = (block: string): number => {
    const match =
        /--accent-soft:\s*color-mix\(\s*in srgb,\s*var\(--accent\)\s+(\d+(?:\.\d+)?)%,\s*var\(--surface\)\s*\)\s*;/.exec(block);
    if (match === null) throw new Error('tokens.css: --accent-soft is no longer an accent/surface color-mix');
    return Number(match[1]);
};

/** `#rrggbb` -> encoded channels. */
const decode = (hex: string): Channels =>
    [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as Channels;

/**
 * `color-mix(in srgb, A n%, B)` for two opaque colours: the browser composites in
 * premultiplied sRGB, which for alpha 1 reduces to a straight lerp of the ENCODED
 * (gamma'd) channel values — not of linear light. `transparent` is premultiplied
 * rgb(0,0,0,0), so mixing an opaque colour with it keeps that colour at partial alpha;
 * painting that over `--surface` lands on the same lerp, which is why the 6% role-row
 * tints below are modelled as `mix(colour, 6%, surface)`.
 */
const mix = (a: Channels, percent: number, b: Channels): Channels => {
    const n = percent / 100;
    return a.map((channel, index) => Math.round(channel * n + b[index] * (1 - n))) as Channels;
};

/** WCAG 2.2 relative luminance (the same formula WCAG 2.1 uses). */
const luminance = ([r, g, b]: Channels): number => {
    // Each channel is linearised, then weighted by the eye's sensitivity to it.
    const linear = (channel: number): number => {
        const encoded = channel / 255;
        return encoded <= 0.03928 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
};

/** WCAG 2.2 contrast ratio, always expressed as >= 1 regardless of which side is lighter. */
const contrast = (fg: Channels, bg: Channels): number => {
    const a = luminance(fg);
    const b = luminance(bg);
    const [light, dark] = a >= b ? [a, b] : [b, a];
    return (light + 0.05) / (dark + 0.05);
};

/** Two decimals: ratios are reported and asserted at the precision WCAG is quoted at. */
const round = (value: number): number => Math.round(value * 100) / 100;

const toHex = ([r, g, b]: Channels): string =>
    `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;

describe('the dark palette clears its contrast floor and stays dark', () => {
    const block = darkBlock();
    const surface = decode(hexOf(block, 'surface'));
    const raised = decode(hexOf(block, 'raised'));
    const line = decode(hexOf(block, 'line'));
    const lineStrong = decode(hexOf(block, 'line-strong'));
    const text = decode(hexOf(block, 'text'));
    const muted = decode(hexOf(block, 'muted'));
    const accent = decode(hexOf(block, 'accent'));
    const warn = decode(hexOf(block, 'warn'));
    const assistant = decode(hexOf(block, 'assistant'));
    const system = decode(hexOf(block, 'system'));
    const danger = decode(hexOf(block, 'danger'));

    // Tinted backgrounds the shell paints *on top of* the surface, so foreground text
    // is measured against the resolved tint rather than against `--surface`. The
    // percentages mirror the call sites, and the `reads the same tint percentages` test
    // below fails if a stylesheet moves without this guard moving with it.
    const tints = {
        // base.css:303 (danger button) / transcript.css:69 (error banner)
        danger12: mix(danger, 12, surface),
        // base.css:297 (warning button)
        warn14: mix(warn, 14, surface),
        // composer.css:283 (listening/stop dock)
        warn16: mix(warn, 16, surface),
        // tokens.css:42 (--accent-soft: selected rows, active buttons, live readouts)
        accentSoft: mix(accent, accentSoftPercent(block), surface),
        // base.css:327 (.btn.is-active)
        active24: mix(accent, 24, surface),
        // sessions.css:190 (the preload picker strip)
        pick10: mix(accent, 10, surface),
        // transcript.css:202 (leading system turn)
        system6: mix(system, 6, surface)
    };

    // Each row is [label, foreground, background, EXACT two-decimal ratio, design
    // floor]. The exact ratio is the assertion; the floor states why that pair is in
    // the table (body text 7:1 target, normal/secondary text 4.5:1, meaningful
    // non-text 3:1, status text on its own tint 5.5:1).
    const pairs: Array<[string, Channels, Channels, number, number]> = [
        // Primary/near-white text on every surface it is painted on.
        ['--text on --surface', text, surface, 16.68, 7],
        ['--text on --raised', text, raised, 15.06, 7],
        ['--text on --accent-soft', text, tints.accentSoft, 10.95, 7],
        ['--text on .btn.is-active (24%)', text, tints.active24, 10.37, 7],
        ['--text on preload picker (10%)', text, tints.pick10, 14.12, 7],
        ['--text on warn 14% tint', text, tints.warn14, 12.37, 7],
        ['--text on danger 12% tint', text, tints.danger12, 14.13, 7],

        // Secondary/placeholder text: .field::placeholder and .composer__input::placeholder
        // both paint --muted, so every surface those fields can sit on is covered here.
        ['--muted (placeholder) on --surface', muted, surface, 8.69, 4.5],
        ['--muted (placeholder) on --raised', muted, raised, 7.84, 4.5],
        ['--muted on --accent-soft', muted, tints.accentSoft, 5.7, 4.5],
        ['--muted on preload picker (10%)', muted, tints.pick10, 7.35, 4.5],
        ['--muted on warn 16% tint', muted, tints.warn16, 6.14, 4.5],
        ['--muted on danger 12% tint', muted, tints.danger12, 7.36, 4.5],
        ['--muted on system 6% tint', muted, tints.system6, 7.96, 4.5],

        // Accent: text, icons and the focus ring. The ring is drawn on every one of
        // these surfaces, so it must clear 3:1 everywhere (all rows here also clear
        // the 4.5:1 normal-text floor, which the accent-as-label use needs).
        ['--accent on --surface', accent, surface, 8.7, 4.5],
        ['--accent on --raised', accent, raised, 7.85, 4.5],
        ['--accent on --accent-soft', accent, tints.accentSoft, 5.71, 4.5],
        ['--accent on .btn.is-active (24%)', accent, tints.active24, 5.41, 4.5],
        ['--accent on preload picker (10%)', accent, tints.pick10, 7.36, 4.5],
        ['--accent on warn 14% tint', accent, tints.warn14, 6.45, 4.5],
        ['--accent on warn 16% tint', accent, tints.warn16, 6.15, 4.5],
        ['--accent on danger 12% tint', accent, tints.danger12, 7.37, 4.5],
        ['--accent on system 6% tint', accent, tints.system6, 7.98, 4.5],

        // Role rails / status text.
        ['--assistant on --surface', assistant, surface, 7.98, 4.5],
        ['--assistant on --raised', assistant, raised, 7.21, 4.5],
        ['--assistant on --accent-soft', assistant, tints.accentSoft, 5.24, 4.5],
        ['--danger on --surface', danger, surface, 7.56, 4.5],
        ['--danger on danger 12% tint', danger, tints.danger12, 6.41, 5.5],
        ['--warn on --surface', warn, surface, 12.33, 4.5],
        ['--warn on warn 14% tint', warn, tints.warn14, 9.14, 5.5],
        ['--warn on warn 16% tint', warn, tints.warn16, 8.71, 5.5],

        // Meaningful non-text: the control/icon boundary token. Only surfaces where
        // --line-strong is actually used as a control boundary are pinned; selected
        // tinted rows take --accent for the frame (its accent-soft row is above).
        ['--line-strong on --surface', lineStrong, surface, 4.7, 3],
        ['--line-strong on --raised', lineStrong, raised, 4.24, 3],
        ['--line-strong on preload picker (10%)', lineStrong, tints.pick10, 3.98, 3],
        ['--line-strong on danger 12% tint', lineStrong, tints.danger12, 3.98, 3]
    ];

    it.each(pairs)('%s', (label, fg, bg, ratio, floor) => {
        const measured = round(contrast(fg, bg));
        // The exact pin: a palette tweak must be intentional, not silently absorbed.
        expect(
            measured,
            `${label}: ${measured.toFixed(2)}:1 != pinned ${ratio.toFixed(2)}:1 (${toHex(fg)} on ${toHex(bg)})`
        ).toBe(ratio);
        // And the pinned ratio must still serve the pair's conformance/design floor.
        expect(
            ratio,
            `${label}: pinned ${ratio.toFixed(2)}:1 < ${floor}:1 (${toHex(fg)} on ${toHex(bg)})`
        ).toBeGreaterThanOrEqual(floor);
    });

    it('documents the quiet separator instead of claiming it meets 3:1', () => {
        // --line is DECORATIVE: panel edges, hairlines, chips. It is intentionally
        // below the non-text floor; control boundaries use --line-strong above. This
        // test exists so a future "just darken --line" sweep does not turn every
        // hairline into chrome, and so nobody cites these values as conformance.
        expect(round(contrast(line, surface))).toBe(1.51);
        expect(round(contrast(line, raised))).toBe(1.37);
        expect(contrast(line, surface)).toBeLessThan(3);
        expect(contrast(line, raised)).toBeLessThan(3);
    });

    it('still reads as a dark theme, not a washed-out midtone', () => {
        // Absolute ceiling: the midnight-indigo surface is 0.0063. Crossing 0.05
        // means the base is a midtone and "dark theme" is a lie.
        expect(round(luminance(surface))).toBeLessThan(0.05);

        // Ordering: surface < raised < text. A palette that flattens these three loses
        // the elevation cue and the text stop alike.
        expect(luminance(surface)).toBeLessThan(luminance(raised));
        expect(luminance(raised)).toBeLessThan(luminance(text));

        // Native form controls/scrollbars still paint dark.
        expect(block).toContain('color-scheme: dark');
    });

    it('keeps the role-rail twins identical to their source tokens', () => {
        // transcript.css paints user turns with --user and system turns with --system;
        // both are deliberately the accent/muted colour, and a divergence shows up as
        // two different rails in one transcript.
        expect(hexOf(block, 'user')).toBe(hexOf(block, 'accent'));
        expect(hexOf(block, 'system')).toBe(hexOf(block, 'muted'));
    });

    it('reads the same tint percentages the stylesheets still paint with', () => {
        // Guard for the hardcoded percentages above: each tint declaration has to still
        // exist verbatim in the stylesheet that uses it, or the pair maths is stale.
        const declarations: Array<[string, string]> = [
            ['base.css', 'color-mix(in srgb, var(--danger) 12%, var(--surface))'],
            ['transcript.css', 'color-mix(in srgb, var(--danger) 12%, var(--surface))'],
            ['base.css', 'color-mix(in srgb, var(--warn) 14%, var(--surface))'],
            ['composer.css', 'color-mix(in srgb, var(--warn) 16%, var(--surface))'],
            ['base.css', 'color-mix(in srgb, var(--accent) 24%, var(--surface))'],
            ['sessions.css', 'color-mix(in srgb, var(--accent) 10%, var(--surface))'],
            ['transcript.css', 'color-mix(in srgb, var(--system) 6%, transparent)'],
            ['transcript.css', 'color-mix(in srgb, var(--accent) 22%, var(--surface))']
        ];
        const offenders = declarations
            .filter(([file, declaration]) => !readFileSync(join(__dirname, 'styles', file), 'utf-8').includes(declaration))
            .map(([file, declaration]) => `${file}: ${declaration}`);
        expect(offenders).toEqual([]);
    });

    it('paints placeholder and secondary text with the measured --muted token', () => {
        // The ratio rows above are only real if the rendered placeholders still use the
        // token. Both shared/feature placeholders are declared once, here.
        const fieldSource = readFileSync(join(__dirname, 'styles', 'base.css'), 'utf-8').replace(
            /\/\*[\s\S]*?\*\//g,
            ''
        );
        expect(/\.station \.field::placeholder \{[^}]*color: var\(--muted\)/.test(fieldSource)).toBe(
            true
        );
        const composerSource = readFileSync(join(__dirname, 'styles', 'composer.css'), 'utf-8').replace(
            /\/\*[\s\S]*?\*\//g,
            ''
        );
        expect(
            /\.station \.composer__input::placeholder \{[^}]*color: var\(--muted\)/.test(
                composerSource
            )
        ).toBe(true);
    });
});
