/** Owns rendered message-node identity and atomic visual message swapping. It does not own message data mutation, Diff state, or persistence. */

export function getMessageDomNode(index) {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null;
    const chatEl = document.getElementById('chat');
    if (!chatEl || !Number.isInteger(index) || index < 0) return null;
    const selectors = [`.mes[mesid="${index}"]`, `.mes[data-mesid="${index}"]`, `.mes[messageid="${index}"]`, `.mes[data-message-id="${index}"]`];
    for (const selector of selectors) {
        const node = chatEl.querySelector(selector);
        if (node) return node;
    }
    const allMes = Array.from(chatEl.querySelectorAll('.mes'));
    const byOrder = allMes[index];
    if (byOrder && resolveMessageIndexFromDomNode(byOrder) === index) return byOrder;
    return null;
}

function removeSnapshotIdentifiers(root) {
    if (!root?.removeAttribute) return;
    root.removeAttribute('id');
    root.querySelectorAll?.('[id]').forEach((node) => node.removeAttribute('id'));
    ['mesid', 'data-mesid', 'messageid', 'data-message-id'].forEach((name) => root.removeAttribute(name));
}

/**
 * 在宿主渲染最终消息期间保留一份不可交互的旧消息视觉快照。
 * 真实消息节点保持布局但不可见，宿主和其他插件可在其上完成全部渲染；release 后才显示最终节点。
 * @param {number} index 消息索引。
 * @returns {{release: () => void}|null} 原子交换控制器。
 */
export function beginAtomicMessageDisplaySwap(index) {
    if (typeof document === 'undefined' || !document.body) return null;
    const messageNode = getMessageDomNode(index);
    if (!messageNode?.cloneNode || !messageNode.getBoundingClientRect) return null;

    const rect = messageNode.getBoundingClientRect();
    const snapshot = messageNode.cloneNode(true);
    removeSnapshotIdentifiers(snapshot);
    snapshot.setAttribute('data-blai-atomic-message-snapshot', 'true');
    snapshot.setAttribute('aria-hidden', 'true');
    if ('inert' in snapshot) snapshot.inert = true;

    const computed = typeof globalThis.getComputedStyle === 'function'
        ? globalThis.getComputedStyle(messageNode)
        : null;
    Object.assign(snapshot.style, {
        position: 'fixed',
        top: `${rect.top}px`,
        left: `${rect.left}px`,
        width: `${rect.width}px`,
        minHeight: `${rect.height}px`,
        boxSizing: 'border-box',
        margin: '0',
        pointerEvents: 'none',
        visibility: 'visible',
        zIndex: computed?.zIndex && computed.zIndex !== 'auto' ? computed.zIndex : '1',
    });

    const previousVisibility = messageNode.style.visibility;
    const previousMinHeight = messageNode.style.minHeight;
    messageNode.style.visibility = 'hidden';
    messageNode.style.minHeight = `${rect.height}px`;
    document.body.appendChild(snapshot);

    let released = false;
    return {
        release() {
            if (released) return;
            released = true;
            snapshot.remove?.();
            if (messageNode.isConnected !== false) {
                messageNode.style.visibility = previousVisibility;
                messageNode.style.minHeight = previousMinHeight;
            }
        },
    };
}

export function isUserMessageDomNode(node) {
    if (!node || node.nodeType !== 1) return false;
    const mesNode = node.matches?.('.mes') ? node : node.closest?.('.mes');
    if (!mesNode) return false;
    return mesNode.getAttribute('is_user') === 'true' || mesNode.dataset?.isUser === 'true';
}

export function isTrackableMessageDomNode(node) {
    if (!node || node.nodeType !== 1) return false;
    const mesNode = node.matches?.('.mes') ? node : node.closest?.('.mes');
    if (!mesNode) return false;
    return !isUserMessageDomNode(mesNode);
}

export function resolveMessageIndexFromDomNode(node) {
    if (!node || node.nodeType !== 1) return -1;
    const mesNode = node.matches?.('.mes') ? node : node.closest?.('.mes');
    if (!mesNode) return -1;

    const attrs = [
        mesNode.getAttribute('mesid'),
        mesNode.getAttribute('data-mesid'),
        mesNode.getAttribute('messageid'),
        mesNode.getAttribute('data-message-id')
    ];

    for (const raw of attrs) {
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 0) return n;
    }

    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return -1;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return -1;
    const nodes = Array.from(chatEl.querySelectorAll('.mes'));
    const index = nodes.indexOf(mesNode);
    return index >= 0 ? index : -1;
}

