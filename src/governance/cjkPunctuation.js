// Context-aware English-to-Chinese punctuation normalizer for Chinese prose paragraphs (Claude adaptation).
// Operates strictly within the two-level nested editable scope while freezing technical spans
// (HTML/XML tags & comments, code blocks/inline code, URLs, Markdown link targets, SillyTavern {{macros}})
// and protecting numbers (1,000 / 3.14 / 12:30), English contractions (don't / it's), and pure-English paragraphs.
import { resolveTwoLevelScopePlan } from '../scope/slicer.js';
import { collectMvuStatusPlaceholderRanges, mergeScopeTagsWithBuiltins } from '../scope/model.js';
import { mergeSortedRanges, subtractScopeRanges } from '../scope/slicer.js';

const CJK_CHAR_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf]/u;
const CJK_OR_PUNCT_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf，。！？；：、“”‘’（）《》【】〈〉—…]/u;
const ASCII_LETTER_REGEX = /[A-Za-z]/u;
const ASCII_ALNUM_REGEX = /[A-Za-z0-9]/u;
const DIGIT_REGEX = /[0-9]/u;
const CLOSING_CJK_BRACKET_OR_QUOTE = /[”’）〉》】」』]/u;
const OPENING_CJK_BRACKET_OR_QUOTE = /[“‘（〈《【「『]/u;

