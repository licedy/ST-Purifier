// Prompt-channel anti-contagion governance for CHAT_COMPLETION_PROMPT_READY.
// Silently purifies outgoing assistant history messages in memory without mutating saved chat data,
// using deterministic FNV-1a pool rotation so LLM prompt prefix caching remains stable.
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { applyScopedCompiledReplacements, compileProcessors } from '../rules/engine.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { fnv1a32 } from './hash.js';
import { maskCrossFloorRepeatsForPrompt } from './crossFloorRadar.js';
import { logger } from '../log.js';

const PROMPT_PROCESSORS_CACHE = new Map();
const MAX_PROMPT_PROCESSORS_CACHE = 8;
const PROMPT_MESSAGE_LRU = new Map();
const MAX_PROMPT_MESSAGE_LRU = 256;

function isAssistantPromptEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    const role = String(entry.role || '').toLowerCase();
    return role === 'assistant' || role === 'model';
}

function computePromptRulesSignature(rules, useZhVariantCompat, zhVariantOptions) {
    const zhKey = `${useZhVariantCompat ? 1 : 0}:${zhVariantOptions?.tw !== false ? 1 : 0}:${zhVariantOptions?.hk !== false ? 1 : 0}`;
    const list = Array.isArray(rules) ? rules : [];
    const parts = [zhKey];
    for (let i = 0; i < list.length; i++) {
        const rule = list[i];
        if (!rule || rule.enabled === false) continue;
        const subs = Array.isArray(rule.subRules) ? rule.subRules : [];
        for (let j = 0; j < subs.length; j++) {
            const sub = subs[j];
            if (!sub || sub.enabled === false) continue;
            if (sub.channel === 'display' || sub.channel === 'monitor') continue;
            if (sub.rewriteMode === 'ai' || sub.operator === 'ai_rewrite' || sub.operator === 'monitor_only') continue;
            parts.push(
                `${i}:${j}:${sub.mode || 'text'}:${sub.operator || ''}:${sub.channel || 'both'}:${sub.skipDialogue === true ? 1 : 0}:${sub.clauseSurgery === true ? 1 : 0}:${sub.pickStrategy || ''}:${sub.obfuscateMode || ''}:${sub.obfuscateSeparator || ''}:${sub.maxClauseLen || ''}:${Array.isArray(sub.targets) ? sub.targets.join('\u0001') : ''}:${Array.isArray(sub.replacements) ? sub.replacements.join('\u0001') : ''}:${Array.isArray(sub.protectWords) ? sub.protectWords.join('\u0001') : ''}:${Array.isArray(sub.guardChars) ? sub.guardChars.join('\u0001') : ''}:${sub.densityGate ? `${sub.densityGate.enabled ? 1 : 0},${sub.densityGate.minFloorHits || ''},${sub.densityGate.keepFirst || ''}` : ''}:${Array.isArray(sub.skeletons) ? sub.skeletons.map((s) => `${s?.id || ''}:${s?.enabled !== false ? 1 : 0}:${s?.pattern || ''}`).join('\u0002') : ''}`,
            );
        }
    }
    return `${parts.length}:${fnv1a32(parts.join('\n')).toString(36)}`;
}

function computePromptScopeSignature(settings = {}) {
    const targetTags = Array.isArray(settings?.targetScopeTags)
        ? settings.targetScopeTags.map((t) => (typeof t === 'string' ? t : `${t?.tagName || t?.startTag || ''}:${t?.enabled !== false ? 1 : 0}`)).join(',')
        : '';
    const scopeTags = Array.isArray(settings?.scopeTags)
        ? settings.scopeTags.map((t) => `${t?.tagName || t?.startTag || ''}:${t?.enabled !== false ? 1 : 0}`).join(',')
        : '';
    const dismissed = Array.isArray(settings?.scopeTagBuiltinDismissed)
        ? settings.scopeTagBuiltinDismissed.join(',')
        : '';
    const excludes = Array.isArray(settings?.scopeExcludePatterns)
        ? settings.scopeExcludePatterns.map((p) => `${p?.pattern || ''}:${p?.enabled !== false ? 1 : 0}`).join(',')
        : '';
    const pg = settings?.punctuationGovernance || {};
    const raw = [
        settings?.scopeTagMode || 'protect',
        settings?.twoLevelScopeMigrated === true ? 1 : 0,
        targetTags,
        scopeTags,
        dismissed,
        excludes,
        settings?.punctuationGovernanceEnabled === true ? 1 : 0,
        `${pg.maxDashesPerFloor ?? 2},${pg.maxEllipsesPerFloor ?? 3},${pg.maxExclamationsPerFloor ?? 3},${pg.skipDialogue !== false ? 1 : 0}`,
        settings?.cjkPunctuationNormalizeEnabled === true ? 1 : 0,
    ].join('|');
    return fnv1a32(raw).toString(36);
}