const STANDARD_HTML_AND_PROSE_TAGS = new Set([
    'a', 'abbr', 'article', 'aside', 'audio', 'b', 'bdi', 'bdo', 'blockquote', 'body', 'br', 'button',
    'canvas', 'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'data', 'dd', 'del', 'details',
    'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'font', 'footer', 'form',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img',
    'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main', 'map', 'mark', 'menu', 'meta',
    'meter', 'nav', 'noscript', 'ol', 'optgroup', 'option', 'output', 'p', 'picture', 'pre', 'progress',
    'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'small', 'source',
    'span', 'strong', 'style', 'sub', 'summary', 'sup', 'svg', 'path', 'g', 'circle', 'rect', 'line',
    'polygon', 'polyline', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead',
    'time', 'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr',
    // Common reasoning / prose wrapper XML tags that should keep streaming purification active
    'think', 'thinking', 'thought', 'reasoning', 'content', 'story', 'chapter', 'response', 'reply',
    'text', 'narrative', 'prose', 'scene', 'dialogue', 'plot', 'main_text', 'body_text',
]);

const EXPLICIT_STATUS_BAR_OPEN_TAG_REGEX = /<(?:newspaper|status_?bar|statusbar|novel_header|infobox|dashboard|hud_?panel|status_?card)\b/i;
const FENCED_TEMPLATE_BLOCK_REGEX = /```(?:html|xml|svg)\b/i;
const RAW_EMBED_TAG_REGEX = /<(?:html|head|body|style|script|iframe)\b/i;
const PAIRED_XML_BLOCK_REGEX = /<([a-z][a-z0-9_-]{1,31})(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;

const EXTERNAL_STATUS_BAR_MARKER_SELECTOR = [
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

const NATIVE_MES_BLOCK_CHILD_SELECTOR = [
    'input',
    'textarea',
    'audio',
    'style',
    'script',
    'link',
    '.mes_block',
    '.mesAvatarWrapper',
    '.avatar',
    '.mes_select',
    '.mes_Select',
    '.ch_name',
    '.mes_reasoning_details',
    '.mes_reasoning_header',
    '.mes_reasoning',
    '.mes_text',
    '.mes_edit',
    '.mes_edit_buttons',
    '.edit_textarea',
    '#curEditTextarea',
    '.mes_edit_done',
    '.mes_edit_cancel',
    '.mes_bias',
    '.mes_media',
    '.mes_img_container',
    '.mes_img',
    '.mes_file_container',
    '.mes_file',
    '.mes_buttons',
    '.extraMesButtons',
    '.mes_bookmark',
    '.mes_timer',
    '.mes_tokens',
    '.token_count',
    '.mesIDDisplay',
    '.swipe_left',
    '.swipe_right',
    '.swipes-counter',
    '.swipeRightBlock',
    '.lastInContext',
    '.blai-floor-badge',
    '.blai-diff-btn',
    '[data-blai-floor-badge]',
    '[data-blai-atomic-message-snapshot]',
].join(', ');

const FULL_HTML_DOCUMENT_PRE_REGEX = /(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>]|&lt;!doctype\s+html\b|&lt;html(?:[\s>]|&gt;)|&lt;head(?:[\s>]|&gt;)|&lt;body(?:[\s>]|&gt;))/i;

function normalizeCompactText(value = '') {
    return String(value || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Extracts structured custom XML block payloads (e.g. `<newspaper>...</newspaper>`)
 * from raw message text, excluding standard HTML and common prose/reasoning wrappers.
 * @param {string} [rawText='']
 * @returns {Array<{tagName: string, rawInner: string, tokens: string[]}>}
 */
export function extractCustomXmlBlockPayloads(rawText = '') {
    const source = String(rawText || '');
    if (!source || !source.includes('<')) return [];
    const results = [];
    PAIRED_XML_BLOCK_REGEX.lastIndex = 0;
    let match;
    while ((match = PAIRED_XML_BLOCK_REGEX.exec(source)) !== null) {
        const tagName = String(match[1] || '').toLowerCase();
        if (!tagName || STANDARD_HTML_AND_PROSE_TAGS.has(tagName)) continue;
        const rawInner = String(match[2] || '').trim();
        const tokens = Array.from(new Set(
            rawInner
                .split(/[|\r\n\t;；]+/)
                .map((part) => normalizeCompactText(part))
                .filter((part) => part.length >= 2),
        ));
        results.push({ tagName, rawInner, tokens });
    }
    return results;
}

/**
 * Detects whether raw message source text contains a custom status-bar/template XML block
 * (e.g. `<newspaper>...</newspaper>`) or fenced HTML/SVG/XML widget markup.
 * @param {string} [rawText='']
 * @returns {boolean}
 */
export function containsCustomStatusBarSourceTag(rawText = '') {
    const source = String(rawText || '');
    if (!source) return false;
    if (EXPLICIT_STATUS_BAR_OPEN_TAG_REGEX.test(source)) return true;
    if (FENCED_TEMPLATE_BLOCK_REGEX.test(source)) return true;
    if (RAW_EMBED_TAG_REGEX.test(source)) return true;
    return extractCustomXmlBlockPayloads(source).length > 0;
}

/**
 * Returns true if a direct child of `.mes` or `.mes_block` is a native SillyTavern element or ST-Purifier UI.
 * @param {Element|null|undefined} node
 * @returns {boolean}
 */
export function isNativeMessageBlockChild(node) {
    if (!node || node.nodeType !== 1) return true;
    if (typeof node.matches === 'function') {
        try {
            if (node.matches(NATIVE_MES_BLOCK_CHILD_SELECTOR)) return true;
        } catch {
            // Fall through to tag/id/class checks on lightweight test mocks
        }
    }
    const tagName = String(node.tagName || '').toLowerCase();
    if (tagName === 'input' || tagName === 'textarea' || tagName === 'audio'
        || tagName === 'style' || tagName === 'script' || tagName === 'link') {
        return true;
    }
    const idAttr = typeof node.getAttribute === 'function' ? node.getAttribute('id') : node.id;
    if (idAttr === 'curEditTextarea') return true;
    const className = typeof node.className === 'string' ? node.className : '';
    if (/\b(?:mes_block|mesAvatarWrapper|avatar|mes_select|mes_Select|ch_name|mes_reasoning_details|mes_reasoning_header|mes_reasoning|mes_text|mes_edit|mes_edit_buttons|edit_textarea|mes_edit_done|mes_edit_cancel|mes_bias|mes_media|mes_img_container|mes_img|mes_file_container|mes_file|mes_buttons|extraMesButtons|mes_bookmark|mes_timer|mes_tokens|token_count|mesIDDisplay|swipe_left|swipe_right|swipes-counter|swipeRightBlock|lastInContext|blai-floor-badge|blai-diff-btn)\b/.test(className)) {
        return true;
    }
    if (typeof node.getAttribute === 'function'
        && (node.getAttribute('data-blai-floor-badge') !== null || node.getAttribute('data-blai-atomic-message-snapshot') !== null)) {
        return true;
    }
    return false;
}

/**
 * Returns true if the given `.mes` node is currently in pencil edit mode (`#curEditTextarea` / `.edit_textarea`).
 * @param {Element|null|undefined} messageNode
 * @returns {boolean}
 */
