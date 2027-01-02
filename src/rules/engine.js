import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { programRuntimeState } from './state.js';
import { logger } from '../log.js';
import { buildSimpleWildcardPattern, compileRegexTarget } from './regex.js';
import { collectMvuStatusPlaceholderRanges } from '../scope/model.js';
import { resolveTwoLevelScopePlan } from '../scope/slicer.js';
import { buildChineseVariantPattern, getChineseTextVariantLengths } from '../zh/conversion.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { expandWeightedReplacements, hasAdvancedGovernance, normalizeSubRuleGovernance } from './model.js';
import { computeTextFingerprint, pickDeterministicFromPool } from '../governance/hash.js';
import { collectDialogueRanges, isMatchProtectedByDialogue, isRangeOverlappingAny } from '../governance/dialogue.js';
import { isMatchProtectedByWords, stitchDeletedBoundary } from '../governance/punctuation.js';
import { applyPunctuationFloodGovernance } from '../governance/punctuationGovernance.js';
import { normalizeScopedCjkPunctuation } from '../governance/cjkPunctuation.js';
import {
    applyClauseSurgeryToSegment,
    buildHitSentenceContext,
    compileSkeletonToRegex,
    countNetClauseChars,
    extractLeadingClauseSubject,
    tokenizeNaturalClauses,
} from '../governance/clauseSurgery.js';
import {
    getRegisteredPinyinObfuscator,
    isPinyinObfuscateMode,
    normalizeObfuscateMode,
    obfuscateWithSeparator,
    registerPinyinObfuscator,
} from '../governance/obfuscateConfig.js';
import { buildRuleHitFingerprint } from '../governance/floorPins.js';

// Final Program and temporary streaming replacement owner; callers own mutation and persistence.

let pinyinObfuscatorPromise = null;

export async function ensurePinyinObfuscatorLoaded() {
    const existing = getRegisteredPinyinObfuscator();
    if (typeof existing === 'function') return existing;
    if (!pinyinObfuscatorPromise) {
        pinyinObfuscatorPromise = import('../governance/obfuscate.js')
            .then((mod) => {
                if (typeof mod?.obfuscateMatchedWord === 'function') {
                    registerPinyinObfuscator(mod.obfuscateMatchedWord);
                    return mod.obfuscateMatchedWord;
                }
                return null;
            })
            .catch((error) => {
                pinyinObfuscatorPromise = null;
                logger.warn('[净化工坊] 拼音混淆模块按需加载失败，降级使用插符避敏', error);
                return null;
            });
    }
    return pinyinObfuscatorPromise;
}

export function rulesNeedPinyinObfuscator(rules = []) {
    const ruleList = Array.isArray(rules) ? rules : [];
    for (let i = 0; i < ruleList.length; i++) {
        const rule = ruleList[i];
        if (!rule || rule.enabled === false) continue;
        const subRules = Array.isArray(rule.subRules) ? rule.subRules : [];
        for (let j = 0; j < subRules.length; j++) {
            const sub = subRules[j];
            if (!sub || typeof sub !== 'object' || sub.enabled === false) continue;
            const gov = normalizeSubRuleGovernance(sub);
            if (gov.operator === 'obfuscate' && isPinyinObfuscateMode(gov.obfuscateMode)) {
                return true;
            }
        }
    }
    return false;
}

export async function warmActiveRuleDependencies(rules = null) {
    let targetRules = rules;
    if (!Array.isArray(targetRules)) {
        const { extension_settings } = getAppContext();
        targetRules = extension_settings?.[extensionName]?.rules || [];
    }
    if (rulesNeedPinyinObfuscator(targetRules)) {
        await ensurePinyinObfuscatorLoaded();
    }
}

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
        wordToMeta: Object.create(null),
        processors: [],
    };
}

