// Rule/input semantics and Unified Operator Governance model; no execution or persistence.
import {
    DEFAULT_CLAUSE_GUARD_CHARS,
    DEFAULT_CLAUSE_MAX_LEN,
    clampClauseMaxLen,
    normalizeClauseGuardChars,
    normalizeClauseSkeletonList,
} from '../governance/clauseSurgery.js';
import {
    DEFAULT_OBFUSCATE_MODE,
    DEFAULT_OBFUSCATE_SEPARATOR,
    OBFUSCATE_MODES,
    normalizeObfuscateMode,
    normalizeObfuscateSeparator,
} from '../governance/obfuscateConfig.js';

export function normalizeRuleActivationWarning(value = '') {
    return String(value ?? '').trim();
}

export function getRuleActivationWarning(rule) {
    return normalizeRuleActivationWarning(rule?.activationWarning);
}

export function isRuleActivationWarningEnabled(rule) {
    return getRuleActivationWarning(rule) !== '' && rule?.activationWarningEnabled === true;
}

export function normalizeRuleActivationSafety(rule, options = {}) {
    const next = rule && typeof rule === 'object' && !Array.isArray(rule)
        ? { ...rule }
        : {};
    const activationWarning = getRuleActivationWarning(next);
    const activationWarningEnabled = activationWarning !== '' && next.activationWarningEnabled === true;

    if (activationWarning) {
        next.activationWarning = activationWarning;
        next.activationWarningEnabled = activationWarningEnabled;
        if (activationWarningEnabled && (options.resetRiskyEnabled === true || next.enabled === undefined)) {
            next.enabled = false;
        } else if (next.enabled === undefined) {
            next.enabled = true;
        }
    } else {
        delete next.activationWarning;
        delete next.activationWarningEnabled;
        if (next.enabled === undefined) next.enabled = true;
    }

    return next;
}

export function buildRuleActivationConfirmMessage(rules) {
    return [...new Set(
        (Array.isArray(rules) ? rules : [rules])
            .filter(isRuleActivationWarningEnabled)
            .map(getRuleActivationWarning)
            .filter(Boolean)
    )].join('\n\n');
}

export function parseInputToWords(text, mode = 'text', options = {}) {
    if (!text) return [];
    const isTarget = options.isTarget !== false;
    if (mode === 'regex' || mode === 'simple') {
        const words = text.split('\n').map(w => w.trim());
        return isTarget ? words.filter(w => w) : words;
    }
    const noQuotes = text.replace(/['\"‘’”“”]/g, ' ');
    const textWords = isTarget
        ? noQuotes.split(/[\s,，、\n]+/)
        : noQuotes.split(/[,\n，、]/);
    const words = textWords.map(w => w.trim());
    return isTarget ? words.filter(w => w) : words;
}

export const SUBRULE_CHANNELS = ['both', 'prompt', 'display', 'monitor'];
export const SUBRULE_PICK_STRATEGIES = ['random', 'hash'];
export const SUBRULE_AI_SCOPES = ['all', 'full_passage'];
export const SUBRULE_OPERATORS = [
    'clause_surgery',
    'word_delete',
    'pattern_unwrap',
    'hash_pool',
    'obfuscate',
    'monitor_only',
    'ai_rewrite',
];

const MAX_WEIGHTED_REPEAT = 20;

/**
 * Expands weighted shorthand entries (e.g. `一会儿*3` or `一会儿×3`) in non-regex replacement pools,
 * while preserving explicit duplicate entries (e.g. `一会儿, 一会儿, 一会儿, 片刻`) as independent slots.
 * @param {string[]} replacements
 * @param {string} [mode='text']
 * @returns {string[]}
 */
export function expandWeightedReplacements(replacements = [], mode = 'text') {
    const list = Array.isArray(replacements) ? replacements : [];
    if (mode === 'regex' || list.length === 0) return [...list];
    const expanded = [];
    for (const rawItem of list) {
        const text = String(rawItem ?? '');
        const weightMatch = text.match(/^(.+?)\s*[*×]\s*(\d+)$/u);
        if (weightMatch) {
            const word = weightMatch[1].trim();
            const count = Math.min(Math.max(Number.parseInt(weightMatch[2], 10) || 1, 1), MAX_WEIGHTED_REPEAT);
            if (word) {
                for (let i = 0; i < count; i++) expanded.push(word);
                continue;
            }
        }
        expanded.push(text);
    }
    return expanded;
}

export { OBFUSCATE_MODES };

export function parseProtectWordsInput(input) {
    if (Array.isArray(input)) {
        return [...new Set(input.map((item) => String(item ?? '').trim()).filter(Boolean))];
    }
    const raw = String(input ?? '').trim();
    if (!raw) return [];
    return [...new Set(raw.split(/[,，、\n]+/).map((item) => item.trim()).filter(Boolean))];
}

function clampInteger(value, min, max, fallback) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(Math.round(parsed), min), max);
}

