/*
 * 净化工坊统一两级嵌套作用域切片引擎（Extract & Slice）
 * 第一级（白名单）：目标正文标签（targetScopeTags，支持带属性与同名嵌套，如 <context data-id="1">...</context>）
 * 第二级（黑名单）：在第一级目标正文内部叠加剥离受保护子标签（scopeTags，含属性/嵌套/自闭合）与美化正则（scopeExcludePatterns）
 */

import { compileRegexTarget } from '../rules/regex.js';
import {
    collectMvuStatusPlaceholderRanges,
    getEnabledScopeExcludePatterns,
    getEnabledTargetScopeTags,
    mergeScopeTagsWithBuiltins,
    normalizeOptionalXmlTagNameInput,
    parseScopeTagInput,
} from './model.js';

export function escapeScopeTagRegex(value = '') {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const TAG_TOKEN_REGEX_CACHE = new Map();
const MAX_TAG_TOKEN_REGEX_CACHE = 64;
const EXCLUDE_PATTERN_REGEX_CACHE = new Map();
const MAX_EXCLUDE_PATTERN_REGEX_CACHE = 64;

function getCachedTagTokenRegex(alternation) {
    let cached = TAG_TOKEN_REGEX_CACHE.get(alternation);
    if (cached) {
        cached.lastIndex = 0;
        return cached;
    }
    if (TAG_TOKEN_REGEX_CACHE.size >= MAX_TAG_TOKEN_REGEX_CACHE) {
        const oldestKey = TAG_TOKEN_REGEX_CACHE.keys().next().value;
        TAG_TOKEN_REGEX_CACHE.delete(oldestKey);
    }
    cached = new RegExp(`<\\s*(/?)\\s*(${alternation})(?=[\\s/>])([^<>]*?)>`, 'giu');
    TAG_TOKEN_REGEX_CACHE.set(alternation, cached);
    return cached;
}

function getCachedCompiledExcludeRegex(rawPattern, options = {}) {
    const useZh = options.useZhVariantCompat === true ? 1 : 0;
    const zhTw = useZh && options.zhVariantOptions?.tw !== false ? 1 : 0;
    const zhHk = useZh && options.zhVariantOptions?.hk !== false ? 1 : 0;
    const cacheKey = `${useZh}:${zhTw}:${zhHk}:${rawPattern}`;
    if (EXCLUDE_PATTERN_REGEX_CACHE.has(cacheKey)) {
        return EXCLUDE_PATTERN_REGEX_CACHE.get(cacheKey);
    }
    const compiled = compileRegexTarget(rawPattern, {
        useZhVariantCompat: options.useZhVariantCompat === true,
        zhVariantOptions: options.zhVariantOptions,
    });
    const value = compiled.ok
        ? new RegExp(compiled.value.regex.source, compiled.value.regex.flags)
        : null;
    if (EXCLUDE_PATTERN_REGEX_CACHE.size >= MAX_EXCLUDE_PATTERN_REGEX_CACHE) {
        const oldestKey = EXCLUDE_PATTERN_REGEX_CACHE.keys().next().value;
        EXCLUDE_PATTERN_REGEX_CACHE.delete(oldestKey);
    }
    EXCLUDE_PATTERN_REGEX_CACHE.set(cacheKey, value);
    return value;
}

export function mergeSortedRanges(ranges = []) {
    const valid = [];
    for (const range of Array.isArray(ranges) ? ranges : []) {
        const start = Number(range?.start);
        const end = Number(range?.end);
        if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) continue;
        valid.push({ ...range, start, end });
    }
    if (valid.length <= 1) return valid;

    valid.sort((left, right) => left.start - right.start || left.end - right.end);
    const merged = [valid[0]];
    for (let index = 1; index < valid.length; index++) {
        const current = valid[index];
        const previous = merged[merged.length - 1];
        if (current.start <= previous.end) {
            if (current.end > previous.end) {
                previous.end = current.end;
            }
            continue;
        }
        merged.push(current);
    }
    return merged;
}

