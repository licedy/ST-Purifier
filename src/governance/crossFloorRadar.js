// Cross-floor repeat radar & prompt-channel anti-contagion repeat masker.
// Detects repeated opening clauses, closing clauses, and recurring narration motifs across recent assistant floors,
// strictly inside two-level editable scope and skipping quoted dialogue.
import { resolveTwoLevelScopePlan } from '../scope/slicer.js';
import { collectDialogueRanges } from './dialogue.js';
import { fnv1a32 } from './hash.js';

export const DEFAULT_CROSS_FLOOR_WINDOW = 4;
export const DEFAULT_CROSS_FLOOR_CONFIG = Object.freeze({
    windowSize: 4,
    detectOpening: true,
    detectClosing: true,
    detectMotifs: true,
    minMotifLen: 4,
    maxMotifs: 6,
    showInFloorBadge: true,
    promptMaskEnabled: true,
    includeInAiRewrite: true,
});
const MIN_BOUNDARY_NORM_LEN = 6;
const BOUNDARY_JACCARD_THRESHOLD = 0.55;
const MIN_MOTIF_CLAUSE_LEN = 4;
const MAX_MOTIF_CLAUSE_LEN = 14;
const MIN_REMAINING_PROSE_AFTER_MASK = 20;

const CJK_CORE_REGEX = /[\u4e00-\u9fffA-Za-z0-9]/gu;
const CLAUSE_SPLIT_REGEX = /[。！？!?\n；;，,]+/u;
const SUB_CLAUSE_SPLIT_REGEX = /[，,、：:。！？!?\n；;（）()\[\]【】—…\s]+/u;

function clampInt(value, min, max, fallback) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
}

export function resolveCrossFloorConfig(settings = {}) {
    const raw = settings?.crossFloorConfig && typeof settings.crossFloorConfig === 'object'
        ? settings.crossFloorConfig
        : {};
    return {
        windowSize: clampInt(raw.windowSize, 2, 10, DEFAULT_CROSS_FLOOR_CONFIG.windowSize),
        detectOpening: raw.detectOpening !== false,
        detectClosing: raw.detectClosing !== false,
        detectMotifs: raw.detectMotifs !== false,
        minMotifLen: clampInt(raw.minMotifLen, 4, 10, DEFAULT_CROSS_FLOOR_CONFIG.minMotifLen),
        maxMotifs: clampInt(raw.maxMotifs, 1, 12, DEFAULT_CROSS_FLOOR_CONFIG.maxMotifs),
        showInFloorBadge: raw.showInFloorBadge !== false,
        promptMaskEnabled: raw.promptMaskEnabled !== false,
        includeInAiRewrite: raw.includeInAiRewrite !== false,
    };
}

function isAssistantRecord(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.is_user === true || entry.is_system === true) return false;
    if (typeof entry.role === 'string') {
        const role = entry.role.toLowerCase();
        return role === 'assistant' || role === 'model';
    }
    return true;
}

function getRecordText(entry) {
    if (!entry || typeof entry !== 'object') return '';
    if (typeof entry.mes === 'string') return entry.mes;
    if (typeof entry.content === 'string') return entry.content;
    if (Array.isArray(entry.content)) {
        return entry.content
            .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('\n');
    }
    return '';
}

const CROSS_FLOOR_PROSE_CACHE = new Map();
const MAX_CROSS_FLOOR_PROSE_CACHE = 64;

function buildCrossFloorScopeCacheSig(settings = {}, options = {}) {
    const useZh = options.useZhVariantCompat === true ? 1 : 0;
    const zhTw = useZh && options.zhVariantOptions?.tw !== false ? 1 : 0;
    const zhHk = useZh && options.zhVariantOptions?.hk !== false ? 1 : 0;
    const targetTags = Array.isArray(settings?.targetScopeTags)
        ? settings.targetScopeTags.map((t) => (typeof t === 'string' ? t : `${t?.tagName || t?.startTag || ''}:${t?.enabled !== false ? 1 : 0}`)).join(',')
        : '';
    const scopeTags = Array.isArray(settings?.scopeTags)
        ? settings.scopeTags.map((t) => `${t?.tagName || t?.startTag || ''}:${t?.enabled !== false ? 1 : 0}`).join(',')
        : '';
    const dismissed = Array.isArray(settings?.scopeTagBuiltinDismissed)
        ? settings.scopeTagBuiltinDismissed.join(',')
        : '';
    const excludes = Array.isArray(settings?.scopeExcludePatterns)
        ? settings.scopeExcludePatterns.map((p) => `${p?.pattern || ''}:${p?.enabled !== false ? 1 : 0}`).join(',')
        : '';
    const raw = `${useZh}:${zhTw}:${zhHk}|${settings?.scopeTagMode || 'protect'}|${settings?.twoLevelScopeMigrated === true ? 1 : 0}|${targetTags}|${scopeTags}|${dismissed}|${excludes}`;
    return fnv1a32(raw).toString(36);
}

