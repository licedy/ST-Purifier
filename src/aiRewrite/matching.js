/*
 * Owns AI Rule matcher compilation, source-scope matching, Program fallback
 * transformation for matched ranges, and rewrite-item construction. It does
 * not issue AI requests, own generation/task state, mutate messages, or
 * persist chat data.
 */

import { splitTextRangeIntoSentences as splitEditableRangeIntoSentences } from '../text/sentences.js';
import { logger } from '../log.js';
import { buildSimpleTargetPattern, buildTargetLiteralPattern, pickReplacement, resolveProcessorReplacement } from '../rules/engine.js';
import { compileRegexTarget } from '../rules/regex.js';
import { getEnabledTargetScopeTags, normalizeOptionalXmlTagNameInput } from '../scope/model.js';
import { collectAttributedTagRanges, resolveTwoLevelScopePlan } from '../scope/slicer.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { collectXmlCommentRanges, maskXmlCommentRanges } from './commentProtection.js';
import { collectVariableUpdateRanges, omitVariableUpdates } from '../text/variableUpdates.js';
import { normalizeSubRuleGovernance } from '../rules/model.js';
import { collectDialogueRanges, isMatchProtectedByDialogue } from '../governance/dialogue.js';
import { isMatchProtectedByWords } from '../governance/punctuation.js';
import { compileSkeletonToRegex } from '../governance/clauseSurgery.js';
import { resolveCrossFloorConfig, scanCrossFloorRepeats } from '../governance/crossFloorRadar.js';

export function getAiXmlScopeTag(aiSettings, settings = null) {
    if (aiSettings?.forceWholeMessage === true) {
        return {
            wholeMessage: true,
            tagName: '',
            tagNames: [],
            startTag: '',
            endTag: '',
            fromTargetScopeTags: false,
        };
    }
    const targetTags = getEnabledTargetScopeTags(settings?.targetScopeTags !== undefined ? settings : aiSettings);
    if (targetTags.length > 0) {
        const tagNames = targetTags.map((tag) => tag.tagName);
        const primary = tagNames[0];
        return {
            wholeMessage: false,
            tagName: primary,
            tagNames,
            startTag: `<${primary}>`,
            endTag: `</${primary}>`,
            fromTargetScopeTags: true,
        };
    }
    const tagName = normalizeOptionalXmlTagNameInput(aiSettings?.xmlScopeTag, 'content');
    return {
        wholeMessage: tagName === '',
        tagName,
        tagNames: tagName ? [tagName] : [],
        startTag: tagName ? `<${tagName}>` : '',
        endTag: tagName ? `</${tagName}>` : '',
        fromTargetScopeTags: false,
    };
}

