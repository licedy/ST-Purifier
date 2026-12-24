// View projection for Sentence Clinic (病句框 & 智能规则归纳工坊).

import { escapeHtml } from '../diff/compare.js';
import { getOperatorDisplayLabel } from '../rules/model.js';
import { ensureSentenceInbox, simulateDraftOnSentences } from './model.js';

export const clinicRuntimeState = {
    inboxFilter: 'pending', // 'pending' | 'resolved' | 'all'
    isAnalyzing: false,
    statusMessage: '',
    statusTone: 'info', // 'info' | 'ok' | 'warn' | 'error'
    overviewText: '',
    existingFindings: [],
    activeProposals: [],
    abortController: null,
};

const OPERATOR_OPTIONS = [
    { value: 'clause_surgery', label: '分句手术刀' },
    { value: 'word_delete', label: '直删瘦身' },
    { value: 'pattern_unwrap', label: '句壳拆解' },
    { value: 'hash_pool', label: '词池平替' },
    { value: 'monitor_only', label: '软八股监测' },
    { value: 'ai_rewrite', label: '副 API 局部润色' },
];

const CHANNEL_OPTIONS = [
    { value: 'both', label: '正文与上下文' },
    { value: 'prompt', label: '仅上下文剥离' },
    { value: 'monitor', label: '仅监测' },
    { value: 'display', label: '仅正文显示' },
];

export function renderDraftPreviewsHtml(previews = []) {
    if (!Array.isArray(previews) || previews.length === 0) {
        return '<div class="blai-clinic-preview-empty">暂无预览样句</div>';
    }
    return previews.map((p) => {
        const showArrow = p.after !== p.before;
        const afterHtml = showArrow
            ? (p.after.trim()
                ? `<span class="blai-clinic-preview-after">${escapeHtml(p.after)}</span>`
                : '<span class="blai-clinic-preview-deleted">整句切除</span>')
            : '';
        return `
            <div class="blai-clinic-preview-item ${p.changed ? 'is-changed' : 'is-unchanged'}">
                <div class="blai-clinic-preview-badge">${escapeHtml(p.badge || '')}</div>
                <div class="blai-clinic-preview-line">
                    <span class="blai-clinic-preview-before">${escapeHtml(p.before)}</span>
                    ${showArrow ? `<span class="blai-clinic-preview-arrow" aria-hidden="true">→</span>${afterHtml}` : ''}
                </div>
            </div>
        `;
    }).join('');
}

