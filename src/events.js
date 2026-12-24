// Owns top-level Veridis shell/general UI event binding, directly composes feature binders, and retains cross-feature shell toggles/actions; Rules, Scope, Presets, Deep Clean, Feedback, Diff, AI Settings, Theme, Chinese dictionary, and host lifecycle own their feature business implementations.
import { extensionName } from './settings/defaults.js';
import { getAppContext } from './host/appContext.js';
import { clearPendingShujukuRewrite } from './shujuku/realtime.js';
import { showResponsivePage, updateLegacyPurifierWarning } from './ui/shell.js';
import { applyPresetByName, describeActivePresetUnsavedChanges, hasActivePresetUnsavedChanges } from './presets/application.js';
import { refreshCharacterBindingUI, updateToolbarUI } from './presets/view.js';
import { bindPresetEvents } from './presets/events.js';
import { bindRuleEvents } from './rules/events.js';
import { closeRuleSearchModal, renderTags } from './rules/view.js';
import { syncPersonaDescriptionProtectionControl } from './ui/personaProtection.js';
import { normalizeZhVariantSettings } from './zh/dictionary.js';
import { bindHostLifecycleEvents } from './host/lifecycleEvents.js';
import { bindAiSettingsEvents } from './aiRewrite/settingsEvents.js';
import { bindThemeEvents } from './ui/theme.js';
import { bindZhEvents } from './zh/events.js';
import { bindScopeEvents } from './scope/events.js';
import { closeScopeTagsModal, renderScopeTagsModal } from './scope/view.js';
import { bindDiffEvents } from './diff/events.js';
import { injectDiffButtons } from './diff/view.js';
import { bindFloorBadgeEvents } from './governance/floorBadge.js';
import { reconcileTrackedChatFloors } from './chat/cleanse.js';
import { bindDeepCleanEvents } from './deepClean/events.js';
import { bindComposerButtonAiRewriteEvent, updateComposerButtonSetting } from './aiRewrite/composerButton.js';
import { bindFeedbackEvents } from './feedback/events.js';
import { bindTourEvents } from './ui/tour.js';
import { bindUiFontScaleEvents } from './ui/fontScale.js';
import { bindClinicEvents } from './clinic/events.js';
import { renderClinicWorkspace, syncClinicNavBadges } from './clinic/view.js';
import { resolveCrossFloorConfig } from './governance/crossFloorRadar.js';
import { DEFAULT_AI_OIL_PATTERNS, resolveAiGuardConfig } from './governance/aiGuard.js';
import { DEFAULT_PUNCTUATION_GOVERNANCE } from './governance/punctuationGovernance.js';

