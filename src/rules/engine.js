import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { programRuntimeState } from './state.js';
import { logger } from '../log.js';
import { buildSimpleWildcardPattern, compileRegexTarget } from './regex.js';
import { collectMvuStatusPlaceholderRanges } from '../scope/model.js';
import { resolveTwoLevelScopePlan } from '../scope/slicer.js';
import { buildChineseVariantPattern, getChineseTextVariantLengths } from '../zh/conversion.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { hasAdvancedGovernance, normalizeSubRuleGovernance } from './model.js';
import { computeTextFingerprint, pickDeterministicFromPool } from '../governance/hash.js';
import { collectDialogueRanges, isRangeOverlappingAny } from '../governance/dialogue.js';
import { isMatchProtectedByWords, stitchDeletedBoundary } from '../governance/punctuation.js';
import { applyPunctuationFloodGovernance } from '../governance/punctuationGovernance.js';
import { normalizeScopedCjkPunctuation } from '../governance/cjkPunctuation.js';

// Final Program and temporary streaming replacement owner; callers own mutation and persistence.

function escapeRegExpLiteral(value) {
    return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildTargetLiteralPattern(value = '', useZhVariantCompat = false, zhVariantOptions = {}) {
    return useZhVariantCompat ? buildChineseVariantPattern(value, zhVariantOptions) : escapeRegExpLiteral(value);
}

function buildLegacySimpleTargetPattern(target = '') {
    return String(target ?? '')
        .replace(/[.+^$()[\]\\]/g, '\\$&')
        .replace(/\{([^}]+)\}/g, (match, group) => {
            const alternatives = group.split(',').map((item) => item.trim()).filter(Boolean);
            return alternatives.length > 0 ? `(?:${alternatives.join('|')})` : match;
        })
        .replace(/\*/g, buildSimpleWildcardPattern());
}

export function buildSimpleTargetPattern(target = '', useZhVariantCompat = false, zhVariantOptions = {}) {
    if (!useZhVariantCompat) return buildLegacySimpleTargetPattern(target);

    const source = String(target ?? '');
    let pattern = '';

    for (let index = 0; index < source.length; index++) {
        const char = source[index];
        if (char === '*') {
            pattern += buildSimpleWildcardPattern();
            continue;
        }

        if (char === '?') {
            pattern += '?';
            continue;
        }

        if (char === '{') {
            const closeIndex = source.indexOf('}', index + 1);
            if (closeIndex > index) {
                const alternatives = source
                    .slice(index + 1, closeIndex)
                    .split(/[,，]/)
                    .map((item) => item.trim())
                    .filter(Boolean)
                    .map((item) => buildTargetLiteralPattern(item, useZhVariantCompat, zhVariantOptions));
                if (alternatives.length > 0) {
                    pattern += `(?:${alternatives.join('|')})`;
                    index = closeIndex;
                    continue;
                }
            }
        }

        pattern += buildTargetLiteralPattern(char, useZhVariantCompat, zhVariantOptions);
    }

    return pattern;
}

function buildTextTargetEntries(targets, replacementsMap, useZhVariantCompat = false, zhVariantOptions = {}) {
    return [...new Set(targets)]
        .sort((a, b) => b.length - a.length)
        .map((target) => {
            const pattern = buildTargetLiteralPattern(target, useZhVariantCompat, zhVariantOptions);
            const entry = {
                target,
                replacements: replacementsMap[target] || [],
                pattern,
            };
            if (useZhVariantCompat) {
                entry.matchRegex = new RegExp(`^(?:${pattern})$`, 'mu');
                entry.matchLengths = getChineseTextVariantLengths(target, zhVariantOptions);
            }
            return entry;
        });
}

function groupTextTargetEntriesByLength(entries = []) {
    const grouped = new Map();
    entries.forEach((entry) => {
        const lengths = Array.isArray(entry.matchLengths) && entry.matchLengths.length > 0
            ? entry.matchLengths
            : [entry.target.length];
        lengths.forEach((length) => {
            const key = Number(length);
            if (!Number.isFinite(key) || key < 0) return;
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key).push(entry);
        });
    });
    return grouped;
}

function findTextTargetEntryForMatch(processor, match = '') {
    const candidates = processor?.targetEntriesByLength?.get(String(match).length)
        || processor?.targetEntries
        || [];
    return candidates.find((entry) => entry.matchRegex?.test(match));
}

function createProcessorBucket() {
    return {
        textTargets: [],
        advancedTextTargetCount: 0,
        wordToReplacements: Object.create(null),
        processors: [],
    };
}

function addTextTargetToBucket(bucket, target, replacements) {
    bucket.textTargets.push(target);
    bucket.wordToReplacements[target] = replacements;
}

function addProcessorToBucket(bucket, processor) {
    bucket.processors.push(processor);
}

