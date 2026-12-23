// Rule/input semantics only; no execution or persistence.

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

export function normalizeSubRuleGovernance(sub = {}) {
    const source = sub && typeof sub === 'object' ? sub : {};
    const channel = SUBRULE_CHANNELS.includes(source.channel) ? source.channel : 'both';
    const pickStrategy = SUBRULE_PICK_STRATEGIES.includes(source.pickStrategy) ? source.pickStrategy : 'random';
    const skipDialogue = source.skipDialogue === true;
    const clauseSurgery = source.clauseSurgery === true;
    const protectWords = parseProtectWordsInput(source.protectWords);

    const rawGate = source.densityGate && typeof source.densityGate === 'object' ? source.densityGate : {};
    const gateEnabled = rawGate.enabled === true;
    const minFloorHits = clampInteger(rawGate.minFloorHits, 2, 50, 3);
    const keepFirst = clampInteger(rawGate.keepFirst, 0, Math.max(0, minFloorHits - 1), 1);

    return {
        channel,
        pickStrategy,
        skipDialogue,
        clauseSurgery,
        protectWords,
        densityGate: {
            enabled: gateEnabled,
            minFloorHits,
            keepFirst,
        },
    };
}

export function hasAdvancedGovernance(sub = {}) {
    const gov = normalizeSubRuleGovernance(sub);
    return gov.channel !== 'both'
        || gov.pickStrategy !== 'random'
        || gov.skipDialogue
        || gov.clauseSurgery
        || gov.protectWords.length > 0
        || gov.densityGate.enabled;
}

export function applyGovernanceToSubRule(sub, rawGovernance = {}) {
    if (!sub || typeof sub !== 'object') return sub;
    const gov = normalizeSubRuleGovernance(rawGovernance);

    if (gov.channel !== 'both') sub.channel = gov.channel;
    else delete sub.channel;

    if (gov.pickStrategy !== 'random') sub.pickStrategy = gov.pickStrategy;
    else delete sub.pickStrategy;

    if (gov.skipDialogue) sub.skipDialogue = true;
    else delete sub.skipDialogue;

    if (gov.clauseSurgery) sub.clauseSurgery = true;
    else delete sub.clauseSurgery;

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

    return sub;
}

