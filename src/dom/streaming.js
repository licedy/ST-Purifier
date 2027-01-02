/** Displays an already-computed Program frame through SillyTavern's renderer. */
import { getAppContext } from '../host/appContext.js';
import {
    containsCustomStatusBarSourceTag,
    getMessageDomNode,
    isNativeMessageBlockChild,
} from './message.js';

const RICH_STATUS_BAR_SELECTOR = [
    'iframe',
    '.TH-render',
    '[data-th-render]',
    '[class*="th-render"]',
    '[data-status-bar]',
    '[class*="status-bar"]',
    '[class*="statusbar"]',
    '[class*="newspaper"]',
    '[data-newspaper]',
    'style',
    'script',
].join(', ');

const RICH_TEMPLATE_MARKUP_REGEX = /<(?:iframe|style|script)\b|class\s*=\s*["'][^"']*(?:TH-render|th-render|status-?bar|statusbar|newspaper)/i;
const ESCAPED_TEMPLATE_CODE_REGEX = /<pre\b[^>]*>\s*<code\b[^>]*>[\s\S]*?&lt;(?:!doctype|html|head|body|style|script|div|iframe)\b/i;

/**
 * Checks whether a message text surface (or its enclosing `.mes_block`) already contains
 * a mounted rich status bar or interactive widget (e.g. TavernHelper iframe, newspaper status card,
 * embedded style/script, or a frontend card mounted as a sibling before `.mes_text`).
 * Overwriting or re-running stream fade-in on such DOM mid-stream causes duplicate renders.
 * @param {Element|null|undefined} surface
 * @returns {boolean}
 */
export function hasMountedRichStatusBarDom(surface) {
    if (!surface || typeof surface.querySelector !== 'function') return false;
    if (surface.querySelector(RICH_STATUS_BAR_SELECTOR)) return true;

    const mesBlock = surface.closest?.('.mes_block') || surface.parentElement;
    if (mesBlock) {
        const children = Array.from(mesBlock.children || mesBlock.childNodes || []);
        let sawSurface = false;
        for (const child of children) {
            if (child === surface) {
                sawSurface = true;
                continue;
            }
            if (!child || child.nodeType !== 1 || isNativeMessageBlockChild(child)) continue;
            // Any non-native card mounted before .mes_text (e.g. header status bar) or carrying rich markers
            if (!sawSurface) return true;
            if (typeof child.matches === 'function' && child.matches(RICH_STATUS_BAR_SELECTOR)) return true;
            if (typeof child.querySelector === 'function' && child.querySelector(RICH_STATUS_BAR_SELECTOR)) return true;
        }
    }

    const mesNode = surface.closest?.('.mes');
    if (mesNode) {
        const rootChildren = Array.from(mesNode.children || mesNode.childNodes || []);
        let sawMesBlock = false;
        for (const child of rootChildren) {
            if (child === mesBlock) {
                sawMesBlock = true;
                continue;
            }
            if (!child || child.nodeType !== 1 || isNativeMessageBlockChild(child)) continue;
            if (!sawMesBlock) return true;
            if (typeof child.matches === 'function' && child.matches(RICH_STATUS_BAR_SELECTOR)) return true;
            if (typeof child.querySelector === 'function' && child.querySelector(RICH_STATUS_BAR_SELECTOR)) return true;
        }
    }
    return false;
}

/**
 * Checks whether formatted HTML contains rich status-bar / template widget markup
 * that should not be passed through applyStreamFadeIn a second time mid-stream.
 * @param {string} [html='']
 * @returns {boolean}
 */
export function containsRichTemplateMarkup(html = '') {
    const markup = String(html || '');
    return RICH_TEMPLATE_MARKUP_REGEX.test(markup) || ESCAPED_TEMPLATE_CODE_REGEX.test(markup);
}

export function renderStreamingProgram(messageId, programText) {
    const { chat, getSillyTavernContext, applyStreamFadeIn } = getAppContext();
    const message = Array.isArray(chat) ? chat[messageId] : null;
    const surface = getMessageDomNode(messageId)?.querySelector('.mes_text');
    if (!surface || !message) return { rendered: false, hasRichStatusBar: false };
    if (containsCustomStatusBarSourceTag(programText) || containsCustomStatusBarSourceTag(message.mes)) {
        return { rendered: false, hasRichStatusBar: true };
    }
    if (hasMountedRichStatusBarDom(surface)) {
        return { rendered: false, hasRichStatusBar: true };
    }

    const { messageFormatting, powerUserSettings } = getSillyTavernContext();
    const formattedText = messageFormatting(
        programText, message.name, message.is_system, message.is_user, messageId, {}, false,
    );
    if (surface.innerHTML === formattedText) return { rendered: false, hasRichStatusBar: false };
    if (containsRichTemplateMarkup(formattedText)) {
        return { rendered: false, hasRichStatusBar: true };
    }

    if (powerUserSettings.stream_fade_in) {
        applyStreamFadeIn(surface, formattedText);
    } else {
        surface.innerHTML = formattedText;
    }
    return { rendered: true, hasRichStatusBar: false };
}
