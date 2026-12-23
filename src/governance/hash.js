// Deterministic FNV-1a hashing and pool rotation primitives for idempotent text governance.

/**
 * 32-bit FNV-1a hash returning an unsigned 32-bit integer.
 * Pure JS, zero dependencies, stable across desktop and mobile WebViews.
 * @param {string} input
 * @returns {number}
 */
export function fnv1a32(input = '') {
    const text = String(input ?? '');
    let hash = 2166136261;
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

/**
 * Compact hex fingerprint for a text block (length + FNV-1a32).
 * @param {string} text
 * @returns {string}
 */
export function computeTextFingerprint(text = '') {
    const source = String(text ?? '');
    return `${source.length.toString(36)}-${fnv1a32(source).toString(16).padStart(8, '0')}`;
}

/**
 * Deterministically picks a replacement candidate from a pool based on seedKey + occurrenceIndex.
 * Repeated occurrences within the same message rotate sequentially across the pool to prevent
 * turning one cliché into a single repeated replacement word while remaining cache-friendly.
 * @param {string[]} pool
 * @param {string} seedKey
 * @param {number} [occurrenceIndex=0]
 * @returns {string}
 */
export function pickDeterministicFromPool(pool, seedKey = '', occurrenceIndex = 0) {
    if (!Array.isArray(pool) || pool.length === 0) return '';
    if (pool.length === 1) return String(pool[0] ?? '');
    const step = Number.isInteger(occurrenceIndex) && occurrenceIndex > 0 ? occurrenceIndex : 0;
    const index = (fnv1a32(String(seedKey || '')) % pool.length + step) % pool.length;
    return String(pool[index] ?? '');
}
