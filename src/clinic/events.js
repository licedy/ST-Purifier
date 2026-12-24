// Interactive event bindings for Sentence Clinic (病句框 & 智能规则归纳工坊) + Chat Floor Quick-Collect.

import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { markRulesDataDirty } from '../rules/state.js';
import { renderTags } from '../rules/view.js';
import { updateToolbarUI } from '../presets/view.js';
import { showResponsivePage } from '../ui/shell.js';
import { reconcileTrackedChatFloors } from '../chat/cleanse.js';
import { getMessageSwipeIndex } from '../chat/messageBranch.js';
import { resolveMessageIndexFromDomNode } from '../dom/message.js';
import { escapeHtml } from '../diff/compare.js';
import { showToast } from '../ui/notifications.js';
import { splitTextRangeIntoSentences } from '../text/sentences.js';
import { resolveTwoLevelScopePlan } from '../scope/slicer.js';
import {
    addSentencesToInbox,
    clearInboxSentences,
    commitClinicRuleDraft,
    ensureSentenceInbox,
    removeSentenceFromInbox,
    toggleSentenceResolved,
} from './model.js';
import { analyzeSentenceLocally, clusterInboxLocally } from './localAnalyzer.js';
import { analyzeInboxClustersWithAi, analyzeSingleSentenceWithAi } from './aiAnalyzer.js';
import {
    clinicRuntimeState,
    refreshSingleProposalPreviewDom,
    renderClinicWorkspace,
    syncClinicNavBadges,
} from './view.js';

function getSettings() {
    const { extension_settings } = getAppContext();
    return extension_settings?.[extensionName] || {};
}

function saveSettings() {
    const { saveSettingsDebounced } = getAppContext();
    if (typeof saveSettingsDebounced === 'function') saveSettingsDebounced();
}

function persistProposalsSnapshot(settings, proposals) {
    if (!settings || typeof settings !== 'object') return;
    settings.clinicLastAnalysis = Array.isArray(proposals) ? proposals.slice(0, 12) : [];
}

function setClinicStatus(message, tone = 'info') {
    clinicRuntimeState.statusMessage = String(message || '');
    clinicRuntimeState.statusTone = tone;
}

export function openClinicWorkspace(prefillText = '') {
    const settings = getSettings();
    updateToolbarUI();
    showResponsivePage('clinic');
    if (prefillText) {
        $('#blai-clinic-input').val(prefillText);
    }
    renderClinicWorkspace(settings);
    const $popup = $('#blai-purifier-popup');
    if ($popup.css('display') === 'none') {
        $popup.css('display', 'grid').hide().fadeIn(160);
    }
}

/**
 * Extracts clean narrative candidate sentences from a chat floor so users can click-to-collect
 * right inside #N 楼净化明细 without awkward mobile text selection.
 */
export function extractFloorCandidateSentences(rawMes = '', settings = {}) {
    const source = String(rawMes || '');
    if (!source.trim()) return [];
    const plan = resolveTwoLevelScopePlan(source, settings, { fallbackXmlScopeTag: '' });
    const ranges = plan.editableRanges.length > 0
        ? plan.editableRanges
        : [{ start: 0, end: source.length }];

    const sentences = [];
    for (const range of ranges) {
        for (const span of splitTextRangeIntoSentences(source, range)) {
            const clean = source.slice(span.start, span.end).trim();
            if (clean.length >= 6 && clean.length <= 160 && !sentences.includes(clean)) {
                sentences.push(clean);
            }
            if (sentences.length >= 18) break;
        }
        if (sentences.length >= 18) break;
    }
    return sentences;
}

