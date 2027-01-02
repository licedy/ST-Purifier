/** Owns host DOM observation, Diff-button projection, and chat-input commit rewriting. Finalized message text is not mutated here. */
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { streamingRuntimeState } from '../host/streamingState.js';
import { programRuntimeState } from '../rules/state.js';
import { applyScopedReplacements, buildProcessors } from '../rules/engine.js';
import { isAllowedChatInputElement, isProtectedNode } from './protection.js';
import { syncPersonaDescriptionProtectionControl } from '../ui/personaProtection.js';
import { getLatestTrackableDiffIndices, isAssistantMessage } from '../diff/tracking.js';
import { reconcileDuplicateStatusBarsInMessage, resolveMessageIndexFromDomNode } from './message.js';

let isPurifying = false;

const PERSONA_TRIGGER_SELECTOR = '#persona-management-button, #PersonaManagement, #user-settings-block, #persona_description, [name="persona_description"], [data-for="persona_description"]';

export function initPersonaProtectionObserver() {
    syncPersonaDescriptionProtectionControl();
    const lateBootTimer = setTimeout(syncPersonaDescriptionProtectionControl, 1200);

    let rafId = 0;
    const schedulePersonaSync = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = 0;
            syncPersonaDescriptionProtectionControl();
        });
    };

    const onPersonaInteraction = (event) => {
        const target = event?.target;
        if (!target || target.nodeType !== 1) return;
        if (target.closest?.(PERSONA_TRIGGER_SELECTOR)) {
            schedulePersonaSync();
        }
    };

    document.addEventListener('click', onPersonaInteraction, true);
    document.addEventListener('focusin', onPersonaInteraction, true);
    window.addEventListener('beforeunload', () => {
        clearTimeout(lateBootTimer);
        if (rafId) cancelAnimationFrame(rafId);
        document.removeEventListener('click', onPersonaInteraction, true);
        document.removeEventListener('focusin', onPersonaInteraction, true);
    }, { once: true });
}

function collectMessageNodes(node, bucket) {
    if (!node || node.nodeType !== 1) return;
    if (node.matches?.('.mes')) bucket.push(node);
    const nested = node.querySelectorAll?.('.mes');
    if (nested && nested.length > 0) {
        for (let i = 0; i < nested.length; i++) {
            bucket.push(nested[i]);
        }
    }
}

function isEditTextareaMutationNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.id === 'curEditTextarea') return true;
    if (node.matches?.('#curEditTextarea, textarea.edit_textarea, .edit_textarea')) return true;
    return Boolean(node.querySelector?.('#curEditTextarea, textarea.edit_textarea'));
}

function hasRelevantAddedChatElements(mutations) {
    for (let mi = 0; mi < mutations.length; mi++) {
        const added = mutations[mi].addedNodes;
        for (let ni = 0; ni < added.length; ni++) {
            const node = added[ni];
            if (!node || node.nodeType !== 1) continue;
            if (node.classList?.contains('mes') || node.id === 'curEditTextarea') return true;
            if (node.matches?.('.mes, #curEditTextarea, textarea.edit_textarea, .edit_textarea')) return true;
            if (node.querySelector?.('.mes, #curEditTextarea, textarea.edit_textarea')) return true;
        }
    }
    return false;
}

function collectDiffButtonIndex(messageNode, retainedDiffIndices, touchedMessageIndices) {
    const { chat } = getAppContext();
    const index = resolveMessageIndexFromDomNode(messageNode);
    if (index < 0 || !Array.isArray(chat) || !isAssistantMessage(chat[index])) return -1;
    if (!retainedDiffIndices.has(index) || touchedMessageIndices.has(index)) return -1;
    touchedMessageIndices.add(index);
    return index;
}

