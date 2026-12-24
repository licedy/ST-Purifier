/**
 * Owns Rules/Rule Search/editor DOM projection and transient editor presentation state.
 * It does not persist rule mutations.
 */
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { rulesUiState, markRulesUiDirty } from './state.js';
import {
    getOperatorDisplayLabel,
    isRuleActivationWarningEnabled,
    normalizeSubRuleGovernance,
    parseInputToWords,
} from './model.js';
import { safeHtml } from '../ui/html.js';

function formatReplacementCandidatePreview(value) {
    const normalized = String(value ?? '').replace(/\r/g, '');
    return normalized ? safeHtml(normalized).replace(/\n/g, ' ↵ ') : '【直接删除】';
}

function formatReplacementPreview(replacements, mode = 'text') {
    if (!Array.isArray(replacements) || replacements.length === 0) return '【直接删除】';
    if (mode === 'regex') {
        return replacements.map((value) => `〔${formatReplacementCandidatePreview(value)}〕`).join(' / ');
    }
    return replacements.map(formatReplacementCandidatePreview).join(', ');
}

function getRewriteMode(sub) {
    return sub?.rewriteMode === 'ai' ? 'ai' : 'program';
}

function normalizeReplacementList(replacements) {
    return Array.isArray(replacements) ? replacements.map((value) => String(value ?? '')) : [];
}

function getRulePreviewTagText(mode = 'text') {
    if (mode === 'regex') return '正则';
    if (mode === 'simple') return '简易';
    return '词组';
}

function buildGovernanceBadgesHtml(sub = {}, badgeClass = 'blai-mapping-badge', maxCount = 6) {
    const gov = normalizeSubRuleGovernance(sub);
    const items = [{ text: getOperatorDisplayLabel(gov.operator), extra: '' }];
    if (!gov.isSmartAi) {
        if (gov.channel === 'prompt') items.push({ text: '仅提示词', extra: 'blai-gov-badge-prompt' });
        else if (gov.channel === 'display') items.push({ text: '仅显示', extra: '' });
    } else if (gov.aiScope === 'full_passage') {
        items.push({ text: '仅全篇', extra: 'blai-gov-badge-monitor' });
    }
    if (gov.operator === 'clause_surgery') items.push({ text: `≤${gov.maxClauseLen}字`, extra: '' });
    if (gov.aiUpgrade) items.push({ text: gov.aiScope === 'full_passage' ? '兼容AI(全篇)' : '兼容AI', extra: '' });
    if (gov.skipDialogue) items.push({ text: '跳对白', extra: '' });
    if (gov.protectWords.length > 0) items.push({ text: `保护词×${gov.protectWords.length}`, extra: '' });

    return items.slice(0, maxCount)
        .map((item) => `<span class="${badgeClass}${item.extra ? ` ${item.extra}` : ''}">${item.text}</span>`)
        .join('');
}

function getRuleSourcePreviewText(sub = {}) {
    const mode = sub.mode || 'text';
    const targets = Array.isArray(sub.targets) ? sub.targets.filter(Boolean) : [];
    const skeletons = Array.isArray(sub.skeletons) ? sub.skeletons : [];
    if (targets.length > 0 && skeletons.length > 0) {
        const targetPreview = safeHtml(targets.join(mode === 'text' ? ', ' : ' | '));
        const activeSkCount = skeletons.filter((sk) => sk && sk.enabled !== false).length;
        return `${targetPreview} · 含 ${activeSkCount}/${skeletons.length} 组骨架`;
    }
    if (targets.length > 0) {
        return safeHtml(targets.join(mode === 'text' ? ', ' : ' | '));
    }
    if (skeletons.length > 0) {
        const specs = skeletons
            .map((sk) => (typeof sk === 'string' ? sk : (sk?.spec || sk?.label || '')))
            .filter(Boolean);
        return safeHtml(specs.join(' | ')) || '（槽位骨架）';
    }
    return '（空）';
}

function getRuleSearchMenuKey(ruleIndex, subRuleIndex) {
    return `${ruleIndex}:${subRuleIndex}`;
}

function buildRuleSearchHaystack(sub = {}) {
    const mode = sub.mode || 'text';
    const remark = String(sub.remark || '');
    const targets = Array.isArray(sub.targets) ? sub.targets.join(mode === 'text' ? ' ' : '\n') : '';
    const replacements = Array.isArray(sub.replacements) ? sub.replacements.join('\n') : '';
    const skeletons = Array.isArray(sub.skeletons)
        ? sub.skeletons.map((sk) => (typeof sk === 'string' ? sk : `${sk?.label || ''} ${sk?.spec || ''}`)).join('\n')
        : '';
    return `${remark}\n${targets}\n${replacements}\n${skeletons}`.toLowerCase();
}

function buildRuleSearchResults(keyword) {
    const normalizedKeyword = String(keyword || '').trim().toLowerCase();
    if (!normalizedKeyword) return [];

    const { extension_settings } = getAppContext();
    const rules = extension_settings?.[extensionName]?.rules || [];
    const results = [];

    rules.forEach((rule, ruleIndex) => {
        (rule.subRules || []).forEach((sub, subRuleIndex) => {
            if (!buildRuleSearchHaystack(sub).includes(normalizedKeyword)) return;
            const gov = normalizeSubRuleGovernance(sub);
            results.push({
                key: getRuleSearchMenuKey(ruleIndex, subRuleIndex),
                ruleIndex,
                subRuleIndex,
                groupName: safeHtml(rule.name || `合集 ${ruleIndex + 1}`),
                tagText: getOperatorDisplayLabel(gov.operator),
                sourcePreview: getRuleSourcePreviewText(sub),
                replacementPreview: formatWorkbenchOutcomeText(sub),
                isEnabled: rule.enabled !== false && sub.enabled !== false,
            });
        });
    });

    return results;
}

function getRegexReplacementEditIndex() {
    const rawIndex = Number($('#blai-modal-sub-rep').data('regex-edit-index'));
    return Number.isInteger(rawIndex) ? rawIndex : -1;
}

function getRegexReplacementChipValues() {
    return $('#blai-modal-sub-regex-list').children('.blai-regex-replacement-chip').map(function() {
        return String($(this).data('value') ?? '');
    }).get();
}