function syncDraftFromCardInputs(cardIndex) {
    const proposal = clinicRuntimeState.activeProposals[cardIndex];
    if (!proposal || !proposal.draft) return;
    const $card = $(`#blai-clinic-results .blai-clinic-card[data-card-index="${cardIndex}"]`);
    if (!$card.length) return;

    const groupSelectVal = String($card.find('.blai-clinic-draft-group-select').val() || '__CREATE_NEW__');
    const isCreate = groupSelectVal === '__CREATE_NEW__';
    const newGroupName = String($card.find('.blai-clinic-draft-new-group').val() || '').trim();
    const operator = String($card.find('.blai-clinic-draft-operator').val() || proposal.draft.operator);
    let channel = String($card.find('.blai-clinic-draft-channel').val() || proposal.draft.channel);

    if (operator === 'monitor_only') {
        channel = 'monitor';
        $card.find('.blai-clinic-draft-channel').val('monitor');
    } else if (channel === 'monitor') {
        channel = 'both';
        $card.find('.blai-clinic-draft-channel').val('both');
    }

    const mode = operator === 'pattern_unwrap' ? 'regex' : (proposal.draft.mode === 'regex' && operator !== 'word_delete' && operator !== 'clause_surgery' ? 'regex' : 'text');
    const targetsVal = String($card.find('.blai-clinic-draft-targets').val() || '');
    const skeletonsVal = String($card.find('.blai-clinic-draft-skeletons').val() || '');
    const replacementsVal = String($card.find('.blai-clinic-draft-replacements').val() || '');
    const aiPromptVal = String($card.find('.blai-clinic-draft-aiprompt').val() || '');
    const skipDialogue = $card.find('.blai-clinic-draft-skip-dialogue').is(':checked');

    proposal.draft = {
        ...proposal.draft,
        action: isCreate ? 'create_group' : 'append_existing',
        targetRuleName: isCreate ? '' : groupSelectVal,
        newGroupName: newGroupName || proposal.draft.newGroupName,
        operator,
        channel,
        mode,
        rewriteMode: operator === 'ai_rewrite' ? 'ai' : 'program',
        targets: targetsVal,
        skeletons: skeletonsVal,
        replacements: operator === 'pattern_unwrap' ? [replacementsVal] : replacementsVal,
        aiPromptTemplate: aiPromptVal,
        skipDialogue,
    };

    const settings = getSettings();
    refreshSingleProposalPreviewDom(cardIndex, settings);
    persistProposalsSnapshot(settings, clinicRuntimeState.activeProposals);
}

async function runSingleAiAnalysis(text, note = '', sentenceId = '') {
    const settings = getSettings();
    if (clinicRuntimeState.abortController) {
        clinicRuntimeState.abortController.abort();
    }
    const controller = new AbortController();
    clinicRuntimeState.abortController = controller;
    clinicRuntimeState.isAnalyzing = true;
    setClinicStatus('正在调用副 API 拆解此句病灶并匹配净化工坊七大算子…', 'info');
    renderClinicWorkspace(settings);

    try {
        const localResult = analyzeSentenceLocally(text, settings);
        const aiResult = await analyzeSingleSentenceWithAi(text, settings, {
            note,
            sentenceId,
            signal: controller.signal,
        });
        clinicRuntimeState.existingFindings = localResult.existingFindings;
        clinicRuntimeState.overviewText = aiResult.overview;
        clinicRuntimeState.activeProposals = aiResult.clusters;
        persistProposalsSnapshot(settings, aiResult.clusters);
        saveSettings();
        setClinicStatus('副 API 单句拆解完成：可在下方预览实测效果，微调后一键入库。', 'ok');
    } catch (err) {
        if (err?.name === 'AbortError') {
            setClinicStatus('已取消副 API 分析请求。', 'warn');
        } else {
            // Fallback to local fast analyzer so user still gets immediate help!
            const localResult = analyzeSentenceLocally(text, settings);
            clinicRuntimeState.existingFindings = localResult.existingFindings;
            clinicRuntimeState.activeProposals = localResult.proposals;
            setClinicStatus(`${err?.message || '副 API 请求失败'}（已自动为你展示本地快速识别草稿）`, 'error');
        }
    } finally {
        if (clinicRuntimeState.abortController === controller) {
            clinicRuntimeState.abortController = null;
            clinicRuntimeState.isAnalyzing = false;
        }
        renderClinicWorkspace(getSettings());
    }
}