function renderProposalCardHtml(proposal, cardIndex, existingRules = []) {
    const hasDraft = Boolean(proposal.draft) && proposal.shouldCreateRule !== false;
    const samplePills = (proposal.sampleSentences || []).slice(0, 5).map((s, sIdx) => (
        `<li class="blai-clinic-sample-item"><span class="blai-clinic-sample-num">${sIdx + 1}.</span><span>${escapeHtml(s)}</span></li>`
    )).join('');

    const sourceBadge = proposal.source === 'ai'
        ? '<span class="blai-clinic-source-tag is-ai">副 API 归纳</span>'
        : '<span class="blai-clinic-source-tag is-local">本地快速识别</span>';

    if (!hasDraft) {
        return `
            <article class="blai-clinic-card is-observe" data-card-index="${cardIndex}">
                <header class="blai-clinic-card-head">
                    <div class="blai-clinic-card-titles">
                        ${sourceBadge}
                        <strong>${escapeHtml(proposal.title || '观察项')}</strong>
                    </div>
                    <span class="blai-clinic-severity is-observe">${escapeHtml(proposal.severityLabel || '建议暂不入库')}</span>
                </header>
                ${proposal.explanation ? `<p class="blai-clinic-card-explain">${escapeHtml(proposal.explanation)}</p>` : ''}
                ${samplePills ? `<ul class="blai-clinic-sample-list">${samplePills}</ul>` : ''}
            </article>
        `;
    }

    const draft = proposal.draft;
    const ruleOptionsHtml = [
        `<option value="__CREATE_NEW__" ${draft.action === 'create_group' ? 'selected' : ''}>＋ 新建规则分组</option>`,
        ...(Array.isArray(existingRules) ? existingRules : []).map((r) => {
            const rName = String(r?.name || '').trim();
            if (!rName) return '';
            const selected = draft.action === 'append_existing' && draft.targetRuleName === rName ? 'selected' : '';
            return `<option value="${escapeHtml(rName)}" ${selected}>并入：《${escapeHtml(rName)}》</option>`;
        }),
    ].join('');

    const operatorOptionsHtml = OPERATOR_OPTIONS.map((opt) => (
        `<option value="${opt.value}" ${draft.operator === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
    )).join('');

    const channelOptionsHtml = CHANNEL_OPTIONS.map((opt) => (
        `<option value="${opt.value}" ${draft.channel === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
    )).join('');

    const targetsText = (draft.targets || []).join(draft.mode === 'regex' ? '\n' : '，');
    const skeletonsText = (draft.skeletons || []).map((sk) => (typeof sk === 'string' ? sk : sk.pattern)).join('\n');
    const replacementsText = (draft.replacements || []).filter((r) => r !== '').join('，');

    const showSkeletonField = draft.operator === 'clause_surgery';
    const showReplacementField = draft.operator === 'pattern_unwrap' || draft.operator === 'hash_pool';
    const showAiPromptField = draft.operator === 'ai_rewrite';
    const showNewGroupInput = draft.action === 'create_group';

    const warningHtml = (draft.warnings || []).length > 0
        ? `<div class="blai-clinic-draft-warn">${draft.warnings.map(escapeHtml).join(' · ')}</div>`
        : '';

    const commitBtnLabel = draft.action === 'append_existing' && draft.targetRuleName
        ? `✓ 并入《${draft.targetRuleName}》`
        : '✓ 新建分组并生效';

    return `
        <article class="blai-clinic-card" data-card-index="${cardIndex}">
            <header class="blai-clinic-card-head">
                <div class="blai-clinic-card-titles">
                    ${sourceBadge}
                    <strong>${escapeHtml(proposal.title || '归纳规则建议')}</strong>
                </div>
                <span class="blai-clinic-severity">${escapeHtml(proposal.severityLabel || getOperatorDisplayLabel(draft.operator))}</span>
            </header>

            ${proposal.explanation ? `<p class="blai-clinic-card-explain">${escapeHtml(proposal.explanation)}</p>` : ''}
            ${samplePills ? `<ul class="blai-clinic-sample-list">${samplePills}</ul>` : ''}

            <div class="blai-clinic-draft-grid">
                <label class="blai-clinic-field">
                    <span>目标分组</span>
                    <select class="blai-clinic-draft-group-select" data-card-index="${cardIndex}">
                        ${ruleOptionsHtml}
                    </select>
                </label>

                <label class="blai-clinic-field blai-clinic-new-group-wrap" ${showNewGroupInput ? '' : 'hidden'}>
                    <span>新分组名</span>
                    <input type="text" class="blai-clinic-draft-new-group" data-card-index="${cardIndex}" value="${escapeHtml(draft.newGroupName || '')}" placeholder="输入新规则分组名称">
                </label>

                <label class="blai-clinic-field">
                    <span>执行算子</span>
                    <select class="blai-clinic-draft-operator" data-card-index="${cardIndex}">
                        ${operatorOptionsHtml}
                    </select>
                </label>

                <label class="blai-clinic-field">
                    <span>生效通道</span>
                    <select class="blai-clinic-draft-channel" data-card-index="${cardIndex}">
                        ${channelOptionsHtml}
                    </select>
                </label>

                <label class="blai-clinic-field blai-clinic-field-wide">
                    <span>${draft.mode === 'regex' ? '正则表达式' : '查找词组'}</span>
                    <textarea class="blai-clinic-draft-targets" data-card-index="${cardIndex}" rows="2" placeholder="${draft.operator === 'clause_surgery' ? '附加查找词，或留空仅用下方槽位骨架' : '输入查找词组或正则'}">${escapeHtml(targetsText)}</textarea>
                </label>

                <label class="blai-clinic-field blai-clinic-field-wide blai-clinic-skeleton-wrap" ${showSkeletonField ? '' : 'hidden'}>
                    <span>槽位骨架</span>
                    <textarea class="blai-clinic-draft-skeletons" data-card-index="${cardIndex}" rows="2" placeholder="每行一条，用 + 连接各槽位词组">${escapeHtml(skeletonsText)}</textarea>
                </label>

                <label class="blai-clinic-field blai-clinic-field-wide blai-clinic-replacement-wrap" ${showReplacementField ? '' : 'hidden'}>
                    <span>${draft.operator === 'pattern_unwrap' ? '保留主干' : '候选词池'}</span>
                    <input type="text" class="blai-clinic-draft-replacements" data-card-index="${cardIndex}" value="${escapeHtml(replacementsText)}" placeholder="${draft.operator === 'pattern_unwrap' ? '$1' : '逗号分隔多个候选词'}">
                </label>

                <label class="blai-clinic-field blai-clinic-field-wide blai-clinic-aiprompt-wrap" ${showAiPromptField ? '' : 'hidden'}>
                    <span>单条改写要求</span>
                    <input type="text" class="blai-clinic-draft-aiprompt" data-card-index="${cardIndex}" value="${escapeHtml(draft.aiPromptTemplate || '')}" placeholder="选填，仅在触发副 API 时发给模型参考">
                </label>
            </div>

            ${warningHtml}

            <div class="blai-clinic-preview-box">
                <div class="blai-clinic-preview-head">效果预览</div>
                <div class="blai-clinic-preview-list" data-preview-for="${cardIndex}">
                    ${renderDraftPreviewsHtml(proposal.previews)}
                </div>
            </div>

            <footer class="blai-clinic-card-foot">
                <label class="blai-clinic-skip-dialogue">
                    <input type="checkbox" class="blai-clinic-draft-skip-dialogue" data-card-index="${cardIndex}" ${draft.skipDialogue !== false ? 'checked' : ''}>
                    <span>跳过引号对白</span>
                </label>
                <button type="button" class="blai-clinic-commit-btn" data-card-index="${cardIndex}" ${draft.isValid ? '' : 'disabled'}>
                    ${escapeHtml(commitBtnLabel)}
                </button>
            </footer>
        </article>
    `;
}

export function syncClinicNavBadges(settings = {}) {
    const inbox = ensureSentenceInbox(settings);
    const pendingCount = inbox.filter((item) => item.status !== 'resolved').length;
    const $badges = $('.blai-clinic-pending-pill');
    if (pendingCount > 0) {
        $badges.text(String(pendingCount)).prop('hidden', false);
    } else {
        $badges.text('0').prop('hidden', true);
    }
}

export function refreshSingleProposalPreviewDom(cardIndex, settings = {}) {
    const proposal = clinicRuntimeState.activeProposals[cardIndex];
    if (!proposal || !proposal.draft) return;
    const sim = simulateDraftOnSentences(proposal.sampleSentences, proposal.draft, settings?.rules || []);
    proposal.draft = sim.draft;
    proposal.previews = sim.previews;

    const $card = $(`#blai-clinic-results .blai-clinic-card[data-card-index="${cardIndex}"]`);
    if (!$card.length) return;

    $card.find('.blai-clinic-new-group-wrap').prop('hidden', proposal.draft.action !== 'create_group');
    $card.find('.blai-clinic-skeleton-wrap').prop('hidden', proposal.draft.operator !== 'clause_surgery');
    $card.find('.blai-clinic-replacement-wrap').prop(
        'hidden',
        proposal.draft.operator !== 'pattern_unwrap' && proposal.draft.operator !== 'hash_pool',
    );
    $card.find('.blai-clinic-aiprompt-wrap').prop('hidden', proposal.draft.operator !== 'ai_rewrite');

    $card.find(`[data-preview-for="${cardIndex}"]`).html(renderDraftPreviewsHtml(sim.previews));

    let $warn = $card.find('.blai-clinic-draft-warn');
    if ((sim.draft.warnings || []).length > 0) {
        const warnText = sim.draft.warnings.map(escapeHtml).join(' · ');
        if ($warn.length) $warn.html(warnText);
        else $card.find('.blai-clinic-draft-grid').after(`<div class="blai-clinic-draft-warn">${warnText}</div>`);
    } else {
        $warn.remove();
    }

    const btnLabel = sim.draft.action === 'append_existing' && sim.draft.targetRuleName
        ? `✓ 一键并入《${sim.draft.targetRuleName}》并生效`
        : '✓ 新建规则分组并立即生效';
    $card.find('.blai-clinic-commit-btn')
        .prop('disabled', !sim.draft.isValid)
        .text(btnLabel);
}

export function renderClinicWorkspace(settings = {}) {
    syncClinicNavBadges(settings);
    const $root = $('#blai-clinic-page');
    if (!$root.length) return;

    const inbox = ensureSentenceInbox(settings);
    const pendingItems = inbox.filter((it) => it.status !== 'resolved');
    const resolvedItems = inbox.filter((it) => it.status === 'resolved');

    $('#blai-clinic-pending-count').text(String(pendingItems.length));
    $('#blai-clinic-resolved-count').text(String(resolvedItems.length));
    $('#blai-clinic-all-count').text(String(inbox.length));

    $root.find('[data-clinic-filter]').each(function() {
        const f = String($(this).attr('data-clinic-filter') || 'pending');
        $(this).toggleClass('is-active', f === clinicRuntimeState.inboxFilter);
    });

    // Busy / status bar
    const $status = $('#blai-clinic-status-bar');
    if (clinicRuntimeState.isAnalyzing) {
        $status
            .attr('data-tone', 'busy')
            .prop('hidden', false)
            .html(`
                <span><i class="fas fa-spinner fa-spin" aria-hidden="true"></i> ${escapeHtml(clinicRuntimeState.statusMessage || '正在调用副 API 理解净化工坊机制并归纳病句共性…')}</span>
                <button type="button" id="blai-clinic-cancel-ai" class="blai-clinic-inline-btn">取消请求</button>
            `);
    } else if (clinicRuntimeState.statusMessage) {
        $status
            .attr('data-tone', clinicRuntimeState.statusTone || 'info')
            .prop('hidden', false)
            .html(`<span>${escapeHtml(clinicRuntimeState.statusMessage)}</span>`);
    } else {
        $status.prop('hidden', true).empty();
    }

    $('#blai-clinic-ai-single-btn, #blai-clinic-ai-cluster-btn').prop('disabled', clinicRuntimeState.isAnalyzing);

    // Hydrate saved last analysis if runtime proposals empty
    if (clinicRuntimeState.activeProposals.length === 0
        && Array.isArray(settings.clinicLastAnalysis)
        && settings.clinicLastAnalysis.length > 0) {
        clinicRuntimeState.activeProposals = settings.clinicLastAnalysis;
    }

    // Existing coverage findings + proposal cards
    const findingsHtml = (clinicRuntimeState.existingFindings || []).length > 0
        ? `<div class="blai-clinic-existing-box">
                <div class="blai-clinic-existing-title">现有规则命中诊断</div>
                ${clinicRuntimeState.existingFindings.map((f) => `
                    <div class="blai-clinic-existing-row">
                        <strong>${escapeHtml(f.label)}</strong>
                        <span>${escapeHtml(f.detail)}</span>
                    </div>
                `).join('')}
           </div>`
        : '';

    const overviewHtml = clinicRuntimeState.overviewText
        ? `<div class="blai-clinic-overview-banner">${escapeHtml(clinicRuntimeState.overviewText)}</div>`
        : '';

    const cardsHtml = clinicRuntimeState.activeProposals
        .map((p, idx) => renderProposalCardHtml(p, idx, settings?.rules || []))
        .join('');

    const $resultsSection = $('#blai-clinic-results-section');
    if (findingsHtml || overviewHtml || cardsHtml) {
        $resultsSection.prop('hidden', false);
        $('#blai-clinic-results').html(overviewHtml + findingsHtml + cardsHtml);
    } else {
        $resultsSection.prop('hidden', true);
        $('#blai-clinic-results').empty();
    }

    // Inbox items list
    const filteredList = clinicRuntimeState.inboxFilter === 'resolved'
        ? resolvedItems
        : (clinicRuntimeState.inboxFilter === 'all' ? inbox : pendingItems);

    const $inboxList = $('#blai-clinic-inbox-list');
    if (filteredList.length === 0) {
        const emptyText = clinicRuntimeState.inboxFilter === 'resolved'
            ? '暂无已归档病句。当你将归纳出的规则一键入库后，对应病句会自动移入此处。'
            : '病句框还是空的。平时看文遇到“读着别扭但说不上哪不对”的句子，随手丢进来（不会立刻改文）；积攒几句后点上方「✨ AI 批量聚类归纳」，就能找出高频套路并一键生成规则！';
        $inboxList.html(`<div class="blai-clinic-empty">${escapeHtml(emptyText)}</div>`);
        return;
    }

    const rowsHtml = filteredList.map((item) => {
        const isResolved = item.status === 'resolved';
        const sourceTag = item.sourceLabel
            ? `<span class="blai-clinic-item-source">${escapeHtml(item.sourceLabel)}</span>`
            : '';
        const noteTag = item.note
            ? `<span class="blai-clinic-item-note">备注：${escapeHtml(item.note)}</span>`
            : '';
        return `
            <div class="blai-clinic-inbox-row ${isResolved ? 'is-resolved' : ''}" data-inbox-id="${escapeHtml(item.id)}">
                <div class="blai-clinic-inbox-main">
                    <div class="blai-clinic-inbox-meta">
                        <span class="blai-clinic-item-status ${isResolved ? 'is-done' : ''}">${isResolved ? '已归档' : '待归纳'}</span>
                        ${sourceTag}
                        ${noteTag}
                    </div>
                    <div class="blai-clinic-inbox-text">${escapeHtml(item.text)}</div>
                </div>
                <div class="blai-clinic-inbox-actions">
                    <button type="button" class="blai-clinic-inline-btn blai-clinic-item-local" data-id="${escapeHtml(item.id)}" title="本地秒级拆解此句">⚡ 快识</button>
                    <button type="button" class="blai-clinic-inline-btn blai-clinic-item-ai" data-id="${escapeHtml(item.id)}" title="让副 API 深度拆解此句">✨ AI拆解</button>
                    <button type="button" class="blai-clinic-inline-btn blai-clinic-item-toggle" data-id="${escapeHtml(item.id)}">${isResolved ? '移回待归纳' : '归档'}</button>
                    <button type="button" class="blai-clinic-inline-btn is-danger blai-clinic-item-del" data-id="${escapeHtml(item.id)}" aria-label="删除">删除</button>
                </div>
            </div>
        `;
    }).join('');

    $inboxList.html(rowsHtml);
}