// Technical spans inside editable prose that must never have their ASCII punctuation altered.
const TECHNICAL_SPAN_PATTERNS = [
    /```[\s\S]*?(?:```|$)/gu,
    /~~~[\s\S]*?(?:~~~|$)/gu,
    /`[^`\n]+`/gu,
    /<!--[\s\S]*?(?:-->|$)/gu,
    /<\/?[A-Za-z!][^<>\n]*>/gu,
    /\{\{[\s\S]*?\}\}/gu,
    /\]\([^)\n]*\)/gu,
    /https?:\/\/[^\s)>"'】）]+/gu,
];

function isCjk(ch = '') {
    return Boolean(ch) && CJK_CHAR_REGEX.test(ch);
}

function isCjkOrCjkPunct(ch = '') {
    return Boolean(ch) && CJK_OR_PUNCT_REGEX.test(ch);
}

function isAsciiLetter(ch = '') {
    return Boolean(ch) && ASCII_LETTER_REGEX.test(ch);
}

function isAsciiAlnum(ch = '') {
    return Boolean(ch) && ASCII_ALNUM_REGEX.test(ch);
}

function isDigit(ch = '') {
    return Boolean(ch) && DIGIT_REGEX.test(ch);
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

function collectTechnicalSpansInSlice(sliceText, sliceOffset = 0) {
    const ranges = [];
    for (const baseRegex of TECHNICAL_SPAN_PATTERNS) {
        const regex = new RegExp(baseRegex.source, baseRegex.flags);
        let match;
        while ((match = regex.exec(sliceText)) !== null) {
            const matched = String(match[0] || '');
            if (!matched) {
                regex.lastIndex += 1;
                continue;
            }
            ranges.push({
                start: sliceOffset + match.index,
                end: sliceOffset + match.index + matched.length,
            });
        }
    }
    return mergeSortedRanges(ranges);
}

function findPrevNonSpace(text, fromIndex, getChar) {
    for (let idx = fromIndex; idx >= 0; idx--) {
        const ch = getChar(idx);
        if (ch !== ' ' && ch !== '\t') return ch;
    }
    return '';
}

function findNextNonSpaceIndex(text, fromIndex) {
    for (let idx = fromIndex; idx < text.length; idx++) {
        const ch = text[idx];
        if (ch !== ' ' && ch !== '\t') return idx;
    }
    return -1;
}

function buildQuoteAndParenReplacementMap(seg) {
    const charMap = new Map();
    const rawChar = (idx) => (idx >= 0 && idx < seg.length ? seg[idx] : '');

    // 1. Straight double quotes "..." -> “...”
    const doubleQuoteIndices = [];
    for (let i = 0; i < seg.length; i++) {
        if (seg[i] === '"') doubleQuoteIndices.push(i);
    }
    for (let p = 0; p + 1 < doubleQuoteIndices.length; p += 2) {
        const openIdx = doubleQuoteIndices[p];
        const closeIdx = doubleQuoteIndices[p + 1];
        const inner = seg.slice(openIdx + 1, closeIdx);
        const leftNonSpace = findPrevNonSpace(seg, openIdx - 1, rawChar);
        const rightNonSpaceIdx = findNextNonSpaceIndex(seg, closeIdx + 1);
        const rightNonSpace = rightNonSpaceIdx >= 0 ? seg[rightNonSpaceIdx] : '';
        if (CJK_CHAR_REGEX.test(inner)
            || isCjkOrCjkPunct(leftNonSpace)
            || isCjkOrCjkPunct(rightNonSpace)
            || /[,:;?!.]/u.test(leftNonSpace)) {
            charMap.set(openIdx, '“');
            charMap.set(closeIdx, '”');
        }
    }
    if (doubleQuoteIndices.length % 2 === 1) {
        const oddIdx = doubleQuoteIndices[doubleQuoteIndices.length - 1];
        const leftNonSpace = findPrevNonSpace(seg, oddIdx - 1, rawChar);
        const rightNonSpaceIdx = findNextNonSpaceIndex(seg, oddIdx + 1);
        const rightNonSpace = rightNonSpaceIdx >= 0 ? seg[rightNonSpaceIdx] : '';
        if (!leftNonSpace && rightNonSpace) {
            charMap.set(oddIdx, '“');
        } else if (!rightNonSpace && leftNonSpace) {
            charMap.set(oddIdx, '”');
        } else if (isCjkOrCjkPunct(rightNonSpace) && !isCjk(leftNonSpace)) {
            charMap.set(oddIdx, '“');
        } else if (isCjkOrCjkPunct(leftNonSpace) || /[.?!]/u.test(leftNonSpace)) {
            charMap.set(oddIdx, '”');
        }
    }

    // 2. Straight single quotes '...' -> ‘...’ (skipping English contractions like don't / it's)
    const singleQuoteIndices = [];
    for (let i = 0; i < seg.length; i++) {
        if (seg[i] !== "'") continue;
        if (isAsciiAlnum(rawChar(i - 1)) && isAsciiAlnum(rawChar(i + 1))) continue;
        singleQuoteIndices.push(i);
    }
    for (let p = 0; p + 1 < singleQuoteIndices.length; p += 2) {
        const openIdx = singleQuoteIndices[p];
        const closeIdx = singleQuoteIndices[p + 1];
        const inner = seg.slice(openIdx + 1, closeIdx);
        if (CJK_CHAR_REGEX.test(inner)) {
            charMap.set(openIdx, '‘');
            charMap.set(closeIdx, '’');
        }
    }

    // 3. Parentheses (...) -> （...） only when wrapping CJK prose (never function calls or numbers like (1) / (12:30))
    const parenRegex = /\(([^()]+)\)/gu;
    let match;
    while ((match = parenRegex.exec(seg)) !== null) {
        const openIdx = match.index;
        const closeIdx = openIdx + match[0].length - 1;
        const inner = match[1];
        const prev = rawChar(openIdx - 1);
        if (CJK_CHAR_REGEX.test(inner) && prev !== ']' && !isAsciiAlnum(prev)) {
            charMap.set(openIdx, '（');
            charMap.set(closeIdx, '）');
        }
    }

    return charMap;
}

function isMacroOrInlineCodeEndBefore(source, segStart) {
    if (!source || segStart <= 0) return false;
    if (source[segStart - 1] === '`') return true;
    if (segStart >= 2 && source[segStart - 2] === '}' && source[segStart - 1] === '}') return true;
    return false;
}

