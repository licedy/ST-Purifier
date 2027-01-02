// Unified Detect & Locate radar scanner on top of the two-level nested scope slicer.
import { resolveTwoLevelScopePlan } from '../scope/slicer.js';
import { collectDialogueRanges, isMatchProtectedByDialogue } from './dialogue.js';
import { isMatchProtectedByWords } from './punctuation.js';
import { compileRegexTarget } from '../rules/regex.js';
import { buildSimpleTargetPattern, buildTargetLiteralPattern } from '../rules/engine.js';
import { normalizeSubRuleGovernance } from '../rules/model.js';

function buildSnippet(source, start, end, radius = 14) {
    const left = Math.max(0, start - radius);
    const right = Math.min(source.length, end + radius);
    const prefix = left > 0 ? '…' : '';
    const suffix = right < source.length ? '…' : '';
    return `${prefix}${source.slice(left, start)}【${source.slice(start, end)}】${source.slice(end, right)}${suffix}`;
}

const SUBRULE_RADAR_REGEX_CACHE = new WeakMap();

function compileSubRuleRadarPatterns(sub, options = {}) {
    if (!sub || typeof sub !== 'object') return [];
    const mode = sub.mode || 'text';
    const rawTargets = Array.isArray(sub.targets) ? sub.targets : [];
    const useZh = options.useZhVariantCompat === true;
    const zhTw = useZh && options.zhVariantOptions?.tw !== false ? 1 : 0;
    const zhHk = useZh && options.zhVariantOptions?.hk !== false ? 1 : 0;
    const cacheSig = `${mode}|${useZh ? 1 : 0}|${zhTw}|${zhHk}|${rawTargets.join('\u0000')}`;
    const cached = SUBRULE_RADAR_REGEX_CACHE.get(sub);
    if (cached && cached.sig === cacheSig) {
        return cached.patterns;
    }

    const targets = rawTargets.filter(Boolean);
    const patterns = [];

    for (const target of targets) {
        if (mode === 'text') {
            const pat = buildTargetLiteralPattern(target, useZh, options.zhVariantOptions);
            patterns.push(new RegExp(pat, 'gmu'));
        } else if (mode === 'simple') {
            try {
                const pat = buildSimpleTargetPattern(target, useZh, options.zhVariantOptions);
                const regex = new RegExp(pat, 'gmu');
                if (!regex.test('')) {
                    regex.lastIndex = 0;
                    patterns.push(regex);
                }
            } catch {
                // Ignore invalid simple rule
            }
        } else if (mode === 'regex') {
            const compiled = compileRegexTarget(target, {
                useZhVariantCompat: useZh,
                zhVariantOptions: options.zhVariantOptions,
            });
            if (compiled.ok) {
                patterns.push(new RegExp(compiled.value.regex.source, compiled.value.regex.flags));
            }
        }
    }
    SUBRULE_RADAR_REGEX_CACHE.set(sub, { sig: cacheSig, patterns });
    return patterns;
}

/**
 * Scans a message within the two-level nested scope and produces a structured diagnostic report.
 * Used for radar monitoring badges in the Diff Viewer and diagnostics inspection.
 * @param {string} text
 * @param {object} settings
 * @param {{ channels?: string[], maxItems?: number, useZhVariantCompat?: boolean, zhVariantOptions?: object }} [options={}]
 * @returns {{ totalHits: number, monitorHits: number, promptOnlyHits: number, items: Array<object>, truncated: boolean }}
 */
export function scanGovernanceRadar(text, settings = {}, options = {}) {
    const source = String(text ?? '');
    if (!source) {
        return { totalHits: 0, monitorHits: 0, promptOnlyHits: 0, items: [], truncated: false };
    }

    const allowedChannels = new Set(Array.isArray(options.channels) && options.channels.length > 0
        ? options.channels
        : ['monitor', 'prompt']);
    const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0 ? options.maxItems : 40;
    const plan = resolveTwoLevelScopePlan(source, settings, {
        allowUnclosedTarget: false,
        allowUnclosedProtected: false,
        useZhVariantCompat: options.useZhVariantCompat === true,
        zhVariantOptions: options.zhVariantOptions,
    });
    if (!plan.editableRanges.length) {
        return { totalHits: 0, monitorHits: 0, promptOnlyHits: 0, items: [], truncated: false };
    }

    const dialogueRanges = collectDialogueRanges(source);
    const rules = Array.isArray(settings?.rules) ? settings.rules : [];
    const rawHits = [];

    for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex++) {
        const rule = rules[ruleIndex];
        if (!rule || rule.enabled === false) continue;
        const ruleName = String(rule.name || '未命名规则组');
        const subRules = Array.isArray(rule.subRules) ? rule.subRules : [];

        for (let subRuleIndex = 0; subRuleIndex < subRules.length; subRuleIndex++) {
            const sub = subRules[subRuleIndex];
            if (!sub || sub.enabled === false) continue;
            const gov = normalizeSubRuleGovernance(sub);
            const isSmartAi = gov.isSmartAi === true;
            const effectiveRadarChannel = isSmartAi ? 'monitor' : gov.channel;
            if (!allowedChannels.has(effectiveRadarChannel)) continue;

            const regexList = compileSubRuleRadarPatterns(sub, options);
            if (regexList.length === 0) continue;

            const subHits = [];
            for (const range of plan.editableRanges) {
                const slice = source.slice(range.start, range.end);
                for (const baseRegex of regexList) {
                    const regex = new RegExp(baseRegex.source, baseRegex.flags);
                    let match;
                    while ((match = regex.exec(slice)) !== null) {
                        const matchedText = String(match[0] || '');
                        if (!matchedText) {
                            regex.lastIndex += 1;
                            continue;
                        }
                        const absStart = range.start + match.index;
                        const absEnd = absStart + matchedText.length;
                        if (gov.skipDialogue && isMatchProtectedByDialogue(absStart, absEnd, dialogueRanges, source)) {
                            continue;
                        }
                        if (gov.protectWords.length > 0 && isMatchProtectedByWords(source, absStart, absEnd, gov.protectWords)) {
                            continue;
                        }
                        subHits.push({
                            ruleIndex,
                            subRuleIndex,
                            ruleName,
                            remark: String(sub.remark || '').trim(),
                            channel: effectiveRadarChannel,
                            rewriteMode: isSmartAi ? 'ai' : 'program',
                            aiScope: gov.aiScope,
                            matchedText,
                            start: absStart,
                            end: absEnd,
                            snippet: buildSnippet(source, absStart, absEnd),
                        });
                    }
                }
            }

            if (gov.densityGate.enabled) {
                if (subHits.length < gov.densityGate.minFloorHits) continue;
                rawHits.push(...subHits.slice(gov.densityGate.keepFirst));
            } else {
                rawHits.push(...subHits);
            }
        }
    }

    rawHits.sort((a, b) => a.start - b.start || a.end - b.end);
    const deduped = [];
    const seenKeys = new Set();
    for (const hit of rawHits) {
        const key = `${hit.start}:${hit.end}:${hit.channel}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        deduped.push(hit);
    }

    const monitorHits = deduped.filter((item) => item.channel === 'monitor').length;
    const promptOnlyHits = deduped.filter((item) => item.channel === 'prompt').length;
    return {
        totalHits: deduped.length,
        monitorHits,
        promptOnlyHits,
        items: deduped.slice(0, maxItems),
        truncated: deduped.length > maxItems,
    };
}
