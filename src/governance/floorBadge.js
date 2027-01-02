// Per-floor interactive collapsible purification detail drawer (#N 楼净化明细).
// Mounts outside .mes_text (inside .mes_block) so host Markdown re-renders and message edits stay untouched.
// Supports per-hit: ↻ 换词 (candidate rotation), 手改 (inline custom edit), 放行/恢复 (ignore/restore),
// plus whole-floor: AI 润色本楼, 对照透视, and 撤回本楼/恢复净化.

import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { getCurrentChatIdentity } from '../host/context.js';
import { getMessageDomNode, isTrackableMessageDomNode, resolveMessageIndexFromDomNode } from '../dom/message.js';
import { isAssistantMessage, getLatestTrackableDiffIndices } from '../diff/tracking.js';
import { getMessageDiffMeta, isMessageDiffReverted } from '../diff/messageMeta.js';
import { escapeHtml } from '../diff/compare.js';
import { refreshDiffViewer } from '../diff/state.js';
import { queueIncrementalChatSave } from '../chat/persistence.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import { reconcileFloorAtIndex, toggleFloorRevertAtIndex } from '../chat/cleanse.js';
import { getMessageDiffBranchKey, getMessageSwipeIndex } from '../chat/messageBranch.js';
import { requestManualAiRewriteForMessage, terminateAiRewriteForFloor } from '../aiRewrite/index.js';
import { getFloorAiRewriteStatus } from '../aiRewrite/state.js';
import { inspectScopedFloorGovernance } from '../rules/engine.js';
import { getOperatorDisplayLabel } from '../rules/model.js';
import { programRuntimeState } from '../rules/state.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { scanGovernanceRadar } from './radar.js';
import { resolveCrossFloorConfig, scanCrossFloorRepeats } from './crossFloorRadar.js';
import { fnv1a32 } from './hash.js';
import {
    addFloorIgnoredFingerprint,
    buildRadarHitFingerprint,
    clearFloorPins,
    getFloorPinState,
    incrementFloorHitSwapOffset,
    setFloorHitManualEdit,
    toggleFloorIgnoredFingerprint,
} from './floorPins.js';

/**
 * Computes a unified per-floor governance & purification detail report for the #N 楼 drawer and Diff modal.
 * @param {Array<object>} chat
 * @param {number} index
 * @param {object} [settings={}]
 * @returns {object}
 */
export function computeFloorDiagnosticSummary(chat, index, settings = {}) {
    const empty = {
        shouldRender: false,
        branchKey: 'main',
        swipeIndex: -1,
        swipeCount: 0,
        hasDiffChange: false,
        hasAiChange: false,
        aiStatus: 'idle',
        aiStyleMode: '',
        aiProgressText: '',
        aiErrorMessage: '',
        isReverted: false,
        ruleHits: [],
        activeRuleHitCount: 0,
        ignoredRuleHitCount: 0,
        punctStats: null,
        radarItems: [],
        crossFloorItems: [],
        ignoredCount: 0,
        pinMutationCount: 0,
        totalAlertCount: 0,
    };
    if (!Array.isArray(chat) || !Number.isInteger(index) || index < 0 || index >= chat.length) {
        return empty;
    }
    const msg = chat[index];
    if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return empty;

    const branchKey = getMessageDiffBranchKey(msg) || 'main';
    const swipeIndex = getMessageSwipeIndex(msg);
    const swipeCount = Array.isArray(msg?.swipes) ? msg.swipes.length : 0;
    const meta = getMessageDiffMeta(msg, branchKey);
    const isReverted = isMessageDiffReverted(msg);
    const hasAiChange = Boolean(meta && meta.aiMes !== null && meta.aiMes !== meta.originalMes);
    const hasDiffChange = Boolean(meta && (meta.programMes !== meta.originalMes || hasAiChange));
    const floorPins = getFloorPinState(msg, branchKey);
    const ignored = floorPins.ignored;

    const useZhVariantCompat = settings?.zhVariantCompatEnabled === true && isZhDictionaryReady(settings);
    const zhVariantOptions = getZhVariantCompatOptions(settings);
    const scanOptions = {
        useZhVariantCompat,
        zhVariantOptions,
    };

    const baselineForInspection = meta
        ? (meta.aiMes !== null ? meta.aiMes : meta.originalMes)
        : msg.mes;
    const inspected = (!isReverted && Boolean(meta))
        ? inspectScopedFloorGovernance(baselineForInspection, settings, {
            channel: 'display',
            hashSeed: `floor-${index}:${branchKey}`,
            floorPins,
            useZhVariantCompat,
            zhVariantOptions,
        })
        : { hits: [], punctStats: null };

    const ruleHits = Array.isArray(inspected.hits) ? inspected.hits : [];
    const isHitIgnored = (h) => Boolean(h?.isIgnored || h?.ignored);
    const activeRuleHitCount = ruleHits.filter((h) => !isHitIgnored(h)).length;
    const ignoredRuleHitCount = ruleHits.filter((h) => isHitIgnored(h)).length;
    const punctFixedCount = Number(inspected.punctStats?.totalFixed) || 0;

    const rawRadar = scanGovernanceRadar(msg.mes, settings, {
        ...scanOptions,
        maxItems: 24,
    });
    const radarItems = (rawRadar?.items || [])
        .map((item) => ({
            ...item,
            fingerprint: buildRadarHitFingerprint(item),
        }))
        .filter((item) => !ignored.has(item.fingerprint));

    const crossCfg = resolveCrossFloorConfig(settings);
    const crossFloorReport = settings?.crossFloorRadarEnabled !== false && crossCfg.showInFloorBadge
        ? scanCrossFloorRepeats(chat, index, settings, {
            ...scanOptions,
            ignoredFingerprints: ignored,
        })
        : { items: [] };
    const crossFloorItems = Array.isArray(crossFloorReport?.items) ? crossFloorReport.items : [];

    const aiStatusEntry = getFloorAiRewriteStatus(getCurrentChatIdentity(), index, branchKey);
    let aiStatus = 'idle';
    if (aiStatusEntry?.status === 'running') {
        aiStatus = 'running';
    } else if (aiStatusEntry?.status === 'failed') {
        aiStatus = 'failed';
    } else if (aiStatusEntry?.status === 'done' || hasAiChange) {
        aiStatus = 'done';
    }
    const aiStyleMode = aiStatusEntry?.styleMode || '';
    const aiProgressText = aiStatus === 'running' ? String(aiStatusEntry?.progressText || '') : '';
    const aiErrorMessage = aiStatus === 'failed' ? String(aiStatusEntry?.errorMessage || '') : '';

    const totalAlertCount = radarItems.length + crossFloorItems.length;
    const ignoredCount = ignored.size;
    const pinMutationCount = ignored.size
        + Object.keys(floorPins.swapOffsets || {}).length
        + Object.keys(floorPins.manualEdits || {}).length;
    const shouldRender = isReverted
        || hasDiffChange
        || activeRuleHitCount > 0
        || punctFixedCount > 0
        || totalAlertCount > 0
        || pinMutationCount > 0
        || aiStatus === 'running'
        || aiStatus === 'failed';

    return {
        shouldRender,
        branchKey,
        swipeIndex,
        swipeCount,
        hasDiffChange,
        hasAiChange,
        aiStatus,
        aiStyleMode,
        aiProgressText,
        aiErrorMessage,
        isReverted,
        ruleHits,
        activeRuleHitCount,
        ignoredRuleHitCount,
        punctStats: inspected.punctStats,
        radarItems,
        crossFloorItems,
        ignoredCount,
        pinMutationCount,
        totalAlertCount,
    };
}

