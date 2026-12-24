/** Displays an already-computed Program frame through SillyTavern's renderer. */
import { getAppContext } from '../host/appContext.js';
import { getMessageDomNode } from './message.js';

const RICH_STATUS_BAR_SELECTOR = [
    'iframe',
    '.TH-render',
    '[data-th-render]',
    '[class*="th-render"]',
    '[data-status-bar]',
    '[class*="status-bar"]',
    '[class*="statusbar"]',
    '[class*="newspaper"]',
    'style',
    'script',
].join(', ');

const RICH_TEMPLATE_MARKUP_REGEX = /<(?:iframe|style|script)\b|class\s*=\s*["'][^"']*(?:TH-render|th-render|status-?bar|newspaper)/i;

/**
 * Checks whether a message text surface already contains a mounted rich status bar
 * or interactive widget (e.g. TavernHelper iframe, newspaper status card, embedded style/script).
 * Overwriting or re-running stream fade-in on such DOM mid-stream causes duplicate renders.
 * @param {Element|null|undefined} surface
 * @returns {boolean}
 */
export function hasMountedRichStatusBarDom(surface) {
    if (!surface || typeof surface.querySelector !== 'function') return false;
    return Boolean(surface.querySelector(RICH_STATUS_BAR_SELECTOR));
}

/**
 * Checks whether formatted HTML contains rich status-bar / template widget markup
 * that should not be passed through applyStreamFadeIn a second time mid-stream.
 * @param {string} [html='']
 * @returns {boolean}
 */
export function containsRichTemplateMarkup(html = '') {
    return RICH_TEMPLATE_MARKUP_REGEX.test(String(html || ''));
}

export function renderStreamingProgram(messageId, programText) {
    const { chat, getSillyTavernContext, applyStreamFadeIn } = getAppContext();
    const message = Array.isArray(chat) ? chat[messageId] : null;
    const surface = getMessageDomNode(messageId)?.querySelector('.mes_text');
    if (!surface || !message) return;
    if (hasMountedRichStatusBarDom(surface)) return;

    const { messageFormatting, powerUserSettings } = getSillyTavernContext();
    const formattedText = messageFormatting(
        programText, message.name, message.is_system, message.is_user, messageId, {}, false,
    );
    if (surface.innerHTML === formattedText) return;
    if (containsRichTemplateMarkup(formattedText)) return;

    if (powerUserSettings.stream_fade_in) {
        applyStreamFadeIn(surface, formattedText);
    } else {
        surface.innerHTML = formattedText;
    }
}