export function initDomObserver({ injectDiffButtons }) {
    const pendingDiffIndices = new Set();
    let diffFlushRafId = 0;

    const scheduleDiffButtonFlush = () => {
        if (diffFlushRafId || pendingDiffIndices.size === 0) return;
        const scheduleFn = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb) => setTimeout(cb, 16);
        diffFlushRafId = scheduleFn(() => {
            diffFlushRafId = 0;
            if (pendingDiffIndices.size === 0) return;
            const batch = [...pendingDiffIndices];
            pendingDiffIndices.clear();
            isPurifying = true;
            try {
                injectDiffButtons(batch);
            } finally {
                isPurifying = false;
            }
        });
    };

    const chatObserver = new MutationObserver((mutations) => {
        if (isPurifying || streamingRuntimeState.isStreamingGeneration === true) return;
        if (!hasRelevantAddedChatElements(mutations)) return;

        const { chat } = getAppContext();
        const retainedDiffIndices = new Set(getLatestTrackableDiffIndices());
        const touchedMessageIndices = new Set();
        const editModeMessageIndices = new Set();
        const messageNodes = [];

        isPurifying = true;
        try {
            for (let mi = 0; mi < mutations.length; mi++) {
                const m = mutations[mi];
                for (let ni = 0; ni < m.addedNodes.length; ni++) {
                    const node = m.addedNodes[ni];
                    if (node.nodeType !== 1) continue;
                    messageNodes.length = 0;
                    collectMessageNodes(node, messageNodes);
                    for (let k = 0; k < messageNodes.length; k++) {
                        collectDiffButtonIndex(messageNodes[k], retainedDiffIndices, touchedMessageIndices);
                    }
                    if (isEditTextareaMutationNode(node)) {
                        const editIdx = resolveMessageIndexFromDomNode(node);
                        if (editIdx >= 0 && Array.isArray(chat) && isAssistantMessage(chat[editIdx])) {
                            editModeMessageIndices.add(editIdx);
                        }
                    }
                }
            }
            editModeMessageIndices.forEach((editIdx) => {
                reconcileDuplicateStatusBarsInMessage(editIdx, chat?.[editIdx]);
            });
        } finally {
            isPurifying = false;
        }

        if (touchedMessageIndices.size > 0) {
            touchedMessageIndices.forEach((idx) => pendingDiffIndices.add(idx));
            scheduleDiffButtonFlush();
        }
    });

    const chatEl = document.getElementById('chat');
    if (chatEl) chatObserver.observe(chatEl, { childList: true, subtree: true });

    let currentTheaterShadow = null;
    let observedTheaterRoot = null;
    let theaterRootObserver = null;

    const syncTheaterShadowObservation = () => {
        const theaterRoot = document.getElementById('t-output-content');
        if (!theaterRoot) {
            currentTheaterShadow = null;
            if (theaterRootObserver) {
                theaterRootObserver.disconnect();
                theaterRootObserver = null;
                observedTheaterRoot = null;
            }
            return;
        }
        if (observedTheaterRoot !== theaterRoot) {
            theaterRootObserver?.disconnect();
            observedTheaterRoot = theaterRoot;
            theaterRootObserver = new MutationObserver(() => {
                const host = theaterRoot.querySelector('.t-shadow-host');
                if (host?.shadowRoot && currentTheaterShadow !== host) {
                    chatObserver.observe(host.shadowRoot, { childList: true, subtree: true });
                    currentTheaterShadow = host;
                }
            });
            theaterRootObserver.observe(theaterRoot, { childList: true, subtree: true });
        }
        const theaterHost = theaterRoot.querySelector('.t-shadow-host');
        if (theaterHost?.shadowRoot) {
            if (currentTheaterShadow !== theaterHost) {
                chatObserver.observe(theaterHost.shadowRoot, { childList: true, subtree: true });
                currentTheaterShadow = theaterHost;
            }
        } else {
            currentTheaterShadow = null;
        }
    };

    syncTheaterShadowObservation();
    const theaterIntervalId = setInterval(syncTheaterShadowObservation, 5000);
    window.addEventListener('beforeunload', () => {
        clearInterval(theaterIntervalId);
        theaterRootObserver?.disconnect();
        chatObserver.disconnect();
    }, { once: true });

    // B2: Cleanse allowed chat input only on commit/blur (`change`), never on per-keystroke `input`
    document.addEventListener('change', (e) => {
        const el = e.target;
        if (!isAllowedChatInputElement(el) || isProtectedNode(el)) return;
        const settings = getAppContext().extension_settings?.[extensionName];
        if (settings?.skipUserMessages === true && el.id === 'send_textarea') return;
        buildProcessors();
        if (programRuntimeState.activeProcessors.length === 0) return;
        const originalVal = el.value || '';
        if (!originalVal) return;
        const cleanedVal = applyScopedReplacements(originalVal);
        if (originalVal !== cleanedVal) {
            isPurifying = true;
            try {
                el.value = cleanedVal;
            } finally {
                isPurifying = false;
            }
        }
    }, true);
}