function stripDialogueRanges(prose = '') {
    const source = String(prose ?? '');
    if (!source) return '';
    const dialogueRanges = collectDialogueRanges(source);
    if (dialogueRanges.length === 0) return source;
    let out = '';
    let cursor = 0;
    for (const range of dialogueRanges) {
        if (range.start > cursor) out += source.slice(cursor, range.start);
        out += '\n';
        cursor = Math.max(cursor, range.end);
    }
    if (cursor < source.length) out += source.slice(cursor);
    return out;
}

function getCachedFloorAnalysis(text, settings = {}, options = {}, precomputedScopeSig = '') {
    const source = String(text ?? '');
    if (!source) {
        return { prose: '', narration: '', opening: null, closing: null, motifsByMinLen: null };
    }
    const scopeSig = precomputedScopeSig || buildCrossFloorScopeCacheSig(settings, options);
    const cacheKey = `${scopeSig}::${source}`;
    if (CROSS_FLOOR_PROSE_CACHE.has(cacheKey)) {
        const hit = CROSS_FLOOR_PROSE_CACHE.get(cacheKey);
        CROSS_FLOOR_PROSE_CACHE.delete(cacheKey);
        CROSS_FLOOR_PROSE_CACHE.set(cacheKey, hit);
        return hit;
    }

    const plan = resolveTwoLevelScopePlan(source, settings, {
        allowUnclosedTarget: false,
        allowUnclosedProtected: false,
        useZhVariantCompat: options.useZhVariantCompat === true,
        zhVariantOptions: options.zhVariantOptions,
    });
    const prose = plan.editableRanges.length > 0
        ? plan.editableRanges.map((range) => source.slice(range.start, range.end)).join('\n')
        : '';
    const narration = prose ? stripDialogueRanges(prose) : '';
    const entry = {
        prose,
        narration,
        opening: undefined,
        closing: undefined,
        motifsByMinLen: new Map(),
    };

    if (CROSS_FLOOR_PROSE_CACHE.size >= MAX_CROSS_FLOOR_PROSE_CACHE) {
        const oldestKey = CROSS_FLOOR_PROSE_CACHE.keys().next().value;
        CROSS_FLOOR_PROSE_CACHE.delete(oldestKey);
    }
    CROSS_FLOOR_PROSE_CACHE.set(cacheKey, entry);
    return entry;
}

export function extractEditableProse(text, settings = {}, options = {}) {
    return getCachedFloorAnalysis(text, settings, options).prose;
}

function normalizeComparisonText(text = '') {
    const matches = String(text ?? '').match(CJK_CORE_REGEX);
    return matches ? matches.join('').toLowerCase() : '';
}

function computeBigramJaccard(left = '', right = '') {
    if (left.length < 2 || right.length < 2) return 0;
    const setA = new Set();
    for (let i = 0; i < left.length - 1; i++) {
        setA.add(left.slice(i, i + 2));
    }
    const setB = new Set();
    for (let i = 0; i < right.length - 1; i++) {
        setB.add(right.slice(i, i + 2));
    }
    let intersection = 0;
    for (const gram of setA) {
        if (setB.has(gram)) intersection += 1;
    }
    const union = setA.size + setB.size - intersection;
    return union > 0 ? intersection / union : 0;
}