function isHitIgnoredFlag(hit) {
    return Boolean(hit?.isIgnored || hit?.ignored);
}

function formatHitAfterText(hit) {
    if (isHitIgnoredFlag(hit)) return '已放行';
    const after = String(hit.replacementText ?? '');
    if (!after) {
        return hit.operator === 'clause_surgery' ? '整句切除' : '已删除';
    }
    return after;
}

function formatHitMetaCaption(opLabel, ruleCaption) {
    const cleanOp = String(opLabel || '').trim();
    const cleanRule = String(ruleCaption || '').trim();
    if (!cleanOp) return cleanRule || '净化规则';
    if (!cleanRule) return cleanOp;
    const opPrefix = cleanOp.slice(0, 4);
    if (cleanRule.startsWith(cleanOp) || (opPrefix.length >= 2 && cleanRule.startsWith(opPrefix))) {
        return cleanRule;
    }
    return `${cleanOp} · ${cleanRule}`;
}

function buildSentencePreviewHtml(hit, ignored) {
    const sc = hit?.sentenceContext;
    if (!sc || !sc.beforeMatch) return '';
    const beforeHtml = `${escapeHtml(sc.beforePrefix || '')}<del class="blai-floor-sentence-del">${escapeHtml(sc.beforeMatch)}</del>${escapeHtml(sc.beforeSuffix || '')}`;
    let afterHtml = '';
    if (ignored) {
        afterHtml = `${escapeHtml(sc.beforePrefix || '')}<span class="blai-floor-sentence-kept">${escapeHtml(sc.beforeMatch)}</span>${escapeHtml(sc.beforeSuffix || '')}`;
    } else if (sc.afterReplacement) {
        afterHtml = `${escapeHtml(sc.afterPrefix || '')}<ins class="blai-floor-sentence-ins">${escapeHtml(sc.afterReplacement)}</ins>${escapeHtml(sc.afterSuffix || '')}`;
    } else {
        const joined = `${sc.afterPrefix || ''}${sc.afterSuffix || ''}`.trim();
        afterHtml = joined
            ? `${escapeHtml(sc.afterPrefix || '')}${escapeHtml(sc.afterSuffix || '')}`
            : '<span class="blai-floor-sentence-empty">（该整句已切除）</span>';
    }
    return `
        <div class="blai-floor-sentence-box" hidden>
            <div class="blai-floor-sentence-line is-before">
                <span class="blai-floor-sentence-tag">改前</span>
                <span class="blai-floor-sentence-text">${beforeHtml}</span>
            </div>
            <div class="blai-floor-sentence-line is-after">
                <span class="blai-floor-sentence-tag">改后</span>
                <span class="blai-floor-sentence-text">${afterHtml}</span>
            </div>
        </div>
    `;
}