export function isMessageNodeInEditMode(messageNode) {
    if (!messageNode) return false;
    if (typeof messageNode.querySelector === 'function') {
        try {
            if (messageNode.querySelector('#curEditTextarea, textarea.edit_textarea, .edit_textarea')) {
                return true;
            }
        } catch {
            // Fall through to recursive scan for lightweight mocks
        }
    }
    const stack = Array.from(messageNode.children || messageNode.childNodes || []);
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || cur.nodeType !== 1) continue;
        const idAttr = typeof cur.getAttribute === 'function' ? cur.getAttribute('id') : cur.id;
        const className = typeof cur.className === 'string' ? cur.className : '';
        if (idAttr === 'curEditTextarea' || /\bedit_textarea\b/.test(className)) return true;
        const kids = cur.children || cur.childNodes;
        if (kids?.length) stack.push(...Array.from(kids));
    }
    return false;
}

/**
 * Returns true if any message in the current chat DOM is in pencil edit mode (`#curEditTextarea`).
 * @returns {boolean}
 */
export function isAnyChatMessageInEditMode() {
    if (typeof document === 'undefined') return false;
    if (typeof document.getElementById === 'function' && document.getElementById('curEditTextarea')) {
        return true;
    }
    if (typeof document.querySelector === 'function') {
        try {
            if (document.querySelector('#curEditTextarea, #chat textarea.edit_textarea, #chat .edit_textarea')) {
                return true;
            }
        } catch {
            // Ignore selector errors on synthetic document mocks
        }
    }
    if (typeof document.getElementById === 'function') {
        const chatEl = document.getElementById('chat');
        if (chatEl) return isMessageNodeInEditMode(chatEl);
    }
    return false;
}