export function escapeRegExp(value = '') {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function collectAiXmlScopeSegments(text, aiSettings, { includeEmpty = false, settings = null } = {}) {
    const source = String(text || '');
    if (!source) return [];
    const commentRanges = [
        ...collectVariableUpdateRanges(source),
        ...(aiSettings?.protectXmlComments === true ? collectXmlCommentRanges(source) : []),
    ].sort((a, b) => a.start - b.start);
    const searchSource = commentRanges.length > 0 ? maskXmlCommentRanges(source, commentRanges) : source;
    const { wholeMessage, tagNames } = getAiXmlScopeTag(aiSettings, settings);
    if (wholeMessage || tagNames.length === 0) {
        return [{
            index: 0,
            start: 0,
            end: source.length,
            outerStart: 0,
            outerEnd: source.length,
            tagName: '',
        }];
    }

    return collectAttributedTagRanges(searchSource, tagNames, {
        includeSelfClosing: false,
        includeEmpty,
    }).map((range, index) => ({
        index,
        start: range.bodyStart,
        end: range.bodyEnd,
        outerStart: range.outerStart,
        outerEnd: range.outerEnd,
        tagName: range.tagName,
    }));
}

export function getAiXmlScopedRequestText(text, aiSettings, options = {}) {
    const source = String(text || '');
    const segments = collectAiXmlScopeSegments(source, aiSettings, options);
    if (segments.length === 0) return omitVariableUpdates(source);
    return segments
        .map((segment) => omitVariableUpdates(source.slice(segment.outerStart, segment.outerEnd)))
        .join('\n');
}

function rangeOverlaps(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && bStart < aEnd;
}

function rangeOverlapsAny(start, end, ranges) {
    return ranges.some((range) => rangeOverlaps(start, end, range.start, range.end));
}

function subtractRanges(sourceRanges, excludedRanges) {
    const excluded = [...excludedRanges]
        .filter((range) => Number.isInteger(range?.start) && Number.isInteger(range?.end) && range.start < range.end)
        .sort((left, right) => left.start - right.start || left.end - right.end);
    const remaining = [];

    for (const sourceRange of sourceRanges) {
        let cursor = sourceRange.start;
        for (const excludedRange of excluded) {
            if (excludedRange.end <= cursor) continue;
            if (excludedRange.start >= sourceRange.end) break;
            if (excludedRange.start > cursor) {
                remaining.push({ start: cursor, end: Math.min(excludedRange.start, sourceRange.end) });
            }
            cursor = Math.max(cursor, excludedRange.end);
            if (cursor >= sourceRange.end) break;
        }
        if (cursor < sourceRange.end) remaining.push({ start: cursor, end: sourceRange.end });
    }

    return remaining;
}

function collectCodeRanges(text) {
    const ranges = [];
    const fenceRegex = /```[\s\S]*?```/g;
    let fenceMatch;
    while ((fenceMatch = fenceRegex.exec(text)) !== null) {
        ranges.push({ start: fenceMatch.index, end: fenceMatch.index + fenceMatch[0].length });
        if (fenceMatch[0].length === 0) fenceRegex.lastIndex += 1;
    }

    for (let index = 0; index < text.length; index++) {
        if (text[index] !== '`' || rangeOverlapsAny(index, index + 1, ranges)) continue;
        const endIndex = text.indexOf('`', index + 1);
        if (endIndex < 0) break;
        if (!text.slice(index + 1, endIndex).includes('\n')) {
            ranges.push({ start: index, end: endIndex + 1 });
        }
        index = endIndex;
    }

    return ranges.sort((a, b) => a.start - b.start);
}

export function compileAiMatchers(settings, options = {}) {
    const hasExplicitZhCompatibility = Object.hasOwn(options, 'useZhVariantCompat');
    const useZhVariantCompat = hasExplicitZhCompatibility
        ? options.useZhVariantCompat === true
        : settings.zhVariantCompatEnabled === true && isZhDictionaryReady(settings);
    const zhVariantOptions = options.zhVariantOptions || getZhVariantCompatOptions(settings);
    const rewriteStyleMode = options.rewriteStyleMode === 'full_passage'
        ? 'full_passage'
        : 'targeted';
    const matchers = [];

    (settings.rules || []).forEach((rule, ruleIndex) => {
        if (!rule || rule.enabled === false) return;
        (rule.subRules || []).forEach((subRule, subRuleIndex) => {
            if (!subRule || subRule.enabled === false) return;
            const governance = normalizeSubRuleGovernance(subRule);
            const isSmartAiRule = governance.isSmartAi === true;
            const isHybridAiRule = !isSmartAiRule && governance.aiUpgrade === true;
            if (!isSmartAiRule && !isHybridAiRule) return;
            if (governance.channel === 'prompt') return;
            if (governance.aiScope === 'full_passage' && rewriteStyleMode !== 'full_passage') return;

            const mode = subRule.mode || 'text';
            const targets = Array.isArray(subRule.targets) ? subRule.targets : [];
            const replacements = Array.isArray(subRule.replacements) ? subRule.replacements : [];
            const ruleLabel = subRule.remark || rule.name || `合集 ${ruleIndex + 1}`;
            const rawPrompt = String(subRule.aiPromptTemplate || '').trim();
            let effectivePrompt = rawPrompt;
            if (!effectivePrompt && isSmartAiRule) {
                effectivePrompt = `消除此处套话或陈旧意象（${rule.name || ruleLabel}），保留原句核心剧情动作与人物关系，改写得自然克制，严禁新添油腻修饰。`;
            } else if (!effectivePrompt && isHybridAiRule) {
                const candidateHints = (governance.operator === 'hash_pool' || governance.operator === 'pattern_unwrap')
                    ? replacements.map((r) => String(r ?? '').trim()).filter(Boolean).slice(0, 4)
                    : [];
                effectivePrompt = candidateHints.length > 0
                    ? `自然改写句中命中表达（${ruleLabel}，可参考替换方向：${candidateHints.join(' / ')}），使整句语气与上下文顺畅衔接。`
                    : `消除句中冗余修饰或套路表达（${ruleLabel}），保留原句核心动作与语义，改写得自然精炼，避免生硬删词留下的断句感。`;
            }
            const base = {
                ruleIndex,
                subRuleIndex,
                ruleName: rule.name || '',
                ruleLabel,
                mode,
                replacements,
                governance,
                handledByProgramPass: isHybridAiRule,
                aiPromptTemplate: effectivePrompt,
            };

            if (governance.operator === 'clause_surgery' && Array.isArray(governance.skeletons)) {
                governance.skeletons.forEach((sk) => {
                    if (!sk || sk.enabled === false) return;
                    const compiledSk = compileSkeletonToRegex(sk);
                    if (!compiledSk) return;
                    const flags = compiledSk.flags.includes('g') ? compiledSk.flags : `${compiledSk.flags}g`;
                    const regex = new RegExp(compiledSk.source, flags);
                    if (regex.test('')) return;
                    regex.lastIndex = 0;
                    matchers.push({ ...base, target: sk.spec || sk.label || 'skeleton', regex });
                });
            }

            targets.forEach((target) => {
                const normalizedTarget = String(target || '');
                if (!normalizedTarget) return;
                try {
                    if (mode === 'regex') {
                        const compiled = compileRegexTarget(normalizedTarget, { useZhVariantCompat, zhVariantOptions });
                        if (!compiled.ok) {
                            logger.warn(`AI 改写忽略非法正则表达式: ${normalizedTarget} (${compiled.error.message})`);
                            return;
                        }
                        const regex = new RegExp(compiled.value.regex.source, compiled.value.regex.flags);
                        if (regex.test('')) {
                            logger.warn(`AI 改写忽略空匹配正则: ${normalizedTarget}`);
                            return;
                        }
                        regex.lastIndex = 0;
                        matchers.push({ ...base, target: normalizedTarget, regex });
                        return;
                    }

                    const pattern = mode === 'simple'
                        ? buildSimpleTargetPattern(normalizedTarget, useZhVariantCompat, zhVariantOptions)
                        : buildTargetLiteralPattern(normalizedTarget, useZhVariantCompat, zhVariantOptions);
                    const regex = new RegExp(pattern, 'gmu');
                    if (regex.test('')) {
                        logger.warn(`AI 改写忽略空匹配规则: ${normalizedTarget}`);
                        return;
                    }
                    regex.lastIndex = 0;
                    matchers.push({ ...base, target: normalizedTarget, regex });
                } catch (err) {
                    logger.warn(`AI 改写规则解析失败: ${normalizedTarget}`, err);
                }
            });
        });
    });

    return matchers;
}

function resolveAiTwoLevelPlan(text, settings = {}, aiSettings = {}, options = {}) {
    const source = String(text || '');
    if (!source) return { targetSegments: [], editableRanges: [] };

    const messageScoped = options.messageScoped !== false && aiSettings?.forceWholeMessage !== true;
    const codeRanges = collectCodeRanges(source);
    const commentRanges = [
        ...collectVariableUpdateRanges(source),
        ...(aiSettings?.protectXmlComments === true ? collectXmlCommentRanges(source) : []),
    ].sort((a, b) => a.start - b.start);
    const scopeScanText = commentRanges.length > 0 ? maskXmlCommentRanges(source, commentRanges) : source;
    const hasExplicitZh = Object.hasOwn(options, 'useZhVariantCompat');
    const useZhVariantCompat = hasExplicitZh
        ? options.useZhVariantCompat === true
        : (settings?.zhVariantCompatEnabled === true && isZhDictionaryReady(settings));
    const zhVariantOptions = options.zhVariantOptions || getZhVariantCompatOptions(settings);
    const effectiveSettings = settings?.targetScopeTags !== undefined
        ? settings
        : { ...settings, targetScopeTags: aiSettings?.targetScopeTags || [] };

    return resolveTwoLevelScopePlan(source, effectiveSettings, {
        scanText: scopeScanText,
        wholeText: !messageScoped,
        fallbackXmlScopeTag: aiSettings?.xmlScopeTag ?? 'content',
        useZhVariantCompat,
        zhVariantOptions,
        extraExcludedRanges: [...codeRanges, ...commentRanges],
    });
}

export function collectAiMatches(text, settings, aiSettings, options = {}) {
    const source = String(text || '');
    const plan = resolveAiTwoLevelPlan(source, settings, aiSettings, options);
    if (plan.editableRanges.length === 0) return [];
    const matches = [];

    const rewriteStyleMode = options.rewriteStyleMode
        || (aiSettings?.rewriteStyleMode === 'full_passage' ? 'full_passage' : 'targeted');
    const matchers = Array.isArray(options.compiledMatchers)
        ? options.compiledMatchers
        : compileAiMatchers(settings, { ...options, rewriteStyleMode });
    const anyNeedsDialogue = matchers.some((matcher) => matcher?.governance?.skipDialogue === true);
    const dialogueRanges = anyNeedsDialogue ? collectDialogueRanges(source) : [];

    const matchesBySubRule = new Map();
    for (const matcher of matchers) {
        const gov = matcher?.governance;
        const subRuleKey = `${matcher.ruleIndex}:${matcher.subRuleIndex}`;
        for (const editableRange of plan.editableRanges) {
            matcher.regex.lastIndex = editableRange.start;
            let match;
            while ((match = matcher.regex.exec(source)) !== null) {
                const matchedText = String(match[0] || '');
                const start = match.index;
                const end = start + matchedText.length;
                if (start >= editableRange.end) break;
                if (end > editableRange.end) {
                    if (matchedText.length === 0) matcher.regex.lastIndex += 1;
                    continue;
                }
                if (!matchedText || end <= start) {
                    matcher.regex.lastIndex += 1;
                    continue;
                }
                if (gov?.skipDialogue && isMatchProtectedByDialogue(start, end, dialogueRanges, source)) {
                    continue;
                }
                if (gov?.protectWords?.length > 0 && isMatchProtectedByWords(source, start, end, gov.protectWords)) {
                    continue;
                }
                const entry = {
                    ...matcher,
                    matchedText,
                    captures: match.slice(1),
                    groups: match.groups && typeof match.groups === 'object' ? { ...match.groups } : null,
                    start,
                    end,
                };
                if (gov?.densityGate?.enabled) {
                    if (!matchesBySubRule.has(subRuleKey)) {
                        matchesBySubRule.set(subRuleKey, { gate: gov.densityGate, items: [] });
                    }
                    matchesBySubRule.get(subRuleKey).items.push(entry);
                } else {
                    matches.push(entry);
                }
            }
        }
    }

    for (const { gate, items } of matchesBySubRule.values()) {
        const sorted = items.sort((a, b) => a.start - b.start || a.end - b.end);
        if (sorted.length >= gate.minFloorHits) {
            matches.push(...sorted.slice(gate.keepFirst));
        }
    }

    return matches.sort((a, b) => a.start - b.start || a.end - b.end);
}

function buildElasticIntraClauseMotifRegex(phrase = '') {
    const chars = Array.from(String(phrase || '').trim()).filter(Boolean);
    if (chars.length < 4) return null;
    // Allow 0~4 inline non-sentence-breaking characters (e.g. a word deleted by word_delete or formatting *)
    // between motif characters while staying strictly inside a single clause.
    const gap = '[^。！？!?\\n；;，,“”「」『』<>]{0,4}?';
    const pattern = chars.map((ch) => escapeRegExp(ch)).join(gap);
    return new RegExp(pattern, 'gmu');
}

function locateMotifSpansInSource(source, editableRanges, dialogueRanges, candidates = []) {
    const spans = [];
    const addSpanIfFresh = (start, end, matchedText) => {
        if (spans.some((s) => start < s.end && s.start < end)) return;
        spans.push({ start, end, matchedText });
    };

    // Pass 1: exact literal matches across all editable ranges (collect ALL occurrences in the floor)
    for (const phrase of candidates) {
        const literalRe = new RegExp(escapeRegExp(phrase), 'gmu');
        for (const editableRange of editableRanges) {
            literalRe.lastIndex = editableRange.start;
            let m;
            while ((m = literalRe.exec(source)) !== null) {
                const matchedText = String(m[0] || '');
                const start = m.index;
                const end = start + matchedText.length;
                if (start >= editableRange.end) break;
                if (end > editableRange.end || !matchedText) {
                    literalRe.lastIndex += 1;
                    continue;
                }
                if (isMatchProtectedByDialogue(start, end, dialogueRanges, source)) continue;
                addSpanIfFresh(start, end, matchedText);
            }
        }
        if (spans.length > 0) return spans;
    }

    // Pass 2: elastic intra-clause anchor relocation when program deletions/replacements shifted literal characters
    for (const phrase of candidates) {
        const elasticRe = buildElasticIntraClauseMotifRegex(phrase);
        if (!elasticRe) continue;
        const maxAllowedLen = phrase.length + 8;
        for (const editableRange of editableRanges) {
            elasticRe.lastIndex = editableRange.start;
            let m;
            while ((m = elasticRe.exec(source)) !== null) {
                const matchedText = String(m[0] || '');
                const start = m.index;
                const end = start + matchedText.length;
                if (start >= editableRange.end) break;
                if (end > editableRange.end || !matchedText) {
                    elasticRe.lastIndex += 1;
                    continue;
                }
                if (matchedText.length > maxAllowedLen) continue;
                if (isMatchProtectedByDialogue(start, end, dialogueRanges, source)) continue;
                addSpanIfFresh(start, end, matchedText);
            }
        }
        if (spans.length > 0) return spans;
    }

    return spans;
}

/**
 * Collects AI-polish match spans for un-ignored cross-floor repetition items
 * (跨层起手复读 / 跨层收尾复读 / 跨层高频套路) inside two-level editable narration scope.
 * Scans BOTH the untouched sourceText baseline and live chat message so program deletions/replacements
 * never prevent relocating back onto originalMes.
 */
export function collectCrossFloorAiMatches(sourceText, chat, targetIndex, settings, aiSettings, options = {}) {
    const crossCfg = resolveCrossFloorConfig(settings);
    if (settings?.crossFloorRadarEnabled === false || !crossCfg.includeInAiRewrite) return [];
    const source = String(sourceText || '');
    if (!source || !Array.isArray(chat) || !Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= chat.length) {
        return [];
    }
    const plan = resolveAiTwoLevelPlan(source, settings, aiSettings, options);
    if (plan.editableRanges.length === 0) return [];

    const scanOpts = {
        ignoredFingerprints: options.ignoredFingerprints,
    };
    const virtualChat = chat.slice();
    virtualChat[targetIndex] = { ...(chat[targetIndex] || {}), mes: source };
    const sourceReport = scanCrossFloorRepeats(virtualChat, targetIndex, settings, scanOpts);
    const liveReport = chat[targetIndex]?.mes && chat[targetIndex].mes !== source
        ? scanCrossFloorRepeats(chat, targetIndex, settings, scanOpts)
        : { items: [] };

    const mergedItems = [];
    const seenFingerprints = new Set();
    for (const item of [...(sourceReport?.items || []), ...(liveReport?.items || [])]) {
        if (!item) continue;
        const key = item.fingerprint || `${item.kind}:${item.rawPhrase || item.matchedText}`;
        if (seenFingerprints.has(key)) continue;
        seenFingerprints.add(key);
        mergedItems.push(item);
    }
    if (mergedItems.length === 0) return [];

    const dialogueRanges = collectDialogueRanges(source);
    const results = [];

    mergedItems.forEach((item, itemIdx) => {
        const candidates = [...new Set([
            String(item?.rawPhrase || '').trim(),
            String(item?.matchedText || '').replace(/^…+|…+$/gu, '').trim(),
        ].filter((p) => p.length >= 4))];
        if (candidates.length === 0) return;

        const spans = locateMotifSpansInSource(source, plan.editableRanges, dialogueRanges, candidates);
        const refFloor = Number.isInteger(item.sourceFloorIndex) ? `#${item.sourceFloorIndex} 楼` : '前文楼层';
        const displayMotif = String(item.matchedText || candidates[0]);

        spans.forEach((span) => {
            results.push({
                ruleIndex: -100 - itemIdx,
                subRuleIndex: 0,
                ruleName: item.label || '跨层复读治理',
                ruleLabel: item.label || '跨层复读治理',
                mode: 'text',
                replacements: [],
                handledByProgramPass: true,
                governance: { channel: 'monitor', skipDialogue: true },
                aiPromptTemplate: `该表达【${span.matchedText}】与${refFloor}跨层重复（${item.label || '跨层高频套路'}：${displayMotif}）。请保留本句核心剧情事实与动作逻辑，换用全新的句式与切入点重写整句，彻底消除【${displayMotif}】及其重复表达，严禁新增油腻或夸张修饰。`,
                matchedText: span.matchedText,
                captures: [],
                groups: null,
                start: span.start,
                end: span.end,
            });
        });
    });

    return results.sort((a, b) => a.start - b.start || a.end - b.end);
}

function getAiProgramFallbackReplacement(match, sourceText = '') {
    const replacements = Array.isArray(match?.replacements) ? match.replacements : [];
    if (replacements.length === 0) return '';

    if (match.mode === 'regex') {
        const args = [
            ...(Array.isArray(match.captures) ? match.captures : []),
            Number(match.start) || 0,
            String(sourceText || ''),
        ];
        if (match.groups && typeof match.groups === 'object') args.push(match.groups);
        return resolveProcessorReplacement({ kind: 'regex', replacements }, String(match.matchedText || ''), args);
    }

    return String(pickReplacement(replacements) ?? '');
}

export function getOccurrenceProgramFallbackText(occurrence, sourceText) {
    // Automatic tasks select only on fallback; retain even deletion for later finalization.
    if (occurrence.programFallbackText === undefined) {
        occurrence.programFallbackText = getAiProgramFallbackReplacement(occurrence, sourceText);
    }
    return occurrence.programFallbackText;
}

export function applyAiProgramFallbackMatches(text, matches = []) {
    const source = String(text || '');
    if (!source || !Array.isArray(matches) || matches.length === 0) return source;

    const sorted = [...matches]
        .filter((match) => Number.isFinite(Number(match?.start)) && Number.isFinite(Number(match?.end)) && Number(match.end) > Number(match.start))
        .sort((a, b) => Number(b.start) - Number(a.start) || Number(b.end) - Number(a.end));
    const appliedRanges = [];
    let output = source;

    for (const match of sorted) {
        const start = Math.max(0, Math.min(output.length, Number(match.start)));
        const end = Math.max(start, Math.min(output.length, Number(match.end)));
        if (appliedRanges.some((range) => start < range.end && range.start < end)) continue;
        if (output.slice(start, end) !== String(match.matchedText || '')) continue;

        const replacement = getAiProgramFallbackReplacement(match, source);
        output = output.slice(0, start) + replacement + output.slice(end);
        appliedRanges.push({ start, end });
    }

    return output;
}

function collectEditableRanges(text, settings, aiSettings, options = {}) {
    return resolveAiTwoLevelPlan(text, settings, aiSettings, options).editableRanges;
}

function addDelimitedSentenceWrappers(text, range, open, close, wrappers) {
    let cursor = range.start;
    while (cursor < range.end) {
        const openStart = text.indexOf(open, cursor);
        if (openStart < 0 || openStart >= range.end) break;
        const closeStart = text.indexOf(close, openStart + open.length);
        if (closeStart < 0 || closeStart >= range.end) break;
        wrappers.push({
            start: openStart,
            end: closeStart + close.length,
            interiorStart: openStart + open.length,
            interiorEnd: closeStart,
        });
        cursor = closeStart + close.length;
    }
}

function addAsteriskSentenceWrappers(text, range, marker, wrappers) {
    const markers = [];
    for (let cursor = range.start; cursor < range.end;) {
        const token = text.startsWith('**', cursor) ? '**' : text[cursor] === '*' ? '*' : '';
        if (!token) {
            cursor += 1;
            continue;
        }
        if (token === marker) markers.push(cursor);
        cursor += token.length;
    }
    for (let index = 0; index + 1 < markers.length; index += 2) {
        const openStart = markers[index];
        const closeStart = markers[index + 1];
        wrappers.push({
            start: openStart,
            end: closeStart + marker.length,
            interiorStart: openStart + marker.length,
            interiorEnd: closeStart,
        });
    }
}

function collectSentenceWrappers(text, range) {
    const wrappers = [];
    addDelimitedSentenceWrappers(text, range, '“', '”', wrappers);
    addDelimitedSentenceWrappers(text, range, '‘', '’', wrappers);
    addDelimitedSentenceWrappers(text, range, '「', '」', wrappers);
    addDelimitedSentenceWrappers(text, range, '『', '』', wrappers);
    addDelimitedSentenceWrappers(text, range, '（', '）', wrappers);
    addDelimitedSentenceWrappers(text, range, '(', ')', wrappers);
    addAsteriskSentenceWrappers(text, range, '*', wrappers);
    addAsteriskSentenceWrappers(text, range, '**', wrappers);
    return wrappers;
}

function getSentenceSpan(text, match, range, wrappers = []) {
    const sentences = splitEditableRangeIntoSentences(text, range);
    const first = sentences.find((sentence) => match.start >= sentence.start && match.start < sentence.end);
    const last = [...sentences].reverse().find((sentence) => match.end > sentence.start && match.end <= sentence.end);
    if (!first || !last) return { start: match.start, end: match.end };

    let start = first.start;
    let advanced = true;
    while (advanced) {
        const precedingClosers = wrappers.filter((wrapper) => wrapper.interiorEnd === start);
        const nextStart = precedingClosers.length > 0 ? Math.max(...precedingClosers.map((wrapper) => wrapper.end)) : start;
        advanced = nextStart > start && nextStart <= match.start;
        if (advanced) start = nextStart;
    }

    let end = last.end;
    let extended = true;
    while (extended) {
        const targetClosers = wrappers.filter((wrapper) => wrapper.start >= start
            && wrapper.start < end
            && wrapper.interiorEnd === end);
        const nextEnd = targetClosers.length > 0 ? Math.max(...targetClosers.map((wrapper) => wrapper.end)) : end;
        extended = nextEnd > end;
        if (extended) end = nextEnd;
    }
    while (start < match.start && /\s/u.test(text[start])) start += 1;
    while (end > match.end && /\s/u.test(text[end - 1])) end -= 1;
    return { start, end };
}

function getTextUnitSentences(text, range) {
    return splitEditableRangeIntoSentences(text, range)
        .filter((sentence) => text.slice(sentence.start, sentence.end)
            .replace(/[“”‘’「」『』（）()*]/gu, '')
            .trim() !== '');
}

function getRewriteTargetRange(text, match, editableRange) {
    const wrappers = collectSentenceWrappers(text, editableRange);
    const containing = wrappers
        .filter((wrapper) => match.start >= wrapper.interiorStart && match.end <= wrapper.interiorEnd)
        .map((wrapper) => ({
            wrapper,
            interiorRange: { start: wrapper.interiorStart, end: wrapper.interiorEnd },
        }));
    const multiSentenceWrapper = containing
        .map((entry) => ({
            ...entry,
            sentenceCount: getTextUnitSentences(text, entry.interiorRange).length,
        }))
        .filter((entry) => entry.sentenceCount > 1)
        .sort((left, right) => (left.wrapper.end - left.wrapper.start) - (right.wrapper.end - right.wrapper.start))[0];
    const targetRange = { ...(multiSentenceWrapper?.interiorRange || editableRange) };
    // Neighboring wrapped prose is a separate unit, even without a sentence terminator.
    for (const wrapper of wrappers) {
        if (wrapper.end <= match.start) targetRange.start = Math.max(targetRange.start, wrapper.end);
        if (wrapper.start >= match.end) targetRange.end = Math.min(targetRange.end, wrapper.start);
    }

    return getSentenceSpan(text, match, targetRange, wrappers);
}

function coalesceOverlappingRewriteTargets(targets) {
    const coalesced = [];
    for (const target of [...targets].sort((left, right) => left.start - right.start || left.end - right.end)) {
        const previous = coalesced.at(-1);
        if (previous && target.start < previous.end) {
            previous.end = Math.max(previous.end, target.end);
            previous.matches.push(target.match);
            continue;
        }
        coalesced.push({ start: target.start, end: target.end, matches: [target.match] });
    }
    return coalesced;
}

function copyRawOccurrence(match, sentenceStart, sourceText, options) {
    return {
        ruleIndex: Number(match.ruleIndex),
        subRuleIndex: Number(match.subRuleIndex),
        aiPromptTemplate: String(match.aiPromptTemplate || ''),
        matchedText: String(match.matchedText || ''),
        relativeStart: match.start - sentenceStart,
        handledByProgramPass: match.handledByProgramPass === true,
        // Keep automatic fallback inputs without selecting a candidate on the AI path.
        ...(options.includeProgramFallback !== false
            ? { programFallbackText: getAiProgramFallbackReplacement(match, sourceText) }
            : {
                mode: match.mode,
                replacements: [...match.replacements],
                captures: match.captures,
                groups: match.groups,
                start: match.start,
            }),
    };
}

export function buildRewriteItems(text, matches, settings, aiSettings, options = {}) {
    const source = String(text || '');
    if (!Array.isArray(matches) || matches.length === 0) return [];
    const segments = collectAiXmlScopeSegments(source, aiSettings, { settings });
    const editableRanges = collectEditableRanges(source, settings, aiSettings, options);
    const targets = [];

    for (const match of matches) {
        const editableRange = editableRanges.find((range) => match.start >= range.start && match.end <= range.end);
        if (!editableRange) continue;
        const target = getRewriteTargetRange(source, match, editableRange);
        if (target.start > match.start || target.end < match.end || target.start >= target.end) continue;
        targets.push({ ...target, match });
    }

    return coalesceOverlappingRewriteTargets(targets)
        .map((target, index) => {
            const segment = segments.find((entry) => target.start >= entry.start && target.end <= entry.end);
            if (!segment) return null;
            return {
                id: typeof options.createId === 'function'
                    ? String(options.createId(index, target))
                    : `hit-${index + 1}`,
                segmentIndex: segment.index,
                start: target.start,
                end: target.end,
                relativeStart: target.start - segment.start,
                text: source.slice(target.start, target.end),
                matches: target.matches
                    .sort((left, right) => left.start - right.start || left.end - right.end)
                    .map((match) => copyRawOccurrence(match, target.start, source, options)),
            };
        })
        .filter(Boolean);
}

function isValidTrackedRange(range, sourceLength) {
    return Number.isInteger(range?.start)
        && Number.isInteger(range?.end)
        && range.start >= 0
        && range.end >= range.start
        && range.end <= sourceLength;
}

export function resolveRewriteTrackedRanges(sourceText, items, aiSettings, options = {}) {
    const source = String(sourceText || '');
    const segments = collectAiXmlScopeSegments(source, aiSettings, options);
    const ranges = [];

    for (const item of Array.isArray(items) ? items : []) {
        const itemId = String(item?.id || '');
        const segment = Number.isInteger(item?.segmentIndex) ? segments[item.segmentIndex] : null;
        const relativeStart = Number(item?.relativeStart);
        const itemText = String(item?.text || '');
        const start = segment && Number.isInteger(relativeStart) ? segment.start + relativeStart : -1;
        const end = start + itemText.length;
        if (!segment
            || start < segment.start
            || end > segment.end
            || source.slice(start, end) !== itemText) {
            return { valid: false, ranges: [], failedItemId: itemId };
        }

        ranges.push({
            itemId,
            rangeType: 'sentence',
            start,
            end,
        });
        for (const [occurrenceIndex, occurrence] of (item.matches || []).entries()) {
            const occurrenceStart = start + Number(occurrence?.relativeStart);
            const matchedText = String(occurrence?.matchedText || '');
            const occurrenceEnd = occurrenceStart + matchedText.length;
            if (!Number.isInteger(occurrenceStart)
                || !Number.isInteger(occurrenceEnd)
                || occurrenceStart < start
                || occurrenceEnd > end
                || occurrenceEnd <= occurrenceStart
                || source.slice(occurrenceStart, occurrenceEnd) !== matchedText) {
                return { valid: false, ranges: [], failedItemId: itemId };
            }
            ranges.push({
                itemId,
                occurrenceIndex,
                rangeType: 'occurrence',
                start: occurrenceStart,
                end: occurrenceEnd,
            });
        }
    }

    return { valid: true, ranges, failedItemId: '' };
}

export function materializeProjectedRewriteItems(programText, items, projectedRanges) {
    const source = String(programText || '');
    const ranges = Array.isArray(projectedRanges) ? projectedRanges : [];
    const materialized = [];

    for (const item of Array.isArray(items) ? items : []) {
        const itemId = String(item?.id || '');
        const sentenceRange = ranges.find((range) => range?.rangeType === 'sentence' && range.itemId === itemId);
        if (!isValidTrackedRange(sentenceRange, source.length)) {
            return { valid: false, items: [], failedItemId: itemId };
        }
        const projectedMatches = [];
        for (const [occurrenceIndex, occurrence] of (item.matches || []).entries()) {
            const occurrenceRange = ranges.find((range) => range?.rangeType === 'occurrence'
                && range.itemId === itemId
                && range.occurrenceIndex === occurrenceIndex);
            if (!isValidTrackedRange(occurrenceRange, source.length)
                || occurrenceRange.start < sentenceRange.start
                || occurrenceRange.end > sentenceRange.end) {
                return { valid: false, items: [], failedItemId: itemId };
            }
            projectedMatches.push({
                ...occurrence,
                projectedStart: occurrenceRange.start,
                projectedEnd: occurrenceRange.end,
            });
        }
        materialized.push({
            ...item,
            start: sentenceRange.start,
            end: sentenceRange.end,
            text: source.slice(sentenceRange.start, sentenceRange.end),
            matches: projectedMatches,
        });
    }

    return { valid: true, items: materialized, failedItemId: '' };
}

export function countMatchedAiRules(matches = []) {
    return new Set(matches.map(match => `${match.ruleIndex}:${match.subRuleIndex}`)).size;
}

export function extractCurrentAiRewriteScope(text, aiSettings, options = {}) {
    const source = String(text || '');
    const segments = collectAiXmlScopeSegments(source, aiSettings, options);
    if (segments.length === 0) {
        return { ok: false, text: '', tailLength: source.length, reason: 'content-scope-missing' };
    }
    const scopedText = getAiXmlScopedRequestText(source, aiSettings, options);
    return {
        ok: true,
        text: scopedText,
        tailLength: Math.max(0, source.length - scopedText.length),
        reason: '',
    };
}
