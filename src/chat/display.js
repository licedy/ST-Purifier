/**
 * Owns host-rendered message refresh and post-render visual settling.
 * It does not mutate authoritative message text or own chat persistence.
 */
import { getAppContext } from '../host/appContext.js';
import { logger } from '../log.js';
import { ensureMessageDiffButton } from '../diff/view.js';
import {
    beginAtomicMessageDisplaySwap,
    containsCustomStatusBarSourceTag,
    getExternalMesBlockNodes,
    getMessageDomNode,
    hasUnmountedHtmlDocumentPre,
    isAnyChatMessageInEditMode,
    isLikelyExternalStatusBarNode,
    isMessageNodeInEditMode,
    pruneExternalStatusBarsBeforeRefresh,
    reconcileDuplicateStatusBarsInMessage,
} from '../dom/message.js';
import { getCurrentChatIdentity, getGlobalObject, getSillyTavernContextSnapshot } from '../host/context.js';
import { generationLifecycle } from '../host/generationLifecycle.js';
import { streamingRuntimeState } from '../host/streamingState.js';
import { isBaiBaiToolkitInstalled } from '../integrations/baiBai.js';
import { isLoreFrameInstalled } from '../integrations/loreFrame.js';
import { isTauriTavernHost } from '../integrations/tauriTavern.js';
import { isTavernHelperInstalled } from '../integrations/tavernHelper.js';

export const TAVERN_HELPER_RENDER_MESSAGE_EVENT = 'TH_REQUEST_RENDER_MESSAGE';
const MANAGED_SURFACE_CHECK_DELAY_MS = 80;
const MANAGED_REDISPLAY_COOLDOWN_MS = 1200;

let messageRefreshMissingWarned = false;
let messageRefreshReloadInFlight = false;
let managedRedisplayInFlight = false;
const postRefreshDomSettleTimers = new Map();
const managedSurfaceFallbackHandles = new Map();
const managedRedisplayLastAtByKey = new Map();

export function resetDisplayRefreshRuntimeState() {
    messageRefreshMissingWarned = false;
    messageRefreshReloadInFlight = false;
    managedRedisplayInFlight = false;
    postRefreshDomSettleTimers.forEach((timers) => {
        if (Array.isArray(timers)) timers.forEach((timer) => clearTimeout(timer));
    });
    postRefreshDomSettleTimers.clear();
    managedSurfaceFallbackHandles.forEach((handle) => cancelManagedSurfaceHandle(handle));
    managedSurfaceFallbackHandles.clear();
    managedRedisplayLastAtByKey.clear();
}

function cancelManagedSurfaceHandle(handle) {
    if (!handle) return;
    if (handle.rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(handle.rafId);
    }
    if (handle.frameTimerId !== null) clearTimeout(handle.frameTimerId);
    if (handle.delayTimerId !== null) clearTimeout(handle.delayTimerId);
}

function warnMissingMessageRefresh(index) {
    if (messageRefreshMissingWarned) return;
    messageRefreshMissingWarned = true;
    logger.warn(`宿主 updateMessageBlock 不可用，无法即时刷新消息显示 index=${index}`);
}

function reloadChatAsDisplayFallback(context, index) {
    if (messageRefreshReloadInFlight || typeof context.reloadCurrentChat !== 'function') return false;
    messageRefreshReloadInFlight = true;
    Promise.resolve(context.reloadCurrentChat())
        .catch((e) => logger.warn(`reloadCurrentChat 兜底刷新失败 index=${index}`, e))
        .finally(() => {
            messageRefreshReloadInFlight = false;
        });
    return true;
}