function getCachedPromptProcessors(settings, useZhVariantCompat, zhVariantOptions, rulesSig) {
    const hit = PROMPT_PROCESSORS_CACHE.get(rulesSig);
    if (hit) return hit;
    const compiled = compileProcessors(settings?.rules || [], {
        useZhVariantCompat,
        zhVariantOptions,
        channel: 'prompt',
    }).dataProcessors;
    if (PROMPT_PROCESSORS_CACHE.size >= MAX_PROMPT_PROCESSORS_CACHE) {
        const oldestKey = PROMPT_PROCESSORS_CACHE.keys().next().value;
        PROMPT_PROCESSORS_CACHE.delete(oldestKey);
    }
    PROMPT_PROCESSORS_CACHE.set(rulesSig, compiled);
    return compiled;
}

function applyCachedPromptCleanse(rawText, processors, settings, options, cachePrefix) {
    if (!cachePrefix) {
        return applyScopedCompiledReplacements(rawText, processors, settings, options);
    }
    const lruKey = `${cachePrefix}::${options.hashSeed}::${rawText}`;
    if (PROMPT_MESSAGE_LRU.has(lruKey)) {
        const cachedValue = PROMPT_MESSAGE_LRU.get(lruKey);
        PROMPT_MESSAGE_LRU.delete(lruKey);
        PROMPT_MESSAGE_LRU.set(lruKey, cachedValue);
        return cachedValue;
    }
    const cleaned = applyScopedCompiledReplacements(rawText, processors, settings, options);
    if (PROMPT_MESSAGE_LRU.size >= MAX_PROMPT_MESSAGE_LRU) {
        const oldestKey = PROMPT_MESSAGE_LRU.keys().next().value;
        PROMPT_MESSAGE_LRU.delete(oldestKey);
    }
    PROMPT_MESSAGE_LRU.set(lruKey, cleaned);
    return cleaned;
}

/**
 * Pure transformer for an array of OpenAI-style chat messages ({ role, content }).
 * Mutates `content` in-place on assistant messages only (matching SillyTavern's CHAT_COMPLETION_PROMPT_READY contract).
 * @param {Array<object>} messages
 * @param {object} settings
 * @param {{ processors?: Array<object>, useZhVariantCompat?: boolean, zhVariantOptions?: object }} [options={}]
 * @returns {{ scannedCount: number, modifiedCount: number, maskedCrossFloorClauses?: number }}
 */