function finalizeProcessorBucket(bucket, useZhVariantCompat, zhVariantOptions) {
    const processors = [...bucket.processors];
    if (bucket.textTargets.length > 0) {
        const targetEntries = buildTextTargetEntries(
            bucket.textTargets,
            bucket.wordToReplacements,
            useZhVariantCompat,
            zhVariantOptions,
        );
        const textRegex = new RegExp(`(${targetEntries.map((entry) => entry.pattern).join('|')})`, 'gmu');
        processors.unshift({
            regex: textRegex,
            replacerMap: bucket.wordToReplacements,
            targetEntries: useZhVariantCompat ? targetEntries : undefined,
            targetEntriesByLength: useZhVariantCompat ? groupTextTargetEntriesByLength(targetEntries) : undefined,
            kind: 'text',
        });
    }
    return processors;
}

function isGovernanceAllowedForChannel(governance, targetChannel) {
    if (!governance || governance.channel === 'both') return true;
    if (governance.channel === 'monitor') return false;
    return targetChannel === 'prompt'
        ? governance.channel === 'prompt'
        : governance.channel === 'display';
}

export function compileProcessors(rules = [], options = {}) {
    return compileReplacementProcessors(rules, options, false);
}

function compileReplacementProcessors(rules, options, includeAi) {
    const useZhVariantCompat = options.useZhVariantCompat === true;
    const zhVariantOptions = options.zhVariantOptions || {};
    const targetChannel = options.channel === 'prompt' ? 'prompt' : 'display';
    const warn = typeof options.warn === 'function' ? options.warn : () => {};
    const dataBucket = createProcessorBucket();
    const ruleList = Array.isArray(rules) ? rules : [];

    for (let ruleIndex = 0; ruleIndex < ruleList.length; ruleIndex++) {
        const rule = ruleList[ruleIndex];
        if (!rule || rule.enabled === false) continue;
        const subRulesToProcess = Array.isArray(rule.subRules) ? rule.subRules : [];

        for (let subIndex = 0; subIndex < subRulesToProcess.length; subIndex++) {
            const sub = subRulesToProcess[subIndex];
            if (!sub || typeof sub !== 'object' || sub.enabled === false) continue;
            const rewriteMode = sub.rewriteMode === 'ai' ? 'ai' : 'program';
            if (rewriteMode !== 'program' && !includeAi) continue;

            const governance = normalizeSubRuleGovernance(sub);
            if (!isGovernanceAllowedForChannel(governance, targetChannel)) continue;

            const mode = sub.mode || 'text';
            const targets = Array.isArray(sub.targets) ? [...sub.targets] : [];
            const replacements = Array.isArray(sub.replacements) ? [...sub.replacements] : [];
            const advanced = hasAdvancedGovernance(sub);
            const densityKey = `${ruleIndex}:${subIndex}`;

            if (mode === 'text') {
                const validTargets = targets.filter(Boolean);
                if (validTargets.length === 0) continue;
                if (!advanced) {
                    for (const t of validTargets) {
                        addTextTargetToBucket(dataBucket, t, replacements);
                    }
                } else {
                    const uniqueTargets = [...new Set(validTargets)].sort((a, b) => b.length - a.length);
                    const patterns = uniqueTargets.map((t) => buildTargetLiteralPattern(t, useZhVariantCompat, zhVariantOptions));
                    const regex = new RegExp(`(${patterns.join('|')})`, 'gmu');
                    dataBucket.advancedTextTargetCount += uniqueTargets.length;
                    addProcessorToBucket(dataBucket, {
                        regex,
                        replacements,
                        kind: 'text-gov',
                        governance,
                        ruleKey: `${ruleIndex}:${subIndex}:text-gov`,
                        densityKey,
                    });
                }
            } else if (mode === 'regex') {
                for (let tIndex = 0; tIndex < targets.length; tIndex++) {
                    const t = targets[tIndex];
                    if (t) {
                        const compiled = compileRegexTarget(t, { useZhVariantCompat, zhVariantOptions });
                        if (!compiled.ok) {
                            warn(`忽略非法正则表达式: ${t} (${compiled.error.message})`);
                            continue;
                        }
                        addProcessorToBucket(dataBucket, {
                            replacements,
                            kind: 'regex',
                            governance,
                            ruleKey: `${ruleIndex}:${subIndex}:regex:${tIndex}`,
                            densityKey,
                            regex: new RegExp(compiled.value.regex.source, compiled.value.regex.flags),
                        });
                    }
                }
            } else if (mode === 'simple') {
                for (let tIndex = 0; tIndex < targets.length; tIndex++) {
                    const t = targets[tIndex];
                    if (t) {
                        try {
                            const pattern = buildSimpleTargetPattern(t, useZhVariantCompat, zhVariantOptions);
                            const testRegex = new RegExp(pattern, 'gmu');
                            if (testRegex.test("")) {
                                warn(`拦截到危险的简易空匹配规则，已忽略: ${t}`);
                                continue;
                            }

                            addProcessorToBucket(dataBucket, {
                                regex: new RegExp(pattern, 'gmu'),
                                replacements,
                                kind: 'simple',
                                governance,
                                ruleKey: `${ruleIndex}:${subIndex}:simple:${tIndex}`,
                                densityKey,
                            });
                        } catch (e) {
                            warn(`简易规则解析失败: ${t}`);
                        }
                    }
                }
            }
        }
    }

    return {
        dataProcessors: finalizeProcessorBucket(dataBucket, useZhVariantCompat, zhVariantOptions),
        textTargetCount: dataBucket.textTargets.length + dataBucket.advancedTextTargetCount,
    };
}

