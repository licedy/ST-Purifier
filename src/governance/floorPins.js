// Branch-safe per-floor pin/ignore store for radar and cross-floor governance hits.
// Persists compact fingerprint lists on msg.__blai_floor_pins[branchKey] alongside diff branch metadata.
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
 * Returns the Set of ignored hit fingerprints for a specific message branch.
 * @param {object} msg
 * @param {string} [branchKey]
 * @returns {Set<string>}
 */
export function getFloorIgnoredFingerprints(msg, branchKey = getMessageDiffBranchKey(msg)) {
    if (!isPlainObject(msg) || !branchKey) return new Set();
    const entry = msg[floorPinsContainerKey]?.[branchKey];
    const ignored = Array.isArray(entry?.ignored) ? entry.ignored : [];
    return new Set(ignored.filter((item) => typeof item === 'string' && item.trim() !== ''));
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
    if (!isPlainObject(msg[floorPinsContainerKey])) msg[floorPinsContainerKey] = {};
    const current = isPlainObject(msg[floorPinsContainerKey][branchKey])
        ? msg[floorPinsContainerKey][branchKey]
        : { ignored: [] };
    const ignored = Array.isArray(current.ignored) ? [...current.ignored] : [];
    if (ignored.includes(key)) return false;
    ignored.push(key);
    msg[floorPinsContainerKey][branchKey] = { ignored };
    return true;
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
    const container = msg?.[floorPinsContainerKey];
    if (!isPlainObject(container) || !branchKey || !key) return false;
    const entry = container[branchKey];
    if (!isPlainObject(entry) || !Array.isArray(entry.ignored)) return false;
    const next = entry.ignored.filter((item) => item !== key);
    if (next.length === entry.ignored.length) return false;
    if (next.length === 0) {
        delete container[branchKey];
        if (Object.keys(container).length === 0) delete msg[floorPinsContainerKey];
    } else {
        container[branchKey] = { ignored: next };
    }
    return true;
}

/**
 * Clears all ignored fingerprints for a floor branch.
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