export function intersectScopeRanges(leftRanges = [], rightRanges = []) {
    const intersections = [];
    for (const left of leftRanges) {
        for (const right of rightRanges) {
            const start = Math.max(left.start, right.start);
            const end = Math.min(left.end, right.end);
            if (start < end) intersections.push({ start, end });
        }
    }
    return mergeSortedRanges(intersections);
}

export function subtractScopeRanges(sourceRanges = [], excludedRanges = []) {
    const excluded = mergeSortedRanges(excludedRanges);
    if (excluded.length === 0) {
        return (Array.isArray(sourceRanges) ? sourceRanges : [])
            .filter((range) => Number.isInteger(range?.start) && Number.isInteger(range?.end) && range.start < range.end)
            .map((range) => ({ ...range }));
    }

    const remaining = [];
    for (const sourceRange of Array.isArray(sourceRanges) ? sourceRanges : []) {
        if (!Number.isInteger(sourceRange?.start) || !Number.isInteger(sourceRange?.end) || sourceRange.start >= sourceRange.end) {
            continue;
        }
        let cursor = sourceRange.start;
        for (const excludedRange of excluded) {
            if (excludedRange.end <= cursor) continue;
            if (excludedRange.start >= sourceRange.end) break;
            if (excludedRange.start > cursor) {
                remaining.push({
                    ...sourceRange,
                    start: cursor,
                    end: Math.min(excludedRange.start, sourceRange.end),
                });
            }
            cursor = Math.max(cursor, excludedRange.end);
            if (cursor >= sourceRange.end) break;
        }
        if (cursor < sourceRange.end) {
            remaining.push({
                ...sourceRange,
                start: cursor,
                end: sourceRange.end,
            });
        }
    }
    return remaining;
}

function normalizeTagEntryMap(tagEntries = []) {
    const map = new Map();
    for (const rawEntry of Array.isArray(tagEntries) ? tagEntries : []) {
        if (!rawEntry) continue;
        if (typeof rawEntry === 'string') {
            const parsed = parseScopeTagInput(rawEntry);
            if (!parsed.ok) continue;
            const lower = parsed.value.tagName.toLowerCase();
            if (!map.has(lower)) map.set(lower, parsed.value);
            continue;
        }
        if (rawEntry.enabled === false) continue;
        const candidate = rawEntry.tagName || rawEntry.startTag || '';
        const parsed = parseScopeTagInput(candidate);
        if (!parsed.ok) continue;
        const lower = parsed.value.tagName.toLowerCase();
        if (!map.has(lower)) {
            map.set(lower, {
                tagName: parsed.value.tagName,
                startTag: parsed.value.startTag,
                endTag: parsed.value.endTag,
            });
        }
    }
    return map;
}

/**
 * 扫描带属性与同名嵌套深度的 XML/HTML 标签区间。
 * 支持 `<tag attr="1">...<tag>...</tag>...</tag>` 以及自闭合 `<tag attr="1" />`。
 */
