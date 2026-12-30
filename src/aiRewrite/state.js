// Owns the in-memory AI Rewrite task/debug/application runtime state; it does not own generation or apply behavior.
export const aiRewriteState = {
    activeController: null,
    activeTask: null,
    statusToast: null,
    statusTask: null,
    statusDismissedTask: null,
    debugEvents: [],
    criticalDebugEvents: [],
    runningTask: null,
    finalCleanseSequence: 0,
    finalCleanseByMessageKey: new Map(),
    pendingApply: null,
    floorAiStatusByKey: new Map(),
};

export function buildFloorAiStatusKey(chatId, index, branchKey = 'main') {
    return `${String(chatId || 'default')}::${Number(index)}::${String(branchKey || 'main')}`;
}

/**
 * Updates the in-memory AI polish status for a specific chat floor + swipe branch.
 * @param {string} chatId
 * @param {number} index
 * @param {string} branchKey
 * @param {'idle'|'running'|'done'|'failed'} status
 * @param {string} [errorMessage='']
 * @param {''|'targeted'|'full_passage'} [styleMode='']
 * @param {string} [progressText='']
 */
export function setFloorAiRewriteStatus(chatId, index, branchKey, status, errorMessage = '', styleMode = '', progressText = '') {
    if (!Number.isInteger(Number(index)) || Number(index) < 0) return;
    const key = buildFloorAiStatusKey(chatId, index, branchKey);
    const normalized = ['running', 'done', 'failed'].includes(status) ? status : 'idle';
    if (normalized === 'idle') {
        aiRewriteState.floorAiStatusByKey.delete(key);
        return;
    }
    const normalizedStyle = styleMode === 'full_passage'
        ? 'full_passage'
        : (styleMode === 'targeted' ? 'targeted' : '');
    aiRewriteState.floorAiStatusByKey.set(key, {
        status: normalized,
        styleMode: normalizedStyle,
        progressText: normalized === 'running' ? String(progressText || '').trim() : '',
        errorMessage: normalized === 'failed' ? String(errorMessage || '').trim() : '',
        updatedAt: Date.now(),
    });
}

/**
 * Returns the tracked in-memory AI polish status for a specific chat floor + swipe branch.
 * @param {string} chatId
 * @param {number} index
 * @param {string} branchKey
 * @returns {{ status: 'idle'|'running'|'done'|'failed', styleMode: ''|'targeted'|'full_passage', errorMessage: string, updatedAt: number }}
 */
export function getFloorAiRewriteStatus(chatId, index, branchKey = 'main') {
    if (!Number.isInteger(Number(index)) || Number(index) < 0) {
        return { status: 'idle', styleMode: '', errorMessage: '', updatedAt: 0 };
    }
    const key = buildFloorAiStatusKey(chatId, index, branchKey);
    const entry = aiRewriteState.floorAiStatusByKey.get(key);
    return entry
        ? { ...entry }
        : { status: 'idle', styleMode: '', errorMessage: '', updatedAt: 0 };
}

export function clearFloorAiRewriteStatuses() {
    aiRewriteState.floorAiStatusByKey.clear();
}