async function runBatchAiClustering() {
    const settings = getSettings();
    const inbox = ensureSentenceInbox(settings);
    const pending = inbox.filter((it) => it.status !== 'resolved');
    if (pending.length === 0) {
        setClinicStatus('病句框目前没有「待归纳」的句子，请先在上方或聊天楼层里收录几句。', 'warn');
        renderClinicWorkspace(settings);
        return;
    }

    if (clinicRuntimeState.abortController) {
        clinicRuntimeState.abortController.abort();
    }
    const controller = new AbortController();
    clinicRuntimeState.abortController = controller;
    clinicRuntimeState.isAnalyzing = true;
    setClinicStatus(`正在让副 API 聚类分析病句框中的 ${pending.length} 条句子（识别雷同高频套路并匹配算子）…`, 'info');
    renderClinicWorkspace(settings);

    try {
        const aiResult = await analyzeInboxClustersWithAi(inbox, settings, {
            signal: controller.signal,
        });
        clinicRuntimeState.existingFindings = [];
        clinicRuntimeState.overviewText = aiResult.overview;
        clinicRuntimeState.activeProposals = aiResult.clusters;
        persistProposalsSnapshot(settings, aiResult.clusters);
        saveSettings();
        setClinicStatus(`已完成 ${pending.length} 条病句的共性聚类归纳（共归纳 ${aiResult.clusters.length} 组）。高频簇可直接一键加入规则！`, 'ok');
    } catch (err) {
        if (err?.name === 'AbortError') {
            setClinicStatus('已取消副 API 批量聚类请求。', 'warn');
        } else {
            const localClusters = clusterInboxLocally(inbox, settings);
            clinicRuntimeState.existingFindings = [];
            clinicRuntimeState.activeProposals = localClusters;
            setClinicStatus(`${err?.message || '副 API 请求失败'}（已自动切换为本地共性短语与句式聚类结果）`, 'error');
        }
    } finally {
        if (clinicRuntimeState.abortController === controller) {
            clinicRuntimeState.abortController = null;
            clinicRuntimeState.isAnalyzing = false;
        }
        renderClinicWorkspace(getSettings());
    }
}