function isRealIframeNode(node) {
    return Boolean(node && node.nodeType === 1 && String(node.tagName || '').toLowerCase() === 'iframe');
}

function isMountedIframeSibling(node) {
    if (!node || node.nodeType !== 1) return false;
    if (isRealIframeNode(node)) return true;
    let isThRender = false;
    if (typeof node.matches === 'function') {
        try {
            isThRender = node.matches('.TH-render, [data-th-render]');
        } catch {
            // Fall through to class/attribute check
        }
    }
    if (!isThRender) {
        const className = typeof node.className === 'string' ? node.className : '';
        const hasAttr = typeof node.getAttribute === 'function' && node.getAttribute('data-th-render') !== null;
        isThRender = /\bTH-render\b/i.test(className) || hasAttr;
    }
    if (isThRender && typeof node.querySelector === 'function') {
        return Boolean(node.querySelector('iframe'));
    }
    return false;
}

function getAdjacentElementSiblings(node) {
    if (!node) return { prev: null, next: null };
    if (node.previousElementSibling !== undefined || node.nextElementSibling !== undefined) {
        return {
            prev: node.previousElementSibling || null,
            next: node.nextElementSibling || null,
        };
    }
    const siblings = Array.from(node.parentElement?.children || node.parentNode?.children || []);
    const idx = siblings.indexOf(node);
    return {
        prev: idx > 0 ? siblings[idx - 1] : null,
        next: idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : null,
    };
}

/**
 * Checks whether a message node's `.mes_text` still contains an unmounted `<pre>` holding
 * full HTML document markup (`<!doctype html` / `<html` / `<head` / `<body`) that is neither
 * inside a `.TH-render` with a real `<iframe>` nor adjacent to a real `<iframe>`
 * (never treating a bare `.TH-render` folding shell without `<iframe>` as already rendered).
 * @param {Element|null|undefined} messageNode
 * @returns {boolean}
 */
export function hasUnmountedHtmlDocumentPre(messageNode) {
    const mesText = messageNode?.querySelector?.('.mes_text');
    if (!mesText) return false;
    const preNodes = typeof mesText.querySelectorAll === 'function'
        ? Array.from(mesText.querySelectorAll('pre') || [])
        : (mesText.querySelector?.('pre') ? [mesText.querySelector('pre')] : []);
    if (preNodes.length === 0) return false;

    for (const pre of preNodes) {
        if (!pre || pre.nodeType !== 1) continue;
        const codeNode = typeof pre.querySelector === 'function' ? pre.querySelector('code') : null;
        const candidateText = [
            pre.textContent || '',
            codeNode?.textContent || '',
            pre.innerHTML || '',
            codeNode?.innerHTML || '',
        ].join('\n');
        if (!FULL_HTML_DOCUMENT_PRE_REGEX.test(candidateText)) continue;

        const thContainer = typeof pre.closest === 'function'
            ? pre.closest('.TH-render, [data-th-render]')
            : null;
        if (thContainer && typeof thContainer.querySelector === 'function' && thContainer.querySelector('iframe')) {
            continue;
        }

        const { prev, next } = getAdjacentElementSiblings(pre);
        if (isMountedIframeSibling(prev) || isMountedIframeSibling(next)) {
            continue;
        }

        return true;
    }
    return false;
}

/**
 * Lists non-native status-bar candidate elements mounted outside `.mes_text`:
 * both direct non-native children of `.mes` (outside `.mes_block`) and direct non-native
 * children of `.mes_block` (outside `.mes_text`).
 * @param {Element|null|undefined} messageNode
 * @returns {Element[]}
 */
export function getExternalMesBlockNodes(messageNode) {
    if (!messageNode) return [];
    const results = [];
    const rootChildren = Array.from(messageNode.children || messageNode.childNodes || []);
    for (const child of rootChildren) {
        if (child && child.nodeType === 1 && !isNativeMessageBlockChild(child)) {
            results.push(child);
        }
    }
    const mesBlock = messageNode.querySelector?.('.mes_block');
    if (mesBlock) {
        const blockChildren = Array.from(mesBlock.children || mesBlock.childNodes || []);
        for (const child of blockChildren) {
            if (child && child.nodeType === 1 && !isNativeMessageBlockChild(child) && !results.includes(child)) {
                results.push(child);
            }
        }
    }
    return results;
}