function buildRegexReplacementChip(value = '') {
    const normalizedValue = String(value ?? '');
    const preview = formatReplacementCandidatePreview(normalizedValue);
    const $chip = $(`
        <div class="blai-regex-replacement-chip" data-index="0">
            <button type="button" class="blai-regex-replacement-chip-main" data-index="0" title="点击编辑替换项"></button>
            <button type="button" class="blai-regex-replacement-chip-remove" data-index="0" title="删除替换项">
                <i class="fas fa-times"></i>
            </button>
        </div>
    `);
    $chip.data('value', normalizedValue);
    $chip.find('.blai-regex-replacement-chip-main').html(preview).attr('title', normalizedValue || '点击编辑替换项');
    return $chip;
}

function appendRegexReplacementInputs(values = [], options = {}) {
    const normalizedValues = normalizeReplacementList(values);
    const { sync = true } = options;
    if (normalizedValues.length === 0) return $();

    const $container = $('#blai-modal-sub-regex-list');
    const fragment = document.createDocumentFragment();
    const nodes = [];
    normalizedValues.forEach((value) => {
        const node = buildRegexReplacementChip(value)[0];
        nodes.push(node);
        fragment.appendChild(node);
    });
    $container.append(fragment);
    if (sync) syncRegexReplacementInputState();
    return $(nodes);
}

function syncRegexReplacementInputState() {
    const $container = $('#blai-modal-sub-regex-list');
    const $textarea = $('#blai-modal-sub-rep');
    $container.children('.blai-regex-replacement-empty').remove();
    const $items = $container.children('.blai-regex-replacement-chip');
    let editIndex = getRegexReplacementEditIndex();
    if (editIndex >= $items.length) {
        editIndex = -1;
        $textarea.data('regex-edit-index', -1);
    }
    $items.each((index, element) => {
        const $element = $(element);
        $element.attr('data-index', index);
        $element.toggleClass('is-active', index === editIndex);
        $element.find('.blai-regex-replacement-chip-main').attr('data-index', index);
        $element.find('.blai-regex-replacement-chip-remove').attr('data-index', index);
    });
    const isEditing = editIndex >= 0;
    const defaultPlaceholder = String($textarea.data('regex-default-placeholder') || '');
    const editPlaceholder = String($textarea.data('regex-edit-placeholder') || defaultPlaceholder);
    const isRegexEditorVisible = !$('#blai-modal-sub-regex-actions').prop('hidden');
    if ($items.length === 0 && isRegexEditorVisible) {
        $container.append(`
            <div class="blai-regex-replacement-empty" aria-live="polite">
                <i class="fas fa-eraser"></i>
                <span>未添加替换项，命中后将直接删除。</span>
            </div>
        `);
    }
    $container.prop('hidden', $items.length === 0 && !isRegexEditorVisible);
    $('#blai-modal-sub-regex-recognize').text(isEditing ? '更新替换项' : '按行识别');
    $textarea.attr('placeholder', isEditing ? editPlaceholder : defaultPlaceholder);
}

export function clearRuleSearchEditFlow() {
    rulesUiState.searchEditFlow.active = false;
    rulesUiState.searchEditFlow.returnMode = '';
    rulesUiState.searchEditFlow.ruleIndex = -1;
    rulesUiState.searchEditFlow.subRuleIndex = -1;
}

export function resetRuleSearchState() {
    rulesUiState.ruleSearchKeyword = '';
    rulesUiState.ruleSearchDraftKeyword = '';
    rulesUiState.ruleSearchHasSearched = false;
    rulesUiState.ruleSearchExpandedMenuKey = '';
    clearRuleSearchEditFlow();
}

export function syncRuleSearchInputUi(options = {}) {
    const { syncValue = false } = options;
    const draftKeyword = String(rulesUiState.ruleSearchDraftKeyword || '');
    const $input = $('#blai-rule-search-input');
    const $field = $input.closest('.blai-rule-search-field');
    const $clear = $('#blai-rule-search-clear');
    if (syncValue && $input.length) $input.val(draftKeyword);
    const hasValue = draftKeyword.length > 0;
    $field.toggleClass('has-value', hasValue);
    $clear.prop('hidden', !hasValue).toggleClass('is-visible', hasValue);
}

export function renderRuleSearchModal() {
    const $body = $('#blai-rule-search-body');
    if (!$body.length) return;

    const keyword = String(rulesUiState.ruleSearchKeyword || '').trim();
    syncRuleSearchInputUi();

    if (!rulesUiState.ruleSearchHasSearched || !keyword) {
        $body.html(`
            <div class="blai-rule-search-empty">
                <div class="blai-rule-search-empty-icon"><i class="fas fa-magnifying-glass"></i></div>
                <div class="blai-rule-search-empty-title">请输入关键词</div>
                <div class="blai-rule-search-empty-text">支持搜索查找词、槽位骨架、替换词与备注说明</div>
            </div>
        `);
        return;
    }

    const results = buildRuleSearchResults(keyword);
    if (results.length === 0) {
        $body.html(`
            <div class="blai-rule-search-empty">
                <div class="blai-rule-search-empty-icon"><i class="fas fa-circle-info"></i></div>
                <div class="blai-rule-search-empty-title">未找到匹配规则</div>
                <div class="blai-rule-search-empty-text">请尝试缩短关键词或检索槽位词根</div>
            </div>
        `);
        return;
    }

    const html = results.map((item) => {
        const menuHtml = rulesUiState.ruleSearchExpandedMenuKey === item.key
            ? `
                <div class="blai-rule-search-menu">
                    <button type="button" class="blai-rule-search-menu-item" data-action="group" data-rule-index="${item.ruleIndex}" data-subrule-index="${item.subRuleIndex}">
                        分组详情
                    </button>
                    <button type="button" class="blai-rule-search-menu-item" data-action="subrule" data-rule-index="${item.ruleIndex}" data-subrule-index="${item.subRuleIndex}">
                        编辑条目
                    </button>
                </div>
            `
            : '';

        return `
            <div class="blai-rule-search-result-card ${item.isEnabled ? '' : 'blai-is-disabled'}" data-rule-index="${item.ruleIndex}" data-subrule-index="${item.subRuleIndex}">
                <div class="blai-rule-search-result-head">
                    <div class="blai-rule-search-result-group">
                        <i class="fas fa-folder-open"></i>
                        所属分组：${item.groupName}
                    </div>
                    <div class="blai-rule-search-menu-wrap">
                        <button type="button" class="blai-icon-btn blai-rule-search-menu-toggle" data-key="${item.key}" title="更多操作">
                            <i class="fas fa-ellipsis"></i>
                        </button>
                        ${menuHtml}
                    </div>
                </div>
                <div class="blai-rule-search-result-preview">
                    <span class="blai-tag">${item.tagText}</span>
                    <span class="blai-source">${item.sourcePreview}</span>
                    <i class="fas fa-arrow-right blai-arrow"></i>
                    <span class="blai-target">${item.replacementPreview}</span>
                </div>
            </div>
        `;
    }).join('');

    $body.html(`<div class="blai-rule-search-results">${html}</div>`);
}