export function bindClinicEvents() {
    syncClinicNavBadges(getSettings());

    // 1. Add sentence(s) to Inbox WITHOUT immediate modification
    $(document)
        .off('click.blai-clinic-add', '#blai-clinic-add-inbox-btn')
        .on('click.blai-clinic-add', '#blai-clinic-add-inbox-btn', function(e) {
            e.preventDefault();
            const settings = getSettings();
            const rawText = String($('#blai-clinic-input').val() || '').trim();
            const note = String($('#blai-clinic-note-input').val() || '').trim();
            if (!rawText) {
                setClinicStatus('请先粘贴或输入你觉得有问题、想存起来观察的句子。', 'warn');
                renderClinicWorkspace(settings);
                return;
            }
            const res = addSentencesToInbox(settings, rawText, { note, splitLines: true });
            saveSettings();
            $('#blai-clinic-input').val('');
            $('#blai-clinic-note-input').val('');
            clinicRuntimeState.inboxFilter = 'pending';
            const dupHint = res.duplicateCount > 0 ? `（跳过已在待归纳中的重复句子 ${res.duplicateCount} 条）` : '';
            setClinicStatus(`已存入病句框 ${res.addedCount} 句${dupHint}，当前待归纳共 ${res.pendingCount} 句（暂不修改正文，攒多后可一键聚类归纳）。`, 'ok');
            renderClinicWorkspace(settings);
        });

    // 2. Local Zero-Latency Fast Diagnosis on input sentence
    $(document)
        .off('click.blai-clinic-local-single', '#blai-clinic-local-single-btn')
        .on('click.blai-clinic-local-single', '#blai-clinic-local-single-btn', function(e) {
            e.preventDefault();
            const settings = getSettings();
            const rawText = String($('#blai-clinic-input').val() || '').trim();
            if (!rawText) {
                setClinicStatus('请先在输入框粘贴要快速识别的句子。', 'warn');
                renderClinicWorkspace(settings);
                return;
            }
            const firstSentence = rawText.split(/\r?\n+/).map((s) => s.trim()).find(Boolean) || rawText;
            const localResult = analyzeSentenceLocally(firstSentence, settings);
            clinicRuntimeState.existingFindings = localResult.existingFindings;
            clinicRuntimeState.overviewText = `本地快速拆解完成：「${firstSentence.slice(0, 46)}${firstSentence.length > 46 ? '…' : ''}」`;
            clinicRuntimeState.activeProposals = localResult.proposals;
            persistProposalsSnapshot(settings, localResult.proposals);
            setClinicStatus('已完成本地秒级规则匹配与算子推荐；如需深度归纳复杂套路，可点「✨ AI 拆解此句」。', 'ok');
            renderClinicWorkspace(settings);
        });

    // 3. Built-in AI Single-Sentence Dissection
    $(document)
        .off('click.blai-clinic-ai-single', '#blai-clinic-ai-single-btn')
        .on('click.blai-clinic-ai-single', '#blai-clinic-ai-single-btn', function(e) {
            e.preventDefault();
            const settings = getSettings();
            const rawText = String($('#blai-clinic-input').val() || '').trim();
            const note = String($('#blai-clinic-note-input').val() || '').trim();
            if (!rawText) {
                setClinicStatus('请先在输入框粘贴要让 AI 拆解的句子。', 'warn');
                renderClinicWorkspace(settings);
                return;
            }
            runSingleAiAnalysis(rawText, note);
        });

    // 4. Batch AI Clustering across Inbox
    $(document)
        .off('click.blai-clinic-ai-cluster', '#blai-clinic-ai-cluster-btn')
        .on('click.blai-clinic-ai-cluster', '#blai-clinic-ai-cluster-btn', function(e) {
            e.preventDefault();
            runBatchAiClustering();
        });

    // 5. Offline Fast Common-Phrase & Family Clustering across Inbox
    $(document)
        .off('click.blai-clinic-local-cluster', '#blai-clinic-local-cluster-btn')
        .on('click.blai-clinic-local-cluster', '#blai-clinic-local-cluster-btn', function(e) {
            e.preventDefault();
            const settings = getSettings();
            const inbox = ensureSentenceInbox(settings);
            const clusters = clusterInboxLocally(inbox, settings);
            clinicRuntimeState.existingFindings = [];
            if (clusters.length === 0) {
                clinicRuntimeState.overviewText = '';
                clinicRuntimeState.activeProposals = [];
                setClinicStatus('本地共性初筛未发现完全重复的 4 字以上短语或固定句壳；建议点击「✨ AI 批量聚类归纳」识别语义与结构级雷同套路。', 'info');
            } else {
                clinicRuntimeState.overviewText = `本地共性初筛发现 ${clusters.length} 组重复短语或同类套话：`;
                clinicRuntimeState.activeProposals = clusters;
                persistProposalsSnapshot(settings, clusters);
                setClinicStatus(`本地共性初筛完成（共 ${clusters.length} 组）。`, 'ok');
            }
            renderClinicWorkspace(settings);
        });

    // 6. Cancel in-flight AI request + Clear results panel
    $(document)
        .off('click.blai-clinic-cancel', '#blai-clinic-cancel-ai')
        .on('click.blai-clinic-cancel', '#blai-clinic-cancel-ai', function(e) {
            e.preventDefault();
            clinicRuntimeState.abortController?.abort();
        });

    $(document)
        .off('click.blai-clinic-clear-results', '#blai-clinic-clear-results-btn')
        .on('click.blai-clinic-clear-results', '#blai-clinic-clear-results-btn', function(e) {
            e.preventDefault();
            const settings = getSettings();
            clinicRuntimeState.existingFindings = [];
            clinicRuntimeState.overviewText = '';
            clinicRuntimeState.activeProposals = [];
            settings.clinicLastAnalysis = [];
            saveSettings();
            setClinicStatus('', 'info');
            renderClinicWorkspace(settings);
        });

    // 7. Live re-simulation whenever user tweaks any draft control on a proposal card
    $(document)
        .off('change.blai-clinic-draft input.blai-clinic-draft', '#blai-clinic-results select, #blai-clinic-results input, #blai-clinic-results textarea')
        .on('change.blai-clinic-draft input.blai-clinic-draft', '#blai-clinic-results select, #blai-clinic-results input, #blai-clinic-results textarea', function() {
            const cardIndex = Number($(this).attr('data-card-index'));
            if (!Number.isInteger(cardIndex) || cardIndex < 0) return;
            syncDraftFromCardInputs(cardIndex);
        });

    // 8. One-Click Commit Rule Draft ("✓ 一键并入规则并生效")
    $(document)
        .off('click.blai-clinic-commit', '.blai-clinic-commit-btn')
        .on('click.blai-clinic-commit', '.blai-clinic-commit-btn', function(e) {
            e.preventDefault();
            const cardIndex = Number($(this).attr('data-card-index'));
            if (!Number.isInteger(cardIndex) || cardIndex < 0) return;
            syncDraftFromCardInputs(cardIndex);
            const proposal = clinicRuntimeState.activeProposals[cardIndex];
            if (!proposal?.draft) return;

            const settings = getSettings();
            const res = commitClinicRuleDraft(settings, proposal.draft, proposal.sentenceIds || []);
            if (!res.ok) {
                setClinicStatus(res.error || '规则入库失败', 'error');
                renderClinicWorkspace(settings);
                return;
            }

            // Remove committed card from active proposals
            clinicRuntimeState.activeProposals.splice(cardIndex, 1);
            persistProposalsSnapshot(settings, clinicRuntimeState.activeProposals);

            markRulesDataDirty();
            saveSettings();
            updateToolbarUI();
            renderTags();
            reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });

            const actionDesc = res.mergedIntoExisting
                ? `已并入现有规则组《${res.committedRuleName}》`
                : `已新建并启用规则组《${res.committedRuleName}》`;
            const archiveDesc = res.resolvedCount > 0 ? `，并将关联的 ${res.resolvedCount} 条病句自动归档` : '';
            setClinicStatus(`${actionDesc}${archiveDesc}！当前聊天追踪楼层已实时同步净化。`, 'ok');
            renderClinicWorkspace(settings);
        });

    // 9. Inbox Filter & Per-Item Actions
    $(document)
        .off('click.blai-clinic-filter', '[data-clinic-filter]')
        .on('click.blai-clinic-filter', '[data-clinic-filter]', function(e) {
            e.preventDefault();
            clinicRuntimeState.inboxFilter = String($(this).attr('data-clinic-filter') || 'pending');
            renderClinicWorkspace(getSettings());
        });

    $(document)
        .off('click.blai-clinic-item-local', '.blai-clinic-item-local')
        .on('click.blai-clinic-item-local', '.blai-clinic-item-local', function(e) {
            e.preventDefault();
            const id = String($(this).attr('data-id') || '');
            const settings = getSettings();
            const item = ensureSentenceInbox(settings).find((it) => it.id === id);
            if (!item) return;
            const localResult = analyzeSentenceLocally(item.text, settings);
            localResult.proposals.forEach((p) => { p.sentenceIds = [item.id]; });
            clinicRuntimeState.existingFindings = localResult.existingFindings;
            clinicRuntimeState.overviewText = `本地快速识别病句框条目：`;
            clinicRuntimeState.activeProposals = localResult.proposals;
            persistProposalsSnapshot(settings, localResult.proposals);
            setClinicStatus('已生成本地拆解建议，可直接在上方卡片预览与一键入库。', 'ok');
            renderClinicWorkspace(settings);
        });

    $(document)
        .off('click.blai-clinic-item-ai', '.blai-clinic-item-ai')
        .on('click.blai-clinic-item-ai', '.blai-clinic-item-ai', function(e) {
            e.preventDefault();
            const id = String($(this).attr('data-id') || '');
            const settings = getSettings();
            const item = ensureSentenceInbox(settings).find((it) => it.id === id);
            if (!item) return;
            runSingleAiAnalysis(item.text, item.note, item.id);
        });

    $(document)
        .off('click.blai-clinic-item-toggle', '.blai-clinic-item-toggle')
        .on('click.blai-clinic-item-toggle', '.blai-clinic-item-toggle', function(e) {
            e.preventDefault();
            const id = String($(this).attr('data-id') || '');
            const settings = getSettings();
            if (toggleSentenceResolved(settings, id)) {
                saveSettings();
                renderClinicWorkspace(settings);
            }
        });

    $(document)
        .off('click.blai-clinic-item-del', '.blai-clinic-item-del')
        .on('click.blai-clinic-item-del', '.blai-clinic-item-del', function(e) {
            e.preventDefault();
            const id = String($(this).attr('data-id') || '');
            const settings = getSettings();
            if (removeSentenceFromInbox(settings, id)) {
                saveSettings();
                renderClinicWorkspace(settings);
            }
        });

    $(document)
        .off('click.blai-clinic-clear-resolved', '#blai-clinic-clear-resolved-btn')
        .on('click.blai-clinic-clear-resolved', '#blai-clinic-clear-resolved-btn', function(e) {
            e.preventDefault();
            const settings = getSettings();
            const removed = clearInboxSentences(settings, { onlyResolved: true });
            if (removed > 0) {
                saveSettings();
                setClinicStatus(`已清理 ${removed} 条已归档病句。`, 'info');
                renderClinicWorkspace(settings);
            }
        });

    // 10. Strict "Selected-Text + Double-Click" Floating Bubble inside chat .mes_text
    // Must ONLY open when user FIRST explicitly selects >= 2 chars in .mes_text, and THEN double-clicks on that selection.
    // Direct double-clicking on unselected text or plain selecting without double-click MUST NOT open the bubble.
    let armedSelection = null;
    let pendingDblClickSelection = null;
    let pendingClearTimer = null;
    let lastPointerDownDetail = 0;

    function closeSelectionClinicPopover() {
        $('#blai-selection-clinic-popover').remove();
    }

    function readActiveMesTextSelection() {
        const sel = globalThis.getSelection?.();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
        const text = String(sel.toString() || '').trim();
        if (text.length < 2) return null;
        const range = sel.getRangeAt(0);
        const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
        const focusEl = sel.focusNode?.nodeType === 1 ? sel.focusNode : sel.focusNode?.parentElement;
        const mesTextEl = anchorEl?.closest?.('#chat .mes_text') || focusEl?.closest?.('#chat .mes_text');
        if (!mesTextEl) return null;
        if (focusEl && !mesTextEl.contains(focusEl)) return null;
        const mesNode = mesTextEl.closest('.mes');
        const index = resolveMessageIndexFromDomNode(mesNode);
        const rect = range.getBoundingClientRect();
        return {
            text,
            mesTextEl,
            mesNode,
            index,
            rect: rect && (rect.width > 0 || rect.height > 0)
                ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
                : null,
        };
    }

    function buildSourceLabelForFloorIndex(index) {
        if (!Number.isInteger(index) || index < 0) return '';
        const { chat } = getAppContext();
        const msg = Array.isArray(chat) ? chat[index] : null;
        if (!msg) return `#${index} 楼`;
        const swipeIdx = getMessageSwipeIndex(msg);
        const swipeCount = Array.isArray(msg?.swipes) ? msg.swipes.length : 0;
        return swipeCount > 1 && swipeIdx >= 0
            ? `#${index} 楼 · ${swipeIdx + 1}/${swipeCount}`
            : `#${index} 楼`;
    }

    function showSelectionClinicPopover(snapshot, clientX, clientY) {
        closeSelectionClinicPopover();
        const sourceLabel = buildSourceLabelForFloorIndex(snapshot.index);
        const popoverHtml = `
            <div id="blai-selection-clinic-popover" class="blai-selection-clinic-popover" role="dialog" aria-label="病句框快捷操作">
                <button type="button" class="blai-sel-clinic-btn is-primary" data-action="add">+ 加入病句框</button>
                <button type="button" class="blai-sel-clinic-btn" data-action="dissect">去拆解</button>
            </div>
        `;
        $('body').append(popoverHtml);
        const $pop = $('#blai-selection-clinic-popover');
        $pop.data('clinic-text', snapshot.text);
        $pop.data('clinic-source', sourceLabel);

        const popEl = $pop[0];
        if (!popEl) return;
        const vw = Math.max(document.documentElement?.clientWidth || 0, window.innerWidth || 360);
        const vh = Math.max(document.documentElement?.clientHeight || 0, window.innerHeight || 640);
        const popRect = popEl.getBoundingClientRect();
        const baseX = Number.isFinite(clientX) && clientX > 0
            ? clientX
            : (snapshot.rect ? (snapshot.rect.left + snapshot.rect.width / 2) : vw / 2);
        const baseTop = snapshot.rect ? snapshot.rect.top : (Number.isFinite(clientY) ? clientY : vh / 2);
        const baseBottom = snapshot.rect ? snapshot.rect.bottom : baseTop;

        const left = Math.min(Math.max(8, baseX - popRect.width / 2), Math.max(8, vw - popRect.width - 8));
        let top = baseTop - popRect.height - 10;
        if (top < 8) {
            top = Math.min(vh - popRect.height - 8, baseBottom + 10);
        }
        popEl.style.left = `${Math.round(left)}px`;
        popEl.style.top = `${Math.round(Math.max(8, top))}px`;
    }

    $(document)
        .off('mousedown.blai-clinic-sel')
        .on('mousedown.blai-clinic-sel', function(e) {
            if ($(e.target).closest('#blai-selection-clinic-popover').length) return;
            closeSelectionClinicPopover();
            lastPointerDownDetail = Number(e.detail) || 1;
            const clickedMesText = e.target?.closest?.('#chat .mes_text');

            if (lastPointerDownDetail === 1) {
                if (armedSelection && clickedMesText && clickedMesText === armedSelection.mesTextEl) {
                    // Preserve prior explicit selection across click #1 of a double-click (browser collapses selection on mousedown #1)
                    pendingDblClickSelection = armedSelection;
                    if (pendingClearTimer) clearTimeout(pendingClearTimer);
                    pendingClearTimer = setTimeout(() => {
                        pendingDblClickSelection = null;
                        if (!readActiveMesTextSelection()) {
                            armedSelection = null;
                        }
                    }, 650);
                } else {
                    armedSelection = null;
                    pendingDblClickSelection = null;
                }
            }
        });

    $(document)
        .off('mouseup.blai-clinic-sel keyup.blai-clinic-sel touchend.blai-clinic-sel')
        .on('mouseup.blai-clinic-sel keyup.blai-clinic-sel touchend.blai-clinic-sel', function(e) {
            if ($(e.target).closest('#blai-selection-clinic-popover').length) return;
            // Never arm from the second click of a double-click (browser auto-selects single word on detail >= 2)
            if (e.type === 'mouseup' && (Number(e.detail) || 1) >= 2) return;
            setTimeout(() => {
                if (lastPointerDownDetail >= 2) return;
                const current = readActiveMesTextSelection();
                if (current) {
                    armedSelection = current;
                }
            }, 20);
        });

    $(document)
        .off('dblclick.blai-clinic-sel', '#chat .mes_text')
        .on('dblclick.blai-clinic-sel', '#chat .mes_text', function(e) {
            const candidate = (pendingDblClickSelection && pendingDblClickSelection.mesTextEl === this)
                ? pendingDblClickSelection
                : ((armedSelection && armedSelection.mesTextEl === this) ? armedSelection : null);
            if (!candidate || !candidate.text || candidate.text.length < 2) {
                return;
            }
            if (pendingClearTimer) {
                clearTimeout(pendingClearTimer);
                pendingClearTimer = null;
            }
            pendingDblClickSelection = null;
            armedSelection = null;
            showSelectionClinicPopover(candidate, e.clientX, e.clientY);
        });

    $(document)
        .off('click.blai-clinic-sel-btn', '#blai-selection-clinic-popover .blai-sel-clinic-btn')
        .on('click.blai-clinic-sel-btn', '#blai-selection-clinic-popover .blai-sel-clinic-btn', function(e) {
            e.preventDefault();
            e.stopPropagation();
            const $pop = $('#blai-selection-clinic-popover');
            const text = String($pop.data('clinic-text') || '').trim();
            const sourceLabel = String($pop.data('clinic-source') || '').trim();
            const action = String($(this).attr('data-action') || 'add');
            closeSelectionClinicPopover();
            if (!text) return;

            if (action === 'dissect') {
                openClinicWorkspace(text);
                return;
            }
            const settings = getSettings();
            const res = addSentencesToInbox(settings, text, { sourceLabel, splitLines: false });
            saveSettings();
            syncClinicNavBadges(settings);
            showToast(res.addedCount > 0
                ? `已记入病句框（待归纳 ${res.pendingCount} 句）`
                : `该句已在病句框中（待归纳 ${res.pendingCount} 句）`);
        });

    $(window)
        .off('scroll.blai-clinic-sel resize.blai-clinic-sel')
        .on('scroll.blai-clinic-sel resize.blai-clinic-sel', () => {
            closeSelectionClinicPopover();
        });
}
