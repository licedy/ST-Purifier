// Owns top-level Veridis shell/general UI event binding.
// Lightweight chat-surface listeners bind at boot; heavy panel & cold workspaces
// (Rules, Scope, Presets, Diff modal, Deep Clean, Clinic, Feedback, Tour) load and bind lazily on first use.
import { extensionName } from './settings/defaults.js';
import { getAppContext } from './host/appContext.js';
import { clearPendingShujukuRewrite } from './shujuku/realtime.js';
import {
    ensurePurifierShellMounted,
    isPurifierShellMounted,
    onPurifierShellMounted,
    showResponsivePage,
    updateLegacyPurifierWarning,
} from './ui/shell.js';
import { syncPersonaDescriptionProtectionControl } from './ui/personaProtection.js';
import { normalizeZhVariantSettings } from './zh/dictionary.js';
import { bindHostLifecycleEvents } from './host/lifecycleEvents.js';
import { injectDiffButtons } from './diff/view.js';
import { bindFloorBadgeEvents } from './governance/floorBadge.js';
import { reconcileTrackedChatFloors } from './chat/cleanse.js';
import { bindComposerButtonAiRewriteEvent, updateComposerButtonSetting } from './aiRewrite/composerButton.js';
import { applyUiFontScaleVariables, bindUiFontScaleEvents } from './ui/fontScale.js';
import { bindChatSelectionClinicPopoverEvents, syncClinicNavBadgesLightweight } from './clinic/chatSelection.js';
import { resolveCrossFloorConfig } from './governance/crossFloorRadar.js';
import { DEFAULT_AI_OIL_PATTERNS, resolveAiGuardConfig } from './governance/aiGuard.js';
import { DEFAULT_PUNCTUATION_GOVERNANCE } from './governance/punctuationGovernance.js';

let panelInitPromise = null;
let panelBoundGeneration = -1;
let shellGenerationCounter = 0;

let deepCleanEventsBound = false;
let deepCleanLoadPromise = null;
let clinicEventsBound = false;
let clinicLoadPromise = null;
let feedbackEventsBound = false;
let feedbackLoadPromise = null;
let tourEventsBound = false;
let tourLoadPromise = null;

async function ensureDeepCleanEventsReady() {
    if (deepCleanEventsBound && deepCleanLoadPromise) return deepCleanLoadPromise;
    if (!deepCleanLoadPromise) {
        deepCleanLoadPromise = import('./deepClean/events.js').then((mod) => {
            mod.bindDeepCleanEvents();
            deepCleanEventsBound = true;
            return mod;
        }).catch((err) => {
            deepCleanLoadPromise = null;
            throw err;
        });
    }
    return deepCleanLoadPromise;
}

async function ensureClinicWorkspaceReady() {
    if (clinicEventsBound && clinicLoadPromise) return clinicLoadPromise;
    if (!clinicLoadPromise) {
        clinicLoadPromise = Promise.all([
            import('./clinic/events.js'),
            import('./clinic/view.js'),
        ]).then(([eventsMod, viewMod]) => {
            eventsMod.bindClinicEvents();
            clinicEventsBound = true;
            return { ...eventsMod, ...viewMod };
        }).catch((err) => {
            clinicLoadPromise = null;
            throw err;
        });
    }
    return clinicLoadPromise;
}

async function ensureFeedbackEventsReady() {
    if (feedbackEventsBound && feedbackLoadPromise) return feedbackLoadPromise;
    if (!feedbackLoadPromise) {
        feedbackLoadPromise = import('./feedback/events.js').then((mod) => {
            mod.bindFeedbackEvents();
            feedbackEventsBound = true;
            return mod;
        }).catch((err) => {
            feedbackLoadPromise = null;
            throw err;
        });
    }
    return feedbackLoadPromise;
}