function renderRuleHitRow(index, hit) {
    const ignored = isHitIgnoredFlag(hit);
    const isManual = Boolean(hit.isManual || hit.manualText !== undefined);
    const opLabel = getOperatorDisplayLabel(hit.operator || 'hash_pool');
    const metaCaption = formatHitMetaCaption(opLabel, hit.ruleName || '净化规则');
    const beforeDisplay = escapeHtml(hit.matchedText || '');
    const afterRaw = String(hit.replacementText ?? '');
    const afterDisplay = escapeHtml(formatHitAfterText(hit));
    const isDeleted = !ignored && !afterRaw;
    const fp = escapeHtml(hit.fingerprint || '');
    const canJumpRule = Number.isInteger(hit.ruleIndex) && hit.ruleIndex >= 0
        && Number.isInteger(hit.subRuleIndex) && hit.subRuleIndex >= 0;
    const hasMultipleCandidates = Boolean(
        hit.canSwap
        || (Array.isArray(hit.poolCandidates) && hit.poolCandidates.filter((item) => item !== undefined).length > 1)
        || Number(hit.candidateCount) > 1,
    );
    const canSwap = !ignored && hasMultipleCandidates && hit.operator !== 'clause_surgery' && hit.operator !== 'word_delete';
    const sentencePreviewHtml = buildSentencePreviewHtml(hit, ignored);

    const metaHtml = canJumpRule
        ? `<button type="button" class="blai-floor-hit-meta blai-floor-jump-rule" data-rule-index="${hit.ruleIndex}" data-subrule-index="${hit.subRuleIndex}" title="点击直接编辑该条规则">${escapeHtml(metaCaption)}${isManual ? ' · 手改' : ''}</button>`
        : `<span class="blai-floor-hit-meta">${escapeHtml(metaCaption)}${isManual ? ' · 手改' : ''}</span>`;

    const swapBtn = canSwap
        ? `<button type="button" class="blai-floor-hit-btn blai-floor-hit-swap" data-index="${index}" data-fingerprint="${fp}" title="切换下一个候选词">换词</button>`
        : '';
    const sentenceBtn = sentencePreviewHtml
        ? `<button type="button" class="blai-floor-hit-btn blai-floor-hit-sentence" data-index="${index}" data-fingerprint="${fp}" aria-expanded="false" title="查看改前与改后的完整句子">全句</button>`
        : '';
    const editBtn = !ignored
        ? `<button type="button" class="blai-floor-hit-btn blai-floor-hit-edit" data-index="${index}" data-fingerprint="${fp}" data-current="${escapeHtml(afterRaw)}" title="手动修改本处文本">手改</button>`
        : '';
    const toggleIgnoreBtn = ignored
        ? `<button type="button" class="blai-floor-hit-btn blai-floor-hit-toggle-ignore is-restore" data-index="${index}" data-fingerprint="${fp}">恢复</button>`
        : `<button type="button" class="blai-floor-hit-btn blai-floor-hit-toggle-ignore" data-index="${index}" data-fingerprint="${fp}">放行</button>`;

    return `
        <div class="blai-floor-hit-row${ignored ? ' is-ignored' : ''}" data-fingerprint="${fp}">
            <div class="blai-floor-hit-main">
                ${metaHtml}
                <div class="blai-floor-hit-diff">
                    <del class="blai-floor-hit-before">${beforeDisplay}</del>
                    <span class="blai-floor-hit-arrow" aria-hidden="true">→</span>
                    <ins class="blai-floor-hit-after${isDeleted ? ' is-deleted' : ''}">${afterDisplay}</ins>
                </div>
            </div>
            <div class="blai-floor-hit-actions">
                ${swapBtn}
                ${sentenceBtn}
                ${editBtn}
                ${toggleIgnoreBtn}
            </div>
            ${sentencePreviewHtml}
        </div>
    `;
}

function resolveAiPolishUiState(aiStatus, aiStyleMode = '', aiProgressText = '') {
    const isFull = aiStyleMode === 'full_passage';
    const isTargeted = aiStyleMode === 'targeted';
    if (aiStatus === 'running') {
        const runningText = String(aiProgressText || '').trim() || (isFull ? '润色中…' : '改写中…');
        return {
            stateClass: 'is-running',
            stateText: runningText,
            targetedClass: isTargeted ? 'is-running' : '',
            fullClass: isFull ? 'is-running' : '',
            targetedLabel: isTargeted ? runningText : '局部改写',
            fullLabel: isFull ? runningText : '全篇润色',
            disabledAttr: ' disabled',
        };
    }
    if (aiStatus === 'done') {
        return {
            stateClass: 'is-done',
            stateText: isFull ? '已全篇润色' : (isTargeted ? '已局部改写' : '已润色'),
            targetedClass: isTargeted ? 'is-done' : '',
            fullClass: isFull ? 'is-done' : '',
            targetedLabel: '局部改写',
            fullLabel: '全篇润色',
            disabledAttr: '',
        };
    }
    if (aiStatus === 'failed') {
        return {
            stateClass: 'is-failed',
            stateText: isFull ? '润色失败' : (isTargeted ? '改写失败' : '润色失败'),
            targetedClass: isTargeted ? 'is-failed' : '',
            fullClass: isFull ? 'is-failed' : '',
            targetedLabel: '局部改写',
            fullLabel: '全篇润色',
            disabledAttr: '',
        };
    }
    return {
        stateClass: 'is-idle',
        stateText: '未润色',
        targetedClass: '',
        fullClass: '',
        targetedLabel: '局部改写',
        fullLabel: '全篇润色',
        disabledAttr: '',
    };
}

