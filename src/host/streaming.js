/** Runs Program during host-committed Original streaming frames (throttled ~64ms or deferred until stream end) and coordinates finalization. Final mutation belongs to cleanse/AI apply. */
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from './appContext.js';
import { streamingRuntimeState } from './streamingState.js';
import { renderStreamingProgram } from '../dom/streaming.js';
import { applyStreamingProgram } from '../rules/engine.js';
import { isAssistantMessage } from '../diff/tracking.js';
import { injectDiffButtons } from '../diff/view.js';
import { generationLifecycle } from './generationLifecycle.js';
import { maybeNotifyAiRewriteReadyFromStreamingText, recordAiRewriteRuntimeDebug } from '../aiRewrite/index.js';

const STREAMING_DISPLAY_THROTTLE_MS = 64;

let streamingDiffInjectTimer = null;
let streamingPendingDiffIndices = [];
let streamProcessorInstallFailureLogged = false;

export function injectDiffButtonsStreamingSafe(indices = []) {
    if (streamingRuntimeState.isStreamingGeneration) {
        indices.forEach((i) => {
            if (!streamingPendingDiffIndices.includes(i)) streamingPendingDiffIndices.push(i);
        });
        if (streamingDiffInjectTimer) return;
        streamingDiffInjectTimer = setTimeout(() => {
            streamingDiffInjectTimer = null;
            const pending = [...streamingPendingDiffIndices];
            streamingPendingDiffIndices = [];
            if (pending.length > 0) injectDiffButtons(pending);
        }, 120);
    } else if (indices.length > 0) {
        injectDiffButtons(indices);
    }
}

export function resetStreamingProcessorInstallFailureState() {
    streamProcessorInstallFailureLogged = false;
}

function getCurrentStreamingProcessor() {
    const getter = getAppContext().getStreamingProcessor;
    return typeof getter === 'function' ? getter() : null;
}

function projectStreamingDiffButton(messageId) {
    const { chat } = getAppContext();
    const index = Number.isInteger(messageId) && messageId >= 0 ? messageId : -1;
    if (!Number.isInteger(index) || index < 0 || !Array.isArray(chat) || !isAssistantMessage(chat[index])) return;
    injectDiffButtonsStreamingSafe([index]);
}