export function buildProcessors() {
    if (!programRuntimeState.isRegexDirty) {
        return programRuntimeState.activeProcessors;
    }
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName] || {};
    const options = {
        useZhVariantCompat: settings.zhVariantCompatEnabled === true && isZhDictionaryReady(settings),
        zhVariantOptions: getZhVariantCompatOptions(settings),
        channel: 'display',
        warn: (message) => logger.warn(message),
    };
    const compiled = compileProcessors(settings.rules || [], options);

    programRuntimeState.activeProcessors = compiled.dataProcessors;
    programRuntimeState.streamingProcessors = compileReplacementProcessors(settings.rules || [], options, true).dataProcessors;
    programRuntimeState.isRegexDirty = false;
    const regexProcessorCount = programRuntimeState.activeProcessors.filter((processor) => processor.kind === 'regex').length;
    const simpleProcessorCount = programRuntimeState.activeProcessors.filter((processor) => processor.kind === 'simple').length;
    logger.info(`规则处理器构建完成，共 ${programRuntimeState.activeProcessors.length} 个数据处理器（文本:${compiled.textTargetCount} | 正则:${regexProcessorCount} | 简易:${simpleProcessorCount}）`);
    return programRuntimeState.activeProcessors;
}

/**
 * 从替换词列表中选择一个替换值。
 * @param {string[]} replacements 候选替换词列表。
 * @returns {string} 最终替换词。
 */
export function pickReplacement(replacements) {
    if (!Array.isArray(replacements) || replacements.length === 0) return '';
    const randIndex = Math.floor(Math.random() * replacements.length);
    return replacements[randIndex];
}

function extractRegexCaptures(args) {
    const hasNamedGroups = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
    const trailingMetaCount = hasNamedGroups ? 3 : 2;
    const captureCount = Math.max(0, args.length - trailingMetaCount);
    return args.slice(0, captureCount);
}

function renderRegexReplacementTemplate(template, captures) {
    const source = String(template ?? '');
    let output = '';

    for (let index = 0; index < source.length; index++) {
        const char = source[index];

        if (char === '\\') {
            const nextChar = source[index + 1];
            if (nextChar === undefined) {
                output += '\\';
                continue;
            }
            if (nextChar === 'n') output += '\n';
            else if (nextChar === 'r') output += '\r';
            else if (nextChar === 't') output += '\t';
            else if (nextChar === '\\') output += '\\';
            else if (nextChar === '$') output += '$';
            else output += `\\${nextChar}`;
            index++;
            continue;
        }

        if (char === '$') {
            const firstDigit = source[index + 1];
            if (/[1-9]/.test(firstDigit || '')) {
                let captureDigits = firstDigit;
                const secondDigit = source[index + 2];
                if (/\d/.test(secondDigit || '')) captureDigits += secondDigit;
                const captureIndex = Number(captureDigits) - 1;
                output += captures[captureIndex] ?? '';
                index += captureDigits.length;
                continue;
            }
        }

        output += char;
    }

    return output;
}

// Only the current Original -> temporary streaming stage supplies choice memory.
// Coordinates belong to this processor's input in this scope segment, never AI/Diff.
function pickProgramCandidate(replacements, processor, match, options = {}) {
    if (replacements.length <= 1) return replacements[0] ?? '';
    const useDeterministicHash = processor?.governance?.pickStrategy === 'hash' || options.channel === 'prompt';
    const pickValue = () => {
        if (useDeterministicHash) {
            const seed = `${options.hashSeed || ''}:${processor?.ruleKey || processor?.kind || ''}:${String(match)}`;
            return pickDeterministicFromPool(replacements, seed, options.occurrenceIndex || 0);
        }
        return pickReplacement(replacements);
    };
    const choices = options.streamingChoices;
    if (!choices) return pickValue();
    const start = options.occurrenceStart;
    const scopeStart = options.scopeStart || 0;
    const matchedText = String(match);
    const existing = choices.previous.find((choice) => choice.processor === processor
        && choice.scopeStart === scopeStart && choice.start === start
        && choice.matchedText === matchedText);
    const choice = existing || {
        processor, scopeStart, start, matchedText, candidate: pickValue(),
    };
    choices.next.push(choice);
    return choice.candidate;
}

export function applyStreamingProgram(originalText, choices) {
    buildProcessors();
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName] || {};
    const frameChoices = { previous: choices, next: [] };
    const programText = applyScopedCompiledReplacements(
        originalText,
        programRuntimeState.streamingProcessors,
        settings,
        { streamingChoices: frameChoices, channel: 'display' },
    );
    // Retain only actual occurrences in the latest frame, not historical choices.
    choices.splice(0, choices.length, ...frameChoices.next);
    return programText;
}

