/**
 * Owns finalized Program cleansing of current chat messages, live historical floor
 * baseline reconciliation, and Diff metadata coordination; host DOM rendering is delegated to display.js.
 */
import { extensionName } from '../settings/defaults.js';
import { getAppContext, getCurrentChatMetadata } from '../host/appContext.js';
import { streamingRuntimeState } from '../host/streamingState.js';
import { logger } from '../log.js';
import { isAssistantMessage, getLatestTrackableDiffIndices } from '../diff/tracking.js';
import { refreshDiffViewer } from '../diff/state.js';
import { ensureMessageDiffButton, injectDiffButtons } from '../diff/view.js';
import { getMessageDomNode } from '../dom/message.js';
import { clearMessageDisplayText, commitCurrentMessageText, getMessageDiffBranchKey, syncCurrentSwipeExtra } from './messageBranch.js';
import {
    getMessageDiffMeta,
    isMessageDiffReverted,
    migrateChatDiffMetadata,
    restoreMessageDiffResult,
    setMessageDiffReverted,
    writeMessageDiffAiStage,
    writeMessageDiffProgram,
} from '../diff/messageMeta.js';
import { maintainDiffRetention } from '../diff/retention.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import {
    applyScopedReplacements,
    buildProcessors,
    ensurePinyinObfuscatorLoaded,
    rulesNeedPinyinObfuscator,
} from '../rules/engine.js';
import { getRegisteredPinyinObfuscator } from '../governance/obfuscateConfig.js';
import { markRulesDataDirty } from '../rules/state.js';
import { queueIncrementalChatSave } from './persistence.js';
import { markLatestMessageShujukuRewritePending } from '../shujuku/realtime.js';
import { recordAiRewriteDebug } from '../aiRewrite/debug.js';
import { refreshMessageDisplay } from './display.js';
import { normalizeScopedCjkPunctuation } from '../governance/cjkPunctuation.js';
import { getFloorPinState } from '../governance/floorPins.js';

let pendingMaintenanceRafId = 0;
let pendingMaintenanceToken = 0;

export function cancelPendingChatMaintenanceDom() {
    pendingMaintenanceToken += 1;
    if (pendingMaintenanceRafId && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(pendingMaintenanceRafId);
    }
    pendingMaintenanceRafId = 0;
}

/**
 * 从事件负载中解析消息索引。
 * @param {number|object} payload 事件载荷或直接索引。
 * @returns {number} 解析出的索引，失败返回 -1。
 */
export function getMessageIndexFromEvent(payload) {
    const direct = typeof payload === 'number'
        ? payload
        : (typeof payload === 'string' && payload.trim() !== '' ? Number(payload) : NaN);
    if (Number.isInteger(direct)) return direct;
    if (!payload || typeof payload !== 'object') return -1;
    const candidates = [payload.messageId, payload.message_id, payload.mesid, payload.index, payload.id];
    for (const value of candidates) {
        const n = Number(value);
        if (Number.isInteger(n) && n >= 0) return n;
    }
    return -1;
}

/**
 * 获取当前聊天中的最后一条消息索引。
 * @returns {number} 最新消息索引，不存在则为 -1。
 */
export function getLatestMessageIndex() {
    const { chat } = getAppContext();
    return Array.isArray(chat) && chat.length > 0 ? chat.length - 1 : -1;
}

/**
 * 解析“可追踪非 user 消息”的最新索引。
 * @param {number|object} payload 事件载荷或消息索引。
 * @returns {number} 可追踪消息索引，失败返回 -1。
 */
export function resolveLatestTrackableMessageIndex(payload) {
    const { chat } = getAppContext();
    if (!Array.isArray(chat)) return -1;

    const explicit = getMessageIndexFromEvent(payload);

    if (explicit >= 0 && explicit < chat.length) {
        if (isAssistantMessage(chat[explicit])) return explicit;

        for (let i = explicit + 1; i < chat.length; i++) {
            if (isAssistantMessage(chat[i])) return i;
        }
    }

    for (let i = chat.length - 1; i >= 0; i--) {
        if (isAssistantMessage(chat[i])) return i;
    }

    return -1;
}

