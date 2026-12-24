import { defaultAiRewriteSettings, defaultFullPassageAiPrompt } from '../settings/defaults.js';
import {
    collectEnabledProtectedTagRanges,
    collectExcludePatternRanges,
    isLegacyUnmigratedCleanseInside,
    resolveTwoLevelScopePlan,
} from '../scope/slicer.js';
import { collectXmlCommentRanges, maskXmlCommentRanges } from './commentProtection.js';
import { recordAiRewriteDebug } from './debug.js';
import { collectVariableUpdateRanges } from '../text/variableUpdates.js';

const responseGuard = `【最终输出格式】严格输出一个 JSON 对象，每个 rewrite_target 的 id 对应一个完整替换字符串，键不增不减。删除本目标时返回空字符串；无需修改时返回本目标原文。按各目标绑定的启用规则完成本轮清理，保留必要事实、数量、否定和动作。完整替换只指标签内已有范围；目标可能是半句，在原位置与保留的前后文拼接通顺即可。locked_context 仅供理解，禁止复制或近义复述进结果，不补入标签外对白、主语或相邻动作。不得输出修改数组、代码块或解释。示例：{"hit-1":"改写结果"}。`;

export function normalizeLimit(value, fallback, min, max) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(Math.round(parsed), min), max);
}

function normalizePositiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(Math.round(parsed), 1) : fallback;
}

export function collectScopeRanges(text, settings) {
    return collectEnabledProtectedTagRanges(text, settings, { allowUnclosed: false });
}

function getContextWindow(text, items, maxContextChars) {
    const limit = normalizeLimit(maxContextChars, 12000, 1000, 60000);
    if (text.length <= limit) return { start: 0, end: text.length };
    if (!items.length) return { start: 0, end: limit };

    const minStart = Math.min(...items.map((item) => item.start));
    const maxEnd = Math.max(...items.map((item) => item.end));
    const spanLength = maxEnd - minStart;
    if (spanLength >= limit) return { start: minStart, end: maxEnd };
    const padding = Math.max(0, Math.floor((limit - spanLength) / 2));
    let start = Math.max(0, minStart - padding);
    let end = Math.min(text.length, maxEnd + padding);
    if (end - start < limit) {
        start = Math.max(0, end - limit);
        end = Math.min(text.length, start + limit);
    }
    return { start, end };
}

function redactSourceRange(text, start, end, protectedRanges) {
    let output = '';
    let cursor = start;
    protectedRanges.forEach((range) => {
        const bodyStart = Math.max(start, range.bodyStart);
        const bodyEnd = Math.min(end, range.bodyEnd);
        if (bodyEnd <= bodyStart || bodyEnd <= cursor) return;
        output += text.slice(cursor, Math.max(cursor, bodyStart));
        if (!range.omit) output += '[已保护内容]';
        cursor = bodyEnd;
    });
    output += text.slice(cursor, end);
    return output;
}

function getGlobalPromptTemplate(aiSettings) {
    return String(aiSettings.promptTemplate || '');
}

function getItemRewriteInstructions(item) {
    return [...new Set((item.matches || [])
        .map((match) => String(match.aiPromptTemplate || '').trim())
        .filter(Boolean))];
}

function buildCompactPromptPayload(items) {
    const rewriteRules = {};
    const ruleIdByInstruction = new Map();
    const ruleIdsByItem = new Map();

    items.forEach((item) => {
        const ruleIds = getItemRewriteInstructions(item).map((instruction) => {
            let ruleId = ruleIdByInstruction.get(instruction);
            if (!ruleId) {
                ruleId = `r${ruleIdByInstruction.size + 1}`;
                ruleIdByInstruction.set(instruction, ruleId);
                rewriteRules[ruleId] = instruction;
            }
            return ruleId;
        });
        ruleIdsByItem.set(item.id, ruleIds);
    });

    return {
        rewriteRulesJson: JSON.stringify(rewriteRules),
        ruleIdsByItem,
        ruleCount: ruleIdByInstruction.size,
    };
}