function renderAiPolishButtonsHtml(index, aiUi, isRunning = false) {
    const stopBtn = isRunning
        ? `<button type="button" class="blai-floor-ai-stop" data-index="${index}" title="终止当前 AI 改写">终止</button>`
        : '';
    return `<button type="button" class="blai-floor-ai-polish is-targeted ${aiUi.targetedClass}" data-index="${index}" data-style-mode="targeted" title="仅发送命中句段交副 API 精准局部改写"${aiUi.disabledAttr}>${escapeHtml(aiUi.targetedLabel)}</button>`
        + `<button type="button" class="blai-floor-ai-polish is-full ${aiUi.fullClass}" data-index="${index}" data-style-mode="full_passage" title="发送整篇正文并高亮问题段交副 API 全篇润色"${aiUi.disabledAttr}>${escapeHtml(aiUi.fullLabel)}</button>`
        + stopBtn;
}

function renderBadgeSummaryMarkup(index, summary) {
    const punctFixedCount = Number(summary.punctStats?.totalFixed) || 0;
    const totalPurified = summary.activeRuleHitCount + punctFixedCount;
    const isRunning = summary.aiStatus === 'running';
    const aiUi = resolveAiPolishUiState(summary.aiStatus, summary.aiStyleMode, summary.aiProgressText);
    const tailParts = [];

    if (!summary.isReverted) {
        if (totalPurified > 0 || summary.hasDiffChange) {
            tailParts.push(`<span>净化 ${Math.max(totalPurified, summary.hasDiffChange ? 1 : 0)}</span>`);
        }
        if (summary.totalAlertCount > 0) {
            tailParts.push(`<span>监控 ${summary.totalAlertCount}</span>`);
        }
        if (summary.ignoredRuleHitCount > 0) {
            tailParts.push(`<span>放行 ${summary.ignoredRuleHitCount}</span>`);
        }
    }

    const sepHtml = ' <span class="blai-floor-sep" aria-hidden="true">·</span> ';
    let kickerHtml = '';
    if (summary.isReverted) {
        kickerHtml = `#${index}${sepHtml}<span>已撤回</span>`;
    } else if (isRunning) {
        const inlineStopBtn = `<button type="button" class="blai-floor-ai-stop is-summary" data-index="${index}" title="终止当前 AI 改写">终止</button>`;
        const tailHtml = tailParts.length > 0
            ? `<span class="blai-floor-badge-kicker-tail">${sepHtml}${tailParts.join(sepHtml)}</span>`
            : '';
        kickerHtml = `<span class="blai-floor-badge-kicker-lead">#${index}${sepHtml}<span class="blai-floor-ai-state ${aiUi.stateClass}">${escapeHtml(aiUi.stateText)}</span></span>${inlineStopBtn}${tailHtml}`;
    } else {
        const allParts = [`<span class="blai-floor-ai-state ${aiUi.stateClass}">${escapeHtml(aiUi.stateText)}</span>`, ...tailParts];
        kickerHtml = `#${index}${sepHtml}${allParts.join(sepHtml)}`;
    }

    const summaryDiffBtn = `<button type="button" class="blai-floor-open-diff blai-floor-summary-diff-btn" data-index="${index}" title="直接打开本楼对照透视">透视</button>`;
    return `
        <summary class="blai-floor-badge-summary">
            <span class="blai-floor-badge-kicker${(!summary.isReverted && isRunning) ? ' is-running' : ''}">${kickerHtml}</span>
            ${summaryDiffBtn}
        </summary>
    `;
}

