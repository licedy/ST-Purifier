// Two-level scope-aware punctuation flood governance.
// Normalizes consecutive duplicate marks and caps per-floor em-dash / ellipsis / exclamation density
// strictly inside editable narration prose while skipping dialogue quotes and protected tags.
import { resolveTwoLevelScopePlan } from '../scope/slicer.js';
import { collectMvuStatusPlaceholderRanges } from '../scope/model.js';
import { collectDialogueRanges, isRangeOverlappingAny } from './dialogue.js';

export const DEFAULT_PUNCTUATION_GOVERNANCE = Object.freeze({
    maxDashesPerFloor: 2,
    maxEllipsesPerFloor: 3,
    maxExclamationsPerFloor: 3,
    skipDialogue: true,
});

const PUNCT_RUN_REGEX = /—{2,}|…{2,}|\.{3,}|[！!]+/gu;
const LEFT_PAUSE_OR_BREAK_REGEX = /[，、；：。！？,.!?;:\s(\[（【「『“"]$/u;
const RIGHT_PUNCT_REGEX = /^[，、；：。！？,.!?;:)\]）】」』”"]/u;
const LEFT_TERMINAL_REGEX = /[。！？.!?]$/u;
const RIGHT_TERMINAL_REGEX = /^[。！？.!?]/u;

function clampNonNegativeInt(value, fallback, max = 50) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(max, parsed);
}

export function resolvePunctuationGovernanceConfig(settings = {}) {
    const raw = settings?.punctuationGovernance && typeof settings.punctuationGovernance === 'object'
        ? settings.punctuationGovernance
        : {};
    return {
        maxDashesPerFloor: clampNonNegativeInt(
            raw.maxDashesPerFloor,
            DEFAULT_PUNCTUATION_GOVERNANCE.maxDashesPerFloor,
        ),
        maxEllipsesPerFloor: clampNonNegativeInt(
            raw.maxEllipsesPerFloor,
            DEFAULT_PUNCTUATION_GOVERNANCE.maxEllipsesPerFloor,
        ),
        maxExclamationsPerFloor: clampNonNegativeInt(
            raw.maxExclamationsPerFloor,
            DEFAULT_PUNCTUATION_GOVERNANCE.maxExclamationsPerFloor,
        ),
        skipDialogue: raw.skipDialogue !== false,
    };
}

function projectTrackedRangesThroughReplacement(ranges, start, end, replacementLength) {
    const delta = replacementLength - (end - start);
    return ranges.map((range) => {
        if (range.end <= start) return range;
        if (range.start >= end) {
            return { ...range, start: range.start + delta, end: range.end + delta };
        }
        return {
            ...range,
            start: range.start < start ? range.start : start,
            end: end < range.end
                ? start + replacementLength + (range.end - end)
                : start + replacementLength,
        };
    });
}

function chooseDowngradedDash(source, absStart, absEnd) {
    const leftChar = absStart > 0 ? source[absStart - 1] : '';
    const rightChar = absEnd < source.length ? source[absEnd] : '';
    if (!leftChar || leftChar === '\n' || LEFT_PAUSE_OR_BREAK_REGEX.test(leftChar)) {
        return '';
    }
    if (!rightChar || rightChar === '\n') {
        return '。';
    }
    if (RIGHT_PUNCT_REGEX.test(rightChar)) {
        return '';
    }
    return '，';
}

function chooseDowngradedEllipsis(source, absStart, absEnd, isAscii) {
    const leftChar = absStart > 0 ? source[absStart - 1] : '';
    const rightChar = absEnd < source.length ? source[absEnd] : '';
    if (LEFT_TERMINAL_REGEX.test(leftChar) || RIGHT_TERMINAL_REGEX.test(rightChar)) {
        return '';
    }
    return isAscii ? '.' : '。';
}

function chooseDowngradedExclamation(source, absStart, absEnd, isFullWidth) {
    const leftChar = absStart > 0 ? source[absStart - 1] : '';
    const rightChar = absEnd < source.length ? source[absEnd] : '';
    if (LEFT_TERMINAL_REGEX.test(leftChar) || RIGHT_TERMINAL_REGEX.test(rightChar)) {
        return '';
    }
    return isFullWidth ? '。' : '.';
}

/**
 * Applies punctuation flood governance strictly inside the two-level nested editable scope.
 * Preserves dialogue quotes (when skipDialogue !== false), protected tags, MVU placeholders,
 * and projects any tracked ranges cleanly.
 * @param {string} text
 * @param {object} [settings={}]
 * @param {{ trackedRanges?: Array<object>, protectedRanges?: Array<{start:number,end:number}>, useZhVariantCompat?: boolean, zhVariantOptions?: object }} [options={}]
 * @returns {{ text: string, ranges: Array<object>, stats: { dashesFixed: number, ellipsesFixed: number, exclamationsFixed: number, totalFixed: number }, valid: boolean }}
 */
export function applyPunctuationFloodGovernance(text, settings = {}, options = {}) {
    const source = String(text ?? '');
    const initialTracked = Array.isArray(options.trackedRanges)
        ? options.trackedRanges.map((range) => ({ ...range }))
        : [];
    const emptyStats = { dashesFixed: 0, ellipsesFixed: 0, exclamationsFixed: 0, totalFixed: 0 };

    if (!source) {
        return { text: source, ranges: initialTracked, stats: emptyStats, valid: true };
    }

    const plan = resolveTwoLevelScopePlan(source, settings, {
        allowUnclosedTarget: false,
        allowUnclosedProtected: false,
        useZhVariantCompat: options.useZhVariantCompat === true,
        zhVariantOptions: options.zhVariantOptions,
    });
    if (!plan.editableRanges.length) {
        return { text: source, ranges: initialTracked, stats: emptyStats, valid: true };
    }

    const config = resolvePunctuationGovernanceConfig(settings);
    const dialogueRanges = config.skipDialogue ? collectDialogueRanges(source) : [];
    const protectedRanges = [
        ...collectMvuStatusPlaceholderRanges(source),
        ...(Array.isArray(options.protectedRanges) ? options.protectedRanges : []),
    ];

    let dashCount = 0;
    let ellipsisCount = 0;
    let exclamationCount = 0;
    let dashesFixed = 0;
    let ellipsesFixed = 0;
    let exclamationsFixed = 0;
    const edits = [];

    for (const editable of plan.editableRanges) {
        if (!editable || editable.end <= editable.start) continue;
        const slice = source.slice(editable.start, editable.end);
        const regex = new RegExp(PUNCT_RUN_REGEX.source, PUNCT_RUN_REGEX.flags);
        let match;
        while ((match = regex.exec(slice)) !== null) {
            const matchedText = String(match[0] || '');
            if (!matchedText) {
                regex.lastIndex += 1;
                continue;
            }
            const absStart = editable.start + match.index;
            const absEnd = absStart + matchedText.length;

            if (protectedRanges.some((range) => absStart < range.end && range.start < absEnd)) {
                continue;
            }
            if (config.skipDialogue && isRangeOverlappingAny(absStart, absEnd, dialogueRanges)) {
                continue;
            }

            const firstChar = matchedText[0];
            if (firstChar === '—') {
                dashCount += 1;
                if (dashCount > config.maxDashesPerFloor) {
                    const replacement = chooseDowngradedDash(source, absStart, absEnd);
                    edits.push({ start: absStart, end: absEnd, replacement });
                    dashesFixed += 1;
                } else if (matchedText.length > 2) {
                    edits.push({ start: absStart, end: absEnd, replacement: '——' });
                    dashesFixed += 1;
                }
                continue;
            }

            if (firstChar === '…' || firstChar === '.') {
                ellipsisCount += 1;
                const isAscii = firstChar === '.';
                if (ellipsisCount > config.maxEllipsesPerFloor) {
                    const replacement = chooseDowngradedEllipsis(source, absStart, absEnd, isAscii);
                    edits.push({ start: absStart, end: absEnd, replacement });
                    ellipsesFixed += 1;
                } else if (!isAscii && matchedText.length > 2) {
                    edits.push({ start: absStart, end: absEnd, replacement: '……' });
                    ellipsesFixed += 1;
                } else if (isAscii && matchedText.length > 3) {
                    edits.push({ start: absStart, end: absEnd, replacement: '...' });
                    ellipsesFixed += 1;
                }
                continue;
            }

            if (firstChar === '！' || firstChar === '!') {
                exclamationCount += 1;
                const isFullWidth = matchedText.includes('！');
                if (exclamationCount > config.maxExclamationsPerFloor) {
                    const replacement = chooseDowngradedExclamation(source, absStart, absEnd, isFullWidth);
                    edits.push({ start: absStart, end: absEnd, replacement });
                    exclamationsFixed += 1;
                } else if (matchedText.length > 1) {
                    edits.push({ start: absStart, end: absEnd, replacement: isFullWidth ? '！' : '!' });
                    exclamationsFixed += 1;
                }
            }
        }
    }

    if (edits.length === 0) {
        return { text: source, ranges: initialTracked, stats: emptyStats, valid: true };
    }

    let output = '';
    let cursor = 0;
    let delta = 0;
    let trackedRanges = initialTracked;

    for (const edit of edits) {
        if (edit.start < cursor) continue;
        output += source.slice(cursor, edit.start);
        output += edit.replacement;
        const currentStart = edit.start + delta;
        const currentEnd = edit.end + delta;
        trackedRanges = projectTrackedRangesThroughReplacement(
            trackedRanges,
            currentStart,
            currentEnd,
            edit.replacement.length,
        );
        delta += edit.replacement.length - (edit.end - edit.start);
        cursor = edit.end;
    }
    output += source.slice(cursor);

    const totalFixed = dashesFixed + ellipsesFixed + exclamationsFixed;
    return {
        text: output,
        ranges: trackedRanges,
        stats: { dashesFixed, ellipsesFixed, exclamationsFixed, totalFixed },
        valid: true,
    };
}