function buildAnnotatedSource(originalText, items, settings, maxContextChars, ruleIdsByItem, aiSettings, completeSource = false) {
    const source = String(originalText || '');
    const sortedItems = [...items].sort((a, b) => a.start - b.start || a.end - b.end);
    const window = completeSource
        ? { start: 0, end: source.length }
        : getContextWindow(source, sortedItems, maxContextChars);
    const variableRanges = collectVariableUpdateRanges(source);
    const commentRanges = aiSettings?.protectXmlComments === true ? collectXmlCommentRanges(source) : [];
    const excludedRanges = [...variableRanges, ...commentRanges].sort((a, b) => a.start - b.start);
    const scopeScanText = maskXmlCommentRanges(source, excludedRanges);
    const isLegacyCleanseInside = isLegacyUnmigratedCleanseInside(settings);
    const scopeRanges = isLegacyCleanseInside ? [] : collectScopeRanges(scopeScanText, settings);
    const excludePatternRanges = isLegacyCleanseInside
        ? []
        : collectExcludePatternRanges(scopeScanText, settings?.scopeExcludePatterns || []).map((range) => ({
            bodyStart: range.start,
            bodyEnd: range.end,
        }));
    const protectedRanges = [
        ...variableRanges.map(range => ({ bodyStart: range.start, bodyEnd: range.end, omit: true })),
        ...scopeRanges,
        ...excludePatternRanges,
        ...commentRanges.map((range) => ({
            bodyStart: range.start + 4,
            bodyEnd: Math.max(range.start + 4, range.end - 3),
        })),
    ].sort((a, b) => (a.bodyStart || 0) - (b.bodyStart || 0) || (b.bodyEnd || 0) - (a.bodyEnd || 0));
    let rendered = window.start > 0 ? '[前文已省略]\n' : '';
    let cursor = window.start;

    sortedItems.forEach((item) => {
        if (item.start < window.start || item.end > window.end) {
            throw new Error(`改写目标 ${item.id} 超出发送上下文范围`);
        }
        rendered += `<locked_context>${redactSourceRange(source, cursor, item.start, protectedRanges)}</locked_context>`;
        const ruleIds = ruleIdsByItem.get(item.id) || [];
        const rulesAttribute = ruleIds.length > 0 ? ` rules="${ruleIds.join(',')}"` : '';
        rendered += `<rewrite_target id="${item.id}"${rulesAttribute}>${source.slice(item.start, item.end)}</rewrite_target>`;
        cursor = item.end;
    });

    rendered += `<locked_context>${redactSourceRange(source, cursor, window.end, protectedRanges)}</locked_context>`;
    if (window.end < source.length) rendered += '\n[后文已省略]';
    return rendered;
}

export function groupRewriteItemsByPrompt(items, aiSettings) {
    const batchSize = normalizePositiveInteger(aiSettings.maxItemsPerRequest, defaultAiRewriteSettings.maxItemsPerRequest);
    const groups = [];
    for (let start = 0; start < items.length; start += batchSize) {
        groups.push({
            key: `batch-${Math.floor(start / batchSize) + 1}`,
            promptTemplate: getGlobalPromptTemplate(aiSettings),
            items: items.slice(start, start + batchSize),
        });
    }
    return groups;
}

function finishPromptRender(items, annotatedSource, promptTemplate, payload) {
    const template = String(promptTemplate || '');
    const hasRulesPlaceholder = template.includes('{{rewriteRulesJson}}');
    const hasSourcePlaceholder = template.includes('{{annotatedSource}}');
    let rendered = template
        .replaceAll('{{rewriteRulesJson}}', payload.rewriteRulesJson)
        .replaceAll('{{annotatedSource}}', annotatedSource);
    if (!hasRulesPlaceholder) rendered += `\n\n<rewrite_rules>${payload.rewriteRulesJson}</rewrite_rules>`;
    if (!hasSourcePlaceholder) rendered += `\n\n<source>${annotatedSource}</source>`;
    const expectedIds = items.map((item) => item.id);
    return {
        prompt: `${rendered}\n\n${responseGuard}\n本次 id：${JSON.stringify(expectedIds)}。`,
        metrics: {
            templateLength: template.length,
            annotatedSourceLength: annotatedSource.length,
            rewriteRulesLength: payload.rewriteRulesJson.length,
            itemCount: items.length,
            ruleCount: payload.ruleCount,
        },
    };
}