function installStreamingProcessorProgram(finalizeCommittedMessage) {
    const processor = getCurrentStreamingProcessor();
    if (!processor || typeof processor.onProgressStreaming !== 'function') return false;
    if (processor.__blai_streaming_program) return true;

    const originalOnProgress = processor.onProgressStreaming;
    const originalFinalizeIntermediaryMessage = processor.finalizeIntermediaryMessage;
    const originalOnError = processor.onErrorStreaming;
    const originalMarkUIGenStopped = processor.markUIGenStopped;
    const processorSession = generationLifecycle.getActive();
    const processorGenerationId = processorSession?.generationId || '';
    const processorChatId = processorSession?.chatId || '';
    processor.__blai_streaming_program = true;

    let lastMidStreamEvalAt = 0;
    let midStreamTrailingTimer = null;
    let skipMidStreamDomRenderForMessageId = -1;

    const cancelPendingMidStreamRender = () => {
        if (midStreamTrailingTimer) {
            clearTimeout(midStreamTrailingTimer);
            midStreamTrailingTimer = null;
        }
    };

    const runMidStreamDisplayEvaluation = (numericMessageId) => {
        if (!processorSession || streamingRuntimeState.isStreamingGeneration !== true) return;
        const activeGenId = generationLifecycle.getActive()?.generationId || '';
        if (activeGenId && activeGenId !== processorGenerationId) return;
        if (skipMidStreamDomRenderForMessageId === numericMessageId) return;

        const { chat, extension_settings } = getAppContext();
        if (extension_settings?.[extensionName]?.deferStreamingDisplayCleanse === true) return;

        const committedMessage = Array.isArray(chat) ? chat[numericMessageId] : null;
        const committedText = typeof committedMessage?.mes === 'string' ? committedMessage.mes : '';
        if (!committedText) return;

        lastMidStreamEvalAt = Date.now();
        const programText = applyStreamingProgram(committedText, processorSession.streamingChoices);
        processorSession.streamingFrame = { originalText: committedText, programText };
        if (programText !== committedText) {
            const renderOutcome = renderStreamingProgram(numericMessageId, programText);
            if (renderOutcome?.hasRichStatusBar) {
                skipMidStreamDomRenderForMessageId = numericMessageId;
                return;
            }
            projectStreamingDiffButton(numericMessageId);
        }
    };

    processor.finalizeIntermediaryMessage = async function(...args) {
        const messageId = args[0];
        cancelPendingMidStreamRender();
        try {
            return await originalFinalizeIntermediaryMessage.apply(this, args);
        } finally {
            generationLifecycle.discardStreamingHostReceipt(processorGenerationId, messageId);
        }
    };
    processor.onErrorStreaming = function(...args) {
        cancelPendingMidStreamRender();
        if (this.type !== 'swipe' && this.type !== 'impersonate' && this.type !== 'continue') {
            const errorMessageId = this.messageId;
            const { chat } = getAppContext();
            const errorMessageRef = Number.isInteger(errorMessageId) && Array.isArray(chat)
                ? chat[errorMessageId]
                : null;
            generationLifecycle.recordStreamingHostReceipt(
                processorGenerationId,
                errorMessageId,
                errorMessageRef,
            );
        }
        return originalOnError.apply(this, args);
    };
    processor.markUIGenStopped = function(...args) {
        cancelPendingMidStreamRender();
        const activeGenerationId = generationLifecycle.getActive()?.generationId || '';
        if (activeGenerationId && activeGenerationId !== processorGenerationId) {
            recordAiRewriteRuntimeDebug('stale-streaming-ui-end-skipped', {
                processorGenerationId,
                activeGenerationId,
            });
            return;
        }
        return originalMarkUIGenStopped.apply(this, args);
    };
    processor.onProgressStreaming = async function(messageId, text, isFinal) {
        const rawText = typeof text === 'string' ? text : String(text ?? '');
        const numericMessageId = Number.isInteger(messageId) && messageId >= 0 ? messageId : -1;

        if (isFinal === true) {
            cancelPendingMidStreamRender();
        }

        const result = await originalOnProgress.call(this, messageId, rawText, isFinal);
        if (this.type !== 'impersonate' && numericMessageId >= 0) {
            const { chat, extension_settings } = getAppContext();
            const settings = extension_settings?.[extensionName] || {};
            const committedMessage = Array.isArray(chat) ? chat[numericMessageId] : null;
            const committedText = typeof committedMessage?.mes === 'string'
                ? committedMessage.mes
                : '';
            const resolution = generationLifecycle.bindMessage(numericMessageId, {
                generationId: processorGenerationId, chatId: processorChatId, chat, source: 'streaming-committed',
            });
            if (!resolution.ok) return result;

            const deferMidStreamCleanse = settings.deferStreamingDisplayCleanse === true;

            if (isFinal !== true) {
                if (!deferMidStreamCleanse && skipMidStreamDomRenderForMessageId !== numericMessageId) {
                    const elapsed = Date.now() - lastMidStreamEvalAt;
                    if (elapsed >= STREAMING_DISPLAY_THROTTLE_MS) {
                        cancelPendingMidStreamRender();
                        runMidStreamDisplayEvaluation(numericMessageId);
                    } else if (!midStreamTrailingTimer) {
                        const waitMs = Math.max(16, STREAMING_DISPLAY_THROTTLE_MS - elapsed);
                        midStreamTrailingTimer = setTimeout(() => {
                            midStreamTrailingTimer = null;
                            runMidStreamDisplayEvaluation(numericMessageId);
                        }, waitMs);
                    }
                }
            } else {
                cancelPendingMidStreamRender();
                if (!deferMidStreamCleanse && processorSession.streamingChoices.length > 0) {
                    const programText = applyStreamingProgram(committedText, processorSession.streamingChoices);
                    processorSession.streamingFrame = { originalText: committedText, programText };
                } else {
                    processorSession.streamingFrame = null;
                }
                processorSession.streamingChoices.length = 0;
            }

            if (committedText) {
                maybeNotifyAiRewriteReadyFromStreamingText(numericMessageId, committedText, {
                    generationId: processorGenerationId,
                    chatId: processorChatId,
                    source: 'streaming-committed',
                    hostCommitted: true,
                });
            }
            if (isFinal === true && typeof finalizeCommittedMessage === 'function') {
                await finalizeCommittedMessage(numericMessageId, 'streaming-committed-final', processorGenerationId);
                generationLifecycle.recordStreamingHostReceipt(
                    processorGenerationId,
                    numericMessageId,
                    committedMessage,
                );
            }
        }
        return result;
    };
    return true;
}

export function handleStreamingToken(finalizeCommittedMessage) {
    try {
        installStreamingProcessorProgram(finalizeCommittedMessage);
    } catch (error) {
        if (!streamProcessorInstallFailureLogged) {
            streamProcessorInstallFailureLogged = true;
            recordAiRewriteRuntimeDebug('streaming-processor-install-failed', {
                reason: error?.message || String(error || 'unknown'),
            }, 'warn');
        }
    }
}