export function syncMessageDiffMetadata(msg, sourceMes, cleanedMes) {
    const normalizedCleanedMes = typeof cleanedMes === 'string' ? cleanedMes : '';
    const branchKey = getMessageDiffBranchKey(msg);
    const metadataChanged = writeMessageDiffProgram(msg, branchKey, sourceMes, normalizedCleanedMes);
    return { metadataChanged };
}

/**
 * 清理指定索引消息，记录阶段并刷新已打开的差异视图。
 * @param {number} index 消息索引。
 * @param {object} [options={}]
 * @returns {boolean} 是否发生数据变更。
 */
export function cleanseMessageDataAtIndex(index, options = {}) {
    const { chat } = getAppContext();
    if (!Array.isArray(chat) || index < 0 || index >= chat.length) return false;
    const msg = chat[index];
    if (!msg || typeof msg.mes !== 'string') return false;
    if (!isAssistantMessage(msg)) return false;
    if (options.explicitRecleanse !== true && (getMessageDiffMeta(msg) || isMessageDiffReverted(msg))) {
        refreshDiffViewer(index);
        return false;
    }

    const currentMes = typeof msg.mes === 'string' ? msg.mes : '';
    const sourceMes = typeof options.diffSourceMes === 'string' ? options.diffSourceMes : currentMes;

    let changed = false;
    let changedTargets = 0;
    let changedSwipeCount = 0;
    let activeTextChanged = false;

    const { extension_settings } = getAppContext();
    const settings = extension_settings?.[extensionName] || {};
    const branchKey = getMessageDiffBranchKey(msg);
    const floorPins = getFloorPinState(msg, branchKey);
    const hasCustomPins = floorPins.ignored.size > 0
        || Object.keys(floorPins.swapOffsets).length > 0
        || Object.keys(floorPins.manualEdits).length > 0;
    const needsFinalPunctuationPass = settings.punctuationGovernanceEnabled === true
        || settings.cjkPunctuationNormalizeEnabled === true;

    const streamingFrame = options.explicitRecleanse !== true
        && !needsFinalPunctuationPass
        && !hasCustomPins
        && options.streamingFrame?.originalText === sourceMes
        ? options.streamingFrame
        : null;
    // The final streamed Program is already a completed stage, including an unchanged result.
    const cleanedText = streamingFrame
        ? streamingFrame.programText
        : applyScopedReplacements(sourceMes, {
            channel: 'display',
            hashSeed: `floor-${index}:${branchKey || 'main'}`,
            floorPins,
        });

    if (typeof msg.mes === 'string') {
        const currentSwipeIndex = Array.isArray(msg.swipes) ? Number(msg.swipe_id) : -1;
        const currentSwipe = Array.isArray(msg.swipes) && Number.isInteger(currentSwipeIndex) && currentSwipeIndex >= 0
            ? msg.swipes[currentSwipeIndex]
            : null;
        const currentSwipeText = typeof currentSwipe === 'string' ? currentSwipe : currentSwipe?.mes;
        const textCommit = commitCurrentMessageText(msg, cleanedText, branchKey);
        if (!textCommit.ok) return false;
        changed = textCommit.changed;
        if (textCommit.changed) {
            changedTargets++;
            activeTextChanged = true;
            if (textCommit.swipeIndex >= 0 && currentSwipeText !== cleanedText) {
                changedTargets++;
                changedSwipeCount++;
            }
        }
    }

    const diffBaselineMes = settings.cjkPunctuationNormalizeEnabled === true
        ? normalizeScopedCjkPunctuation(sourceMes, settings).text
        : sourceMes;
    const { metadataChanged } = syncMessageDiffMetadata(msg, diffBaselineMes, msg.mes);
    maintainDiffRetention();
    if (metadataChanged) changed = true;
    refreshDiffViewer(index);

    if (changed) markHostChatDirtyFromIndex(index);
    markLatestMessageShujukuRewritePending(index);
    if (changedTargets > 0) {
        const details = {
            source: options.explicitRecleanse === true ? 'manual-recleanse' : 'message-cleanse',
            messageId: index,
            changedTargets,
            changedSwipeCount,
        };
        if (activeTextChanged) {
            details.beforeLength = currentMes.length;
            details.afterLength = typeof msg.mes === 'string' ? msg.mes.length : 0;
        }
        recordAiRewriteDebug('program-commit', details);
    }
    return changed;
}