function buildSingleSourcePromptRender(originalText, items, settings, aiSettings, promptTemplate) {
    const payload = buildCompactPromptPayload(items);
    const annotatedSource = buildAnnotatedSource(
        originalText,
        items,
        settings,
        aiSettings.maxContextChars,
        payload.ruleIdsByItem,
        aiSettings
    );
    return finishPromptRender(items, annotatedSource, promptTemplate, payload);
}

export function renderPromptPure(originalText, items, settings, aiSettings, promptTemplate = getGlobalPromptTemplate(aiSettings)) {
    return buildSingleSourcePromptRender(originalText, items, settings, aiSettings, promptTemplate).prompt;
}

export function renderMultiItemPromptPure(requestItems, settings, aiSettings, promptTemplate = getGlobalPromptTemplate(aiSettings)) {
    const orderedItems = Array.isArray(requestItems) ? requestItems : [];
    const rewriteItems = orderedItems.flatMap((item) => item.rewriteItems || []);
    const payload = buildCompactPromptPayload(rewriteItems);
    const annotatedSource = orderedItems.map((item) => {
        const itemIndex = Number(item.itemIndex);
        const itemIdentity = `item-${itemIndex}`;
        const annotatedItemSource = buildAnnotatedSource(
            item.requestSource,
            item.rewriteItems,
            settings,
            0,
            payload.ruleIdsByItem,
            aiSettings,
            true,
        );
        return `<content_item id="${itemIdentity}">\n${annotatedItemSource}\n</content_item>`;
    }).join('\n');
    return finishPromptRender(rewriteItems, annotatedSource, promptTemplate, payload).prompt;
}

export function renderPrompt(originalText, items, settings, aiSettings, promptTemplate = getGlobalPromptTemplate(aiSettings)) {
    const result = buildSingleSourcePromptRender(originalText, items, settings, aiSettings, promptTemplate);
    recordAiRewriteDebug('prompt-built', {
        promptLength: result.prompt.length,
        ...result.metrics,
    });
    return result.prompt;
}

function collectFenceAndInlineCodeRanges(text) {
    const ranges = [];
    const fenceRegex = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu;
    let m;
    while ((m = fenceRegex.exec(text)) !== null) {
        ranges.push({ start: m.index, end: m.index + m[0].length });
        if (m[0].length === 0) fenceRegex.lastIndex += 1;
    }
    return ranges;
}

/**
 * Builds a holistic full-passage polish prompt plan where all protected blocks
 * (status blocks, image prompts, comments, variable updates, code fences) are frozen as
 * immutable `[[BLAI_KEEP_k]]` placeholders and detected issues are highlighted inline with `<issue>`.
 * @param {string} originalText
 * @param {Array<object>} matches
 * @param {object} settings
 * @param {object} aiSettings
 * @returns {{ prompt: string, plan: object }}
 */