export function applyPromptChannelToMessages(messages, settings = {}, options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return { scannedCount: 0, modifiedCount: 0, maskedCrossFloorClauses: 0 };
    }
    if (settings?.promptChannelEnabled === false) {
        return { scannedCount: 0, modifiedCount: 0, maskedCrossFloorClauses: 0 };
    }

    const useZhVariantCompat = options.useZhVariantCompat === true;
    const zhVariantOptions = options.zhVariantOptions || {};
    const hasCustomProcessors = Array.isArray(options.processors);
    const rulesSig = hasCustomProcessors
        ? ''
        : computePromptRulesSignature(settings?.rules, useZhVariantCompat, zhVariantOptions);
    const processors = hasCustomProcessors
        ? options.processors
        : getCachedPromptProcessors(settings, useZhVariantCompat, zhVariantOptions, rulesSig);

    const shouldRunPerMessage = (processors && processors.length > 0)
        || settings?.punctuationGovernanceEnabled === true
        || settings?.cjkPunctuationNormalizeEnabled === true;
    const shouldRunCrossFloor = settings?.crossFloorRadarEnabled !== false;

    if (!shouldRunPerMessage && !shouldRunCrossFloor) {
        return { scannedCount: 0, modifiedCount: 0, maskedCrossFloorClauses: 0 };
    }

    const cachePrefix = (!hasCustomProcessors && shouldRunPerMessage)
        ? `${rulesSig}:${computePromptScopeSignature(settings)}`
        : '';

    let scannedCount = 0;
    const modifiedIndices = new Set();

    if (shouldRunPerMessage) {
        for (let index = 0; index < messages.length; index++) {
            const entry = messages[index];
            if (!isAssistantPromptEntry(entry)) continue;

            const hashSeed = `prompt-msg-${index}`;
            if (typeof entry.content === 'string' && entry.content) {
                scannedCount += 1;
                const cleaned = applyCachedPromptCleanse(entry.content, processors, settings, {
                    channel: 'prompt',
                    hashSeed,
                    useZhVariantCompat,
                    zhVariantOptions,
                }, cachePrefix);
                if (cleaned !== entry.content) {
                    entry.content = cleaned;
                    modifiedIndices.add(index);
                }
                continue;
            }

            if (Array.isArray(entry.content)) {
                let entryModified = false;
                for (let partIndex = 0; partIndex < entry.content.length; partIndex++) {
                    const part = entry.content[partIndex];
                    if (part && part.type === 'text' && typeof part.text === 'string' && part.text) {
                        scannedCount += 1;
                        const cleaned = applyCachedPromptCleanse(part.text, processors, settings, {
                            channel: 'prompt',
                            hashSeed: `${hashSeed}-p${partIndex}`,
                            useZhVariantCompat,
                            zhVariantOptions,
                        }, cachePrefix);
                        if (cleaned !== part.text) {
                            part.text = cleaned;
                            entryModified = true;
                        }
                    }
                }
                if (entryModified) modifiedIndices.add(index);
            }
        }
    }

    let maskedCrossFloorClauses = 0;
    if (shouldRunCrossFloor) {
        const crossFloorResult = maskCrossFloorRepeatsForPrompt(messages, settings, {
            useZhVariantCompat,
            zhVariantOptions,
        });
        maskedCrossFloorClauses = crossFloorResult.maskedClausesCount;
        if (crossFloorResult.modifiedCount > 0) {
            return {
                scannedCount: Math.max(scannedCount, crossFloorResult.modifiedCount),
                modifiedCount: Math.max(modifiedIndices.size, crossFloorResult.modifiedCount),
                maskedCrossFloorClauses,
            };
        }
    }

    return { scannedCount, modifiedCount: modifiedIndices.size, maskedCrossFloorClauses };
}

/**
 * Host event handler for SillyTavern / TauriTavern CHAT_COMPLETION_PROMPT_READY.
 * @param {object} payload
 * @returns {{ scannedCount: number, modifiedCount: number }}
 */
export function handlePromptReadyGovernance(payload) {
    if (!payload || typeof payload !== 'object') return { scannedCount: 0, modifiedCount: 0 };
    const { extension_settings } = getAppContext();
    const settings = extension_settings?.[extensionName];
    if (!settings || settings.promptChannelEnabled === false) {
        return { scannedCount: 0, modifiedCount: 0 };
    }

    const messages = Array.isArray(payload.chat)
        ? payload.chat
        : (Array.isArray(payload.messages) ? payload.messages : null);
    if (!messages || messages.length === 0) return { scannedCount: 0, modifiedCount: 0 };

    const useZhVariantCompat = settings.zhVariantCompatEnabled === true && isZhDictionaryReady(settings);
    const zhVariantOptions = getZhVariantCompatOptions(settings);
    const result = applyPromptChannelToMessages(messages, settings, {
        useZhVariantCompat,
        zhVariantOptions,
    });

    if (result.modifiedCount > 0) {
        logger.debug(`[净化工坊] Prompt 通道静默防传染处理完成：扫描 ${result.scannedCount} 段，净化 ${result.modifiedCount} 条历史消息`);
    }
    return result;
}