/**
 * Infers the effective underlying execution operator for any subRule (including legacy ones).
 * @param {object} sub
 * @returns {string}
 */
export function inferSubRuleOperator(sub = {}) {
    const source = sub && typeof sub === 'object' ? sub : {};
    if (SUBRULE_OPERATORS.includes(source.operator)) {
        return source.operator;
    }
    const rawChannel = source.channel ?? source.governance?.channel;
    if (rawChannel === 'monitor') {
        return 'monitor_only';
    }
    if (source.rewriteMode === 'ai') {
        return 'ai_rewrite';
    }
    if (Array.isArray(source.skeletons) && source.skeletons.length > 0) {
        return 'clause_surgery';
    }
    const reps = Array.isArray(source.replacements) ? source.replacements : [];
    const nonEmptyReps = reps.map((item) => String(item ?? '').trim()).filter(Boolean);
    if (reps.length === 0 || nonEmptyReps.length === 0) {
        return 'word_delete';
    }
    if (source.mode === 'regex' && nonEmptyReps.some((item) => /\$\d/.test(item))) {
        return 'pattern_unwrap';
    }
    return 'hash_pool';
}

export function getOperatorDisplayLabel(operator) {
    switch (operator) {
        case 'clause_surgery': return '分句手术';
        case 'word_delete': return '直删瘦身';
        case 'pattern_unwrap': return '句壳拆解';
        case 'hash_pool': return '词池平替';
        case 'obfuscate': return '避敏混淆';
        case 'monitor_only': return '智能改写';
        case 'ai_rewrite': return '智能改写';
        default: return '词池平替';
    }
}