function looksLikeTemplateRenderedContent(index, message) {
    const text = String(message?.extra?.display_text ?? message?.mes ?? '');
    const templateLikePattern = /```(?:html|xml|svg)?[\s\S]*?<\/(?:html|head|body|script|div)>|<\/(?:html|head|body|script)>|<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>]|<novel_header[\s>]|<\/novel_header>|<content[\s>]|<\/content>|novel-tags-container/i;
    if (templateLikePattern.test(text) || containsCustomStatusBarSourceTag(text)) return true;

    const messageNode = getMessageDomNode(index);
    if (hasUnmountedHtmlDocumentPre(messageNode)) return true;
    const codeText = messageNode?.querySelector?.('.mes_text pre code')?.textContent || '';
    return templateLikePattern.test(codeText);
}

export function usesManagedTauriTavernChatSurface() {
    if (!isTauriTavernHost()) return false;
    try {
        const root = getGlobalObject();
        const chatSurface = root?.__TAURITAVERN__?.api?.chatSurface;
        return typeof chatSurface?.isManagedOwnershipRequired === 'function'
            && chatSurface.isManagedOwnershipRequired() === true;
    } catch (error) {
        logger.warn('读取 TauriTavern ChatSurface 所有权失败', error);
        return false;
    }
}

function hasMountedExternalStatusBar(index, message) {
    const messageNode = getMessageDomNode(index);
    if (!messageNode) return false;
    const messageText = String(message?.extra?.display_text ?? message?.mes ?? '');
    return getExternalMesBlockNodes(messageNode).some((node) => isLikelyExternalStatusBarNode(node, messageText));
}

function resolveHostRedisplayChat(stContext, appContext) {
    const root = getGlobalObject();
    const chatSurface = root?.__TAURITAVERN__?.api?.chatSurface;
    const liveStContext = root?.SillyTavern?.getContext?.();
    const candidates = [
        { owner: stContext, fn: stContext?.redisplayChat },
        { owner: appContext, fn: appContext?.redisplayChat },
        { owner: chatSurface, fn: chatSurface?.redisplayChat },
        { owner: liveStContext, fn: liveStContext?.redisplayChat },
        { owner: root, fn: root?.redisplayChat },
    ];
    for (const entry of candidates) {
        if (typeof entry.fn === 'function') return entry;
    }
    return null;
}

function isHostOrPluginGenerating(stContext, appContext) {
    if (streamingRuntimeState.isStreamingGeneration === true) return true;
    try {
        if (typeof appContext?.isHostGenerating === 'function' && appContext.isHostGenerating() === true) {
            return true;
        }
    } catch {
        // Ignore host getter errors
    }
    if (stContext?.is_send_press === true || stContext?.isGenerating === true) return true;
    try {
        const processor = typeof appContext?.getStreamingProcessor === 'function'
            ? appContext.getStreamingProcessor()
            : stContext?.streamingProcessor;
        if (processor && processor.isFinished === false && processor.isStopped !== true) {
            return true;
        }
    } catch {
        // Ignore streaming processor lookup errors
    }
    const activeSession = generationLifecycle.getActive();
    if (activeSession && (
        activeSession.phase === 'active'
        || activeSession.requestState === 'scheduled'
        || activeSession.requestState === 'running'
    )) {
        return true;
    }
    return false;
}

function scheduleManagedChatSurfaceIframeFallback(index, fallbackMessage, initialStContext) {
    const existing = managedSurfaceFallbackHandles.get(index);
    if (existing) {
        cancelManagedSurfaceHandle(existing);
        managedSurfaceFallbackHandles.delete(index);
    }

    const handle = { rafId: null, frameTimerId: null, delayTimerId: null };
    const runCheck = () => {
        if (managedSurfaceFallbackHandles.get(index) === handle) {
            managedSurfaceFallbackHandles.delete(index);
        }
        if (!usesManagedTauriTavernChatSurface()) return;

        const appContext = getAppContext();
        const stContext = getSillyTavernContextSnapshot();
        const effectiveStContext = (stContext && Object.keys(stContext).length > 0) ? stContext : initialStContext;
        if (isHostOrPluginGenerating(effectiveStContext, appContext)) return;

        const messageNode = getMessageDomNode(index);
        if (!messageNode) return;
        if (isMessageNodeInEditMode(messageNode) || isAnyChatMessageInEditMode()) return;
        if (!hasUnmountedHtmlDocumentPre(messageNode)) return;
        if (managedRedisplayInFlight) return;

        const chatKey = getCurrentChatIdentity() || 'default';
        const cooldownKey = `${chatKey}:${index}`;
        const now = Date.now();
        const lastAt = managedRedisplayLastAtByKey.get(cooldownKey) || 0;
        if (now - lastAt < MANAGED_REDISPLAY_COOLDOWN_MS) return;

        const redisplay = resolveHostRedisplayChat(effectiveStContext, appContext);
        if (!redisplay) return;

        const latestMessage = (Array.isArray(effectiveStContext?.chat) ? effectiveStContext.chat[index] : null)
            || (Array.isArray(appContext?.chat) ? appContext.chat[index] : null)
            || fallbackMessage;

        managedRedisplayLastAtByKey.set(cooldownKey, now);
        managedRedisplayInFlight = true;
        Promise.resolve()
            .then(() => redisplay.fn.call(redisplay.owner, { startIndex: index, fade: false }))
            .catch((error) => logger.warn(`TauriTavern 托管 ChatSurface 局部补渲失败 index=${index}`, error))
            .finally(() => {
                managedRedisplayInFlight = false;
                const latestNode = getMessageDomNode(index);
                if (latestNode) {
                    reconcileDuplicateStatusBarsInMessage(index, latestMessage);
                    ensureMessageDiffButton(index, latestNode);
                }
            });
    };

    const scheduleAfterFrame = () => {
        handle.rafId = null;
        handle.frameTimerId = null;
        handle.delayTimerId = setTimeout(runCheck, MANAGED_SURFACE_CHECK_DELAY_MS);
    };

    if (typeof globalThis.requestAnimationFrame === 'function') {
        handle.rafId = globalThis.requestAnimationFrame(scheduleAfterFrame);
    } else {
        handle.frameTimerId = setTimeout(scheduleAfterFrame, 16);
    }
    managedSurfaceFallbackHandles.set(index, handle);
}

function scheduleRenderedEvent(index, message, context, options = {}) {
    const appContext = getAppContext();
    const eventSource = context.eventSource || appContext.eventSource;
    const eventTypes = context.eventTypes || context.event_types || appContext.event_types;
    if (!eventSource || typeof eventSource.emit !== 'function' || !eventTypes) return Promise.resolve();

    const eventType = message?.is_user === true
        ? eventTypes.USER_MESSAGE_RENDERED
        : eventTypes.CHARACTER_MESSAGE_RENDERED;
    if (!eventType) return Promise.resolve();

    return new Promise((resolve) => {
        const emitEvent = () => {
            if (options.skipIfExternalStatusBarMounted === true && hasMountedExternalStatusBar(index, message)) {
                reconcileDuplicateStatusBarsInMessage(index, message);
                resolve();
                return;
            }
            Promise.resolve()
                .then(() => eventSource.emit(eventType, index))
                .catch((e) => logger.warn(`补发消息渲染事件失败 index=${index}`, e))
                .finally(() => {
                    reconcileDuplicateStatusBarsInMessage(index, message);
                    resolve();
                });
        };

        if (typeof globalThis.requestAnimationFrame === 'function') {
            globalThis.requestAnimationFrame(emitEvent);
        } else if (typeof globalThis.setTimeout === 'function') {
            globalThis.setTimeout(emitEvent, 0);
        } else {
            emitEvent();
        }
    });
}

function scheduleTavernHelperRenderEvent(index, context) {
    const appContext = getAppContext();
    const eventSource = context.eventSource || appContext.eventSource;
    if (!eventSource || typeof eventSource.emit !== 'function') return Promise.resolve();

    return new Promise((resolve) => {
        const emitEvent = () => {
            Promise.resolve()
                .then(() => eventSource.emit(TAVERN_HELPER_RENDER_MESSAGE_EVENT, index))
                .catch((e) => logger.warn(`派发酒馆助手局部重绘事件失败 index=${index}`, e))
                .finally(resolve);
        };

        if (typeof globalThis.requestAnimationFrame === 'function') {
            globalThis.requestAnimationFrame(emitEvent);
        } else if (typeof globalThis.setTimeout === 'function') {
            globalThis.setTimeout(emitEvent, 0);
        } else {
            emitEvent();
        }
    });
}

function scheduleMessageUpdatedEvent(index, context) {
    const appContext = getAppContext();
    const eventSource = context.eventSource || appContext.eventSource;
    const eventTypes = context.eventTypes || context.event_types || appContext.event_types;
    const eventType = eventTypes?.MESSAGE_UPDATED;
    if (!eventSource || typeof eventSource.emit !== 'function' || !eventType) return Promise.resolve();

    return new Promise((resolve) => {
        const emitEvent = () => {
            Promise.resolve()
                .then(() => eventSource.emit(eventType, index))
                .catch((e) => logger.warn(`补发消息更新事件失败 index=${index}`, e))
                .finally(resolve);
        };

        if (typeof globalThis.requestAnimationFrame === 'function') {
            globalThis.requestAnimationFrame(emitEvent);
        } else if (typeof globalThis.setTimeout === 'function') {
            globalThis.setTimeout(emitEvent, 0);
        } else {
            emitEvent();
        }
    });
}

function releaseAtomicMessageDisplayAfterRender(index, message, atomicSwap, pendingEvents = []) {
    if (!atomicSwap) return;
    Promise.allSettled(pendingEvents).then(() => {
        const release = () => {
            const messageNode = getMessageDomNode(index);
            if (messageNode) {
                reconcileDuplicateStatusBarsInMessage(index, message);
                ensureMessageDiffButton(index, messageNode);
            }
            atomicSwap.release();
        };
        if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(release);
        else if (typeof globalThis.setTimeout === 'function') globalThis.setTimeout(release, 0);
        else release();
    });
}

function schedulePostRefreshDomSettle(index, message, options = {}) {
    if (!getMessageDomNode(index)) return;
    const existingTimers = postRefreshDomSettleTimers.get(index);
    if (Array.isArray(existingTimers)) existingTimers.forEach((timer) => clearTimeout(timer));

    const delays = options.reconcileStatusBars === true ? [80, 260, 520] : [120, 450];
    const timers = delays.map((delay) => {
        return setTimeout(() => {
            const messageNode = getMessageDomNode(index);
            if (!messageNode) return;
            try {
                if (options.reconcileStatusBars === true) {
                    reconcileDuplicateStatusBarsInMessage(index, message);
                }
                if (options.ensureDiffButton !== false) {
                    ensureMessageDiffButton(index, messageNode);
                }
            } catch (error) {
                logger.warn(`宿主刷新后 DOM 收敛失败 index=${index}`, error);
            }
        }, delay);
    });
    postRefreshDomSettleTimers.set(index, timers);
    setTimeout(() => {
        if (postRefreshDomSettleTimers.get(index) === timers) postRefreshDomSettleTimers.delete(index);
    }, Math.max(...delays) + 50);
}

/**
 * 使用 SillyTavern 宿主渲染器刷新消息块，避免直接写 raw text 破坏排版。
 * @param {number} index 消息索引。
 * @param {{delay?: number, allowReloadFallback?: boolean, emitRenderedEvent?: boolean|'auto', atomic?: boolean, atomicSwap?: {release: () => void}|null}} [options={}] 刷新选项。
 * @returns {boolean} 已触发刷新则返回 true。
 */
export function refreshMessageDisplay(index, options = {}) {
    const delay = Number(options.delay) || 0;
    if (delay > 0 && typeof globalThis.setTimeout === 'function') {
        globalThis.setTimeout(() => refreshMessageDisplay(index, { ...options, delay: 0 }), delay);
        return true;
    }

    if (!Number.isInteger(index) || index < 0) return false;

    const appContext = getAppContext();
    const stContext = getSillyTavernContextSnapshot();
    const stMessage = Array.isArray(stContext.chat) ? stContext.chat[index] : null;
    const appMessage = Array.isArray(appContext.chat) ? appContext.chat[index] : null;
    const message = stMessage || appMessage;
    if (!message || typeof message !== 'object') return false;

    const hostUpdateMessageBlock = stContext.updateMessageBlock || appContext.updateMessageBlock;
    if (typeof hostUpdateMessageBlock === 'function') {
        const atomicSwap = options.atomicSwap || (options.atomic === true ? beginAtomicMessageDisplaySwap(index) : null);
        try {
            const managedChatSurface = usesManagedTauriTavernChatSurface();
            const suppressRenderedEvents = options.emitRenderedEvent === false;
            const emitRenderedMode = options.emitRenderedEvent === undefined ? 'auto' : options.emitRenderedEvent;
            const preRefreshHasExternalCard = hasMountedExternalStatusBar(index, message);
            const preRefreshLooksLikeTemplate = preRefreshHasExternalCard || looksLikeTemplateRenderedContent(index, message);
            const willHostFinishEmitRendered = suppressRenderedEvents;
            const willPluginEmitRendered = !suppressRenderedEvents && !managedChatSurface && (
                emitRenderedMode === true
                || (emitRenderedMode === 'auto' && preRefreshLooksLikeTemplate)
            );
            const removedExternalCards = (willHostFinishEmitRendered || willPluginEmitRendered)
                ? pruneExternalStatusBarsBeforeRefresh(index, message)
                : 0;

            hostUpdateMessageBlock(index, message);
            reconcileDuplicateStatusBarsInMessage(index, message);

            const isBaiBaiInstalled = isBaiBaiToolkitInstalled();
            const hasTavernHelper = isTavernHelperInstalled();
            const isTemplateMessage = removedExternalCards > 0
                || preRefreshLooksLikeTemplate
                || looksLikeTemplateRenderedContent(index, message);
            const shouldEmitRenderedEvent = !suppressRenderedEvents && !managedChatSurface && (
                emitRenderedMode === true
                || (emitRenderedMode === 'auto' && isTemplateMessage)
            );
            // BaiBai Toolkit v1.6.11+ no longer relies on external CHARACTER_MESSAGE_RENDERED re-broadcasts;
            // forcing it here caused duplicate external status bars (especially on TauriTavern 2.5 managed ChatSurface).
            const shouldNotifyRenderedEvent = !suppressRenderedEvents && shouldEmitRenderedEvent;
            const shouldEmitTavernHelperRenderEvent = !suppressRenderedEvents
                && (hasTavernHelper || isTemplateMessage);
            const needsHostSettle = isTauriTavernHost() || isBaiBaiInstalled;
            const needsStatusBarSettle = removedExternalCards > 0 || isTemplateMessage;
            const shouldEmitMessageUpdatedEvent = !suppressRenderedEvents
                && isLoreFrameInstalled()
                && !shouldNotifyRenderedEvent;
            const pendingEvents = [];
            if (shouldNotifyRenderedEvent) {
                pendingEvents.push(scheduleRenderedEvent(index, message, stContext, {
                    skipIfExternalStatusBarMounted: emitRenderedMode !== true,
                }));
            } else if (shouldEmitMessageUpdatedEvent) {
                pendingEvents.push(scheduleMessageUpdatedEvent(index, stContext));
            }
            if (shouldEmitTavernHelperRenderEvent) {
                pendingEvents.push(scheduleTavernHelperRenderEvent(index, stContext));
            }
            if (managedChatSurface) {
                scheduleManagedChatSurfaceIframeFallback(index, message, stContext);
            }
            if ((needsHostSettle && options.atomic !== true) || needsStatusBarSettle) {
                schedulePostRefreshDomSettle(index, message, {
                    reconcileStatusBars: needsStatusBarSettle,
                    ensureDiffButton: needsHostSettle && options.atomic !== true,
                });
            }
            releaseAtomicMessageDisplayAfterRender(index, message, atomicSwap, pendingEvents);
            return true;
        } catch (e) {
            atomicSwap?.release();
            logger.warn(`updateMessageBlock 调用失败 index=${index}`, e);
            if (options.allowReloadFallback === true) {
                return reloadChatAsDisplayFallback(stContext, index);
            }
            return false;
        }
    }

    options.atomicSwap?.release?.();
    warnMissingMessageRefresh(index);
    if (options.allowReloadFallback === true) {
        return reloadChatAsDisplayFallback(stContext, index);
    }
    return false;
}