export function collectAttributedTagRanges(text, tagEntries = [], options = {}) {
    const source = String(text ?? '');
    if (!source || !source.includes('<')) return [];

    const entryByLowerName = normalizeTagEntryMap(tagEntries);
    if (entryByLowerName.size === 0) return [];

    const alternation = [...entryByLowerName.values()]
        .map((entry) => entry.tagName)
        .sort((left, right) => right.length - left.length)
        .map((name) => escapeScopeTagRegex(name))
        .join('|');
    const tokenRegex = getCachedTagTokenRegex(alternation);

    const tokens = [];
    let match;
    while ((match = tokenRegex.exec(source)) !== null) {
        const fullMatch = match[0];
        const isClosing = match[1] === '/';
        const lowerName = String(match[2] || '').toLowerCase();
        const attrTail = String(match[3] || '');
        const isSelfClosing = !isClosing && /\/\s*$/u.test(attrTail);
        const tagEntry = entryByLowerName.get(lowerName);
        if (!tagEntry) continue;
        tokens.push({
            start: match.index,
            end: match.index + fullMatch.length,
            isClosing,
            isSelfClosing,
            lowerName,
            tagEntry,
        });
    }

    const includeSelfClosing = options.includeSelfClosing !== false;
    const includeEmpty = options.includeEmpty !== false;
    const allowUnclosed = options.allowUnclosed === true;
    const protectUnclosedOpenTag = options.protectUnclosedOpenTag === true;

    const ranges = [];
    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index];
        if (token.isClosing) {
            index += 1;
            continue;
        }
        if (token.isSelfClosing) {
            if (includeSelfClosing) {
                ranges.push({
                    start: token.start,
                    end: token.end,
                    outerStart: token.start,
                    outerEnd: token.end,
                    bodyStart: token.end,
                    bodyEnd: token.end,
                    tagName: token.tagEntry.tagName,
                    startTag: token.tagEntry.startTag,
                    endTag: token.tagEntry.endTag,
                    selfClosing: true,
                });
            }
            index += 1;
            continue;
        }

        let depth = 1;
        let closeTokenIndex = -1;
        for (let cursor = index + 1; cursor < tokens.length; cursor++) {
            const candidate = tokens[cursor];
            if (candidate.lowerName !== token.lowerName) continue;
            if (!candidate.isClosing && !candidate.isSelfClosing) {
                depth += 1;
            } else if (candidate.isClosing) {
                depth -= 1;
                if (depth === 0) {
                    closeTokenIndex = cursor;
                    break;
                }
            }
        }

        if (closeTokenIndex >= 0) {
            const closeToken = tokens[closeTokenIndex];
            const bodyStart = token.end;
            const bodyEnd = closeToken.start;
            if (includeEmpty || bodyEnd > bodyStart) {
                ranges.push({
                    start: token.start,
                    end: closeToken.end,
                    outerStart: token.start,
                    outerEnd: closeToken.end,
                    bodyStart,
                    bodyEnd,
                    tagName: token.tagEntry.tagName,
                    startTag: token.tagEntry.startTag,
                    endTag: token.tagEntry.endTag,
                    selfClosing: false,
                });
            }
            index = closeTokenIndex + 1;
            continue;
        }

        if (allowUnclosed) {
            const bodyStart = token.end;
            const bodyEnd = source.length;
            if (includeEmpty || bodyEnd > bodyStart) {
                ranges.push({
                    start: token.start,
                    end: source.length,
                    outerStart: token.start,
                    outerEnd: source.length,
                    bodyStart,
                    bodyEnd,
                    tagName: token.tagEntry.tagName,
                    startTag: token.tagEntry.startTag,
                    endTag: token.tagEntry.endTag,
                    selfClosing: false,
                    unclosed: true,
                });
            }
            break;
        }

        if (protectUnclosedOpenTag) {
            ranges.push({
                start: token.start,
                end: token.end,
                outerStart: token.start,
                outerEnd: token.end,
                bodyStart: token.end,
                bodyEnd: token.end,
                tagName: token.tagEntry.tagName,
                startTag: token.tagEntry.startTag,
                endTag: token.tagEntry.endTag,
                selfClosing: false,
                unclosedOpenTagOnly: true,
            });
        }
        index += 1;
    }

    return ranges;
}

export function collectEnabledProtectedTagRanges(scanText, settings = {}, options = {}) {
    const scopeTags = mergeScopeTagsWithBuiltins(
        settings?.scopeTags,
        settings?.scopeTagBuiltinDismissed,
    ).filter((tag) => tag.enabled !== false);
    if (scopeTags.length === 0) return [];
    return collectAttributedTagRanges(scanText, scopeTags, {
        includeSelfClosing: true,
        includeEmpty: true,
        protectUnclosedOpenTag: options.protectUnclosedOpenTag !== false,
        allowUnclosed: options.allowUnclosed === true,
    });
}

