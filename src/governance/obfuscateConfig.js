// Lightweight, zero-dictionary configuration & separator helpers for the obfuscate operator.
// Keeps the 539KB offline pinyin-pro dictionary out of the startup static import graph
// unless a pinyin/homophone obfuscation rule is actually enabled.

export const OBFUSCATE_MODES = [
    'separator_dot',
    'homophone_mix',
    'pinyin_plain',
    'pinyin_tone',
    'pinyin_initial',
];

export const DEFAULT_OBFUSCATE_MODE = 'separator_dot';
export const DEFAULT_OBFUSCATE_SEPARATOR = '·';

export function normalizeObfuscateMode(mode) {
    return OBFUSCATE_MODES.includes(mode) ? mode : DEFAULT_OBFUSCATE_MODE;
}

export function normalizeObfuscateSeparator(sep) {
    const raw = String(sep ?? '');
    if (raw === '') return DEFAULT_OBFUSCATE_SEPARATOR;
    return raw.slice(0, 4);
}

export function isPinyinObfuscateMode(mode) {
    const normalized = normalizeObfuscateMode(mode);
    return normalized !== 'separator_dot';
}

export function obfuscateWithSeparator(matchedText, separatorInput = DEFAULT_OBFUSCATE_SEPARATOR) {
    const text = String(matchedText ?? '');
    if (!text) return '';
    const separator = normalizeObfuscateSeparator(separatorInput);
    const chars = Array.from(text);
    if (chars.length <= 1) return `${text}${separator}`;
    return chars.join(separator);
}

let registeredPinyinObfuscator = null;

export function registerPinyinObfuscator(fn) {
    if (typeof fn === 'function') {
        registeredPinyinObfuscator = fn;
    }
}

export function getRegisteredPinyinObfuscator() {
    return registeredPinyinObfuscator;
}