function extractBoundaryClauseFromNarration(narration = '', side = 'start') {
    if (!narration) return null;
    const clauses = narration
        .split(CLAUSE_SPLIT_REGEX)
        .map((part) => part.trim())
        .filter((part) => normalizeComparisonText(part).length >= MIN_BOUNDARY_NORM_LEN);
    if (clauses.length === 0) return null;
    const raw = side === 'end' ? clauses[clauses.length - 1] : clauses[0];
    const norm = normalizeComparisonText(raw);
    const display = raw.length > 28
        ? (side === 'end' ? `…${raw.slice(-26)}` : `${raw.slice(0, 26)}…`)
        : raw;
    return { raw, norm, display };
}

function getFloorOpeningClause(record) {
    if (record.opening === undefined) {
        record.opening = extractBoundaryClauseFromNarration(record.narration, 'start');
    }
    return record.opening;
}

function getFloorClosingClause(record) {
    if (record.closing === undefined) {
        record.closing = extractBoundaryClauseFromNarration(record.narration, 'end');
    }
    return record.closing;
}

function isBoundaryClauseSimilar(left, right, side = 'start') {
    if (!left || !right) return false;
    if (left.norm.length < MIN_BOUNDARY_NORM_LEN || right.norm.length < MIN_BOUNDARY_NORM_LEN) {
        return false;
    }
    const sampleA = side === 'end' ? left.norm.slice(-20) : left.norm.slice(0, 20);
    const sampleB = side === 'end' ? right.norm.slice(-20) : right.norm.slice(0, 20);
    const anchorLen = Math.min(8, sampleA.length, sampleB.length);
    if (anchorLen >= MIN_BOUNDARY_NORM_LEN) {
        const anchorA = side === 'end' ? sampleA.slice(-anchorLen) : sampleA.slice(0, anchorLen);
        const anchorB = side === 'end' ? sampleB.slice(-anchorLen) : sampleB.slice(0, anchorLen);
        if (anchorA === anchorB) return true;
    }
    return computeBigramJaccard(sampleA, sampleB) >= BOUNDARY_JACCARD_THRESHOLD;
}

function extractNarrationMotifCandidatesFromNarration(narration = '', minMotifLen = MIN_MOTIF_CLAUSE_LEN) {
    const minLen = Math.max(MIN_MOTIF_CLAUSE_LEN, Math.min(MAX_MOTIF_CLAUSE_LEN, Number(minMotifLen) || MIN_MOTIF_CLAUSE_LEN));
    const pieces = String(narration ?? '')
        .split(SUB_CLAUSE_SPLIT_REGEX)
        .map((part) => part.trim())
        .filter(Boolean);
    const candidates = new Set();

    for (const piece of pieces) {
        const cjkOnly = piece.replace(/[^\u4e00-\u9fff]/gu, '');
        if (cjkOnly.length < minLen) continue;
        if (cjkOnly.length <= MAX_MOTIF_CLAUSE_LEN && piece.length <= MAX_MOTIF_CLAUSE_LEN + 2) {
            candidates.add(cjkOnly);
        }
        // Extract contiguous CJK phrases up to MAX_MOTIF_CLAUSE_LEN so 9~14 char repeated phrases stay intact instead of splitting into shifted 8-char fragments.
        if (cjkOnly.length > MAX_MOTIF_CLAUSE_LEN) {
            const subMin = Math.max(5, minLen);
            const cjkRuns = piece.match(/[\u4e00-\u9fff]{5,}/gu) || [];
            for (const run of cjkRuns) {
                for (let len = Math.min(MAX_MOTIF_CLAUSE_LEN, run.length); len >= subMin; len -= 1) {
                    for (let i = 0; i <= run.length - len; i++) {
                        candidates.add(run.slice(i, i + len));
                    }
                }
            }
        }
    }
    return [...candidates];
}

function getFloorMotifCandidates(record, minMotifLen = MIN_MOTIF_CLAUSE_LEN) {
    const minLen = Math.max(MIN_MOTIF_CLAUSE_LEN, Math.min(MAX_MOTIF_CLAUSE_LEN, Number(minMotifLen) || MIN_MOTIF_CLAUSE_LEN));
    if (record.motifsByMinLen?.has(minLen)) {
        return record.motifsByMinLen.get(minLen);
    }
    const list = extractNarrationMotifCandidatesFromNarration(record.narration, minLen);
    record.motifsByMinLen?.set(minLen, list);
    return list;
}

