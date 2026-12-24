// Native Anti-Censorship Obfuscation Operator (避敏混淆算子) for ST-Purifier.
// Uses bundled offline vendor/pinyin-pro (100% local, zero CDN, TauriTavern desktop & mobile compatible)
// to transform sensitive/blocked words via separator insertion, tone/plain pinyin, initials, or readable CJK+pinyin mix.

import { pinyin } from '../../vendor/pinyin-pro/index.mjs';

export const OBFUSCATE_MODES = [
    'separator_dot',
    'homophone_mix',
    'pinyin_plain',
    'pinyin_tone',
    'pinyin_initial',
];

export const DEFAULT_OBFUSCATE_MODE = 'separator_dot';
export const DEFAULT_OBFUSCATE_SEPARATOR = '·';

const CJK_CHAR_REGEX = /[\u4e00-\u9fff]/u;

export function normalizeObfuscateMode(mode) {
    return OBFUSCATE_MODES.includes(mode) ? mode : DEFAULT_OBFUSCATE_MODE;
}

export function normalizeObfuscateSeparator(sep) {
    const raw = String(sep ?? '');
    if (raw === '') return DEFAULT_OBFUSCATE_SEPARATOR;
    return raw.slice(0, 4);
}

function toCharSyllables(word, toneType = 'none') {
    const chars = Array.from(String(word ?? ''));
    if (chars.length === 0) return [];
    try {
        const result = pinyin(word, {
            toneType,
            type: 'array',
            nonZh: 'consecutive',
        });
        if (Array.isArray(result) && result.length > 0) {
            return result;
        }
    } catch {
        // Fallback to raw chars if pinyin lookup fails
    }
    return chars;
}

/**
 * Obfuscates a matched sensitive/blocked word deterministically without external calls.
 * @param {string} matchedText
 * @param {{ mode?: string, separator?: string }} [config={}]
 * @returns {string}
 */
export function obfuscateMatchedWord(matchedText, config = {}) {
    const text = String(matchedText ?? '');
    if (!text) return '';

    const mode = normalizeObfuscateMode(config.mode);
    const separator = normalizeObfuscateSeparator(config.separator);
    const chars = Array.from(text);

    switch (mode) {
        case 'separator_dot': {
            if (chars.length <= 1) return `${text}${separator}`;
            return chars.join(separator);
        }
        case 'pinyin_plain': {
            return toCharSyllables(text, 'none').join('');
        }
        case 'pinyin_tone': {
            return toCharSyllables(text, 'symbol').join(' ');
        }
        case 'pinyin_initial': {
            try {
                const initials = pinyin(text, {
                    pattern: 'first',
                    toneType: 'none',
                    type: 'array',
                });
                if (Array.isArray(initials) && initials.length > 0) {
                    return initials.join('').toLowerCase();
                }
            } catch {
                // ignore
            }
            return toCharSyllables(text, 'none').map((s) => s[0] || '').join('');
        }
        case 'homophone_mix': {
            // Keeps human readability high while breaking exact CJK keyword matching:
            // - 1 char: tone pinyin
            // - 2 chars: [char0] + plainPinyin(char1)
            // - >=3 chars: [char0] + plainPinyin(middle) + [lastChar]
            if (chars.length === 1) {
                return toCharSyllables(text, 'symbol').join('');
            }
            const syllables = chars.map((ch) => (
                CJK_CHAR_REGEX.test(ch) ? toCharSyllables(ch, 'none').join('') : ch
            ));
            if (chars.length === 2) {
                return `${chars[0]}${syllables[1]}`;
            }
            const middle = syllables.slice(1, -1).join('');
            return `${chars[0]}${middle}${chars[chars.length - 1]}`;
        }
        default:
            return chars.length > 1 ? chars.join(separator) : text;
    }
}
