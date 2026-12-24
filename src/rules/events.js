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
import { previewSingleSubRuleOnSample } from './engine.js';
import { validateRegexTargetInput } from './regex.js';
import { applyPresetByName } from '../presets/application.js';
import { markPresetsUiDirty } from '../presets/state.js';
import { updateToolbarUI } from '../presets/view.js';
import { buildPresetEntry, deepClone, getCurrentPresetAiRewriteSettings, getPresetAiRewriteSettings, getPresetRules } from '../presets/model.js';
import { safeHtml } from '../ui/html.js';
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

function isFloorDirectSubruleFlow() {
    return rulesUiState.searchEditFlow.active === true && rulesUiState.searchEditFlow.returnMode === 'floor';
}

function isDirectSubruleSaveFlow() {
    return isSearchDirectSubruleFlow()
        || isRelatedDirectSubruleFlow()
        || isWorkbenchDirectSubruleFlow()
        || isFloorDirectSubruleFlow();
}

function openRuleEditTarget(ruleIndex, subRuleIndex, returnMode) {
    openEditModal(ruleIndex, { source: 'search', returnMode, subRuleIndex });
    if (returnMode !== 'group') {
        openSingleRuleModal(subRuleIndex, { hideEditModal: true });
    }
}

export function openSubRuleEditorFromFloor(ruleIndex, subRuleIndex) {
    const { extension_settings } = getAppContext();
    const rules = extension_settings?.[extensionName]?.rules || [];
    if (!Number.isInteger(ruleIndex) || ruleIndex < 0 || ruleIndex >= rules.length) return false;
    const subRules = Array.isArray(rules[ruleIndex]?.subRules) ? rules[ruleIndex].subRules : [];
    if (!Number.isInteger(subRuleIndex) || subRuleIndex < 0 || subRuleIndex >= subRules.length) return false;
    openRuleEditTarget(ruleIndex, subRuleIndex, 'floor');
    return true;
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

const AI_UPGRADE_SUPPORTED_OPERATORS = new Set(['word_delete', 'hash_pool', 'clause_surgery', 'pattern_unwrap']);

const subruleModeUIMap = {
    simple: {
        tip: '大括号 {词A|词B} 枚举多个候选字词，星号 * 匹配中间任意字词。\n每行写一条规则，适合覆盖同类变体。',
        targetPlaceholder: '每行一条简易组合规则',
        replacementPlaceholder: '每行一个候选词',
    },
    text: {
        tip: '按字面词组精准匹配，同位置优先命中较长词组。\n多项用逗号或换行分隔，支持「词*权重」或重复写词来控制替换概率。',
        targetPlaceholder: '多个词组用逗号或换行分隔',
        replacementPlaceholder: '逗号或换行分隔；可写「原词*3, 新词」控制概率',
    },
    regex: {
        tip: '按标准正则表达式匹配文本，支持用圆括号捕获组提取要保留的句子主干。\n多条正则按行填写；替换项填完后需点右上角「按行识别」。',
        targetPlaceholder: '每行一条正则表达式',
        replacementPlaceholder: '每行一个替换模板，填写后点右上角按行识别',
        regexEditPlaceholder: '修改当前替换模板后，点右上角更新替换项',
    },
};

const subruleOperatorUIMap = {
    clause_surgery: {
        tip: '【本地实时 · 零 API】\n命中独立短句且不超过字数上限（且不含动作保护字）时，整句切除；若后句缺主语会自动补齐，并顺手修正句尾标点。',
        targetLabel: '附加查找词',
        showReplacement: false,
    },
    word_delete: {
        tip: '【本地实时 · 零 API】\n直接删掉命中的冗余词或套话，不替换为同义词。配合下方「清理残余标点」可顺手消掉多余逗号。',
        targetLabel: '待删词组',
        showReplacement: false,
    },
    pattern_unwrap: {
        tip: '【本地实时 · 零 API】\n用正则捕获组拆掉固定句式外壳，只留下你在「保留主干」里指定的 $1/$2 核心内容。',
        targetLabel: '句壳正则',
        showReplacement: true,
        repLabel: '保留主干',
    },
    hash_pool: {
        tip: '【本地实时 · 零 API】\n从候选词池中按比例抽词替换，不在正文留空。\n支持写「原词*3, 新词」或重复原词，抽中原词时静默保留不记改动。',
        targetLabel: '查找词组',
        showReplacement: true,
        repLabel: '候选词池',
    },
    obfuscate: {
        tip: '【本地实时 · 零 API】\n将敏感词转为插符、同音字或拼音变形。推荐把「生效位置」设为「仅提示词」，屏幕阅读不变，发给主模型时自动避敏。',
        targetLabel: '避敏词组',
        showReplacement: false,
    },
    ai_rewrite: {
        tip: '【智能监控 + 副 API 改写】\n本地绝不硬删改原文。\n· 关闭自动 AI 改写：零 API 开销，命中处归入楼层「智能监控」，可随时点该楼「AI 润色」统一改写。\n· 开启自动 AI 改写：收到回复后自动把命中处交副 API 一次自然重写。',
        targetLabel: '监控 / 触发词句',
        showReplacement: false,
    },
};

const staticSubruleHelpTips = {
    ai_upgrade: '关闭副 API 或手动未触发时，先按当前本地算子实时处理兜底；\n触发副 API 改写（自动或手动点楼层 AI 润色）时，改由副模型结合上下文重写整句。\n右侧下拉框可限制为「仅全篇润色」时才交副 API 改写。',
    max_clause_len: '仅当命中的独立短句（扣除标点后）字数不超过此上限时才整句切除；超过字数的长分句会自动放行，避免误删剧情。',
    guard_chars: '短句中只要包含任意一个保护字（常见动作/介词字），即视为包含有效剧情动作，自动跳过整句切除。',
    skeletons: '按顺序组合多个词根槽位，一键覆盖同类套句变体。\n语法：槽位之间用 + 连接，槽位内用 | 枚举同义词，末尾加 ? 表示该槽位可选。',
    obfuscate_mode: '选择本地离线避敏变形方式：\n· 插符避敏：字间插入右侧自定义符号\n· 同音字混合：替换为近似同音字\n· 拼音类：转为无调/带调拼音或首字母',
    replacements: '多个候选词用逗号或换行分隔。\n支持用「词*次数」（如重复写 3 次或写「原词*3, 新词」）设置权重，按独立份数抽签。\n把原词放入池中即可按比例静默保留不改，且不会在透视窗记为多余改动。',
    ai_prompt: '仅在副 API 改写命中本条规则的句子时，作为针对性指令附给副模型；\n本地直接删改与词池平替不会读取此栏。留空则按副 API 全局提示词处理。',
    channel: '与酒馆原生正则的「显示 / 提示词」概念完全一致：\n· 显示与提示词：屏幕显示会改，发给主模型的历史提示词也会改（最常用）。\n· 仅提示词：屏幕保留原文不动，仅发给主模型的历史提示词里洗净，不改本地聊天记录；适合避敏与防主模型复读套话。\n· 仅显示：只改屏幕给你看的样子，发给主模型的提示词仍送原文。',
    pick_strategy: '· 稳定轮换：同一楼层同一位置每次渲染都固定抽到同一个候选词，刷新不闪烁，仍可在楼层角标点「换词」手切。\n· 随机选取：每次抽词按候选池权重实时随机。',
    full_passage_only: '勾选后，本条智能改写规则在「精准局部改写」模式下不会送给副 API，也不会把无关句子塞进局部改写清单；\n仅当副 API 切换为「全篇润色」模式时才会高亮标注并参与整篇润色判断。',
    skip_dialogue: '勾选后自动跳过中英文引号内的角色台词，只净化旁白叙述，保护角色说话习惯。',
    stitch_punct: '删掉词语后，若紧挨着出现多余的逗号、顿号或重复标点，自动顺手清理避免断句残标点。',
    protect_words: '填写包含查找词、但本身属于正常表达的完整词组（逗号分隔）。命中这些完整词时自动跳过本条规则。',
};

function resolveSubruleHelpTipText(tipKey) {
    if (tipKey === 'mode') {
        const mode = String($('#blai-modal-sub-mode').val() || 'simple');
        return (subruleModeUIMap[mode] || subruleModeUIMap.simple).tip;
    }
    if (tipKey === 'operator') {
        const rawOperator = String($('#blai-modal-sub-operator').val() || 'hash_pool');
        const operator = rawOperator === 'monitor_only' ? 'ai_rewrite' : rawOperator;
        return (subruleOperatorUIMap[operator] || subruleOperatorUIMap.hash_pool).tip;
    }
    return staticSubruleHelpTips[tipKey] || '';
}

function refreshOpenSubruleHelpTip(tipKey) {
    const $openBox = $(`#blai-subrule-edit-modal .blai-help-tip-box[data-tip-for="${tipKey}"]`);
    if (!$openBox.length) return;
    $openBox.text(resolveSubruleHelpTipText(tipKey));
}

function closeHiddenSubruleHelpTips() {
    $('#blai-subrule-edit-modal .blai-help-tip-box').each(function() {
        const $box = $(this);
        if ($box.closest('[hidden]').length > 0) {
            const key = String($box.attr('data-tip-for') || '');
            if (key) {
                $(`#blai-subrule-edit-modal .blai-help-tip-btn[data-tip-key="${key}"]`)
                    .removeClass('is-open')
                    .attr('aria-expanded', 'false');
            }
            $box.remove();
        }
    });
}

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

function normalizeModalOperatorValue(rawOperator) {
    if (rawOperator === 'monitor_only') return 'ai_rewrite';
    return SUBRULE_OPERATORS.includes(rawOperator) ? rawOperator : 'hash_pool';
}

function syncSubruleAiPromptVisibility(rawOperator) {
    const operator = normalizeModalOperatorValue(rawOperator);
    const supportsAiUpgrade = AI_UPGRADE_SUPPORTED_OPERATORS.has(operator);
    $('#blai-modal-sub-ai-upgrade-wrap').prop('hidden', !supportsAiUpgrade);
    const aiUpgradeChecked = supportsAiUpgrade && $('#blai-modal-sub-ai-upgrade').prop('checked') === true;
    $('#blai-modal-sub-ai-upgrade-scope').prop('hidden', !aiUpgradeChecked);
    $('#blai-modal-sub-full-passage-only-wrap').prop('hidden', operator !== 'ai_rewrite');
    const showAiPrompt = operator === 'ai_rewrite' || aiUpgradeChecked;
    const $promptField = $('#blai-modal-sub-ai-prompt-field');
    const $targetSlot = operator === 'ai_rewrite'
        ? $('#blai-modal-sub-smart-ai-prompt-slot')
        : $('#blai-modal-sub-ai-upgrade-prompt-slot');
    if ($promptField.length && $targetSlot.length && $promptField.parent()[0] !== $targetSlot[0]) {
        $targetSlot.append($promptField);
    }
    $promptField.prop('hidden', !showAiPrompt);
    $('#blai-modal-sub-ai-prompt').prop('disabled', !showAiPrompt);
}

function buildDraftSubRuleFromModal() {
    const mode = String($('#blai-modal-sub-mode').val() || 'simple');
    const operator = normalizeModalOperatorValue(String($('#blai-modal-sub-operator').val() || 'hash_pool'));
    const rewriteMode = operator === 'ai_rewrite' ? 'ai' : 'program';
    const tStr = String($('#blai-modal-sub-target').val() || '');
    const existingSkeletons = $('#blai-modal-sub-skeletons').data('existing-skeletons') || [];
    const skeletons = operator === 'clause_surgery'
        ? parseSkeletonTextareaToList($('#blai-modal-sub-skeletons').val(), existingSkeletons)
        : [];
    const targets = parseInputToWords(tStr, mode, { isTarget: true });

    const usesReplacementField = operator === 'pattern_unwrap' || operator === 'hash_pool';
    let replacements = [];
    if (usesReplacementField) {
        replacements = getSingleRuleReplacementValues(mode);
        if (mode === 'regex') {
            const pendingDraft = String($('#blai-modal-sub-rep').val() ?? '').replace(/\r/g, '');
            if (pendingDraft.trim() !== '') {
                const extra = pendingDraft.split('\n').map((line) => (line.trim() === '' ? '' : line));
                replacements = [...replacements, ...extra];
            }
        }
    }

    const supportsAiUpgrade = AI_UPGRADE_SUPPORTED_OPERATORS.has(operator);
    const aiUpgrade = supportsAiUpgrade && $('#blai-modal-sub-ai-upgrade').prop('checked') === true;
    const aiScope = operator === 'ai_rewrite'
        ? ($('#blai-modal-sub-full-passage-only').prop('checked') === true ? 'full_passage' : 'all')
        : (aiUpgrade && String($('#blai-modal-sub-ai-upgrade-scope').val() || 'all') === 'full_passage' ? 'full_passage' : 'all');
    const selectedChannel = operator === 'ai_rewrite'
        ? 'both'
        : String($('#blai-modal-sub-channel').val() || 'both');

    const draftSub = {
        targets,
        replacements,
        mode,
        rewriteMode,
        enabled: true,
    };
    applyGovernanceToSubRule(draftSub, {
        operator,
        channel: selectedChannel,
        pickStrategy: String($('#blai-modal-sub-pick-strategy').val() || 'hash'),
        skipDialogue: $('#blai-modal-sub-skip-dialogue').prop('checked') === true,
        clauseSurgery: $('#blai-modal-sub-clause-surgery').prop('checked') === true,
        aiUpgrade,
        aiScope,
        protectWords: parseProtectWordsInput($('#blai-modal-sub-protect-words').val()),
        maxClauseLen: clampClauseMaxLen($('#blai-modal-sub-max-clause-len').val(), 16),
        guardChars: normalizeClauseGuardChars($('#blai-modal-sub-guard-chars').val()),
        skeletons,
        obfuscateMode: String($('#blai-modal-sub-obfuscate-mode').val() || 'separator_dot'),
        obfuscateSeparator: String($('#blai-modal-sub-obfuscate-sep').val() || '·'),
    });
    return { draftSub, mode, operator, rawTarget: tStr };
}

export function updateSubruleModalLivePreview() {
    const $output = $('#blai-modal-sub-preview-output');
    if (!$output.length) return;

    const sampleText = String($('#blai-modal-sub-preview-input').val() ?? '');
    if (!sampleText.trim()) {
        $output.html('<span class="blai-subrule-preview-placeholder">输入测试句后实时显示改后结果</span>');
        return;
    }

    const { draftSub, mode, operator, rawTarget } = buildDraftSubRuleFromModal();
    if (mode === 'regex' && !(operator === 'clause_surgery' && !rawTarget.trim() && (draftSub.skeletons || []).length > 0)) {
        const validation = validateRegexTargetInput(rawTarget);
        if (!validation.ok) {
            $output.html('<span class="blai-subrule-preview-note is-warn">正则表达式有误，修正后显示预览</span>');
            return;
        }
    }

    if ((draftSub.targets || []).length === 0 && (draftSub.skeletons || []).length === 0) {
        $output.html('<span class="blai-subrule-preview-note">请先填写上方匹配内容</span>');
        return;
    }

    const { extension_settings } = getAppContext();
    const baseSettings = extension_settings?.[extensionName] || {};
    const preview = previewSingleSubRuleOnSample(sampleText, draftSub, baseSettings);
    const renderedResult = preview.outputText.trim()
        ? `<div class="blai-subrule-preview-result ${preview.changed ? 'is-changed' : ''}">${safeHtml(preview.outputText)}</div>`
        : '<div class="blai-subrule-preview-result is-deleted">（整句已切除）</div>';
    const noteHtml = preview.statusNote
        ? `<div class="blai-subrule-preview-meta">${safeHtml(preview.statusNote)}</div>`
        : '';
    $output.html(`${renderedResult}${noteHtml}`);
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
    refreshOpenSubruleHelpTip('mode');
    validateRegexTargetField();
    updateSubruleModalLivePreview();
}

function applySubruleObfuscateModeUI() {
    const obfMode = String($('#blai-modal-sub-obfuscate-mode').val() || 'separator_dot');
    $('#blai-modal-sub-obfuscate-sep-field').prop('hidden', obfMode !== 'separator_dot');
}

function applySubruleOperatorUI(rawOperator) {
    const operator = normalizeModalOperatorValue(rawOperator);
    const opConfig = subruleOperatorUIMap[operator] || subruleOperatorUIMap.hash_pool;

    $('#blai-modal-sub-target-label').text(opConfig.targetLabel);
    $('#blai-modal-sub-clause-panel').prop('hidden', operator !== 'clause_surgery');
    $('#blai-modal-sub-obfuscate-panel').prop('hidden', operator !== 'obfuscate');
    $('#blai-modal-sub-rep-field').prop('hidden', !opConfig.showReplacement);
    if (opConfig.repLabel) {
        $('#blai-modal-sub-rep-label').text(opConfig.repLabel);
    }

    const isAi = operator === 'ai_rewrite';
    $('#blai-modal-sub-rewrite-mode').val(isAi ? 'ai' : 'program');
    syncSubruleAiPromptVisibility(operator);

    if ($('#blai-modal-sub-channel').val() === 'monitor') {
        $('#blai-modal-sub-channel').val('both');
    }

    const showChannel = operator !== 'ai_rewrite';
    const showPickStrategy = operator === 'hash_pool';
    $('#blai-modal-sub-channel-field').prop('hidden', !showChannel);
    $('#blai-modal-sub-pick-strategy-field').prop('hidden', !showPickStrategy);
    $('#blai-modal-sub-gov-select-grid').prop('hidden', !showPickStrategy);
    $('#blai-modal-sub-clause-surgery-wrap').prop('hidden', operator !== 'word_delete');

    if (operator === 'word_delete' || operator === 'clause_surgery') {
        $('#blai-modal-sub-clause-surgery').prop('checked', true);
    }
    if (operator === 'hash_pool' && !$('#blai-modal-sub-pick-strategy').val()) {
        $('#blai-modal-sub-pick-strategy').val('hash');
    }
    if (operator === 'pattern_unwrap' && $('#blai-modal-sub-mode').val() !== 'regex') {
        $('#blai-modal-sub-mode').val('regex').trigger('change');
    }

    applySubruleObfuscateModeUI();
    refreshOpenSubruleHelpTip('operator');
    closeHiddenSubruleHelpTips();
    validateRegexTargetField();
    updateSubruleModalLivePreview();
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

    $(document).off('click', 'button.blai-wb-channel-btn').on('click', 'button.blai-wb-channel-btn', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const rawNext = String($(this).attr('data-next-channel') || 'both');
        const nextChannel = rawNext === 'prompt' || rawNext === 'display' ? rawNext : 'both';
        const rules = extension_settings[extensionName].rules || [];
        const targetSubRule = rules[ruleIndex]?.subRules?.[subRuleIndex];
        if (!targetSubRule) return;

        const gov = normalizeSubRuleGovernance(targetSubRule);
        if (gov.isSmartAi) return;

        applyGovernanceToSubRule(targetSubRule, {
            ...gov,
            channel: nextChannel,
        });
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        syncLiveFloorsAfterRuleChange();
    });

    $(document).off('click', '.blai-wb-row-del').on('click', '.blai-wb-row-del', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const ruleIndex = Number($(this).attr('data-rule-index'));
        const subRuleIndex = Number($(this).attr('data-subrule-index'));
        const rules = extension_settings[extensionName].rules || [];
        const targetRule = rules[ruleIndex];
        if (!targetRule || !Array.isArray(targetRule.subRules)) return;
        if (!Number.isInteger(subRuleIndex) || subRuleIndex < 0 || subRuleIndex >= targetRule.subRules.length) return;
        if (!confirm('确定要删除这条规则吗？')) return;
        targetRule.subRules.splice(subRuleIndex, 1);
        markRulesDataDirty();
        saveSettingsDebounced();
        renderTagsPreserveBatchSelection();
        renderRuleSearchModal();
        syncLiveFloorsAfterRuleChange();
        showToast('规则已删除');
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

    $(document).off('change', '#blai-modal-sub-ai-upgrade').on('change', '#blai-modal-sub-ai-upgrade', function() {
        const operator = String($('#blai-modal-sub-operator').val() || 'hash_pool');
        syncSubruleAiPromptVisibility(operator);
        closeHiddenSubruleHelpTips();
        updateSubruleModalLivePreview();
    });

    $(document).off('change', '#blai-modal-sub-obfuscate-mode').on('change', '#blai-modal-sub-obfuscate-mode', function() {
        applySubruleObfuscateModeUI();
        updateSubruleModalLivePreview();
    });

    $(document).off('input', '#blai-modal-sub-target').on('input', '#blai-modal-sub-target', () => {
        if ($('#blai-modal-sub-mode').val() === 'regex') validateRegexTargetField();
        updateSubruleModalLivePreview();
    });

    $(document).off('input change', '#blai-subrule-edit-modal input, #blai-subrule-edit-modal textarea, #blai-subrule-edit-modal select')
        .on('input change', '#blai-subrule-edit-modal input, #blai-subrule-edit-modal textarea, #blai-subrule-edit-modal select', function(e) {
            const id = e.target?.id || '';
            if (id === 'blai-modal-sub-mode' || id === 'blai-modal-sub-operator' || id === 'blai-modal-sub-remark') return;
            updateSubruleModalLivePreview();
        });

    $(document).off('click', '#blai-subrule-edit-modal .blai-help-tip-btn').on('click', '#blai-subrule-edit-modal .blai-help-tip-btn', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const $btn = $(this);
        const tipKey = String($btn.attr('data-tip-key') || '');
        if (!tipKey) return;

        const $existing = $(`#blai-subrule-edit-modal .blai-help-tip-box[data-tip-for="${tipKey}"]`);
        $('#blai-subrule-edit-modal .blai-help-tip-box').remove();
        $('#blai-subrule-edit-modal .blai-help-tip-btn').removeClass('is-open').attr('aria-expanded', 'false');
        if ($existing.length > 0) return;

        const tipText = resolveSubruleHelpTipText(tipKey);
        if (!tipText) return;

        const $anchorRow = $btn.closest('.blai-field-label-row, .blai-subrule-inline-opt, .blai-subrule-mode-row');
        const $tipBox = $('<div>', {
            class: 'blai-help-tip-box',
            'data-tip-for': tipKey,
            role: 'note',
            text: tipText,
        });
        if ($anchorRow.length) {
            $anchorRow.after($tipBox);
        } else {
            $btn.after($tipBox);
        }
        $btn.addClass('is-open').attr('aria-expanded', 'true');
    });

    $(document).off('click', '#blai-modal-sub-regex-recognize').on('click', '#blai-modal-sub-regex-recognize', () => {
        const result = recognizeRegexReplacementInput();
        if (!result.ok) {
            $('#blai-modal-sub-rep').trigger('focus');
        }
        updateSubruleModalLivePreview();
    });

    $(document).off('click', '.blai-regex-replacement-chip-main').on('click', '.blai-regex-replacement-chip-main', function() {
        if (startEditingRegexReplacementInput($(this).data('index'))) {
            $('#blai-modal-sub-rep').trigger('focus');
            updateSubruleModalLivePreview();
        }
    });

    $(document).off('click', '.blai-regex-replacement-chip-remove').on('click', '.blai-regex-replacement-chip-remove', function(e) {
        e.preventDefault();
        e.stopPropagation();
        removeRegexReplacementInput($(this).data('index'));
        updateSubruleModalLivePreview();
    });

    $(document).off('click', '#blai-modal-sub-delete').on('click', '#blai-modal-sub-delete', function(e) {
        e.preventDefault();
        const editIdx = rulesUiState.currentSubruleEditIndex;
        if (!Number.isInteger(editIdx) || editIdx < 0 || editIdx >= rulesUiState.currentEditingSubrules.length) return;
        if (!confirm('确定要删除这条规则吗？')) return;

        const isDirectSearchFlow = isSearchDirectSubruleFlow();
        const isRelatedFlow = isRelatedDirectSubruleFlow();
        const isDirectFlow = isDirectSubruleSaveFlow();

        rulesUiState.currentEditingSubrules.splice(editIdx, 1);
        clearRegexTargetValidationState();

        if (isDirectFlow) {
            const rules = extension_settings[extensionName].rules || [];
            const groupIdx = rulesUiState.currentEditingIndex;
            const remainingValid = rulesUiState.currentEditingSubrules.filter(isValidSubruleEntry);
            if (Number.isInteger(groupIdx) && groupIdx >= 0 && groupIdx < rules.length) {
                if (remainingValid.length === 0) {
                    rules[groupIdx].subRules = [];
                    markRulesDataDirty();
                    saveSettingsDebounced();
                    renderTagsPreserveBatchSelection();
                    renderRuleSearchModal();
                    syncLiveFloorsAfterRuleChange();
                    showToast('规则已删除');
                } else {
                    const saveResult = saveCurrentEditingRule({ toastMessage: '规则已删除', focusLatest: false });
                    if (!saveResult.ok) return;
                }
            }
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
        showToast('规则已删除');
    });

    $(document).off('click', '#blai-modal-sub-save').on('click', '#blai-modal-sub-save', function() {
        const mode = String($('#blai-modal-sub-mode').val() || 'simple');
        const operator = normalizeModalOperatorValue(String($('#blai-modal-sub-operator').val() || 'hash_pool'));
        const rewriteMode = operator === 'ai_rewrite' ? 'ai' : 'program';
        const tStr = String($('#blai-modal-sub-target').val() || '');
        const remarkStr = String($('#blai-modal-sub-remark').val() || '').trim();
        const aiPromptTemplate = String($('#blai-modal-sub-ai-prompt').val() || '').trim();
        const isDirectSearchFlow = isSearchDirectSubruleFlow();
        const isRelatedFlow = isRelatedDirectSubruleFlow();
        const isDirectFlow = isDirectSubruleSaveFlow();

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

        const usesReplacementField = operator === 'pattern_unwrap' || operator === 'hash_pool';
        if (usesReplacementField && mode === 'regex' && hasPendingRegexReplacementInput()) {
            showToast('替换框里还有未识别的内容，请先点右上角“按行识别”。');
            $('#blai-modal-sub-rep').trigger('focus');
            return;
        }

        const targets = parseInputToWords(tStr, mode, { isTarget: true });
        const replacements = usesReplacementField ? getSingleRuleReplacementValues(mode) : [];

        if (targets.length === 0 && skeletons.length === 0) {
            showToast(operator === 'clause_surgery' ? '请至少填写附加查找词或一条槽位骨架！' : '匹配内容不能为空！');
            $('#blai-modal-sub-target').trigger('focus');
            return;
        }

        if ((operator === 'hash_pool' || operator === 'pattern_unwrap') && replacements.filter((item) => String(item ?? '').trim()).length === 0) {
            showToast('当前算子需要至少填写一个替换项（若想直接删除请切换为“直删瘦身”或“分句手术刀”）。');
            $('#blai-modal-sub-rep').trigger('focus');
            return;
        }

        const supportsAiUpgrade = AI_UPGRADE_SUPPORTED_OPERATORS.has(operator);
        const aiUpgrade = supportsAiUpgrade && $('#blai-modal-sub-ai-upgrade').prop('checked') === true;
        const aiScope = operator === 'ai_rewrite'
            ? ($('#blai-modal-sub-full-passage-only').prop('checked') === true ? 'full_passage' : 'all')
            : (aiUpgrade && String($('#blai-modal-sub-ai-upgrade-scope').val() || 'all') === 'full_passage' ? 'full_passage' : 'all');
        const keepsAiPrompt = operator === 'ai_rewrite' || aiUpgrade;

        const previousSubRule = rulesUiState.currentSubruleEditIndex >= 0
            ? rulesUiState.currentEditingSubrules[rulesUiState.currentSubruleEditIndex]
            : null;
        const previousGov = previousSubRule ? normalizeSubRuleGovernance(previousSubRule) : null;
        const subRule = {
            targets,
            replacements,
            mode,
            rewriteMode,
            remark: remarkStr,
            aiPromptTemplate: keepsAiPrompt ? aiPromptTemplate : '',
            enabled: previousSubRule?.enabled !== false,
        };
        const selectedChannel = operator === 'ai_rewrite'
            ? 'both'
            : String($('#blai-modal-sub-channel').val() || 'both');

        applyGovernanceToSubRule(subRule, {
            operator,
            channel: selectedChannel,
            pickStrategy: String($('#blai-modal-sub-pick-strategy').val() || 'hash'),
            skipDialogue: $('#blai-modal-sub-skip-dialogue').prop('checked') === true,
            clauseSurgery: $('#blai-modal-sub-clause-surgery').prop('checked') === true,
            aiUpgrade,
            aiScope,
            protectWords: parseProtectWordsInput($('#blai-modal-sub-protect-words').val()),
            densityGate: previousGov?.densityGate?.enabled ? previousGov.densityGate : { enabled: false },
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
        if (isDirectFlow) {
            const saveResult = saveCurrentEditingRule({ toastMessage: '规则已保存并同步当前楼层', focusLatest: false });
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
        if (isDirectSubruleSaveFlow()) {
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
