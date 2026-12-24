// Clause-Level Surgical Scalpel (分句手术刀) for ST-Purifier.
// Safely excises standalone short cliché micro-expression / somatic clauses while:
// 1. Enforcing a strict net clause character length cap (maxClauseLen, 6~40, default 16~18) so plot clauses are never cut;
// 2. Protecting transitive action / relational object clauses containing guard markers (着/把/被/像/对/往/朝/落/到);
// 3. Matching combinational slot skeletons ([部位槽] + [可选修饰槽] + [状态槽], each individually toggleable) or clause patterns;
// 4. Forward-inheriting a simple leading subject (他/她/你/我/角色名, stripping possessive 的) onto a subject-less next clause;
// 5. Promoting a preceding clause's trailing soft comma (，) to the excised clause's terminal stop (。/！/？/……) at sentence end.

import { collectDialogueRanges, isRangeOverlappingAny } from './dialogue.js';
import { isMatchProtectedByWords } from './punctuation.js';
import { fnv1a32 } from './hash.js';

export const DEFAULT_CLAUSE_MAX_LEN = 18;
export const MIN_CLAUSE_MAX_LEN = 6;
export const MAX_CLAUSE_MAX_LEN = 40;
export const DEFAULT_CLAUSE_GUARD_CHARS = ['着', '把', '被', '像', '对', '往', '朝', '落', '到'];

const SOFT_CLAUSE_DELIMITERS = new Set(['，', ',', '、', '；', ';']);
const TERMINAL_CLAUSE_DELIMITERS = new Set(['。', '！', '？', '!', '?', '\n']);
const NON_NET_CHARS_REGEX = /[\s，,、；;。！？!?…—\-“”"‘’'「」『』（）()【】[\]《》<>·]/gu;

const BUILTIN_SUBJECT_PRONOUNS = [
    '他们', '她们', '你们', '我们', '它们',
    '他', '她', '你', '我', '它',
];

const NEXT_CLAUSE_HAS_OWN_SUBJECT_PREFIXES = [
    '他们', '她们', '你们', '我们', '它们',
    '他', '她', '你', '我', '它',
    '这', '那', '此', '谁', '有人', '没人', '众人', '大家', '两人', '双方',
    '空气', '四周', '屋里', '屋内', '房间', '客厅', '走廊', '窗外', '门外', '身后', '眼前', '耳边',
    '话音', '声音', '嗓音', '目光', '视线', '眼神', '脚步', '动作', '手指', '指尖', '掌心', '呼吸',
];

function escapeRegExpLiteral(value) {
    return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function clampClauseMaxLen(value, fallback = DEFAULT_CLAUSE_MAX_LEN) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(Math.max(Math.round(num), MIN_CLAUSE_MAX_LEN), MAX_CLAUSE_MAX_LEN);
}

export function normalizeClauseGuardChars(input) {
    if (Array.isArray(input)) {
        const list = [...new Set(input.map((item) => String(item ?? '').trim()).filter(Boolean))];
        return list.length > 0 ? list : [...DEFAULT_CLAUSE_GUARD_CHARS];
    }
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return [];
        const tokens = trimmed.includes('/') || trimmed.includes(',') || trimmed.includes('，') || trimmed.includes('、')
            ? trimmed.split(/[/,，、\s]+/)
            : Array.from(trimmed);
        return [...new Set(tokens.map((item) => item.trim()).filter(Boolean))];
    }
    return [...DEFAULT_CLAUSE_GUARD_CHARS];
}

/**
 * Parses a compact human-readable skeleton expression such as:
 * "[指节 / 关节] + [(可省略) / 微微 / 隐隐] + [泛白 / 发白]"
 * into normalized slot arrays. Also supports wildcard token `<1~6字>` or `*`.
 * @param {string|Array<Array<string>>} spec
 * @returns {Array<Array<string>>}
 */