function collectProseSegmentEdits(seg, segStart, source = '') {
    if (!seg) return [];
    const charMap = buildQuoteAndParenReplacementMap(seg);
    const followsInlinePlaceholder = isMacroOrInlineCodeEndBefore(source, segStart);
    const effectiveChar = (idx) => {
        if (idx === -1 && followsInlinePlaceholder) return '中';
        if (idx < 0 || idx >= seg.length) return '';
        return charMap.get(idx) ?? seg[idx];
    };
    const maybeConsumeSingleTrailingSpace = (afterIndex) => {
        if (seg[afterIndex] !== ' ' || seg[afterIndex + 1] === ' ') return afterIndex;
        const following = effectiveChar(afterIndex + 1);
        return isCjkOrCjkPunct(following) ? afterIndex + 1 : afterIndex;
    };

    const edits = [];
    for (let i = 0; i < seg.length; i++) {
        if (charMap.has(i)) {
            const mapped = charMap.get(i);
            let endIdx = i + 1;
            if (CLOSING_CJK_BRACKET_OR_QUOTE.test(mapped)) {
                endIdx = maybeConsumeSingleTrailingSpace(endIdx);
            }
            edits.push({
                start: segStart + i,
                end: segStart + endIdx,
                replacement: mapped,
            });
            i = endIdx - 1;
            continue;
        }

        const ch = seg[i];

        // Ellipsis: ... -> ……
        if (ch === '.' && seg[i + 1] === '.' && seg[i + 2] === '.') {
            let runEnd = i + 3;
            while (seg[runEnd] === '.') runEnd += 1;
            const leftNonSpace = findPrevNonSpace(seg, i - 1, effectiveChar);
            const rightNonSpaceIdx = findNextNonSpaceIndex(seg, runEnd);
            const rightNonSpace = rightNonSpaceIdx >= 0 ? effectiveChar(rightNonSpaceIdx) : '';
            if (isCjkOrCjkPunct(leftNonSpace) || isCjkOrCjkPunct(rightNonSpace)) {
                const consumedEnd = maybeConsumeSingleTrailingSpace(runEnd);
                edits.push({
                    start: segStart + i,
                    end: segStart + consumedEnd,
                    replacement: '……',
                });
                i = consumedEnd - 1;
            } else {
                i = runEnd - 1;
            }
            continue;
        }

        // Single sentence-ending period after CJK or closing CJK bracket/quote: . -> 。
        if (ch === '.' && seg[i - 1] !== '.' && seg[i + 1] !== '.') {
            const prev = effectiveChar(i - 1);
            const next = effectiveChar(i + 1);
            if ((isCjk(prev) || CLOSING_CJK_BRACKET_OR_QUOTE.test(prev)) && !isAsciiAlnum(next)) {
                const consumedEnd = maybeConsumeSingleTrailingSpace(i + 1);
                edits.push({
                    start: segStart + i,
                    end: segStart + consumedEnd,
                    replacement: '。',
                });
                i = consumedEnd - 1;
            }
            continue;
        }

        // Comma: , -> ，
        if (ch === ',') {
            const prev = effectiveChar(i - 1);
            const next = effectiveChar(i + 1);
            if (isDigit(prev) && isDigit(next)) continue;
            const nextNonSpaceIdx = findNextNonSpaceIndex(seg, i + 1);
            const nextNonSpace = nextNonSpaceIdx >= 0 ? effectiveChar(nextNonSpaceIdx) : '';
            if (isAsciiLetter(prev) && isAsciiLetter(nextNonSpace)) continue;

            if (isCjk(prev)
                || CLOSING_CJK_BRACKET_OR_QUOTE.test(prev)
                || isCjk(nextNonSpace)
                || OPENING_CJK_BRACKET_OR_QUOTE.test(nextNonSpace)) {
                const consumedEnd = maybeConsumeSingleTrailingSpace(i + 1);
                edits.push({
                    start: segStart + i,
                    end: segStart + consumedEnd,
                    replacement: '，',
                });
                i = consumedEnd - 1;
            }
            continue;
        }

        // Question & Exclamation runs: ? / ! / ?! / !? -> ？ / ！ / ？！ / ！？
        if (ch === '?' || ch === '!') {
            let runEnd = i + 1;
            while (seg[runEnd] === '?' || seg[runEnd] === '!') runEnd += 1;
            const prev = effectiveChar(i - 1);
            const nextNonSpaceIdx = findNextNonSpaceIndex(seg, runEnd);
            const nextNonSpace = nextNonSpaceIdx >= 0 ? effectiveChar(nextNonSpaceIdx) : '';

            // Keep pure-English exclamations/questions like “What?!” untouched when preceded by ASCII letter and not followed by CJK prose
            const shouldConvert = isCjk(prev)
                || CLOSING_CJK_BRACKET_OR_QUOTE.test(prev)
                || (!isAsciiLetter(prev) && (isCjk(nextNonSpace) || CLOSING_CJK_BRACKET_OR_QUOTE.test(nextNonSpace)));

            if (shouldConvert) {
                let converted = '';
                for (let k = i; k < runEnd; k++) {
                    converted += seg[k] === '?' ? '？' : '！';
                }
                const consumedEnd = maybeConsumeSingleTrailingSpace(runEnd);
                edits.push({
                    start: segStart + i,
                    end: segStart + consumedEnd,
                    replacement: converted,
                });
                i = consumedEnd - 1;
            } else {
                i = runEnd - 1;
            }
            continue;
        }

        // Colon: : -> ：
        if (ch === ':') {
            const prev = effectiveChar(i - 1);
            const next = effectiveChar(i + 1);
            if (prev === ':' || next === ':') continue;
            if (isDigit(prev) && isDigit(next)) continue;
            const nextNonSpaceIdx = findNextNonSpaceIndex(seg, i + 1);
            const nextNonSpace = nextNonSpaceIdx >= 0 ? effectiveChar(nextNonSpaceIdx) : '';
            if (isAsciiLetter(prev) && (next === '/' || isAsciiLetter(nextNonSpace))) continue;

            if (isCjk(prev) || CLOSING_CJK_BRACKET_OR_QUOTE.test(prev)) {
                const consumedEnd = maybeConsumeSingleTrailingSpace(i + 1);
                edits.push({
                    start: segStart + i,
                    end: segStart + consumedEnd,
                    replacement: '：',
                });
                i = consumedEnd - 1;
            }
            continue;
        }

        // Semicolon: ; -> ； (skipping HTML entities like &nbsp; / &#39;)
        if (ch === ';') {
            const entityPrefix = seg.slice(Math.max(0, i - 11), i);
            if (/&[A-Za-z0-9#]{1,10}$/u.test(entityPrefix)) continue;
            const prev = effectiveChar(i - 1);
            if (isCjk(prev) || CLOSING_CJK_BRACKET_OR_QUOTE.test(prev)) {
                const consumedEnd = maybeConsumeSingleTrailingSpace(i + 1);
                edits.push({
                    start: segStart + i,
                    end: segStart + consumedEnd,
                    replacement: '；',
                });
                i = consumedEnd - 1;
            }
        }
    }

    return edits;
}

/**
 * Normalizes English ASCII punctuation into Chinese full-width punctuation strictly within
 * Chinese writing paragraphs inside the two-level nested editable scope.
 * Also freezes CoT tags (<think>/<thinking>) even if user left builtin CoT scope tags off,
 * plus HTML tags/comments, code blocks, URLs, Markdown links, numbers, and English words.
 *
 * @param {string} text
 * @param {object} [settings={}]
 * @param {{ trackedRanges?: Array<object>, protectedRanges?: Array<{start:number,end:number}>, allowUnclosedTarget?: boolean, allowUnclosedProtected?: boolean, useZhVariantCompat?: boolean, zhVariantOptions?: object }} [options={}]
 * @returns {{ text: string, ranges: Array<object>, stats: { totalFixed: number }, valid: boolean }}
 */
export function normalizeScopedCjkPunctuation(text, settings = {}, options = {}) {
    const source = String(text ?? '');
    const initialTracked = Array.isArray(options.trackedRanges)
        ? options.trackedRanges.map((range) => ({ ...range }))
        : [];
    if (!source) {
        return { text: source, ranges: initialTracked, stats: { totalFixed: 0 }, valid: true };
    }

    // Ensure builtin CoT tags (<think>/<thinking>) are always excluded from prose punctuation conversion
    // unless explicitly targeted as Level 1 body tags.
    const mergedScopeTags = mergeScopeTagsWithBuiltins(
        settings?.scopeTags,
        settings?.scopeTagBuiltinDismissed,
    );
    const plan = resolveTwoLevelScopePlan(source, {
        ...settings,
        scopeTags: mergedScopeTags,
    }, {
        allowUnclosedTarget: options.allowUnclosedTarget === true,
        allowUnclosedProtected: options.allowUnclosedProtected === true,
        useZhVariantCompat: options.useZhVariantCompat === true,
        zhVariantOptions: options.zhVariantOptions,
        extraExcludedRanges: [
            ...collectMvuStatusPlaceholderRanges(source),
            ...(Array.isArray(options.protectedRanges) ? options.protectedRanges : []),
        ],
    });

    if (!plan.editableRanges.length) {
        return { text: source, ranges: initialTracked, stats: { totalFixed: 0 }, valid: true };
    }

    const allEdits = [];

    for (const editable of plan.editableRanges) {
        if (!editable || editable.end <= editable.start) continue;
        const rawSlice = source.slice(editable.start, editable.end);
        const technicalRanges = collectTechnicalSpansInSlice(rawSlice, editable.start);
        const proseRanges = subtractScopeRanges([{ start: editable.start, end: editable.end }], technicalRanges);
        if (!proseRanges.length) continue;

        // Split editable slice into lines so pure-English paragraphs are skipped as a whole,
        // while lines containing CJK characters have their non-technical prose segments normalized.
        let lineStart = editable.start;
        while (lineStart < editable.end) {
            const nlIdx = source.indexOf('\n', lineStart);
            const lineEnd = nlIdx === -1 || nlIdx >= editable.end ? editable.end : nlIdx;
            if (lineEnd > lineStart) {
                const lineProseSpans = [];
                for (const pr of proseRanges) {
                    if (pr.end <= lineStart) continue;
                    if (pr.start >= lineEnd) break;
                    const s = Math.max(lineStart, pr.start);
                    const e = Math.min(lineEnd, pr.end);
                    if (e > s) lineProseSpans.push({ start: s, end: e });
                }
                const combinedProseOnLine = lineProseSpans.map((sp) => source.slice(sp.start, sp.end)).join('');
                if (CJK_CHAR_REGEX.test(combinedProseOnLine)) {
                    for (const sp of lineProseSpans) {
                        const segText = source.slice(sp.start, sp.end);
                        const segEdits = collectProseSegmentEdits(segText, sp.start, source);
                        if (segEdits.length > 0) allEdits.push(...segEdits);
                    }
                }
            }
            lineStart = lineEnd + 1;
        }
    }

    if (allEdits.length === 0) {
        return { text: source, ranges: initialTracked, stats: { totalFixed: 0 }, valid: true };
    }

    let output = '';
    let cursor = 0;
    let delta = 0;
    let trackedRanges = initialTracked;

    for (const edit of allEdits) {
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

    return {
        text: output,
        ranges: trackedRanges,
        stats: { totalFixed: allEdits.length },
        valid: true,
    };
}