/**
 * Scans the target assistant message against recent assistant floors for cross-floor repetition:
 * 1) Opening clause repeat
 * 2) Closing clause repeat
 * 3) Recurring narration motif / cliché across floors
 * @param {Array<object>} chatMessages
 * @param {number} targetIndex
 * @param {object} [settings={}]
 * @param {{ windowSize?: number, maxMotifs?: number, ignoredFingerprints?: Set<string>|string[], useZhVariantCompat?: boolean, zhVariantOptions?: object }} [options={}]
 */
export function scanCrossFloorRepeats(chatMessages = [], targetIndex, settings = {}, options = {}) {
    const empty = {
        totalHits: 0,
        openingRepeats: 0,
        closingRepeats: 0,
        motifRepeats: 0,
        items: [],
    };
    if (!Array.isArray(chatMessages) || !Number.isInteger(targetIndex)) return empty;
    if (targetIndex < 0 || targetIndex >= chatMessages.length) return empty;
    const targetMsg = chatMessages[targetIndex];
    if (!isAssistantRecord(targetMsg)) return empty;

    const scopeSig = buildCrossFloorScopeCacheSig(settings, options);
    const targetRecord = getCachedFloorAnalysis(getRecordText(targetMsg), settings, options, scopeSig);
    if (!targetRecord.prose.trim()) return empty;

    const cfg = resolveCrossFloorConfig(settings);
    const windowSize = Number.isInteger(options.windowSize) && options.windowSize > 0
        ? options.windowSize
        : cfg.windowSize;
    const maxMotifs = Number.isInteger(options.maxMotifs) && options.maxMotifs > 0
        ? options.maxMotifs
        : cfg.maxMotifs;
    const minMotifLen = Number.isInteger(options.minMotifLen) && options.minMotifLen >= 4
        ? options.minMotifLen
        : cfg.minMotifLen;
    const ignored = options.ignoredFingerprints instanceof Set
        ? options.ignoredFingerprints
        : new Set(Array.isArray(options.ignoredFingerprints) ? options.ignoredFingerprints : []);

    const recentFloors = [];
    for (let idx = targetIndex - 1; idx >= 0 && recentFloors.length < windowSize; idx--) {
        const candidate = chatMessages[idx];
        if (!isAssistantRecord(candidate)) continue;
        const floorRecord = getCachedFloorAnalysis(getRecordText(candidate), settings, options, scopeSig);
        if (!floorRecord.prose.trim()) continue;
        recentFloors.push({
            floorIndex: idx,
            prose: floorRecord.prose,
            narration: floorRecord.narration,
            opening: cfg.detectOpening ? getFloorOpeningClause(floorRecord) : null,
            closing: cfg.detectClosing ? getFloorClosingClause(floorRecord) : null,
        });
    }
    if (recentFloors.length === 0) return empty;

    const items = [];
    const curOpening = cfg.detectOpening ? getFloorOpeningClause(targetRecord) : null;
    const curClosing = cfg.detectClosing ? getFloorClosingClause(targetRecord) : null;
    const boundaryCoveredNorms = [];

    if (cfg.detectOpening && curOpening) {
        const matchedFloors = recentFloors
            .filter((floor) => isBoundaryClauseSimilar(curOpening, floor.opening, 'start'))
            .map((floor) => floor.floorIndex);
        if (matchedFloors.length > 0) {
            const fingerprint = `cross:open:${fnv1a32(curOpening.norm.slice(0, 16)).toString(16)}`;
            boundaryCoveredNorms.push(curOpening.norm);
            if (!ignored.has(fingerprint)) {
                items.push({
                    kind: 'opening-repeat',
                    label: '跨层起手复读',
                    fingerprint,
                    matchedText: curOpening.display,
                    rawPhrase: curOpening.raw,
                    sourceFloorIndex: matchedFloors[0],
                    sourceFloorIndices: matchedFloors,
                    snippet: `与 #${matchedFloors[0]} 楼开头高度相似：【${curOpening.display}】`,
                });
            }
        }
    }

    if (cfg.detectClosing && curClosing && (!curOpening || curClosing.norm !== curOpening.norm)) {
        const matchedFloors = recentFloors
            .filter((floor) => isBoundaryClauseSimilar(curClosing, floor.closing, 'end'))
            .map((floor) => floor.floorIndex);
        if (matchedFloors.length > 0) {
            const fingerprint = `cross:close:${fnv1a32(curClosing.norm.slice(-16)).toString(16)}`;
            boundaryCoveredNorms.push(curClosing.norm);
            if (!ignored.has(fingerprint)) {
                items.push({
                    kind: 'closing-repeat',
                    label: '跨层收尾复读',
                    fingerprint,
                    matchedText: curClosing.display,
                    rawPhrase: curClosing.raw,
                    sourceFloorIndex: matchedFloors[0],
                    sourceFloorIndices: matchedFloors,
                    snippet: `与 #${matchedFloors[0]} 楼结尾高度相似：【${curClosing.display}】`,
                });
            }
        }
    }

    // Recurring narration motif detection across recent floors
    if (cfg.detectMotifs) {
        const targetCandidates = getFloorMotifCandidates(targetRecord, minMotifLen);
        const matchedMotifs = [];
        for (const phrase of targetCandidates) {
            if (boundaryCoveredNorms.some((norm) => norm.includes(phrase))) continue;
            const floorIndices = [];
            for (const floor of recentFloors) {
                if (floor.narration.includes(phrase)) {
                    floorIndices.push(floor.floorIndex);
                }
            }
            // 4-char motifs require >= 2 previous floors to avoid coincidental common idioms;
            // >= 5-char motifs trigger on >= 1 previous floor.
            const requiredPrevFloors = phrase.length >= 5 ? 1 : 2;
            if (floorIndices.length >= requiredPrevFloors) {
                matchedMotifs.push({ phrase, floorIndices });
            }
        }

        // Prefer longer motifs first and suppress substrings or heavily-overlapping shifted n-grams of already-selected motifs.
        matchedMotifs.sort((a, b) => b.phrase.length - a.phrase.length || b.floorIndices.length - a.floorIndices.length);
        const chosenMotifs = [];
        for (const candidate of matchedMotifs) {
            if (chosenMotifs.length >= maxMotifs) break;
            const overlapsPicked = chosenMotifs.some((picked) => (
                picked.phrase.includes(candidate.phrase)
                || candidate.phrase.includes(picked.phrase)
                || computeBigramJaccard(picked.phrase, candidate.phrase) >= 0.45
            ));
            if (overlapsPicked) continue;
            const fingerprint = `cross:motif:${fnv1a32(candidate.phrase).toString(16)}`;
            if (ignored.has(fingerprint)) continue;
            chosenMotifs.push(candidate);
            items.push({
                kind: 'motif-repeat',
                label: '跨层高频套路',
                fingerprint,
                matchedText: candidate.phrase,
                rawPhrase: candidate.phrase,
                sourceFloorIndex: candidate.floorIndices[0],
                sourceFloorIndices: candidate.floorIndices,
                snippet: `近 ${windowSize} 层助手回复重复出现（见 #${candidate.floorIndices[0]} 楼）：【${candidate.phrase}】`,
            });
        }
    }

    const openingRepeats = items.filter((item) => item.kind === 'opening-repeat').length;
    const closingRepeats = items.filter((item) => item.kind === 'closing-repeat').length;
    const motifRepeats = items.filter((item) => item.kind === 'motif-repeat').length;
    return {
        totalHits: items.length,
        openingRepeats,
        closingRepeats,
        motifRepeats,
        items,
    };
}

