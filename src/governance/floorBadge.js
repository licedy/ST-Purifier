// Per-floor interactive collapsible purification detail drawer (#N 楼净化明细).
// Mounts outside .mes_text (inside .mes_block) so host Markdown re-renders and message edits stay untouched.
// Supports per-hit: ↻ 换词 (candidate rotation), 手改 (inline custom edit), 放行/恢复 (ignore/restore),
// plus whole-floor: AI 润色本楼, 对照透视, and 撤回本楼/恢复净化.

import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { getMessageDomNode, isTrackableMessageDomNode, resolveMessageIndexFromDomNode } from '../dom/message.js';
import { isAssistantMessage, getLatestTrackableDiffIndices } from '../diff/tracking.js';
import { getMessageDiffMeta, isMessageDiffReverted } from '../diff/messageMeta.js';
import { escapeHtml } from '../diff/compare.js';
import { refreshDiffViewer } from '../diff/state.js';
import { queueIncrementalChatSave } from '../chat/persistence.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import { reconcileFloorAtIndex, toggleFloorRevertAtIndex } from '../chat/cleanse.js';
import { getMessageDiffBranchKey, getMessageSwipeIndex } from '../chat/messageBranch.js';
import { requestManualAiRewriteForMessage } from '../aiRewrite/index.js';
import { inspectScopedFloorGovernance } from '../rules/engine.js';
import { getOperatorDisplayLabel } from '../rules/model.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { scanGovernanceRadar } from './radar.js';
import { scanCrossFloorRepeats } from './crossFloorRadar.js';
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
 * Computes a unified per-floor governance & purification detail report for the #N 楼净化明细 drawer and Diff modal.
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
    const inspected = !isReverted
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

    const crossFloorReport = settings?.crossFloorRadarEnabled !== false
        ? scanCrossFloorRepeats(chat, index, settings, {
            ...scanOptions,
            ignoredFingerprints: ignored,
        })
        : { items: [] };
    const crossFloorItems = Array.isArray(crossFloorReport?.items) ? crossFloorReport.items : [];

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
        || pinMutationCount > 0;

    return {
        shouldRender,
        branchKey,
        swipeIndex,
        swipeCount,
        hasDiffChange,
        hasAiChange,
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
    if (isHitIgnoredFlag(hit)) return '保留原文（已放行）';
    const after = String(hit.replacementText ?? '');
    if (!after) {
        return hit.operator === 'clause_surgery' ? '整句切除' : '已直删';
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
    const hasMultipleCandidates = Boolean(
        hit.canSwap
        || (Array.isArray(hit.poolCandidates) && hit.poolCandidates.filter((item) => item !== undefined).length > 1)
        || Number(hit.candidateCount) > 1,
    );
    const canSwap = !ignored && hasMultipleCandidates && hit.operator !== 'clause_surgery' && hit.operator !== 'word_delete';

    const swapBtn = canSwap
        ? `<button type="button" class="blai-floor-hit-btn blai-floor-hit-swap" data-index="${index}" data-fingerprint="${fp}" title="轮换候选词池中的下一个平替词（仅作用于当前 Swipe 页）">↻ 换词</button>`
        : '';
    const editBtn = !ignored
        ? `<button type="button" class="blai-floor-hit-btn blai-floor-hit-edit" data-index="${index}" data-fingerprint="${fp}" data-current="${escapeHtml(afterRaw)}" title="手动指定本处替换文本（仅作用于当前 Swipe 页）">手改</button>`
        : '';
    const toggleIgnoreBtn = ignored
        ? `<button type="button" class="blai-floor-hit-btn blai-floor-hit-toggle-ignore is-restore" data-index="${index}" data-fingerprint="${fp}" title="恢复此处的自动净化">恢复</button>`
        : `<button type="button" class="blai-floor-hit-btn blai-floor-hit-toggle-ignore" data-index="${index}" data-fingerprint="${fp}" title="在当前 Swipe 页放行此处原文">放行</button>`;

    return `
        <div class="blai-floor-hit-row${ignored ? ' is-ignored' : ''}" data-fingerprint="${fp}">
            <div class="blai-floor-hit-main">
                <span class="blai-floor-hit-meta">${escapeHtml(metaCaption)}${isManual ? ' · 手改' : ''}</span>
                <div class="blai-floor-hit-diff">
                    <del class="blai-floor-hit-before">${beforeDisplay}</del>
                    <span class="blai-floor-hit-arrow" aria-hidden="true">→</span>
                    <ins class="blai-floor-hit-after${isDeleted ? ' is-deleted' : ''}">${afterDisplay}</ins>
                </div>
            </div>
            <div class="blai-floor-hit-actions">
                ${swapBtn}
                ${editBtn}
                ${toggleIgnoreBtn}
            </div>
        </div>
    `;
}

function renderSwipeBadgeHtml(summary) {
    if (!Number.isInteger(summary?.swipeIndex) || summary.swipeIndex < 0 || !(summary.swipeCount >= 1)) {
        return '';
    }
    const pageNum = summary.swipeIndex + 1;
    const total = summary.swipeCount;
    const multiClass = total > 1 ? ' is-multi' : '';
    const title = total > 1
        ? `当前查看第 ${pageNum}/${total} 个 Swipe 回复页；不同 Swipe 的净化结果与微调记录彼此独立`
        : `当前查看第 1/1 个回复页`;
    return ` <span class="blai-floor-swipe-pill${multiClass}" title="${escapeHtml(title)}">Swipe ${pageNum}/${total}</span>`;
}

function renderBadgeMarkup(index, summary) {
    const punctFixedCount = Number(summary.punctStats?.totalFixed) || 0;
    const totalPurified = summary.activeRuleHitCount + punctFixedCount;
    const swipeBadgeHtml = renderSwipeBadgeHtml(summary);
    const statusParts = [];

    if (summary.isReverted) {
        statusParts.push('已撤回保护（当前页显示原文）');
    } else {
        if (summary.hasAiChange) statusParts.push('AI 已润色');
        if (totalPurified > 0 || summary.hasDiffChange) {
            statusParts.push(`已净化 ${Math.max(totalPurified, summary.hasDiffChange ? 1 : 0)} 处`);
        }
        if (summary.totalAlertCount > 0) {
            statusParts.push(`待阅监测 ${summary.totalAlertCount} 处`);
        }
        if (summary.ignoredRuleHitCount > 0) {
            statusParts.push(`已放行 ${summary.ignoredRuleHitCount} 处`);
        }
    }

    const kickerHtml = `#${index} 楼${swipeBadgeHtml} 净化明细`
        + (statusParts.length > 0
            ? ` <span class="blai-floor-sep" aria-hidden="true">·</span> `
                + statusParts.map(escapeHtml).join(' <span class="blai-floor-sep" aria-hidden="true">·</span> ')
            : '');

    const revertBtnLabel = summary.isReverted ? '恢复净化' : '撤回本页';
    const clearPinsBtn = summary.pinMutationCount > 0
        ? `<button type="button" class="blai-floor-clear-pins" data-index="${index}">重置本页微调 (${summary.pinMutationCount})</button>`
        : '';
    const branchScopeHint = summary.swipeCount > 1 && summary.swipeIndex >= 0
        ? `<span class="blai-floor-branch-note">当前明细与操作仅针对 Swipe ${summary.swipeIndex + 1}/${summary.swipeCount}</span>`
        : '';

    if (summary.isReverted) {
        return `
            <summary class="blai-floor-badge-summary">
                <span class="blai-floor-badge-kicker">${kickerHtml}</span>
            </summary>
            <div class="blai-floor-badge-body">
                <div class="blai-floor-badge-toolbar">
                    <button type="button" class="blai-floor-toggle-revert" data-index="${index}">${revertBtnLabel}</button>
                    <button type="button" class="blai-floor-ai-polish" data-index="${index}">AI 润色本楼</button>
                    <button type="button" class="blai-floor-open-diff" data-index="${index}">对照透视</button>
                    <button type="button" class="blai-floor-collect-sentence" data-index="${index}" title="把这楼里读着别扭但说不上哪不对的句子随手记入病句框（暂不改文）">+ 记入病句框</button>
                    ${branchScopeHint}
                </div>
                <div class="blai-floor-badge-empty">当前 Swipe 页处于免净化保护状态，直接展示原始文本。点击「恢复净化」可重新应用规则。</div>
            </div>
        `;
    }

    const hitRowsHtml = summary.ruleHits.slice(0, 24).map((hit) => renderRuleHitRow(index, hit)).join('');
    const punctRowHtml = punctFixedCount > 0
        ? `<div class="blai-floor-punct-note">标点节流：已自动收束非对白泛滥标点 ${punctFixedCount} 处（破折号 ${summary.punctStats.dashesFixed || 0} · 省略号 ${summary.punctStats.ellipsesFixed || 0} · 感叹号 ${summary.punctStats.exclamationsFixed || 0}）</div>`
        : '';

    const hitsSectionHtml = (hitRowsHtml || punctRowHtml)
        ? `<div class="blai-floor-section">
                <div class="blai-floor-section-head">规则处置明细（支持单处换词、手改或放行）</div>
                <div class="blai-floor-hit-list">${hitRowsHtml}</div>
                ${punctRowHtml}
           </div>`
        : '';

    const alertRows = [];
    for (const item of summary.crossFloorItems.slice(0, 6)) {
        alertRows.push(`
            <div class="blai-floor-badge-row">
                <div class="blai-floor-badge-row-main">
                    <span class="blai-floor-monitor-kind is-cross">${escapeHtml(item.label || '跨层复读')}</span>
                    <span class="blai-floor-badge-snippet">${escapeHtml(item.snippet)}</span>
                </div>
                <button type="button" class="blai-floor-pin-ignore" data-index="${index}" data-fingerprint="${escapeHtml(item.fingerprint)}" title="在当前 Swipe 页忽略该提示">忽略</button>
            </div>
        `);
    }
    for (const item of summary.radarItems.slice(0, 10)) {
        const tag = item.channel === 'prompt' ? '仅不喂AI' : '软八股监测';
        const title = item.ruleName;
        alertRows.push(`
            <div class="blai-floor-badge-row">
                <div class="blai-floor-badge-row-main">
                    <span class="blai-floor-monitor-kind">${tag}</span>
                    <span class="blai-floor-badge-snippet"><strong>${escapeHtml(title)}</strong> · ${escapeHtml(item.snippet)}</span>
                </div>
                <button type="button" class="blai-floor-pin-ignore" data-index="${index}" data-fingerprint="${escapeHtml(item.fingerprint)}" title="在当前 Swipe 页忽略该提示">忽略</button>
            </div>
        `);
    }

    const alertsSectionHtml = alertRows.length > 0
        ? `<div class="blai-floor-section">
                <div class="blai-floor-section-head">软八股与跨层监测胶囊（默认仅标亮不硬删；点上方「AI 润色本楼」可对未忽略项做整句改写）</div>
                <div class="blai-floor-badge-list">${alertRows.join('')}</div>
           </div>`
        : '';

    const fallbackEmptyHtml = (!hitsSectionHtml && !alertsSectionHtml)
        ? '<div class="blai-floor-badge-empty">本页已完成净化校验，暂无额外待处理项。</div>'
        : '';

    return `
        <summary class="blai-floor-badge-summary">
            <span class="blai-floor-badge-kicker">${kickerHtml}</span>
        </summary>
        <div class="blai-floor-badge-body">
            <div class="blai-floor-badge-toolbar">
                <button type="button" class="blai-floor-ai-polish" data-index="${index}">AI 润色本楼</button>
                <button type="button" class="blai-floor-open-diff" data-index="${index}">对照透视</button>
                <button type="button" class="blai-floor-toggle-revert" data-index="${index}">${revertBtnLabel}</button>
                <button type="button" class="blai-floor-collect-sentence" data-index="${index}" title="把这楼里读着别扭但说不上哪不对的句子随手记入病句框（暂不改文）">+ 记入病句框</button>
                ${clearPinsBtn}
                ${branchScopeHint}
            </div>
            ${hitsSectionHtml}
            ${alertsSectionHtml}
            ${fallbackEmptyHtml}
        </div>
    `;
}

/**
 * Projects or removes the collapsible #N 楼净化明细 drawer on a tracked assistant message DOM node.
 * @param {number} index
 * @param {Element} messageNode
 */
export function ensureMessageFloorBadge(index, messageNode) {
    if (!messageNode || !Number.isInteger(index) || index < 0) return;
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

    const summary = computeFloorDiagnosticSummary(chat, index, settings);
    if (!summary.shouldRender) {
        if (existing) existing.remove();
        return;
    }

    const wasOpen = Boolean(existing?.open);
    const badge = existing || document.createElement('details');
    badge.className = 'blai-floor-badge';
    badge.setAttribute('data-index', String(index));
    badge.setAttribute('data-branch-key', String(summary.branchKey || 'main'));
    badge.innerHTML = renderBadgeMarkup(index, summary);
    if (wasOpen) badge.open = true;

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
            if (!$row.length || $row.find('.blai-floor-inline-editor').length) return;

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
                reconcileFloorAtIndex(index, { forceRecompute: true, refreshDom: true, allowClobberManual: true, saveChat: true });
            }
            refreshBadgeAndDiffAtIndex(index);
        });

    // 6. Whole-floor AI Polish ("AI 润色本楼")
    $(document)
        .off('click.blai-floor-ai-polish', '.blai-floor-ai-polish')
        .on('click.blai-floor-ai-polish', '.blai-floor-ai-polish', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const index = Number($(this).attr('data-index'));
            if (!Number.isInteger(index) || index < 0) return;
            const { chat } = getAppContext();
            const msg = Array.isArray(chat) ? chat[index] : null;
            if (!msg) return;
            if (isMessageDiffReverted(msg)) {
                toggleFloorRevertAtIndex(index);
            }
            requestManualAiRewriteForMessage(index);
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

    // 8. Open Diff Viewer ("对照透视")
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
}