export function resolveProcessorReplacement(proc, match, args = [], options = {}) {
    if (proc?.kind === 'regex') {
        const reps = proc.replacements;
        if (!reps || reps.length === 0) return '';
        const rep = pickProgramCandidate(reps, proc, match, options);
        return renderRegexReplacementTemplate(rep, extractRegexCaptures(args));
    }

    if (proc?.kind === 'simple' || proc?.kind === 'text-gov') {
        const reps = proc.replacements;
        if (!reps || reps.length === 0) return '';
        const rep = pickProgramCandidate(reps, proc, match, options);
        return String(rep ?? '');
    }

    const exactReps = proc?.replacerMap?.[match];
    const targetEntry = exactReps ? null : findTextTargetEntryForMatch(proc, match);
    const reps = exactReps || targetEntry?.replacements;
    if (!reps || reps.length === 0) return '';
    const rep = pickProgramCandidate(reps, proc, match, options);
    return rep;
}

function projectTrackedRangesThroughReplacement(ranges, start, end, replacementLength) {
    const delta = replacementLength - (end - start);
    return ranges.map((range) => {
        if (range.end <= start) return range;
        if (range.start >= end) return { ...range, start: range.start + delta, end: range.end + delta };

        return {
            ...range,
            start: range.start < start ? range.start : start,
            end: end < range.end
                ? start + replacementLength + (range.end - end)
                : start + replacementLength,
        };
    });
}

function getReplaceCallbackOffset(args = []) {
    const hasNamedGroups = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
    const offset = args[args.length - (hasNamedGroups ? 3 : 2)];
    return Number.isInteger(offset) ? offset : -1;
}

function processorNeedsGovernancePass(proc, options = {}) {
    const gov = proc?.governance;
    if (!gov) return options.channel === 'prompt';
    return gov.skipDialogue === true
        || gov.clauseSurgery === true
        || (Array.isArray(gov.protectWords) && gov.protectWords.length > 0)
        || gov.densityGate?.enabled === true
        || gov.pickStrategy === 'hash'
        || options.channel === 'prompt';
}

function sliceRangesToLocal(ranges = [], start = 0, end = 0) {
    if (!Array.isArray(ranges) || ranges.length === 0) return [];
    const local = [];
    for (const range of ranges) {
        if (range.end <= start || range.start >= end) continue;
        local.push({
            start: Math.max(range.start, start) - start,
            end: Math.min(range.end, end) - start,
        });
    }
    return local;
}

function buildDensityGateStateMap(source, editableRanges, processors = [], globalDialogueRanges = [], baseProtectedRanges = []) {
    const densityMap = new Map();
    const gatedProcs = (Array.isArray(processors) ? processors : [])
        .filter((proc) => proc?.regex && proc?.governance?.densityGate?.enabled === true);
    if (gatedProcs.length === 0) return densityMap;

    const mvuRanges = collectMvuStatusPlaceholderRanges(source);
    const allProtected = [...mvuRanges, ...(Array.isArray(baseProtectedRanges) ? baseProtectedRanges : [])];

    for (const proc of gatedProcs) {
        const key = proc.densityKey || proc.ruleKey || proc;
        let state = densityMap.get(key);
        if (!state) {
            state = {
                totalHits: 0,
                seenValidHits: 0,
                minFloorHits: proc.governance.densityGate.minFloorHits,
                keepFirst: proc.governance.densityGate.keepFirst,
            };
            densityMap.set(key, state);
        }

        for (const editable of editableRanges) {
            if (!editable || editable.end <= editable.start) continue;
            const slice = source.slice(editable.start, editable.end);
            const regex = new RegExp(proc.regex.source, proc.regex.flags);
            let match;
            while ((match = regex.exec(slice)) !== null) {
                const matchedText = String(match[0] || '');
                if (!matchedText) {
                    regex.lastIndex += 1;
                    continue;
                }
                const absStart = editable.start + match.index;
                const absEnd = absStart + matchedText.length;
                if (allProtected.some((range) => absStart < range.end && range.start < absEnd)) continue;
                if (proc.governance.skipDialogue && isRangeOverlappingAny(absStart, absEnd, globalDialogueRanges)) continue;
                if (proc.governance.protectWords?.length > 0 && isMatchProtectedByWords(source, absStart, absEnd, proc.governance.protectWords)) continue;
                state.totalHits += 1;
            }
        }
    }

    return densityMap;
}

