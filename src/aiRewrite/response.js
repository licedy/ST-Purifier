import { applyLocalEdits } from './localEdits.js';
import { recordAiRewriteDebug } from './debug.js';

export class AiRewriteResponseFormatError extends Error {
    constructor(message, cause = null, diagnostic = null) {
        super(message);
        this.name = 'AiRewriteResponseFormatError';
        if (cause) this.cause = cause;
        if (diagnostic) this.diagnostic = diagnostic;
    }
}

export function isAiRewriteResponseFormatError(error) {
    return error instanceof AiRewriteResponseFormatError
        || error?.name === 'AiRewriteResponseFormatError';
}

export function parseAiRewriteResponseObject(rawText) {
    const candidate = String(rawText || '').trim();
    if (!/^\{[\s\S]*\}$/.test(candidate)) {
        throw new AiRewriteResponseFormatError('API 返回不是单个 JSON 对象', null, {
            reason: 'not-json-object',
            rawLength: String(rawText || '').length,
            preview: String(rawText || '').slice(0, 300),
        });
    }

    let parsed;
    try {
        parsed = JSON.parse(candidate);
    } catch (error) {
        throw new AiRewriteResponseFormatError('API 返回的 JSON 无法解析', error, {
            reason: 'json-parse-error',
            error: error?.message || String(error),
            rawLength: String(rawText || '').length,
            preview: String(rawText || '').slice(0, 300),
        });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AiRewriteResponseFormatError('API 返回不是 id 到改写文本的 JSON 对象', null, {
            reason: 'invalid-rewrite-map',
        });
    }
    return parsed;
}

export function validateAiRewriteTargetValue(id, rawValue) {
    if (typeof rawValue !== 'string') {
        throw new AiRewriteResponseFormatError(`API 返回 ${id} 的改写结果不是字符串`);
    }
    return rawValue;
}

export function validateAiRewriteEntries(returnedEntries, itemById) {
    if (returnedEntries.length !== itemById.size) {
        throw new AiRewriteResponseFormatError(
            `API 返回改写数量不一致：需要 ${itemById.size} 项，实际 ${returnedEntries.length} 项`,
            null,
            {
                reason: 'rewrite-count-mismatch',
                expectedCount: itemById.size,
                returnedCount: returnedEntries.length,
            },
        );
    }

    const accepted = new Map();
    for (const [rawId, rawValue] of returnedEntries) {
        const id = String(rawId || '');
        if (!itemById.has(id)) throw new AiRewriteResponseFormatError(`API 返回未知改写 id：${id || '(空)'}`);
        try {
            // Preserve the original preset protocol; accept the experimental format only
            // as a validated compatibility input, never require it from existing presets.
            accepted.set(id, typeof rawValue === 'string'
                ? validateAiRewriteTargetValue(id, rawValue)
                : applyLocalEdits(itemById.get(id).text, rawValue));
        } catch (error) {
            throw new AiRewriteResponseFormatError(`API 返回 ${id} 的局部修改无效：${error.message}`, error);
        }
    }
    return accepted;
}

export function validateAiRewriteResponse(rawText, itemById) {
    const parsed = parseAiRewriteResponseObject(rawText);
    return validateAiRewriteEntries(Object.entries(parsed), itemById);
}

export function parseAiResponse(rawText, itemById) {
    try {
        const accepted = validateAiRewriteResponse(rawText, itemById);
        recordAiRewriteDebug('parse-result', {
            returnedCount: itemById.size,
            acceptedCount: accepted.size,
            rejectedCount: 0,
        });
        return accepted;
    } catch (error) {
        if (error?.diagnostic) recordAiRewriteDebug('parse-failed', error.diagnostic, 'warn');
        throw error;
    }
}

function countLiteralOccurrences(text, needle) {
    if (!needle) return 0;
    let count = 0;
    let pos = 0;
    while ((pos = text.indexOf(needle, pos)) !== -1) {
        count += 1;
        pos += needle.length;
    }
    return count;
}