export function parseSkeletonSpecToSlots(spec) {
    if (Array.isArray(spec)) {
        return spec
            .map((slot) => (Array.isArray(slot) ? slot.map((item) => String(item ?? '').trim()) : []))
            .filter((slot) => slot.length > 0);
    }
    const raw = String(spec ?? '').trim();
    if (!raw) return [];

    const bracketMatches = [...raw.matchAll(/\[([^\]]+)\]/g)];
    const parts = bracketMatches.length > 0
        ? bracketMatches.map((m) => m[1])
        : raw.split(/\s*\+\s*/);

    const slots = [];
    for (const rawPart of parts) {
        let part = String(rawPart ?? '').trim();
        if (!part) continue;

        let isOptionalPart = false;
        if (part.endsWith('?') && !part.endsWith('\\?')) {
            isOptionalPart = true;
            part = part.slice(0, -1).trim();
        }
        if (part.startsWith('(') && part.endsWith(')')) {
            let depth = 0;
            let wrapsWhole = true;
            for (let i = 0; i < part.length; i++) {
                if (part[i] === '(') depth += 1;
                else if (part[i] === ')') depth -= 1;
                if (depth === 0 && i < part.length - 1) {
                    wrapsWhole = false;
                    break;
                }
            }
            if (wrapsWhole && !/^(?:可省|可省略|空|optional)$/i.test(part.slice(1, -1).trim())) {
                part = part.slice(1, -1).trim();
            }
        }

        const options = part.split(/\s*[\/|]\s*/).map((token) => token.trim()).filter((token) => token.length > 0);
        if (options.length === 0) continue;
        const normalizedSlot = options.map((token) => {
            if (/^\(?(?:可省|可省略|空|optional)\)?$/i.test(token)) return '';
            return token;
        });
        if (isOptionalPart && !normalizedSlot.includes('')) {
            normalizedSlot.unshift('');
        }
        slots.push(normalizedSlot);
    }
    return slots;
}

export function formatSlotsToSkeletonSpec(slots = []) {
    if (!Array.isArray(slots) || slots.length === 0) return '';
    return slots
        .map((slot) => {
            if (!Array.isArray(slot) || slot.length === 0) return '';
            const rendered = slot.map((token) => (token === '' ? '(可省略)' : token)).join(' / ');
            return `[${rendered}]`;
        })
        .filter(Boolean)
        .join(' + ');
}

export function normalizeClauseSkeletonList(rawSkeletons = []) {
    if (!Array.isArray(rawSkeletons)) return [];
    const normalized = [];
    for (let index = 0; index < rawSkeletons.length; index++) {
        const item = rawSkeletons[index];
        if (!item) continue;
        if (typeof item === 'string') {
            const spec = item.trim();
            if (!spec) continue;
            const slots = parseSkeletonSpecToSlots(spec);
            if (slots.length === 0) continue;
            normalized.push({
                id: `sk-${index + 1}`,
                label: `骨架 ${index + 1}`,
                spec: formatSlotsToSkeletonSpec(slots),
                slots,
                enabled: true,
            });
            continue;
        }
        if (typeof item === 'object') {
            const rawSpec = String(item.spec || item.pattern || '').trim();
            const slots = Array.isArray(item.slots) && item.slots.length > 0
                ? parseSkeletonSpecToSlots(item.slots)
                : parseSkeletonSpecToSlots(rawSpec);
            if (slots.length === 0) continue;
            normalized.push({
                id: String(item.id || `sk-${index + 1}`),
                label: String(item.label || `骨架 ${index + 1}`),
                spec: formatSlotsToSkeletonSpec(slots),
                slots,
                enabled: item.enabled !== false,
            });
        }
    }
    return normalized;
}

function slotTokenToRegexPattern(token) {
    if (token === '') return '';
    const rangeWildcard = /^<(\d+)~(\d+)字(?:[^>]*)>$/.exec(token);
    if (rangeWildcard) {
        const min = Math.max(1, Number(rangeWildcard[1]));
        const max = Math.max(min, Number(rangeWildcard[2]));
        return `[\\u4e00-\\u9fa5]{${min},${max}}`;
    }
    if (token === '*') {
        return '[\\u4e00-\\u9fa5]{1,6}';
    }
    return escapeRegExpLiteral(token);
}