export function applyCompiledReplacementsWithTrackedRanges(originalText, processors = [], ranges = [], options = {}) {
    const source = String(originalText ?? '');
    if (!source) return { text: source, ranges: [...ranges], valid: true };

    const processorList = Array.isArray(processors) ? processors : [];
    let text = source;
    let trackedRanges = (Array.isArray(ranges) ? ranges : []).map((range) => ({ ...range }));
    let protectedRanges = [
        ...collectMvuStatusPlaceholderRanges(source),
        ...(options.protectedRanges || []).map((range) => ({ ...range })),
    ];
    let valid = trackedRanges.every((range) => Number.isInteger(range.start)
        && Number.isInteger(range.end)
        && range.start >= 0
        && range.end >= range.start
        && range.end <= source.length);
    if (!valid) return { text: source, ranges: trackedRanges, valid: false };

    const anyNeedsDialogue = processorList.some((proc) => proc?.governance?.skipDialogue === true);
    let dialogueRanges = Array.isArray(options._dialogueRanges)
        ? options._dialogueRanges.map((range) => ({ ...range }))
        : (anyNeedsDialogue ? collectDialogueRanges(source) : []);

    const anyNeedsHash = options.channel === 'prompt'
        || processorList.some((proc) => proc?.governance?.pickStrategy === 'hash');
    const hashSeed = options.hashSeed || (anyNeedsHash ? computeTextFingerprint(source) : '');

    const densityMap = options._densityState instanceof Map
        ? options._densityState
        : buildDensityGateStateMap(
            source,
            [{ start: 0, end: source.length }],
            processorList,
            dialogueRanges,
            options.protectedRanges || [],
        );
    const occurrenceCounters = options._occurrenceCounters instanceof Map
        ? options._occurrenceCounters
        : new Map();

    processorList.forEach((proc) => {
        if (!proc?.regex) return;

        if (!processorNeedsGovernancePass(proc, options)) {
            let priorReplacementDelta = 0;
            text = text.replace(proc.regex, (match, ...args) => {
                const sourceStart = getReplaceCallbackOffset(args);
                if (sourceStart < 0) {
                    valid = false;
                    return String(resolveProcessorReplacement(proc, match, args) ?? '');
                }
                const start = sourceStart + priorReplacementDelta;
                const end = start + String(match).length;
                if (protectedRanges.some((range) => start < range.end && range.start < end)) return match;
                const replacement = String(resolveProcessorReplacement(proc, match, args, {
                    ...options,
                    occurrenceStart: sourceStart,
                }) ?? '');
                protectedRanges = projectTrackedRangesThroughReplacement(protectedRanges, start, end, replacement.length);
                trackedRanges = projectTrackedRangesThroughReplacement(trackedRanges, start, end, replacement.length);
                if (dialogueRanges.length > 0) {
                    dialogueRanges = projectTrackedRangesThroughReplacement(dialogueRanges, start, end, replacement.length);
                }
                priorReplacementDelta += replacement.length - String(match).length;
                return replacement;
            });
            return;
        }

        const gov = proc.governance || normalizeSubRuleGovernance({});
        const densityKey = proc.densityKey || proc.ruleKey || proc;
        const gate = gov.densityGate?.enabled ? densityMap.get(densityKey) : null;
        if (gate && gate.totalHits < gate.minFloorHits) {
            return;
        }

        const inputText = text;
        const regex = new RegExp(proc.regex.source, proc.regex.flags);
        let out = '';
        let cursor = 0;
        let priorReplacementDelta = 0;
        let match;

        while ((match = regex.exec(inputText)) !== null) {
            const matchText = String(match[0] || '');
            const sourceStart = match.index;
            const sourceEnd = sourceStart + matchText.length;
            if (!matchText) {
                regex.lastIndex += 1;
                continue;
            }
            if (sourceStart < cursor) {
                regex.lastIndex = cursor;
                continue;
            }

            const currentStart = sourceStart + priorReplacementDelta;
            const currentEnd = currentStart + matchText.length;
            if (protectedRanges.some((range) => currentStart < range.end && range.start < currentEnd)) {
                continue;
            }
            if (gov.skipDialogue && isRangeOverlappingAny(currentStart, currentEnd, dialogueRanges)) {
                continue;
            }
            if (gov.protectWords?.length > 0 && isMatchProtectedByWords(inputText, sourceStart, sourceEnd, gov.protectWords)) {
                continue;
            }

            if (gate) {
                const hitIndex = gate.seenValidHits;
                gate.seenValidHits += 1;
                if (hitIndex < gate.keepFirst) {
                    continue;
                }
            }

            const occKey = proc.ruleKey || proc;
            const occurrenceIndex = occurrenceCounters.get(occKey) || 0;
            occurrenceCounters.set(occKey, occurrenceIndex + 1);

            const callbackArgs = [
                ...match.slice(1),
                sourceStart,
                inputText,
            ];
            if (match.groups && typeof match.groups === 'object') {
                callbackArgs.push(match.groups);
            }

            const replacement = String(resolveProcessorReplacement(proc, matchText, callbackArgs, {
                ...options,
                hashSeed,
                occurrenceStart: sourceStart,
                occurrenceIndex,
            }) ?? '');

            out += inputText.slice(cursor, sourceStart);

            let leftTrim = 0;
            let rightTrim = 0;
            if (replacement === '' && gov.clauseSurgery) {
                const rightRemaining = inputText.slice(sourceEnd);
                const stitched = stitchDeletedBoundary(out, rightRemaining);
                const wantLeftTrim = out.length - stitched.left.length;
                const wantRightTrim = rightRemaining.length - stitched.right.length;
                if (wantLeftTrim > 0 && !protectedRanges.some((range) => (currentStart - wantLeftTrim) < range.end && range.start < currentStart)) {
                    leftTrim = wantLeftTrim;
                    out = out.slice(0, out.length - leftTrim);
                }
                if (wantRightTrim > 0 && !protectedRanges.some((range) => currentEnd < range.end && range.start < (currentEnd + wantRightTrim))) {
                    rightTrim = wantRightTrim;
                }
            }

            out += replacement;
            cursor = sourceEnd + rightTrim;
            if (rightTrim > 0 && regex.lastIndex < cursor) {
                regex.lastIndex = cursor;
            }

            const effectiveStart = currentStart - leftTrim;
            const effectiveEnd = currentEnd + rightTrim;
            protectedRanges = projectTrackedRangesThroughReplacement(protectedRanges, effectiveStart, effectiveEnd, replacement.length);
            trackedRanges = projectTrackedRangesThroughReplacement(trackedRanges, effectiveStart, effectiveEnd, replacement.length);
            if (dialogueRanges.length > 0) {
                dialogueRanges = projectTrackedRangesThroughReplacement(dialogueRanges, effectiveStart, effectiveEnd, replacement.length);
            }
            priorReplacementDelta += replacement.length - (matchText.length + leftTrim + rightTrim);
        }

        out += inputText.slice(cursor);
        text = out;
    });

    return { text, ranges: trackedRanges, valid };
}