function renderBadgeBodyMarkup(index, summary) {
    const punctFixedCount = Number(summary.punctStats?.totalFixed) || 0;
    const isRunning = summary.aiStatus === 'running';
    const aiUi = resolveAiPolishUiState(summary.aiStatus, summary.aiStyleMode, summary.aiProgressText);
    const revertBtnLabel = summary.isReverted ? '恢复' : '撤回';
    const clearPinsBtn = summary.pinMutationCount > 0
        ? `<button type="button" class="blai-floor-clear-pins" data-index="${index}">重置(${summary.pinMutationCount})</button>`
        : '';
    const aiErrorBannerHtml = summary.aiStatus === 'failed' && summary.aiErrorMessage
        ? `<div class="blai-floor-ai-error">${summary.aiStyleMode === 'targeted' ? '局部改写失败' : '全篇润色失败'}：${escapeHtml(summary.aiErrorMessage)}</div>`
        : '';

    if (summary.isReverted) {
        return `
            <div class="blai-floor-badge-body">
                <div class="blai-floor-badge-toolbar">
                    <button type="button" class="blai-floor-toggle-revert" data-index="${index}">${revertBtnLabel}</button>
                    ${renderAiPolishButtonsHtml(index, aiUi, isRunning)}
                </div>
                ${aiErrorBannerHtml}
                <div class="blai-floor-badge-empty">已恢复原文显示。</div>
            </div>
        `;
    }

    const hitRowsHtml = summary.ruleHits.slice(0, 24).map((hit) => renderRuleHitRow(index, hit)).join('');
    const punctRowHtml = punctFixedCount > 0
        ? `<div class="blai-floor-punct-note">标点收束 ${punctFixedCount} 处</div>`
        : '';

    const hitsSectionHtml = (hitRowsHtml || punctRowHtml)
        ? `<div class="blai-floor-section">
                <div class="blai-floor-section-head">规则处置</div>
                <div class="blai-floor-hit-list">${hitRowsHtml}</div>
                ${punctRowHtml}
           </div>`
        : '';

    const crossRows = summary.crossFloorItems.slice(0, 8).map((item) => {
        const kindTag = item.kind === 'opening-repeat'
            ? '<span class="blai-floor-cross-kind">起手</span>'
            : (item.kind === 'closing-repeat' ? '<span class="blai-floor-cross-kind">收尾</span>' : '');
        const floorRef = Number.isInteger(item.sourceFloorIndex) ? `同 #${item.sourceFloorIndex}` : '';
        const phraseText = escapeHtml(item.matchedText || item.rawPhrase || '');
        return `
            <div class="blai-floor-badge-row">
                <div class="blai-floor-badge-row-main">
                    ${kindTag}
                    <span class="blai-floor-badge-snippet">${phraseText}</span>
                    ${floorRef ? `<span class="blai-floor-cross-floor">${escapeHtml(floorRef)}</span>` : ''}
                </div>
                <button type="button" class="blai-floor-pin-ignore" data-index="${index}" data-fingerprint="${escapeHtml(item.fingerprint)}">放行</button>
            </div>
        `;
    }).join('');

    const crossSectionHtml = crossRows
        ? `<div class="blai-floor-section">
                <div class="blai-floor-section-head is-cross">跨层高频套路</div>
                <div class="blai-floor-badge-list">${crossRows}</div>
           </div>`
        : '';

    const radarRows = summary.radarItems.slice(0, 10).map((item) => {
        const canJump = Number.isInteger(item.ruleIndex) && item.ruleIndex >= 0
            && Number.isInteger(item.subRuleIndex) && item.subRuleIndex >= 0;
        const ruleBtn = canJump
            ? `<button type="button" class="blai-floor-monitor-rule blai-floor-jump-rule" data-rule-index="${item.ruleIndex}" data-subrule-index="${item.subRuleIndex}" title="点击直接编辑该条规则">${escapeHtml(item.ruleName)}</button>`
            : `<strong class="blai-floor-monitor-rule">${escapeHtml(item.ruleName)}</strong>`;
        const channelBadge = item.channel === 'prompt'
            ? '<span class="blai-floor-cross-kind">仅提示词</span>'
            : (item.aiScope === 'full_passage' ? '<span class="blai-floor-cross-kind">仅全篇</span>' : '');
        return `
            <div class="blai-floor-badge-row">
                <div class="blai-floor-badge-row-main">
                    ${channelBadge}
                    ${ruleBtn}
                    <span class="blai-floor-badge-snippet">${escapeHtml(item.matchedText || item.snippet)}</span>
                </div>
                <button type="button" class="blai-floor-pin-ignore" data-index="${index}" data-fingerprint="${escapeHtml(item.fingerprint)}">放行</button>
            </div>
        `;
    }).join('');

    const radarSectionHtml = radarRows
        ? `<div class="blai-floor-section">
                <div class="blai-floor-section-head">智能监控</div>
                <div class="blai-floor-badge-list">${radarRows}</div>
           </div>`
        : '';

    const fallbackEmptyHtml = (!hitsSectionHtml && !crossSectionHtml && !radarSectionHtml && !aiErrorBannerHtml)
        ? '<div class="blai-floor-badge-empty">暂无待处理项。</div>'
        : '';

    return `
        <div class="blai-floor-badge-body">
            <div class="blai-floor-badge-toolbar">
                ${renderAiPolishButtonsHtml(index, aiUi, isRunning)}
                <button type="button" class="blai-floor-toggle-revert" data-index="${index}">${revertBtnLabel}</button>
                ${clearPinsBtn}
            </div>
            ${aiErrorBannerHtml}
            ${hitsSectionHtml}
            ${crossSectionHtml}
            ${radarSectionHtml}
            ${fallbackEmptyHtml}
        </div>
    `;
}

function buildFloorBadgeInputSignature(chat, index, settings = {}) {
    const msg = Array.isArray(chat) ? chat[index] : null;
    if (!msg || typeof msg.mes !== 'string') return '';
    const branchKey = getMessageDiffBranchKey(msg) || 'main';
    const meta = getMessageDiffMeta(msg, branchKey);
    const isReverted = isMessageDiffReverted(msg);
    const aiStatusEntry = getFloorAiRewriteStatus(getCurrentChatIdentity(), index, branchKey);
    const rawPins = msg?.extra?.blai_floor_pins?.[branchKey] || null;
    const pinsSig = rawPins ? JSON.stringify(rawPins) : '';
    const crossCfg = resolveCrossFloorConfig(settings);

    let neighborHash = 0;
    if (settings?.crossFloorRadarEnabled !== false && crossCfg.showInFloorBadge) {
        let count = 0;
        for (let idx = index - 1; idx >= 0 && count < crossCfg.windowSize; idx--) {
            const prev = chat[idx];
            if (!prev || prev.is_user === true || prev.is_system === true) continue;
            if (typeof prev.mes === 'string' && prev.mes) {
                neighborHash = (neighborHash * 31 + fnv1a32(prev.mes)) | 0;
                count += 1;
            }
        }
    }

    const mesHash = fnv1a32(msg.mes).toString(36);
    const origHash = meta?.originalMes ? fnv1a32(meta.originalMes).toString(36) : '';
    const aiHash = meta?.aiMes ? fnv1a32(meta.aiMes).toString(36) : '';
    const progHash = meta?.programMes ? fnv1a32(meta.programMes).toString(36) : '';

    return [
        programRuntimeState.compileVersion,
        Array.isArray(settings?.rules) ? settings.rules.length : 0,
        index,
        branchKey,
        `${msg.mes.length}:${mesHash}`,
        `${origHash}:${aiHash}:${progHash}:${isReverted ? 1 : 0}`,
        pinsSig,
        `${aiStatusEntry?.status || 'idle'}:${aiStatusEntry?.styleMode || ''}:${aiStatusEntry?.progressText || ''}:${aiStatusEntry?.errorMessage || ''}`,
        `${settings?.punctuationGovernanceEnabled !== false ? 1 : 0}:${settings?.cjkPunctuationNormalizeEnabled === true ? 1 : 0}:${settings?.crossFloorRadarEnabled !== false ? 1 : 0}:${settings?.zhVariantCompatEnabled === true ? 1 : 0}`,
        `${crossCfg.windowSize}:${crossCfg.minMotifLen}:${crossCfg.maxMotifs}:${crossCfg.detectOpening ? 1 : 0}:${crossCfg.detectClosing ? 1 : 0}:${crossCfg.detectMotifs ? 1 : 0}:${crossCfg.showInFloorBadge ? 1 : 0}:${neighborHash}`,
    ].join('|');
}

