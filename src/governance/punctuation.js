// Punctuation stitching after clause/modifier deletion and safe punctuation governance helpers.

const SOFT_PAUSE_CHARS = new Set(['，', '、', ',', '；', ';']);
const HARD_STOP_CHARS = new Set(['。', '！', '？', '!', '?', '…', '\n', '“', '「', '『', '（', '(', '：', ':']);

/**
 * Stitches punctuation artifacts cleanly when a matched phrase/clause is deleted (replaced with "").
 * Operates strictly on the local boundary between `leftText` and `rightText`.
 * @param {string} leftText
 * @param {string} rightText
 * @returns {{ left: string, right: string }}
 */
export function stitchDeletedBoundary(leftText = '', rightText = '') {
    let left = String(leftText ?? '');
    let right = String(rightText ?? '');

    if (!right) {
        return { left, right };
    }

    const leftTail = left.length > 0 ? left[left.length - 1] : '';
    const rightHead = right[0];

    // If deletion happened at sentence/line start or right after a hard stop/opening quote,
    // trim leading orphan comma/pause from the right side (e.g., "，转身走了" -> "转身走了").
    if ((!leftTail || HARD_STOP_CHARS.has(leftTail)) && SOFT_PAUSE_CHARS.has(rightHead)) {
        right = right.slice(1);
        return { left, right };
    }

    // Collapse duplicated pause punctuation across the deleted gap:
    // e.g. "他，" + "，转身走了" -> "他，转身走了"; "他、" + "，转身" -> "他，转身".
    if (SOFT_PAUSE_CHARS.has(leftTail) && SOFT_PAUSE_CHARS.has(rightHead)) {
        if (leftTail === '、' && (rightHead === '，' || rightHead === ',')) {
            left = left.slice(0, -1);
        } else {
            right = right.slice(1);
        }
        return { left, right };
    }

    // If left ended with a soft pause and right begins with a terminal stop (e.g. "他，"+"。"),
    // drop the redundant pause before the terminal stop.
    if (SOFT_PAUSE_CHARS.has(leftTail) && (rightHead === '。' || rightHead === '！' || rightHead === '？')) {
        left = left.slice(0, -1);
        return { left, right };
    }

    // Collapse double ASCII spaces created by deletion.
    if (leftTail === ' ' && rightHead === ' ') {
        right = right.slice(1);
    }

    return { left, right };
}

/**
 * Checks whether a target match at [matchStart, matchEnd) is protected by any protectWord
 * appearing around the match inside `text`.
 * @param {string} text
 * @param {number} matchStart
 * @param {number} matchEnd
 * @param {string[]} protectWords
 * @returns {boolean}
 */
export function isMatchProtectedByWords(text, matchStart, matchEnd, protectWords = []) {
    if (!Array.isArray(protectWords) || protectWords.length === 0) return false;
    const source = String(text ?? '');
    const matchLength = matchEnd - matchStart;
    for (const rawWord of protectWords) {
        const word = String(rawWord || '').trim();
        if (!word || word.length < matchLength) continue;
        const searchStart = Math.max(0, matchEnd - word.length);
        const searchEnd = Math.min(source.length, matchStart + word.length);
        const windowText = source.slice(searchStart, searchEnd);
        let pos = windowText.indexOf(word);
        while (pos >= 0) {
            const absStart = searchStart + pos;
            const absEnd = absStart + word.length;
            if (absStart <= matchStart && absEnd >= matchEnd) {
                return true;
            }
            pos = windowText.indexOf(word, pos + 1);
        }
    }
    return false;
}
