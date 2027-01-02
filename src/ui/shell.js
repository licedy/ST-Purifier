/**
 * Owns Veridis shell creation, shell-level responsive page projection, and legacy-plugin
 * shell warning state; feature-specific business state belongs to feature modules.
 */
import { markPresetsUiDirty } from '../presets/state.js';
import { markRulesUiDirty } from '../rules/state.js';
import { logger } from '../log.js';

export const MOBILE_LAYOUT_BREAKPOINT = 680;

const VIEWPORT_LAYOUT_SURFACES = [
    '#blai-purifier-popup',
    '.blai-modal-shell',
    '#blai-diff-modal',
    '#blai-rule-transfer-modal',
    '#blai-loading-overlay',
    '#blai-deep-clean-workspace',
    '#blai-feedback-workspace',
].join(', ');

let viewportWatcherBound = false;

export function detectViewportLayout(win = globalThis) {
    const width = Number(win?.innerWidth ?? win?.document?.documentElement?.clientWidth ?? 1024);
    if (!Number.isFinite(width) || width <= 0) return 'desktop';
    return width <= MOBILE_LAYOUT_BREAKPOINT ? 'mobile' : 'desktop';
}

export function syncViewportLayoutMode(win = globalThis) {
    const layout = detectViewportLayout(win);
    try {
        const doc = win?.document;
        if (doc?.documentElement) {
            doc.documentElement.setAttribute('data-blai-layout', layout);
        }
        if (typeof $ === 'function') {
            $(VIEWPORT_LAYOUT_SURFACES).attr('data-blai-layout', layout);
        }
    } catch {
        // Ignore non-DOM test contexts.
    }
    return layout;
}

function bindViewportLayoutWatcher() {
    if (viewportWatcherBound || typeof window === 'undefined') return;
    viewportWatcherBound = true;
    let rafId = 0;
    const scheduleSync = () => {
        if (rafId) return;
        rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            syncViewportLayoutMode(window);
        });
    };
    window.addEventListener('resize', scheduleSync, { passive: true });
    window.addEventListener('orientationchange', scheduleSync, { passive: true });
    if (typeof window.matchMedia === 'function') {
        const mql = window.matchMedia(`(max-width: ${MOBILE_LAYOUT_BREAKPOINT}px)`);
        if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', scheduleSync);
        } else if (typeof mql.addListener === 'function') {
            mql.addListener(scheduleSync);
        }
    }
}

function applyTauriMobileSurface(selector, surface) {
    $(selector).attr('data-tt-mobile-surface', surface);
}

export function annotateTauriMobileSurfaces() {
    applyTauriMobileSurface('#blai-purifier-popup, #blai-deep-clean-workspace, #blai-feedback-workspace', 'fullscreen-window');
    applyTauriMobileSurface('.blai-modal-shell, #blai-rule-transfer-modal, #blai-diff-modal, #blai-loading-overlay', 'backdrop');
    applyTauriMobileSurface('.blai-modal-card:not(.blai-tour-card), .blai-transfer-content, .blai-diff-modal-card, .blai-loading-panel, .blai-scope-tag-editor-card', 'fullscreen-window');
    applyTauriMobileSurface('.blai-toast', 'free-window');
    syncViewportLayoutMode();
    bindViewportLayoutWatcher();
}

export function isLegacyPurifierDetected() {
    const hasLegacyDom = Boolean(
        document.getElementById('bl-purifier-popup')
        || document.getElementById('bl-wand-btn')
        || document.getElementById('bl-extension-settings-entry')
        || document.getElementById('bl-wand-btn-panel')
    );
    const currentIsStPurifier = /\/ST-Purifier\//i.test(String(import.meta.url || ''));
    const hasLegacyScript = Array.from(document.scripts || []).some((script) => {
        const src = String(script.src || '');
        if (/\/Veridis-Keyword-filtering-main\//i.test(src)) return true;
        if (currentIsStPurifier && /\/(?:Veridis-Rewrite|ST-Filter)\/index\.js\b/i.test(src)) return true;
        return false;
    });
    return hasLegacyDom || hasLegacyScript;
}

export function updateLegacyPurifierWarning() {
    const $warning = $('#blai-legacy-purifier-warning');
    if (!$warning.length) return false;
    const detected = isLegacyPurifierDetected();
    $warning.prop('hidden', !detected);
    return detected;
}

const responsivePageMetadata = {
    overview: {
        title: '净化工坊',
        description: '管理七大句法与词汇净化算子、预设方案与实时历史楼层治理。',
    },
    ai: {
        title: '副 API 润色',
        description: '配置副模型连接参数、采样限制与局部润色全局提示词。',
    },
    clean: {
        title: '范围与屏蔽',
        description: '配置两级嵌套正文范围、生图块与美化块屏蔽及深度净化。',
    },
    bind: {
        title: '绑定',
        description: '',
    },
    clinic: {
        title: '病句框与规则归纳',
        description: '随手收集别扭句子（不立即改文），支持本地快速识别与副 API 批量聚类归纳成规则。',
    },
    tools: {
        title: '绑定与工具',
        description: '管理预设自动绑定、前文透视、简繁兼容与本地诊断中心。',
    },
};

export function showResponsivePage(pageId = 'overview') {
    const normalizedPage = responsivePageMetadata[pageId] ? pageId : 'overview';
    const { title, description } = responsivePageMetadata[normalizedPage];
    const $popup = $('#blai-purifier-popup');
    if (!$popup.length) return;

    $popup.find('.page-panel').each(function() {
        $(this).toggleClass('active', String($(this).attr('data-page') || '') === normalizedPage);
    });
    $popup.find('.rail-btn, .nav-item').each(function() {
        $(this).toggleClass('active', String($(this).attr('data-page-target') || '') === normalizedPage);
    });
    $popup.find('[data-title], #blai-responsive-title').text(title);
    $popup.find('#blai-responsive-description').text(description);
    $popup.find('#blai-character-bind-toggle').attr('aria-expanded', 'false');
}

const shellMountState = {
    renderTemplate: null,
    templateDirectory: '',
    mountPromise: null,
    mountedGeneration: 0,
    callbackRanGeneration: new WeakMap(),
    callbacks: new Set(),
};

export function isPurifierShellMounted() {
    if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
        return Boolean(document.getElementById('blai-purifier-popup'));
    }
    if (typeof $ === 'function') {
        return $('#blai-purifier-popup').length > 0;
    }
    return false;
}