export function materializeFloorBadgeBody(badge) {
    if (!badge || badge.__blaiBodyRendered === true) return false;
    const index = Number(badge.getAttribute?.('data-index'));
    if (!Number.isInteger(index) || index < 0) return false;
    const { chat, extension_settings } = getAppContext();
    const settings = extension_settings?.[extensionName] || {};
    const summary = badge.__blaiSummary || computeFloorDiagnosticSummary(chat, index, settings);
    if (!summary?.shouldRender) return false;

    const bodyHtml = renderBadgeBodyMarkup(index, summary);
    if (typeof badge.querySelector === 'function' && typeof badge.insertAdjacentHTML === 'function') {
        badge.querySelector('.blai-floor-badge-body')?.remove?.();
        badge.insertAdjacentHTML('beforeend', bodyHtml);
    } else {
        badge.innerHTML = renderBadgeSummaryMarkup(index, summary) + bodyHtml;
    }
    badge.__blaiSummary = summary;
    badge.__blaiBodyRendered = true;
    return true;
}

let lazyToggleDocumentRef = null;

function ensureLazyFloorBadgeToggleBound() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    if (lazyToggleDocumentRef === document) return;
    lazyToggleDocumentRef = document;
    document.addEventListener('toggle', (event) => {
        const badge = event?.target;
        if (!badge || !badge.open) return;
        const isFloorBadge = badge.classList?.contains?.('blai-floor-badge')
            || String(badge.className || '').split(/\s+/).includes('blai-floor-badge');
        if (!isFloorBadge) return;
        materializeFloorBadgeBody(badge);
    }, true);
}

/**
 * Projects or removes the collapsible #N 楼净化明细 drawer on a tracked assistant message DOM node.
 * Collapsed floors render only `<summary>` immediately (C1); `.blai-floor-badge-body` renders lazily on expand.
 * @param {number} index
 * @param {Element} messageNode
 */
export function ensureMessageFloorBadge(index, messageNode) {
    if (!messageNode || !Number.isInteger(index) || index < 0) return;
    ensureLazyFloorBadgeToggleBound();
    const { chat, extension_settings } = getAppContext();
    const settings = extension_settings?.[extensionName] || {};
    const existing = messageNode.querySelector('.blai-floor-badge');

    if (settings.showFloorBadge === false
        || !isTrackableMessageDomNode(messageNode)
        || resolveMessageIndexFromDomNode(messageNode) !== index
        || !getLatestTrackableDiffIndices().includes(index)) {
        if (existing) existing.remove();
        return;
    }

    const inputSig = buildFloorBadgeInputSignature(chat, index, settings);
    if (existing && inputSig && existing.__blaiInputSig === inputSig) {
        if (existing.open && existing.__blaiBodyRendered !== true) {
            materializeFloorBadgeBody(existing);
        }
        return;
    }

    const summary = computeFloorDiagnosticSummary(chat, index, settings);
    if (!summary.shouldRender) {
        if (existing) existing.remove();
        return;
    }

    const wasOpen = Boolean(existing ? existing.open : false);
    const badge = existing || document.createElement('details');
    const shouldRenderBodyNow = wasOpen || Boolean(badge.open);
    badge.className = 'blai-floor-badge';
    badge.setAttribute('data-index', String(index));
    badge.setAttribute('data-branch-key', String(summary.branchKey || 'main'));
    badge.__blaiInputSig = inputSig;
    badge.__blaiSummary = summary;

    if (shouldRenderBodyNow) {
        badge.innerHTML = renderBadgeSummaryMarkup(index, summary) + renderBadgeBodyMarkup(index, summary);
        badge.__blaiBodyRendered = true;
        badge.open = true;
    } else {
        badge.innerHTML = renderBadgeSummaryMarkup(index, summary);
        badge.__blaiBodyRendered = false;
    }

    if (!existing) {
        const mesBlock = messageNode.querySelector('.mes_block');
        const mesText = mesBlock?.querySelector('.mes_text');
        if (mesBlock && mesText && mesText.parentNode === mesBlock) {
            mesText.insertAdjacentElement('afterend', badge);
        } else if (mesBlock) {
            mesBlock.appendChild(badge);
        } else {
            messageNode.appendChild(badge);
        }
    }
}

export function cleanupStrayFloorBadges(trackedSet) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('.blai-floor-badge[data-index]').forEach((badge) => {
        const index = Number(badge.getAttribute('data-index'));
        const mesNode = badge.closest('.mes');
        const nodeIndex = resolveMessageIndexFromDomNode(mesNode);
        if (!trackedSet.has(index) || nodeIndex !== index || !isTrackableMessageDomNode(mesNode)) {
            badge.remove();
        }
    });
}

