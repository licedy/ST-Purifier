// Dialogue quotation range detection for narration-only text governance rules.

const PAIRED_QUOTES = new Map([
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
]);

/**
 * Collects dialogue ranges wrapped by Chinese quotes (“...”, 「...」, 『...』)
 * or straight double quotes ("...").
 * Unclosed quotes stop at paragraph breaks so a stray quote never swallows the entire message.
 * @param {string} text
 * @returns {Array<{start: number, end: number}>}
 */
export function collectDialogueRanges(text = '') {
    const source = String(text ?? '');
    if (!source) return [];

    const ranges = [];
    let index = 0;

    while (index < source.length) {
        const ch = source[index];

        if (PAIRED_QUOTES.has(ch)) {
            const closeChar = PAIRED_QUOTES.get(ch);
            let depth = 1;
            let cursor = index + 1;
            let foundEnd = -1;

            while (cursor < source.length) {
                const cur = source[cursor];
                if (cur === '\n' && source[cursor + 1] === '\n') break;
                if (cur === ch) {
                    depth += 1;
                } else if (cur === closeChar) {
                    depth -= 1;
                    if (depth === 0) {
                        foundEnd = cursor + 1;
                        break;
                    }
                }
                cursor += 1;
            }

            if (foundEnd > index) {
                ranges.push({ start: index, end: foundEnd });
                index = foundEnd;
                continue;
            }
            index += 1;
            continue;
        }

        if (ch === '"') {
            let cursor = index + 1;
            let foundEnd = -1;
            while (cursor < source.length) {
                const cur = source[cursor];
                if (cur === '\n') break;
                if (cur === '\\') {
                    cursor += 2;
                    continue;
                }
                if (cur === '"') {
                    foundEnd = cursor + 1;
                    break;
                }
                cursor += 1;
            }
            if (foundEnd > index) {
                ranges.push({ start: index, end: foundEnd });
                index = foundEnd;
                continue;
            }
            index += 1;
            continue;
        }

        index += 1;
    }

    return ranges;
}

/**
 * Checks whether [start, end) overlaps any range in a sorted non-overlapping range list.
 * @param {number} start
 * @param {number} end
 * @param {Array<{start: number, end: number}>} ranges
 * @returns {boolean}
 */
export function isRangeOverlappingAny(start, end, ranges = []) {
    if (!Array.isArray(ranges) || ranges.length === 0) return false;
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const range = ranges[mid];
        if (end <= range.start) {
            hi = mid - 1;
        } else if (start >= range.end) {
            lo = mid + 1;
        } else {
            return true;
        }
    }
    return false;
}

/**
 * Checks whether a narration match [start, end) should be skipped due to dialogue quote protection.
 * Protects any match inside or crossing a dialogue quote, while allowing narration shell patterns
 * (such as `某种名为“嫉妒”的情绪`) that strictly enclose a short punctuation-free inline scare-quote label.
 * @param {number} start
 * @param {number} end
 * @param {Array<{start: number, end: number}>} ranges
 * @param {string} [sourceText='']
 * @returns {boolean}
 */
export function isMatchProtectedByDialogue(start, end, ranges = [], sourceText = '') {
    if (!Array.isArray(ranges) || ranges.length === 0) return false;
    let lo = 0;
    let hi = ranges.length - 1;
    let hitIndex = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const range = ranges[mid];
        if (end <= range.start) {
            hi = mid - 1;
        } else if (start >= range.end) {
            lo = mid + 1;
        } else {
            hitIndex = mid;
            hi = mid - 1;
        }
    }
    if (hitIndex < 0) return false;

    for (let i = hitIndex; i < ranges.length; i++) {
        const range = ranges[i];
        if (range.start >= end) break;
        if (range.end <= start) continue;

        const strictlyEnclosed = start < range.start && range.end < end;
        const spanLen = range.end - range.start;
        if (strictlyEnclosed && spanLen >= 2 && spanLen <= 12) {
            if (!sourceText) continue;
            const inner = sourceText.length === (end - start)
                ? sourceText.slice(range.start - start + 1, range.end - start - 1)
                : sourceText.slice(range.start + 1, range.end - 1);
            if (!/[，,。！？!?：:；;\n]/u.test(inner)) {
                continue;
            }
        }
        return true;
    }
    return false;
}