/**
 * Re-evaluates a single tracked assistant floor from its preserved baseline (or initializes its baseline
 * when opening an existing chat), honoring revert protection, AI polish stages, and per-hit floor pins.
 * @param {number} index
 * @param {{ forceRecompute?: boolean, refreshDom?: boolean, allowClobberManual?: boolean, saveChat?: boolean }} [options={}]
 * @returns {boolean}
 */
export function reconcileFloorAtIndex(index, options = {}) {
    const {
        establishBaseline = false,
        forceRecompute = false,
        refreshDom = true,
        skipDiffButtonProject = false,
        allowClobberManual = false,
        saveChat = false,
    } = options;
    const { chat, extension_settings } = getAppContext();
    if (!Array.isArray(chat) || !Number.isInteger(index) || index < 0 || index >= chat.length) return false;
    const msg = chat[index];
    if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return false;
    if (isMessageDiffReverted(msg)) {
        if (refreshDom) {
            if (!skipDiffButtonProject) {
                const node = getMessageDomNode(index);
                if (node) ensureMessageDiffButton(index, node);
            }
            refreshDiffViewer(index);
        }
        return false;
    }

    const settings = extension_settings?.[extensionName] || {};
    const branchKey = getMessageDiffBranchKey(msg);
    const meta = getMessageDiffMeta(msg, branchKey);
    const beforeDisplayText = msg?.extra?.display_text ?? msg?.mes;
    const shouldEstablishBaseline = establishBaseline === true || forceRecompute === true;

    if (!meta) {
        if (!shouldEstablishBaseline) {
            if (refreshDom && !skipDiffButtonProject) {
                const node = getMessageDomNode(index);
                if (node) ensureMessageDiffButton(index, node);
            }
            return false;
        }
        const dataChanged = cleanseMessageDataAtIndex(index, {
            diffSourceMes: msg.mes,
            explicitRecleanse: false,
        });
        const displayChanged = beforeDisplayText !== (msg?.extra?.display_text ?? msg?.mes);
        if (refreshDom) {
            if (displayChanged) refreshMessageDisplay(index, { emitRenderedEvent: 'auto' });
            if (!skipDiffButtonProject) {
                const node = getMessageDomNode(index);
                if (node) ensureMessageDiffButton(index, node);
            }
        }
        if (saveChat && dataChanged) queueIncrementalChatSave();
        return dataChanged;
    }

    if (!forceRecompute) {
        if (refreshDom && !skipDiffButtonProject) {
            const node = getMessageDomNode(index);
            if (node) ensureMessageDiffButton(index, node);
        }
        return false;
    }

    // Do not silently clobber a floor that the user manually edited directly in SillyTavern's message editor.
    if (!allowClobberManual && msg.mes !== meta.programMes) {
        if (refreshDom) {
            if (!skipDiffButtonProject) {
                const node = getMessageDomNode(index);
                if (node) ensureMessageDiffButton(index, node);
            }
            refreshDiffViewer(index);
        }
        return false;
    }

    const baseSource = meta.aiMes !== null ? meta.aiMes : meta.originalMes;
    const floorPins = getFloorPinState(msg, branchKey);
    const cleanedText = applyScopedReplacements(baseSource, {
        channel: 'display',
        hashSeed: `floor-${index}:${branchKey || 'main'}`,
        floorPins,
    });

    const commitRes = commitCurrentMessageText(msg, cleanedText, branchKey);
    if (!commitRes.ok) return false;

    const diffBaselineMes = settings.cjkPunctuationNormalizeEnabled === true
        ? normalizeScopedCjkPunctuation(meta.originalMes, settings).text
        : meta.originalMes;
    const metaChanged = meta.aiMes !== null
        ? writeMessageDiffAiStage(msg, branchKey, diffBaselineMes, meta.aiMes, msg.mes, meta.aiUnchanged || [])
        : writeMessageDiffProgram(msg, branchKey, diffBaselineMes, msg.mes);

    let inactiveSwipesChanged = false;
    if (Array.isArray(msg.swipes) && msg.swipes.length > 1) {
        for (let sIdx = 0; sIdx < msg.swipes.length; sIdx++) {
            const sBranchKey = `swipe:${sIdx}`;
            if (sBranchKey === branchKey) continue;
            const sMeta = getMessageDiffMeta(msg, sBranchKey);
            if (!sMeta || sMeta.reverted === true) continue;
            const swipeEntry = msg.swipes[sIdx];
            const currentSwipeText = typeof swipeEntry === 'string' ? swipeEntry : swipeEntry?.mes;
            if (typeof currentSwipeText !== 'string') continue;
            if (!allowClobberManual && currentSwipeText !== sMeta.programMes) continue;

            const sBase = sMeta.aiMes !== null ? sMeta.aiMes : sMeta.originalMes;
            const sPins = getFloorPinState(msg, sBranchKey);
            const sCleaned = applyScopedReplacements(sBase, {
                channel: 'display',
                hashSeed: `floor-${index}:${sBranchKey}`,
                floorPins: sPins,
            });
            if (typeof swipeEntry === 'string') {
                if (msg.swipes[sIdx] !== sCleaned) {
                    msg.swipes[sIdx] = sCleaned;
                    inactiveSwipesChanged = true;
                }
            } else if (swipeEntry && typeof swipeEntry === 'object') {
                if (swipeEntry.mes !== sCleaned) {
                    swipeEntry.mes = sCleaned;
                    inactiveSwipesChanged = true;
                }
            }
            const sExtra = msg.swipe_info?.[sIdx]?.extra;
            if (sExtra && typeof sExtra === 'object' && Object.prototype.hasOwnProperty.call(sExtra, 'display_text')) {
                delete sExtra.display_text;
            }
            const sDiffBase = settings.cjkPunctuationNormalizeEnabled === true
                ? normalizeScopedCjkPunctuation(sMeta.originalMes, settings).text
                : sMeta.originalMes;
            const sMetaChanged = sMeta.aiMes !== null
                ? writeMessageDiffAiStage(msg, sBranchKey, sDiffBase, sMeta.aiMes, sCleaned, sMeta.aiUnchanged || [])
                : writeMessageDiffProgram(msg, sBranchKey, sDiffBase, sCleaned);
            if (sMetaChanged) inactiveSwipesChanged = true;
        }
    }

    const changed = commitRes.changed || metaChanged || inactiveSwipesChanged;
    if (changed) {
        markHostChatDirtyFromIndex(index);
    }
    const displayChanged = beforeDisplayText !== (msg?.extra?.display_text ?? msg?.mes);
    if (refreshDom) {
        if (displayChanged) refreshMessageDisplay(index, { emitRenderedEvent: 'auto' });
        if (!skipDiffButtonProject) {
            const node = getMessageDomNode(index);
            if (node) ensureMessageDiffButton(index, node);
        }
    }
    refreshDiffViewer(index);
    if (saveChat && changed) queueIncrementalChatSave();
    return changed;
}

