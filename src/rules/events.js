/**
 * Owns Rules user actions, rule-setting mutations, live floor reconciliation triggers,
 * and their settings-save boundary. Rule parsing/regex semantics remain in model.js / regex.js.
 */
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { refreshDiffViewer } from '../diff/state.js';
import { reconcileTrackedChatFloors } from '../chat/cleanse.js';
import { clampClauseMaxLen, normalizeClauseGuardChars, normalizeClauseSkeletonList } from '../governance/clauseSurgery.js';
import { markRulesDataDirty, rulesUiState } from './state.js';
import {
    SUBRULE_OPERATORS,
    applyGovernanceToSubRule,
    buildRuleActivationConfirmMessage,
    getRuleActivationWarning,
    isRuleActivationWarningEnabled,
    normalizeRuleActivationSafety,
    normalizeSubRuleGovernance,
    parseInputToWords,
    parseProtectWordsInput,
} from './model.js';
import { DEFAULT_PURIFIER_PRESET_NAME, buildFlavorWorkshopRulePack, mergeFlavorWorkshopRulePack } from '../governance/flavorPresets.js';
import { validateRegexTargetInput } from './regex.js';
import { applyPresetByName } from '../presets/application.js';
import { markPresetsUiDirty } from '../presets/state.js';
import { updateToolbarUI } from '../presets/view.js';
import { buildPresetEntry, deepClone, getCurrentPresetAiRewriteSettings, getPresetAiRewriteSettings, getPresetRules } from '../presets/model.js';
import { showRiskConfirmModal, showRiskInfoModal, showToast } from '../ui/notifications.js';
import {
    clearRuleSearchEditFlow,
    closeRuleSearchModal,
    closeTransferModal,
    focusLatestRuleCard,
    getSingleRuleReplacementValues,
    hasPendingRegexReplacementInput,
    openEditModal,
    openRuleSearchModal,
    openSingleRuleModal,
    openTransferModal,
    recognizeRegexReplacementInput,
    removeRegexReplacementInput,
    renderRuleSearchModal,
    renderSubrulesToModal,
    renderTags,
    setSingleRuleReplacementEditor,
    startEditingRegexReplacementInput,
    syncRuleSearchInputUi,
} from './view.js';

const ruleObjectIdMap = new WeakMap();
let nextRuleObjectId = 1;

function syncLiveFloorsAfterRuleChange() {
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });
}

function ensureRuleObjectId(rule) {
    if (!rule || typeof rule !== 'object') return '';
    let id = ruleObjectIdMap.get(rule);
    if (!id) {
        id = `rule-${nextRuleObjectId++}`;
        ruleObjectIdMap.set(rule, id);
    }
    return id;
}

function getRuleIdsByIndexes(rules, indexes) {
    return indexes.map((idx) => rules[idx]).filter(Boolean).map((rule) => ensureRuleObjectId(rule));
}

function getSelectedIndexesFromState(rules) {
    const selectedSet = new Set(rulesUiState.batchSelectedRuleIds || []);
    return rules.map((rule, idx) => (selectedSet.has(ensureRuleObjectId(rule)) ? idx : -1)).filter((idx) => idx >= 0);
}

function syncBatchSelectionStateFromDom(rules) {
    const indexes = $('.batch-item-checkbox:checked').map(function() { return Number($(this).data('index')); }).get().filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < rules.length);
    rulesUiState.batchSelectedRuleIds = getRuleIdsByIndexes(rules, indexes);
}

function applyBatchSelectionStateToDom(rules) {
    const selectedSet = new Set(rulesUiState.batchSelectedRuleIds || []);
    $('.batch-item-checkbox').each(function() {
        const idx = Number($(this).data('index'));
        const rule = rules[idx];
        const checked = Boolean(rule) && selectedSet.has(ensureRuleObjectId(rule));
        $(this).prop('checked', checked);
    });
}

function getBatchOperationContext(clickedIndex, rules) {
    const isBatchMode = $('#blai-purifier-popup').hasClass('blai-is-batch-mode');
    const selectedIndexes = getSelectedIndexesFromState(rules);
    const selectedSet = new Set(selectedIndexes);
    const shouldBatch = isBatchMode && selectedIndexes.length > 1 && selectedSet.has(clickedIndex);
    return { isBatchMode, selectedIndexes, selectedSet, shouldBatch };
}

function shouldBatchTransferRule(clickedIndex, rules) {
    if (!Number.isInteger(clickedIndex) || clickedIndex < 0 || clickedIndex >= rules.length) return false;
    return getBatchOperationContext(clickedIndex, rules).shouldBatch;
}

function deleteSingleRule(rules, index) {
    const deletingRule = rules[index];
    if (!deletingRule) return false;
    const deletingId = ensureRuleObjectId(deletingRule);
    rules.splice(index, 1);
    rulesUiState.batchSelectedRuleIds = (rulesUiState.batchSelectedRuleIds || []).filter((id) => id !== deletingId);
    return true;
}

function deleteSelectedRules(rules, selectedIndexes) {
    if (!Array.isArray(selectedIndexes) || selectedIndexes.length <= 1) return false;
    const deletingSet = new Set(selectedIndexes);
    const deletingIds = new Set(getRuleIdsByIndexes(rules, selectedIndexes));
    const nextRules = rules.filter((_, idx) => !deletingSet.has(idx));
    rules.splice(0, rules.length, ...nextRules);
    rulesUiState.batchSelectedRuleIds = (rulesUiState.batchSelectedRuleIds || []).filter((id) => !deletingIds.has(id));
    return true;
}

function handleDeleteRule(index, rules) {
    if (shouldBatchTransferRule(index, rules)) {
        return deleteSelectedRules(rules, getSelectedIndexesFromState(rules));
    }
    return deleteSingleRule(rules, index);
}

function renderTagsPreserveBatchSelection() {
    const shell = document.getElementById('blai-purifier-popup');
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement.closest('#blai-home-rule-grid') && !activeElement.classList.contains('blai-wb-clause-maxlen')) {
        activeElement.blur();
    }
    if (shell) shell.scrollTop = 0;
    renderTags();
    const { extension_settings } = getAppContext();
    applyBatchSelectionStateToDom(extension_settings[extensionName]?.rules || []);
    if (shell) {
        shell.scrollTop = 0;
        window.requestAnimationFrame(() => {
            if (shell.isConnected) shell.scrollTop = 0;
        });
    }
}