export function compileSkeletonToRegex(skeleton) {
    const slots = Array.isArray(skeleton?.slots) ? skeleton.slots : parseSkeletonSpecToSlots(skeleton?.spec || '');
    if (slots.length === 0) return null;

    const slotPatterns = slots.map((slot) => {
        const hasOptional = slot.includes('');
        const nonEmpty = [...new Set(slot.filter((t) => t !== ''))]
            .sort((a, b) => b.length - a.length)
            .map(slotTokenToRegexPattern)
            .filter(Boolean);
        if (nonEmpty.length === 0) return '';
        const group = `(?:${nonEmpty.join('|')})`;
        return hasOptional ? `${group}?` : group;
    }).filter(Boolean);

    if (slotPatterns.length === 0) return null;
    return new RegExp(slotPatterns.join(''), 'u');
}

/**
 * Tokenizes prose text into natural clauses while keeping quoted dialogue spans intact.
 * Each clause record covers `[start, end)` where:
 * - `[start, bodyStart)` is leading indentation / whitespace
 * - `[bodyStart, bodyEnd)` is the clause body text
 * - `[bodyEnd, end)` is the trailing delimiter (including `……` or `？！` clusters)
 * @param {string} text
 * @param {Array<{start:number,end:number}>} [dialogueRanges]
 * @returns {Array<object>}
 */
export function tokenizeNaturalClauses(text, dialogueRanges = null) {
    const source = String(text ?? '');
    if (!source) return [];
    const quotes = Array.isArray(dialogueRanges) ? dialogueRanges : collectDialogueRanges(source);
    const clauses = [];

    let quoteIdx = 0;
    let clauseStart = 0;
    let index = 0;

    const pushClause = (rawStart, bodyEnd, fullEnd) => {
        if (fullEnd <= rawStart) return;
        let bodyStart = rawStart;
        while (bodyStart < bodyEnd && (source[bodyStart] === ' ' || source[bodyStart] === '\t' || source[bodyStart] === '\u3000')) {
            bodyStart += 1;
        }
        const trailingPunct = source.slice(bodyEnd, fullEnd);
        const leadingWhitespace = source.slice(rawStart, bodyStart);
        const bodyText = source.slice(bodyStart, bodyEnd);
        const firstDelim = trailingPunct[0] || '';
        const isTerminal = !trailingPunct
            || firstDelim === '…'
            || TERMINAL_CLAUSE_DELIMITERS.has(firstDelim);
        const isSoftPause = Boolean(trailingPunct) && SOFT_CLAUSE_DELIMITERS.has(firstDelim);

        clauses.push({
            start: rawStart,
            bodyStart,
            bodyEnd,
            end: fullEnd,
            leadingWhitespace,
            bodyText,
            trailingPunct,
            isTerminal,
            isSoftPause,
        });
    };

    while (index < source.length) {
        while (quoteIdx < quotes.length && quotes[quoteIdx].end <= index) {
            quoteIdx += 1;
        }
        if (quoteIdx < quotes.length && index >= quotes[quoteIdx].start && index < quotes[quoteIdx].end) {
            index = quotes[quoteIdx].end;
            continue;
        }

        const ch = source[index];
        if (ch === '\n') {
            pushClause(clauseStart, index, index + 1);
            index += 1;
            clauseStart = index;
            continue;
        }

        if (SOFT_CLAUSE_DELIMITERS.has(ch)) {
            let punctEnd = index + 1;
            while (punctEnd < source.length && (source[punctEnd] === ' ' || source[punctEnd] === '\t')) {
                punctEnd += 1;
            }
            pushClause(clauseStart, index, punctEnd);
            index = punctEnd;
            clauseStart = index;
            continue;
        }

        if (TERMINAL_CLAUSE_DELIMITERS.has(ch) || (ch === '…' && source[index + 1] === '…')) {
            let punctEnd = index + 1;
            while (
                punctEnd < source.length
                && (
                    source[punctEnd] === '。'
                    || source[punctEnd] === '！'
                    || source[punctEnd] === '？'
                    || source[punctEnd] === '!'
                    || source[punctEnd] === '?'
                    || source[punctEnd] === '…'
                    || source[punctEnd] === '”'
                    || source[punctEnd] === '」'
                    || source[punctEnd] === '』'
                )
            ) {
                if (
                    (source[punctEnd] === '”' || source[punctEnd] === '」' || source[punctEnd] === '』')
                    && isRangeOverlappingAny(punctEnd, punctEnd + 1, quotes)
                ) {
                    break;
                }
                punctEnd += 1;
            }
            pushClause(clauseStart, index, punctEnd);
            index = punctEnd;
            clauseStart = index;
            continue;
        }

        index += 1;
    }

    if (clauseStart < source.length) {
        pushClause(clauseStart, source.length, source.length);
    }

    return clauses;
}