/**
 * Reconciles all tracked assistant floors in the current chat window against active rules & pins.
 * @param {{ establishBaseline?: boolean, forceRecompute?: boolean, refreshDom?: boolean }} [options={}]
 * @returns {number} Number of floors whose text or metadata changed.
 */
export function reconcileTrackedChatFloors(options = {}) {
    if (streamingRuntimeState.isStreamingGeneration === true) return 0;
    const {
        establishBaseline = false,
        forceRecompute = false,
        refreshDom = true,
    } = options;
    if (refreshDom || forceRecompute || establishBaseline) {
        cancelPendingChatMaintenanceDom();
    }
    const { extension_settings } = getAppContext();
    const currentRules = extension_settings?.[extensionName]?.rules;
    if (forceRecompute && rulesNeedPinyinObfuscator(currentRules) && !getRegisteredPinyinObfuscator()) {
        void ensurePinyinObfuscatorLoaded().then((loadedFn) => {
            if (typeof loadedFn === 'function') {
                reconcileTrackedChatFloors({ establishBaseline, forceRecompute: true, refreshDom });
            }
        });
    }
    if (forceRecompute) markRulesDataDirty();
    buildProcessors();
    const indices = getLatestTrackableDiffIndices();
    let changedFloors = 0;

    for (const index of indices) {
        if (reconcileFloorAtIndex(index, {
            establishBaseline,
            forceRecompute,
            refreshDom,
            skipDiffButtonProject: refreshDom,
            saveChat: false,
        })) {
            changedFloors += 1;
        }
    }

    maintainDiffRetention();
    if (refreshDom) injectDiffButtons();
    if (changedFloors > 0) {
        queueIncrementalChatSave();
    }
    return changedFloors;
}

