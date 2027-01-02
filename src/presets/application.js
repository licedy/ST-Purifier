/**
 * Owns application of a selected/effective Preset to authoritative Veridis settings,
 * including Rule snapshot application and persistence. Global AI settings stay independent. It does not own
 * Preset event registration.
 */
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { markRulesDataDirty } from '../rules/state.js';
import { presetsRuntimeState } from './state.js';
import { logger } from '../log.js';
import { getCurrentCharacterContext, getCurrentChatCompletionPresetName } from '../host/context.js';
import { deepClone } from './model.js';
import { renderTags } from '../rules/view.js';
import { getPresetRules } from './model.js';
import { getPresetForCharacter } from './bindings.js';
import { refreshCharacterBindingUI, updateToolbarUI } from './view.js';
import { reconcileTrackedChatFloors } from '../chat/cleanse.js';

import { canonicalizeRuleForComparison } from '../rules/model.js';

export function normalizeRulesForPresetComparison(rules) {
    return (Array.isArray(rules) ? rules : []).filter(Boolean).map(canonicalizeRuleForComparison);
}

export function describePresetContentChanges(currentRules, savedPresetEntry) {
    const current = normalizeRulesForPresetComparison(currentRules);
    const saved = normalizeRulesForPresetComparison(getPresetRules(savedPresetEntry));
    if (JSON.stringify(current) === JSON.stringify(saved)) return [];

    const reasons = [];
    const savedByName = new Map();
    saved.forEach((r, idx) => {
        const key = `${r.name}#${idx}`;
        savedByName.set(r.name && !savedByName.has(r.name) ? r.name : key, r);
    });
    const currentNames = new Set();

    current.forEach((curRule, idx) => {
        const key = curRule.name && savedByName.has(curRule.name) ? curRule.name : `${curRule.name}#${idx}`;
        currentNames.add(key);
        const oldRule = savedByName.get(key);
        const label = curRule.name || `合集 ${idx + 1}`;
        if (!oldRule) {
            reasons.push(`新增分组「${label}」`);
            return;
        }
        if (curRule.enabled !== oldRule.enabled) {
            reasons.push(`${curRule.enabled ? '启用' : '停用'}了「${label}」`);
        }
        if (JSON.stringify(curRule.subRules) !== JSON.stringify(oldRule.subRules)) {
            if (curRule.subRules.length !== oldRule.subRules.length) {
                const delta = curRule.subRules.length - oldRule.subRules.length;
                reasons.push(`「${label}」${delta > 0 ? `新增 ${delta}` : `删除 ${Math.abs(delta)}`} 条规则`);
            } else {
                reasons.push(`修改了「${label}」`);
            }
        }
    });

    for (const [key, oldRule] of savedByName.entries()) {
        if (!currentNames.has(key)) {
            reasons.push(`删除分组「${oldRule.name || '未命名'}」`);
        }
    }

    if (reasons.length === 0 && current.length === saved.length) {
        reasons.push('调整了规则分组排序');
    }
    return reasons;
}

function hasPresetContentChanges(currentRules, savedPresetEntry) {
    return JSON.stringify(normalizeRulesForPresetComparison(currentRules))
        !== JSON.stringify(normalizeRulesForPresetComparison(getPresetRules(savedPresetEntry)));
}

export function hasActivePresetUnsavedChanges() {
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName];
    const active = settings?.activePreset;
    if (!active || !settings?.presets?.[active]) return false;
    return hasPresetContentChanges(settings.rules || [], settings.presets[active] || []);
}

export function describeActivePresetUnsavedChanges() {
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName];
    const active = settings?.activePreset;
    if (!active || !settings?.presets?.[active]) return '';
    const list = describePresetContentChanges(settings.rules || [], settings.presets[active] || []);
    if (list.length === 0) return '';
    const head = list.slice(0, 3).join('、');
    return list.length > 3 ? `${head} 等 ${list.length} 项` : head;
}

export function applyPresetByName(name, options = {}) {
    const { extension_settings, saveSettingsDebounced } = getAppContext();
    const settings = extension_settings[extensionName];
    const presetName = String(name || '');
    const presetExists = !!(presetName && settings.presets?.[presetName]);
    const presetEntry = presetExists ? settings.presets[presetName] : null;
    settings.activePreset = presetExists ? presetName : '';
    settings.rules = presetExists ? deepClone(getPresetRules(presetEntry)) : [];
    markRulesDataDirty();
    saveSettingsDebounced();
    logger.info(`切换预设: ${presetName || '(临时规则)'}, 存在=${presetExists}`);
    if (!options.skipRender) {
        updateToolbarUI();
        renderTags();
    }
    if (!options.skipReconcile) {
        reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: !options.skipRender });
    }
}

export function applyCharacterPresetBinding(force = false, options = {}) {
    const { extension_settings } = getAppContext();
    const context = getCurrentCharacterContext();
    const chatCompletionPresetName = getCurrentChatCompletionPresetName();
    const bindingSignature = `${context.key || ''}\n${chatCompletionPresetName || ''}`;
    const bindingContextChanged = bindingSignature !== presetsRuntimeState.lastPresetBindingSignature;
    if (!force && !bindingContextChanged) return;
    presetsRuntimeState.lastPresetBindingSignature = bindingSignature;

    const presetName = getPresetForCharacter(context.key, { chatCompletionPresetName });
    if (presetName && presetName !== extension_settings[extensionName].activePreset) {
        applyPresetByName(presetName, {
            skipRender: true,
            skipReconcile: options.skipReconcile === true,
        });
    }
    refreshCharacterBindingUI();
}