export function countNetClauseChars(clauseBody = '') {
    return String(clauseBody ?? '').replace(NON_NET_CHARS_REGEX, '').length;
}

function buildSubjectCandidateList(subjectNames = []) {
    const custom = (Array.isArray(subjectNames) ? subjectNames : [])
        .map((name) => String(name ?? '').trim())
        .filter((name) => name.length >= 1 && name.length <= 12);
    return [...new Set([...custom, ...BUILTIN_SUBJECT_PRONOUNS])].sort((a, b) => b.length - a.length);
}

/**
 * Extracts a simple leading subject from a clause body if the subject directly precedes
 * (optionally with `的` or short adverb `却/又/也/只是`) the matched cliché span.
 * Example:
 * - "他指节微微泛白" (matchStartInBody = 1) -> { subject: "他", hasPossessiveDe: false }
 * - "他的指节微微泛白" (matchStartInBody = 2) -> { subject: "他", hasPossessiveDe: true }
 * - "陆沉眸色一暗" (subjectNames=['陆沉']) -> { subject: "陆沉", hasPossessiveDe: false }
 */
export function extractLeadingClauseSubject(clauseBody, matchStartInBody, subjectNames = []) {
    const body = String(clauseBody ?? '');
    if (!body || matchStartInBody <= 0) return null;
    const prefix = body.slice(0, matchStartInBody).trim();
    if (!prefix) return null;

    const candidates = buildSubjectCandidateList(subjectNames);
    for (const candidate of candidates) {
        if (!prefix.startsWith(candidate)) continue;
        const remainder = prefix.slice(candidate.length).trim();
        if (remainder === '') {
            return { subject: candidate, hasPossessiveDe: false };
        }
        if (remainder === '的') {
            return { subject: candidate, hasPossessiveDe: true };
        }
        if (/^(?:却|又|也|便|就|只是|忽然|突然|微微|轻轻)$/.test(remainder)) {
            return { subject: candidate, hasPossessiveDe: false };
        }
    }
    return null;
}

