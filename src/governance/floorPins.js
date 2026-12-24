// Branch-safe per-floor pin / swap / manual-override store for governance rule hits, radar, and cross-floor repeats.
// Persists compact records on msg.__blai_floor_pins[branchKey] alongside diff branch metadata.
import { getMessageDiffBranchKey } from '../chat/messageBranch.js';
import { fnv1a32 } from './hash.js';

const floorPinsContainerKey = '__blai_floor_pins';

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Computes a stable fingerprint for a single-floor radar hit or cross-floor repeat hit.
 * @param {object} hit
 * @returns {string}
 */
export function buildRadarHitFingerprint(hit = {}) {
    if (typeof hit?.fingerprint === 'string' && hit.fingerprint.trim()) {
        return hit.fingerprint.trim();
    }
    const channel = String(hit?.channel || 'monitor');
    const ruleName = String(hit?.ruleName || '');
    const matched = String(hit?.matchedText || '');
    const snippet = String(hit?.snippet || '');
    return `radar:${channel}:${fnv1a32(`${ruleName}|${matched}|${snippet}`).toString(16)}`;
}

/**
 * Computes a stable per-floor fingerprint for a program governance hit.
 * @param {string} ruleKey
 * @param {string} matchedText
 * @param {number} [occurrenceIndex=0]
 * @returns {string}
 */
export function buildRuleHitFingerprint(ruleKey = '', matchedText = '', occurrenceIndex = 0) {
    return `hit:${fnv1a32(`${ruleKey}|${matchedText}|${occurrenceIndex}`).toString(16)}`;
}

function readNormalizedBranchEntry(msg, branchKey) {
    const raw = msg?.[floorPinsContainerKey]?.[branchKey];
    const ignored = Array.isArray(raw?.ignored)
        ? raw.ignored.filter((item) => typeof item === 'string' && item.trim() !== '')
        : [];
    const swapOffsets = {};
    if (isPlainObject(raw?.swapOffsets)) {
        for (const [k, v] of Object.entries(raw.swapOffsets)) {
            const num = Number(v);
            if (k && Number.isInteger(num) && num > 0) swapOffsets[k] = num;
        }
    }
    const manualEdits = {};
    if (isPlainObject(raw?.manualEdits)) {
        for (const [k, v] of Object.entries(raw.manualEdits)) {
            if (k && typeof v === 'string') manualEdits[k] = v;
        }
    }
    return { ignored, swapOffsets, manualEdits };
}

function writeNormalizedBranchEntry(msg, branchKey, nextEntry) {
    if (!isPlainObject(msg) || !branchKey) return false;
    const ignored = [...new Set((nextEntry.ignored || []).filter(Boolean))];
    const swapOffsets = isPlainObject(nextEntry.swapOffsets) ? nextEntry.swapOffsets : {};
    const manualEdits = isPlainObject(nextEntry.manualEdits) ? nextEntry.manualEdits : {};
    const hasSwaps = Object.keys(swapOffsets).length > 0;
    const hasManuals = Object.keys(manualEdits).length > 0;
    const isEmpty = ignored.length === 0 && !hasSwaps && !hasManuals;

    if (isEmpty) {
        if (isPlainObject(msg[floorPinsContainerKey])) {
            delete msg[floorPinsContainerKey][branchKey];
            if (Object.keys(msg[floorPinsContainerKey]).length === 0) {
                delete msg[floorPinsContainerKey];
            }
        }
        return true;
    }

    if (!isPlainObject(msg[floorPinsContainerKey])) {
        msg[floorPinsContainerKey] = {};
    }
    const stored = { ignored };
    if (hasSwaps) stored.swapOffsets = swapOffsets;
    if (hasManuals) stored.manualEdits = manualEdits;
    msg[floorPinsContainerKey][branchKey] = stored;
    return true;
}

/**
 * Returns the complete pin/override state for a floor branch.
 * @param {object} msg
 * @param {string} [branchKey]
 * @returns {{ ignored: Set<string>, swapOffsets: Record<string, number>, manualEdits: Record<string, string>, totalOverrides: number }}
 */
export function getFloorPinState(msg, branchKey = getMessageDiffBranchKey(msg)) {
    if (!isPlainObject(msg) || !branchKey) {
        return { ignored: new Set(), swapOffsets: {}, manualEdits: {}, totalOverrides: 0 };
    }
    const entry = readNormalizedBranchEntry(msg, branchKey);
    const ignoredSet = new Set(entry.ignored);
    const totalOverrides = ignoredSet.size + Object.keys(entry.swapOffsets).length + Object.keys(entry.manualEdits).length;
    return {
        ignored: ignoredSet,
        swapOffsets: entry.swapOffsets,
        manualEdits: entry.manualEdits,
        totalOverrides,
    };
}

/**
 * Returns the Set of ignored hit fingerprints for a specific message branch.
 * @param {object} msg
 * @param {string} [branchKey]
 * @returns {Set<string>}
 */
export function getFloorIgnoredFingerprints(msg, branchKey = getMessageDiffBranchKey(msg)) {
    return getFloorPinState(msg, branchKey).ignored;
}

/**
 * Adds a fingerprint to the floor branch ignore list.
 * @param {object} msg
 * @param {string} fingerprint
 * @param {string} [branchKey]
 * @returns {boolean} True if persisted state changed.
 */