export function buildFullPassagePromptPlan(originalText, matches = [], settings = {}, aiSettings = {}) {
    const source = String(originalText || '');
    const variableRanges = collectVariableUpdateRanges(source);
    const commentRanges = aiSettings?.protectXmlComments === true ? collectXmlCommentRanges(source) : [];
    const codeRanges = collectFenceAndInlineCodeRanges(source);
    const scopePlan = resolveTwoLevelScopePlan(source, settings, {
        fallbackXmlScopeTag: aiSettings?.xmlScopeTag ?? 'content',
        extraExcludedRanges: [...variableRanges, ...commentRanges, ...codeRanges],
    });
    const editableRanges = Array.isArray(scopePlan.editableRanges) ? scopePlan.editableRanges : [];
    if (editableRanges.length === 0) {
        return { prompt: '', plan: null };
    }

    const targetStart = editableRanges[0].start;
    const targetEnd = editableRanges[editableRanges.length - 1].end;
    const prefix = source.slice(0, targetStart);
    const suffix = source.slice(targetEnd);

    // Deduplicate and sort non-overlapping matches that fall strictly inside editable ranges
    const sortedMatches = [...(Array.isArray(matches) ? matches : [])]
        .filter((m) => Number.isInteger(m?.start) && Number.isInteger(m?.end) && m.end > m.start)
        .filter((m) => editableRanges.some((r) => m.start >= r.start && m.end <= r.end))
        .sort((a, b) => a.start - b.start || b.end - a.end);

    const nonOverlappingIssues = [];
    for (const m of sortedMatches) {
        const last = nonOverlappingIssues[nonOverlappingIssues.length - 1];
        if (last && m.start < last.end) {
            if (m.aiPromptTemplate && !last.instructions.includes(m.aiPromptTemplate)) {
                last.instructions.push(String(m.aiPromptTemplate).trim());
            }
            continue;
        }
        const instr = String(m.aiPromptTemplate || '').trim();
        nonOverlappingIssues.push({
            start: m.start,
            end: m.end,
            instructions: instr ? [instr] : [],
        });
    }

    const rewriteRules = {};
    const ruleIdByInstruction = new Map();
    const issueMeta = nonOverlappingIssues.map((issue, idx) => {
        const ruleIds = issue.instructions.filter(Boolean).map((instr) => {
            let id = ruleIdByInstruction.get(instr);
            if (!id) {
                id = `r${ruleIdByInstruction.size + 1}`;
                ruleIdByInstruction.set(instr, id);
                rewriteRules[id] = instr;
            }
            return id;
        });
        return {
            id: `i${idx + 1}`,
            start: issue.start,
            end: issue.end,
            ruleIds,
        };
    });

    const placeholders = [];
    let annotatedPassage = '';
    let originalEditableLength = 0;
    let cursor = targetStart;
    let issueCursor = 0;

    for (const range of editableRanges) {
        if (range.start > cursor) {
            const token = `[[BLAI_KEEP_${placeholders.length}]]`;
            placeholders.push({ token, originalText: source.slice(cursor, range.start) });
            annotatedPassage += token;
        }
        let segCursor = range.start;
        originalEditableLength += (range.end - range.start);
        while (issueCursor < issueMeta.length && issueMeta[issueCursor].start < range.end) {
            const issue = issueMeta[issueCursor];
            if (issue.end <= segCursor) {
                issueCursor += 1;
                continue;
            }
            if (issue.start > segCursor) {
                annotatedPassage += source.slice(segCursor, issue.start);
            }
            const rulesAttr = issue.ruleIds.length > 0 ? ` rules="${issue.ruleIds.join(',')}"` : '';
            annotatedPassage += `<issue id="${issue.id}"${rulesAttr}>${source.slice(issue.start, issue.end)}</issue>`;
            segCursor = issue.end;
            issueCursor += 1;
        }
        if (segCursor < range.end) {
            annotatedPassage += source.slice(segCursor, range.end);
        }
        cursor = range.end;
    }

    const rulesJson = JSON.stringify(rewriteRules);
    const template = String(aiSettings?.fullPassagePromptTemplate || defaultFullPassageAiPrompt);
    let rendered = template
        .replaceAll('{{rewriteRulesJson}}', rulesJson)
        .replaceAll('{{annotatedPassage}}', annotatedPassage);
    if (!template.includes('{{rewriteRulesJson}}')) {
        rendered += `\n\n<rewrite_rules>${rulesJson}</rewrite_rules>`;
    }
    if (!template.includes('{{annotatedPassage}}')) {
        rendered += `\n\n<passage>\n${annotatedPassage}\n</passage>`;
    }
    const placeholderGuard = placeholders.length > 0
        ? `\n\n【保护占位符校验】以下占位符必须全部原样保留且不得重复或删改：${placeholders.map((p) => p.token).join('、')}。`
        : '';

    const originalEditableRaw = source.slice(targetStart, targetEnd);
    const prompt = `${rendered}${placeholderGuard}`;
    const plan = {
        prefix,
        suffix,
        targetStart,
        targetEnd,
        originalEditableLength,
        originalHasLiteralEscapedNewline: /\\r\\n|\\n/u.test(originalEditableRaw),
        placeholders,
        issueCount: issueMeta.length,
        ruleCount: ruleIdByInstruction.size,
    };

    recordAiRewriteDebug('full-passage-prompt-built', {
        promptLength: prompt.length,
        originalEditableLength,
        placeholderCount: placeholders.length,
        issueCount: issueMeta.length,
        ruleCount: ruleIdByInstruction.size,
    });

    return { prompt, plan };
}

