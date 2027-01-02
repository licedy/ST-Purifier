// Lightweight chat-surface "select >= 2 chars in #chat .mes_text + double-click" quick-collect bubble.
// Kept separate from clinic/events.js & analyzer/view modules so heavy clinic modules stay unloaded at startup,
// and scoped strictly to #chat .mes_text interactions (zero global keyup or permanent scroll listeners).

import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { getMessageSwipeIndex } from '../chat/messageBranch.js';
import { resolveMessageIndexFromDomNode } from '../dom/message.js';
import { showToast } from '../ui/notifications.js';
import { addSentencesToInbox, ensureSentenceInbox } from './model.js';

export function syncClinicNavBadgesLightweight(settings = {}) {
    if (typeof $ !== 'function') return;
    const $badges = $('.blai-clinic-pending-pill');
    if (!$badges.length) return;
    const inbox = ensureSentenceInbox(settings);
    const pendingCount = inbox.filter((item) => item.status !== 'resolved').length;
    if (pendingCount > 0) {
        $badges.text(String(pendingCount)).prop('hidden', false);
    } else {
        $badges.text('0').prop('hidden', true);
    }
}

export function bindChatSelectionClinicPopoverEvents(options = {}) {
    const onDissect = typeof options.onDissect === 'function' ? options.onDissect : null;
    let armedSelection = null;
    let pendingDblClickSelection = null;
    let pendingClearTimer = null;
    let lastPointerDownDetail = 0;
    let windowDismissBound = false;

    function getSettings() {
        const { extension_settings } = getAppContext();
        return extension_settings?.[extensionName] || {};
    }

    function saveSettings() {
        const { saveSettingsDebounced } = getAppContext();
        if (typeof saveSettingsDebounced === 'function') saveSettingsDebounced();
    }

    function bindWindowDismissListeners() {
        if (windowDismissBound || typeof window === 'undefined') return;
        windowDismissBound = true;
        $(window)
            .off('scroll.blai-clinic-sel resize.blai-clinic-sel')
            .on('scroll.blai-clinic-sel resize.blai-clinic-sel', closeSelectionClinicPopover);
    }

    function unbindWindowDismissListeners() {
        if (!windowDismissBound || typeof window === 'undefined') return;
        windowDismissBound = false;
        $(window).off('scroll.blai-clinic-sel resize.blai-clinic-sel');
    }

    function closeSelectionClinicPopover() {
        unbindWindowDismissListeners();
        $('#blai-selection-clinic-popover').remove();
    }

    function readActiveMesTextSelection() {
        const sel = globalThis.getSelection?.();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
        const text = String(sel.toString() || '').trim();
        if (text.length < 2) return null;
        const range = sel.getRangeAt(0);
        const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
        const focusEl = sel.focusNode?.nodeType === 1 ? sel.focusNode : sel.focusNode?.parentElement;
        const mesTextEl = anchorEl?.closest?.('#chat .mes_text') || focusEl?.closest?.('#chat .mes_text');
        if (!mesTextEl) return null;
        if (focusEl && !mesTextEl.contains(focusEl)) return null;
        const mesNode = mesTextEl.closest('.mes');
        const index = resolveMessageIndexFromDomNode(mesNode);
        const rect = range.getBoundingClientRect();
        return {
            text,
            mesTextEl,
            mesNode,
            index,
            rect: rect && (rect.width > 0 || rect.height > 0)
                ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
                : null,
        };
    }

    function buildSourceLabelForFloorIndex(index) {
        if (!Number.isInteger(index) || index < 0) return '';
        const { chat } = getAppContext();
        const msg = Array.isArray(chat) ? chat[index] : null;
        if (!msg) return `#${index} 楼`;
        const swipeIdx = getMessageSwipeIndex(msg);
        const swipeCount = Array.isArray(msg?.swipes) ? msg.swipes.length : 0;
        return swipeCount > 1 && swipeIdx >= 0
            ? `#${index} 楼 · ${swipeIdx + 1}/${swipeCount}`
            : `#${index} 楼`;
    }

    function showSelectionClinicPopover(snapshot, clientX, clientY) {
        closeSelectionClinicPopover();
        const sourceLabel = buildSourceLabelForFloorIndex(snapshot.index);
        const popoverHtml = `
            <div id="blai-selection-clinic-popover" class="blai-selection-clinic-popover" role="dialog" aria-label="病句框快捷操作">
                <button type="button" class="blai-sel-clinic-btn is-primary" data-action="add">+ 加入病句框</button>
                <button type="button" class="blai-sel-clinic-btn" data-action="dissect">去拆解</button>
            </div>
        `;
        $('body').append(popoverHtml);
        bindWindowDismissListeners();
        const $pop = $('#blai-selection-clinic-popover');
        $pop.data('clinic-text', snapshot.text);
        $pop.data('clinic-source', sourceLabel);

        const popEl = $pop[0];
        if (!popEl) return;
        const vw = Math.max(document.documentElement?.clientWidth || 0, window.innerWidth || 360);
        const vh = Math.max(document.documentElement?.clientHeight || 0, window.innerHeight || 640);
        const popRect = popEl.getBoundingClientRect();
        const baseX = Number.isFinite(clientX) && clientX > 0
            ? clientX
            : (snapshot.rect ? (snapshot.rect.left + snapshot.rect.width / 2) : vw / 2);
        const baseTop = snapshot.rect ? snapshot.rect.top : (Number.isFinite(clientY) ? clientY : vh / 2);
        const baseBottom = snapshot.rect ? snapshot.rect.bottom : baseTop;

        const left = Math.min(Math.max(8, baseX - popRect.width / 2), Math.max(8, vw - popRect.width - 8));
        let top = baseTop - popRect.height - 10;
        if (top < 8) {
            top = Math.min(vh - popRect.height - 8, baseBottom + 10);
        }
        popEl.style.left = `${Math.round(left)}px`;
        popEl.style.top = `${Math.round(Math.max(8, top))}px`;
    }

    $(document)
        .off('mousedown.blai-clinic-sel')
        .on('mousedown.blai-clinic-sel', function(e) {
            const target = e.target;
            if (target?.closest?.('#blai-selection-clinic-popover')) return;
            if (windowDismissBound) closeSelectionClinicPopover();
            const clickedMesText = target?.closest?.('#chat .mes_text');
            if (!clickedMesText && !armedSelection && !pendingDblClickSelection) return;

            lastPointerDownDetail = Number(e.detail) || 1;
            if (lastPointerDownDetail === 1) {
                if (armedSelection && clickedMesText && clickedMesText === armedSelection.mesTextEl) {
                    pendingDblClickSelection = armedSelection;
                    if (pendingClearTimer) clearTimeout(pendingClearTimer);
                    pendingClearTimer = setTimeout(() => {
                        pendingDblClickSelection = null;
                        if (!readActiveMesTextSelection()) {
                            armedSelection = null;
                        }
                    }, 650);
                } else {
                    armedSelection = null;
                    pendingDblClickSelection = null;
                }
            }
        });

    $(document)
        .off('mouseup.blai-clinic-sel touchend.blai-clinic-sel')
        .on('mouseup.blai-clinic-sel touchend.blai-clinic-sel', function(e) {
            const target = e.target;
            if (!target?.closest?.('#chat .mes_text')) return;
            if (target?.closest?.('#blai-selection-clinic-popover')) return;
            if (e.type === 'mouseup' && (Number(e.detail) || 1) >= 2) return;
            setTimeout(() => {
                if (lastPointerDownDetail >= 2) return;
                const current = readActiveMesTextSelection();
                if (current) {
                    armedSelection = current;
                }
            }, 20);
        });

    $(document)
        .off('dblclick.blai-clinic-sel', '#chat .mes_text')
        .on('dblclick.blai-clinic-sel', '#chat .mes_text', function(e) {
            const candidate = (pendingDblClickSelection && pendingDblClickSelection.mesTextEl === this)
                ? pendingDblClickSelection
                : ((armedSelection && armedSelection.mesTextEl === this) ? armedSelection : null);
            if (!candidate || !candidate.text || candidate.text.length < 2) {
                return;
            }
            if (pendingClearTimer) {
                clearTimeout(pendingClearTimer);
                pendingClearTimer = null;
            }
            pendingDblClickSelection = null;
            armedSelection = null;
            showSelectionClinicPopover(candidate, e.clientX, e.clientY);
        });

    $(document)
        .off('click.blai-clinic-sel-btn', '#blai-selection-clinic-popover .blai-sel-clinic-btn')
        .on('click.blai-clinic-sel-btn', '#blai-selection-clinic-popover .blai-sel-clinic-btn', async function(e) {
            e.preventDefault();
            e.stopPropagation();
            const $pop = $('#blai-selection-clinic-popover');
            const text = String($pop.data('clinic-text') || '').trim();
            const sourceLabel = String($pop.data('clinic-source') || '').trim();
            const action = String($(this).attr('data-action') || 'add');
            closeSelectionClinicPopover();
            if (!text) return;

            if (action === 'dissect') {
                if (onDissect) {
                    await onDissect(text);
                }
                return;
            }
            const settings = getSettings();
            const res = addSentencesToInbox(settings, text, { sourceLabel, splitLines: false });
            saveSettings();
            syncClinicNavBadgesLightweight(settings);
            showToast(res.addedCount > 0
                ? `已记入病句框（待归纳 ${res.pendingCount} 句）`
                : `该句已在病句框中（待归纳 ${res.pendingCount} 句）`);
        });
}