export function normalizeSubRuleGovernance(sub = {}) {
    const source = sub && typeof sub === 'object' ? sub : {};
    const explicitOperator = SUBRULE_OPERATORS.includes(source.operator) ? source.operator : '';
    const inferredOperator = inferSubRuleOperator(source);
    const rawChannel = source.channel ?? source.governance?.channel;
    const channel = explicitOperator === 'monitor_only'
        ? 'monitor'
        : (SUBRULE_CHANNELS.includes(rawChannel) ? rawChannel : 'both');
    const pickStrategy = SUBRULE_PICK_STRATEGIES.includes(source.pickStrategy) ? source.pickStrategy : 'random';
    const skipDialogue = source.skipDialogue === true;
    const clauseSurgery = source.clauseSurgery === true;
    const protectWords = parseProtectWordsInput(source.protectWords);

    const rawGate = source.densityGate && typeof source.densityGate === 'object' ? source.densityGate : {};
    const gateEnabled = rawGate.enabled === true;
    const minFloorHits = clampInteger(rawGate.minFloorHits, 2, 50, 3);
    const keepFirst = clampInteger(rawGate.keepFirst, 0, Math.max(0, minFloorHits - 1), 1);

    const maxClauseLen = clampClauseMaxLen(source.maxClauseLen, DEFAULT_CLAUSE_MAX_LEN);
    const guardChars = source.guardChars !== undefined
        ? normalizeClauseGuardChars(source.guardChars)
        : [...DEFAULT_CLAUSE_GUARD_CHARS];
    const skeletons = normalizeClauseSkeletonList(source.skeletons);

    const obfuscateMode = normalizeObfuscateMode(source.obfuscateMode);
    const obfuscateSeparator = normalizeObfuscateSeparator(source.obfuscateSeparator);

    const effectiveOperator = explicitOperator || inferredOperator;
    const supportsAiUpgrade = effectiveOperator === 'word_delete'
        || effectiveOperator === 'hash_pool'
        || effectiveOperator === 'clause_surgery'
        || effectiveOperator === 'pattern_unwrap';
    const rawAiUpgrade = source.aiUpgrade ?? source.governance?.aiUpgrade;
    const aiUpgrade = supportsAiUpgrade && rawAiUpgrade === true && channel !== 'prompt' && channel !== 'monitor';
    const isSmartAi = effectiveOperator === 'ai_rewrite'
        || effectiveOperator === 'monitor_only'
        || source.rewriteMode === 'ai'
        || channel === 'monitor';
    const rawAiScope = source.aiScope ?? source.governance?.aiScope;
    const aiScope = (isSmartAi || aiUpgrade) && rawAiScope === 'full_passage'
        ? 'full_passage'
        : 'all';

    return {
        operator: effectiveOperator,
        explicitOperator,
        channel,
        pickStrategy,
        skipDialogue,
        clauseSurgery,
        protectWords,
        aiUpgrade,
        aiScope,
        isSmartAi,
        densityGate: {
            enabled: gateEnabled,
            minFloorHits,
            keepFirst,
        },
        maxClauseLen,
        guardChars,
        skeletons,
        obfuscateMode,
        obfuscateSeparator,
    };
}

export function hasAdvancedGovernance(sub = {}) {
    const gov = normalizeSubRuleGovernance(sub);
    return gov.explicitOperator === 'clause_surgery'
        || gov.explicitOperator === 'obfuscate'
        || gov.skeletons.length > 0
        || gov.channel !== 'both'
        || gov.pickStrategy !== 'random'
        || gov.skipDialogue
        || gov.clauseSurgery
        || gov.protectWords.length > 0
        || gov.densityGate.enabled;
}

export function applyGovernanceToSubRule(sub, rawGovernance = {}) {
    if (!sub || typeof sub !== 'object') return sub;
    const gov = normalizeSubRuleGovernance({ ...sub, ...rawGovernance });

    if (rawGovernance.operator && SUBRULE_OPERATORS.includes(rawGovernance.operator)) {
        sub.operator = rawGovernance.operator;
    } else if (!rawGovernance.operator && 'operator' in rawGovernance) {
        delete sub.operator;
    }

    if (gov.channel !== 'both') sub.channel = gov.channel;
    else delete sub.channel;

    if (gov.pickStrategy !== 'random') sub.pickStrategy = gov.pickStrategy;
    else delete sub.pickStrategy;

    if (gov.skipDialogue) sub.skipDialogue = true;
    else delete sub.skipDialogue;

    if (gov.clauseSurgery) sub.clauseSurgery = true;
    else delete sub.clauseSurgery;

    if (gov.aiUpgrade) sub.aiUpgrade = true;
    else delete sub.aiUpgrade;

    if (gov.aiScope === 'full_passage') sub.aiScope = 'full_passage';
    else delete sub.aiScope;

    if (gov.protectWords.length > 0) sub.protectWords = gov.protectWords;
    else delete sub.protectWords;

    if (gov.densityGate.enabled) {
        sub.densityGate = {
            enabled: true,
            minFloorHits: gov.densityGate.minFloorHits,
            keepFirst: gov.densityGate.keepFirst,
        };
    } else {
        delete sub.densityGate;
    }

    if (sub.operator === 'clause_surgery' || gov.skeletons.length > 0) {
        sub.operator = 'clause_surgery';
        sub.maxClauseLen = gov.maxClauseLen;
        sub.guardChars = gov.guardChars;
        if (gov.skeletons.length > 0) {
            sub.skeletons = gov.skeletons;
        } else {
            delete sub.skeletons;
        }
    } else {
        delete sub.maxClauseLen;
        delete sub.guardChars;
        delete sub.skeletons;
    }

    if (sub.operator === 'obfuscate') {
        sub.obfuscateMode = gov.obfuscateMode;
        if (gov.obfuscateMode === 'separator_dot') {
            sub.obfuscateSeparator = gov.obfuscateSeparator;
        } else {
            delete sub.obfuscateSeparator;
        }
    } else {
        delete sub.obfuscateMode;
        delete sub.obfuscateSeparator;
    }

    return sub;
}