export function bindEvents() {
    const { extension_settings, saveSettingsDebounced, eventSource } = getAppContext();
    const openPurifier = () => {
        updateToolbarUI();
        updateLegacyPurifierWarning();
        syncPromptChannelToggle();
        syncAllGovernanceSwitches();
        syncGovernanceDetailControls();
        showResponsivePage('overview');
        renderTags();
        renderScopeTagsModal();
        syncClinicNavBadges(extension_settings[extensionName]);
        $('#blai-purifier-popup').css('display', 'grid').hide().fadeIn(160);
    };
    bindComposerButtonAiRewriteEvent(eventSource);
    bindFeedbackEvents();
    bindTourEvents();
    bindUiFontScaleEvents();

    $(document).off('click', '#blai-wand-btn, #blai-wand-btn-panel').on('click', '#blai-wand-btn, #blai-wand-btn-panel', openPurifier);

    $(document).off('click', '#blai-purifier-popup [data-page-target]').on('click', '#blai-purifier-popup [data-page-target]', function(e) {
        e.preventDefault();
        const pageId = String($(this).attr('data-page-target') || 'overview');
        showResponsivePage(pageId);
        if (pageId === 'clean') {
            renderScopeTagsModal();
            syncGovernanceDetailControls();
        }
        if (pageId === 'clinic') renderClinicWorkspace(extension_settings[extensionName]);
    });

    $(document).off('click', '#blai-open-gov-settings-btn').on('click', '#blai-open-gov-settings-btn', function(e) {
        e.preventDefault();
        showResponsivePage('clean');
        renderScopeTagsModal();
        syncGovernanceDetailControls();
        window.setTimeout(() => {
            document.getElementById('blai-clean-governance-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 40);
    });

    $(document).off('click', '#blai-purifier-popup [data-blai-click-proxy]').on('click', '#blai-purifier-popup [data-blai-click-proxy]', function(e) {
        e.preventDefault();
        const selector = String($(this).attr('data-blai-click-proxy') || '');
        const target = selector ? document.querySelector(selector) : null;
        $('#blai-character-bind-toggle').attr('aria-expanded', 'false');
        if ($(this).attr('data-blai-toggle-binding') === 'true' && $(this).attr('aria-pressed') === 'true') {
            document.querySelector('#blai-unbind-current-character')?.click();
            return;
        }
        if (target && target.disabled) {
            refreshCharacterBindingUI();
            return;
        }
        if (target) target.click();
    });

    $(document).off('click', '#blai-purifier-popup [data-blai-binding-disclosure]').on('click', '#blai-purifier-popup [data-blai-binding-disclosure]', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const $disclosure = $(this);
        const detailId = String($disclosure.attr('aria-controls') || '');
        const detail = detailId ? document.getElementById(detailId) : null;
        if (!detail) return;
        const shouldExpand = detail.hidden;
        $('#blai-purifier-popup [data-blai-binding-disclosure]').not(this).attr('aria-expanded', 'false').find('i').removeClass('fa-chevron-up').addClass('fa-chevron-down');
        $('#blai-purifier-popup .blai-tools-binding-detail').not(detail).prop('hidden', true);
        detail.hidden = !shouldExpand;
        $disclosure.attr('aria-expanded', String(shouldExpand));
        $disclosure.find('i').toggleClass('fa-chevron-up', shouldExpand).toggleClass('fa-chevron-down', !shouldExpand);
    });

    $(document).off('click', '#blai-close-legacy-plugin').on('click', '#blai-close-legacy-plugin', function(e) {
        e.preventDefault();
        updateLegacyPurifierWarning();
        const legacyEntry = document.getElementById('bl-extension-settings-entry') || document.getElementById('bl-wand-btn');
        if (legacyEntry) {
            $('#blai-purifier-popup').fadeOut(120);
            legacyEntry.scrollIntoView({ behavior: 'smooth', block: 'center' });
            legacyEntry.classList.remove('blai-legacy-target-flash');
            void legacyEntry.offsetWidth;
            legacyEntry.classList.add('blai-legacy-target-flash');
            window.setTimeout(() => legacyEntry.classList.remove('blai-legacy-target-flash'), 1800);
        }
    });

    $(document).off('click', '#blai-close-btn').on('click', '#blai-close-btn', () => {
        if (hasActivePresetUnsavedChanges()) {
            const diffDetail = describeActivePresetUnsavedChanges();
            const detailLine = diffDetail ? `\n变动项：${diffDetail}` : '';
            if (confirm(`预设 "${extension_settings[extensionName].activePreset}" 有未保存的实际改动：${detailLine}\n\n点击【确定】保存，点击【取消】放弃改动并关闭。`)) {
                $('#blai-preset-save').click();
            } else {
                // 放弃保存时回滚到已保存状态，避免脏数据残留。
                applyPresetByName(extension_settings[extensionName].activePreset, { skipRender: true });
            }
        }
        closeRuleSearchModal({ reset: true });
        closeScopeTagsModal({ reset: true });
        $('#blai-purifier-popup').fadeOut(200);
    });
    const settings = extension_settings[extensionName];
    normalizeZhVariantSettings(settings);
    const syncSkipUserToggle = () => {
        const enabled = settings.skipUserMessages === true;
        $('#blai-skip-user-toggle')
            .attr('aria-pressed', String(enabled))
            .attr('title', enabled ? '关闭跳过用户消息' : '开启跳过用户消息')
            .find('.blai-switch-state')
            .text(enabled ? '开启' : '关闭');
    };
    syncSkipUserToggle();

    const syncOverviewGovTile = (govKey, enabled) => {
        $(`#blai-purifier-popup .blai-gov-tile[data-gov-key="${govKey}"]`)
            .attr('aria-pressed', String(enabled))
            .toggleClass('is-active', Boolean(enabled));
    };

    const syncPromptChannelToggle = () => {
        const enabled = settings.promptChannelEnabled !== false;
        $('#blai-prompt-channel-toggle')
            .attr('aria-pressed', String(enabled))
            .attr('title', enabled ? '关闭 Prompt 上下文防传染通道' : '开启 Prompt 上下文防传染通道')
            .find('.blai-switch-state')
            .text(enabled ? '开启' : '关闭');
        syncOverviewGovTile('promptChannelEnabled', enabled);
    };
    syncPromptChannelToggle();

    const syncGovernanceSwitch = (selector, enabled, label) => {
        $(selector)
            .attr('aria-pressed', String(enabled))
            .attr('title', enabled ? `关闭${label}` : `开启${label}`)
            .find('.blai-switch-state')
            .text(enabled ? '开启' : '关闭');
    };
    const syncAllGovernanceSwitches = () => {
        const punctGov = settings.punctuationGovernanceEnabled !== false;
        const cjkPunct = settings.cjkPunctuationNormalizeEnabled === true;
        const radarGov = settings.crossFloorRadarEnabled !== false;
        const aiGuard = settings.aiRewriteGuardEnabled !== false;
        const floorBadge = settings.showFloorBadge !== false;
        syncGovernanceSwitch('#blai-punctuation-gov-toggle', punctGov, '标点防泛滥治理');
        syncGovernanceSwitch('#blai-cjk-punct-norm-toggle', cjkPunct, 'Claude 正文英文标点转中文');
        syncGovernanceSwitch('#blai-cross-floor-radar-toggle', radarGov, '跨楼层防复读与高频套路');
        syncGovernanceSwitch('#blai-ai-guard-toggle', aiGuard, '副 API 防复油二次校验');
        syncGovernanceSwitch('#blai-floor-badge-toggle', floorBadge, '楼层尾轻量诊断角标');
        syncOverviewGovTile('promptChannelEnabled', settings.promptChannelEnabled !== false);
        syncOverviewGovTile('punctuationGovernanceEnabled', punctGov);
        syncOverviewGovTile('cjkPunctuationNormalizeEnabled', cjkPunct);
        syncOverviewGovTile('crossFloorRadarEnabled', radarGov);
        syncOverviewGovTile('aiRewriteGuardEnabled', aiGuard);
        syncOverviewGovTile('showFloorBadge', floorBadge);
    };
    syncAllGovernanceSwitches();

    const clampInt = (val, fallback, min, max) => {
        const n = Number(val);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, Math.round(n)));
    };

    const syncGovernanceDetailControls = () => {
        const punct = {
            ...DEFAULT_PUNCTUATION_GOVERNANCE,
            ...(settings.punctuationGovernance || {}),
        };
        $('#blai-punct-max-dashes').val(clampInt(punct.maxDashesPerFloor, 2, 0, 20));
        $('#blai-punct-max-ellipses').val(clampInt(punct.maxEllipsesPerFloor, 3, 0, 20));
        $('#blai-punct-max-exclamations').val(clampInt(punct.maxExclamationsPerFloor, 3, 0, 20));
        $('#blai-punct-skip-dialogue').prop('checked', punct.skipDialogue !== false);

        const crossCfg = resolveCrossFloorConfig(settings);
        $('#blai-cross-window-size').val(crossCfg.windowSize);
        $('#blai-cross-min-motif-len').val(crossCfg.minMotifLen);
        $('#blai-cross-max-motifs').val(crossCfg.maxMotifs);
        $('#blai-cross-detect-opening').prop('checked', crossCfg.detectOpening);
        $('#blai-cross-detect-closing').prop('checked', crossCfg.detectClosing);
        $('#blai-cross-detect-motifs').prop('checked', crossCfg.detectMotifs);
        $('#blai-cross-show-badge').prop('checked', crossCfg.showInFloorBadge);
        $('#blai-cross-prompt-mask').prop('checked', crossCfg.promptMaskEnabled);
        $('#blai-cross-include-ai').prop('checked', crossCfg.includeInAiRewrite);

        const guardCfg = resolveAiGuardConfig(settings);
        $('#blai-guard-check-length').prop('checked', guardCfg.checkLength);
        $('#blai-guard-check-empty').prop('checked', guardCfg.checkEmpty);
        $('#blai-guard-check-oil').prop('checked', guardCfg.checkOilPatterns);
        $('#blai-guard-sanitize-dash').prop('checked', guardCfg.sanitizeEmDash);
        const oilList = Array.isArray(settings.aiGuardOilPatterns)
            ? settings.aiGuardOilPatterns
            : DEFAULT_AI_OIL_PATTERNS;
        $('#blai-ai-guard-oil-words').val(oilList.join('，'));
    };
    syncGovernanceDetailControls();

    const syncComposerButtonToggle = () => {
        const enabled = settings.showComposerAiRewriteButton === true;
        $('#blai-composer-button-toggle')
            .attr('aria-pressed', String(enabled))
            .attr('title', enabled ? '关闭输入框 AI 改写快捷键' : '开启输入框 AI 改写快捷键')
            .find('.blai-tools-switch-state')
            .text(enabled ? '开启' : '关闭');
    };
    syncComposerButtonToggle();

    const syncShujukuAutoRewriteToggle = () => {
        const enabled = settings.shujukuAutoProgramRewriteEnabled === true;
        $('#blai-shujuku-auto-rewrite-toggle')
            .attr('aria-pressed', String(enabled))
            .attr('title', enabled ? '关闭 Shujuku 数据库自动净化' : '开启 Shujuku 数据库自动净化')
            .attr('aria-label', enabled ? '关闭 Shujuku 数据库自动净化' : '开启 Shujuku 数据库自动净化')
            .find('.blai-tools-switch-state')
            .text(enabled ? '开启' : '关闭');
    };
    syncShujukuAutoRewriteToggle();

    $(document).off('click', '#blai-shujuku-auto-rewrite-toggle').on('click', '#blai-shujuku-auto-rewrite-toggle', function(e) {
        e.preventDefault();
        settings.shujukuAutoProgramRewriteEnabled = settings.shujukuAutoProgramRewriteEnabled !== true;
        if (!settings.shujukuAutoProgramRewriteEnabled) clearPendingShujukuRewrite();
        saveSettingsDebounced();
        syncShujukuAutoRewriteToggle();
    });

    $(document).off('click', '#blai-composer-button-toggle').on('click', '#blai-composer-button-toggle', function(e) {
        e.preventDefault();
        const enabled = settings.showComposerAiRewriteButton !== true;
        updateComposerButtonSetting(enabled);
        syncComposerButtonToggle();
    });

    $(document).off('click', '#blai-skip-user-toggle').on('click', '#blai-skip-user-toggle', function(e) {
        e.preventDefault();
        settings.skipUserMessages = settings.skipUserMessages !== true;
        saveSettingsDebounced();
        syncSkipUserToggle();
    });

    const toggleGovernanceSettingByKey = (govKey) => {
        switch (govKey) {
            case 'promptChannelEnabled':
                settings.promptChannelEnabled = settings.promptChannelEnabled === false;
                saveSettingsDebounced();
                syncPromptChannelToggle();
                break;
            case 'punctuationGovernanceEnabled':
                settings.punctuationGovernanceEnabled = settings.punctuationGovernanceEnabled === false;
                saveSettingsDebounced();
                syncAllGovernanceSwitches();
                reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });
                break;
            case 'cjkPunctuationNormalizeEnabled':
                settings.cjkPunctuationNormalizeEnabled = settings.cjkPunctuationNormalizeEnabled !== true;
                saveSettingsDebounced();
                syncAllGovernanceSwitches();
                reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });
                break;
            case 'crossFloorRadarEnabled':
                settings.crossFloorRadarEnabled = settings.crossFloorRadarEnabled === false;
                saveSettingsDebounced();
                syncAllGovernanceSwitches();
                injectDiffButtons();
                break;
            case 'aiRewriteGuardEnabled':
                settings.aiRewriteGuardEnabled = settings.aiRewriteGuardEnabled === false;
                saveSettingsDebounced();
                syncAllGovernanceSwitches();
                break;
            case 'showFloorBadge':
                settings.showFloorBadge = settings.showFloorBadge === false;
                saveSettingsDebounced();
                syncAllGovernanceSwitches();
                injectDiffButtons();
                break;
            default:
                break;
        }
    };

    $(document).off('click', '#blai-purifier-popup .blai-gov-tile[data-gov-key]').on('click', '#blai-purifier-popup .blai-gov-tile[data-gov-key]', function(e) {
        e.preventDefault();
        toggleGovernanceSettingByKey(String($(this).attr('data-gov-key') || ''));
    });

    $(document).off('click', '#blai-prompt-channel-toggle').on('click', '#blai-prompt-channel-toggle', function(e) {
        e.preventDefault();
        toggleGovernanceSettingByKey('promptChannelEnabled');
    });

    $(document).off('click', '#blai-punctuation-gov-toggle').on('click', '#blai-punctuation-gov-toggle', function(e) {
        e.preventDefault();
        toggleGovernanceSettingByKey('punctuationGovernanceEnabled');
    });

    $(document).off('click', '#blai-cjk-punct-norm-toggle').on('click', '#blai-cjk-punct-norm-toggle', function(e) {
        e.preventDefault();
        toggleGovernanceSettingByKey('cjkPunctuationNormalizeEnabled');
    });

    $(document).off('click', '#blai-cross-floor-radar-toggle').on('click', '#blai-cross-floor-radar-toggle', function(e) {
        e.preventDefault();
        toggleGovernanceSettingByKey('crossFloorRadarEnabled');
    });

    $(document).off('click', '#blai-ai-guard-toggle').on('click', '#blai-ai-guard-toggle', function(e) {
        e.preventDefault();
        toggleGovernanceSettingByKey('aiRewriteGuardEnabled');
    });

    $(document).off('click', '#blai-floor-badge-toggle').on('click', '#blai-floor-badge-toggle', function(e) {
        e.preventDefault();
        toggleGovernanceSettingByKey('showFloorBadge');
    });

    const savePunctGovDetails = () => {
        settings.punctuationGovernance = {
            ...DEFAULT_PUNCTUATION_GOVERNANCE,
            ...(settings.punctuationGovernance || {}),
            maxDashesPerFloor: clampInt($('#blai-punct-max-dashes').val(), 2, 0, 20),
            maxEllipsesPerFloor: clampInt($('#blai-punct-max-ellipses').val(), 3, 0, 20),
            maxExclamationsPerFloor: clampInt($('#blai-punct-max-exclamations').val(), 3, 0, 20),
            skipDialogue: $('#blai-punct-skip-dialogue').prop('checked') === true,
        };
        saveSettingsDebounced();
        reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: true });
    };
    $(document)
        .off('change', '#blai-punct-max-dashes, #blai-punct-max-ellipses, #blai-punct-max-exclamations, #blai-punct-skip-dialogue')
        .on('change', '#blai-punct-max-dashes, #blai-punct-max-ellipses, #blai-punct-max-exclamations, #blai-punct-skip-dialogue', savePunctGovDetails);

    const saveCrossFloorDetails = () => {
        settings.crossFloorConfig = {
            windowSize: clampInt($('#blai-cross-window-size').val(), 4, 2, 10),
            minMotifLen: clampInt($('#blai-cross-min-motif-len').val(), 4, 4, 10),
            maxMotifs: clampInt($('#blai-cross-max-motifs').val(), 6, 1, 12),
            detectOpening: $('#blai-cross-detect-opening').prop('checked') === true,
            detectClosing: $('#blai-cross-detect-closing').prop('checked') === true,
            detectMotifs: $('#blai-cross-detect-motifs').prop('checked') === true,
            showInFloorBadge: $('#blai-cross-show-badge').prop('checked') === true,
            promptMaskEnabled: $('#blai-cross-prompt-mask').prop('checked') === true,
            includeInAiRewrite: $('#blai-cross-include-ai').prop('checked') === true,
        };
        saveSettingsDebounced();
        injectDiffButtons();
    };
    $(document)
        .off('change', '#blai-cross-window-size, #blai-cross-min-motif-len, #blai-cross-max-motifs, #blai-cross-detect-opening, #blai-cross-detect-closing, #blai-cross-detect-motifs, #blai-cross-show-badge, #blai-cross-prompt-mask, #blai-cross-include-ai')
        .on('change', '#blai-cross-window-size, #blai-cross-min-motif-len, #blai-cross-max-motifs, #blai-cross-detect-opening, #blai-cross-detect-closing, #blai-cross-detect-motifs, #blai-cross-show-badge, #blai-cross-prompt-mask, #blai-cross-include-ai', saveCrossFloorDetails);

    const saveAiGuardDetails = () => {
        settings.aiGuardConfig = {
            checkLength: $('#blai-guard-check-length').prop('checked') === true,
            checkEmpty: $('#blai-guard-check-empty').prop('checked') === true,
            checkOilPatterns: $('#blai-guard-check-oil').prop('checked') === true,
            sanitizeEmDash: $('#blai-guard-sanitize-dash').prop('checked') === true,
        };
        const rawWords = String($('#blai-ai-guard-oil-words').val() || '')
            .split(/[,，、\r\n]+/)
            .map((w) => w.trim())
            .filter(Boolean);
        settings.aiGuardOilPatterns = [...new Set(rawWords)];
        saveSettingsDebounced();
    };
    $(document)
        .off('change', '#blai-guard-check-length, #blai-guard-check-empty, #blai-guard-check-oil, #blai-guard-sanitize-dash, #blai-ai-guard-oil-words')
        .on('change', '#blai-guard-check-length, #blai-guard-check-empty, #blai-guard-check-oil, #blai-guard-sanitize-dash, #blai-ai-guard-oil-words', saveAiGuardDetails);

    $(document).off('click', '#blai-ai-guard-oil-reset').on('click', '#blai-ai-guard-oil-reset', function(e) {
        e.preventDefault();
        settings.aiGuardOilPatterns = null;
        $('#blai-ai-guard-oil-words').val(DEFAULT_AI_OIL_PATTERNS.join('，'));
        saveSettingsDebounced();
    });

    $(document).off('click', '.blai-persona-description-protect-toggle').on('click', '.blai-persona-description-protect-toggle', function(e) {
        e.preventDefault();
        settings.protectPersonaDescription = settings.protectPersonaDescription !== true;
        saveSettingsDebounced();
        syncPersonaDescriptionProtectionControl();
    });

    bindRuleEvents();
    bindScopeEvents();
    bindDeepCleanEvents();
    bindDiffEvents();
    bindFloorBadgeEvents();
    bindThemeEvents();
    bindZhEvents();
    bindAiSettingsEvents();
    bindPresetEvents();
    bindClinicEvents();
    bindHostLifecycleEvents();
}