function batchMoveRules(rules, selectedIndexes, direction) {
    if (selectedIndexes.length <= 1) return false;
    const selectedSet = new Set(selectedIndexes);
    const sorted = [...selectedIndexes].sort((a, b) => a - b);

    if (direction === 'up') {
        if (sorted[0] === 0) return false;
        for (let i = 0; i < sorted.length; i++) {
            const idx = sorted[i];
            const prev = idx - 1;
            if (prev >= 0 && !selectedSet.has(prev)) {
                [rules[prev], rules[idx]] = [rules[idx], rules[prev]];
                selectedSet.delete(idx);
                selectedSet.add(prev);
            }
        }
        return true;
    }

    if (direction === 'down') {
        if (sorted[sorted.length - 1] === rules.length - 1) return false;
        for (let i = sorted.length - 1; i >= 0; i--) {
            const idx = sorted[i];
            const next = idx + 1;
            if (next < rules.length && !selectedSet.has(next)) {
                [rules[idx], rules[next]] = [rules[next], rules[idx]];
                selectedSet.delete(idx);
                selectedSet.add(next);
            }
        }
        return true;
    }
    return false;
}

function isSearchGroupEditFlow() {
    return rulesUiState.searchEditFlow.active === true && rulesUiState.searchEditFlow.returnMode === 'group';
}

function isSearchDirectSubruleFlow() {
    return rulesUiState.searchEditFlow.active === true && rulesUiState.searchEditFlow.returnMode === 'subrule';
}

function isRelatedDirectSubruleFlow() {
    return rulesUiState.searchEditFlow.active === true && rulesUiState.searchEditFlow.returnMode === 'related';
}

function isWorkbenchDirectSubruleFlow() {
    return rulesUiState.searchEditFlow.active === true && rulesUiState.searchEditFlow.returnMode === 'workbench';
}

function openRuleEditTarget(ruleIndex, subRuleIndex, returnMode) {
    openEditModal(ruleIndex, { source: 'search', returnMode, subRuleIndex });
    if (returnMode !== 'group') {
        openSingleRuleModal(subRuleIndex, { hideEditModal: true });
    }
}

function resetRuleSearchQueryState() {
    rulesUiState.ruleSearchKeyword = '';
    rulesUiState.ruleSearchDraftKeyword = '';
    rulesUiState.ruleSearchHasSearched = false;
    rulesUiState.ruleSearchExpandedMenuKey = '';
    clearRuleSearchEditFlow();
}

function submitRuleSearch() {
    rulesUiState.ruleSearchDraftKeyword = String($('#blai-rule-search-input').val() || '');
    rulesUiState.ruleSearchKeyword = rulesUiState.ruleSearchDraftKeyword.trim();
    rulesUiState.ruleSearchHasSearched = rulesUiState.ruleSearchKeyword.length > 0;
    rulesUiState.ruleSearchExpandedMenuKey = '';
    renderRuleSearchModal();
}

function isValidSubruleEntry(sub) {
    if (!sub || typeof sub !== 'object') return false;
    const hasTargets = Array.isArray(sub.targets) && sub.targets.length > 0;
    const hasSkeletons = Array.isArray(sub.skeletons) && sub.skeletons.length > 0;
    return hasTargets || hasSkeletons;
}

function saveCurrentEditingRule(options = {}) {
    const {
        toastMessage = '合集保存成功',
        focusLatest = true,
    } = options;
    const { extension_settings, saveSettingsDebounced } = getAppContext();
    const rules = extension_settings[extensionName].rules || [];
    const isCreatingNewRule = rulesUiState.currentEditingIndex === -1;
    const nameVal = String($('#blai-edit-name').val() || '').trim();
    const validSubrules = rulesUiState.currentEditingSubrules.filter(isValidSubruleEntry);

    if (validSubrules.length === 0) {
        showToast('合集内至少需要保留一条有效规则或槽位骨架！');
        return { ok: false };
    }

    const previousRule = rulesUiState.currentEditingIndex !== -1 ? rules[rulesUiState.currentEditingIndex] : null;
    const isEnabled = previousRule?.enabled !== false;
    const activationWarning = getRuleActivationWarning(previousRule);
    const activationWarningEnabled = isRuleActivationWarningEnabled(previousRule);

    const fallbackName = rulesUiState.currentEditingIndex !== -1
        ? (rules[rulesUiState.currentEditingIndex]?.name || `合集 ${rulesUiState.currentEditingIndex + 1}`)
        : `合集 ${rules.length + 1}`;
    const newRule = normalizeRuleActivationSafety({
        name: nameVal || fallbackName,
        subRules: validSubrules,
        activationWarning,
        activationWarningEnabled,
        enabled: activationWarningEnabled ? false : isEnabled,
    });

    if (rulesUiState.currentEditingIndex === -1) rules.push(newRule);
    else rules[rulesUiState.currentEditingIndex] = newRule;

    markRulesDataDirty();
    saveSettingsDebounced();
    renderTags();
    syncLiveFloorsAfterRuleChange();
    if (isCreatingNewRule && focusLatest) {
        window.setTimeout(() => {
            focusLatestRuleCard();
        }, 50);
    }
    renderRuleSearchModal();
    if (toastMessage) showToast(toastMessage);
    return { ok: true, isCreatingNewRule, rule: newRule };
}

function formatRegexTargetError(error) {
    return `第 ${error.line} 行：${error.message}`;
}

function clearRegexTargetValidationState() {
    $('#blai-modal-sub-target').removeClass('blai-invalid').removeAttr('aria-invalid');
    $('#blai-modal-sub-target-error').removeClass('is-visible').text('');
}

function applyRegexTargetValidationError(error) {
    const message = formatRegexTargetError(error);
    $('#blai-modal-sub-target').addClass('blai-invalid').attr('aria-invalid', 'true');
    $('#blai-modal-sub-target-error').addClass('is-visible').text(message);
    return message;
}

const subruleModeUIMap = {
    simple: {
        hint: '支持 {} 枚举组合与 * 通配符，适合批量覆盖同义套话变体。',
        targetPlaceholder: '简易语法（每行一条）\n例如：{宛若,如同}{神明,恶魔}?',
        replacementPlaceholder: '候选词池（每行一条，支持 FNV-1a 哈希轮换）',
    },
    text: {
        hint: '按普通词组精准匹配，长词优先处理，可配合词汇保护防止误伤复合词。',
        targetPlaceholder: '查找词组（逗号或换行分隔）\n例如：不自觉地, 微不可察地',
        replacementPlaceholder: '候选词池（逗号或换行分隔）\n例如：那里, 那边',
    },
    regex: {
        hint: '支持完整正则表达式与捕获组（如 $1），适合句壳拆解与句法级匹配。',
        targetPlaceholder: '正则表达式（每行一条）\n支持裸模式 foo|bar 或 /foo|bar/gu',
        replacementPlaceholder: '替换模板（每行一条，可用 $1、\\n）\n点“按行识别”后加入下方候选列表',
        regexEditPlaceholder: '正在编辑替换项；可用 $1、\\n\n点“更新替换项”保存修改',
    },
};