export function applyCompiledReplacements(originalText, processors = [], options = {}) {
    return applyCompiledReplacementsWithTrackedRanges(originalText, processors, [], options).text;
}

/**
 * 对文本应用规则替换。
 * @param {string} originalText 原始文本。
 * @param {object} [options={}] 替换选项。
 * @returns {string} 替换后的文本。
 */
export function applyReplacements(originalText, options = {}) {
    if (typeof originalText !== 'string' || !originalText) return originalText;
    const processors = buildProcessors();
    return applyCompiledReplacements(originalText, processors, options);
}

export function countProcessorMatches(originalText, processors = []) {
    if (typeof originalText !== 'string' || !originalText) return 0;
    const processorList = Array.isArray(processors) ? processors : [];
    const protectedRanges = collectMvuStatusPlaceholderRanges(originalText);
    const anyNeedsDialogue = processorList.some((proc) => proc?.governance?.skipDialogue === true);
    const dialogueRanges = anyNeedsDialogue ? collectDialogueRanges(originalText) : [];
    const densityMap = buildDensityGateStateMap(
        originalText,
        [{ start: 0, end: originalText.length }],
        processorList,
        dialogueRanges,
        [],
    );

    let hitCount = 0;
    processorList.forEach((processor) => {
        if (!processor?.regex) return;
        const gov = processor.governance;
        const densityKey = processor.densityKey || processor.ruleKey || processor;
        const gate = gov?.densityGate?.enabled ? densityMap.get(densityKey) : null;
        if (gate && gate.totalHits < gate.minFloorHits) return;

        const regex = new RegExp(processor.regex.source, processor.regex.flags);
        let match;
        while ((match = regex.exec(originalText)) !== null) {
            const matchedText = String(match[0] || '');
            if (matchedText) {
                const start = match.index;
                const end = start + matchedText.length;
                if (protectedRanges.some((range) => start < range.end && range.start < end)) continue;
                if (gov?.skipDialogue && isRangeOverlappingAny(start, end, dialogueRanges)) continue;
                if (gov?.protectWords?.length > 0 && isMatchProtectedByWords(originalText, start, end, gov.protectWords)) continue;
                if (gate) {
                    const idx = gate.seenValidHits;
                    gate.seenValidHits += 1;
                    if (idx < gate.keepFirst) continue;
                }
                hitCount++;
            } else {
                regex.lastIndex++;
            }
        }
    });

    return hitCount;
}

function buildScopePlanOptionsForSettings(settings = {}, options = {}) {
    const hasExplicitZh = Object.prototype.hasOwnProperty.call(options, 'useZhVariantCompat');
    const useZhVariantCompat = hasExplicitZh
        ? options.useZhVariantCompat === true
        : (settings?.zhVariantCompatEnabled === true && isZhDictionaryReady(settings));
    const zhVariantOptions = options.zhVariantOptions || getZhVariantCompatOptions(settings);
    const isStreamingFrame = Boolean(options.streamingChoices);
    return {
        wholeText: options.wholeText === true,
        useZhVariantCompat,
        zhVariantOptions,
        allowUnclosedTarget: options.allowUnclosedTarget ?? isStreamingFrame,
        allowUnclosedProtected: options.allowUnclosedProtected ?? isStreamingFrame,
    };
}