function flushShellMountedCallbacks() {
    const gen = shellMountState.mountedGeneration || 1;
    for (const cb of shellMountState.callbacks) {
        if (shellMountState.callbackRanGeneration.get(cb) === gen) continue;
        shellMountState.callbackRanGeneration.set(cb, gen);
        try {
            cb();
        } catch (err) {
            logger.error('[shell] onPurifierShellMounted callback failed', err);
        }
    }
}

export function onPurifierShellMounted(callback) {
    if (typeof callback !== 'function') return () => {};
    shellMountState.callbacks.add(callback);
    if (isPurifierShellMounted()) {
        const gen = shellMountState.mountedGeneration || 1;
        shellMountState.mountedGeneration = gen;
        if (shellMountState.callbackRanGeneration.get(callback) !== gen) {
            shellMountState.callbackRanGeneration.set(callback, gen);
            try {
                callback();
            } catch (err) {
                logger.error('[shell] onPurifierShellMounted immediate callback failed', err);
            }
        }
    }
    return () => {
        shellMountState.callbacks.delete(callback);
    };
}

export async function ensurePurifierShellMounted() {
    if (isPurifierShellMounted()) {
        if (!shellMountState.mountedGeneration) shellMountState.mountedGeneration = 1;
        flushShellMountedCallbacks();
        return true;
    }
    if (shellMountState.mountPromise) {
        return shellMountState.mountPromise;
    }
    const { renderTemplate, templateDirectory } = shellMountState;
    if (typeof renderTemplate !== 'function' || !templateDirectory) {
        return false;
    }
    shellMountState.mountPromise = (async () => {
        try {
            const templateHtml = await renderTemplate(
                templateDirectory,
                'purifier',
                { logoUrl: new URL('../../images/veridis-logo.png', import.meta.url).href },
                false,
                false,
            );
            if (!isPurifierShellMounted()) {
                $('body').append(templateHtml);
            }
            shellMountState.mountedGeneration += 1;
            updateLegacyPurifierWarning();
            markRulesUiDirty(true);
            markPresetsUiDirty(true);
            annotateTauriMobileSurfaces();
            flushShellMountedCallbacks();
            return true;
        } finally {
            shellMountState.mountPromise = null;
        }
    })();
    return shellMountState.mountPromise;
}

export async function setupUI(renderTemplate, templateDirectory, options = {}) {
    if (typeof renderTemplate !== 'function') {
        throw new TypeError('setupUI requires a SillyTavern template renderer');
    }
    if (typeof templateDirectory !== 'string' || !templateDirectory) {
        throw new TypeError('setupUI requires the current extension template directory');
    }
    logger.debug('[setupUI] 开始初始化轻量入口（面板模板按需懒挂载）');
    $('#blai-purifier-popup, #blai-rule-edit-modal, #blai-risk-confirm-modal, #blai-risk-info-modal, #blai-deep-clean-workspace, #blai-feedback-workspace, #blai-rule-transfer-modal, #blai-preset-import-choice-modal, #blai-rule-search-modal, #blai-scope-tags-modal, #blai-scope-tag-editor-modal, #blai-diff-modal, #blai-subrule-edit-modal, #blai-ai-prompt-modal, #blai-loading-overlay, .blai-toast').remove();

    shellMountState.renderTemplate = renderTemplate;
    shellMountState.templateDirectory = templateDirectory;
    shellMountState.mountPromise = null;

    const ensureExtensionPanelEntry = () => {
        if ($('#blai-extension-settings-entry').length || !$('#extensions_settings').length) return;
        $('#extensions_settings').append(`
            <div id="blai-extension-settings-entry" class="inline-drawer blai-extension-settings-entry">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>净化工坊</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down interactable"></div>
                </div>
                <div class="inline-drawer-content">
                    <button id="blai-wand-btn-panel" type="button" class="menu_button blai-extension-open-btn">
                        <i class="fa-solid fa-language fa-fw"></i>
                        <span>打开净化工坊</span>
                    </button>
                </div>
            </div>
        `);
    };

    if (!$('#blai-wand-btn').length) {
        $('#data_bank_wand_container').append(`
            <div id="blai-wand-btn" class="list-group-item flex-container flexGap5" title="净化工坊">
                <div class="fa-solid fa-language fa-fw extensionsMenuExtensionButton"></div><span>净化工坊</span>
            </div>`);
    }
    ensureExtensionPanelEntry();
    window.setTimeout(ensureExtensionPanelEntry, 500);

    markRulesUiDirty(true);
    markPresetsUiDirty(true);
    syncViewportLayoutMode();
    bindViewportLayoutWatcher();

    if (options?.eagerMount === true) {
        await ensurePurifierShellMounted();
    }
}