/**
 * Toggles whole-floor revert protection ("撤回本楼 / 恢复净化") at a given floor index without modal dependency.
 * @param {number} index
 * @returns {boolean}
 */
export function toggleFloorRevertAtIndex(index) {
    const { chat } = getAppContext();
    if (!Array.isArray(chat) || !Number.isInteger(index) || index < 0 || index >= chat.length) return false;
    const msg = chat[index];
    if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return false;

    const branchKey = getMessageDiffBranchKey(msg);
    if (isMessageDiffReverted(msg)) {
        if (restoreMessageDiffResult(msg)) {
            markHostChatDirtyFromIndex(index);
        } else {
            // Reverted floor whose retained result was edited or missing: recleanse fresh from current text
            cleanseMessageDataAtIndex(index, { diffSourceMes: msg.mes, explicitRecleanse: true });
        }
    } else {
        const diffMeta = getMessageDiffMeta(msg, branchKey);
        if (!diffMeta) return false;
        const currentText = msg.mes;
        const commitResult = commitCurrentMessageText(msg, diffMeta.originalMes, branchKey);
        if (!commitResult.ok) return false;
        clearMessageDisplayText(msg);
        syncCurrentSwipeExtra(msg);
        writeMessageDiffAiStage(msg, branchKey, diffMeta.originalMes, diffMeta.aiMes, currentText, diffMeta.aiUnchanged || []);
        setMessageDiffReverted(msg, true, branchKey);
        markHostChatDirtyFromIndex(index);
    }

    refreshMessageDisplay(index, { allowReloadFallback: true, emitRenderedEvent: 'auto' });
    injectDiffButtons([index]);
    refreshDiffViewer(index);
    queueIncrementalChatSave();
    return true;
}

/**
 * 执行增量净化：处理单条消息并刷新对应 DOM。
 * @param {number|object} payload 事件载荷或消息索引。
 * @param {{visualOnly?: boolean, skipPurifyDom?: boolean, diffSourceMes?: string, streamingFrame?: {originalText:string, programText:string}}} [options={}] 控制选项。
 * @returns {{index:number, messageRef:object, beforeText:string, afterText:string, dataChanged:boolean, messageTextChanged:boolean, displayedContentChanged:boolean}|undefined}
 */