export function doesClauseAlreadyHaveSubject(clauseBody, subjectNames = []) {
    const trimmed = String(clauseBody ?? '').trim();
    if (!trimmed) return true;
    if (/^[“"「『（(]/.test(trimmed)) return true;
    const prefixes = [...buildSubjectCandidateList(subjectNames), ...NEXT_CLAUSE_HAS_OWN_SUBJECT_PREFIXES];
    return prefixes.some((prefix) => trimmed.startsWith(prefix));
}

function clauseContainsGuardOutsideSkeleton(clauseBody, matchStart, matchEnd, guardChars = []) {
    if (!Array.isArray(guardChars) || guardChars.length === 0) return false;
    const outsideText = `${clauseBody.slice(0, matchStart)}${clauseBody.slice(matchEnd)}`;
    if (!outsideText) return false;
    return guardChars.some((guard) => guard && outsideText.includes(guard));
}

function projectRangesThroughEdit(ranges, editStart, editEnd, replacementLength) {
    if (!Array.isArray(ranges) || ranges.length === 0) return ranges;
    const delta = replacementLength - (editEnd - editStart);
    return ranges.map((range) => {
        if (range.end <= editStart) return range;
        if (range.start >= editEnd) {
            return { ...range, start: range.start + delta, end: range.end + delta };
        }
        return {
            ...range,
            start: range.start < editStart ? range.start : editStart,
            end: editEnd < range.end
                ? editStart + replacementLength + (range.end - editEnd)
                : editStart + replacementLength,
        };
    });
}

function buildClauseHitFingerprint(ruleKey, clauseBody, matchedSpan) {
    return `surgery:${fnv1a32(`${ruleKey}|${clauseBody}|${matchedSpan}`).toString(16)}`;
}

const SENTENCE_END_PUNCT = new Set(['。', '！', '？', '!', '?']);
const SENTENCE_CLOSE_QUOTES = new Set(['”', '」', '』', '"', '’', "'"]);

function isSentenceStartBoundary(text, pos) {
    if (pos <= 0) return true;
    const prev = text[pos - 1];
    if (prev === '\n' || prev === '\r' || SENTENCE_END_PUNCT.has(prev)) return true;
    if (SENTENCE_CLOSE_QUOTES.has(prev) && pos >= 2 && SENTENCE_END_PUNCT.has(text[pos - 2])) return true;
    return false;
}

/**
 * Extracts the complete containing sentence around `[start, end)` together with both the
 * before-edit and after-edit segments (respecting boundary punctuation trims) for the
 * floor drawer's expandable "全句" context view.
 *
 * @param {string} text
 * @param {number} start
 * @param {number} end
 * @param {string} [replacement='']
 * @param {{ leftTrim?: number, rightTrim?: number, maxRadius?: number }} [options={}]
 * @returns {{ beforePrefix: string, beforeMatch: string, beforeSuffix: string, afterPrefix: string, afterReplacement: string, afterSuffix: string } | null}
 */
export function buildHitSentenceContext(text, start, end, replacement = '', options = {}) {
    const source = String(text ?? '');
    if (!source || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > source.length) {
        return null;
    }
    const maxRadius = Math.max(24, Number(options.maxRadius) || 110);
    const minLeft = Math.max(0, start - maxRadius);
    const maxRight = Math.min(source.length, end + maxRadius);

    let sentStart = start;
    while (sentStart > minLeft && !isSentenceStartBoundary(source, sentStart)) {
        sentStart -= 1;
    }

    let sentEnd = end;
    let reachedNaturalEnd = false;
    while (sentEnd < maxRight) {
        const ch = source[sentEnd];
        if (ch === '\n' || ch === '\r') {
            reachedNaturalEnd = true;
            break;
        }
        if (SENTENCE_END_PUNCT.has(ch)) {
            sentEnd += 1;
            while (sentEnd < maxRight && (SENTENCE_END_PUNCT.has(source[sentEnd]) || source[sentEnd] === '…')) {
                sentEnd += 1;
            }
            while (sentEnd < maxRight && SENTENCE_CLOSE_QUOTES.has(source[sentEnd])) {
                sentEnd += 1;
            }
            reachedNaturalEnd = true;
            break;
        }
        sentEnd += 1;
    }
    if (sentEnd >= source.length) reachedNaturalEnd = true;

    const clippedLeft = sentStart > 0 && !isSentenceStartBoundary(source, sentStart);
    const clippedRight = sentEnd < source.length && !reachedNaturalEnd;

    let rawPrefix = source.slice(sentStart, start);
    let rawSuffix = source.slice(end, sentEnd);
    const beforeMatch = source.slice(start, end);

    const trimLead = rawPrefix.match(/^[\t ]+/);
    if (trimLead) rawPrefix = rawPrefix.slice(trimLead[0].length);
    const trimTrail = rawSuffix.match(/[\t ]+$/);
    if (trimTrail) rawSuffix = rawSuffix.slice(0, rawSuffix.length - trimTrail[0].length);

    const leftEllipsis = clippedLeft ? '…' : '';
    const rightEllipsis = clippedRight ? '…' : '';

    const leftTrim = Math.max(0, Math.min(rawPrefix.length, Number(options.leftTrim) || 0));
    const rightTrim = Math.max(0, Math.min(rawSuffix.length, Number(options.rightTrim) || 0));

    return {
        beforePrefix: `${leftEllipsis}${rawPrefix}`,
        beforeMatch,
        beforeSuffix: `${rawSuffix}${rightEllipsis}`,
        afterPrefix: `${leftEllipsis}${leftTrim > 0 ? rawPrefix.slice(0, rawPrefix.length - leftTrim) : rawPrefix}`,
        afterReplacement: String(replacement ?? ''),
        afterSuffix: `${rightTrim > 0 ? rawSuffix.slice(rightTrim) : rawSuffix}${rightEllipsis}`,
    };
}

/**
 * Executes Clause-Level Surgical Excision on a single editable prose segment.
 * Supports tracked ranges projection, densityGate, per-hit floorPins (ignore / manual text),
 * forward subject inheritance, and sentence-final comma-to-terminal promotion.
 *
 * @param {string} segmentText
 * @param {object} processor Compiled clause-surgery processor
 * @param {object} [options={}]
 * @returns {{ text: string, ranges: Array<object>, hits: Array<object> }}
 */
export function applyClauseSurgeryToSegment(segmentText, processor, options = {}) {
    const source = String(segmentText ?? '');
    let trackedRanges = Array.isArray(options.trackedRanges)
        ? options.trackedRanges.map((r) => ({ ...r }))
        : [];
    const hits = [];
    if (!source || !processor) {
        return { text: source, ranges: trackedRanges, hits };
    }

    const gov = processor.governance || {};
    const maxClauseLen = clampClauseMaxLen(gov.maxClauseLen, DEFAULT_CLAUSE_MAX_LEN);
    const guardChars = Array.isArray(gov.guardChars) ? gov.guardChars : DEFAULT_CLAUSE_GUARD_CHARS;
    const subjectNames = Array.isArray(options.subjectNames) ? options.subjectNames : [];
    const protectedRanges = Array.isArray(options.protectedRanges) ? options.protectedRanges : [];
    const dialogueRanges = gov.skipDialogue !== false
        ? (Array.isArray(options.dialogueRanges) ? options.dialogueRanges : collectDialogueRanges(source))
        : [];
    const compiledMatchers = Array.isArray(processor.clauseMatchers) ? processor.clauseMatchers : [];
    if (compiledMatchers.length === 0) {
        return { text: source, ranges: trackedRanges, hits };
    }

    const clauses = tokenizeNaturalClauses(source, dialogueRanges);
    if (clauses.length === 0) {
        return { text: source, ranges: trackedRanges, hits };
    }

    const floorPins = options.floorPins || null;
    const ignoredSet = floorPins?.ignored instanceof Set ? floorPins.ignored : new Set();
    const manualMap = floorPins?.manualEdits && typeof floorPins.manualEdits === 'object' ? floorPins.manualEdits : {};

    // Pass 1: Identify candidate surgical clauses passing all 5 gates
    const candidates = [];
    for (let cIdx = 0; cIdx < clauses.length; cIdx++) {
        const clause = clauses[cIdx];
        const body = clause.bodyText;
        if (!body || !body.trim()) continue;

        if (protectedRanges.some((r) => clause.bodyStart < r.end && r.start < clause.bodyEnd)) continue;
        if (gov.skipDialogue !== false && isRangeOverlappingAny(clause.bodyStart, clause.bodyEnd, dialogueRanges)) continue;

        const netLen = countNetClauseChars(body);
        if (netLen === 0 || netLen > maxClauseLen) continue;

        let matchedInfo = null;
        for (const matcher of compiledMatchers) {
            const regex = new RegExp(matcher.regex.source, matcher.regex.flags.replace(/g/g, ''));
            const m = regex.exec(body);
            if (!m || !m[0]) continue;
            const matchStartInBody = m.index;
            const matchEndInBody = matchStartInBody + m[0].length;
            const absMatchStart = clause.bodyStart + matchStartInBody;
            const absMatchEnd = clause.bodyStart + matchEndInBody;

            if (gov.protectWords?.length > 0 && isMatchProtectedByWords(source, absMatchStart, absMatchEnd, gov.protectWords)) {
                continue;
            }
            if (clauseContainsGuardOutsideSkeleton(body, matchStartInBody, matchEndInBody, guardChars)) {
                continue;
            }
            matchedInfo = {
                matchedSpan: m[0],
                skeletonLabel: matcher.label || '',
                matchStartInBody,
                matchEndInBody,
            };
            break;
        }

        if (!matchedInfo) continue;

        // Also ensure removing the matched skeleton (+ optional leading subject & tiny filler) doesn't cut a clause
        // that actually carries substantial unrelated plot predicates!
        const leadingSubj = extractLeadingClauseSubject(body, matchedInfo.matchStartInBody, subjectNames);
        const prefixConsumed = leadingSubj ? matchedInfo.matchStartInBody : 0;
        const leftoverBefore = body.slice(prefixConsumed, matchedInfo.matchStartInBody).replace(NON_NET_CHARS_REGEX, '');
        const leftoverAfter = body.slice(matchedInfo.matchEndInBody).replace(NON_NET_CHARS_REGEX, '');
        // Allow up to 4 net chars of minor complement/aspect around the skeleton (e.g. "了", "着些", "了几分")
        if (leftoverBefore.length + leftoverAfter.length > 5) {
            continue;
        }

        candidates.push({
            clauseIndex: cIdx,
            clause,
            leadingSubj,
            ...matchedInfo,
        });
    }

    if (candidates.length === 0) {
        return { text: source, ranges: trackedRanges, hits };
    }

    // Gate 4: Per-floor density gate (shared across scopes if _densityState provided, else local)
    const gateConfig = gov.densityGate?.enabled ? gov.densityGate : null;
    const sharedGate = options.densityGateState || null;
    const totalFloorHits = sharedGate ? sharedGate.totalHits : candidates.length;
    if (gateConfig && totalFloorHits < gateConfig.minFloorHits) {
        return { text: source, ranges: trackedRanges, hits };
    }

    // Decide final edits on clauses (building clean edit patches from left to right)
    const excisedIndices = new Set();
    const edits = [];

    for (const cand of candidates) {
        if (gateConfig) {
            const seenIdx = sharedGate ? sharedGate.seenValidHits++ : cand.clauseIndex;
            if (seenIdx < gateConfig.keepFirst) {
                continue;
            }
        }

        const { clauseIndex, clause, leadingSubj, matchedSpan, skeletonLabel } = cand;
        const fingerprint = buildClauseHitFingerprint(processor.ruleKey || 'clause', clause.bodyText, matchedSpan);
        const isIgnored = ignoredSet.has(fingerprint);
        const hasManual = Object.prototype.hasOwnProperty.call(manualMap, fingerprint);

        if (isIgnored) {
            hits.push({
                fingerprint,
                ruleKey: processor.ruleKey || '',
                ruleName: processor.ruleName || '分句手术',
                remark: skeletonLabel || processor.remark || '',
                operator: 'clause_surgery',
                matchedText: clause.bodyText + clause.trailingPunct,
                replacementText: clause.bodyText + clause.trailingPunct,
                snippet: clause.bodyText + clause.trailingPunct,
                sentenceContext: buildHitSentenceContext(source, clause.bodyStart, clause.end, clause.bodyText + clause.trailingPunct),
                isIgnored: true,
                canSwap: false,
                poolCandidates: [],
            });
            continue;
        }

        if (hasManual) {
            const customText = String(manualMap[fingerprint] ?? '');
            edits.push({
                start: clause.bodyStart,
                end: clause.end,
                replacement: customText,
            });
            hits.push({
                fingerprint,
                ruleKey: processor.ruleKey || '',
                ruleName: processor.ruleName || '分句手术',
                remark: skeletonLabel || processor.remark || '',
                operator: 'clause_surgery',
                matchedText: clause.bodyText + clause.trailingPunct,
                replacementText: customText,
                manualText: customText,
                snippet: clause.bodyText + clause.trailingPunct,
                sentenceContext: buildHitSentenceContext(source, clause.bodyStart, clause.end, customText),
                isIgnored: false,
                canSwap: false,
                poolCandidates: [],
            });
            continue;
        }

        excisedIndices.add(clauseIndex);
        const prevClause = clauseIndex > 0 ? clauses[clauseIndex - 1] : null;
        const nextClause = clauseIndex + 1 < clauses.length ? clauses[clauseIndex + 1] : null;
        const prevWasHardBoundary = !prevClause || prevClause.isTerminal;

        let editStart = clause.start;
        let editEnd = clause.end;
        let replacement = '';
        let actionNote = '整分句切除';

        // Preserve paragraph indentation when excising the first clause on a line
        if (prevWasHardBoundary && clause.leadingWhitespace && nextClause && !clause.trailingPunct.includes('\n')) {
            replacement += clause.leadingWhitespace;
        }

        // Case A: Forward subject inheritance onto a subject-less following clause!
        if (
            clause.isSoftPause
            && nextClause
            && leadingSubj?.subject
            && prevWasHardBoundary
            && !doesClauseAlreadyHaveSubject(nextClause.bodyText, subjectNames)
        ) {
            replacement += leadingSubj.subject;
            // Also trim leading spaces of nextClause so subject attaches directly to nextClause.bodyText
            if (nextClause.bodyStart > nextClause.start) {
                editEnd = nextClause.bodyStart;
            }
            actionNote = `切除并顺延主语「${leadingSubj.subject}」`;
        } else if (
            // Case B: Sentence-final excision -> promote previous clause's soft pause (，) to terminal stop (。/！/？)
            clause.isTerminal
            && prevClause
            && !excisedIndices.has(clauseIndex - 1)
            && prevClause.isSoftPause
        ) {
            const promotedStop = clause.trailingPunct || '。';
            editStart = prevClause.bodyEnd;
            editEnd = clause.end;
            replacement = promotedStop;
            actionNote = `句尾切除并升格句号`;
        }

        edits.push({
            start: editStart,
            end: editEnd,
            replacement,
        });

        hits.push({
            fingerprint,
            ruleKey: processor.ruleKey || '',
            ruleName: processor.ruleName || '分句手术',
            remark: skeletonLabel || processor.remark || '',
            operator: 'clause_surgery',
            matchedText: clause.bodyText + clause.trailingPunct,
            replacementText: replacement.trim(),
            actionNote,
            snippet: clause.bodyText + clause.trailingPunct,
            sentenceContext: buildHitSentenceContext(source, editStart, editEnd, replacement),
            isIgnored: false,
            canSwap: false,
            poolCandidates: [],
        });
    }

    if (edits.length === 0) {
        return { text: source, ranges: trackedRanges, hits };
    }

    // Merge/apply non-overlapping edits in source order while projecting trackedRanges
    let out = '';
    let cursor = 0;
    let deltaSoFar = 0;

    for (const edit of edits) {
        if (edit.start < cursor) continue;
        out += source.slice(cursor, edit.start);
        out += edit.replacement;
        const projectedStart = edit.start + deltaSoFar;
        const projectedEnd = edit.end + deltaSoFar;
        trackedRanges = projectRangesThroughEdit(trackedRanges, projectedStart, projectedEnd, edit.replacement.length);
        deltaSoFar += edit.replacement.length - (edit.end - edit.start);
        cursor = edit.end;
    }
    out += source.slice(cursor);

    return {
        text: out,
        ranges: trackedRanges,
        hits,
    };
}