async function ensureTourEventsReady() {
    if (tourEventsBound && tourLoadPromise) return tourLoadPromise;
    if (!tourLoadPromise) {
        tourLoadPromise = import('./ui/tour.js').then((mod) => {
            mod.bindTourEvents();
            tourEventsBound = true;
            return mod;
        }).catch((err) => {
            tourLoadPromise = null;
            throw err;
        });
    }
    return tourLoadPromise;
}

let panelControllers = null;

async function bindMountedPanelModules() {
    const currentGen = shellGenerationCounter;
    if (panelControllers && panelBoundGeneration === currentGen) {
        return panelControllers;
    }
    if (panelInitPromise) {
        return panelInitPromise;
    }

    panelInitPromise = (async () => {
        const [
            presetsAppMod,
            presetsViewMod,
            presetsEventsMod,
            rulesEventsMod,
            rulesViewMod,
            scopeEventsMod,
            scopeViewMod,
            diffEventsMod,
            themeMod,
            zhEventsMod,
            aiSettingsEventsMod,
            updateStatusMod,
        ] = await Promise.all([
            import('./presets/application.js'),
            import('./presets/view.js'),
            import('./presets/events.js'),
            import('./rules/events.js'),
            import('./rules/view.js'),
            import('./scope/events.js'),
            import('./scope/view.js'),
            import('./diff/events.js'),
            import('./ui/theme.js'),
            import('./zh/events.js'),
            import('./aiRewrite/settingsEvents.js'),
            import('./update/status.js'),
        ]);

        const { extension_settings, saveSettingsDebounced } = getAppContext();
        const settings = extension_settings[extensionName];
        normalizeZhVariantSettings(settings);

        const clampInt = (val, fallback, min, max) => {
            const n = Number(val);
            if (!Number.isFinite(n)) return fallback;
            return Math.max(min, Math.min(max, Math.round(n)));
        };

        const syncSkipUserToggle = () => {
            const enabled = settings.skipUserMessages === true;
            $('#blai-skip-user-toggle')
                .attr('aria-pressed', String(enabled))
                .attr('title', enabled ? '关闭跳过用户消息' : '开启跳过用户消息')
                .find('.blai-switch-state')
                .text(enabled ? '开启' : '关闭');
        };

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
            const deferStream = settings.deferStreamingDisplayCleanse === true;
            syncGovernanceSwitch('#blai-punctuation-gov-toggle', punctGov, '标点防泛滥治理');
            syncGovernanceSwitch('#blai-cjk-punct-norm-toggle', cjkPunct, 'Claude 正文英文标点转中文');
            syncGovernanceSwitch('#blai-cross-floor-radar-toggle', radarGov, '跨楼层防复读与高频套路');
            syncGovernanceSwitch('#blai-ai-guard-toggle', aiGuard, '副 API 防复油二次校验');
            syncGovernanceSwitch('#blai-floor-badge-toggle', floorBadge, '楼层尾轻量诊断角标');
            syncGovernanceSwitch('#blai-defer-streaming-cleanse-toggle', deferStream, '流式结束后再净化显示');
            syncOverviewGovTile('promptChannelEnabled', settings.promptChannelEnabled !== false);
            syncOverviewGovTile('punctuationGovernanceEnabled', punctGov);
            syncOverviewGovTile('cjkPunctuationNormalizeEnabled', cjkPunct);
            syncOverviewGovTile('crossFloorRadarEnabled', radarGov);
            syncOverviewGovTile('aiRewriteGuardEnabled', aiGuard);
            syncOverviewGovTile('showFloorBadge', floorBadge);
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

        const syncComposerButtonToggle = () => {
            const enabled = settings.showComposerAiRewriteButton === true;
            $('#blai-composer-button-toggle')
                .attr('aria-pressed', String(enabled))
                .attr('title', enabled ? '关闭输入框 AI 改写快捷键' : '开启输入框 AI 改写快捷键')
                .find('.blai-tools-switch-state')
                .text(enabled ? '开启' : '关闭');
        };

        const syncShujukuAutoRewriteToggle = () => {
            const enabled = settings.shujukuAutoProgramRewriteEnabled === true;
            $('#blai-shujuku-auto-rewrite-toggle')
                .attr('aria-pressed', String(enabled))
                .attr('title', enabled ? '关闭 Shujuku 数据库自动净化' : '开启 Shujuku 数据库自动净化')
                .attr('aria-label', enabled ? '关闭 Shujuku 数据库自动净化' : '开启 Shujuku 数据库自动净化')
                .find('.blai-tools-switch-state')
                .text(enabled ? '开启' : '关闭');
        };

        $(document).off('click', '#blai-purifier-popup [data-page-target]').on('click', '#blai-purifier-popup [data-page-target]', async function(e) {
            e.preventDefault();
            const pageId = String($(this).attr('data-page-target') || 'overview');
            showResponsivePage(pageId);
            if (pageId === 'clean') {
                scopeViewMod.renderScopeTagsModal();
                syncGovernanceDetailControls();
            }
            if (pageId === 'clinic') {
                const clinicMod = await ensureClinicWorkspaceReady();
                clinicMod.renderClinicWorkspace(extension_settings[extensionName]);
            }
        });

        $(document).off('click', '#blai-open-gov-settings-btn').on('click', '#blai-open-gov-settings-btn', function(e) {
            e.preventDefault();
            showResponsivePage('clean');
            scopeViewMod.renderScopeTagsModal();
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
                presetsViewMod.refreshCharacterBindingUI();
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
            if (presetsAppMod.hasActivePresetUnsavedChanges()) {
                const diffDetail = presetsAppMod.describeActivePresetUnsavedChanges();
                const detailLine = diffDetail ? `\n变动项：${diffDetail}` : '';
                if (confirm(`预设 "${extension_settings[extensionName].activePreset}" 有未保存的实际改动：${detailLine}\n\n点击【确定】保存，点击【取消】放弃改动并关闭。`)) {
                    $('#blai-preset-save').click();
                } else {
                    presetsAppMod.applyPresetByName(extension_settings[extensionName].activePreset, { skipRender: true });
                }
            }
            rulesViewMod.closeRuleSearchModal({ reset: true });
            scopeViewMod.closeScopeTagsModal({ reset: true });
            $('#blai-purifier-popup').fadeOut(200);
        });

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
                case 'deferStreamingDisplayCleanse':
                    settings.deferStreamingDisplayCleanse = settings.deferStreamingDisplayCleanse !== true;
                    saveSettingsDebounced();
                    syncAllGovernanceSwitches();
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

        $(document).off('click', '#blai-defer-streaming-cleanse-toggle').on('click', '#blai-defer-streaming-cleanse-toggle', function(e) {
            e.preventDefault();
            toggleGovernanceSettingByKey('deferStreamingDisplayCleanse');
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

        // Cold workspace lazy bootstrap triggers (re-dispatch once real module binds its handler)
        $(document).off('click', '#blai-deep-clean-btn').on('click', '#blai-deep-clean-btn', async function(e) {
            e.preventDefault();
            await ensureDeepCleanEventsReady();
            $(this).trigger('click');
        });

        $(document).off('click', '#blai-tools-feedback-open').on('click', '#blai-tools-feedback-open', async function(e) {
            e.preventDefault();
            await ensureFeedbackEventsReady();
            $(this).trigger('click');
        });

        $(document).off('click', '#blai-tour-help, #blai-deep-clean-tour-help').on('click', '#blai-tour-help, #blai-deep-clean-tour-help', async function(e) {
            e.preventDefault();
            await ensureTourEventsReady();
            $(this).trigger('click');
        });

        syncSkipUserToggle();
        syncPromptChannelToggle();
        syncAllGovernanceSwitches();
        syncGovernanceDetailControls();
        syncComposerButtonToggle();
        syncShujukuAutoRewriteToggle();
        syncPersonaDescriptionProtectionControl();

        bindUiFontScaleEvents();
        rulesEventsMod.bindRuleEvents();
        scopeEventsMod.bindScopeEvents();
        diffEventsMod.bindDiffEvents();
        themeMod.bindThemeEvents();
        zhEventsMod.bindZhEvents();
        aiSettingsEventsMod.bindAiSettingsEvents();
        presetsEventsMod.bindPresetEvents();
        presetsViewMod.updateToolbarUI();
        presetsViewMod.syncPresetAiRewriteGenerationSettingsUI(settings);
        updateStatusMod.projectUpdateStatusOnShellMount();

        panelBoundGeneration = currentGen;
        panelControllers = {
            presetsViewMod,
            rulesEventsMod,
            rulesViewMod,
            scopeViewMod,
            syncPromptChannelToggle,
            syncAllGovernanceSwitches,
            syncGovernanceDetailControls,
        };
        return panelControllers;
    })().finally(() => {
        panelInitPromise = null;
    });

    return panelInitPromise;
}

export async function ensurePurifierPanelReady() {
    await ensurePurifierShellMounted();
    return bindMountedPanelModules();
}

export function bindEvents() {
    const { extension_settings, saveSettingsDebounced, eventSource } = getAppContext();
    const settings = extension_settings[extensionName];
    normalizeZhVariantSettings(settings);
    applyUiFontScaleVariables();

    // Reset generation tracking when bindEvents runs (e.g. preview or test re-init)
    deepCleanEventsBound = false;
    deepCleanLoadPromise = null;
    clinicEventsBound = false;
    clinicLoadPromise = null;
    feedbackEventsBound = false;
    feedbackLoadPromise = null;
    tourEventsBound = false;
    tourLoadPromise = null;

    onPurifierShellMounted(() => {
        shellGenerationCounter += 1;
        void bindMountedPanelModules();
    });

    if (isPurifierShellMounted()) {
        void bindMountedPanelModules();
    }

    const openPurifier = async () => {
        const controllers = await ensurePurifierPanelReady();
        if (!controllers) return;
        controllers.presetsViewMod.updateToolbarUI();
        updateLegacyPurifierWarning();
        controllers.syncPromptChannelToggle();
        controllers.syncAllGovernanceSwitches();
        controllers.syncGovernanceDetailControls();
        showResponsivePage('overview');
        controllers.rulesViewMod.renderTags();
        controllers.scopeViewMod.renderScopeTagsModal();
        syncClinicNavBadgesLightweight(extension_settings[extensionName]);
        $('#blai-purifier-popup').css('display', 'grid').hide().fadeIn(160);
    };

    bindComposerButtonAiRewriteEvent(eventSource);
    bindFloorBadgeEvents();
    bindChatSelectionClinicPopoverEvents({
        onDissect: async (text) => {
            await ensurePurifierPanelReady();
            const clinicMod = await ensureClinicWorkspaceReady();
            clinicMod.openClinicWorkspace(text);
        },
    });

    $(document).off('click', '#blai-wand-btn, #blai-wand-btn-panel').on('click', '#blai-wand-btn, #blai-wand-btn-panel', openPurifier);

    // Bootstrap .blai-diff-btn before shell mounts; bindDiffEvents() replaces this handler once mounted.
    if (!isPurifierShellMounted()) {
        $(document).off('click', '.blai-diff-btn').on('click', '.blai-diff-btn', async function(e) {
            e.preventDefault();
            const indexAttr = $(this).attr('data-index');
            await ensurePurifierPanelReady();
            const targetBtn = this.isConnected
                ? this
                : document.querySelector(`.blai-diff-btn[data-index="${CSS.escape(String(indexAttr ?? ''))}"]`);
            if (targetBtn) $(targetBtn).trigger('click');
        });
    }

    $(document).off('click', '.blai-persona-description-protect-toggle').on('click', '.blai-persona-description-protect-toggle', function(e) {
        e.preventDefault();
        settings.protectPersonaDescription = settings.protectPersonaDescription !== true;
        saveSettingsDebounced();
        syncPersonaDescriptionProtectionControl();
    });

    bindHostLifecycleEvents();
}