function addTextTargetToBucket(bucket, target, replacements, meta = null) {
    bucket.textTargets.push(target);
    bucket.wordToReplacements[target] = replacements;
    if (meta) bucket.wordToMeta[target] = meta;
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
            metaMap: bucket.wordToMeta,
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

function buildClauseMatchersForSubRule(sub, governance, useZhVariantCompat, zhVariantOptions, warn) {
    const matchers = [];
    const skeletons = Array.isArray(governance?.skeletons) ? governance.skeletons : [];
    for (const sk of skeletons) {
        if (!sk || sk.enabled === false) continue;
        const compiled = compileSkeletonToRegex(sk);
        if (compiled) {
            matchers.push({
                id: sk.id,
                label: sk.label || '',
                regex: compiled,
            });
        }
    }

    const targets = Array.isArray(sub?.targets) ? sub.targets.filter(Boolean) : [];
    if (matchers.length === 0 && targets.length > 0) {
        const mode = sub.mode || 'text';
        if (mode === 'text') {
            const unique = [...new Set(targets)].sort((a, b) => b.length - a.length);
            const patterns = unique.map((t) => buildTargetLiteralPattern(t, useZhVariantCompat, zhVariantOptions));
            matchers.push({
                id: 'targets-text',
                label: String(sub.remark || ''),
                regex: new RegExp(`(?:${patterns.join('|')})`, 'u'),
            });
        } else if (mode === 'simple') {
            for (let i = 0; i < targets.length; i++) {
                try {
                    const pat = buildSimpleTargetPattern(targets[i], useZhVariantCompat, zhVariantOptions);
                    const testRe = new RegExp(pat, 'u');
                    if (!testRe.test('')) {
                        matchers.push({ id: `targets-simple-${i}`, label: String(sub.remark || ''), regex: testRe });
                    }
                } catch {
                    warn(`简易分句规则解析失败: ${targets[i]}`);
                }
            }
        } else if (mode === 'regex') {
            for (let i = 0; i < targets.length; i++) {
                const compiled = compileRegexTarget(targets[i], { useZhVariantCompat, zhVariantOptions });
                if (compiled.ok) {
                    matchers.push({
                        id: `targets-regex-${i}`,
                        label: String(sub.remark || ''),
                        regex: new RegExp(compiled.value.regex.source, compiled.value.regex.flags.replace(/g/g, '')),
                    });
                }
            }
        }
    }

    return matchers;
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
        const ruleName = String(rule.name || `规则组 ${ruleIndex + 1}`);
        const subRulesToProcess = Array.isArray(rule.subRules) ? rule.subRules : [];

        for (let subIndex = 0; subIndex < subRulesToProcess.length; subIndex++) {
            const sub = subRulesToProcess[subIndex];
            if (!sub || typeof sub !== 'object' || sub.enabled === false) continue;

            const governance = normalizeSubRuleGovernance(sub);
            if (!isGovernanceAllowedForChannel(governance, targetChannel)) continue;

            const rewriteMode = (sub.rewriteMode === 'ai' || governance.operator === 'ai_rewrite') ? 'ai' : 'program';
            if (rewriteMode !== 'program' && !includeAi) continue;

            const remark = String(sub.remark || '').trim();
            const densityKey = `${ruleIndex}:${subIndex}`;

            // Operator 2: True Clause-Level Surgical Scalpel
            if (governance.operator === 'clause_surgery' && rewriteMode === 'program') {
                const clauseMatchers = buildClauseMatchersForSubRule(sub, governance, useZhVariantCompat, zhVariantOptions, warn);
                if (clauseMatchers.length === 0) continue;
                dataBucket.advancedTextTargetCount += clauseMatchers.length;
                addProcessorToBucket(dataBucket, {
                    kind: 'clause-surgery',
                    clauseMatchers,
                    governance,
                    ruleName,
                    remark,
                    operator: 'clause_surgery',
                    ruleKey: `${ruleIndex}:${subIndex}:clause-surgery`,
                    densityKey,
                });
                continue;
            }

            const mode = sub.mode || 'text';
            const targets = Array.isArray(sub.targets) ? [...sub.targets] : [];
            const rawReplacements = Array.isArray(sub.replacements) ? [...sub.replacements] : [];
            const replacements = expandWeightedReplacements(rawReplacements, mode);
            const isObfuscate = governance.operator === 'obfuscate' && rewriteMode === 'program';
            if (isObfuscate && isPinyinObfuscateMode(governance.obfuscateMode) && !getRegisteredPinyinObfuscator()) {
                void ensurePinyinObfuscatorLoaded();
            }
            const advanced = hasAdvancedGovernance(sub) || isObfuscate;

            if (mode === 'text') {
                const validTargets = targets.filter(Boolean);
                if (validTargets.length === 0) continue;
                if (!advanced) {
                    for (const t of validTargets) {
                        addTextTargetToBucket(dataBucket, t, replacements, {
                            ruleName,
                            remark,
                            operator: governance.operator,
                            ruleKey: `${ruleIndex}:${subIndex}:text:${t}`,
                        });
                    }
                } else {
                    const uniqueTargets = [...new Set(validTargets)].sort((a, b) => b.length - a.length);
                    const patterns = uniqueTargets.map((t) => buildTargetLiteralPattern(t, useZhVariantCompat, zhVariantOptions));
                    const regex = new RegExp(`(${patterns.join('|')})`, 'gmu');
                    dataBucket.advancedTextTargetCount += uniqueTargets.length;
                    addProcessorToBucket(dataBucket, {
                        regex,
                        replacements,
                        kind: isObfuscate ? 'obfuscate' : 'text-gov',
                        governance,
                        ruleName,
                        remark,
                        operator: governance.operator,
                        ruleKey: `${ruleIndex}:${subIndex}:${isObfuscate ? 'obfuscate' : 'text-gov'}`,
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
                            kind: isObfuscate ? 'obfuscate' : 'regex',
                            governance,
                            ruleName,
                            remark,
                            operator: governance.operator,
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
                                kind: isObfuscate ? 'obfuscate' : 'simple',
                                governance,
                                ruleName,
                                remark,
                                operator: governance.operator,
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
    const surgeryCount = programRuntimeState.activeProcessors.filter((processor) => processor.kind === 'clause-surgery').length;
    logger.info(`规则处理器构建完成，共 ${programRuntimeState.activeProcessors.length} 个处理器（文本:${compiled.textTargetCount} | 分句手术:${surgeryCount} | 正则:${regexProcessorCount} | 简易:${simpleProcessorCount}）`);
    return programRuntimeState.activeProcessors;
}

export function buildPromptProcessors() {
    if (!programRuntimeState.isPromptRegexDirty) {
        return programRuntimeState.promptProcessors;
    }
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName] || {};
    const options = {
        useZhVariantCompat: settings.zhVariantCompatEnabled === true && isZhDictionaryReady(settings),
        zhVariantOptions: getZhVariantCompatOptions(settings),
        channel: 'prompt',
        warn: (message) => logger.warn(message),
    };
    programRuntimeState.promptProcessors = compileProcessors(settings.rules || [], options).dataProcessors;
    programRuntimeState.isPromptRegexDirty = false;
    return programRuntimeState.promptProcessors;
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
    const swapOffset = Number.isInteger(options.swapOffset) && options.swapOffset > 0 ? options.swapOffset : 0;
    const useDeterministicHash = processor?.governance?.pickStrategy === 'hash'
        || options.channel === 'prompt'
        || swapOffset > 0;
    const pickValue = () => {
        if (swapOffset > 0) {
            const uniquePool = [...new Set(replacements)];
            if (uniquePool.length <= 1) return uniquePool[0] ?? '';
            const seed = `${options.hashSeed || ''}:${processor?.ruleKey || processor?.kind || ''}:${String(match)}`;
            return pickDeterministicFromPool(uniquePool, seed, (options.occurrenceIndex || 0) + swapOffset);
        }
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
    if (proc?.kind === 'obfuscate') {
        const mode = normalizeObfuscateMode(proc.governance?.obfuscateMode);
        if (!isPinyinObfuscateMode(mode)) {
            return obfuscateWithSeparator(match, proc.governance?.obfuscateSeparator);
        }
        const pinyinObfuscator = getRegisteredPinyinObfuscator();
        if (typeof pinyinObfuscator === 'function') {
            return pinyinObfuscator(match, {
                mode,
                separator: proc.governance?.obfuscateSeparator,
            });
        }
        void ensurePinyinObfuscatorLoaded();
        return obfuscateWithSeparator(match, proc.governance?.obfuscateSeparator);
    }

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

function getCandidatePoolForProcessor(proc, match) {
    if (!proc) return [];
    if (proc.kind === 'text') {
        const exactReps = proc.replacerMap?.[match];
        const targetEntry = exactReps ? null : findTextTargetEntryForMatch(proc, match);
        return Array.isArray(exactReps || targetEntry?.replacements) ? (exactReps || targetEntry.replacements) : [];
    }
    return Array.isArray(proc.replacements) ? proc.replacements : [];
}

function getMetaForProcessorMatch(proc, match) {
    if (proc?.kind === 'text' && proc.metaMap) {
        const exact = proc.metaMap[match];
        if (exact) return exact;
        const entry = findTextTargetEntryForMatch(proc, match);
        if (entry && proc.metaMap[entry.target]) return proc.metaMap[entry.target];
    }
    return {
        ruleName: proc?.ruleName || '净化规则',
        remark: proc?.remark || '',
        operator: proc?.operator || proc?.governance?.operator || 'hash_pool',
        ruleKey: proc?.ruleKey || proc?.kind || 'rule',
    };
}

function buildHitContextSnippet(text, start, end, radius = 10) {
    const left = Math.max(0, start - radius);
    const right = Math.min(text.length, end + radius);
    const prefix = left > 0 ? '…' : '';
    const suffix = right < text.length ? '…' : '';
    return `${prefix}${text.slice(left, start)}【${text.slice(start, end)}】${text.slice(end, right)}${suffix}`;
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
    if (options.collectHits === true || (options.floorPins && options.floorPins.totalOverrides > 0)) {
        return true;
    }
    if (proc?.kind === 'obfuscate') return true;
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

function countClauseSurgeryValidHitsInSlice(slice, proc, dialogueRanges, sourceText, sliceOffset, protectedRanges, subjectNames = []) {
    const gov = proc.governance || {};
    const maxClauseLen = gov.maxClauseLen || 18;
    const guardChars = Array.isArray(gov.guardChars) ? gov.guardChars : [];
    const localQuotes = sliceRangesToLocal(dialogueRanges, sliceOffset, sliceOffset + slice.length);
    const clauses = tokenizeNaturalClauses(slice, localQuotes);
    let count = 0;

    for (const clause of clauses) {
        const body = clause.bodyText;
        if (!body || !body.trim()) continue;
        const absStart = sliceOffset + clause.bodyStart;
        const absEnd = sliceOffset + clause.bodyEnd;
        if (protectedRanges.some((range) => absStart < range.end && range.start < absEnd)) continue;
        if (gov.skipDialogue !== false && isRangeOverlappingAny(absStart, absEnd, dialogueRanges)) continue;
        const netLen = countNetClauseChars(body);
        if (netLen === 0 || netLen > maxClauseLen) continue;

        for (const matcher of proc.clauseMatchers || []) {
            const m = matcher.regex.exec(body);
            if (!m || !m[0]) continue;
            const mStart = m.index;
            const mEnd = mStart + m[0].length;
            if (gov.protectWords?.length > 0 && isMatchProtectedByWords(sourceText, absStart + mStart, absStart + mEnd, gov.protectWords)) {
                continue;
            }
            const outside = `${body.slice(0, mStart)}${body.slice(mEnd)}`;
            if (guardChars.some((g) => g && outside.includes(g))) continue;

            const leadingSubj = extractLeadingClauseSubject(body, mStart, subjectNames);
            const prefixConsumed = leadingSubj ? mStart : 0;
            const leftover = (body.slice(prefixConsumed, mStart) + body.slice(mEnd)).replace(/[\s，,、；;。！？!?…—\-“”"‘’'「」『』（）()【】[\]《》<>·]/gu, '');
            if (leftover.length > 5) continue;

            count += 1;
            break;
        }
    }
    return count;
}

function buildDensityGateStateMap(source, editableRanges, processors = [], globalDialogueRanges = [], baseProtectedRanges = [], subjectNames = []) {
    const densityMap = new Map();
    const gatedProcs = (Array.isArray(processors) ? processors : [])
        .filter((proc) => (proc?.regex || proc?.kind === 'clause-surgery') && proc?.governance?.densityGate?.enabled === true);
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
            if (proc.kind === 'clause-surgery') {
                state.totalHits += countClauseSurgeryValidHitsInSlice(
                    slice,
                    proc,
                    globalDialogueRanges,
                    source,
                    editable.start,
                    allProtected,
                    subjectNames,
                );
                continue;
            }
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
                if (proc.governance.skipDialogue && isMatchProtectedByDialogue(absStart, absEnd, globalDialogueRanges, source)) continue;
                if (proc.governance.protectWords?.length > 0 && isMatchProtectedByWords(source, absStart, absEnd, proc.governance.protectWords)) continue;
                state.totalHits += 1;
            }
        }
    }

    return densityMap;
}

function resolveDefaultSubjectNames() {
    try {
        const ctx = getAppContext()?.getSillyTavernContext?.();
        const names = [];
        if (ctx?.name2 && typeof ctx.name2 === 'string') names.push(ctx.name2.trim());
        if (ctx?.name1 && typeof ctx.name1 === 'string') names.push(ctx.name1.trim());
        return names.filter(Boolean);
    } catch {
        return [];
    }
}

export function applyCompiledReplacementsWithTrackedRanges(originalText, processors = [], ranges = [], options = {}) {
    const source = String(originalText ?? '');
    if (!source) return { text: source, ranges: [...ranges], valid: true, hits: [] };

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
    if (!valid) return { text: source, ranges: trackedRanges, valid: false, hits: [] };

    const subjectNames = Array.isArray(options.subjectNames) ? options.subjectNames : resolveDefaultSubjectNames();
    const anyNeedsDialogue = processorList.some((proc) => proc?.kind === 'clause-surgery' || proc?.governance?.skipDialogue === true);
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
            subjectNames,
        );
    const occurrenceCounters = options._occurrenceCounters instanceof Map
        ? options._occurrenceCounters
        : new Map();

    const floorPins = options.floorPins || null;
    const ignoredPins = floorPins?.ignored instanceof Set ? floorPins.ignored : null;
    const swapOffsets = floorPins?.swapOffsets && typeof floorPins.swapOffsets === 'object' ? floorPins.swapOffsets : null;
    const manualEdits = floorPins?.manualEdits && typeof floorPins.manualEdits === 'object' ? floorPins.manualEdits : null;
    const collectHits = options.collectHits === true;
    const collectedHits = [];

    processorList.forEach((proc) => {
        if (proc?.kind === 'clause-surgery') {
            const densityKey = proc.densityKey || proc.ruleKey || proc;
            const gate = proc.governance?.densityGate?.enabled ? densityMap.get(densityKey) : null;
            if (gate && gate.totalHits < gate.minFloorHits) {
                return;
            }
            const tagged = [
                ...trackedRanges.map((r, idx) => ({ ...r, __k: 't', __i: idx })),
                ...protectedRanges.map((r, idx) => ({ start: r.start, end: r.end, __k: 'p', __i: idx })),
                ...dialogueRanges.map((r, idx) => ({ start: r.start, end: r.end, __k: 'd', __i: idx })),
            ];
            const surgeryRes = applyClauseSurgeryToSegment(text, proc, {
                trackedRanges: tagged,
                protectedRanges,
                dialogueRanges,
                subjectNames,
                floorPins,
                densityGateState: gate,
            });
            text = surgeryRes.text;
            trackedRanges = surgeryRes.ranges
                .filter((r) => r.__k === 't')
                .map(({ __k, __i, ...rest }) => rest);
            protectedRanges = surgeryRes.ranges
                .filter((r) => r.__k === 'p')
                .map(({ start, end }) => ({ start, end }));
            dialogueRanges = surgeryRes.ranges
                .filter((r) => r.__k === 'd')
                .map(({ start, end }) => ({ start, end }));
            if (collectHits && surgeryRes.hits.length > 0) {
                collectedHits.push(...surgeryRes.hits);
            }
            return;
        }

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
            if (gov.skipDialogue && isMatchProtectedByDialogue(currentStart, currentEnd, dialogueRanges, matchText)) {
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

            const matchMeta = getMetaForProcessorMatch(proc, matchText);
            const occKey = matchMeta.ruleKey || proc.ruleKey || proc;
            const occurrenceIndex = occurrenceCounters.get(occKey) || 0;
            occurrenceCounters.set(occKey, occurrenceIndex + 1);

            const fingerprint = buildRuleHitFingerprint(String(occKey), matchText, occurrenceIndex);
            const isIgnored = Boolean(ignoredPins && ignoredPins.has(fingerprint));
            const swapOffset = swapOffsets && Number.isInteger(swapOffsets[fingerprint]) ? swapOffsets[fingerprint] : 0;
            const hasManual = Boolean(manualEdits && Object.prototype.hasOwnProperty.call(manualEdits, fingerprint));
            const poolCandidates = getCandidatePoolForProcessor(proc, matchText);
            const uniquePoolCandidates = [...new Set(poolCandidates.filter((item) => item !== undefined))];
            const canSwap = proc.kind !== 'obfuscate' && uniquePoolCandidates.length > 1;

            if (isIgnored) {
                if (collectHits) {
                    collectedHits.push({
                        fingerprint,
                        ruleKey: String(occKey),
                        ruleName: matchMeta.ruleName,
                        remark: matchMeta.remark,
                        operator: matchMeta.operator,
                        matchedText: matchText,
                        replacementText: matchText,
                        snippet: buildHitContextSnippet(inputText, sourceStart, sourceEnd),
                        sentenceContext: buildHitSentenceContext(inputText, sourceStart, sourceEnd, matchText),
                        isIgnored: true,
                        canSwap,
                        swapOffset,
                        poolCandidates: uniquePoolCandidates,
                    });
                }
                continue;
            }

            const callbackArgs = [
                ...match.slice(1),
                sourceStart,
                inputText,
            ];
            if (match.groups && typeof match.groups === 'object') {
                callbackArgs.push(match.groups);
            }

            const replacement = hasManual
                ? String(manualEdits[fingerprint] ?? '')
                : String(resolveProcessorReplacement(proc, matchText, callbackArgs, {
                    ...options,
                    hashSeed,
                    occurrenceStart: sourceStart,
                    occurrenceIndex,
                    swapOffset,
                }) ?? '');

            // Silent keep-original: when a weighted candidate pool draws the exact original word
            // (and it was not manually edited), leave text untouched without recording a noisy A -> A hit.
            if (!hasManual && replacement === matchText) {
                continue;
            }

            out += inputText.slice(cursor, sourceStart);

            let leftTrim = 0;
            let rightTrim = 0;
            if (replacement === '' && (gov.clauseSurgery || gov.operator === 'word_delete')) {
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

            if (collectHits) {
                collectedHits.push({
                    fingerprint,
                    ruleKey: String(occKey),
                    ruleName: matchMeta.ruleName,
                    remark: matchMeta.remark,
                    operator: matchMeta.operator,
                    matchedText: matchText,
                    replacementText: replacement,
                    ...(hasManual ? { manualText: replacement } : {}),
                    snippet: buildHitContextSnippet(inputText, sourceStart, sourceEnd),
                    sentenceContext: buildHitSentenceContext(inputText, sourceStart, sourceEnd, replacement, {
                        leftTrim,
                        rightTrim,
                    }),
                    isIgnored: false,
                    canSwap,
                    swapOffset,
                    poolCandidates: uniquePoolCandidates,
                });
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

    return { text, ranges: trackedRanges, valid, hits: collectedHits };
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
    const anyNeedsDialogue = processorList.some((proc) => proc?.kind === 'clause-surgery' || proc?.governance?.skipDialogue === true);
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
        if (processor?.kind === 'clause-surgery') {
            const densityKey = processor.densityKey || processor.ruleKey || processor;
            const gate = processor.governance?.densityGate?.enabled ? densityMap.get(densityKey) : null;
            if (gate && gate.totalHits < gate.minFloorHits) return;
            const rawCount = countClauseSurgeryValidHitsInSlice(
                originalText,
                processor,
                dialogueRanges,
                originalText,
                0,
                protectedRanges,
            );
            hitCount += gate ? Math.max(0, rawCount - gate.keepFirst) : rawCount;
            return;
        }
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
                if (gov?.skipDialogue && isMatchProtectedByDialogue(start, end, dialogueRanges, originalText)) continue;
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
    const anyNeedsDialogue = processorList.some((proc) => proc?.kind === 'clause-surgery' || proc?.governance?.skipDialogue === true);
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
            if (processor?.kind === 'clause-surgery') {
                const densityKey = processor.densityKey || processor.ruleKey || processor;
                const gate = processor.governance?.densityGate?.enabled ? densityMap.get(densityKey) : null;
                if (gate && gate.totalHits < gate.minFloorHits) continue;
                const sliceCount = countClauseSurgeryValidHitsInSlice(
                    slice,
                    processor,
                    globalDialogueRanges,
                    originalText,
                    editable.start,
                    mvuRanges,
                );
                if (gate) {
                    for (let k = 0; k < sliceCount; k++) {
                        const idx = gate.seenValidHits;
                        gate.seenValidHits += 1;
                        if (idx >= gate.keepFirst) hitCount++;
                    }
                } else {
                    hitCount += sliceCount;
                }
                continue;
            }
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
                if (gov?.skipDialogue && isMatchProtectedByDialogue(absStart, absEnd, globalDialogueRanges, originalText)) continue;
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
        return { text: String(originalText ?? ''), ranges: [...ranges], valid: true, hits: [] };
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
    if (!source || !valid) return { text: source, ranges: [...inputRanges], valid, hits: [] };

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

    const subjectNames = Array.isArray(effectiveOptions.subjectNames) ? effectiveOptions.subjectNames : resolveDefaultSubjectNames();
    const anyNeedsDialogue = processorList.some((proc) => proc?.kind === 'clause-surgery' || proc?.governance?.skipDialogue === true);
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
        subjectNames,
    );
    const sharedOccurrenceCounters = new Map();
    const collectedHits = [];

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
            subjectNames,
            _dialogueRanges: sliceRangesToLocal(globalDialogueRanges, start, end),
            _densityState: sharedDensityMap,
            _occurrenceCounters: sharedOccurrenceCounters,
            ...(effectiveOptions.protectedRanges ? {
                protectedRanges: sliceRangesToLocal(effectiveOptions.protectedRanges, start, end),
            } : {}),
        };
        const result = shouldTransform
            ? applyCompiledReplacementsWithTrackedRanges(segment, processorList, localRanges, localOptions)
            : { text: segment, ranges: localRanges, valid: true, hits: [] };
        valid = valid && result.valid;
        if (effectiveOptions.collectHits === true && Array.isArray(result.hits) && result.hits.length > 0) {
            collectedHits.push(...result.hits);
        }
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
        return { text: output, ranges: trackedRanges, valid, hits: collectedHits };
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

    if (trackedRanges.length !== inputRanges.length) {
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
        if (effectiveOptions.collectHits === true && punctResult.stats?.totalFixed > 0) {
            collectedHits.push({
                fingerprint: `punct-flood:${sharedHashSeed}`,
                ruleKey: 'global:punctuation-flood',
                ruleName: '双轨标点防泛滥',
                remark: `压缩过量破折号/省略号/感叹号 ${punctResult.stats.totalFixed} 处`,
                operator: 'punct_gov',
                matchedText: `标点泛滥 ×${punctResult.stats.totalFixed}`,
                replacementText: '已规整降级',
                snippet: `本楼层旁白过量标点已自动规整 ${punctResult.stats.totalFixed} 处`,
                isIgnored: false,
                canSwap: false,
                isGlobalPunctuation: true,
                poolCandidates: [],
            });
        }
        return {
            text: punctResult.text,
            ranges: punctResult.ranges,
            valid: valid && punctResult.valid,
            hits: collectedHits,
        };
    }

    return { text: output, ranges: trackedRanges, valid, hits: collectedHits };
}

function parseRuleCoordinatesFromKey(ruleKey) {
    const m = /^(\d+):(\d+):/.exec(String(ruleKey || ''));
    if (!m) return { ruleIndex: -1, subRuleIndex: -1 };
    return {
        ruleIndex: Number.parseInt(m[1], 10),
        subRuleIndex: Number.parseInt(m[2], 10),
    };
}

/**
 * Evaluates a floor's clean baseline text against active display governance rules and returns both
 * the purified output text and the structured per-hit inspection list for `#N 楼净化明细`.
 * @param {string} baselineText
 * @param {object} [scopeSettings]
 * @param {object} [options={}]
 * @returns {{ text: string, hits: Array<object>, activeHits: Array<object>, ignoredHits: Array<object> }}
 */
export function inspectScopedFloorGovernance(baselineText, scopeSettings = null, options = {}) {
    const source = String(baselineText ?? '');
    if (!source) return { text: source, hits: [], activeHits: [], ignoredHits: [] };
    const { extension_settings } = getAppContext();
    const settings = scopeSettings || extension_settings?.[extensionName] || {};
    const processors = Array.isArray(options.processors)
        ? options.processors
        : (scopeSettings ? compileProcessors(settings.rules || [], {
            channel: 'display',
            useZhVariantCompat: settings.zhVariantCompatEnabled === true && isZhDictionaryReady(settings),
            zhVariantOptions: getZhVariantCompatOptions(settings),
        }).dataProcessors : buildProcessors());

    const res = applyScopedCompiledReplacementsWithTrackedRanges(
        source,
        processors,
        settings,
        [],
        {
            ...options,
            channel: 'display',
            collectHits: true,
        },
    );
    const rawHits = Array.isArray(res.hits) ? res.hits : [];
    const hits = rawHits.map((item) => {
        if (Number.isInteger(item.ruleIndex) && Number.isInteger(item.subRuleIndex)) {
            return item;
        }
        const coords = parseRuleCoordinatesFromKey(item.ruleKey);
        return {
            ...item,
            ruleIndex: coords.ruleIndex,
            subRuleIndex: coords.subRuleIndex,
        };
    });
    return {
        text: res.text,
        hits,
        activeHits: hits.filter((item) => !item.isIgnored),
        ignoredHits: hits.filter((item) => item.isIgnored),
    };
}

/**
 * Runs a single draft subRule on a user-supplied sample sentence for live UI preview.
 * Returns transformed output plus concise status notes when a hit is skipped by dialogue/density/AI-only mode.
 * @param {string} sampleText
 * @param {object} draftSubRule
 * @param {object} [baseSettings={}]
 * @returns {{ outputText: string, changed: boolean, hitCount: number, statusNote: string }}
 */
export function previewSingleSubRuleOnSample(sampleText, draftSubRule, baseSettings = {}) {
    const input = String(sampleText ?? '');
    if (!input.trim()) {
        return { outputText: '', changed: false, hitCount: 0, statusNote: '输入一句话即可实时查看当前规则处理后的结果。' };
    }
    const sub = draftSubRule && typeof draftSubRule === 'object' ? { ...draftSubRule, enabled: true } : null;
    if (!sub) {
        return { outputText: input, changed: false, hitCount: 0, statusNote: '' };
    }
    const gov = normalizeSubRuleGovernance(sub);
    const hasTargets = Array.isArray(sub.targets) && sub.targets.some((t) => String(t || '').trim());
    const hasSkeletons = gov.operator === 'clause_surgery' && Array.isArray(gov.skeletons) && gov.skeletons.some((sk) => sk && sk.enabled !== false);
    if (!hasTargets && !hasSkeletons) {
        return { outputText: input, changed: false, hitCount: 0, statusNote: '尚未填写查找内容。' };
    }

    const previewSettings = {
        ...baseSettings,
        rules: [{ name: '预览', enabled: true, subRules: [sub] }],
        punctuationGovernanceEnabled: false,
        cjkPunctuationNormalizeEnabled: false,
    };
    const useZhVariantCompat = previewSettings.zhVariantCompatEnabled === true && isZhDictionaryReady(previewSettings);
    const zhVariantOptions = getZhVariantCompatOptions(previewSettings);

    const singleSentenceScopeSettings = {
        ...previewSettings,
        twoLevelScopeMigrated: true,
        targetScopeTags: [],
        xmlTag: '',
        outerScopeMode: 'whole_message',
    };

    if (gov.operator === 'ai_rewrite' || gov.operator === 'monitor_only') {
        const probeSub = {
            ...sub,
            rewriteMode: 'program',
            operator: 'word_delete',
            channel: 'both',
            clauseSurgery: false,
        };
        const probeCompiled = compileProcessors([{ name: '预览', enabled: true, subRules: [probeSub] }], {
            channel: 'display',
            useZhVariantCompat,
            zhVariantOptions,
        });
        const probeRes = applyScopedCompiledReplacementsWithTrackedRanges(
            input,
            probeCompiled.dataProcessors,
            singleSentenceScopeSettings,
            [],
            { channel: 'display', collectHits: true, wholeText: true, skipPunctuationGovernance: true },
        );
        const hits = Array.isArray(probeRes.hits) ? probeRes.hits : [];
        if (hits.length === 0) {
            return { outputText: input, changed: false, hitCount: 0, statusNote: '未命中当前句子（或被引号对白 / 保护词 / 频次门槛跳过）。' };
        }
        const matchedList = [...new Set(hits.map((h) => `「${h.matchedText}」`))].join('、');
        const scopeNote = gov.aiScope === 'full_passage'
            ? '仅在副 API「全篇润色」模式下高亮交给模型结合全文判断改写；精准局部模式不触发。'
            : '开启自动 AI 改写时直接一并改写；关闭自动时先记入楼层「智能监控」，点 AI 润色时一并改写。';
        const note = `已命中 ${matchedList}；${scopeNote}`;
        return { outputText: input, changed: false, hitCount: hits.length, statusNote: note };
    }

    const targetChannel = gov.channel === 'prompt' ? 'prompt' : 'display';
    const compiled = compileProcessors(previewSettings.rules, {
        channel: targetChannel,
        useZhVariantCompat,
        zhVariantOptions,
    });
    const res = applyScopedCompiledReplacementsWithTrackedRanges(
        input,
        compiled.dataProcessors,
        singleSentenceScopeSettings,
        [],
        {
            channel: targetChannel,
            collectHits: true,
            wholeText: true,
            skipPunctuationGovernance: true,
            hashSeed: 'live-preview-sample',
        },
    );
    const hits = Array.isArray(res.hits) ? res.hits : [];
    const expandedPool = gov.operator === 'hash_pool'
        ? expandWeightedReplacements(sub.replacements || [], sub.mode || 'text')
        : [];
    const probeKeepOriginal = () => {
        if (gov.operator !== 'hash_pool' || expandedPool.length === 0) return null;
        const probeCompiled = compileProcessors([{
            name: '预览',
            enabled: true,
            subRules: [{ ...sub, operator: 'word_delete', replacements: [''], clauseSurgery: false }],
        }], { channel: targetChannel, useZhVariantCompat, zhVariantOptions });
        const probeRes = applyScopedCompiledReplacementsWithTrackedRanges(
            input,
            probeCompiled.dataProcessors,
            singleSentenceScopeSettings,
            [],
            { channel: targetChannel, collectHits: true, wholeText: true, skipPunctuationGovernance: true },
        );
        const probeHits = Array.isArray(probeRes.hits) ? probeRes.hits : [];
        if (probeHits.length === 0) return null;
        const sampleWord = probeHits[0].matchedText;
        const keepCount = expandedPool.filter((w) => w === sampleWord).length;
        const totalCount = expandedPool.length;
        const changePct = Math.round(((totalCount - keepCount) / totalCount) * 100);
        return { sampleWord, keepCount, totalCount, changePct, probeCount: probeHits.length };
    };

    const poolStats = probeKeepOriginal();
    let statusNote = '';
    if (hits.length === 0) {
        if (poolStats && poolStats.keepCount > 0) {
            statusNote = `命中「${poolStats.sampleWord}」，本次抽中保留原词不改（词池共 ${poolStats.totalCount} 份，保留原词 ${poolStats.keepCount} 份，改写概率 ${poolStats.changePct}%）。`;
        } else if (gov.densityGate?.enabled && gov.densityGate.minFloorHits > 1) {
            statusNote = `未触发（当前开启了同楼至少 ${gov.densityGate.minFloorHits} 次门槛，单句出现次数不足或未命中）。`;
        } else {
            statusNote = '未命中当前句子（或被引号对白 / 保护词跳过）。';
        }
    } else {
        const channelPrefix = gov.channel === 'prompt' ? '【仅提示词生效，屏幕显示不变】' : '';
        const poolNote = poolStats && poolStats.keepCount > 0
            ? `（词池共 ${poolStats.totalCount} 份，保留原词 ${poolStats.keepCount} 份，改写概率 ${poolStats.changePct}%）`
            : '';
        const aiSuffix = gov.aiUpgrade
            ? (gov.aiScope === 'full_passage'
                ? '（开启副 API「全篇润色」时由模型结合全文重改，平时按上方本地结果执行）'
                : '（开启副 API 改写时优先交模型自然重写，未开时按上方结果兜底）')
            : '';
        statusNote = `${channelPrefix}命中 ${hits.length} 处${poolNote}${aiSuffix}`;
    }
    return {
        outputText: res.text,
        changed: res.text !== input,
        hitCount: hits.length > 0 ? hits.length : (poolStats?.probeCount || 0),
        statusNote,
    };
}