const subruleOperatorUIMap = {
    clause_surgery: {
        hint: '命中独立短句时按整条短句切除（自动跳过含实质动作/介词的长句），前句携带“他的/角色名”主语时自动向后句继承，删句尾分句时前逗自动升格为句号。',
        targetLabel: '直接切除短语词根（可选，若仅使用上方组合槽位骨架可留空）',
        showReplacement: false,
    },
    word_delete: {
        hint: '直接剥离空洞程度副词、伪心理状语等冗余修饰词，不换同义套话，删后自动缝合残余逗号或空格。',
        targetLabel: '待剥离词组 / 模式',
        showReplacement: false,
    },
    pattern_unwrap: {
        hint: '拆掉“不是 A，而是 B”“某种名为 X 的情绪”等模板句壳，用捕获组（如 $1）保留核心主干语义。',
        targetLabel: '句壳匹配模式（推荐使用正则表达式与捕获组）',
        showReplacement: true,
        repLabel: '保留主干模板（如 $1）',
    },
    hash_pool: {
        hint: '按 FNV-1a 确定性哈希从候选词池中稳定轮换（流式不闪烁、不破坏缓存），楼层明细内可一键“↻ 换词”。',
        targetLabel: '查找词组 / 模式',
        showReplacement: true,
        repLabel: '候选词池（多项自动轮换）',
    },
    obfuscate: {
        hint: '使用本地离线拼音与同音字库对高敏词做防拦截变形，推荐搭配“仅不喂AI”或按需开启。',
        targetLabel: '需避敏的词组',
        showReplacement: false,
    },
    monitor_only: {
        hint: '对依赖语境的意象词与软八股绝不粗暴误删，仅在楼层尾明细中挂载提示胶囊，可点“AI 润色本楼”交副模型自然重写。',
        targetLabel: '监测意象 / 软八股句式',
        showReplacement: false,
    },
    ai_rewrite: {
        hint: '命中片段所在整句移交副 API 局部润色，并经防复油二次校验拦截过度扩写与新套话。',
        targetLabel: '触发副 API 润色的词组 / 句式',
        showReplacement: true,
        repLabel: '流式临时预览 / 参考方向（可选）',
    },
};

function validateRegexTargetField(options = {}) {
    const mode = String($('#blai-modal-sub-mode').val() || '');
    const operator = String($('#blai-modal-sub-operator').val() || '');
    const rawTarget = String($('#blai-modal-sub-target').val() || '');
    if (mode !== 'regex' || (operator === 'clause_surgery' && !rawTarget.trim())) {
        clearRegexTargetValidationState();
        return { ok: true, parsed: [] };
    }

    const result = validateRegexTargetInput(rawTarget);
    if (result.ok) {
        clearRegexTargetValidationState();
        return result;
    }

    const uiMessage = applyRegexTargetValidationError(result.error);
    if (options.focus === true) $('#blai-modal-sub-target').trigger('focus');
    if (options.toast === true) showToast(`正则规则有误：${uiMessage}`);
    return { ...result, uiMessage };
}

function applySubruleModeUI(rawMode) {
    const mode = subruleModeUIMap[rawMode] ? rawMode : 'simple';
    const config = subruleModeUIMap[mode];
    const previousMode = String($('#blai-modal-sub-mode').data('current-mode') || '');
    if (previousMode && previousMode !== mode) {
        const previousReplacements = getSingleRuleReplacementValues(previousMode);
        setSingleRuleReplacementEditor(mode, previousReplacements);
    }
    $('#blai-modal-sub-mode').data('current-mode', mode);
    $('#blai-modal-sub-target').attr('placeholder', config.targetPlaceholder);
    $('#blai-modal-sub-rep').attr('placeholder', config.replacementPlaceholder);
    if (mode === 'regex') {
        $('#blai-modal-sub-rep')
            .data('regex-default-placeholder', config.replacementPlaceholder)
            .data('regex-edit-placeholder', config.regexEditPlaceholder || config.replacementPlaceholder);
        const activeEditIndex = Number($('#blai-modal-sub-rep').data('regex-edit-index'));
        $('#blai-modal-sub-regex-recognize').text(activeEditIndex >= 0 ? '更新替换项' : '按行识别');
        $('#blai-modal-sub-rep').attr('placeholder', activeEditIndex >= 0
            ? (config.regexEditPlaceholder || config.replacementPlaceholder)
            : config.replacementPlaceholder);
    } else {
        $('#blai-modal-sub-rep')
            .removeData('regex-default-placeholder')
            .removeData('regex-edit-placeholder');
    }
    $('#blai-modal-sub-mode-hint').text(config.hint);
    validateRegexTargetField();
}

function applySubruleObfuscateModeUI() {
    const obfMode = String($('#blai-modal-sub-obfuscate-mode').val() || 'separator_dot');
    $('#blai-modal-sub-obfuscate-sep-field').prop('hidden', obfMode !== 'separator_dot');
}

function applySubruleOperatorUI(rawOperator) {
    const operator = SUBRULE_OPERATORS.includes(rawOperator) ? rawOperator : 'hash_pool';
    const opConfig = subruleOperatorUIMap[operator] || subruleOperatorUIMap.hash_pool;

    $('#blai-modal-sub-operator-hint').text(opConfig.hint);
    $('#blai-modal-sub-target-label').text(opConfig.targetLabel);
    $('#blai-modal-sub-clause-panel').prop('hidden', operator !== 'clause_surgery');
    $('#blai-modal-sub-obfuscate-panel').prop('hidden', operator !== 'obfuscate');
    $('#blai-modal-sub-rep-field').prop('hidden', !opConfig.showReplacement);
    if (opConfig.repLabel) {
        $('#blai-modal-sub-rep-label').text(opConfig.repLabel);
    }

    const isAi = operator === 'ai_rewrite';
    $('#blai-modal-sub-rewrite-mode').val(isAi ? 'ai' : 'program');
    $('#blai-modal-sub-ai-prompt-field').prop('hidden', !isAi);
    $('#blai-modal-sub-ai-prompt').prop('disabled', !isAi);
    $('#blai-modal-sub-ai-prompt-hint').text('只填写此条目命中时的专项改写要求；通用文风由副 API 页全局提示词控制。');

    if (operator === 'monitor_only') {
        $('#blai-modal-sub-channel').val('monitor');
    } else if ($('#blai-modal-sub-channel').val() === 'monitor') {
        $('#blai-modal-sub-channel').val('both');
    }

    if (operator === 'word_delete' || operator === 'clause_surgery') {
        $('#blai-modal-sub-clause-surgery').prop('checked', true);
    }
    if (operator === 'hash_pool') {
        $('#blai-modal-sub-pick-strategy').val('hash');
    }
    if (operator === 'pattern_unwrap' && $('#blai-modal-sub-mode').val() !== 'regex') {
        $('#blai-modal-sub-mode').val('regex').trigger('change');
    }

    applySubruleObfuscateModeUI();
    validateRegexTargetField();
}