function unwrapPossibleJsonFullPassage(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return trimmed;
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
        try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') return parsed;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const key of ['polished', 'text', 'content', 'output', 'result', 'rewrite', 'passage']) {
                    if (typeof parsed[key] === 'string' && parsed[key].trim()) {
                        return parsed[key];
                    }
                }
                const stringValues = Object.values(parsed).filter((v) => typeof v === 'string' && v.trim());
                if (stringValues.length === 1) {
                    return stringValues[0];
                }
            }
        } catch {
            // Not valid JSON; keep raw prose text.
        }
    }
    return trimmed;
}

function unescapeCorruptedLiteralNewlines(body, passagePlan) {
    if (!body || passagePlan?.originalHasLiteralEscapedNewline === true) return body;
    if (!/\\r\\n|\\n/u.test(body)) return body;
    let next = body.replace(/\\r\\n|\\n/gu, '\n');
    if (/\\t/u.test(next)) next = next.replace(/\\t/gu, '\t');
    if (/\\"/u.test(next)) next = next.replace(/\\"/gu, '"');
    return next;
}

/**
 * Extracts and validates a full-passage AI polish response, verifying that every
 * `[[BLAI_KEEP_k]]` protected placeholder is preserved verbatim and that prose length
 * stays within safe non-truncation / non-explosion bounds before restoring protected blocks.
 * @param {string} rawText
 * @param {object} passagePlan
 * @returns {string}
 */
export function parseAndRestoreFullPassageResponse(rawText, passagePlan) {
    if (!passagePlan || typeof passagePlan !== 'object') {
        throw new AiRewriteResponseFormatError('全篇润色上下文计划无效');
    }
    let body = String(rawText ?? '').trim();
    if (!body) {
        throw new AiRewriteResponseFormatError('全篇润色返回内容为空');
    }

    if (!/<polished>[\s\S]*?<\/polished>/iu.test(body)) {
        body = unwrapPossibleJsonFullPassage(body);
    }

    const polishedMatch = body.match(/<polished>([\s\S]*?)<\/polished>/iu);
    if (polishedMatch) {
        body = polishedMatch[1].replace(/^\r?\n/u, '').replace(/\r?\n$/u, '');
    } else {
        const fenceMatch = body.match(/^```(?:[a-zA-Z0-9_-]+)?\r?\n([\s\S]*?)\r?\n```$/u);
        if (fenceMatch) {
            body = fenceMatch[1];
        }
    }

    body = unwrapPossibleJsonFullPassage(body);
    body = unescapeCorruptedLiteralNewlines(body, passagePlan);
    body = body.replace(/^\r?\n/u, '').replace(/\r?\n$/u, '');

    // Strip any stray <issue ...> / </issue> tags left behind by the model
    body = body.replace(/<\/?issue(?:\s+[^>]*)?>/giu, '');

    if (!body.trim()) {
        throw new AiRewriteResponseFormatError('全篇润色正文为空');
    }

    const placeholders = Array.isArray(passagePlan.placeholders) ? passagePlan.placeholders : [];
    for (const item of placeholders) {
        const hits = countLiteralOccurrences(body, item.token);
        if (hits !== 1) {
            throw new AiRewriteResponseFormatError(
                `受保护区块占位符 ${item.token} 校验失败（出现 ${hits} 次，应为 1 次），已中止写回以防损坏状态栏或标签`,
                null,
                { reason: 'placeholder-integrity-failed', token: item.token, hits },
            );
        }
    }

    // Check editable prose length bounds (excluding placeholder token lengths)
    let proseOnlyBody = body;
    for (const item of placeholders) {
        proseOnlyBody = proseOnlyBody.replace(item.token, '');
    }
    const origLen = Number(passagePlan.originalEditableLength) || 0;
    const nextLen = proseOnlyBody.trim().length;
    if (origLen >= 60) {
        const ratio = nextLen / origLen;
        if (ratio < 0.42 || ratio > 1.85) {
            throw new AiRewriteResponseFormatError(
                `全篇润色字数变化异常（原文 ${origLen} 字 → 润色后 ${nextLen} 字），已自动拦截写回`,
                null,
                { reason: 'full-passage-length-guard', origLen, nextLen, ratio },
            );
        }
    }

    // Restore protected blocks verbatim using function replacer (safe against $ tokens)
    let restored = body;
    for (const item of placeholders) {
        restored = restored.replace(item.token, () => item.originalText);
    }

    return `${passagePlan.prefix || ''}${restored}${passagePlan.suffix || ''}`;
}