export function countScopedProcessorMatches(originalText, processors = [], settings = {}, options = {}) {
    if (typeof originalText !== 'string' || !originalText) return 0;

    const plan = resolveTwoLevelScopePlan(
        originalText,
        settings,
        buildScopePlanOptionsForSettings(settings, options),
    );
    if (plan.editableRanges.length === 0) return 0;

    const processorList = Array.isArray(processors) ? processors : [];
    const anyNeedsDialogue = processorList.some((proc) => proc?.governance?.skipDialogue === true);
    const globalDialogueRanges = anyNeedsDialogue ? collectDialogueRanges(originalText) : [];
    const mvuRanges = collectMvuStatusPlaceholderRanges(originalText);
    const densityMap = buildDensityGateStateMap(
        originalText,
        plan.editableRanges,
        processorList,
        globalDialogueRanges,
        [],
    );

    let hitCount = 0;
    for (const editable of plan.editableRanges) {
        if (editable.end <= editable.start) continue;
        const slice = originalText.slice(editable.start, editable.end);
        for (const processor of processorList) {
            if (!processor?.regex) continue;
            const gov = processor.governance;
            const densityKey = processor.densityKey || processor.ruleKey || processor;
            const gate = gov?.densityGate?.enabled ? densityMap.get(densityKey) : null;
            if (gate && gate.totalHits < gate.minFloorHits) continue;

            const regex = new RegExp(processor.regex.source, processor.regex.flags);
            let match;
            while ((match = regex.exec(slice)) !== null) {
                const matchedText = String(match[0] || '');
                if (!matchedText) {
                    regex.lastIndex++;
                    continue;
                }
                const absStart = editable.start + match.index;
                const absEnd = absStart + matchedText.length;
                if (mvuRanges.some((range) => absStart < range.end && range.start < absEnd)) continue;
                if (gov?.skipDialogue && isRangeOverlappingAny(absStart, absEnd, globalDialogueRanges)) continue;
                if (gov?.protectWords?.length > 0 && isMatchProtectedByWords(originalText, absStart, absEnd, gov.protectWords)) continue;
                if (gate) {
                    const idx = gate.seenValidHits;
                    gate.seenValidHits += 1;
                    if (idx < gate.keepFirst) continue;
                }
                hitCount++;
            }
        }
    }
    return hitCount;
}

/**
 * 对消息文本应用“两级嵌套作用域（一级目标正文提取 + 二级子标签与美化正则剥离）+ 规则替换”。
 * @param {string} originalText 原始文本。
 * @param {object} [options={}] 替换选项。
 * @returns {string} 替换后的文本。
 */
export function applyScopedReplacements(originalText, options = {}) {
    return applyScopedReplacementsWithTrackedRanges(originalText, [], options).text;
}

export function applyScopedReplacementsWithTrackedRanges(originalText, ranges = [], options = {}) {
    if (typeof originalText !== 'string' || !originalText) {
        return { text: String(originalText ?? ''), ranges: [...ranges], valid: true };
    }

    const { extension_settings } = getAppContext();
    const scopeSettings = options.scopeSettings ?? (extension_settings?.[extensionName] || {});
    const processors = buildProcessors();
    return applyScopedCompiledReplacementsWithTrackedRanges(
        originalText,
        processors,
        scopeSettings,
        ranges,
        options,
    );
}

export function applyScopedCompiledReplacements(originalText, processors = [], scopeSettings = {}, options = {}) {
    return applyScopedCompiledReplacementsWithTrackedRanges(
        originalText,
        processors,
        scopeSettings,
        [],
        options,
    ).text;
}