function refreshBadgeAndDiffAtIndex(index) {
    const node = getMessageDomNode(index);
    if (node) ensureMessageFloorBadge(index, node);
    refreshDiffViewer(index);
}

/**
 * Binds delegated click handlers for #N 楼净化明细 actions (↻ 换词, 手改, 放行/恢复, AI 润色本楼, 撤回本楼, 忽略胶囊).
 */
export function bindFloorBadgeEvents() {
    // 1. Radar / Cross-floor monitoring capsule ignore
    $(document)
        .off('click.blai-floor-badge', '.blai-floor-pin-ignore, .blai-diff-radar-ignore')
        .on('click.blai-floor-badge', '.blai-floor-pin-ignore, .blai-diff-radar-ignore', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            const fingerprint = String($(this).attr('data-fingerprint') || '').trim();
            if (!Number.isInteger(index) || index < 0 || !fingerprint) return;
            const { chat } = getAppContext();
            const msg = Array.isArray(chat) ? chat[index] : null;
            if (!msg) return;
            if (addFloorIgnoredFingerprint(msg, fingerprint)) {
                markHostChatDirtyFromIndex(index);
                queueIncrementalChatSave();
            }
            refreshBadgeAndDiffAtIndex(index);
        });

    // 2. Per-hit rule toggle ignore ("放行 / 恢复") -> live re-projection
    $(document)
        .off('click.blai-floor-hit-ignore', '.blai-floor-hit-toggle-ignore')
        .on('click.blai-floor-hit-ignore', '.blai-floor-hit-toggle-ignore', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            const fingerprint = String($(this).attr('data-fingerprint') || '').trim();
            if (!Number.isInteger(index) || index < 0 || !fingerprint) return;
            const { chat } = getAppContext();
            const msg = Array.isArray(chat) ? chat[index] : null;
            if (!msg) return;
            toggleFloorIgnoredFingerprint(msg, fingerprint);
            markHostChatDirtyFromIndex(index);
            reconcileFloorAtIndex(index, { forceRecompute: true, refreshDom: true, allowClobberManual: true, saveChat: true });
            refreshBadgeAndDiffAtIndex(index);
        });

    // 3. Per-hit candidate pool rotation ("↻ 换词") -> live re-projection
    $(document)
        .off('click.blai-floor-hit-swap', '.blai-floor-hit-swap')
        .on('click.blai-floor-hit-swap', '.blai-floor-hit-swap', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            const fingerprint = String($(this).attr('data-fingerprint') || '').trim();
            if (!Number.isInteger(index) || index < 0 || !fingerprint) return;
            const { chat } = getAppContext();
            const msg = Array.isArray(chat) ? chat[index] : null;
            if (!msg) return;
            incrementFloorHitSwapOffset(msg, fingerprint);
            markHostChatDirtyFromIndex(index);
            reconcileFloorAtIndex(index, { forceRecompute: true, refreshDom: true, allowClobberManual: true, saveChat: true });
            refreshBadgeAndDiffAtIndex(index);
        });

    // 3.5 Per-hit full-sentence context toggle ("全句") -> shows full sentence before & after
    $(document)
        .off('click.blai-floor-hit-sentence', '.blai-floor-hit-sentence')
        .on('click.blai-floor-hit-sentence', '.blai-floor-hit-sentence', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const $btn = $(this);
            const $box = $btn.closest('.blai-floor-hit-row').find('.blai-floor-sentence-box').first();
            if (!$box.length) return;
            const boxEl = $box[0];
            const willOpen = Boolean(boxEl.hidden);
            boxEl.hidden = !willOpen;
            $btn.toggleClass('is-active', willOpen);
            $btn.attr('aria-expanded', willOpen ? 'true' : 'false');
        });

    // 4. Per-hit inline manual replacement ("手改") -> zero window.prompt, inline input right inside the row
    $(document)
        .off('click.blai-floor-hit-edit', '.blai-floor-hit-edit')
        .on('click.blai-floor-hit-edit', '.blai-floor-hit-edit', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const $btn = $(this);
            const index = Number($btn.attr('data-index'));
            const fingerprint = String($btn.attr('data-fingerprint') || '').trim();
            const currentVal = String($btn.attr('data-current') ?? '');
            const $row = $btn.closest('.blai-floor-hit-row');
            if (!$row.length) return;
            const $existingEditor = $row.find('.blai-floor-inline-editor');
            if ($existingEditor.length) {
                $existingEditor.remove();
                return;
            }

            const editorHtml = `
                <div class="blai-floor-inline-editor">
                    <input type="text" class="blai-floor-inline-input" value="${escapeHtml(currentVal)}" placeholder="留空表示直接删除此处" />
                    <button type="button" class="blai-floor-hit-btn blai-floor-inline-save" data-index="${index}" data-fingerprint="${escapeHtml(fingerprint)}">保存</button>
                    <button type="button" class="blai-floor-hit-btn blai-floor-inline-cancel">取消</button>
                </div>
            `;
            $row.append(editorHtml);
            const inputEl = $row.find('.blai-floor-inline-input')[0];
            if (inputEl) {
                inputEl.focus();
                inputEl.select?.();
            }
        });

    $(document)
        .off('click.blai-floor-inline-cancel', '.blai-floor-inline-cancel')
        .on('click.blai-floor-inline-cancel', '.blai-floor-inline-cancel', function(e) {
            e.preventDefault();
            e.stopPropagation();
            $(this).closest('.blai-floor-inline-editor').remove();
        });

    $(document)
        .off('click.blai-floor-inline-save', '.blai-floor-inline-save')
        .on('click.blai-floor-inline-save', '.blai-floor-inline-save', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            const fingerprint = String($(this).attr('data-fingerprint') || '').trim();
            const $editor = $(this).closest('.blai-floor-inline-editor');
            const customVal = String($editor.find('.blai-floor-inline-input').val() ?? '');
            if (!Number.isInteger(index) || index < 0 || !fingerprint) return;
            const { chat } = getAppContext();
            const msg = Array.isArray(chat) ? chat[index] : null;
            if (!msg) return;
            setFloorHitManualEdit(msg, fingerprint, customVal);
            markHostChatDirtyFromIndex(index);
            reconcileFloorAtIndex(index, { forceRecompute: true, refreshDom: true, allowClobberManual: true, saveChat: true });
            refreshBadgeAndDiffAtIndex(index);
        });

    $(document)
        .off('keydown.blai-floor-inline-input', '.blai-floor-inline-input')
        .on('keydown.blai-floor-inline-input', '.blai-floor-inline-input', function(e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                $(this).closest('.blai-floor-inline-editor').find('.blai-floor-inline-save').trigger('click');
            } else if (e.key === 'Escape') {
                e.preventDefault();
                $(this).closest('.blai-floor-inline-editor').remove();
            }
        });

    // 5. Clear all floor pins ("重置本楼微调") -> live re-projection
    $(document)
        .off('click.blai-floor-clear', '.blai-floor-clear-pins, .blai-diff-radar-clear')
        .on('click.blai-floor-clear', '.blai-floor-clear-pins, .blai-diff-radar-clear', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            if (!Number.isInteger(index) || index < 0) return;
            const { chat } = getAppContext();
            const msg = Array.isArray(chat) ? chat[index] : null;
            if (!msg) return;
            if (clearFloorPins(msg)) {
                markHostChatDirtyFromIndex(index);
                if (getMessageDiffMeta(msg)) {
                    reconcileFloorAtIndex(index, { forceRecompute: true, refreshDom: true, allowClobberManual: true, saveChat: true });
                } else {
                    queueIncrementalChatSave();
                }
            }
            refreshBadgeAndDiffAtIndex(index);
        });

    // 6. Whole-floor AI Polish ("局部改写" / "全篇润色")
    $(document)
        .off('click.blai-floor-ai-polish', '.blai-floor-ai-polish')
        .on('click.blai-floor-ai-polish', '.blai-floor-ai-polish', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            const styleMode = String($(this).attr('data-style-mode') || '').trim();
            if (!Number.isInteger(index) || index < 0) return;
            const { chat } = getAppContext();
            const msg = Array.isArray(chat) ? chat[index] : null;
            if (!msg) return;
            if (isMessageDiffReverted(msg)) {
                toggleFloorRevertAtIndex(index);
            }
            const overrideMode = styleMode === 'full_passage' || styleMode === 'targeted'
                ? styleMode
                : undefined;
            requestManualAiRewriteForMessage(index, overrideMode ? { rewriteStyleMode: overrideMode } : {});
        });

    // 6.5 Stop active AI rewrite right from the floor monitor bar ("终止")
    $(document)
        .off('click.blai-floor-ai-stop', '.blai-floor-ai-stop')
        .on('click.blai-floor-ai-stop', '.blai-floor-ai-stop', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const $btn = $(this);
            const index = Number($btn.attr('data-index'));
            if (!Number.isInteger(index) || index < 0) return;
            $btn.prop('disabled', true).text('终止中');
            terminateAiRewriteForFloor(index);
            refreshBadgeAndDiffAtIndex(index);
        });

    // 7. Whole-floor Revert / Restore ("撤回本楼 / 恢复净化")
    $(document)
        .off('click.blai-floor-toggle-revert', '.blai-floor-toggle-revert')
        .on('click.blai-floor-toggle-revert', '.blai-floor-toggle-revert', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            if (!Number.isInteger(index) || index < 0) return;
            toggleFloorRevertAtIndex(index);
            refreshBadgeAndDiffAtIndex(index);
        });

    // 8. Open Diff Viewer ("透视")
    $(document)
        .off('click.blai-floor-open-diff', '.blai-floor-open-diff')
        .on('click.blai-floor-open-diff', '.blai-floor-open-diff', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            if (!Number.isInteger(index) || index < 0) return;
            const mesNode = getMessageDomNode(index);
            const trigger = mesNode?.querySelector(`.blai-diff-btn[data-index="${index}"]`);
            if (trigger) {
                trigger.click();
            }
        });

    ensureLazyFloorBadgeToggleBound();

    // 9. Click rule name in floor drawer -> lazily mount shell & jump directly to editing that subrule
    $(document)
        .off('click.blai-floor-jump-rule', '.blai-floor-jump-rule')
        .on('click.blai-floor-jump-rule', '.blai-floor-jump-rule', async function(e) {
            e.preventDefault();
            e.stopPropagation();
            const ruleIndex = Number($(this).attr('data-rule-index'));
            const subRuleIndex = Number($(this).attr('data-subrule-index'));
            const [{ ensurePurifierPanelReady }, { openSubRuleEditorFromFloor }] = await Promise.all([
                import('../events.js'),
                import('../rules/events.js'),
            ]);
            await ensurePurifierPanelReady();
            openSubRuleEditorFromFloor(ruleIndex, subRuleIndex);
        });
}