export function addFloorIgnoredFingerprint(msg, fingerprint, branchKey = getMessageDiffBranchKey(msg)) {
    const key = String(fingerprint || '').trim();
    if (!isPlainObject(msg) || !branchKey || !key) return false;
    const entry = readNormalizedBranchEntry(msg, branchKey);
    if (entry.ignored.includes(key)) return false;
    entry.ignored.push(key);
    delete entry.manualEdits[key];
    return writeNormalizedBranchEntry(msg, branchKey, entry);
}

/**
 * Removes a single fingerprint from the floor branch ignore list.
 * @param {object} msg
 * @param {string} fingerprint
 * @param {string} [branchKey]
 * @returns {boolean}
 */
export function removeFloorIgnoredFingerprint(msg, fingerprint, branchKey = getMessageDiffBranchKey(msg)) {
    const key = String(fingerprint || '').trim();
    if (!isPlainObject(msg) || !branchKey || !key) return false;
    const container = msg[floorPinsContainerKey];
    if (!isPlainObject(container) || !isPlainObject(container[branchKey])) return false;
    const entry = readNormalizedBranchEntry(msg, branchKey);
    const nextIgnored = entry.ignored.filter((item) => item !== key);
    if (nextIgnored.length === entry.ignored.length) return false;
    entry.ignored = nextIgnored;
    return writeNormalizedBranchEntry(msg, branchKey, entry);
}

/**
 * Toggles single-hit pass-through (ignore) vs active filtering.
 * @param {object} msg
 * @param {string} fingerprint
 * @param {string} [branchKey]
 * @returns {boolean}
 */
export function toggleFloorIgnoredFingerprint(msg, fingerprint, branchKey = getMessageDiffBranchKey(msg)) {
    const key = String(fingerprint || '').trim();
    if (!isPlainObject(msg) || !branchKey || !key) return false;
    const ignored = getFloorIgnoredFingerprints(msg, branchKey);
    return ignored.has(key)
        ? removeFloorIgnoredFingerprint(msg, key, branchKey)
        : addFloorIgnoredFingerprint(msg, key, branchKey);
}

/**
 * Increments per-hit deterministic candidate rotation offset (`↻ 换个词`).
 * @param {object} msg
 * @param {string} fingerprint
 * @param {string} [branchKey]
 * @returns {number} New offset (>= 1), or 0 if invalid.
 */
export function incrementFloorHitSwapOffset(msg, fingerprint, branchKey = getMessageDiffBranchKey(msg)) {
    const key = String(fingerprint || '').trim();
    if (!isPlainObject(msg) || !branchKey || !key) return 0;
    const entry = readNormalizedBranchEntry(msg, branchKey);
    entry.ignored = entry.ignored.filter((item) => item !== key);
    delete entry.manualEdits[key];
    const nextOffset = ((entry.swapOffsets[key] || 0) + 1);
    entry.swapOffsets[key] = nextOffset;
    writeNormalizedBranchEntry(msg, branchKey, entry);
    return nextOffset;
}

/**
 * Sets or clears a manual custom text override (`手改`) for a specific hit on a floor branch.
 * Passing `null` or `undefined` removes the manual override. Passing `""` explicitly deletes that hit.
 * @param {object} msg
 * @param {string} fingerprint
 * @param {string|null|undefined} customText
 * @param {string} [branchKey]
 * @returns {boolean}
 */
export function setFloorHitManualEdit(msg, fingerprint, customText, branchKey = getMessageDiffBranchKey(msg)) {
    const key = String(fingerprint || '').trim();
    if (!isPlainObject(msg) || !branchKey || !key) return false;
    const entry = readNormalizedBranchEntry(msg, branchKey);
    if (customText === null || customText === undefined) {
        if (!Object.prototype.hasOwnProperty.call(entry.manualEdits, key)) return false;
        delete entry.manualEdits[key];
        return writeNormalizedBranchEntry(msg, branchKey, entry);
    }
    entry.ignored = entry.ignored.filter((item) => item !== key);
    entry.manualEdits[key] = String(customText);
    return writeNormalizedBranchEntry(msg, branchKey, entry);
}

/**
 * Clears all ignored fingerprints, swap offsets, and manual overrides for a floor branch.
 * @param {object} msg
 * @param {string} [branchKey]
 * @returns {boolean}
 */
export function clearFloorPins(msg, branchKey = getMessageDiffBranchKey(msg)) {
    const container = msg?.[floorPinsContainerKey];
    if (!isPlainObject(container) || !branchKey || !Object.prototype.hasOwnProperty.call(container, branchKey)) {
        return false;
    }
    delete container[branchKey];
    if (Object.keys(container).length === 0) delete msg[floorPinsContainerKey];
    return true;
}

/**
 * Re-indexes swipe-keyed floor pins after the host deletes a swipe at deletedIndex.
 * Mirrors deleteMessageDiffSwipe in src/diff/messageMeta.js.
 * @param {object} msg
 * @param {number} deletedIndex
 * @returns {boolean}
 */
export function deleteMessageFloorPinsSwipe(msg, deletedIndex) {
    const container = msg?.[floorPinsContainerKey];
    if (!isPlainObject(container) || !Number.isInteger(deletedIndex) || deletedIndex < 0) {
        return false;
    }
    const keys = Object.keys(container)
        .filter((key) => /^swipe:\d+$/.test(key))
        .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
    let changed = false;
    for (const key of keys) {
        const idx = Number(key.slice(6));
        if (idx < deletedIndex) continue;
        const entry = container[key];
        delete container[key];
        if (idx > deletedIndex) {
            container[`swipe:${idx - 1}`] = entry;
        }
        changed = true;
    }
    if (Object.keys(container).length === 0) delete msg[floorPinsContainerKey];
    return changed;
}