export function openRuleSearchModal() {
    syncRuleSearchInputUi({ syncValue: true });
    renderRuleSearchModal();
    $('#blai-rule-search-modal').css('display', 'flex').hide().fadeIn(150);
    window.setTimeout(() => {
        $('#blai-rule-search-input').trigger('focus');
    }, 20);
}

export function closeRuleSearchModal(options = {}) {
    const { reset = false } = options;
    if (reset) {
        resetRuleSearchState();
        syncRuleSearchInputUi({ syncValue: true });
        renderRuleSearchModal();
    }
    $('#blai-rule-search-modal').fadeOut(150);
}

export function focusLatestRuleCard() {
    const container = document.getElementById('blai-home-rule-grid');
    if (!container) return;

    const cards = container.querySelectorAll('.blai-home-card');
    const latestCard = cards[cards.length - 1];
    if (!latestCard) return;

    const containerRect = container.getBoundingClientRect();
    const cardRect = latestCard.getBoundingClientRect();
    const isVisible = cardRect.top >= containerRect.top && cardRect.bottom <= containerRect.bottom;

    if (!isVisible) {
        latestCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    latestCard.classList.remove('blai-highlight-flash');
    void latestCard.offsetWidth;
    latestCard.classList.add('blai-highlight-flash');

    window.setTimeout(() => {
        latestCard.classList.remove('blai-highlight-flash');
    }, 1600);
}

export function addRegexReplacementInput(value = '') {
    return appendRegexReplacementInputs([value]).eq(0);
}

export function removeRegexReplacementInput(index) {
    const normalizedIndex = Number(index);
    const $items = $('#blai-modal-sub-regex-list').children('.blai-regex-replacement-chip');
    if (!Number.isInteger(normalizedIndex) || normalizedIndex < 0 || normalizedIndex >= $items.length) return;
    const currentEditIndex = getRegexReplacementEditIndex();
    $items.eq(normalizedIndex).remove();
    if (currentEditIndex === normalizedIndex) {
        $('#blai-modal-sub-rep').data('regex-edit-index', -1);
    } else if (currentEditIndex > normalizedIndex) {
        $('#blai-modal-sub-rep').data('regex-edit-index', currentEditIndex - 1);
    }
    syncRegexReplacementInputState();
}

export function startEditingRegexReplacementInput(index) {
    const normalizedIndex = Number(index);
    const values = getRegexReplacementChipValues();
    if (!Number.isInteger(normalizedIndex) || normalizedIndex < 0 || normalizedIndex >= values.length) return false;
    $('#blai-modal-sub-rep').val(values[normalizedIndex]).data('regex-edit-index', normalizedIndex);
    syncRegexReplacementInputState();
    return true;
}

export function recognizeRegexReplacementInput() {
    const $textarea = $('#blai-modal-sub-rep');
    const draft = String($textarea.val() ?? '');
    if (draft.trim() === '') return { ok: false, reason: 'empty' };

    const editIndex = getRegexReplacementEditIndex();
    const $items = $('#blai-modal-sub-regex-list').children('.blai-regex-replacement-chip');
    if (editIndex >= 0 && editIndex < $items.length) {
        const $item = $items.eq(editIndex);
        $item.data('value', draft);
        $item.find('.blai-regex-replacement-chip-main')
            .html(formatReplacementCandidatePreview(draft))
            .attr('title', draft || '点击编辑替换项');
        $textarea.val('').data('regex-edit-index', -1);
        syncRegexReplacementInputState();
        return { ok: true, mode: 'update' };
    }

    const lines = draft.replace(/\r/g, '').split('\n').map((line) => (line.trim() === '' ? '' : line));
    if (lines.length === 0) return { ok: false, reason: 'empty' };
    appendRegexReplacementInputs(lines, { sync: false });
    $textarea.val('').data('regex-edit-index', -1);
    syncRegexReplacementInputState();
    return { ok: true, mode: 'append', count: lines.length };
}

export function hasPendingRegexReplacementInput() {
    const draft = String($('#blai-modal-sub-rep').val() ?? '');
    if (draft.trim() === '') return false;
    const editIndex = getRegexReplacementEditIndex();
    const values = getRegexReplacementChipValues();
    return editIndex < 0 || editIndex >= values.length || draft !== values[editIndex];
}

export function setSingleRuleReplacementEditor(mode, replacements = []) {
    const normalized = normalizeReplacementList(replacements);
    const isRegexMode = mode === 'regex';
    const $textarea = $('#blai-modal-sub-rep');
    const $actions = $('#blai-modal-sub-regex-actions');
    const $list = $('#blai-modal-sub-regex-list');
    $textarea.data('regex-edit-index', -1);

    if (isRegexMode) {
        $textarea.val('');
        $list.empty();
        appendRegexReplacementInputs(normalized, { sync: false });
        $actions.prop('hidden', false);
        syncRegexReplacementInputState();
        return;
    }

    $list.empty().prop('hidden', true);
    $actions.prop('hidden', true);
    $textarea
        .val(normalized.join(mode === 'text' ? ', ' : '\n'))
        .removeData('regex-default-placeholder')
        .removeData('regex-edit-placeholder');
}

export function getSingleRuleReplacementValues(mode) {
    if (mode === 'regex') {
        return getRegexReplacementChipValues();
    }

    const rawValue = String($('#blai-modal-sub-rep').val() ?? '');
    return parseInputToWords(rawValue, mode === 'text' ? 'text' : 'regex', { isTarget: false });
}

function getWorkbenchSubruleMetaParts(sub = {}) {
    const mode = sub.mode || 'text';
    const gov = normalizeSubRuleGovernance(sub);
    const parts = [getOperatorDisplayLabel(gov.operator)];
    if (mode === 'regex') parts.push('正则');
    else if (mode === 'simple') parts.push('组合');
    if (gov.operator === 'clause_surgery') {
        parts.push(`≤${gov.maxClauseLen}字`);
    }
    if (gov.isSmartAi && gov.aiScope === 'full_passage') {
        parts.push('仅全篇');
    }
    if (gov.aiUpgrade) {
        parts.push(gov.aiScope === 'full_passage' ? '兼容AI(全篇)' : '兼容AI');
    }
    if (gov.skipDialogue) parts.push('跳对白');
    if (gov.protectWords.length > 0) parts.push(`保护×${gov.protectWords.length}`);
    return parts;
}

function formatObfuscateOutcomeLabel(gov) {
    switch (gov.obfuscateMode) {
        case 'homophone_mix':
            return '同音字混合避敏';
        case 'pinyin_plain':
            return '无调拼音避敏';
        case 'pinyin_tone':
            return '带调拼音避敏';
        case 'pinyin_initial':
            return '拼音首字母避敏';
        case 'separator_dot':
        default:
            return `插符避敏（A${safeHtml(gov.obfuscateSeparator || '·')}B）`;
    }
}

function formatWorkbenchOutcomeText(sub = {}) {
    const mode = sub.mode || 'text';
    const gov = normalizeSubRuleGovernance(sub);
    if (gov.isSmartAi) {
        return gov.aiScope === 'full_passage'
            ? '全篇润色改写 · 关自动进智能监控'
            : '智能改写 · 关自动进智能监控';
    }
    if (gov.operator === 'clause_surgery') {
        return gov.channel === 'prompt'
            ? '仅提示词 · 短句整句切除 + 主语继承'
            : '短句整句切除 · 主语继承 · 句尾升格';
    }
    if (gov.operator === 'obfuscate') {
        return formatObfuscateOutcomeLabel(gov);
    }

    const replacements = Array.isArray(sub.replacements) ? sub.replacements : [];
    const nonEmpty = replacements.map((item) => String(item ?? '').replace(/\r/g, '').trim()).filter(Boolean);
    if (gov.operator === 'word_delete' || replacements.length === 0 || nonEmpty.length === 0) {
        if (gov.channel === 'prompt') return '仅提示词 · 静默剥离';
        return gov.clauseSurgery ? '直接剥离 · 边界标点缝合' : '直接删除';
    }
    if (gov.operator === 'pattern_unwrap' || (replacements.length === 1 && mode === 'regex' && /\$\d/.test(String(replacements[0] ?? '')))) {
        const single = String(nonEmpty[0] ?? replacements[0] ?? '').replace(/\r/g, '').trim();
        if (single === '$1') return '→ 拆壳保留核心主干 ($1)';
        return `→ 句壳重组 (${safeHtml(single)})`;
    }
    if (replacements.length === 1) {
        const single = String(replacements[0] ?? '').replace(/\r/g, '').trim();
        return `→ ${safeHtml(single.replace(/\n/g, ' ↵ '))}`;
    }
    const sample = nonEmpty.slice(0, 3).map((item) => safeHtml(item.replace(/\n/g, ' ↵ '))).join(' / ');
    const hasEmptyOption = nonEmpty.length < replacements.length;
    const suffix = nonEmpty.length > 3 ? ` 等 ${replacements.length} 项` : (hasEmptyOption ? ` 等 ${replacements.length} 项(含删)` : '');
    const verb = gov.pickStrategy === 'hash' ? '稳定轮换 → ' : '随机选取 → ';
    return `${verb}${sample}${suffix}`;
}

function matchesWorkbenchCategory(sub = {}, category = 'all') {
    if (!category || category === 'all') return true;
    const gov = normalizeSubRuleGovernance(sub);
    switch (category) {
        case 'clause_surgery':
            return gov.operator === 'clause_surgery';
        case 'word_delete':
        case 'clean':
            return gov.operator === 'word_delete' && !gov.isSmartAi && gov.channel !== 'prompt';
        case 'pattern_unwrap':
            return gov.operator === 'pattern_unwrap';
        case 'hash_pool':
        case 'hash':
            return gov.operator === 'hash_pool' && !gov.isSmartAi;
        case 'obfuscate':
            return gov.operator === 'obfuscate';
        case 'density':
            return gov.densityGate.enabled === true;
        case 'prompt':
            return !gov.isSmartAi && gov.channel === 'prompt';
        case 'monitor':
            return gov.isSmartAi;
        case 'ai':
            return gov.isSmartAi || gov.aiUpgrade === true;
        default:
            return true;
    }
}

function summarizeGroupWorkbenchMeta(subRules = []) {
    if (!Array.isArray(subRules) || subRules.length === 0) return '0 条';
    const parts = [`${subRules.length} 条`];
    const operatorSet = new Set();
    let allPrompt = true;
    let allSmartAi = true;
    let skipDialogueCount = 0;

    subRules.forEach((sub) => {
        const gov = normalizeSubRuleGovernance(sub);
        operatorSet.add(gov.operator);
        if (gov.isSmartAi || gov.channel !== 'prompt') allPrompt = false;
        if (!gov.isSmartAi) allSmartAi = false;
        if (gov.skipDialogue) skipDialogueCount += 1;
    });

    if (allSmartAi) {
        parts.push('智能改写');
    } else if (allPrompt) {
        parts.push('仅提示词');
    } else {
        for (const op of operatorSet) {
            parts.push(getOperatorDisplayLabel(op));
            if (parts.length >= 3) break;
        }
    }
    if (skipDialogueCount === subRules.length && parts.length < 4) parts.push('跳对白');
    return parts.slice(0, 3).join(' · ');
}

function getChannelCycleDescriptor(channel) {
    if (channel === 'prompt') {
        return { label: '仅提示词', next: 'display', className: 'is-prompt', title: '当前：屏幕保留原文，仅发给主模型的提示词中洗净（点击切换为：仅显示）' };
    }
    if (channel === 'display') {
        return { label: '仅显示', next: 'both', className: 'is-display', title: '当前：仅改屏幕显示，发给主模型的提示词保留原文（点击切换为：显示+提示词）' };
    }
    return { label: '显示+提示词', next: 'prompt', className: 'is-both', title: '当前：屏幕显示与发给主模型的提示词同时净化（点击切换为：仅提示词）' };
}

function buildInlineClauseSurgeryBarHtml(ruleIndex, subIdx, gov) {
    if (gov.operator !== 'clause_surgery') return '';
    const skeletonButtonsHtml = gov.skeletons.map((sk, skIdx) => {
        const skEnabled = sk.enabled !== false;
        const label = safeHtml(sk.label || `骨架 ${skIdx + 1}`);
        const specTitle = safeHtml(sk.spec || '');
        return `<button type="button" class="blai-wb-skeleton-toggle ${skEnabled ? 'is-on' : 'is-off'}" data-rule-index="${ruleIndex}" data-subrule-index="${subIdx}" data-skeleton-index="${skIdx}" aria-pressed="${String(skEnabled)}" title="${specTitle}">${label}</button>`;
    }).join('');

    return `
        <div class="blai-wb-clause-bar" aria-label="分句手术刀快捷调节">
            <label class="blai-wb-clause-len-field" title="仅当独立分句净字数不超过此上限且不含动作介词保护字时，才整句切除">
                <span>短句上限</span>
                <input type="number" class="blai-wb-clause-maxlen" data-rule-index="${ruleIndex}" data-subrule-index="${subIdx}" min="6" max="40" step="1" value="${gov.maxClauseLen}" aria-label="短句净字数上限">
                <span>字</span>
            </label>
            ${skeletonButtonsHtml ? `<div class="blai-wb-skeleton-list" role="group" aria-label="组合槽位骨架独立开关">${skeletonButtonsHtml}</div>` : ''}
        </div>
    `;
}

export function syncWorkbenchFilterControlsUi(summaryText = '') {
    const keyword = String(rulesUiState.inlineFilterKeyword || '');
    const category = String(rulesUiState.inlineFilterCategory || 'all');
    const $input = $('#blai-inline-rule-search');
    if ($input.length && !$input.is(':focus') && String($input.val() || '') !== keyword) {
        $input.val(keyword);
    }
    $('#blai-inline-rule-search-clear').prop('hidden', keyword.length === 0);
    $('#blai-purifier-popup .blai-wb-filter-tab').each(function() {
        const tabKey = String($(this).attr('data-rule-filter') || 'all');
        $(this).toggleClass('is-active', tabKey === category).attr('aria-selected', String(tabKey === category));
    });
    const allExpanded = rulesUiState.allGroupsExpanded === true;
    const $expandBtn = $('#blai-expand-all-groups-btn');
    if ($expandBtn.length) {
        $expandBtn
            .toggleClass('blai-active', allExpanded)
            .attr('aria-pressed', String(allExpanded));
        $expandBtn.find('i')
            .toggleClass('fa-angles-up', allExpanded)
            .toggleClass('fa-angles-down', !allExpanded);
        $expandBtn.find('span').text(allExpanded ? '收起全部' : '展开全部');
    }
    if (summaryText) {
        $('#blai-wb-filter-summary').text(summaryText);
    }
}

export function renderTags() {
    const container = $('#blai-home-rule-grid');
    if (!container.length) return;
    if (!rulesUiState.rulesUiDirty && container.children().length > 0) return;

    const { extension_settings } = getAppContext();
    const rules = extension_settings[extensionName]?.rules || [];
    const filterKeyword = String(rulesUiState.inlineFilterKeyword || '').trim().toLowerCase();
    const filterCategory = String(rulesUiState.inlineFilterCategory || 'all');
    const isFiltering = filterKeyword.length > 0 || filterCategory !== 'all';
    const expandedSet = new Set(Array.isArray(rulesUiState.expandedGroupIndexes) ? rulesUiState.expandedGroupIndexes : []);

    let visibleGroupsCount = 0;
    let visibleSubRulesCount = 0;

    const html = rules.map((r, i) => {
        const rawName = String(r.name || '').trim();
        const name = safeHtml(rawName) || `未命名规则组 ${i + 1}`;
        const subRules = Array.isArray(r.subRules) ? r.subRules : [];
        const groupNameMatches = filterKeyword.length > 0 && rawName.toLowerCase().includes(filterKeyword);

        const indexedSubRules = subRules.map((sub, subIdx) => ({ sub, subIdx })).filter(({ sub }) => {
            if (!matchesWorkbenchCategory(sub, filterCategory)) return false;
            if (!filterKeyword) return true;
            if (groupNameMatches) return true;
            return buildRuleSearchHaystack(sub).includes(filterKeyword);
        });

        if (isFiltering && indexedSubRules.length === 0) {
            return '';
        }

        visibleGroupsCount += 1;
        visibleSubRulesCount += indexedSubRules.length;

        const maxPreview = 4;
        const isGroupExpanded = isFiltering || rulesUiState.allGroupsExpanded === true || expandedSet.has(i);
        const shownEntries = isGroupExpanded ? indexedSubRules : indexedSubRules.slice(0, maxPreview);
        const hiddenCount = Math.max(0, indexedSubRules.length - shownEntries.length);

        const subRulesHtml = shownEntries.map(({ sub, subIdx }) => {
            const mode = sub.mode || 'text';
            const gov = normalizeSubRuleGovernance(sub);
            const remark = String(sub.remark || '').trim();
            const sourcePreview = getRuleSourcePreviewText(sub);
            const primaryTitle = remark ? safeHtml(remark) : sourcePreview;
            const hasDistinctSource = Boolean(remark) && sourcePreview && sourcePreview !== primaryTitle;
            const metaLine = getWorkbenchSubruleMetaParts(sub).join(' · ');
            const outcomeText = formatWorkbenchOutcomeText(sub);
            const subEnabled = sub.enabled !== false;
            const subCheckedAttr = subEnabled ? 'checked' : '';
            const isCodeLike = mode === 'regex' || mode === 'simple' || gov.skeletons.length > 0;
            const channelCycle = getChannelCycleDescriptor(gov.channel);
            const clauseBarHtml = buildInlineClauseSurgeryBarHtml(i, subIdx, gov);

            const channelControlHtml = gov.isSmartAi
                ? `<span class="blai-wb-channel-btn is-smart-ai" title="${gov.aiScope === 'full_passage' ? '仅在副 API 全篇润色模式生效，关闭自动改写时仅入智能监控' : '智能改写：开启自动改写时副 API 自动重写，关闭时零开销归入智能监控'}">${gov.aiScope === 'full_passage' ? '仅全篇' : '智能监控/AI'}</span>`
                : `<button type="button" class="blai-wb-channel-btn ${channelCycle.className}" data-rule-index="${i}" data-subrule-index="${subIdx}" data-next-channel="${channelCycle.next}" title="${channelCycle.title}">${channelCycle.label}</button>`;

            const sourceSpanHtml = hasDistinctSource
                ? `<span class="blai-wb-expr-src ${isCodeLike ? 'is-mono' : ''}">${sourcePreview}</span>`
                : '';

            return `
                <div class="blai-wb-row-wrap ${subEnabled ? '' : 'blai-is-disabled'}">
                    <div class="blai-wb-row ${subEnabled ? '' : 'blai-is-disabled'}">
                        <label class="blai-wb-row-check" title="${subEnabled ? '点击停用此条目' : '点击启用此条目'}">
                            <input type="checkbox" class="blai-wb-subrule-toggle" data-rule-index="${i}" data-subrule-index="${subIdx}" ${subCheckedAttr}>
                            <span class="blai-wb-row-indicator" aria-hidden="true"></span>
                            <span class="blai-visually-hidden">启停条目 ${primaryTitle}</span>
                        </label>
                        <button type="button" class="blai-wb-row-main" data-rule-index="${i}" data-subrule-index="${subIdx}" title="点击编辑此条目的算子与判定条件">
                            <span class="blai-wb-row-head">
                                <span class="blai-wb-row-title">${primaryTitle}</span>
                                <span class="blai-wb-row-meta">${metaLine}</span>
                            </span>
                            <span class="blai-wb-row-flow ${hasDistinctSource ? '' : 'is-single-line'}">
                                ${sourceSpanHtml}
                                <span class="blai-wb-expr-dst">${outcomeText}</span>
                            </span>
                        </button>
                        <div class="blai-wb-row-side">
                            <span class="blai-wb-row-meta-side" title="${safeHtml(metaLine)}">${metaLine}</span>
                            ${channelControlHtml}
                        </div>
                        <button type="button" class="blai-wb-row-del" data-rule-index="${i}" data-subrule-index="${subIdx}" title="删除此条规则" aria-label="删除此条规则"><i class="fas fa-trash-can" aria-hidden="true"></i></button>
                    </div>
                    ${clauseBarHtml}
                </div>`;
        }).join('');

        const moreHtml = hiddenCount > 0
            ? `<button type="button" class="blai-wb-more-btn blai-card-expand-btn" data-index="${i}">展开其余 ${hiddenCount} 条规则</button>`
            : (indexedSubRules.length > maxPreview && !isFiltering && !rulesUiState.allGroupsExpanded
                ? `<button type="button" class="blai-wb-more-btn blai-card-expand-btn" data-index="${i}">收起规则列表</button>`
                : '');
        const bodyHtml = indexedSubRules.length > 0
            ? `<div class="blai-home-card-body">${subRulesHtml}${moreHtml}</div>`
            : '<div class="blai-home-card-empty">此分组暂无条目，可点右上角「+」直接添加</div>';

        const isEnabled = r.enabled !== false;
        const riskIndicatorHtml = isRuleActivationWarningEnabled(r)
            ? `<i class="fas fa-circle-exclamation blai-rule-risk-indicator blai-home-card-risk"
                  data-index="${i}"
                  title="查看启用提示"
                  aria-label="查看高敏规则组提示"
                  role="button"
                  tabindex="0"></i>`
            : '';
        const expandActionHtml = subRules.length > maxPreview && !isFiltering
            ? `<button class="blai-card-expand-btn blai-home-card-menu" type="button" data-index="${i}" title="${isGroupExpanded ? '收起条目' : '展开全部条目'}" aria-label="${isGroupExpanded ? '收起条目' : '展开全部条目'}"><i class="fas fa-chevron-${isGroupExpanded ? 'up' : 'down'}" aria-hidden="true"></i></button>`
            : '';
        const checkedAttr = isEnabled ? 'checked' : '';
        const groupMetaSummary = isFiltering && indexedSubRules.length !== subRules.length
            ? `命中 ${indexedSubRules.length}/${subRules.length} 条`
            : summarizeGroupWorkbenchMeta(subRules);

        return `
            <article class="blai-home-card ${!isEnabled ? 'blai-is-disabled' : ''}" data-index="${i}">
                <header class="blai-home-card-header">
                    <div class="blai-home-card-heading">
                        <label class="blai-batch-checkbox-label blai-home-selection-control" title="选择此规则分组">
                            <input type="checkbox" class="batch-item-checkbox" data-index="${i}">
                            <span class="blai-home-selection-indicator" aria-hidden="true"></span>
                            <span class="blai-visually-hidden">选择 ${name}</span>
                        </label>
                        <label class="blai-home-enabled-control" title="启用或停用此规则组">
                            <input type="checkbox" class="blai-rule-toggle" data-index="${i}" ${checkedAttr}>
                            <span class="blai-home-enabled-indicator" aria-hidden="true"></span>
                            <span class="blai-home-card-title-wrap">
                                <span class="blai-home-card-title">${name}</span>
                                <span class="blai-home-card-meta">${groupMetaSummary}</span>
                            </span>
                        </label>
                    </div>
                    <div class="blai-home-card-actions">
                        ${riskIndicatorHtml}
                        <button class="blai-card-add-subrule blai-home-card-menu" type="button" data-index="${i}" title="在此分组直接新增条目" aria-label="在此分组直接新增条目"><i class="fas fa-plus" aria-hidden="true"></i></button>
                        ${expandActionHtml}
                        <button class="blai-rule-edit blai-home-card-menu" type="button" data-index="${i}" title="编辑分组名与条目排序" aria-label="编辑分组名与条目排序"><i class="fas fa-sliders" aria-hidden="true"></i></button>
                        <button class="blai-rule-del blai-home-card-menu blai-home-card-del" type="button" data-index="${i}" title="删除此分组" aria-label="删除此分组"><i class="fas fa-trash-can" aria-hidden="true"></i></button>
                    </div>
                </header>
                ${bodyHtml}
            </article>`;
    }).join('');

    const emptyHtml = isFiltering
        ? '<div class="blai-home-empty-state"><i class="fas fa-filter-circle-xmark" aria-hidden="true"></i><strong>没有符合当前筛选条件的规则</strong><span>可清空筛选词或切换回「全部」算子查看</span></div>'
        : '<div class="blai-home-empty-state"><i class="fas fa-folder-open" aria-hidden="true"></i><strong>当前方案暂无规则分组</strong><span>点击「新建分组」或顶栏「恢复默认规则集」载入开箱即用规则库</span></div>';

    container.html(html || emptyHtml);

    const totalSubRuleCount = rules.reduce((count, rule) => count + (Array.isArray(rule?.subRules) ? rule.subRules.length : 0), 0);
    const aiRuleCount = rules.reduce((count, rule) => count + (Array.isArray(rule?.subRules)
        ? rule.subRules.filter((sub) => {
            const gov = normalizeSubRuleGovernance(sub);
            return gov.isSmartAi || gov.aiUpgrade === true;
        }).length
        : 0), 0);
    $('#blai-rule-group-count').text(String(rules.length));
    $('#blai-subrule-total-count').text(String(totalSubRuleCount));
    $('#blai-ai-rule-count').text(String(aiRuleCount));

    const summaryText = isFiltering
        ? `当前筛选命中 ${visibleGroupsCount} 组 · ${visibleSubRulesCount} 条规则`
        : '点击条目编辑底层算子 · 右侧按钮一键切换显示/提示词生效位置';
    syncWorkbenchFilterControlsUi(summaryText);
    markRulesUiDirty(false);
}

export function renderSubrulesToModal() {
    const container = $('#blai-edit-subrules-container');
    if (!container.length) return;
    if (rulesUiState.currentEditingSubrules.length === 0) {
        container.html('<div class="blai-subrule-empty">当前合集没有净化规则，请点击下方按钮新增。</div>');
        return;
    }

    const html = rulesUiState.currentEditingSubrules.map((sub, i) => {
        const mode = sub.mode || 'text';
        const remark = sub.remark ? sub.remark.trim() : '';
        const subEnabled = sub.enabled !== false;
        const checkedAttr = subEnabled ? 'checked' : '';
        const moveUpDisabled = i === 0 ? 'disabled' : '';
        const moveDownDisabled = i === rulesUiState.currentEditingSubrules.length - 1 ? 'disabled' : '';

        const badgeText = mode === 'regex' ? '正则' : mode === 'simple' ? '简易' : '词组';
        const badgeHTML = `<span class="blai-mapping-badge">${badgeText}</span>`;

        const tPreview = getRuleSourcePreviewText(sub);
        const rPreview = formatWorkbenchOutcomeText(sub);
        const govBadges = buildGovernanceBadgesHtml(sub, 'blai-mapping-badge', 6);

        let remarkHTML = '';
        if (remark) {
            remarkHTML = `
                <div class="blai-subrule-remark" style="margin-top: 8px; padding-top: 10px; border-top: 1px dotted color-mix(in srgb, var(--text-main) 35%, color-mix(in srgb, var(--bg-base) 12%, transparent)); font-size: calc(11px * var(--blai-ui-font-scale, 1)); color: var(--text-secondary);">
                    <i class="fas fa-info-circle" style="margin-right: 4px;"></i>${safeHtml(remark)}
                </div>
            `;
        }

        return `
            <div class="blai-subrule-card ${subEnabled ? '' : 'blai-is-disabled'}">
                <div class="blai-subrule-header">
                    <div class="blai-subrule-badges">
                        <label class="blai-checkbox-label blai-subrule-enable-label" title="${subEnabled ? '停用此条规则' : '启用此条规则'}">
                            <input type="checkbox" class="blai-subrule-toggle" data-index="${i}" ${checkedAttr}>
                            <span class="blai-custom-checkbox"></span>
                        </label>
                        ${badgeHTML}
                        ${govBadges}
                    </div>
                    <div class="blai-subrule-btn-group">
                        <button class="blai-move-subrule-up-btn blai-icon-btn" data-index="${i}" title="上移" ${moveUpDisabled}><i class="fas fa-arrow-up"></i></button>
                        <button class="blai-move-subrule-down-btn blai-icon-btn" data-index="${i}" title="下移" ${moveDownDisabled}><i class="fas fa-arrow-down"></i></button>
                        <button class="blai-edit-subrule-btn blai-icon-btn" data-index="${i}" title="独立编辑"><i class="fas fa-pen"></i></button>
                        <button class="blai-del-subrule-btn blai-icon-btn blai-danger-btn" data-index="${i}" title="删除"><i class="fas fa-trash"></i></button>
                        <button class="blai-remark-subrule-btn blai-icon-btn" data-index="${i}" title="快捷修改备注"><i class="fas fa-comment-dots"></i></button>
                    </div>
                </div>
                <div class="blai-subrule-preview">
                    <span class="blai-subrule-preview-source">${tPreview}</span>
                    <i class="fas fa-arrow-right" style="color: var(--text-secondary); font-size: calc(11px * var(--blai-ui-font-scale, 1)); margin: 0 6px;"></i>
                    <span class="blai-subrule-preview-replacement">${rPreview}</span>
                </div>
                ${remarkHTML}
            </div>
        `;
    }).join('');

    container.html(html);
}

export function openSingleRuleModal(index, options = {}) {
    rulesUiState.currentSubruleEditIndex = index;
    let mode = 'simple';
    let tStr = '';
    let replacements = [];
    let remark = '';
    let rewriteMode = 'program';
    let aiPromptTemplate = '';
    let activeSub = null;

    if (index >= 0 && rulesUiState.currentEditingSubrules[index]) {
        const sub = rulesUiState.currentEditingSubrules[index];
        activeSub = sub;
        mode = sub.mode || 'simple';
        tStr = (sub.targets || []).join(mode === 'text' ? ', ' : '\n');
        replacements = Array.isArray(sub.replacements) ? sub.replacements : [];
        remark = sub.remark || '';
        rewriteMode = getRewriteMode(sub);
        aiPromptTemplate = String(sub.aiPromptTemplate || '');
    }

    const gov = normalizeSubRuleGovernance(activeSub || {
        operator: 'hash_pool',
        pickStrategy: 'hash',
        skipDialogue: true,
    });

    $('#blai-subrule-edit-modal .blai-help-tip-box').remove();
    $('#blai-subrule-edit-modal .blai-help-tip-btn').removeClass('is-open').attr('aria-expanded', 'false');

    const modalOp = gov.isSmartAi ? 'ai_rewrite' : gov.operator;
    $('#blai-modal-sub-mode').val(mode).data('current-mode', mode);
    $('#blai-modal-sub-operator').val(modalOp);
    $('#blai-modal-sub-rewrite-mode').val(modalOp === 'ai_rewrite' ? 'ai' : rewriteMode);
    $('#blai-modal-sub-ai-upgrade').prop('checked', gov.aiUpgrade === true);
    $('#blai-modal-sub-ai-upgrade-scope').val(gov.aiScope === 'full_passage' ? 'full_passage' : 'all');
    $('#blai-modal-sub-full-passage-only').prop('checked', gov.isSmartAi && gov.aiScope === 'full_passage');
    $('#blai-modal-sub-target').val(tStr);
    setSingleRuleReplacementEditor(mode, replacements);
    $('#blai-modal-sub-remark').val(remark);
    $('#blai-modal-sub-ai-prompt').val(aiPromptTemplate);

    $('#blai-modal-sub-max-clause-len').val(gov.maxClauseLen);
    $('#blai-modal-sub-guard-chars').val(gov.guardChars.join(', '));
    $('#blai-modal-sub-skeletons').val(gov.skeletons.map((sk) => sk.spec).join('\n'));
    $('#blai-modal-sub-skeletons').data('existing-skeletons', gov.skeletons);

    $('#blai-modal-sub-obfuscate-mode').val(gov.obfuscateMode);
    $('#blai-modal-sub-obfuscate-sep').val(gov.obfuscateSeparator);

    $('#blai-modal-sub-channel').val(gov.channel === 'monitor' ? 'both' : gov.channel);
    $('#blai-modal-sub-pick-strategy').val(gov.pickStrategy);
    $('#blai-modal-sub-skip-dialogue').prop('checked', gov.skipDialogue);
    $('#blai-modal-sub-clause-surgery').prop('checked', gov.clauseSurgery);
    $('#blai-modal-sub-protect-words').val(gov.protectWords.join(', '));
    const shouldOpenGovernanceDrawer = Boolean(activeSub) && (
        gov.aiUpgrade === true
        || (gov.isSmartAi && gov.aiScope === 'full_passage')
        || gov.protectWords.length > 0
    );
    $('#blai-modal-sub-governance').prop('open', shouldOpenGovernanceDrawer);

    const canDelete = index >= 0 && Boolean(rulesUiState.currentEditingSubrules[index]);
    $('#blai-modal-sub-delete').prop('hidden', !canDelete);
    if (typeof options.sampleText === 'string') {
        $('#blai-modal-sub-preview-input').val(options.sampleText);
    } else if (options.keepPreviewSample !== true) {
        $('#blai-modal-sub-preview-input').val('');
    }

    $('#blai-modal-sub-mode').trigger('change');
    $('#blai-modal-sub-operator').trigger('change');
    if (options.hideEditModal === true) $('#blai-rule-edit-modal').hide();
    $('#blai-subrule-edit-modal').css('display', 'flex').hide().fadeIn(150);
}

export function openTransferModal(ruleIndexOrIndexes) {
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName];
    const presets = settings?.presets || {};
    const currentPreset = settings?.activePreset || '';
    const targetNames = Object.keys(presets).filter((name) => name !== currentPreset);
    if (targetNames.length === 0) {
        alert('没有可用的目标存档。请先创建至少一个其他存档。');
        return;
    }

    const indexes = Array.isArray(ruleIndexOrIndexes) ? ruleIndexOrIndexes : [ruleIndexOrIndexes];
    rulesUiState.currentTransferRuleIndexes = indexes
        .map((v) => Number(v))
        .filter((v) => Number.isInteger(v) && v >= 0);
    const $select = $('#blai-transfer-target');
    $select.html(targetNames.map((name) => `<option value="${safeHtml(name)}">${safeHtml(name)}</option>`).join(''));
    $('#blai-rule-transfer-modal').css('display', 'flex');
}

