// Prompt-channel anti-contagion governance for CHAT_COMPLETION_PROMPT_READY.
// Silently purifies outgoing assistant history messages in memory without mutating saved chat data,
// using deterministic FNV-1a pool rotation so LLM prompt prefix caching remains stable.
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { applyScopedCompiledReplacements, compileProcessors } from '../rules/engine.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { maskCrossFloorRepeatsForPrompt } from './crossFloorRadar.js';
import { logger } from '../log.js';

function isAssistantPromptEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    const role = String(entry.role || '').toLowerCase();
    return role === 'assistant' || role === 'model';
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
    const processors = Array.isArray(options.processors)
        ? options.processors
        : compileProcessors(settings?.rules || [], {
            useZhVariantCompat,
            zhVariantOptions,
            channel: 'prompt',
        }).dataProcessors;

    const shouldRunPerMessage = (processors && processors.length > 0)
        || settings?.punctuationGovernanceEnabled === true
        || settings?.cjkPunctuationNormalizeEnabled === true;
    const shouldRunCrossFloor = settings?.crossFloorRadarEnabled !== false;

    if (!shouldRunPerMessage && !shouldRunCrossFloor) {
        return { scannedCount: 0, modifiedCount: 0, maskedCrossFloorClauses: 0 };
    }

    let scannedCount = 0;
    const modifiedIndices = new Set();

    if (shouldRunPerMessage) {
        for (let index = 0; index < messages.length; index++) {
            const entry = messages[index];
            if (!isAssistantPromptEntry(entry)) continue;

            const hashSeed = `prompt-msg-${index}`;
            if (typeof entry.content === 'string' && entry.content) {
                scannedCount += 1;
                const cleaned = applyScopedCompiledReplacements(entry.content, processors, settings, {
                    channel: 'prompt',
                    hashSeed,
                    useZhVariantCompat,
                    zhVariantOptions,
                });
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
                        const cleaned = applyScopedCompiledReplacements(part.text, processors, settings, {
                            channel: 'prompt',
                            hashSeed: `${hashSeed}-p${partIndex}`,
                            useZhVariantCompat,
                            zhVariantOptions,
                        });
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