export function collectExcludePatternRanges(text, excludePatterns = [], segments = null, options = {}) {
    const source = String(text ?? '');
    if (!source) return [];
    const activePatterns = (Array.isArray(excludePatterns) ? excludePatterns : [])
        .filter((entry) => entry && entry.enabled !== false && String(entry.pattern || '').trim() !== '');
    if (activePatterns.length === 0) return [];

    const compiledRegexes = [];
    for (const entry of activePatterns) {
        const cachedRegex = getCachedCompiledExcludeRegex(entry.pattern, options);
        if (cachedRegex) compiledRegexes.push(cachedRegex);
    }
    if (compiledRegexes.length === 0) return [];

    const targetSpans = Array.isArray(segments) && segments.length > 0
        ? segments
        : [{ start: 0, end: source.length }];
    const ranges = [];

    for (const span of targetSpans) {
        const spanStart = Math.max(0, Number(span.start) || 0);
        const spanEnd = Math.min(source.length, Number(span.end) || 0);
        if (spanEnd <= spanStart) continue;
        const slice = source.slice(spanStart, spanEnd);
        for (const baseRegex of compiledRegexes) {
            const regex = new RegExp(baseRegex.source, baseRegex.flags);
            let match;
            while ((match = regex.exec(slice)) !== null) {
                const matchedText = String(match[0] || '');
                if (!matchedText) {
                    regex.lastIndex += 1;
                    continue;
                }
                ranges.push({
                    start: spanStart + match.index,
                    end: spanStart + match.index + matchedText.length,
                });
            }
        }
    }

    return mergeSortedRanges(ranges);
}

export function isLegacyUnmigratedCleanseInside(settings = {}) {
    const targetTags = getEnabledTargetScopeTags(settings);
    return targetTags.length === 0
        && settings?.scopeTagMode === 'cleanse-inside'
        && settings?.twoLevelScopeMigrated !== true;
}

/**
 * 解析第一级目标正文片段（Level 1 Whitelist Segments）。
 * 优先级：
 * 1. options.wholeText === true -> 整段文本
 * 2. settings.targetScopeTags 中已启用的目标正文标签
 * 3. 未迁移旧版 scopeTagMode === 'cleanse-inside' 且无 fallbackXmlScopeTag -> 使用已启用 scopeTags
 * 4. options.fallbackXmlScopeTag（AI 改写向后兼容 xmlScopeTag）
 * 5. 默认整段文本
 */
export function collectTargetBodySegments(text, settings = {}, options = {}) {
    const source = String(text ?? '');
    if (!source) return [];
    const scanSource = typeof options.scanText === 'string' && options.scanText.length === source.length
        ? options.scanText
        : source;
    const includeEmpty = options.includeEmpty === true;

    if (options.wholeText === true) {
        return [{
            index: 0,
            start: 0,
            end: source.length,
            outerStart: 0,
            outerEnd: source.length,
            tagName: '',
        }];
    }

    const enabledTargetTags = getEnabledTargetScopeTags(settings);
    if (enabledTargetTags.length > 0) {
        return collectAttributedTagRanges(scanSource, enabledTargetTags, {
            includeSelfClosing: false,
            includeEmpty,
            allowUnclosed: options.allowUnclosedTarget === true,
        }).map((range, index) => ({
            index,
            start: range.bodyStart,
            end: range.bodyEnd,
            outerStart: range.outerStart,
            outerEnd: range.outerEnd,
            tagName: range.tagName,
        }));
    }

    const hasFallbackXmlOption = Object.prototype.hasOwnProperty.call(options, 'fallbackXmlScopeTag');
    if (!hasFallbackXmlOption && isLegacyUnmigratedCleanseInside(settings)) {
        const legacyCleanseTags = mergeScopeTagsWithBuiltins(
            settings?.scopeTags,
            settings?.scopeTagBuiltinDismissed,
        ).filter((tag) => tag.enabled !== false);
        if (legacyCleanseTags.length === 0) return [];
        return collectAttributedTagRanges(scanSource, legacyCleanseTags, {
            includeSelfClosing: false,
            includeEmpty,
            allowUnclosed: options.allowUnclosedTarget === true,
        }).map((range, index) => ({
            index,
            start: range.bodyStart,
            end: range.bodyEnd,
            outerStart: range.outerStart,
            outerEnd: range.outerEnd,
            tagName: range.tagName,
        }));
    }

    if (hasFallbackXmlOption) {
        const fallbackTag = normalizeOptionalXmlTagNameInput(options.fallbackXmlScopeTag, 'content');
        if (fallbackTag === '') {
            return [{
                index: 0,
                start: 0,
                end: source.length,
                outerStart: 0,
                outerEnd: source.length,
                tagName: '',
            }];
        }
        return collectAttributedTagRanges(scanSource, [fallbackTag], {
            includeSelfClosing: false,
            includeEmpty,
            allowUnclosed: options.allowUnclosedTarget === true,
        }).map((range, index) => ({
            index,
            start: range.bodyStart,
            end: range.bodyEnd,
            outerStart: range.outerStart,
            outerEnd: range.outerEnd,
            tagName: range.tagName,
        }));
    }

    return [{
        index: 0,
        start: 0,
        end: source.length,
        outerStart: 0,
        outerEnd: source.length,
        tagName: '',
    }];
}

