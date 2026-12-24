// Sentence Clinic (病句框) persistent inbox state, rule draft validation, live before/after simulation, and 1-click rule commit.

import { compileRegexTarget } from '../rules/regex.js';
import {
    SUBRULE_CHANNELS,
    SUBRULE_OPERATORS,
    applyGovernanceToSubRule,
    getOperatorDisplayLabel,
    inferSubRuleOperator,
    normalizeSubRuleGovernance,
} from '../rules/model.js';
import { applyScopedCompiledReplacements, compileProcessors } from '../rules/engine.js';
import { parseSkeletonSpecToSlots, DEFAULT_CLAUSE_MAX_LEN, clampClauseMaxLen } from '../governance/clauseSurgery.js';
import { scanGovernanceRadar } from '../governance/radar.js';
import { collectAiMatches } from '../aiRewrite/matching.js';

export const MAX_INBOX_ITEMS = 200;

function createInboxId() {
    return `sb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function normalizeSentenceInboxList(list) {
    if (!Array.isArray(list)) return [];
    const normalized = [];
    const seenIds = new Set();
    for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const text = String(raw.text || '').trim();
        if (!text) continue;
        let id = String(raw.id || '').trim();
        if (!id || seenIds.has(id)) id = createInboxId();
        seenIds.add(id);
        normalized.push({
            id,
            text: text.slice(0, 800),
            note: String(raw.note || '').trim().slice(0, 200),
            sourceLabel: String(raw.sourceLabel || '').trim().slice(0, 60),
            status: raw.status === 'resolved' ? 'resolved' : 'pending',
            createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
        });
        if (normalized.length >= MAX_INBOX_ITEMS) break;
    }
    return normalized;
}

export function ensureSentenceInbox(settings) {
    if (!settings || typeof settings !== 'object') return [];
    if (!Array.isArray(settings.sentenceInbox)) {
        settings.sentenceInbox = [];
    }
    return settings.sentenceInbox;
}

/**
 * Splits multi-line input into individual non-empty candidate sentences when splitLines=true,
 * while preserving single-paragraph submissions cleanly.
 */
export function parseCandidateSentenceInputs(rawInput = '', { splitLines = true } = {}) {
    const raw = String(rawInput || '').trim();
    if (!raw) return [];
    const lines = splitLines
        ? raw.split(/\r?\n+/).map((line) => line.replace(/^\s*[-*•\d.)、]+\s*/, '').trim()).filter(Boolean)
        : [raw];
    return [...new Set(lines.filter((s) => s.length >= 2))];
}

/**
 * Appends one or more sentences into settings.sentenceInbox WITHOUT modifying chat or active rules.
 * Deduplicates exact pending texts (updating note/source if re-submitted).
 */
export function addSentencesToInbox(settings, rawInput, meta = {}) {
    const inbox = ensureSentenceInbox(settings);
    const candidates = Array.isArray(rawInput)
        ? rawInput.map((s) => String(s || '').trim()).filter((s) => s.length >= 2)
        : parseCandidateSentenceInputs(rawInput, { splitLines: meta.splitLines !== false });

    const note = String(meta.note || '').trim().slice(0, 200);
    const sourceLabel = String(meta.sourceLabel || '').trim().slice(0, 60);
    const added = [];
    let duplicateCount = 0;

    for (const text of candidates) {
        const clipped = text.slice(0, 800);
        const existingPending = inbox.find((item) => item.status !== 'resolved' && item.text === clipped);
        if (existingPending) {
            if (note && !existingPending.note) existingPending.note = note;
            if (sourceLabel && !existingPending.sourceLabel) existingPending.sourceLabel = sourceLabel;
            duplicateCount += 1;
            continue;
        }
        const entry = {
            id: createInboxId(),
            text: clipped,
            note,
            sourceLabel,
            status: 'pending',
            createdAt: Date.now(),
        };
        inbox.unshift(entry);
        added.push(entry);
    }

    if (inbox.length > MAX_INBOX_ITEMS) {
        inbox.length = MAX_INBOX_ITEMS;
    }

    return {
        added,
        addedCount: added.length,
        duplicateCount,
        pendingCount: inbox.filter((item) => item.status !== 'resolved').length,
    };
}

export function removeSentenceFromInbox(settings, id) {
    const inbox = ensureSentenceInbox(settings);
    const idx = inbox.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    inbox.splice(idx, 1);
    return true;
}

export function toggleSentenceResolved(settings, id, forceStatus = null) {
    const inbox = ensureSentenceInbox(settings);
    const entry = inbox.find((item) => item.id === id);
    if (!entry) return false;
    if (forceStatus === 'resolved' || forceStatus === 'pending') {
        entry.status = forceStatus;
    } else {
        entry.status = entry.status === 'resolved' ? 'pending' : 'resolved';
    }
    return true;
}

export function clearInboxSentences(settings, { onlyResolved = true } = {}) {
    const inbox = ensureSentenceInbox(settings);
    const before = inbox.length;
    const kept = onlyResolved
        ? inbox.filter((item) => item.status !== 'resolved')
        : [];
    settings.sentenceInbox = kept;
    return before - kept.length;
}

/**
 * Summarizes the user's current rule groups so both Local Fast Matcher and AI Clinic Assistant
 * know the exact existing buckets and operators available in the active preset.
 */
export function summarizeExistingRuleGroups(rules = []) {
    return (Array.isArray(rules) ? rules : []).map((rule, index) => {
        const subRules = Array.isArray(rule?.subRules) ? rule.subRules : [];
        const primarySub = subRules[0] || {};
        const gov = normalizeSubRuleGovernance(primarySub);
        const op = inferSubRuleOperator(primarySub);
        const sampleTargets = [];
        for (const sub of subRules) {
            for (const t of (sub?.targets || [])) {
                if (t && sampleTargets.length < 5) sampleTargets.push(String(t).slice(0, 32));
            }
            for (const sk of (sub?.skeletons || [])) {
                const pat = typeof sk === 'string' ? sk : (sk?.pattern || sk?.spec || '');
                if (pat && sampleTargets.length < 5) sampleTargets.push(`[骨架] ${String(pat).slice(0, 36)}`);
            }
        }
        return {
            index,
            name: String(rule?.name || `合集 ${index + 1}`),
            enabled: rule?.enabled !== false,
            operator: op,
            operatorLabel: getOperatorDisplayLabel(op),
            channel: gov.channel,
            subRuleCount: subRules.length,
            sampleTargets,
        };
    });
}

function splitListField(value, mode = 'text') {
    if (Array.isArray(value)) {
        return value.map((v) => String(v ?? '').trim()).filter((v) => v !== '');
    }
    const raw = String(value ?? '').trim();
    if (!raw) return [];
    if (mode === 'regex' || mode === 'simple') {
        return raw.split(/\r?\n+/).map((s) => s.trim()).filter(Boolean);
    }
    return raw.split(/[\r\n,，、]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Normalizes and safety-checks a proposed rule draft (from AI or Local Analyzer or user inline tweak).
 */
export function normalizeClinicRuleDraft(rawDraft = {}, existingRules = []) {
    const operator = SUBRULE_OPERATORS.includes(rawDraft.operator)
        ? rawDraft.operator
        : 'word_delete';

    let channel = SUBRULE_CHANNELS.includes(rawDraft.channel) ? rawDraft.channel : 'both';
    let rewriteMode = rawDraft.rewriteMode === 'ai' ? 'ai' : 'program';
    let mode = ['text', 'simple', 'regex'].includes(rawDraft.mode) ? rawDraft.mode : 'text';

    if (operator === 'monitor_only') {
        channel = 'monitor';
        rewriteMode = 'program';
    } else if (operator === 'ai_rewrite') {
        rewriteMode = 'ai';
        if (channel === 'monitor') channel = 'display';
    } else if (operator === 'pattern_unwrap') {
        mode = 'regex';
        rewriteMode = 'program';
    }

    const targets = splitListField(rawDraft.targets, mode);
    let replacements = Array.isArray(rawDraft.replacements)
        ? rawDraft.replacements.map((v) => String(v ?? ''))
        : splitListField(rawDraft.replacements, mode);

    if (operator === 'clause_surgery' || operator === 'word_delete' || operator === 'monitor_only') {
        replacements = [''];
    } else if (replacements.length === 0 && operator !== 'obfuscate' && operator !== 'ai_rewrite') {
        replacements = [''];
    }

    const rawSkeletons = Array.isArray(rawDraft.skeletons)
        ? rawDraft.skeletons
        : splitListField(rawDraft.skeletons, 'regex');
    const skeletons = operator === 'clause_surgery'
        ? rawSkeletons
            .map((item, idx) => {
                const pattern = typeof item === 'string'
                    ? item.trim()
                    : String(item?.pattern || item?.spec || '').trim();
                if (!pattern) return null;
                return {
                    id: String(item?.id || `clinic_sk_${Date.now().toString(36)}_${idx}`),
                    pattern,
                    enabled: true,
                };
            })
            .filter(Boolean)
        : [];

    const skipDialogue = rawDraft.skipDialogue !== false;
    const maxClauseLen = clampClauseMaxLen(rawDraft.maxClauseLen, DEFAULT_CLAUSE_MAX_LEN);
    const aiPromptTemplate = String(rawDraft.aiPromptTemplate || '').trim();
    const remark = String(rawDraft.remark || '').trim().slice(0, 80);

    // Match existing rule group by exact or fuzzy name
    const requestedTargetGroup = String(rawDraft.targetRuleName || '').trim();
    const matchedGroup = (Array.isArray(existingRules) ? existingRules : []).find(
        (r) => String(r?.name || '').trim() === requestedTargetGroup,
    );
    const action = matchedGroup && rawDraft.action !== 'create_group'
        ? 'append_existing'
        : 'create_group';
    const targetRuleName = matchedGroup ? matchedGroup.name : '';
    const newGroupName = String(rawDraft.newGroupName || requestedTargetGroup || `${getOperatorDisplayLabel(operator)}·病句框归纳`).trim();

    // Safety validation
    const warnings = [];
    if (mode === 'regex') {
        for (const pattern of targets) {
            const compiled = compileRegexTarget(pattern);
            if (!compiled.ok) {
                warnings.push(`正则语法无效：${pattern}（${compiled.error?.message || '解析失败'}）`);
            } else if (compiled.value.regex.test('')) {
                warnings.push(`正则会匹配空字符串，已拦截：${pattern}`);
            }
        }
    }
    if (operator === 'clause_surgery' && skeletons.length > 0) {
        const validCount = skeletons.filter((sk) => parseSkeletonSpecToSlots(sk.pattern).length > 0).length;
        if (validCount === 0) {
            warnings.push('分句骨架格式未能解析，请使用如 (喉结|喉头) + (轻轻)? + (滚动|一滚) 的槽位写法');
        }
    }
    if (targets.length === 0 && skeletons.length === 0) {
        warnings.push('当前草稿尚未填写查找词或分句骨架');
    }

    return {
        action,
        targetRuleName,
        newGroupName,
        operator,
        channel,
        mode,
        rewriteMode,
        skipDialogue,
        maxClauseLen,
        targets,
        replacements,
        skeletons,
        aiPromptTemplate,
        remark,
        warnings,
        isValid: warnings.length === 0 && (targets.length > 0 || skeletons.length > 0),
    };
}

export function buildSubRuleFromClinicDraft(normalizedDraft) {
    const sub = {
        enabled: true,
        operator: normalizedDraft.operator,
        mode: normalizedDraft.mode,
        rewriteMode: normalizedDraft.rewriteMode,
        targets: [...normalizedDraft.targets],
        replacements: [...normalizedDraft.replacements],
        aiPromptTemplate: normalizedDraft.aiPromptTemplate || '',
    };
    if (normalizedDraft.remark) {
        sub.remark = normalizedDraft.remark;
    }
    applyGovernanceToSubRule(sub, {
        operator: normalizedDraft.operator,
        channel: normalizedDraft.channel,
        pickStrategy: normalizedDraft.operator === 'hash_pool' ? 'hash' : 'random',
        skipDialogue: normalizedDraft.skipDialogue,
        clauseSurgery: normalizedDraft.operator === 'clause_surgery' || normalizedDraft.operator === 'word_delete',
        maxClauseLen: normalizedDraft.maxClauseLen,
        skeletons: normalizedDraft.skeletons,
    });
    return sub;
}

/**
 * Runs the REAL ST-Purifier engine on sample sentences with ONLY this draft rule,
 * returning exact before -> after previews so users can verify zero collateral damage before committing.
 */
export function simulateDraftOnSentences(sentences = [], rawDraft = {}, existingRules = []) {
    const draft = normalizeClinicRuleDraft(rawDraft, existingRules);
    const cleanSentences = (Array.isArray(sentences) ? sentences : [sentences])
        .map((s) => (typeof s === 'string' ? s : String(s?.text || '')).trim())
        .filter(Boolean)
        .slice(0, 8);

    if (!draft.isValid || cleanSentences.length === 0) {
        return {
            draft,
            previews: cleanSentences.map((before) => ({
                before,
                after: before,
                changed: false,
                badge: draft.warnings[0] || '草稿待完善',
            })),
        };
    }

    const tempSubRule = buildSubRuleFromClinicDraft(draft);
    const tempRules = [{ name: draft.newGroupName || '预览规则', enabled: true, subRules: [tempSubRule] }];
    const isolatedScopeSettings = {
        twoLevelScopeMigrated: true,
        targetScopeTags: [],
        scopeTags: [],
        scopeExcludePatterns: [],
        punctuationGovernanceEnabled: false,
        cjkPunctuationNormalizeEnabled: false,
        rules: tempRules,
        aiRewrite: { xmlScopeTag: '' },
    };

    if (draft.operator === 'monitor_only' || draft.channel === 'monitor') {
        const previews = cleanSentences.map((before) => {
            const radar = scanGovernanceRadar(before, isolatedScopeSettings);
            const hits = (radar?.items || []).map((it) => it.matchedText).filter(Boolean);
            return {
                before,
                after: before,
                changed: hits.length > 0,
                badge: hits.length > 0
                    ? `软八股胶囊标亮：【${hits.join('】【')}】（不硬删，点「AI 润色本楼」整句改写）`
                    : '未命中此句',
            };
        });
        return { draft, previews };
    }

    if (draft.operator === 'ai_rewrite' || draft.rewriteMode === 'ai') {
        const previews = cleanSentences.map((before) => {
            const matches = collectAiMatches(before, isolatedScopeSettings, { forceWholeMessage: true }, { includeMonitor: true });
            const hits = matches.map((m) => m.matchedText).filter(Boolean);
            return {
                before,
                after: before,
                changed: hits.length > 0,
                badge: hits.length > 0
                    ? `触发副 API 整句润色（命中：【${hits.join('】【')}】）`
                    : '未命中此句',
            };
        });
        return { draft, previews };
    }

    const channelForSim = draft.channel === 'prompt' ? 'prompt' : 'display';
    const { dataProcessors } = compileProcessors(tempRules, { channel: channelForSim });
    const previews = cleanSentences.map((before, idx) => {
        const after = applyScopedCompiledReplacements(before, dataProcessors, isolatedScopeSettings, {
            channel: channelForSim,
            hashSeed: `clinic-preview-${idx}`,
        });
        const changed = after !== before;
        let badge = '未命中此句';
        if (changed) {
            badge = draft.channel === 'prompt'
                ? '仅发给 AI 前静默生效（聊天界面原文保留）'
                : (after.trim() === '' ? '整句切除净空' : '正文直接净化');
        }
        return { before, after, changed, badge };
    });

    return { draft, previews };
}

/**
 * Commits a validated rule draft into settings.rules (either appending/merging into an existing rule group
 * or creating a new rule group) and marks associated inbox sentence IDs as resolved.
 */
export function commitClinicRuleDraft(settings, rawDraft, sentenceIds = []) {
    if (!settings || typeof settings !== 'object') {
        return { ok: false, error: '设置未就绪' };
    }
    if (!Array.isArray(settings.rules)) settings.rules = [];

    const draft = normalizeClinicRuleDraft(rawDraft, settings.rules);
    if (!draft.isValid) {
        return { ok: false, error: draft.warnings[0] || '规则草稿不完整，请检查查找词或骨架' };
    }

    const newSubRule = buildSubRuleFromClinicDraft(draft);
    let committedRuleName = '';
    let mergedIntoExisting = false;

    if (draft.action === 'append_existing' && draft.targetRuleName) {
        const targetGroup = settings.rules.find((r) => String(r?.name || '').trim() === draft.targetRuleName);
        if (targetGroup) {
            if (!Array.isArray(targetGroup.subRules)) targetGroup.subRules = [];
            targetGroup.enabled = true;

            // Try clean target merge if an identical simple word_delete/monitor_only subRule exists without custom replacements
            const canMergeTargets = (draft.operator === 'word_delete' || draft.operator === 'monitor_only')
                && draft.mode === 'text'
                && draft.skeletons.length === 0;
            const compatibleSub = canMergeTargets
                ? targetGroup.subRules.find((sub) => {
                    const gov = normalizeSubRuleGovernance(sub);
                    return sub?.enabled !== false
                        && inferSubRuleOperator(sub) === draft.operator
                        && (sub.mode || 'text') === 'text'
                        && gov.channel === draft.channel
                        && gov.skipDialogue === draft.skipDialogue;
                })
                : null;

            if (compatibleSub) {
                const mergedSet = new Set([...(compatibleSub.targets || []), ...draft.targets]);
                compatibleSub.targets = [...mergedSet];
            } else {
                targetGroup.subRules.push(newSubRule);
            }
            committedRuleName = targetGroup.name;
            mergedIntoExisting = true;
        }
    }

    if (!committedRuleName) {
        const groupName = draft.newGroupName || `${getOperatorDisplayLabel(draft.operator)}·病句框归纳`;
        settings.rules.unshift({
            name: groupName,
            enabled: true,
            subRules: [newSubRule],
        });
        committedRuleName = groupName;
    }

    const resolvedIds = Array.isArray(sentenceIds) ? sentenceIds : [];
    let resolvedCount = 0;
    for (const id of resolvedIds) {
        if (toggleSentenceResolved(settings, id, 'resolved')) {
            resolvedCount += 1;
        }
    }

    return {
        ok: true,
        committedRuleName,
        mergedIntoExisting,
        operator: draft.operator,
        resolvedCount,
    };
}
