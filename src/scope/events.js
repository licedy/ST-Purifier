// Owns Scope management actions, Scope-setting mutations, and their save boundary; parsing stays in scope/model.js.
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { showToast } from '../ui/notifications.js';
import { reconcileTrackedChatFloors } from '../chat/cleanse.js';
import { closeScopeTagsModal, openScopeTagsModal, renderScopeTagsModal } from './view.js';
import {
    DEFAULT_SCOPE_TAG_GROUP_ID,
    createScopeExcludePatternId,
    createScopeTagGroupId,
    createScopeTagId,
    createTargetScopeTagId,
    formatScopeTagInput,
    getBuiltinScopeTagKeyForStartTag,
    getCotScopeTagBuiltinKeys,
    isCotScopeTagEntry,
    mergeScopeTagsWithBuiltins,
    normalizeScopeExcludePatternList,
    normalizeScopeTagBuiltinDismissedList,
    normalizeScopeTagCollapsedGroupList,
    normalizeScopeTagGroupList,
    normalizeScopeTagList,
    normalizeTargetScopeTagList,
    parseScopeExcludePatternInput,
    parseScopeTagInput,
} from './model.js';

export function bindScopeEvents() {
    const { extension_settings, saveSettingsDebounced } = getAppContext();
    const settings = extension_settings[extensionName];

    const clearScopeTagValidationState = () => {
        $('#blai-scope-tag-input').removeClass('blai-invalid').removeAttr('aria-invalid');
        $('#blai-scope-tag-error').removeClass('is-visible').text('');
    };
    const applyScopeTagValidationError = (message) => {
        $('#blai-scope-tag-input').addClass('blai-invalid').attr('aria-invalid', 'true');
        $('#blai-scope-tag-error').addClass('is-visible').text(message);
    };
    const clearExcludePatternValidationState = () => {
        $('#blai-exclude-pattern-quick-input').removeClass('blai-invalid').removeAttr('aria-invalid');
        $('#blai-exclude-pattern-error').removeClass('is-visible').text('');
    };
    const applyExcludePatternValidationError = (message) => {
        $('#blai-exclude-pattern-quick-input').addClass('blai-invalid').attr('aria-invalid', 'true');
        $('#blai-exclude-pattern-error').addClass('is-visible').text(message);
    };

    const getScopeTagEditId = () => String($('#blai-scope-tag-input').data('scope-edit-id') || '');
    const resetScopeTagEditor = () => {
        $('#blai-scope-tag-input').val('').data('scope-edit-id', '');
        $('#blai-scope-tag-label-input').val('');
        $('#blai-scope-tag-group-select').val(DEFAULT_SCOPE_TAG_GROUP_ID);
        $('#blai-scope-tag-editor-modal').removeClass('blai-is-open').attr('aria-hidden', 'true');
        $('#blai-scope-tag-action-menu').prop('hidden', true);
        $('#blai-scope-tag-menu-open').attr('aria-expanded', 'false');
        clearScopeTagValidationState();
        renderScopeTagsModal();
    };
    const buildScopeTagInputFromEditor = () => {
        const rawTagText = String($('#blai-scope-tag-input').val() || '').trim();
        const labelText = String($('#blai-scope-tag-label-input').val() || '').trim();
        if (!rawTagText) return '';
        if (rawTagText.includes('//')) {
            const [tagPart, ...labelParts] = rawTagText.split('//');
            const normalizedLabel = labelText || labelParts.join('//').trim();
            return normalizedLabel ? `${tagPart.trim()}//${normalizedLabel}` : tagPart.trim();
        }
        return labelText ? `${rawTagText}//${labelText}` : rawTagText;
    };

    const getScopeTagGroups = () => normalizeScopeTagGroupList(settings.scopeTagGroups);
    const getScopeTagGroupIds = () => new Set(getScopeTagGroups().map((group) => group.id));
    const resolveScopeTagGroupId = (groupId) => {
        const candidate = String(groupId || DEFAULT_SCOPE_TAG_GROUP_ID).trim() || DEFAULT_SCOPE_TAG_GROUP_ID;
        return getScopeTagGroupIds().has(candidate) ? candidate : DEFAULT_SCOPE_TAG_GROUP_ID;
    };
    const renderScopeTagGroupOptions = (selectedGroupId = DEFAULT_SCOPE_TAG_GROUP_ID) => {
        const groups = getScopeTagGroups();
        const $select = $('#blai-scope-tag-group-select');
        $select.empty();
        groups.forEach((group) => $('<option>').val(group.id).text(group.name).appendTo($select));
        $select.val(resolveScopeTagGroupId(selectedGroupId));
    };
    const getSelectedScopeTagGroupId = () => resolveScopeTagGroupId($('#blai-scope-tag-group-select').val());
    const normalizeScopeTagsToKnownGroups = (scopeTags) => {
        const groupIds = getScopeTagGroupIds();
        return normalizeScopeTagList(scopeTags).map((tag) => {
            const groupId = String(tag.groupId || DEFAULT_SCOPE_TAG_GROUP_ID).trim() || DEFAULT_SCOPE_TAG_GROUP_ID;
            return groupIds.has(groupId) ? tag : { ...tag, groupId: DEFAULT_SCOPE_TAG_GROUP_ID };
        });
    };
    const closeScopeTagActionMenu = () => {
        $('#blai-scope-tag-action-menu').prop('hidden', true);
        $('#blai-scope-tag-menu-open').attr('aria-expanded', 'false');
    };
    const openScopeTagEditor = (scopeTag = null) => {
        const formattedInput = scopeTag ? formatScopeTagInput(scopeTag) : '';
        const tagSource = formattedInput.split('//')[0]?.trim() || '';
        const tagName = tagSource.match(/^<([^<>/\s]+)>$/)?.[1] || tagSource;
        renderScopeTagGroupOptions(scopeTag?.groupId || DEFAULT_SCOPE_TAG_GROUP_ID);
        $('#blai-scope-tag-input').val(scopeTag ? tagName : '').data('scope-edit-id', scopeTag?.id || '');
        $('#blai-scope-tag-label-input').val(scopeTag?.label || '');
        clearScopeTagValidationState();
        renderScopeTagsModal();
        $('#blai-scope-tag-editor-modal').addClass('blai-is-open').attr('aria-hidden', 'false');
        window.setTimeout(() => $('#blai-scope-tag-input').trigger('focus'), 20);
    };

    const persistTargetScopeTags = (entries) => {
        const normalized = normalizeTargetScopeTagList(entries);
        settings.targetScopeTags = normalized;
        settings.scopeTagMode = 'protect';
        settings.twoLevelScopeMigrated = true;
        saveSettingsDebounced();
        renderScopeTagsModal();
        reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });
        return normalized;
    };

    const persistScopeExcludePatterns = (entries) => {
        const normalized = normalizeScopeExcludePatternList(entries);
        settings.scopeExcludePatterns = normalized;
        settings.scopeTagMode = 'protect';
        settings.twoLevelScopeMigrated = true;
        saveSettingsDebounced();
        renderScopeTagsModal();
        reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });
        return normalized;
    };

    const persistScopeTagGroups = (groups, options = {}) => {
        const normalizedGroups = normalizeScopeTagGroupList(groups);
        settings.scopeTagGroups = normalizedGroups;
        settings.scopeTagCollapsedGroups = normalizeScopeTagCollapsedGroupList(settings.scopeTagCollapsedGroups, normalizedGroups);
        const knownGroupIds = new Set(normalizedGroups.map((group) => group.id));
        const currentScopeTags = mergeScopeTagsWithBuiltins(settings.scopeTags, settings.scopeTagBuiltinDismissed);
        settings.scopeTags = normalizeScopeTagList(currentScopeTags).map((tag) => {
            const groupId = String(tag.groupId || DEFAULT_SCOPE_TAG_GROUP_ID).trim() || DEFAULT_SCOPE_TAG_GROUP_ID;
            return knownGroupIds.has(groupId) ? tag : { ...tag, groupId: DEFAULT_SCOPE_TAG_GROUP_ID };
        });
        saveSettingsDebounced();
        renderScopeTagsModal();
        renderScopeTagGroupOptions($('#blai-scope-tag-group-select').val() || DEFAULT_SCOPE_TAG_GROUP_ID);
        if (options.focusGroupId) {
            window.setTimeout(() => {
                const escapedGroupId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                    ? CSS.escape(options.focusGroupId)
                    : String(options.focusGroupId).replace(/["\\]/g, '\\$&');
                $(`#blai-scope-tags-list .blai-clean-group-name-input[data-group-id="${escapedGroupId}"]`).trigger('focus').trigger('select');
            }, 20);
        }
    };

    const persistScopeTags = (scopeTags, options = {}) => {
        settings.scopeTagGroups = getScopeTagGroups();
        const sourceScopeTags = normalizeScopeTagsToKnownGroups(scopeTags);
        const representedBuiltinKeys = new Set(sourceScopeTags.map((tag) => tag.builtinKey).filter(Boolean));
        const dismissedBuiltinKeys = normalizeScopeTagBuiltinDismissedList(
            options.dismissedBuiltinKeys ?? settings.scopeTagBuiltinDismissed
        ).filter((builtinKey) => !representedBuiltinKeys.has(builtinKey));
        const normalized = mergeScopeTagsWithBuiltins(sourceScopeTags, dismissedBuiltinKeys);
        settings.scopeTagBuiltinDismissed = dismissedBuiltinKeys;
        settings.scopeTags = normalizeScopeTagsToKnownGroups(normalized);
        settings.scopeTagMode = 'protect';
        settings.twoLevelScopeMigrated = true;
        saveSettingsDebounced();
        renderScopeTagsModal();
        reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });
        return normalized;
    };

    const saveQuickTargetScopeTag = () => {
        const $input = $('#blai-target-scope-quick-input');
        const rawInput = String($input.val() || '').trim();
        if (!rawInput) {
            showToast('先输入目标正文标签');
            $input.trigger('focus');
            return false;
        }
        const parsed = parseScopeTagInput(rawInput);
        if (!parsed.ok) {
            showToast(parsed.error.message, true);
            $input.trigger('focus');
            return false;
        }
        const currentTargets = normalizeTargetScopeTagList(settings.targetScopeTags);
        const lowerName = parsed.value.tagName.toLowerCase();
        if (currentTargets.some((tag) => tag.tagName.toLowerCase() === lowerName)) {
            showToast('该目标正文标签已存在，无需重复添加。', true);
            $input.trigger('focus');
            return false;
        }
        persistTargetScopeTags([
            ...currentTargets,
            {
                id: createTargetScopeTagId(),
                tagName: parsed.value.tagName,
                startTag: parsed.value.startTag,
                endTag: parsed.value.endTag,
                label: parsed.value.label,
                enabled: true,
            },
        ]);
        $input.val('');
        showToast('目标正文标签已添加');
        return true;
    };

    const saveQuickExcludePattern = () => {
        const $input = $('#blai-exclude-pattern-quick-input');
        const rawInput = String($input.val() || '').trim();
        if (!rawInput) {
            applyExcludePatternValidationError('先输入需要剥离的美化正则表达式。');
            $input.trigger('focus');
            return false;
        }
        const parsed = parseScopeExcludePatternInput(rawInput);
        if (!parsed.ok) {
            applyExcludePatternValidationError(parsed.error.message);
            $input.trigger('focus');
            return false;
        }
        const currentPatterns = normalizeScopeExcludePatternList(settings.scopeExcludePatterns);
        if (currentPatterns.some((entry) => entry.pattern === parsed.value.pattern)) {
            applyExcludePatternValidationError('该美化剥离正则已存在，无需重复添加。');
            $input.trigger('focus');
            return false;
        }
        clearExcludePatternValidationState();
        persistScopeExcludePatterns([
            ...currentPatterns,
            {
                id: createScopeExcludePatternId(),
                pattern: parsed.value.pattern,
                label: parsed.value.label,
                enabled: true,
            },
        ]);
        $input.val('');
        showToast('美化剥离正则已添加');
        return true;
    };

    const saveScopeTag = () => {
        const parsed = parseScopeTagInput(buildScopeTagInputFromEditor());
        if (!parsed.ok) {
            applyScopeTagValidationError(parsed.error.message);
            $('#blai-scope-tag-input').trigger('focus');
            return false;
        }
        const editId = getScopeTagEditId();
        const scopeTags = mergeScopeTagsWithBuiltins(settings.scopeTags, settings.scopeTagBuiltinDismissed);
        const currentTag = editId ? scopeTags.find((tag) => tag.id === editId) : null;
        if (scopeTags.find((tag) => tag.tagName.toLowerCase() === parsed.value.tagName.toLowerCase() && tag.id !== editId)) {
            applyScopeTagValidationError('该保护子标签已存在，无需重复添加。');
            $('#blai-scope-tag-input').trigger('focus');
            return false;
        }
        const currentBuiltinKey = currentTag?.builtinKey || '';
        const inferredBuiltinKey = getBuiltinScopeTagKeyForStartTag(parsed.value.startTag);
        const nextBuiltinKey = currentBuiltinKey ? (inferredBuiltinKey || currentBuiltinKey) : inferredBuiltinKey;
        const dismissedBuiltinKeys = [...normalizeScopeTagBuiltinDismissedList(settings.scopeTagBuiltinDismissed)];
        if (currentBuiltinKey && inferredBuiltinKey && inferredBuiltinKey !== currentBuiltinKey) {
            dismissedBuiltinKeys.push(currentBuiltinKey);
        }
        const nextScopeTag = {
            id: editId || createScopeTagId(),
            tagName: parsed.value.tagName,
            startTag: parsed.value.startTag,
            endTag: parsed.value.endTag,
            label: parsed.value.label,
            groupId: getSelectedScopeTagGroupId(),
            enabled: currentTag ? currentTag.enabled !== false : true,
        };
        if (nextBuiltinKey) nextScopeTag.builtinKey = nextBuiltinKey;
        persistScopeTags(
            editId
                ? scopeTags.map((tag) => (tag.id === editId ? { ...tag, ...nextScopeTag, enabled: tag.enabled !== false } : tag))
                : [...scopeTags, nextScopeTag],
            { dismissedBuiltinKeys }
        );
        showToast(editId ? '保护子标签已更新' : '保护子标签已添加');
        resetScopeTagEditor();
        return true;
    };

    const saveQuickScopeTag = () => {
        const rawInput = String($('#blai-scope-quick-input').val() || '').trim();
        if (!rawInput) {
            showToast('先输入保护子标签');
            $('#blai-scope-quick-input').trigger('focus');
            return;
        }
        renderScopeTagGroupOptions(DEFAULT_SCOPE_TAG_GROUP_ID);
        $('#blai-scope-tag-input').val(rawInput).data('scope-edit-id', '');
        $('#blai-scope-tag-label-input').val('');
        $('#blai-scope-tag-group-select').val(DEFAULT_SCOPE_TAG_GROUP_ID);
        if (saveScopeTag()) $('#blai-scope-quick-input').val('');
    };

    const moveScopeGroup = (groupId, direction) => {
        const groups = getScopeTagGroups();
        const index = groups.findIndex((group) => group.id === groupId);
        const targetIndex = direction === 'up' ? index - 1 : index + 1;
        if (index < 0 || targetIndex < 0 || targetIndex >= groups.length) return;
        [groups[index], groups[targetIndex]] = [groups[targetIndex], groups[index]];
        persistScopeTagGroups(groups);
    };

    $(document).off('click', '#blai-scope-tags-btn').on('click', '#blai-scope-tags-btn', () => {
        openScopeTagsModal();
    });

    $(document).off('click', '.blai-scope-quick-preset').on('click', '.blai-scope-quick-preset', function(e) {
        e.preventDefault();
        const kind = String($(this).attr('data-scope-preset-kind') || '');
        const presetValue = String($(this).attr('data-scope-preset-value') || '').trim();
        if (!presetValue) return;
        if (kind === 'target') {
            $('#blai-target-scope-quick-input').val(presetValue);
            saveQuickTargetScopeTag();
            return;
        }
        if (kind === 'protect-tag') {
            $('#blai-scope-quick-input').val(presetValue);
            saveQuickScopeTag();
            return;
        }
        if (kind === 'exclude-pattern') {
            clearExcludePatternValidationState();
            $('#blai-exclude-pattern-quick-input').val(presetValue);
            saveQuickExcludePattern();
        }
    });

    // Level 1: Target body tags
    $(document).off('click', '#blai-target-scope-tag-add').on('click', '#blai-target-scope-tag-add', (e) => {
        e.preventDefault();
        saveQuickTargetScopeTag();
    });
    $(document).off('keydown', '#blai-target-scope-quick-input').on('keydown', '#blai-target-scope-quick-input', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        saveQuickTargetScopeTag();
    });
    $(document).off('change', '.blai-target-tag-toggle-input').on('change', '.blai-target-tag-toggle-input', function() {
        const tagId = String($(this).attr('data-id') || '');
        const checked = $(this).prop('checked');
        const currentTargets = normalizeTargetScopeTagList(settings.targetScopeTags);
        persistTargetScopeTags(currentTargets.map((tag) => (tag.id === tagId ? { ...tag, enabled: checked } : tag)));
    });
    $(document).off('click', '.blai-target-tag-delete').on('click', '.blai-target-tag-delete', function(e) {
        e.preventDefault();
        const tagId = String($(this).attr('data-id') || '');
        const currentTargets = normalizeTargetScopeTagList(settings.targetScopeTags);
        const targetTag = currentTargets.find((tag) => tag.id === tagId);
        if (!targetTag) return;
        persistTargetScopeTags(currentTargets.filter((tag) => tag.id !== tagId));
        showToast(`已移除目标正文标签 ${targetTag.startTag}`);
    });

    // Level 2B: Beauty regex exclude patterns
    $(document).off('click', '#blai-exclude-pattern-add').on('click', '#blai-exclude-pattern-add', (e) => {
        e.preventDefault();
        saveQuickExcludePattern();
    });
    $(document).off('keydown', '#blai-exclude-pattern-quick-input').on('keydown', '#blai-exclude-pattern-quick-input', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        saveQuickExcludePattern();
    });
    $(document).off('input', '#blai-exclude-pattern-quick-input').on('input', '#blai-exclude-pattern-quick-input', () => {
        clearExcludePatternValidationState();
    });
    $(document).off('change', '.blai-exclude-pattern-toggle-input').on('change', '.blai-exclude-pattern-toggle-input', function() {
        const entryId = String($(this).attr('data-id') || '');
        const checked = $(this).prop('checked');
        const currentPatterns = normalizeScopeExcludePatternList(settings.scopeExcludePatterns);
        persistScopeExcludePatterns(currentPatterns.map((entry) => (entry.id === entryId ? { ...entry, enabled: checked } : entry)));
    });
    $(document).off('click', '.blai-exclude-pattern-delete').on('click', '.blai-exclude-pattern-delete', function(e) {
        e.preventDefault();
        const entryId = String($(this).attr('data-id') || '');
        const currentPatterns = normalizeScopeExcludePatternList(settings.scopeExcludePatterns);
        if (!currentPatterns.some((entry) => entry.id === entryId)) return;
        persistScopeExcludePatterns(currentPatterns.filter((entry) => entry.id !== entryId));
        showToast('已移除美化剥离正则');
    });

    // Level 2A: Protected child tags and groups
    $(document).off('click', '#blai-scope-tag-menu-open').on('click', '#blai-scope-tag-menu-open', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const $menu = $('#blai-scope-tag-action-menu');
        const nextHidden = !$menu.prop('hidden');
        $menu.prop('hidden', nextHidden);
        $(this).attr('aria-expanded', String(!nextHidden));
    });
    $(document).off('click', '#blai-scope-group-add').on('click', '#blai-scope-group-add', () => {
        closeScopeTagActionMenu();
        const group = { id: createScopeTagGroupId(), name: '未命名分组' };
        $('#blai-scope-tags-list').addClass('blai-is-group-manage-mode');
        persistScopeTagGroups([...getScopeTagGroups(), group], { focusGroupId: group.id });
    });
    $(document).off('click', '#blai-scope-tag-add-quick').on('click', '#blai-scope-tag-add-quick', (e) => {
        e.preventDefault();
        saveQuickScopeTag();
    });
    $(document).off('keydown', '#blai-scope-quick-input').on('keydown', '#blai-scope-quick-input', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        saveQuickScopeTag();
    });
    $(document).off('click', '#blai-scope-group-manage-open').on('click', '#blai-scope-group-manage-open', () => {
        closeScopeTagActionMenu();
        $('#blai-scope-tags-list').toggleClass('blai-is-group-manage-mode');
        renderScopeTagsModal();
    });
    $(document).off('click', '.blai-clean-tag-group-header').on('click', '.blai-clean-tag-group-header', function(e) {
        if ($(this).hasClass('is-managing')) return;
        e.preventDefault();
        if ($(e.target).closest('.blai-clean-group-switch').length > 0) return;
        const groupId = String($(this).closest('.blai-clean-tag-group').attr('data-group-id') || '');
        if (!groupId) return;
        const groups = getScopeTagGroups();
        const collapsed = new Set(normalizeScopeTagCollapsedGroupList(settings.scopeTagCollapsedGroups, groups));
        if (collapsed.has(groupId)) collapsed.delete(groupId);
        else collapsed.add(groupId);
        settings.scopeTagCollapsedGroups = normalizeScopeTagCollapsedGroupList([...collapsed], groups);
        saveSettingsDebounced();
        renderScopeTagsModal();
    });
    $(document).off('click', '.blai-clean-group-switch').on('click', '.blai-clean-group-switch', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const groupId = String($(this).attr('data-group-id') || '');
        if (!groupId || $(this).prop('disabled')) return;
        const nextEnabled = $(this).attr('aria-pressed') !== 'true';
        const currentScopeTags = mergeScopeTagsWithBuiltins(settings.scopeTags, settings.scopeTagBuiltinDismissed);
        let changed = false;
        const scopeTags = currentScopeTags.map((tag) => {
            if (resolveScopeTagGroupId(tag.groupId) !== groupId) return tag;
            if ((tag.enabled !== false) === nextEnabled) return tag;
            changed = true;
            return { ...tag, enabled: nextEnabled };
        });
        if (!changed) return;
        persistScopeTags(scopeTags);
    });
    $(document).off('input', '.blai-clean-group-name-input').on('input', '.blai-clean-group-name-input', function() {
        const groupId = String($(this).attr('data-group-id') || '');
        const nextName = String($(this).val() || '').trim();
        if (!groupId || !nextName) return;
        settings.scopeTagGroups = normalizeScopeTagGroupList(
            getScopeTagGroups().map((group) => (group.id === groupId ? { ...group, name: nextName } : group))
        );
        saveSettingsDebounced();
        renderScopeTagGroupOptions($('#blai-scope-tag-group-select').val() || DEFAULT_SCOPE_TAG_GROUP_ID);
    });
    $(document).off('blur', '.blai-clean-group-name-input').on('blur', '.blai-clean-group-name-input', function() {
        if (String($(this).val() || '').trim()) return;
        const group = getScopeTagGroups().find((item) => item.id === String($(this).attr('data-group-id') || ''));
        if (group) $(this).val(group.name);
    });
    $(document).off('keydown', '.blai-clean-group-name-input').on('keydown', '.blai-clean-group-name-input', function(e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        $(this).trigger('blur');
    });
    $(document).off('click', '.blai-clean-group-move-up').on('click', '.blai-clean-group-move-up', function() {
        moveScopeGroup(String($(this).attr('data-group-id') || ''), 'up');
    });
    $(document).off('click', '.blai-clean-group-move-down').on('click', '.blai-clean-group-move-down', function() {
        moveScopeGroup(String($(this).attr('data-group-id') || ''), 'down');
    });
    $(document).off('click', '.blai-clean-group-delete').on('click', '.blai-clean-group-delete', function() {
        const groupId = String($(this).attr('data-group-id') || '');
        if (!groupId || groupId === DEFAULT_SCOPE_TAG_GROUP_ID) return;
        const group = getScopeTagGroups().find((item) => item.id === groupId);
        if (!group || !confirm(`确定删除分组 "${group.name}" 吗？\n该分组内的标签会移至默认分组。`)) return;
        const currentScopeTags = mergeScopeTagsWithBuiltins(settings.scopeTags, settings.scopeTagBuiltinDismissed);
        settings.scopeTags = currentScopeTags.map((tag) => (tag.groupId === groupId ? { ...tag, groupId: DEFAULT_SCOPE_TAG_GROUP_ID } : tag));
        settings.scopeTagCollapsedGroups = normalizeScopeTagCollapsedGroupList(
            (settings.scopeTagCollapsedGroups || []).filter((id) => id !== groupId),
            getScopeTagGroups().filter((item) => item.id !== groupId)
        );
        persistScopeTagGroups(getScopeTagGroups().filter((item) => item.id !== groupId));
    });
    $(document).off('click', '#blai-scope-tags-close').on('click', '#blai-scope-tags-close', () => closeScopeTagsModal({ reset: true }));
    $(document).off('click', '#blai-scope-tag-reset').on('click', '#blai-scope-tag-reset', resetScopeTagEditor);
    $(document).off('click', '#blai-scope-tag-save').on('click', '#blai-scope-tag-save', saveScopeTag);
    $(document).off('keydown', '#blai-scope-tag-label-input').on('keydown', '#blai-scope-tag-label-input', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        saveScopeTag();
    });
    $(document).off('keydown', '#blai-scope-tag-input').on('keydown', '#blai-scope-tag-input', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        saveScopeTag();
    });
    $(document).off('click', '#blai-scope-tags-modal').on('click', '#blai-scope-tags-modal', (e) => {
        if ($(e.target).closest('.blai-scope-tag-menu-wrap').length === 0) closeScopeTagActionMenu();
        if (e.target && e.target.id === 'blai-scope-tags-modal') closeScopeTagsModal({ reset: true });
    });
    $(document).off('click', '#blai-scope-tag-editor-modal').on('click', '#blai-scope-tag-editor-modal', (e) => {
        if (e.target && e.target.id === 'blai-scope-tag-editor-modal') resetScopeTagEditor();
    });
    $(document).off('click', '#blai-scope-tags-list .blai-clean-tag-copy, #blai-scope-tags-list .blai-clean-tag-edit').on('click', '#blai-scope-tags-list .blai-clean-tag-copy, #blai-scope-tags-list .blai-clean-tag-edit', function(e) {
        e.preventDefault();
        const scopeTag = mergeScopeTagsWithBuiltins(settings.scopeTags, settings.scopeTagBuiltinDismissed)
            .find((tag) => tag.id === String($(this).attr('data-id') || ''));
        if (scopeTag) openScopeTagEditor(scopeTag);
    });
    $(document).off('change', '.blai-clean-tag-toggle-input').on('change', '.blai-clean-tag-toggle-input', function() {
        const tagId = String($(this).attr('data-id') || '');
        const checked = $(this).prop('checked');
        const currentScopeTags = mergeScopeTagsWithBuiltins(settings.scopeTags, settings.scopeTagBuiltinDismissed);
        const targetTag = currentScopeTags.find((tag) => tag.id === tagId);
        const togglesCotGroup = isCotScopeTagEntry(targetTag);
        persistScopeTags(currentScopeTags.map((tag) => (
            togglesCotGroup && isCotScopeTagEntry(tag)
                ? { ...tag, enabled: checked }
                : (tag.id === tagId ? { ...tag, enabled: checked } : tag)
        )));
    });
    $(document).off('click', '#blai-scope-tags-list .blai-clean-tag-delete').on('click', '#blai-scope-tags-list .blai-clean-tag-delete', function(e) {
        e.preventDefault();
        const tagId = String($(this).attr('data-id') || '');
        const scopeTags = mergeScopeTagsWithBuiltins(settings.scopeTags, settings.scopeTagBuiltinDismissed);
        const scopeTag = scopeTags.find((tag) => tag.id === tagId);
        if (!scopeTag) return;
        const deletesCotGroup = isCotScopeTagEntry(scopeTag);
        const displayName = deletesCotGroup ? '<thinking> OR <think>' : scopeTag.startTag;
        if (!confirm(`确定删除保护子标签 ${displayName} 吗？`)) return;
        const dismissedBuiltinKeys = [...normalizeScopeTagBuiltinDismissedList(settings.scopeTagBuiltinDismissed)];
        if (deletesCotGroup) dismissedBuiltinKeys.push(...getCotScopeTagBuiltinKeys());
        else if (scopeTag.builtinKey) dismissedBuiltinKeys.push(scopeTag.builtinKey);
        persistScopeTags(
            deletesCotGroup
                ? scopeTags.filter((tag) => !isCotScopeTagEntry(tag))
                : scopeTags.filter((tag) => tag.id !== tagId),
            { dismissedBuiltinKeys }
        );
        if (getScopeTagEditId() === tagId) resetScopeTagEditor();
        showToast('保护子标签已删除');
    });
}