/**
 * 统一解析两级嵌套作用域计划：
 * 返回 { targetSegments, protectedTagRanges, excludePatternRanges, excludedRanges, editableRanges }
 */
export function resolveTwoLevelScopePlan(text, settings = {}, options = {}) {
    const source = String(text ?? '');
    if (!source) {
        return {
            targetSegments: [],
            protectedTagRanges: [],
            excludePatternRanges: [],
            excludedRanges: [],
            editableRanges: [],
        };
    }

    const scanSource = typeof options.scanText === 'string' && options.scanText.length === source.length
        ? options.scanText
        : source;
    const targetSegments = collectTargetBodySegments(source, settings, {
        ...options,
        scanText: scanSource,
    });
    if (targetSegments.length === 0) {
        return {
            targetSegments: [],
            protectedTagRanges: [],
            excludePatternRanges: [],
            excludedRanges: [],
            editableRanges: [],
        };
    }

    const legacyCleanseInside = isLegacyUnmigratedCleanseInside(settings);
    const hasFallbackXmlOption = Object.prototype.hasOwnProperty.call(options, 'fallbackXmlScopeTag');

    let baseEditable = targetSegments.map((segment) => ({
        start: segment.start,
        end: segment.end,
        segmentIndex: segment.index,
    }));

    let protectedTagRanges = [];
    if (legacyCleanseInside && hasFallbackXmlOption) {
        const legacyInnerRanges = collectAttributedTagRanges(
            scanSource,
            mergeScopeTagsWithBuiltins(settings?.scopeTags, settings?.scopeTagBuiltinDismissed)
                .filter((tag) => tag.enabled !== false),
            { includeSelfClosing: false, includeEmpty: false },
        );
        baseEditable = intersectScopeRanges(
            baseEditable,
            legacyInnerRanges.map((range) => ({ start: range.bodyStart, end: range.bodyEnd })),
        );
    } else if (!legacyCleanseInside) {
        protectedTagRanges = collectEnabledProtectedTagRanges(scanSource, settings, {
            protectUnclosedOpenTag: true,
            allowUnclosed: options.allowUnclosedProtected === true,
        });
    }

    const excludePatterns = getEnabledScopeExcludePatterns(settings);
    const excludePatternRanges = collectExcludePatternRanges(
        source,
        excludePatterns,
        targetSegments,
        options,
    );
    const mvuPlaceholderRanges = collectMvuStatusPlaceholderRanges(source);
    const extraExcludedRanges = Array.isArray(options.extraExcludedRanges) ? options.extraExcludedRanges : [];

    const excludedRanges = mergeSortedRanges([
        ...protectedTagRanges.map((range) => ({ start: range.start, end: range.end })),
        ...excludePatternRanges,
        ...mvuPlaceholderRanges,
        ...extraExcludedRanges,
    ]);

    const editableRanges = subtractScopeRanges(baseEditable, excludedRanges);
    return {
        targetSegments,
        protectedTagRanges,
        excludePatternRanges,
        excludedRanges,
        editableRanges,
    };
}