function isElementHiddenForDisplay(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.hidden === true) return true;
    const inlineDisplay = String(node.style?.display || '').trim().toLowerCase();
    if (inlineDisplay === 'none') return true;
    const inlineVisibility = String(node.style?.visibility || '').trim().toLowerCase();
    if (inlineVisibility === 'hidden') return true;
    if (typeof globalThis.getComputedStyle === 'function') {
        try {
            const style = globalThis.getComputedStyle(node);
            if (style?.display === 'none' || style?.visibility === 'hidden') return true;
        } catch {
            // Ignore detached or synthetic DOM nodes
        }
    }
    return false;
}

function extractVisibleText(root, { ignoreRootHidden = false } = {}) {
    if (!root) return '';
    if (root.nodeType === 3) return String(root.nodeValue ?? root.textContent ?? '');
    if (root.nodeType !== 1) return '';
    const tagName = String(root.tagName || '').toLowerCase();
    if (tagName === 'style' || tagName === 'script' || tagName === 'template' || tagName === 'noscript') return '';
    if (!ignoreRootHidden && isElementHiddenForDisplay(root)) return '';
    const children = root.childNodes ? Array.from(root.childNodes) : [];
    if (children.length === 0) return String(root.textContent || '');
    return children.map((child) => extractVisibleText(child, { ignoreRootHidden: false })).join(' ');
}

function hasRichStatusBarMarker(node) {
    if (!node || node.nodeType !== 1) return false;
    if (typeof node.matches === 'function') {
        try {
            if (node.matches(EXTERNAL_STATUS_BAR_MARKER_SELECTOR)) return true;
        } catch {
            // Ignore selector errors on synthetic mocks
        }
    }
    if (typeof node.querySelector === 'function') {
        try {
            if (node.querySelector(EXTERNAL_STATUS_BAR_MARKER_SELECTOR)) return true;
        } catch {
            // Ignore selector errors on synthetic mocks
        }
    }
    const tagName = String(node.tagName || '').toLowerCase();
    if (tagName === 'iframe') return true;
    const className = typeof node.className === 'string' ? node.className : '';
    return /(?:TH-render|th-render|status-?bar|statusbar|newspaper)/i.test(className);
}

/**
 * Checks whether a non-native `.mes` / `.mes_block` sibling is a frontend-rendered status bar / template card
 * corresponding to the message (rather than an unrelated third-party button/widget).
 * @param {Element|null|undefined} node
 * @param {string} [messageText='']
 * @returns {boolean}
 */
export function isLikelyExternalStatusBarNode(node, messageText = '') {
    if (!node || isNativeMessageBlockChild(node)) return false;
    if (hasRichStatusBarMarker(node)) return true;

    const payloads = extractCustomXmlBlockPayloads(messageText);
    if (payloads.length === 0) return false;

    const nodeText = normalizeCompactText(extractVisibleText(node) || node.textContent || '');
    if (nodeText.length < 4) return false;

    for (const payload of payloads) {
        if (payload.tokens.length === 0) continue;
        let matched = 0;
        for (const token of payload.tokens) {
            if (nodeText.includes(token)) matched++;
            if (matched >= 2) return true;
        }
        if (payload.tokens.length === 1 && payload.tokens[0].length >= 6 && matched === 1) {
            return true;
        }
    }
    return false;
}

function removeDomNodeSafely(node) {
    if (!node) return false;
    if (typeof node.remove === 'function') {
        node.remove();
        return true;
    }
    if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
        node.parentNode.removeChild(node);
        return true;
    }
    return false;
}

/**
 * Removes stale frontend status-bar siblings mounted outside `.mes_text` (in `.mes_block` or `.mes`)
 * right before a refresh path that will re-emit `CHARACTER_MESSAGE_RENDERED`, preventing orphaned copies
 * outside `#curEditTextarea` and double status-bar stacks.
 * @param {number} index
 * @param {object|null|undefined} message
 * @returns {number} Number of stale external status-bar nodes removed.
 */
export function pruneExternalStatusBarsBeforeRefresh(index, message) {
    const messageNode = getMessageDomNode(index);
    if (!messageNode) return 0;
    const messageText = String(message?.extra?.display_text ?? message?.mes ?? '');
    const externalNodes = getExternalMesBlockNodes(messageNode);
    let removed = 0;
    for (const node of externalNodes) {
        if (!isLikelyExternalStatusBarNode(node, messageText)) continue;
        if (removeDomNodeSafely(node)) removed++;
    }
    return removed;
}