export function closeTransferModal() {
    rulesUiState.currentTransferRuleIndexes = [];
    $('#blai-rule-transfer-modal').hide();
}

export function openEditModal(index = -1, options = {}) {
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName];
    const { source = 'main', returnMode = 'group', subRuleIndex = -1 } = options;
    rulesUiState.currentEditingIndex = index;
    if (source === 'search') {
        rulesUiState.searchEditFlow.active = true;
        rulesUiState.searchEditFlow.returnMode = returnMode;
        rulesUiState.searchEditFlow.ruleIndex = index;
        rulesUiState.searchEditFlow.subRuleIndex = subRuleIndex;
    } else {
        clearRuleSearchEditFlow();
    }
    const modal = $('#blai-rule-edit-modal');

    if (index === -1) {
        $('#blai-edit-modal-title').html('<i class="fas fa-folder-plus"></i> 新增规则合集');
        $('#blai-edit-name').val('');
        rulesUiState.currentEditingSubrules = [{ targets: [], replacements: [], mode: 'simple', operator: 'hash_pool', pickStrategy: 'hash', skipDialogue: true, enabled: true, isEditing: false }];
    } else {
        const rule = settings.rules[index];
        $('#blai-edit-modal-title').html('<i class="fas fa-pen"></i> 编辑规则合集');
        $('#blai-edit-name').val(rule.name || '');
        rulesUiState.currentEditingSubrules = JSON.parse(JSON.stringify(rule.subRules || []));
        rulesUiState.currentEditingSubrules.forEach((sub) => {
            if (sub.enabled === undefined) sub.enabled = true;
            sub.isEditing = false;
        });
    }

    renderSubrulesToModal();
    modal.css('display', 'flex');
}