export function canonicalizeSubRuleForComparison(sub = {}) {
    const source = sub && typeof sub === 'object' ? sub : {};
    const gov = normalizeSubRuleGovernance(source);
    const mode = source.mode === 'regex' || source.mode === 'simple' ? source.mode : 'text';
    const rewriteMode = gov.operator === 'ai_rewrite' || source.rewriteMode === 'ai' ? 'ai' : 'program';
    const targets = Array.isArray(source.targets)
        ? source.targets.map((item) => String(item ?? '').trim()).filter(Boolean)
        : [];
    const usesReplacements = gov.operator === 'hash_pool'
        || gov.operator === 'pattern_unwrap'
        || gov.operator === 'ai_rewrite';
    const replacements = usesReplacements && Array.isArray(source.replacements)
        ? source.replacements.map((item) => String(item ?? '').replace(/\r/g, ''))
        : [];
    const usesAiPrompt = rewriteMode === 'ai' || gov.channel === 'monitor' || gov.aiUpgrade === true;

    return {
        enabled: source.enabled !== false,
        mode,
        rewriteMode,
        operator: gov.operator,
        channel: gov.channel,
        aiUpgrade: gov.aiUpgrade === true,
        aiScope: gov.aiScope,
        remark: String(source.remark ?? '').trim(),
        targets,
        replacements,
        aiPromptTemplate: usesAiPrompt ? String(source.aiPromptTemplate ?? '').trim() : '',
        pickStrategy: gov.operator === 'hash_pool' ? gov.pickStrategy : 'random',
        skipDialogue: gov.skipDialogue === true,
        clauseSurgery: (gov.operator === 'word_delete' || gov.operator === 'clause_surgery') ? gov.clauseSurgery === true : false,
        protectWords: gov.protectWords,
        densityGate: gov.densityGate.enabled
            ? {
                enabled: true,
                minFloorHits: gov.densityGate.minFloorHits,
                keepFirst: gov.densityGate.keepFirst,
            }
            : { enabled: false },
        clauseConfig: gov.operator === 'clause_surgery'
            ? {
                maxClauseLen: gov.maxClauseLen,
                guardChars: gov.guardChars,
                skeletons: gov.skeletons.map((sk) => ({
                    spec: String(sk.spec || '').trim(),
                    enabled: sk.enabled !== false,
                })),
            }
            : null,
        obfuscateConfig: gov.operator === 'obfuscate'
            ? {
                mode: gov.obfuscateMode,
                separator: gov.obfuscateMode === 'separator_dot' ? gov.obfuscateSeparator : DEFAULT_OBFUSCATE_SEPARATOR,
            }
            : null,
    };
}

export function canonicalizeRuleForComparison(rule = {}) {
    const source = rule && typeof rule === 'object' ? rule : {};
    const warning = getRuleActivationWarning(source);
    const warningEnabled = warning !== '' && source.activationWarningEnabled === true;
    const defaultEnabled = warningEnabled ? false : true;
    const enabled = source.enabled === undefined ? defaultEnabled : source.enabled !== false;
    const subRules = Array.isArray(source.subRules)
        ? source.subRules.filter(Boolean).map(canonicalizeSubRuleForComparison)
        : [];
    return {
        name: String(source.name ?? '').trim(),
        enabled,
        activationWarning: warning,
        activationWarningEnabled: warningEnabled,
        subRules,
    };
}

