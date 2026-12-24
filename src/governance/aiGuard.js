// Secondary AI rewrite anti-hallucination & anti-re-oiling guard.
// Validates each AI replacement candidate before writeback:
// 1) Rejects unreasonable length explosions or accidental full-sentence deletions.
// 2) Sanitizes unprompted new em-dashes (`——`) injected by the rewrite model.
// 3) Rejects rewrites that newly introduce high-frequency AI clichés not present in the original text.

export const DEFAULT_AI_OIL_PATTERNS = Object.freeze([
    '微不可察',
    '不由自主地',
    '不由自主',
    '空气仿佛凝固',
    '时间仿佛静止',
    '唇角的弧度',
    '嘴角的弧度',
    '喉结滚动',
    '喉结微动',
    '指节发白',
    '理智的弦',
    '眼底闪过',
    '眸色深沉',
    '一丝不易察觉',
    '一抹意味深长',
]);

function countOccurrences(text, needle) {
    if (!text || !needle) return 0;
    let count = 0;
    let pos = 0;
    while ((pos = text.indexOf(needle, pos)) !== -1) {
        count += 1;
        pos += needle.length;
    }
    return count;
}

function sanitizeExcessNewEmDashes(originalSlice, rewrittenText) {
    const origDashes = countOccurrences(originalSlice, '——');
    const nextDashes = countOccurrences(rewrittenText, '——');
    if (nextDashes <= origDashes) {
        return { text: rewrittenText, sanitized: false };
    }
    let kept = 0;
    const cleaned = rewrittenText.replace(/——+/gu, (match) => {
        if (kept < origDashes) {
            kept += 1;
            return '——';
        }
        return '，';
    });
    return { text: cleaned, sanitized: cleaned !== rewrittenText };
}

function findNewlyIntroducedOilClichés(originalSlice, rewrittenText, patterns = DEFAULT_AI_OIL_PATTERNS) {
    const newlyIntroduced = [];
    for (const phrase of patterns) {
        if (!phrase) continue;
        if (rewrittenText.includes(phrase) && !originalSlice.includes(phrase)) {
            newlyIntroduced.push(phrase);
        }
    }
    return newlyIntroduced;
}

export const DEFAULT_AI_GUARD_CONFIG = Object.freeze({
    checkLength: true,
    checkEmpty: true,
    checkOilPatterns: true,
    sanitizeEmDash: true,
});

export function resolveAiGuardConfig(settings = {}) {
    const raw = settings?.aiGuardConfig && typeof settings.aiGuardConfig === 'object'
        ? settings.aiGuardConfig
        : {};
    const customList = Array.isArray(settings?.aiGuardOilPatterns)
        ? settings.aiGuardOilPatterns.map((item) => String(item ?? '').trim()).filter(Boolean)
        : null;
    return {
        checkLength: raw.checkLength !== false,
        checkEmpty: raw.checkEmpty !== false,
        checkOilPatterns: raw.checkOilPatterns !== false,
        sanitizeEmDash: raw.sanitizeEmDash !== false,
        oilPatterns: customList !== null ? customList : [...DEFAULT_AI_OIL_PATTERNS],
    };
}

/**
 * Validates and guards AI rewrite replacements before writeback.
 * Rejected candidates safely fall back to the original slice with an `ai-guard-*` strategy tag.
 * @param {string} originalText
 * @param {Array<{ start: number, end: number, rewritten: string, strategy?: string }>} [replacements=[]]
 * @param {object} [settings={}]
 * @returns {{ replacements: Array<object>, rejectedCount: number, sanitizedCount: number, details: Array<object> }}
 */
export function validateAndGuardAiReplacements(originalText, replacements = [], settings = {}) {
    const source = String(originalText ?? '');
    const list = Array.isArray(replacements) ? replacements : [];
    if (settings?.aiRewriteGuardEnabled === false || list.length === 0) {
        return {
            replacements: list.map((item) => ({ ...item })),
            rejectedCount: 0,
            sanitizedCount: 0,
            details: [],
        };
    }

    const cfg = resolveAiGuardConfig(settings);
    const oilPatterns = cfg.oilPatterns;

    let rejectedCount = 0;
    let sanitizedCount = 0;
    const details = [];
    const guarded = [];

    for (const item of list) {
        const origSlice = source.slice(item.start, item.end);
        let nextText = String(item.rewritten ?? '');

        if (item.strategy === 'boundary-dialogue-rejected' || nextText === origSlice) {
            guarded.push({ ...item });
            continue;
        }

        // Check 1: Length explosion guard
        const maxAllowedLen = Math.max(Math.round(origSlice.length * 2.2) + 24, 120);
        if (cfg.checkLength && origSlice.length >= 6 && nextText.length > maxAllowedLen) {
            rejectedCount += 1;
            details.push({
                start: item.start,
                end: item.end,
                reason: 'length-explosion',
                origLen: origSlice.length,
                nextLen: nextText.length,
            });
            guarded.push({
                ...item,
                rewritten: origSlice,
                strategy: 'ai-guard-length-rejected',
            });
            continue;
        }

        // Check 2: Accidental total deletion of a full sentence
        if (cfg.checkEmpty && origSlice.length >= 24 && nextText.trim().length === 0) {
            rejectedCount += 1;
            details.push({
                start: item.start,
                end: item.end,
                reason: 'empty-collapse',
                origLen: origSlice.length,
            });
            guarded.push({
                ...item,
                rewritten: origSlice,
                strategy: 'ai-guard-empty-rejected',
            });
            continue;
        }

        // Check 3: Anti-re-oiling guard (newly introduced AI clichés not in original text)
        const newlyIntroducedOil = cfg.checkOilPatterns && oilPatterns.length > 0
            ? findNewlyIntroducedOilClichés(origSlice, nextText, oilPatterns)
            : [];
        if (newlyIntroducedOil.length > 0) {
            rejectedCount += 1;
            details.push({
                start: item.start,
                end: item.end,
                reason: 're-oiling',
                cliches: newlyIntroducedOil,
            });
            guarded.push({
                ...item,
                rewritten: origSlice,
                strategy: 'ai-guard-oil-rejected',
            });
            continue;
        }

        // Check 4: Unprompted new em-dash sanitizer
        if (cfg.sanitizeEmDash) {
            const dashPass = sanitizeExcessNewEmDashes(origSlice, nextText);
            if (dashPass.sanitized) {
                nextText = dashPass.text;
                sanitizedCount += 1;
                details.push({
                    start: item.start,
                    end: item.end,
                    reason: 'emdash-sanitized',
                });
            }
        }

        guarded.push({
            ...item,
            rewritten: nextText,
        });
    }

    return {
        replacements: guarded,
        rejectedCount,
        sanitizedCount,
        details,
    };
}