function escapeLiteral(value = '') {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function removeClauseInEditableScope(text, rawClause, side, settings, options = {}) {
    const source = String(text ?? '');
    if (!source || !rawClause) return source;
    const plan = resolveTwoLevelScopePlan(source, settings, {
        allowUnclosedTarget: false,
        allowUnclosedProtected: false,
        useZhVariantCompat: options.useZhVariantCompat === true,
        zhVariantOptions: options.zhVariantOptions,
    });
    if (!plan.editableRanges.length) return source;

    const totalEditableLen = plan.editableRanges.reduce((sum, r) => sum + (r.end - r.start), 0);
    if (totalEditableLen - rawClause.length < MIN_REMAINING_PROSE_AFTER_MASK) {
        return source;
    }

    const targetRanges = side === 'end'
        ? [...plan.editableRanges].reverse()
        : plan.editableRanges;
    const clausePattern = new RegExp(`${escapeLiteral(rawClause)}[。！？!?；;，,\\s]*`, 'u');

    for (const range of targetRanges) {
        const slice = source.slice(range.start, range.end);
        const match = clausePattern.exec(slice);
        if (!match) continue;
        const absStart = range.start + match.index;
        const absEnd = absStart + match[0].length;
        return source.slice(0, absStart) + source.slice(absEnd);
    }
    return source;
}

/**
 * Deterministically trims repeated opening/closing boilerplate clauses from EARLIER duplicate assistant
 * messages inside the outgoing OpenAI prompt array (in-memory only, never mutating saved chat history).
 * Preserves the newest assistant message intact for continuity and keeps prefix cache deterministic.
 * @param {Array<object>} messages
 * @param {object} [settings={}]
 * @param {{ windowSize?: number, useZhVariantCompat?: boolean, zhVariantOptions?: object }} [options={}]
 * @returns {{ modifiedCount: number, maskedClausesCount: number }}
 */
export function maskCrossFloorRepeatsForPrompt(messages = [], settings = {}, options = {}) {
    if (!Array.isArray(messages) || messages.length < 2) {
        return { modifiedCount: 0, maskedClausesCount: 0 };
    }
    const cfg = resolveCrossFloorConfig(settings);
    if (settings?.crossFloorRadarEnabled === false || !cfg.promptMaskEnabled) {
        return { modifiedCount: 0, maskedClausesCount: 0 };
    }

    const assistantEntries = [];
    for (let i = 0; i < messages.length; i++) {
        const entry = messages[i];
        if (!isAssistantRecord(entry)) continue;
        if (typeof entry.content !== 'string' || !entry.content) continue;
        assistantEntries.push({ index: i, entry });
    }
    if (assistantEntries.length < 2) {
        return { modifiedCount: 0, maskedClausesCount: 0 };
    }

    const windowSize = Number.isInteger(options.windowSize) && options.windowSize > 0
        ? options.windowSize
        : cfg.windowSize;
    const recent = assistantEntries.slice(-Math.min(assistantEntries.length, windowSize + 2));

    const scopeSig = buildCrossFloorScopeCacheSig(settings, options);
    const analyzed = recent.map((item) => {
        const floorRecord = getCachedFloorAnalysis(item.entry.content, settings, options, scopeSig);
        return {
            ...item,
            opening: cfg.detectOpening ? getFloorOpeningClause(floorRecord) : null,
            closing: cfg.detectClosing ? getFloorClosingClause(floorRecord) : null,
        };
    });

    let modifiedCount = 0;
    let maskedClausesCount = 0;

    // Only mask earlier duplicate floors (never the newest assistant message at analyzed.length - 1).
    for (let i = 0; i < analyzed.length - 1; i++) {
        const current = analyzed[i];
        let nextContent = current.entry.content;
        let floorChanged = false;

        if (cfg.detectOpening && current.opening) {
            const duplicatedLater = analyzed
                .slice(i + 1)
                .some((later) => isBoundaryClauseSimilar(current.opening, later.opening, 'start'));
            if (duplicatedLater) {
                const trimmed = removeClauseInEditableScope(nextContent, current.opening.raw, 'start', settings, options);
                if (trimmed !== nextContent) {
                    nextContent = trimmed;
                    floorChanged = true;
                    maskedClausesCount += 1;
                }
            }
        }

        if (cfg.detectClosing && current.closing && (!current.opening || current.closing.norm !== current.opening.norm)) {
            const duplicatedLater = analyzed
                .slice(i + 1)
                .some((later) => isBoundaryClauseSimilar(current.closing, later.closing, 'end'));
            if (duplicatedLater) {
                const trimmed = removeClauseInEditableScope(nextContent, current.closing.raw, 'end', settings, options);
                if (trimmed !== nextContent) {
                    nextContent = trimmed;
                    floorChanged = true;
                    maskedClausesCount += 1;
                }
            }
        }

        if (floorChanged) {
            current.entry.content = nextContent;
            modifiedCount += 1;
        }
    }

    return { modifiedCount, maskedClausesCount };
}