export function performIncrementalCleanse(payload, options = {}) {
    logger.debug(`[performIncrementalCleanse] payload=${JSON.stringify(payload)}, options=${JSON.stringify(options)}`);
    const { chat } = getAppContext();
    if (!options.skipPurifyDom) buildProcessors();
    const index = getMessageIndexFromEvent(payload);
    if (index < 0) return;

    const msg = Array.isArray(chat) ? chat[index] : null;
    const assistant = isAssistantMessage(msg);
    if (!assistant) return;
    const beforeText = typeof msg.mes === 'string' ? msg.mes : '';
    const beforeDisplayText = msg?.extra?.display_text ?? msg?.mes;
    if (getMessageDiffMeta(msg) || isMessageDiffReverted(msg)) {
        refreshDiffViewer(index);
        injectDiffButtons([index]);
        return {
            index, messageRef: msg, beforeText, afterText: beforeText,
            dataChanged: false, messageTextChanged: false, displayedContentChanged: false,
        };
    }

    const dataChanged = options.visualOnly ? false : cleanseMessageDataAtIndex(index, {
        diffSourceMes: options.diffSourceMes,
        streamingFrame: options.streamingFrame,
    });
    const afterCleanseText = typeof msg.mes === 'string' ? msg.mes : '';
    const displayedContentChanged = beforeDisplayText !== (msg?.extra?.display_text ?? msg?.mes);
    const messageNode = getMessageDomNode(index);
    if (messageNode) {
        ensureMessageDiffButton(index, messageNode);
    }

    if (displayedContentChanged) {
        refreshMessageDisplay(index, {
            emitRenderedEvent: options.emitRenderedEvent !== undefined ? options.emitRenderedEvent : 'auto',
        });
    }
    if (dataChanged) {
        queueIncrementalChatSave();
    }
    return {
        index,
        messageRef: msg,
        beforeText,
        afterText: afterCleanseText,
        dataChanged,
        messageTextChanged: beforeText !== afterCleanseText,
        displayedContentChanged,
    };
}

/**
 * 迁移当前聊天的旧差异元数据，并按 D2 策略默认以只读方式分帧挂载可追踪历史楼层角标与透视按钮（不主动篡改未建基线的旧消息或触发存盘）。
 * @param {{ establishBaseline?: boolean, syncDom?: boolean }} [options={}]
 * @returns {void}
 */
export function performGlobalChatMaintenance(options = {}) {
    logger.info('[performGlobalChatMaintenance] 当前聊天维护开始');
    cancelPendingChatMaintenanceDom();
    const establishBaseline = options.establishBaseline === true;
    markRulesDataDirty();
    const { chat } = getAppContext();
    if (migrateChatDiffMetadata(chat, getCurrentChatMetadata())) {
        markHostChatDirtyFromIndex(0);
        queueIncrementalChatSave();
    }

    if (establishBaseline || options.syncDom === true || typeof globalThis.requestAnimationFrame !== 'function') {
        reconcileTrackedChatFloors({ establishBaseline, forceRecompute: false, refreshDom: true });
        return;
    }

    if (streamingRuntimeState.isStreamingGeneration === true) return;
    buildProcessors();
    maintainDiffRetention();
    const indices = getLatestTrackableDiffIndices();
    if (indices.length === 0) {
        injectDiffButtons();
        return;
    }

    // Immediate projection for the 2 newest visible floors at the bottom of the chat; older floors chunked across frames.
    const immediateIndices = indices.slice(-2);
    const deferredQueue = indices.slice(0, -2);
    injectDiffButtons(immediateIndices);

    if (deferredQueue.length === 0) return;

    const token = ++pendingMaintenanceToken;
    const step = () => {
        if (token !== pendingMaintenanceToken) return;
        pendingMaintenanceRafId = 0;
        if (streamingRuntimeState.isStreamingGeneration === true) return;
        const batch = deferredQueue.splice(Math.max(0, deferredQueue.length - 2), 2);
        if (batch.length > 0) {
            injectDiffButtons(batch);
        }
        if (deferredQueue.length > 0 && token === pendingMaintenanceToken) {
            pendingMaintenanceRafId = globalThis.requestAnimationFrame(step);
        }
    };
    pendingMaintenanceRafId = globalThis.requestAnimationFrame(step);
}