export function applyScopedCompiledReplacementsWithTrackedRanges(originalText, processors = [], scopeSettings = {}, ranges = [], options = {}) {
    let source = String(originalText ?? '');
    let inputRanges = Array.isArray(ranges) ? ranges : [];
    let valid = Array.isArray(ranges) && inputRanges.every((range) => Number.isInteger(range?.start)
        && Number.isInteger(range?.end)
        && range.start >= 0
        && range.end >= range.start
        && range.end <= source.length);
    if (!source || !valid) return { text: source, ranges: [...inputRanges], valid };

    let effectiveOptions = options;
    const scopePlanOpts = buildScopePlanOptionsForSettings(scopeSettings, effectiveOptions);

    if (scopeSettings?.cjkPunctuationNormalizeEnabled === true
        && !effectiveOptions.streamingChoices
        && effectiveOptions.skipCjkPunctuationNormalize !== true) {
        const rawProtected = Array.isArray(effectiveOptions.protectedRanges) ? effectiveOptions.protectedRanges : [];
        const taggedTracked = [
            ...inputRanges.map((range, idx) => ({ ...range, __blaiKind: 'tracked', __blaiIdx: idx })),
            ...rawProtected.map((range, idx) => ({ start: range.start, end: range.end, __blaiKind: 'protected', __blaiIdx: idx })),
        ];
        const cjkNorm = normalizeScopedCjkPunctuation(source, scopeSettings, {
            trackedRanges: taggedTracked,
            protectedRanges: rawProtected,
            allowUnclosedTarget: scopePlanOpts.allowUnclosedTarget,
            allowUnclosedProtected: scopePlanOpts.allowUnclosedProtected,
            useZhVariantCompat: scopePlanOpts.useZhVariantCompat,
            zhVariantOptions: scopePlanOpts.zhVariantOptions,
        });
        source = cjkNorm.text;
        valid = valid && cjkNorm.valid;
        inputRanges = cjkNorm.ranges
            .filter((item) => item.__blaiKind === 'tracked')
            .map(({ __blaiKind, __blaiIdx, ...rest }) => rest);
        if (rawProtected.length > 0) {
            const projectedProtected = cjkNorm.ranges
                .filter((item) => item.__blaiKind === 'protected')
                .map(({ start, end }) => ({ start, end }));
            effectiveOptions = { ...effectiveOptions, protectedRanges: projectedProtected };
        }
    }

    const processorList = Array.isArray(processors) ? processors : [];
    const plan = resolveTwoLevelScopePlan(
        source,
        scopeSettings,
        scopePlanOpts,
    );

    const anyNeedsDialogue = processorList.some((proc) => proc?.governance?.skipDialogue === true);
    const globalDialogueRanges = anyNeedsDialogue ? collectDialogueRanges(source) : [];
    const anyNeedsHash = effectiveOptions.channel === 'prompt'
        || processorList.some((proc) => proc?.governance?.pickStrategy === 'hash');
    const sharedHashSeed = effectiveOptions.hashSeed || (anyNeedsHash ? computeTextFingerprint(source) : '');
    const sharedDensityMap = buildDensityGateStateMap(
        source,
        plan.editableRanges,
        processorList,
        globalDialogueRanges,
        effectiveOptions.protectedRanges || [],
    );
    const sharedOccurrenceCounters = new Map();

    const transformRange = (start, end, shouldTransform) => {
        const localRanges = [];
        for (const range of inputRanges) {
            if (range.end <= start || range.start >= end) continue;
            if (range.start < start || range.end > end) {
                valid = false;
                continue;
            }
            localRanges.push({ ...range, start: range.start - start, end: range.end - start });
        }
        const segment = source.slice(start, end);
        const localOptions = {
            ...effectiveOptions,
            scopeStart: start,
            hashSeed: sharedHashSeed,
            _dialogueRanges: sliceRangesToLocal(globalDialogueRanges, start, end),
            _densityState: sharedDensityMap,
            _occurrenceCounters: sharedOccurrenceCounters,
            ...(effectiveOptions.protectedRanges ? {
                protectedRanges: sliceRangesToLocal(effectiveOptions.protectedRanges, start, end),
            } : {}),
        };
        const result = shouldTransform
            ? applyCompiledReplacementsWithTrackedRanges(segment, processorList, localRanges, localOptions)
            : { text: segment, ranges: localRanges, valid: true };
        valid = valid && result.valid;
        return result;
    };

    let output = '';
    let cursor = 0;
    const trackedRanges = [];
    const appendRange = (start, end, shouldTransform) => {
        if (end <= start) return;
        const result = transformRange(start, end, shouldTransform);
        const outputStart = output.length;
        output += result.text;
        trackedRanges.push(...result.ranges.map((range) => ({
            ...range,
            start: range.start + outputStart,
            end: range.end + outputStart,
        })));
    };

    if (plan.editableRanges.length === 0) {
        appendRange(0, source.length, false);
        if (trackedRanges.length !== inputRanges.length) valid = false;
        return { text: output, ranges: trackedRanges, valid };
    }

    for (const editable of plan.editableRanges) {
        if (editable.start > cursor) {
            appendRange(cursor, editable.start, false);
        }
        if (editable.end > editable.start) {
            appendRange(editable.start, editable.end, true);
        }
        cursor = editable.end;
    }
    if (cursor < source.length) {
        appendRange(cursor, source.length, false);
    }

    // Handle zero-length tracked ranges located exactly on slice boundaries or EOF.
    if (trackedRanges.length !== inputRanges.length && inputRanges.some((range) => range.start === range.end)) {
        valid = false;
    } else if (trackedRanges.length !== inputRanges.length) {
        valid = false;
    }

    if (scopeSettings?.punctuationGovernanceEnabled === true
        && !effectiveOptions.streamingChoices
        && effectiveOptions.skipPunctuationGovernance !== true) {
        const punctResult = applyPunctuationFloodGovernance(output, scopeSettings, {
            trackedRanges,
            useZhVariantCompat: effectiveOptions.useZhVariantCompat === true,
            zhVariantOptions: effectiveOptions.zhVariantOptions,
        });
        return {
            text: punctResult.text,
            ranges: punctResult.ranges,
            valid: valid && punctResult.valid,
        };
    }

    return { text: output, ranges: trackedRanges, valid };
}
