// Per-floor lightweight collapsible footer diagnostic badge and single-hit ignore controls.
// Mounts outside .mes_text (inside .mes_block) so host Markdown re-renders and message edits stay untouched.
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { getMessageDomNode, isTrackableMessageDomNode, resolveMessageIndexFromDomNode } from '../dom/message.js';
import { isAssistantMessage, getLatestTrackableDiffIndices } from '../diff/tracking.js';
import { getMessageDiffMeta, isMessageDiffReverted } from '../diff/messageMeta.js';
import { escapeHtml } from '../diff/compare.js';
import { refreshDiffViewer } from '../diff/state.js';
import { queueIncrementalChatSave } from '../chat/persistence.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { scanGovernanceRadar } from './radar.js';
import { scanCrossFloorRepeats } from './crossFloorRadar.js';
import {
    addFloorIgnoredFingerprint,
    buildRadarHitFingerprint,
    clearFloorPins,
    getFloorIgnoredFingerprints,
} from './floorPins.js';

/**
 * Computes a unified per-floor governance & diagnostic summary for badge and Diff modal rendering.
 * @param {Array<object>} chat
 * @param {number} index
 * @param {object} [settings={}]
 * @returns {object}
 */
export function computeFloorDiagnosticSummary(chat, index, settings = {}) {
    const empty = {
        shouldRender: false,
        hasDiffChange: false,
        hasAiChange: false,
        isReverted: false,
        radarItems: [],
        crossFloorItems: [],
        ignoredCount: 0,
        totalAlertCount: 0,
    };
    if (!Array.isArray(chat) || !Number.isInteger(index) || index < 0 || index >= chat.length) {
        return empty;
    }
    const msg = chat[index];
    if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return empty;

    const meta = getMessageDiffMeta(msg);
    const isReverted = isMessageDiffReverted(msg);
    const hasAiChange = Boolean(meta && meta.aiMes !== null && meta.aiMes !== meta.originalMes);
    const hasDiffChange = Boolean(meta && (meta.programMes !== meta.originalMes || hasAiChange));
    const ignored = getFloorIgnoredFingerprints(msg);

    const scanOptions = {
        useZhVariantCompat: settings?.zhVariantCompatEnabled === true && isZhDictionaryReady(settings),
        zhVariantOptions: getZhVariantCompatOptions(settings),
    };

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
    const shouldRender = !isReverted && (hasDiffChange || totalAlertCount > 0 || ignoredCount > 0);

    return {
        shouldRender,
        hasDiffChange,
        hasAiChange,
        isReverted,
        radarItems,
        crossFloorItems,
        ignoredCount,
        totalAlertCount,
    };
}

function renderBadgeMarkup(index, summary) {
    const chips = [];
    if (summary.hasAiChange) chips.push('<span class="blai-floor-chip blai-floor-chip-ai">AI改写</span>');
    else if (summary.hasDiffChange) chips.push('<span class="blai-floor-chip blai-floor-chip-clean">已净化</span>');
    if (summary.radarItems.length > 0) {
        chips.push(`<span class="blai-floor-chip blai-floor-chip-radar">雷达 ${summary.radarItems.length}</span>`);
    }
    if (summary.crossFloorItems.length > 0) {
        chips.push(`<span class="blai-floor-chip blai-floor-chip-cross">跨层复读 ${summary.crossFloorItems.length}</span>`);
    }
    if (summary.ignoredCount > 0) {
        chips.push(`<span class="blai-floor-chip blai-floor-chip-muted">已忽略 ${summary.ignoredCount}</span>`);
    }

    const alertRows = [];
    for (const item of summary.crossFloorItems.slice(0, 6)) {
        alertRows.push(`
            <div class="blai-floor-badge-row">
                <div class="blai-floor-badge-row-main">
                    <span class="blai-diff-radar-tag blai-diff-radar-tag-cross">${escapeHtml(item.label || '跨层复读')}</span>
                    <span class="blai-floor-badge-snippet">${escapeHtml(item.snippet)}</span>
                </div>
                <button type="button" class="blai-floor-pin-ignore" data-index="${index}" data-fingerprint="${escapeHtml(item.fingerprint)}" title="在此楼层忽略该提示">忽略此处</button>
            </div>
        `);
    }
    for (const item of summary.radarItems.slice(0, 8)) {
        const tag = item.channel === 'prompt' ? '仅不喂AI' : '雷达监测';
        const title = item.remark ? `${item.ruleName} · ${item.remark}` : item.ruleName;
        alertRows.push(`
            <div class="blai-floor-badge-row">
                <div class="blai-floor-badge-row-main">
                    <span class="blai-diff-radar-tag">${tag}</span>
                    <span class="blai-floor-badge-snippet"><strong>${escapeHtml(title)}</strong>：${escapeHtml(item.snippet)}</span>
                </div>
                <button type="button" class="blai-floor-pin-ignore" data-index="${index}" data-fingerprint="${escapeHtml(item.fingerprint)}" title="在此楼层忽略该提示">忽略此处</button>
            </div>
        `);
    }

    const emptyAlertsHtml = alertRows.length === 0
        ? '<div class="blai-floor-badge-empty">当前楼层已完成净化，无待处理雷达或跨层复读告警。</div>'
        : `<div class="blai-floor-badge-list">${alertRows.join('')}</div>`;

    const clearPinsBtn = summary.ignoredCount > 0
        ? `<button type="button" class="blai-floor-clear-pins" data-index="${index}">恢复已忽略 (${summary.ignoredCount})</button>`
        : '';

    return `
        <summary class="blai-floor-badge-summary">
            <span class="blai-floor-badge-title"><i class="fa-solid fa-sparkles" aria-hidden="true"></i> 净化工坊</span>
            <span class="blai-floor-badge-chips">${chips.join('')}</span>
        </summary>
        <div class="blai-floor-badge-body">
            ${emptyAlertsHtml}
            <div class="blai-floor-badge-actions">
                <button type="button" class="blai-floor-open-diff" data-index="${index}"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> 打开透视窗</button>
                ${clearPinsBtn}
            </div>
        </div>
    `;
}

/**
 * Projects or removes the lightweight collapsible footer badge on a tracked assistant message DOM node.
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
 * Binds delegated click handlers for per-floor pin/ignore actions inside both floor badges and Diff Viewer.
 */
export function bindFloorBadgeEvents() {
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
                queueIncrementalChatSave();
            }
            refreshBadgeAndDiffAtIndex(index);
        });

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