function parseSkeletonTextareaToList(rawText, existingSkeletons = []) {
    const lines = String(rawText || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (lines.length === 0) return [];
    const existingBySpec = new Map();
    if (Array.isArray(existingSkeletons)) {
        existingSkeletons.forEach((sk) => {
            if (sk && typeof sk === 'object' && sk.spec) {
                existingBySpec.set(String(sk.spec).trim(), sk);
            }
        });
    }
    return normalizeClauseSkeletonList(lines.map((spec, idx) => {
        const matched = existingBySpec.get(spec);
        if (matched) return matched;
        return {
            id: `sk_${idx + 1}`,
            label: `骨架 ${idx + 1}`,
            spec,
            enabled: true,
        };
    }));
}

function runRuleTransfer(isMove) {
    const { extension_settings, saveSettingsDebounced } = getAppContext();
    const settings = extension_settings[extensionName];
    const targetPreset = String($('#blai-transfer-target').val() || '');
    const sourcePreset = String(settings.activePreset || '');
    const transferIndexes = rulesUiState.currentTransferRuleIndexes;
    const validIndexes = transferIndexes
        .map((v) => Number(v))
        .filter((v) => Number.isInteger(v) && v >= 0);
    if (validIndexes.length === 0) return;
    if (!targetPreset) {
        alert('请选择目标存档。');
        return;
    }
    if (targetPreset === sourcePreset) {
        closeTransferModal();
        return;
    }

    const sourceRules = settings.rules || [];
    const uniqueIndexes = [...new Set(validIndexes)].sort((a, b) => a - b).filter((idx) => idx < sourceRules.length);
    if (uniqueIndexes.length === 0) {
        closeTransferModal();
        return;
    }

    const targetEntry = settings.presets[targetPreset];
    const targetRules = deepClone(getPresetRules(targetEntry));
    const movingRules = uniqueIndexes.map((idx) => sourceRules[idx]).filter(Boolean);
    movingRules.forEach((rule) => targetRules.push(deepClone(rule)));
    settings.presets[targetPreset] = buildPresetEntry(
        targetRules,
        getPresetAiRewriteSettings(targetEntry) || getCurrentPresetAiRewriteSettings(settings.aiRewrite)
    );
    if (isMove) {
        for (let i = uniqueIndexes.length - 1; i >= 0; i--) {
            sourceRules.splice(uniqueIndexes[i], 1);
        }
        rulesUiState.batchSelectedRuleIds = [];
        markRulesDataDirty();
    }

    closeTransferModal();
    saveSettingsDebounced();
    if (isMove) {
        renderTags();
        syncLiveFloorsAfterRuleChange();
    }
}

export function bindRuleEvents() {
    const { extension_settings, saveSettingsDebounced } = getAppContext();

    $(document).off('click', '#blai-rule-sort-toggle').on('click', '#blai-rule-sort-toggle', function(e) {
        e.preventDefault();
        const rules = extension_settings[extensionName].rules || [];
        rules.reverse();
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('click', '#blai-preset-search').on('click', '#blai-preset-search', () => {
        openRuleSearchModal();
    });

    $(document).off('click', '#blai-rule-search-back').on('click', '#blai-rule-search-back', () => {
        closeRuleSearchModal({ reset: true });
    });

    $(document).off('input', '#blai-rule-search-input').on('input', '#blai-rule-search-input', function() {
        rulesUiState.ruleSearchDraftKeyword = String($(this).val() || '');
        syncRuleSearchInputUi();
        if (rulesUiState.ruleSearchDraftKeyword.trim() !== '') return;
        rulesUiState.ruleSearchKeyword = '';
        rulesUiState.ruleSearchHasSearched = false;
        rulesUiState.ruleSearchExpandedMenuKey = '';
        renderRuleSearchModal();
    });

    $(document).off('keydown', '#blai-rule-search-input').on('keydown', '#blai-rule-search-input', function(e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        submitRuleSearch();
    });

    $(document).off('click', '#blai-rule-search-submit').on('click', '#blai-rule-search-submit', () => {
        submitRuleSearch();
    });

    $(document).off('click', '#blai-rule-search-clear').on('click', '#blai-rule-search-clear', () => {
        resetRuleSearchQueryState();
        syncRuleSearchInputUi({ syncValue: true });
        renderRuleSearchModal();
        $('#blai-rule-search-input').trigger('focus');
    });

    $(document).off('click', '.blai-rule-search-menu-toggle').on('click', '.blai-rule-search-menu-toggle', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const nextKey = String($(this).data('key') || '');
        rulesUiState.ruleSearchExpandedMenuKey = rulesUiState.ruleSearchExpandedMenuKey === nextKey ? '' : nextKey;
        renderRuleSearchModal();
    });

    $(document).off('click', '#blai-rule-search-modal .blai-rule-search-menu-item').on('click', '#blai-rule-search-modal .blai-rule-search-menu-item', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const action = String($(this).data('action') || '');
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const rules = extension_settings[extensionName].rules || [];
        if (!Number.isInteger(ruleIndex) || ruleIndex < 0 || ruleIndex >= rules.length) return;
        if (!Number.isInteger(subRuleIndex) || subRuleIndex < 0 || subRuleIndex >= (rules[ruleIndex]?.subRules || []).length) return;

        rulesUiState.ruleSearchExpandedMenuKey = '';
        closeRuleSearchModal();

        if (action === 'group') {
            openRuleEditTarget(ruleIndex, subRuleIndex, 'group');
            return;
        }

        if (action === 'subrule') {
            openRuleEditTarget(ruleIndex, subRuleIndex, 'subrule');
        }
    });

    $(document).off('click', '#blai-rule-search-modal').on('click', '#blai-rule-search-modal', function(e) {
        if ($(e.target).closest('.blai-rule-search-menu-wrap').length > 0) return;
        if (!rulesUiState.ruleSearchExpandedMenuKey) return;
        rulesUiState.ruleSearchExpandedMenuKey = '';
        renderRuleSearchModal();
    });

    $(document).off('click', '#blai-batch-toggle').on('click', '#blai-batch-toggle', function() {
        const $popup = $('#blai-purifier-popup');
        const isBatchMode = !$popup.hasClass('blai-is-batch-mode');
        $popup.toggleClass('blai-is-batch-mode', isBatchMode);
        $(this)
            .toggleClass('blai-active', isBatchMode)
            .attr('aria-expanded', String(isBatchMode));
        if (!isBatchMode) {
            $('.batch-item-checkbox').prop('checked', false);
            rulesUiState.batchSelectedRuleIds = [];
        }
    });

    $(document).off('click', '#blai-btn-select-all').on('click', '#blai-btn-select-all', () => {
        $('.batch-item-checkbox').prop('checked', true);
        syncBatchSelectionStateFromDom(extension_settings[extensionName].rules || []);
    });

    $(document).off('click', '#blai-btn-select-invert').on('click', '#blai-btn-select-invert', () => {
        $('.batch-item-checkbox').each(function() { $(this).prop('checked', !$(this).prop('checked')); });
        syncBatchSelectionStateFromDom(extension_settings[extensionName].rules || []);
    });

    $(document).off('click', '#blai-btn-batch-transfer').on('click', '#blai-btn-batch-transfer', () => {
        const selectedIndexes = getSelectedIndexesFromState(extension_settings[extensionName].rules || []);
        if (selectedIndexes.length > 0) openTransferModal(selectedIndexes);
    });

    $(document).off('click', '#blai-btn-batch-delete').on('click', '#blai-btn-batch-delete', () => {
        const rules = extension_settings[extensionName].rules || [];
        const selectedIndexes = getSelectedIndexesFromState(rules);
        if (selectedIndexes.length <= 0 || !confirm(`确定要删除选中的 ${selectedIndexes.length} 个规则分组吗？`)) return;
        if (selectedIndexes.length > 1 ? deleteSelectedRules(rules, selectedIndexes) : deleteSingleRule(rules, selectedIndexes[0])) {
            markRulesDataDirty();
            saveSettingsDebounced();
            renderTagsPreserveBatchSelection();
            syncLiveFloorsAfterRuleChange();
        }
    });

    $(document).off('change', '.batch-item-checkbox').on('change', '.batch-item-checkbox', () => syncBatchSelectionStateFromDom(extension_settings[extensionName].rules || []));

    $(document).off('click', '#blai-open-new-rule-btn').on('click', '#blai-open-new-rule-btn', () => openEditModal(-1));

    $(document).off('click', '#blai-activate-flavor-preset-btn').on('click', '#blai-activate-flavor-preset-btn', () => {
        const settings = extension_settings[extensionName];
        if (!settings.presets || typeof settings.presets !== 'object') {
            settings.presets = {};
        }
        const fullPack = buildFlavorWorkshopRulePack();
        const existingEntry = settings.presets[DEFAULT_PURIFIER_PRESET_NAME];
        settings.presets[DEFAULT_PURIFIER_PRESET_NAME] = buildPresetEntry(
            fullPack,
            getPresetAiRewriteSettings(existingEntry) || getCurrentPresetAiRewriteSettings(settings.aiRewrite)
        );
        settings.flavorFullPresetSeeded = true;
        settings.purifierDefaultPackVersion = 2;
        rulesUiState.inlineFilterKeyword = '';
        rulesUiState.inlineFilterCategory = 'all';
        markPresetsUiDirty(true);
        applyPresetByName(DEFAULT_PURIFIER_PRESET_NAME);
        saveSettingsDebounced();
        updateToolbarUI();
        renderTags();
        syncLiveFloorsAfterRuleChange();
        showToast(`已切换至《${DEFAULT_PURIFIER_PRESET_NAME}》（共 ${(settings.rules || []).length} 组内置净化规则）`);
    });

    $(document).off('click', '#blai-import-flavor-pack-btn').on('click', '#blai-import-flavor-pack-btn', () => {
        const currentRules = extension_settings[extensionName].rules || [];
        const { nextRules, addedGroups, skippedGroups } = mergeFlavorWorkshopRulePack(currentRules);
        if (addedGroups === 0) {
            showToast('内置默认净化规则组已全部在当前方案中，无需重复补齐。');
            return;
        }
        extension_settings[extensionName].rules = nextRules;
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTags();
        syncLiveFloorsAfterRuleChange();
        window.setTimeout(() => focusLatestRuleCard(), 60);
        const skipNote = skippedGroups > 0 ? `（保留已有 ${skippedGroups} 组同名规则）` : '';
        showToast(`已补齐 ${addedGroups} 组内置净化规则${skipNote}`);
    });

    $(document).off('input', '#blai-inline-rule-search').on('input', '#blai-inline-rule-search', function() {
        rulesUiState.inlineFilterKeyword = String($(this).val() || '');
        rulesUiState.rulesUiDirty = true;
        renderTagsPreserveBatchSelection();
    });

    $(document).off('click', '#blai-inline-rule-search-clear').on('click', '#blai-inline-rule-search-clear', () => {
        rulesUiState.inlineFilterKeyword = '';
        $('#blai-inline-rule-search').val('').trigger('focus');
        rulesUiState.rulesUiDirty = true;
        renderTagsPreserveBatchSelection();
    });

    $(document).off('click', '#blai-purifier-popup .blai-wb-filter-tab').on('click', '#blai-purifier-popup .blai-wb-filter-tab', function(e) {
        e.preventDefault();
        const nextCategory = String($(this).attr('data-rule-filter') || 'all');
        if (rulesUiState.inlineFilterCategory === nextCategory) return;
        rulesUiState.inlineFilterCategory = nextCategory;
        rulesUiState.rulesUiDirty = true;
        renderTagsPreserveBatchSelection();
    });

    $(document).off('click', '#blai-expand-all-groups-btn').on('click', '#blai-expand-all-groups-btn', function(e) {
        e.preventDefault();
        rulesUiState.allGroupsExpanded = !rulesUiState.allGroupsExpanded;
        if (!rulesUiState.allGroupsExpanded) {
            rulesUiState.expandedGroupIndexes = [];
        }
        rulesUiState.rulesUiDirty = true;
        renderTagsPreserveBatchSelection();
    });

    $(document).off('click', '.blai-card-expand-btn').on('click', '.blai-card-expand-btn', function(e) {
        e.preventDefault();
        const index = Number($(this).attr('data-index'));
        if (!Number.isInteger(index) || index < 0) return;
        const expanded = new Set(Array.isArray(rulesUiState.expandedGroupIndexes) ? rulesUiState.expandedGroupIndexes : []);
        if (expanded.has(index)) expanded.delete(index);
        else expanded.add(index);
        rulesUiState.expandedGroupIndexes = [...expanded];
        rulesUiState.rulesUiDirty = true;
        renderTagsPreserveBatchSelection();
    });

    $(document).off('click', '.blai-card-add-subrule').on('click', '.blai-card-add-subrule', function(e) {
        e.preventDefault();
        const ruleIndex = Number($(this).attr('data-index'));
        const rules = extension_settings[extensionName].rules || [];
        if (!Number.isInteger(ruleIndex) || ruleIndex < 0 || ruleIndex >= rules.length) return;
        openRuleEditTarget(ruleIndex, -1, 'workbench');
    });

    $(document).off('click', '.blai-wb-row-main').on('click', '.blai-wb-row-main', function(e) {
        e.preventDefault();
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const rules = extension_settings[extensionName].rules || [];
        if (!Number.isInteger(ruleIndex) || ruleIndex < 0 || ruleIndex >= rules.length) return;
        const subRules = rules[ruleIndex]?.subRules || [];
        if (!Number.isInteger(subRuleIndex) || subRuleIndex < 0 || subRuleIndex >= subRules.length) return;
        openRuleEditTarget(ruleIndex, subRuleIndex, 'workbench');
    });

    $(document).off('change', '.blai-wb-subrule-toggle').on('change', '.blai-wb-subrule-toggle', function() {
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const rules = extension_settings[extensionName].rules || [];
        const targetSubRule = rules[ruleIndex]?.subRules?.[subRuleIndex];
        if (!targetSubRule) return;
        targetSubRule.enabled = $(this).prop('checked') === true;
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('click', '.blai-wb-channel-btn').on('click', '.blai-wb-channel-btn', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const nextChannel = String($(this).attr('data-next-channel') || 'both');
        const rules = extension_settings[extensionName].rules || [];
        const targetSubRule = rules[ruleIndex]?.subRules?.[subRuleIndex];
        if (!targetSubRule) return;

        const gov = normalizeSubRuleGovernance(targetSubRule);
        const nextOperator = nextChannel === 'monitor'
            ? (gov.explicitOperator && gov.explicitOperator !== 'monitor_only' ? gov.explicitOperator : 'monitor_only')
            : (gov.operator === 'monitor_only' ? 'word_delete' : gov.operator);

        applyGovernanceToSubRule(targetSubRule, {
            ...gov,
            operator: nextOperator,
            channel: nextChannel,
        });
        if (nextChannel !== 'monitor' && targetSubRule.operator === 'monitor_only') {
            delete targetSubRule.operator;
        }
        if (nextChannel === 'monitor') {
            targetSubRule.channel = 'monitor';
        }
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('click', '.blai-wb-skeleton-toggle').on('click', '.blai-wb-skeleton-toggle', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const skeletonIndex = Number($(this).attr('data-skeleton-index'));
        const rules = extension_settings[extensionName].rules || [];
        const targetSubRule = rules[ruleIndex]?.subRules?.[subRuleIndex];
        if (!targetSubRule) return;
        const skeletons = normalizeClauseSkeletonList(targetSubRule.skeletons);
        if (!Number.isInteger(skeletonIndex) || skeletonIndex < 0 || skeletonIndex >= skeletons.length) return;
        skeletons[skeletonIndex].enabled = skeletons[skeletonIndex].enabled === false;
        targetSubRule.skeletons = skeletons;
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('change', '.blai-wb-clause-maxlen').on('change', '.blai-wb-clause-maxlen', function(e) {
        e.stopPropagation();
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const rules = extension_settings[extensionName].rules || [];
        const targetSubRule = rules[ruleIndex]?.subRules?.[subRuleIndex];
        if (!targetSubRule) return;
        const nextMaxLen = clampClauseMaxLen($(this).val(), 16);
        $(this).val(nextMaxLen);
        targetSubRule.maxClauseLen = nextMaxLen;
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('click keydown', '.blai-rule-risk-indicator').on('click keydown', '.blai-rule-risk-indicator', function(event) {
        if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();

        const rules = extension_settings[extensionName].rules || [];
        const index = Number($(this).data('index'));
        if (!Number.isInteger(index) || index < 0 || index >= rules.length) return;
        const rule = rules[index];
        const warning = getRuleActivationWarning(rule);
        if (!isRuleActivationWarningEnabled(rule) || !warning) return;
        showRiskInfoModal(warning);
    });

    $(document).off('click', '.blai-rule-edit').on('click', '.blai-rule-edit', function() { openEditModal($(this).data('index')); });
    $(document).off('click', '.blai-rule-transfer').on('click', '.blai-rule-transfer', function() {
        const index = Number($(this).data('index'));
        const rules = extension_settings[extensionName].rules || [];
        if (!Number.isInteger(index) || index < 0 || index >= rules.length) return;
        if (shouldBatchTransferRule(index, rules)) openTransferModal(getSelectedIndexesFromState(rules));
        else openTransferModal(index);
    });

    $(document).off('click', '.blai-rule-move-up').on('click', '.blai-rule-move-up', function() {
        const index = Number($(this).data('index'));
        const rules = extension_settings[extensionName].rules || [];
        if (!Number.isInteger(index) || index < 0 || index >= rules.length) return;
        const ctx = getBatchOperationContext(index, rules);
        if (ctx.shouldBatch) { if (!batchMoveRules(rules, ctx.selectedIndexes, 'up')) return; }
        else { if (index <= 0) return; [rules[index - 1], rules[index]] = [rules[index], rules[index - 1]]; }
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('click', '.blai-rule-move-down').on('click', '.blai-rule-move-down', function() {
        const index = Number($(this).data('index'));
        const rules = extension_settings[extensionName].rules || [];
        if (!Number.isInteger(index) || index < 0 || index >= rules.length) return;
        const ctx = getBatchOperationContext(index, rules);
        if (ctx.shouldBatch) { if (!batchMoveRules(rules, ctx.selectedIndexes, 'down')) return; }
        else { if (index >= rules.length - 1) return; [rules[index], rules[index + 1]] = [rules[index + 1], rules[index]]; }
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('change', '.blai-rule-toggle').on('change', '.blai-rule-toggle', async function() {
        const rules = extension_settings[extensionName].rules || [];
        const index = Number($(this).data('index'));
        if (!Number.isInteger(index) || index < 0 || index >= rules.length) return;
        const targetEnabled = $(this).prop('checked');
        const ctx = getBatchOperationContext(index, rules);
        const targetIndexes = ctx.shouldBatch ? ctx.selectedIndexes : [index];
        if (targetEnabled) {
            const riskyRules = targetIndexes
                .map((ruleIndex) => rules[ruleIndex])
                .filter(isRuleActivationWarningEnabled);
            if (riskyRules.length > 0 && !await showRiskConfirmModal(buildRuleActivationConfirmMessage(riskyRules))) {
                $(this).prop('checked', false);
                renderTagsPreserveBatchSelection();
                return;
            }
        }
        targetIndexes.forEach((ruleIndex) => { rules[ruleIndex].enabled = targetEnabled; });
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('click', '.blai-rule-del').on('click', '.blai-rule-del', function() {
        if (!confirm('确定要删除这个规则分组吗？删除后无法恢复。')) return;
        const rules = extension_settings[extensionName].rules || [];
        const index = Number($(this).data('index'));
        if (!Number.isInteger(index) || index < 0 || index >= rules.length) return;
        const deletingCount = shouldBatchTransferRule(index, rules) ? getSelectedIndexesFromState(rules).length : 1;
        if (handleDeleteRule(index, rules)) {
            markRulesDataDirty();
            saveSettingsDebounced();
            renderTagsPreserveBatchSelection();
            syncLiveFloorsAfterRuleChange();
            showToast(deletingCount > 1 ? `已删除 ${deletingCount} 个合集` : '合集删除成功');
        }
    });

    $(document).off('click', '#blai-add-subrule-btn').on('click', '#blai-add-subrule-btn', () => openSingleRuleModal(-1));

    $(document).off('change', '.blai-subrule-toggle').on('change', '.blai-subrule-toggle', function() {
        const index = Number($(this).data('index'));
        if (!Number.isInteger(index) || index < 0 || index >= rulesUiState.currentEditingSubrules.length) return;
        rulesUiState.currentEditingSubrules[index].enabled = $(this).prop('checked');
        renderSubrulesToModal();
    });

    $(document).off('click', '.blai-move-subrule-up-btn').on('click', '.blai-move-subrule-up-btn', function() {
        const index = Number($(this).data('index'));
        if (index <= 0 || index >= rulesUiState.currentEditingSubrules.length) return;
        [rulesUiState.currentEditingSubrules[index - 1], rulesUiState.currentEditingSubrules[index]] = [rulesUiState.currentEditingSubrules[index], rulesUiState.currentEditingSubrules[index - 1]];
        renderSubrulesToModal();
    });

    $(document).off('click', '.blai-move-subrule-down-btn').on('click', '.blai-move-subrule-down-btn', function() {
        const index = Number($(this).data('index'));
        if (index < 0 || index >= rulesUiState.currentEditingSubrules.length - 1) return;
        [rulesUiState.currentEditingSubrules[index], rulesUiState.currentEditingSubrules[index + 1]] = [rulesUiState.currentEditingSubrules[index + 1], rulesUiState.currentEditingSubrules[index]];
        renderSubrulesToModal();
    });

    $(document).off('click', '.blai-del-subrule-btn').on('click', '.blai-del-subrule-btn', function() {
        const index = Number($(this).data('index'));
        if (!Number.isInteger(index) || index < 0 || index >= rulesUiState.currentEditingSubrules.length) return;
        if (!confirm('确定要删除该净化规则吗？')) return;
        rulesUiState.currentEditingSubrules.splice(index, 1);
        renderSubrulesToModal();
        showToast('条目删除成功');
    });

    $(document).off('click', '.blai-edit-subrule-btn').on('click', '.blai-edit-subrule-btn', function() {
        openSingleRuleModal($(this).data('index'));
    });

    $(document).off('click', '.blai-remark-subrule-btn').on('click', '.blai-remark-subrule-btn', function(e) {
        e.preventDefault();
        const index = $(this).data('index');
        const sub = rulesUiState.currentEditingSubrules[index];
        const newRemark = prompt('快捷修改规则备注：\n（若不需要备注，请直接清空并点击确定）', sub.remark || '');

        if (newRemark !== null) {
            sub.remark = newRemark.trim();
            renderSubrulesToModal();
        }
    });

    $(document).off('change', '#blai-modal-sub-mode').on('change', '#blai-modal-sub-mode', function() {
        applySubruleModeUI(String($(this).val() || 'simple'));
    });

    $(document).off('change', '#blai-modal-sub-operator').on('change', '#blai-modal-sub-operator', function() {
        applySubruleOperatorUI(String($(this).val() || 'hash_pool'));
    });

    $(document).off('change', '#blai-modal-sub-obfuscate-mode').on('change', '#blai-modal-sub-obfuscate-mode', function() {
        applySubruleObfuscateModeUI();
    });

    $(document).off('change', '#blai-modal-sub-density-enabled').on('change', '#blai-modal-sub-density-enabled', function() {
        $('#blai-modal-sub-density-inputs').prop('hidden', !$(this).prop('checked'));
    });

    $(document).off('input', '#blai-modal-sub-target').on('input', '#blai-modal-sub-target', () => {
        if ($('#blai-modal-sub-mode').val() === 'regex') validateRegexTargetField();
    });

    $(document).off('click', '#blai-modal-sub-regex-recognize').on('click', '#blai-modal-sub-regex-recognize', () => {
        const result = recognizeRegexReplacementInput();
        if (!result.ok) {
            $('#blai-modal-sub-rep').trigger('focus');
        }
    });

    $(document).off('click', '.blai-regex-replacement-chip-main').on('click', '.blai-regex-replacement-chip-main', function() {
        if (startEditingRegexReplacementInput($(this).data('index'))) {
            $('#blai-modal-sub-rep').trigger('focus');
        }
    });

    $(document).off('click', '.blai-regex-replacement-chip-remove').on('click', '.blai-regex-replacement-chip-remove', function(e) {
        e.preventDefault();
        e.stopPropagation();
        removeRegexReplacementInput($(this).data('index'));
    });

    $(document).off('click', '#blai-modal-sub-save').on('click', '#blai-modal-sub-save', function() {
        const mode = String($('#blai-modal-sub-mode').val() || 'simple');
        const operator = SUBRULE_OPERATORS.includes(String($('#blai-modal-sub-operator').val() || ''))
            ? String($('#blai-modal-sub-operator').val())
            : 'hash_pool';
        const rewriteMode = operator === 'ai_rewrite' ? 'ai' : 'program';
        const tStr = String($('#blai-modal-sub-target').val() || '');
        const remarkStr = String($('#blai-modal-sub-remark').val() || '').trim();
        const aiPromptTemplate = String($('#blai-modal-sub-ai-prompt').val() || '').trim();
        const isDirectSearchFlow = isSearchDirectSubruleFlow();
        const isRelatedFlow = isRelatedDirectSubruleFlow();
        const isWorkbenchFlow = isWorkbenchDirectSubruleFlow();

        const existingSkeletons = $('#blai-modal-sub-skeletons').data('existing-skeletons') || [];
        const skeletons = operator === 'clause_surgery'
            ? parseSkeletonTextareaToList($('#blai-modal-sub-skeletons').val(), existingSkeletons)
            : [];

        if (mode === 'regex' && !(operator === 'clause_surgery' && !tStr.trim() && skeletons.length > 0)) {
            const validation = validateRegexTargetField();
            if (!validation.ok) {
                showToast(`正则规则有误：${validation.uiMessage || formatRegexTargetError(validation.error)}`);
                $('#blai-modal-sub-target').trigger('focus');
                return;
            }
        } else {
            clearRegexTargetValidationState();
        }

        const usesReplacementField = operator === 'pattern_unwrap' || operator === 'hash_pool' || operator === 'ai_rewrite';
        if (usesReplacementField && mode === 'regex' && hasPendingRegexReplacementInput()) {
            showToast('替换框里还有未识别的内容，请先点右侧“按行识别”。');
            $('#blai-modal-sub-rep').trigger('focus');
            return;
        }

        const targets = parseInputToWords(tStr, mode, { isTarget: true });
        const replacements = usesReplacementField ? getSingleRuleReplacementValues(mode) : [];

        if (targets.length === 0 && skeletons.length === 0) {
            showToast(operator === 'clause_surgery' ? '请至少填写查找词根或一条组合槽位骨架！' : '查找内容不能为空！');
            $('#blai-modal-sub-target').trigger('focus');
            return;
        }

        if ((operator === 'hash_pool' || operator === 'pattern_unwrap') && replacements.filter((item) => String(item ?? '').trim()).length === 0) {
            showToast('当前算子需要至少填写一个替换候选（若想直接删除请切换为“直删瘦身”或“分句手术刀”）。');
            $('#blai-modal-sub-rep').trigger('focus');
            return;
        }

        const previousSubRule = rulesUiState.currentSubruleEditIndex >= 0
            ? rulesUiState.currentEditingSubrules[rulesUiState.currentSubruleEditIndex]
            : null;
        const subRule = {
            targets,
            replacements,
            mode,
            rewriteMode,
            remark: remarkStr,
            aiPromptTemplate: rewriteMode === 'ai' ? aiPromptTemplate : '',
            enabled: previousSubRule?.enabled !== false,
        };
        const selectedChannel = operator === 'monitor_only'
            ? 'monitor'
            : String($('#blai-modal-sub-channel').val() || 'both');

        applyGovernanceToSubRule(subRule, {
            operator,
            channel: selectedChannel,
            pickStrategy: String($('#blai-modal-sub-pick-strategy').val() || 'hash'),
            skipDialogue: $('#blai-modal-sub-skip-dialogue').prop('checked') === true,
            clauseSurgery: $('#blai-modal-sub-clause-surgery').prop('checked') === true,
            protectWords: parseProtectWordsInput($('#blai-modal-sub-protect-words').val()),
            densityGate: {
                enabled: $('#blai-modal-sub-density-enabled').prop('checked') === true,
                minFloorHits: Number($('#blai-modal-sub-density-min').val()),
                keepFirst: Number($('#blai-modal-sub-density-keep').val()),
            },
            maxClauseLen: clampClauseMaxLen($('#blai-modal-sub-max-clause-len').val(), 16),
            guardChars: normalizeClauseGuardChars($('#blai-modal-sub-guard-chars').val()),
            skeletons,
            obfuscateMode: String($('#blai-modal-sub-obfuscate-mode').val() || 'separator_dot'),
            obfuscateSeparator: String($('#blai-modal-sub-obfuscate-sep').val() || '·'),
        });

        if (rulesUiState.currentSubruleEditIndex === -1) {
            rulesUiState.currentEditingSubrules.push(subRule);
        } else {
            rulesUiState.currentEditingSubrules[rulesUiState.currentSubruleEditIndex] = subRule;
        }

        clearRegexTargetValidationState();
        if (isDirectSearchFlow || isRelatedFlow || isWorkbenchFlow) {
            const saveResult = saveCurrentEditingRule({ toastMessage: '条目已保存并同步当前楼层', focusLatest: false });
            if (!saveResult.ok) return;
            $('#blai-subrule-edit-modal').fadeOut(150, () => {
                $('#blai-rule-edit-modal').hide();
                clearRuleSearchEditFlow();
                if (isDirectSearchFlow) openRuleSearchModal();
                else if (isRelatedFlow) refreshDiffViewer();
            });
            return;
        }

        $('#blai-subrule-edit-modal').fadeOut(150);
        renderSubrulesToModal();

        if (rulesUiState.currentSubruleEditIndex === -1) {
            const container = $('#blai-edit-subrules-container');
            container.scrollTop(container[0].scrollHeight);
        }
    });

    $(document).off('click', '#blai-modal-sub-cancel').on('click', '#blai-modal-sub-cancel', () => {
        clearRegexTargetValidationState();
        if (isSearchDirectSubruleFlow() || isRelatedDirectSubruleFlow() || isWorkbenchDirectSubruleFlow()) {
            const shouldReturnSearch = isSearchDirectSubruleFlow();
            $('#blai-subrule-edit-modal').fadeOut(150, () => {
                $('#blai-rule-edit-modal').hide();
                clearRuleSearchEditFlow();
                if (shouldReturnSearch) openRuleSearchModal();
            });
            return;
        }
        $('#blai-subrule-edit-modal').fadeOut(150);
    });

    $(document).off('click', '#blai-edit-cancel-x').on('click', '#blai-edit-cancel-x', () => {
        $('#blai-rule-edit-modal').hide();
        if (isSearchGroupEditFlow()) {
            clearRuleSearchEditFlow();
            openRuleSearchModal();
        }
    });
    $(document).off('click', '#blai-transfer-cancel').on('click', '#blai-transfer-cancel', () => closeTransferModal());
    $(document).off('click', '#blai-transfer-copy').on('click', '#blai-transfer-copy', () => runRuleTransfer(false));
    $(document).off('click', '#blai-transfer-move').on('click', '#blai-transfer-move', () => runRuleTransfer(true));
    $(document).off('click', '#blai-rule-transfer-modal').on('click', '#blai-rule-transfer-modal', function(e) {
        if (e.target && e.target.id === 'blai-rule-transfer-modal') closeTransferModal();
    });

    $(document).off('click', '#blai-edit-save').on('click', '#blai-edit-save', () => {
        const saveResult = saveCurrentEditingRule({ toastMessage: '合集保存成功', focusLatest: true });
        if (!saveResult.ok) return;
        $('#blai-rule-edit-modal').hide();
        if (isSearchGroupEditFlow()) {
            clearRuleSearchEditFlow();
            openRuleSearchModal();
        }
    });
}
