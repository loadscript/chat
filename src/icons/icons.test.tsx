// Deterministic tests for the shared SVG icon family: every icon must share
// the one stroke-system contract (24x24 grid, currentColor stroke, width 2,
// round caps/joins, decorative-only a11y) so icons can sit side by side as
// one visual family, and each icon locks its exact path geometry so an
// accidental redraw is a test failure, not a silent UI change.
//
// The components are re-exported from @rightless/icons (see index.ts); the
// geometry pins below include the per-element presentation attribute block
// because the shared definitions are self-contained portable markup (each
// path carries its own fill/stroke attributes — see
// packages/rightless/icons/src/components/svg/definitions.ts).
import { render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { describe, expect, it } from 'vitest';
import {
    BookIcon,
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ChevronUpIcon,
    CloseIcon,
    CopyIcon,
    EditIcon,
    ForkIcon,
    MenuIcon,
    MicIcon,
    SettingsIcon,
    SwitchIcon
} from '.';

// The per-element presentation block every stroked path carries (from the
// shared definitions)
const S =
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';

// The full family as [name, Component, exact inner SVG markup] rows so the
// shared contract runs against ALL icons and the geometry pin of each icon
// lives in exactly one place.
const family: ReadonlyArray<readonly [string, ComponentType<{ size?: number }>, string]> = [
    ['menu', MenuIcon, `<path d="M3 6h18M3 12h18M3 18h18" ${S}></path>`],
    // Voice input toggle glyph (composer mic): capsule body + cradle arc +
    // stand stroke, all in the family's path-only path-data convention.
    ['mic', MicIcon, `<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" ${S}></path><path d="M19 10v2a7 7 0 0 1-14 0v-2" ${S}></path><path d="M12 19v3" ${S}></path>`],
    ['close', CloseIcon, `<path d="M6 6l12 12M18 6L6 18" ${S}></path>`],
    ['edit', EditIcon, `<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" ${S}></path>`],
    [
        'copy',
        CopyIcon,
        `<rect x="9" y="9" width="13" height="13" rx="2" ${S}></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" ${S}></path>`
    ],
    // The copy controls' success tick (R3): one angled check stroke on the same
    // 24-grid, re-exported from the shared icon package for the message and
    // system-prompt buttons.
    ['check', CheckIcon, `<path d="M4 12 L10 18 L20 6" ${S}></path>`],
    // data-icon machine names follow the SHARED registry keys (camelCase) —
    // the former local family used kebab-case ('chevron-right'); the
    // re-export keeps registry name and data-icon hook in one vocabulary
    ['chevronRight', ChevronRightIcon, `<path d="M9 6l6 6-6 6" ${S}></path>`],
    ['chevronDown', ChevronDownIcon, `<path d="M6 9l6 6 6-6" ${S}></path>`],
    ['chevronUp', ChevronUpIcon, `<path d="M6 15l6-6 6 6" ${S}></path>`],
    ['switch', SwitchIcon, `<path d="M4 7h16l-3-3" ${S}></path><path d="M20 17H4l3 3" ${S}></path>`],
    // The bar's configuration glyph (header settings button): gear ring + hub, the
    // shared Lucide "settings" geometry from the icon package's registry.
    ['settings', SettingsIcon, `<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" ${S}></path><circle cx="12" cy="12" r="3" ${S}></circle>`],
    ['fork', ForkIcon, `<circle cx="6" cy="5" r="3" ${S}></circle><circle cx="18" cy="5" r="3" ${S}></circle><circle cx="18" cy="19" r="3" ${S}></circle><path d="M6 8v3a5 5 0 0 0 5 5h4" ${S}></path><path d="M18 8v8" ${S}></path>`],
    // T3 preload source: the book glyph shared by the System block's toggle and
    // the sidebar's "Preloaded" badge.
    ['book', BookIcon, `<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" ${S}></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" ${S}></path>`]
];

describe('icons', () => {
    it('draws every icon on the shared 24x24 stroke system with the decorative-a11y contract', () => {
        for (const [name, Icon] of family) {
            const { container, unmount } = render(<Icon />);
            const svg = container.querySelector(`svg[data-icon="${name}"]`) as SVGSVGElement;
            expect(svg).not.toBeNull();
            // Default box: 16px square...
            expect(svg.getAttribute('width')).toBe('16');
            expect(svg.getAttribute('height')).toBe('16');
            // ...on the shared 24x24 drawing grid...
            expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
            // ...stroke-only geometry inherited from the surrounding text color...
            expect(svg.getAttribute('fill')).toBe('none');
            expect(svg.getAttribute('stroke')).toBe('currentColor');
            expect(svg.getAttribute('stroke-width')).toBe('2');
            expect(svg.getAttribute('stroke-linecap')).toBe('round');
            expect(svg.getAttribute('stroke-linejoin')).toBe('round');
            // ...and decorative-only accessibility (controls own the names).
            expect(svg.getAttribute('aria-hidden')).toBe('true');
            expect(svg.getAttribute('focusable')).toBe('false');
            unmount();
        }
    });

    it('locks every icon to its exact path geometry', () => {
        for (const [name, Icon, markup] of family) {
            const { container, unmount } = render(<Icon />);
            const svg = container.querySelector(`svg[data-icon="${name}"]`) as SVGSVGElement;
            expect(svg.innerHTML).toBe(markup);
            unmount();
        }
    });

    it('keeps the box square when a size is passed and lets spread props override the defaults', () => {
        render(<MenuIcon size={20} data-testid="menu" aria-label="Menu" aria-hidden={false} />);
        const svg = screen.getByTestId('menu');
        expect(svg.getAttribute('width')).toBe('20');
        expect(svg.getAttribute('height')).toBe('20');
        // Spread props land AFTER the defaults: a consumer promoting the icon
        // to meaningful content can override the decorative a11y defaults.
        expect(svg.getAttribute('aria-label')).toBe('Menu');
        expect(svg.getAttribute('aria-hidden')).toBe('false');
    });
});
