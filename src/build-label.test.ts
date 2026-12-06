import { describe, expect, it } from 'vitest';
import { formatBuildStamp, formatChatProductTitle, formatChatUiLabel } from './build-label';

describe('formatBuildStamp', () => {
    it('formats month, day, hour, minute and second as MM.DD.HHMMSS', () => {
        expect(formatBuildStamp(new Date(2026, 11, 6, 14, 30, 22))).toBe('12.06.143022');
        expect(formatBuildStamp(new Date(2026, 10, 24, 12, 0, 0))).toBe('11.24.120000');
        expect(formatBuildStamp(new Date(2026, 10, 8, 23, 59, 59))).toBe('11.08.235959');
    });

    it('pads every part to its fixed width', () => {
        expect(formatBuildStamp(new Date(2030, 0, 5, 9, 7, 3))).toBe('01.05.090703');
        expect(formatBuildStamp(new Date(2027, 11, 31, 0, 0, 9))).toBe('12.31.000009');
        expect(formatBuildStamp(new Date(2026, 10, 9, 0, 30, 0))).toBe('11.09.003000');
    });
});

describe('the branded labels', () => {
    it('prefixes the same stamp with the station and product names', () => {
        expect(formatChatUiLabel('12.06.143022')).toBe('Chat 12.06.143022');
        expect(formatChatProductTitle('12.06.143022')).toBe('Chat Assistant 12.06.143022');
    });
});