/**
 * Reconciles unmistakable duplicate status-bar renders after host refresh or during pencil edit mode (`#curEditTextarea`):
 * 1) If a visible external `.mes` / `.mes_block` sibling duplicates an identical card inside `.mes_text`
 *    (even while `.mes_text` itself is temporarily hidden by `#curEditTextarea` edit mode), removes the
 *    orphaned external sibling so only the `.mes_text` copy remains and edit mode stays clean.
 * 2) If multiple identical visible external status-bar siblings were stacked outside `.mes_text` / `.mes_block`,
 *    keeps only the latest one.
 * @param {number} index
 * @param {object|null|undefined} message
 * @returns {number} Number of duplicate nodes removed.
 */
export function reconcileDuplicateStatusBarsInMessage(index, message) {
    const messageNode = getMessageDomNode(index);
    if (!messageNode) return 0;
    const mesText = messageNode.querySelector?.('.mes_text');
    const messageText = String(message?.extra?.display_text ?? message?.mes ?? '');
    const externalNodes = getExternalMesBlockNodes(messageNode);
    if (externalNodes.length === 0) return 0;

    const inEditMode = isMessageNodeInEditMode(messageNode);
    const visibleMesText = normalizeCompactText(extractVisibleText(mesText, { ignoreRootHidden: inEditMode }));
    const mesTextHasVisibleRichCard = Boolean(
        mesText
        && (inEditMode || !isElementHiddenForDisplay(mesText))
        && hasRichStatusBarMarker(mesText),
    );
    const payloads = extractCustomXmlBlockPayloads(messageText);

    let removed = 0;
    const survivingExternal = [];

    for (const extNode of externalNodes) {
        if (isElementHiddenForDisplay(extNode)) {
            survivingExternal.push(extNode);
            continue;
        }
        const extVisibleText = normalizeCompactText(extractVisibleText(extNode));
        const isStatusCard = isLikelyExternalStatusBarNode(extNode, messageText);

        let duplicatedInsideMesText = false;
        if (visibleMesText && extVisibleText.length >= 10 && visibleMesText.includes(extVisibleText)) {
            duplicatedInsideMesText = true;
        } else if (isStatusCard && visibleMesText && payloads.length > 0) {
            for (const payload of payloads) {
                let matchedInExt = 0;
                let matchedInMes = 0;
                for (const token of payload.tokens) {
                    if (extVisibleText.includes(token)) matchedInExt++;
                    if (visibleMesText.includes(token)) matchedInMes++;
                }
                const requiredMatches = payload.tokens.length >= 2 ? 2 : 1;
                if (matchedInExt >= requiredMatches && matchedInMes >= requiredMatches
                    && (requiredMatches >= 2 || (payload.tokens[0]?.length || 0) >= 6)) {
                    duplicatedInsideMesText = true;
                    break;
                }
            }
        } else if (isStatusCard && mesTextHasVisibleRichCard && hasRichStatusBarMarker(extNode) && payloads.length <= 1) {
            duplicatedInsideMesText = true;
        }

        if (duplicatedInsideMesText && removeDomNodeSafely(extNode)) {
            removed++;
            continue;
        }
        survivingExternal.push(extNode);
    }

    // Deduplicate identical visible siblings stacked outside .mes_text / .mes_block (keep latest)
    const seenBySignature = new Map();
    for (const extNode of survivingExternal) {
        if (isElementHiddenForDisplay(extNode)) continue;
        const extVisibleText = normalizeCompactText(extractVisibleText(extNode));
        const isStatusCard = isLikelyExternalStatusBarNode(extNode, messageText);
        if (!isStatusCard && extVisibleText.length < 10) continue;
        const tagName = String(extNode.tagName || '').toLowerCase();
        const sig = extVisibleText.length >= 6
            ? `${tagName}:${extVisibleText}`
            : (hasRichStatusBarMarker(extNode) ? `${tagName}:rich:${String(extNode.className || '').trim()}` : '');
        if (!sig) continue;
        const previous = seenBySignature.get(sig);
        if (previous) {
            if (removeDomNodeSafely(previous)) removed++;
        }
        seenBySignature.set(sig, extNode);
    }

    return removed;
}

