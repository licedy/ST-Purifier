import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildFlavorWorkshopRulePack, DEFAULT_PURIFIER_PRESET_NAME } from '../src/governance/flavorPresets.js';
import { buildHitSentenceContext } from '../src/governance/clauseSurgery.js';
import { obfuscateMatchedWord } from '../src/governance/obfuscate.js';
import { scanGovernanceRadar } from '../src/governance/radar.js';
import {
    getFloorPinState,
    incrementFloorHitSwapOffset,
    setFloorHitManualEdit,
    toggleFloorIgnoredFingerprint,
    clearFloorPins,
} from '../src/governance/floorPins.js';
import {
    applyScopedCompiledReplacements,
    compileProcessors,
    inspectScopedFloorGovernance,
    previewSingleSubRuleOnSample,
    warmActiveRuleDependencies,
} from '../src/rules/engine.js';
import { markRegexDirty } from '../src/rules/state.js';
import { applyGovernanceToSubRule, expandWeightedReplacements, inferSubRuleOperator } from '../src/rules/model.js';
import { describePresetContentChanges } from '../src/presets/application.js';
import { buildPresetEntry } from '../src/presets/model.js';
import { collectAiMatches, collectCrossFloorAiMatches } from '../src/aiRewrite/matching.js';
import { buildAiRewriteGenerateRawConfig } from '../src/aiRewrite/generation.js';
import { buildFullPassagePromptPlan } from '../src/aiRewrite/planning.js';
import { parseAndRestoreFullPassageResponse } from '../src/aiRewrite/response.js';
import { aiRewriteState, getFloorAiRewriteStatus, setFloorAiRewriteStatus, clearFloorAiRewriteStatuses } from '../src/aiRewrite/state.js';
import { clearAiRewriteStatusToast, notifyAiRewriteProgress, terminateAiRewriteForFloor } from '../src/aiRewrite/runtime.js';
import { snapshotAiRewriteTaskSettings, isSameAiRewriteTask } from '../src/aiRewrite/task.js';
import { detectViewportLayout } from '../src/ui/shell.js';
import { computeFloorDiagnosticSummary, ensureMessageFloorBadge, materializeFloorBadgeBody } from '../src/governance/floorBadge.js';
import { applyPromptChannelToMessages } from '../src/governance/promptChannel.js';
import { resolveCrossFloorConfig, scanCrossFloorRepeats, maskCrossFloorRepeatsForPrompt } from '../src/governance/crossFloorRadar.js';
import { resolveAiGuardConfig, validateAndGuardAiReplacements } from '../src/governance/aiGuard.js';
import { initAppContext } from '../src/host/appContext.js';
import { defaultSettings, extensionName } from '../src/settings/defaults.js';
import {
    performGlobalChatMaintenance,
    performIncrementalCleanse,
    reconcileFloorAtIndex,
    reconcileTrackedChatFloors,
    toggleFloorRevertAtIndex,
} from '../src/chat/cleanse.js';
import {
    TAVERN_HELPER_RENDER_MESSAGE_EVENT,
    refreshMessageDisplay,
    resetDisplayRefreshRuntimeState,
    usesManagedTauriTavernChatSurface,
} from '../src/chat/display.js';
import {
    containsCustomStatusBarSourceTag,
    hasUnmountedHtmlDocumentPre,
    pruneExternalStatusBarsBeforeRefresh,
    reconcileDuplicateStatusBarsInMessage,
} from '../src/dom/message.js';
import { containsRichTemplateMarkup, hasMountedRichStatusBarDom } from '../src/dom/streaming.js';

const baseScopeSettings = {
    twoLevelScopeMigrated: true,
    targetScopeTags: [{ tagName: 'context', enabled: true }],
    scopeTags: [{ tagName: 'status', enabled: true }],
    scopeExcludePatterns: [{ pattern: 'image###[\\s\\S]*?###', enabled: true }],
};

test('Operator 1 (clause_surgery): excises short somatic clichés, forward-inherits subject, promotes sentence-end period, and protects transitive action clauses', () => {
    const rules = [{
        name: '分句手术测试',
        enabled: true,
        subRules: [
            {
                operator: 'clause_surgery',
                mode: 'text',
                rewriteMode: 'program',
                enabled: true,
                targets: ['指节泛白', '指节发白'],
                replacements: [''],
                skipDialogue: true,
                clauseSurgery: true,
                maxClauseLen: 18,
                guardChars: ['着', '把', '被', '像', '对', '往', '朝', '落', '到'],
                skeletons: [
                    {
                        id: 'knuckle-white',
                        pattern: '(指节|指骨) + (微微|隐隐)? + (泛白|发白)',
                        enabled: true,
                    },
                ],
            },
            {
                operator: 'clause_surgery',
                mode: 'text',
                rewriteMode: 'program',
                enabled: true,
                targets: ['喉结滚动'],
                replacements: [''],
                skipDialogue: true,
                clauseSurgery: true,
                maxClauseLen: 18,
                guardChars: ['着', '把', '被', '像', '对', '往', '朝', '落', '到'],
                skeletons: [
                    {
                        id: 'throat-roll',
                        pattern: '(喉结|喉头) + (上下|轻轻)? + (滚动|滑动|一滚)',
                        enabled: true,
                    },
                ],
            },
        ],
    }];

    assert.equal(inferSubRuleOperator(rules[0].subRules[0]), 'clause_surgery');
    const { dataProcessors } = compileProcessors(rules, { channel: 'display' });

    // 1. Forward subject inheritance (stripping possessive 的): "他的指节微微泛白，转身走了。" -> "他转身走了。"
    assert.equal(
        applyScopedCompiledReplacements('<context>他的指节微微泛白，转身走了。</context>', dataProcessors, baseScopeSettings),
        '<context>他转身走了。</context>',
    );

    // 2. Sentence-final comma-to-period promotion: "他收回手，指节微微泛白。" -> "他收回手。"
    assert.equal(
        applyScopedCompiledReplacements('<context>他收回手，指节微微泛白。</context>', dataProcessors, baseScopeSettings),
        '<context>他收回手。</context>',
    );

    // 3. Guard chars (着/把) protect real transitive plot clauses from excision
    assert.equal(
        applyScopedCompiledReplacements('<context>他喉结上下滚动着把苦酒咽了下去。</context>', dataProcessors, baseScopeSettings),
        '<context>他喉结上下滚动着把苦酒咽了下去。</context>',
    );

    // 4. Dialogue quotes & protected child tags remain untouched
    assert.equal(
        applyScopedCompiledReplacements('<context>“你的指节泛白了。”<status>指节泛白</status></context>', dataProcessors, baseScopeSettings),
        '<context>“你的指节泛白了。”<status>指节泛白</status></context>',
    );

    // 5. Toggling individual skeleton OFF disables that skeleton combination without deleting the rule
    const disabledSkeletonRules = structuredClone(rules);
    disabledSkeletonRules[0].subRules[0].skeletons[0].enabled = false;
    disabledSkeletonRules[0].subRules[0].targets = [];
    const { dataProcessors: disabledProcs } = compileProcessors(disabledSkeletonRules, { channel: 'display' });
    assert.equal(
        applyScopedCompiledReplacements('<context>他的指节微微泛白，转身走了。</context>', disabledProcs, baseScopeSettings),
        '<context>他的指节微微泛白，转身走了。</context>',
    );
});

test('Operators 2~5 (word_delete, pattern_unwrap, hash_pool, obfuscate): execute cleanly without synonym cliché bloat', () => {
    // Offline obfuscation modes via bundled vendor/pinyin-pro
    assert.equal(obfuscateMatchedWord('敏感词', { mode: 'separator_dot', separator: '·' }), '敏·感·词');
    assert.equal(obfuscateMatchedWord('测试', { mode: 'pinyin_plain' }), 'ceshi');
    assert.equal(obfuscateMatchedWord('测试', { mode: 'pinyin_initial' }), 'cs');
    const mixed = obfuscateMatchedWord('违禁', { mode: 'homophone_mix' });
    assert.ok(mixed.startsWith('违') && mixed.length > 1 && mixed !== '违禁');

    const rules = [{
        name: '综合算子验证',
        enabled: true,
        subRules: [
            {
                operator: 'word_delete',
                mode: 'text',
                rewriteMode: 'program',
                enabled: true,
                targets: ['不自觉地', '微不可察地'],
                replacements: [''],
                clauseSurgery: true,
                skipDialogue: true,
            },
            {
                operator: 'pattern_unwrap',
                mode: 'regex',
                rewriteMode: 'program',
                enabled: true,
                targets: ['某种名为[“"]([^”"]+)[”"]的情绪'],
                replacements: ['$1'],
                skipDialogue: true,
            },
            {
                operator: 'hash_pool',
                mode: 'text',
                rewriteMode: 'program',
                enabled: true,
                targets: ['那儿'],
                replacements: ['那里', '那边'],
                pickStrategy: 'hash',
                skipDialogue: true,
            },
            {
                operator: 'obfuscate',
                mode: 'text',
                rewriteMode: 'program',
                enabled: true,
                targets: ['违禁词'],
                replacements: [],
                obfuscateMode: 'separator_dot',
                obfuscateSeparator: '·',
                skipDialogue: false,
            },
        ],
    }];

    const { dataProcessors } = compileProcessors(rules, { channel: 'display' });
    const raw = '<context>他站在那儿，手指不自觉地扣紧袖口，心底涌起某种名为“嫉妒”的情绪，避开了违禁词。</context>';
    const out = applyScopedCompiledReplacements(raw, dataProcessors, baseScopeSettings, { hashSeed: 'floor-4' });

    assert.ok(!out.includes('那儿'));
    assert.ok(out.includes('站在那里') || out.includes('站在那边'));
    assert.ok(!out.includes('不自觉地'));
    assert.ok(out.includes('心底涌起嫉妒，'));
    assert.ok(out.includes('违·禁·词'));
});

test('Default out-of-the-box pack purifies #4 composite prose and flags soft clichés as non-destructive monitoring capsules + manual AI polish targets', () => {
    assert.equal(DEFAULT_PURIFIER_PRESET_NAME, '净化工坊·默认全能规则集');
    const pack = buildFlavorWorkshopRulePack();
    const settings = {
        ...baseScopeSettings,
        rules: pack,
        aiRewrite: { xmlScopeTag: 'context' },
    };
    const { dataProcessors } = compileProcessors(pack, { channel: 'display' });

    const floor4Raw = '<context>他站在那儿隔了半步，手指不自觉地扣紧袖口，指节微微泛白，猛地抬头。安静的房间里只有钟表的滴答声，月光从指缝漏下。image###指节泛白，那儿###</context>';
    const purified = applyScopedCompiledReplacements(floor4Raw, dataProcessors, settings, { hashSeed: 'floor-4' });

    // 1. Dialect "那儿", micro-quantifier "半步", hollow adverb "不自觉地", abrupt "猛地", and standalone cliché clause "指节微微泛白" are purified
    assert.ok(!purified.includes('站在那儿'));
    assert.ok(!purified.includes('不自觉地'));
    assert.ok(!purified.includes('指节微微泛白'));
    assert.ok(!purified.includes('指节绷得泛白'), 'must never replace somatic clichés with synonym clichés');
    // 2. Protected image###...### block remains untouched
    assert.ok(purified.includes('image###指节泛白，那儿###'));
    // 3. Soft clichés ("安静的房间里只有钟表的滴答声" and "指缝") remain intact in prose without destructive deletion
    assert.ok(purified.includes('安静的房间里只有钟表的滴答声'));
    assert.ok(purified.includes('月光从指缝漏下'));

    // 4. Radar scan surfaces both soft clichés as monitor capsules
    const radar = scanGovernanceRadar(purified, settings);
    assert.ok(radar.monitorHits >= 2);
    assert.ok(radar.items.some((item) => item.matchedText.includes('安静的') || item.matchedText.includes('声')));
    assert.ok(radar.items.some((item) => item.matchedText === '指缝'));

    // 5. Unified 智能改写: matches surface in 智能监控 when auto AI is off AND are collected in 1 pass when auto or manual AI rewrite runs
    const unifiedMatches = collectAiMatches(purified, settings, settings.aiRewrite, { styleMode: 'targeted' });
    assert.ok(unifiedMatches.length >= 2);
    assert.ok(unifiedMatches.some((m) => m.matchedText === '指缝'));
});

test('Live baseline-driven historical floor runtime & per-hit drawer pins (放行 / ↻ 换词 / 手改 / 撤回本楼)', () => {
    // Minimal DOM/jQuery stub for headless floor maintenance tests
    const stubProxy = new Proxy({ length: 0 }, {
        get(target, prop) {
            if (prop === 'length') return 0;
            if (prop === 'hasClass' || prop === 'is') return () => false;
            if (prop === 'get') return () => [];
            return () => stubProxy;
        },
    });
    globalThis.$ = () => stubProxy;
    globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };

    const settings = structuredClone(defaultSettings);
    settings.logLevel = 0;
    settings.trackedDiffMessages = 8;
    settings.cjkPunctuationNormalizeEnabled = false;
    settings.punctuationGovernanceEnabled = false;
    settings.targetScopeTags = [{ tagName: 'context', enabled: true }];
    settings.scopeTags = [{ tagName: 'status', enabled: true }];
    settings.scopeExcludePatterns = [];
    settings.rules = [
        {
            name: '实时投影测试',
            enabled: true,
            subRules: [
                {
                    operator: 'clause_surgery',
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['指节泛白'],
                    replacements: [''],
                    clauseSurgery: true,
                    skipDialogue: true,
                    maxClauseLen: 18,
                    skeletons: [{ id: 's1', pattern: '指节 + 微微? + 泛白', enabled: true }],
                },
                {
                    operator: 'hash_pool',
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['那儿'],
                    replacements: ['那里', '那边', '那处'],
                    pickStrategy: 'hash',
                    skipDialogue: true,
                },
            ],
        },
    ];

    const baselineMes = '<context>他站在那儿，指节微微泛白。</context>';
    const chat = [
        { is_user: true, mes: '你好' },
        { is_user: false, mes: baselineMes, swipes: [baselineMes], swipe_id: 0 },
    ];

    initAppContext({
        chat,
        extension_settings: { [extensionName]: settings },
        saveSettingsDebounced: () => {},
        saveChatDebounced: () => {},
        getSillyTavernContext: () => ({ chat }),
    });

    // 1. Explicit baseline maintenance immediately establishes baseline & purifies tracked floor #1
    performGlobalChatMaintenance({ establishBaseline: true });
    assert.ok(!chat[1].mes.includes('指节微微泛白'));
    assert.ok(!chat[1].mes.includes('那儿'));

    // 2. Inspect floor hits against baseline (per-swipe hashSeed)
    const inspection1 = inspectScopedFloorGovernance(baselineMes, settings, {
        channel: 'display',
        hashSeed: 'floor-1:swipe:0',
        floorPins: getFloorPinState(chat[1]),
    });
    assert.equal(inspection1.hits.length, 2);
    const clauseHit = inspection1.hits.find((h) => h.operator === 'clause_surgery');
    const poolHit = inspection1.hits.find((h) => h.operator === 'hash_pool');
    assert.ok(clauseHit && poolHit);
    assert.equal(poolHit.canSwap, true);

    // 3. Per-hit ↻ 换词 (incrementFloorHitSwapOffset) rotates candidate deterministically on live re-projection
    const beforePoolReplacement = poolHit.replacementText;
    incrementFloorHitSwapOffset(chat[1], poolHit.fingerprint);
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: false });
    const inspectionAfterSwap = inspectScopedFloorGovernance(baselineMes, settings, {
        channel: 'display',
        hashSeed: 'floor-1:swipe:0',
        floorPins: getFloorPinState(chat[1]),
    });
    const swappedPoolHit = inspectionAfterSwap.hits.find((h) => h.fingerprint === poolHit.fingerprint);
    assert.notEqual(swappedPoolHit.replacementText, beforePoolReplacement);
    assert.ok(chat[1].mes.includes(swappedPoolHit.replacementText));

    // 4. Per-hit 手改 (setFloorHitManualEdit) overrides target with exact user wording
    setFloorHitManualEdit(chat[1], poolHit.fingerprint, '窗边');
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: false });
    assert.equal(chat[1].mes, '<context>他站在窗边。</context>');

    // 5. Per-hit 放行 (toggleFloorIgnoredFingerprint) restores just the excised clause while keeping other edits
    toggleFloorIgnoredFingerprint(chat[1], clauseHit.fingerprint);
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: false });
    assert.equal(chat[1].mes, '<context>他站在窗边，指节微微泛白。</context>');

    // 6. Toggling whole rule OFF immediately restores original baseline across tracked historical floors
    clearFloorPins(chat[1]);
    settings.rules[0].enabled = false;
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: false });
    assert.equal(chat[1].mes, baselineMes);

    // Re-enable rule -> re-purifies floor immediately
    settings.rules[0].enabled = true;
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: false });
    assert.ok(!chat[1].mes.includes('指节微微泛白'));

    // 7. Whole-floor 撤回本楼 / 恢复净化 toggles cleanly
    assert.equal(toggleFloorRevertAtIndex(1), true);
    assert.equal(chat[1].mes, baselineMes);
    assert.equal(toggleFloorRevertAtIndex(1), true);
    assert.ok(!chat[1].mes.includes('指节微微泛白'));
});

test('Manual AI 润色本楼 collects cross-floor repeat motifs + channel:monitor program rules while respecting ignored capsules', () => {
    const settings = {
        ...baseScopeSettings,
        crossFloorRadarEnabled: true,
        aiRewrite: { xmlScopeTag: 'context' },
        rules: [
            {
                name: '自定义仅监测规则（program 模式）',
                enabled: true,
                subRules: [
                    {
                        enabled: true,
                        mode: 'text',
                        rewriteMode: 'program',
                        governance: { channel: 'monitor' },
                        targets: ['琥珀色微光'],
                        replacements: [''],
                    },
                ],
            },
        ],
    };

    const chat = [
        { is_user: false, mes: '<context>他在网球场吊儿郎当地晃着球拍，轻得像在说一件特别日常的事。</context>' },
        { is_user: true, mes: '你认真点。' },
        { is_user: false, mes: '<context>窗边漏进一抹琥珀色微光。他低头看着你，轻得像在说一件特别日常的事。</context>' },
    ];

    // 1. Monitor-channel rule with rewriteMode:'program' is still collected when includeMonitor:true
    const ruleMatches = collectAiMatches(chat[2].mes, settings, settings.aiRewrite, { includeMonitor: true });
    assert.equal(ruleMatches.length, 1);
    assert.equal(ruleMatches[0].matchedText, '琥珀色微光');

    // 2. Cross-floor motif repeat is collected for manual AI polish even when zero single-floor AI rules match
    const crossMatches = collectCrossFloorAiMatches(chat[2].mes, chat, 2, settings, settings.aiRewrite);
    assert.ok(crossMatches.length >= 1);
    assert.ok(crossMatches.some((m) => m.matchedText.includes('轻得像在说一件特别日常的事')));

    // 3. Ignoring the cross-floor capsule excludes it from manual AI polish
    const report = scanCrossFloorRepeats(chat, 2, settings);
    const allIgnored = new Set(report.items.map((it) => it.fingerprint));
    const afterIgnore = collectCrossFloorAiMatches(chat[2].mes, chat, 2, settings, settings.aiRewrite, {
        ignoredFingerprints: allIgnored,
    });
    assert.equal(afterIgnore.length, 0);
});

test('Multi-swipe isolation: independent Swipe X/Y summaries, per-swipe pins, and simultaneous inactive swipe re-projection', () => {
    const settings = structuredClone(defaultSettings);
    settings.logLevel = 0;
    settings.trackedDiffMessages = 8;
    settings.cjkPunctuationNormalizeEnabled = false;
    settings.punctuationGovernanceEnabled = false;
    settings.targetScopeTags = [{ tagName: 'context', enabled: true }];
    settings.scopeTags = [];
    settings.scopeExcludePatterns = [];
    settings.rules = [
        {
            name: '多Swipe测试',
            enabled: true,
            subRules: [
                {
                    operator: 'word_delete',
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['不自觉地'],
                    replacements: [''],
                    skipDialogue: true,
                },
            ],
        },
    ];

    const swipe0Raw = '<context>第一页：他不自觉地退后一步。</context>';
    const swipe1Raw = '<context>第二页：她不自觉地握紧衣角。</context>';
    const msg = {
        is_user: false,
        mes: swipe0Raw,
        swipes: [swipe0Raw, swipe1Raw],
        swipe_id: 0,
    };
    const chat = [{ is_user: true, mes: '开始' }, msg];

    initAppContext({
        chat,
        extension_settings: { [extensionName]: settings },
        saveSettingsDebounced: () => {},
        saveChatDebounced: () => {},
        getSillyTavernContext: () => ({ chat }),
    });

    // Establish baseline on Swipe 1/2 (swipe_id = 0)
    performGlobalChatMaintenance({ establishBaseline: true });
    assert.equal(msg.mes, '<context>第一页：他退后一步。</context>');
    assert.equal(msg.swipes[0], '<context>第一页：他退后一步。</context>');
    const sum0 = computeFloorDiagnosticSummary(chat, 1, settings);
    assert.equal(sum0.branchKey, 'swipe:0');
    assert.equal(sum0.swipeIndex, 0);
    assert.equal(sum0.swipeCount, 2);
    assert.equal(sum0.activeRuleHitCount, 1);

    // Pin manual edit ONLY on Swipe 1/2
    setFloorHitManualEdit(msg, sum0.ruleHits[0].fingerprint, '悄悄地', 'swipe:0');
    reconcileFloorAtIndex(1, { forceRecompute: true, refreshDom: false });
    assert.equal(msg.mes, '<context>第一页：他悄悄地退后一步。</context>');

    // Flip to Swipe 2/2 (swipe_id = 1) and baseline it
    msg.swipe_id = 1;
    msg.mes = msg.swipes[1];
    reconcileFloorAtIndex(1, { establishBaseline: true, forceRecompute: false, refreshDom: false });
    assert.equal(msg.mes, '<context>第二页：她握紧衣角。</context>');
    const sum1 = computeFloorDiagnosticSummary(chat, 1, settings);
    assert.equal(sum1.branchKey, 'swipe:1');
    assert.equal(sum1.swipeIndex, 1);
    assert.equal(sum1.swipeCount, 2);
    // Swipe 2/2 must NOT inherit Swipe 1/2's manual edit
    assert.equal(sum1.pinMutationCount, 0);

    // Toggling the rule OFF while viewing Swipe 2/2 also restores inactive Swipe 1/2's swipes[0] cleanly
    clearFloorPins(msg, 'swipe:0');
    settings.rules[0].enabled = false;
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: false });
    assert.equal(msg.mes, swipe1Raw);
    assert.equal(msg.swipes[1], swipe1Raw);
    assert.equal(msg.swipes[0], swipe0Raw);
});

test('v1.3.0: Semantic preset change detection eliminates false alarms on revert and lists concrete change items', () => {
    const savedRules = [
        {
            name: '程度副词瘦身',
            subRules: [
                { mode: 'text', targets: ['不自觉地', '稍微'], replacements: [''], skipDialogue: true },
            ],
        },
    ];
    const presetEntry = buildPresetEntry(savedRules, {});

    // Toggling off then back on, plus explicit default properties (enabled: true, rewriteMode: 'program', operator: 'word_delete'), causes ZERO false alarm
    const workingRules = structuredClone(savedRules);
    workingRules[0].enabled = false;
    assert.deepEqual(describePresetContentChanges(workingRules, presetEntry), ['停用了「程度副词瘦身」']);

    workingRules[0].enabled = true;
    workingRules[0].subRules[0].enabled = true;
    workingRules[0].subRules[0].rewriteMode = 'program';
    workingRules[0].subRules[0].operator = 'word_delete';
    workingRules[0].subRules[0].isEditing = false;
    assert.deepEqual(describePresetContentChanges(workingRules, presetEntry), []);

    // Real mutation produces concise human-readable reason
    workingRules[0].subRules[0].targets.push('莫名地');
    assert.deepEqual(describePresetContentChanges(workingRules, presetEntry), ['修改了「程度副词瘦身」']);
});

test('v1.3.0: Hybrid aiUpgrade rules execute local program fallback immediately AND match on originalMes when AI rewrite runs', () => {
    const hybridSub = {
        mode: 'text',
        rewriteMode: 'program',
        targets: ['不自觉地'],
        replacements: [''],
        aiPromptTemplate: '改写为具体动作细节',
        enabled: true,
    };
    applyGovernanceToSubRule(hybridSub, {
        operator: 'word_delete',
        channel: 'both',
        skipDialogue: true,
        clauseSurgery: true,
        aiUpgrade: true,
    });
    const rules = [{ name: '混合算子组', enabled: true, subRules: [hybridSub] }];
    const settings = { ...baseScopeSettings, rules, aiRewrite: { xmlScopeTag: 'context' } };

    // 1. When AI rewrite is off, local program pass purifies immediately
    const { dataProcessors } = compileProcessors(rules, { channel: 'display' });
    const raw = '<context>他不自觉地退后了半步。</context>';
    assert.equal(
        applyScopedCompiledReplacements(raw, dataProcessors, settings),
        '<context>他退后了半步。</context>',
    );

    // 2. When AI rewrite runs against originalMes, collectAiMatches collects the hybrid rule with handledByProgramPass: true
    const aiMatches = collectAiMatches(raw, settings, settings.aiRewrite, { includeMonitor: false });
    assert.equal(aiMatches.length, 1);
    assert.equal(aiMatches[0].matchedText, '不自觉地');
    assert.equal(aiMatches[0].handledByProgramPass, true);
    assert.equal(aiMatches[0].aiPromptTemplate, '改写为具体动作细节');
});

test('v1.3.0: Cross-floor motif repeat elastically relocates onto originalMes across local word_delete gaps without spanning clause boundaries', () => {
    const settings = {
        ...baseScopeSettings,
        crossFloorRadarEnabled: true,
        aiRewrite: { xmlScopeTag: 'context' },
        rules: [
            {
                name: '副词删减',
                enabled: true,
                subRules: [
                    {
                        operator: 'word_delete',
                        mode: 'text',
                        rewriteMode: 'program',
                        enabled: true,
                        targets: ['稍微'],
                        replacements: [''],
                    },
                ],
            },
        ],
    };

    const prevMes = '<context>灯光暗下，他的拇指重新开始揉着眉心。</context>';
    const currentOriginalMes = '<context>沉默片刻，他的拇指稍微重新开始揉着眉心。</context>';
    const currentPurifiedMes = '<context>沉默片刻，他的拇指重新开始揉着眉心。</context>';

    const chat = [
        { is_user: false, mes: prevMes },
        { is_user: true, mes: '继续' },
        {
            is_user: false,
            mes: currentPurifiedMes,
            extra: { st_purifier: { originalMes: currentOriginalMes } },
        },
    ];

    // Even though sourceText is currentOriginalMes (which contains "稍微" in the middle), elastic intra-clause matching relocates the motif cleanly!
    const matches = collectCrossFloorAiMatches(currentOriginalMes, chat, 2, settings, settings.aiRewrite);
    assert.ok(matches.length >= 1);
    assert.ok(matches.some((m) => m.matchedText.includes('他的拇指稍微重新开始揉')));
    assert.ok(matches.every((m) => !/[，。！？]/.test(m.matchedText)), 'elastic motif span must never cross clause delimiters');
});

test('v1.3.0: Floor inspection & radar expose (ruleIndex, subRuleIndex) jump coordinates and previewSingleSubRuleOnSample runs live single-sentence preview', () => {
    const rules = [
        {
            name: '第一组',
            enabled: true,
            subRules: [
                { operator: 'word_delete', mode: 'text', targets: ['微不可察地'], replacements: [''], enabled: true },
                { operator: 'hash_pool', mode: 'text', targets: ['那儿'], replacements: ['那里'], enabled: true },
            ],
        },
        {
            name: '第二组监测',
            enabled: true,
            subRules: [
                { operator: 'monitor_only', mode: 'text', targets: ['指缝'], replacements: [], enabled: true },
            ],
        },
    ];
    const settings = { ...baseScopeSettings, rules };
    const sample = '<context>他站在那儿，指缝漏下月光。</context>';

    const inspection = inspectScopedFloorGovernance(sample, settings, { channel: 'display', hashSeed: 'jump-test' });
    assert.equal(inspection.hits.length, 1);
    assert.equal(inspection.hits[0].ruleIndex, 0);
    assert.equal(inspection.hits[0].subRuleIndex, 1);

    const radar = scanGovernanceRadar(inspection.text, settings);
    const monitorHit = radar.items.find((it) => it.matchedText === '指缝');
    assert.ok(monitorHit);
    assert.equal(monitorHit.ruleIndex, 1);
    assert.equal(monitorHit.subRuleIndex, 0);

    // Live single-sentence modal preview
    const liveDel = previewSingleSubRuleOnSample('他微不可察地叹了口气。', rules[0].subRules[0], settings);
    assert.equal(liveDel.changed, true);
    assert.equal(liveDel.outputText, '他叹了口气。');
    assert.equal(liveDel.hitCount, 1);

    const liveMon = previewSingleSubRuleOnSample('月光从指缝漏下。', rules[1].subRules[0], settings);
    assert.equal(liveMon.changed, false);
    assert.equal(liveMon.hitCount, 1);
    assert.ok(liveMon.statusNote.includes('指缝'));
});

test('v1.4.0: Weighted candidate pool (词*权重 & repeated entries) silently keeps original without noisy A->A hits and rotates unique candidates on swap', () => {
    // 1. Shorthand multiplier expansion (text mode) and preservation in regex mode
    assert.deepEqual(expandWeightedReplacements(['一会儿*3', '片刻'], 'text'), ['一会儿', '一会儿', '一会儿', '片刻']);
    assert.deepEqual(expandWeightedReplacements(['一会儿×2', '半晌'], 'simple'), ['一会儿', '一会儿', '半晌']);
    assert.deepEqual(expandWeightedReplacements(['$1*3'], 'regex'), ['$1*3']);

    // 2. Live preview reports approximate rewrite probability when pool contains original word
    const weightedSub = {
        operator: 'hash_pool',
        mode: 'text',
        rewriteMode: 'program',
        enabled: true,
        targets: ['一会儿'],
        replacements: ['一会儿*3', '片刻'],
        pickStrategy: 'hash',
        skipDialogue: true,
    };
    const preview = previewSingleSubRuleOnSample('他等了一会儿，起身离开了。', weightedSub, baseScopeSettings);
    assert.ok(preview.statusNote.includes('25%'), `expected ~25% note, got: ${preview.statusNote}`);

    // 3. Silent keep-original: across 12 distinct seeds, draws of '一会儿' leave text unchanged and record ZERO noisy A->A hit;
    //    draws of '片刻' record 1 hit with canSwap === true and swapOffset rotates cleanly among deduplicated unique options.
    const rules = [{ name: '权重词池测试', enabled: true, subRules: [weightedSub] }];
    const settings = { ...baseScopeSettings, rules };
    let keptOriginalSilently = 0;
    let replacedWithAlternate = 0;
    let sampleReplacedSeed = '';
    for (let i = 0; i < 40; i++) {
        const seed = `weighted-seed-${i}`;
        const insp = inspectScopedFloorGovernance('<context>他等了一会儿才开口。</context>', settings, {
            channel: 'display',
            hashSeed: seed,
        });
        if (insp.text.includes('一会儿')) {
            assert.equal(insp.hits.length, 0, 'drawing original word must not record a noisy A->A hit');
            keptOriginalSilently += 1;
        } else {
            assert.ok(insp.text.includes('片刻'));
            assert.equal(insp.hits.length, 1);
            assert.equal(insp.hits[0].canSwap, true);
            replacedWithAlternate += 1;
            if (!sampleReplacedSeed) sampleReplacedSeed = seed;
        }
    }
    assert.ok(keptOriginalSilently > 0, 'expected some seeds to keep original');
    assert.ok(replacedWithAlternate > 0, 'expected some seeds to replace with 片刻');

    // Swap on replaced hit rotates to the next unique candidate ('一会儿') without needing 3 clicks through duplicates
    const beforeSwap = inspectScopedFloorGovernance('<context>他等了一会儿才开口。</context>', settings, {
        channel: 'display',
        hashSeed: sampleReplacedSeed,
    });
    const fp = beforeSwap.hits[0].fingerprint;
    const afterSwap = inspectScopedFloorGovernance('<context>他等了一会儿才开口。</context>', settings, {
        channel: 'display',
        hashSeed: sampleReplacedSeed,
        floorPins: { swapOffsets: { [fp]: 1 }, ignoredFingerprints: [], manualEdits: {} },
    });
    assert.equal(afterSwap.text, '<context>他等了一会儿才开口。</context>');
});

test('v1.4.0: Full-passage AI rewrite mode freezes protected blocks, respects aiScope=full_passage gating, and validates restored response', () => {
    const targetedSmartRule = {
        operator: 'ai_rewrite',
        mode: 'text',
        rewriteMode: 'ai',
        enabled: true,
        targets: ['指缝'],
        replacements: [],
        aiScope: 'all',
        aiPromptTemplate: '避免滥用指缝',
    };
    const fullPassageOnlyRule = {
        operator: 'ai_rewrite',
        mode: 'text',
        rewriteMode: 'ai',
        enabled: true,
        targets: ['微微一震'],
        replacements: [],
        aiScope: 'full_passage',
        aiPromptTemplate: '整句重写心理反应',
    };
    const hybridFullOnlyRule = {
        operator: 'word_delete',
        mode: 'text',
        rewriteMode: 'program',
        enabled: true,
        targets: ['不自觉地'],
        replacements: [''],
        aiUpgrade: true,
        aiScope: 'full_passage',
        aiPromptTemplate: '全篇润色时顺手改顺动词',
    };

    const settings = {
        ...baseScopeSettings,
        rules: [{ name: '范围测试', enabled: true, subRules: [targetedSmartRule, fullPassageOnlyRule, hybridFullOnlyRule] }],
        aiRewrite: { xmlScopeTag: 'context', rewriteStyleMode: 'targeted' },
    };
    const raw = '<context>他心头微微一震，不自觉地垂眼，月光从指缝漏下。<status>HP:100 指缝</status>他停顿了片刻。image###微微一震###随后起身离开。</context>';

    // 1. Targeted mode only collects aiScope === 'all' rules
    const targetedMatches = collectAiMatches(raw, settings, settings.aiRewrite, { rewriteStyleMode: 'targeted' });
    assert.deepEqual(targetedMatches.map((m) => m.matchedText), ['指缝']);

    // 2. Full-passage mode collects all three (including full_passage-only smart rule and full_passage-only aiUpgrade rule)
    const fullMatches = collectAiMatches(
        raw,
        settings,
        { ...settings.aiRewrite, rewriteStyleMode: 'full_passage' },
        { rewriteStyleMode: 'full_passage' },
    );
    assert.equal(fullMatches.length, 3);

    // 3. Full-passage prompt plan freezes <status> and image###...### into [[BLAI_KEEP_k]] and highlights <issue>
    const { prompt, plan } = buildFullPassagePromptPlan(raw, fullMatches, settings, {
        ...settings.aiRewrite,
        rewriteStyleMode: 'full_passage',
        fullPassagePromptTemplate: '请整体润色文风\n{{rewriteRulesJson}}\n{{annotatedPassage}}',
    });
    assert.ok(plan);
    assert.equal(plan.placeholders.length, 2);
    assert.equal(plan.issueCount, 3);
    assert.ok(prompt.includes('[[BLAI_KEEP_0]]'));
    assert.ok(prompt.includes('[[BLAI_KEEP_1]]'));
    assert.ok(!prompt.includes('HP:100'));
    assert.ok(prompt.includes('<issue'));

    // 4. Valid response restores protected blocks verbatim and strips stray <issue> tags
    const fakeAiOutput = '<polished>他胸口骤然一紧，垂下眼帘，月色正顺着掌缘斜落下来。[[BLAI_KEEP_0]]他静默了片刻。[[BLAI_KEEP_1]]随后转身离去。</polished>';
    const restored = parseAndRestoreFullPassageResponse(fakeAiOutput, plan);
    assert.ok(restored.startsWith('<context>'));
    assert.ok(restored.endsWith('</context>'));
    assert.ok(restored.includes('<status>HP:100 指缝</status>'));
    assert.ok(restored.includes('image###微微一震###'));

    // 5. Response dropping a frozen placeholder throws safely
    const brokenAiOutput = '<polished>他胸口骤然一紧，垂下眼帘。[[BLAI_KEEP_0]]随后转身离去。</polished>';
    assert.throws(
        () => parseAndRestoreFullPassageResponse(brokenAiOutput, plan),
        (err) => String(err?.message || '').includes('占位符'),
    );
});

test('v1.4.0: Global governance parameters (Cross-Floor & AI Oil Guard) and 4-state floor AI polish status tracking', () => {
    // 1. Cross-floor custom config: disabling motifs or raising minMotifLen filters detections; disabling promptMaskEnabled preserves history
    const chat = [
        { is_user: false, mes: '<context>他停下脚步，抬眼望向窗外阴沉的天色。</context>' },
        { is_user: true, mes: '继续' },
        { is_user: false, mes: '<context>他停下脚步，抬眼望向窗外阴沉的天色，又转身倒了杯水。</context>' },
    ];
    const cfgOff = resolveCrossFloorConfig({
        crossFloorConfig: { windowSize: 3, minMotifLen: 8, detectOpening: false, detectClosing: false, detectMotifs: false, promptMaskEnabled: false },
    });
    assert.equal(cfgOff.windowSize, 3);
    assert.equal(cfgOff.minMotifLen, 8);
    const reportOff = scanCrossFloorRepeats(chat, 2, {
        ...baseScopeSettings,
        crossFloorRadarEnabled: true,
        crossFloorConfig: cfgOff,
    });
    assert.equal(reportOff.items.length, 0);

    const promptMsgs = [
        { role: 'assistant', content: chat[0].mes },
        { role: 'user', content: chat[1].mes },
        { role: 'assistant', content: chat[2].mes },
    ];
    const maskedWhenDisabled = maskCrossFloorRepeatsForPrompt(promptMsgs, {
        ...baseScopeSettings,
        crossFloorRadarEnabled: true,
        crossFloorConfig: { promptMaskEnabled: false },
    });
    assert.equal(maskedWhenDisabled.modifiedCount, 0);
    assert.equal(promptMsgs[0].content, chat[0].mes);

    // 2. AI Guard custom oil patterns & toggle
    const guardCfg = resolveAiGuardConfig({
        aiGuardConfig: { checkOilPatterns: true, checkLength: false, sanitizeEmDash: true },
        aiGuardOilPatterns: ['自定义油词'],
    });
    assert.deepEqual(guardCfg.oilPatterns, ['自定义油词']);
    const orig = '他转过身。';
    const blocked = validateAndGuardAiReplacements(orig, [{ start: 0, end: orig.length, rewritten: '他带着自定义油词转过身。' }], {
        aiRewriteGuardEnabled: true,
        aiGuardConfig: guardCfg,
        aiGuardOilPatterns: ['自定义油词'],
    });
    assert.equal(blocked.rejectedCount, 1);
    assert.equal(blocked.replacements[0].rewritten, orig);

    const allowedWhenDisabled = validateAndGuardAiReplacements(orig, [{ start: 0, end: orig.length, rewritten: '他带着自定义油词转过身。' }], {
        aiRewriteGuardEnabled: true,
        aiGuardConfig: { checkOilPatterns: false },
        aiGuardOilPatterns: ['自定义油词'],
    });
    assert.equal(allowedWhenDisabled.rejectedCount, 0);
    assert.equal(allowedWhenDisabled.replacements[0].rewritten, '他带着自定义油词转过身。');

    // 3. 4-state floor AI rewrite status tracking with styleMode (idle -> running -> failed -> done)
    clearFloorAiRewriteStatuses();
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').status, 'idle');
    setFloorAiRewriteStatus('chat-1', 3, 'swipe:0', 'running', '', 'full_passage');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').status, 'running');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').styleMode, 'full_passage');
    setFloorAiRewriteStatus('chat-1', 3, 'swipe:0', 'failed', 'HTTP 429', 'targeted');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').status, 'failed');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').errorMessage, 'HTTP 429');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').styleMode, 'targeted');
    setFloorAiRewriteStatus('chat-1', 3, 'swipe:0', 'done', '', 'full_passage');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').status, 'done');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').styleMode, 'full_passage');
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').errorMessage, '');
    clearFloorAiRewriteStatuses();
    assert.equal(getFloorAiRewriteStatus('chat-1', 3, 'swipe:0').status, 'idle');

    // 4. v1.4.2: snapshotAiRewriteTaskSettings preserves rewriteStyleMode, fullPassagePromptTemplate & governance configs
    const snap = snapshotAiRewriteTaskSettings(
        {
            ...baseScopeSettings,
            rules: [],
            aiGuardConfig: { checkOilPatterns: false, checkLength: true },
            aiGuardOilPatterns: ['自定义油词'],
            crossFloorConfig: { windowSize: 6, includeInAiRewrite: false },
        },
        {
            enabled: true,
            rewriteStyleMode: 'full_passage',
            fullPassagePromptTemplate: '自定义全篇润色指令',
        },
    );
    assert.equal(snap.aiSettings.rewriteStyleMode, 'full_passage');
    assert.equal(snap.aiSettings.fullPassagePromptTemplate, '自定义全篇润色指令');
    assert.equal(snap.settings.aiGuardConfig.checkOilPatterns, false);
    assert.deepEqual(snap.settings.aiGuardOilPatterns, ['自定义油词']);
    assert.equal(snap.settings.crossFloorConfig.windowSize, 6);

    const msgRef = { mes: 'hello' };
    assert.equal(
        isSameAiRewriteTask(
            { automatic: false, messageRef: msgRef, branchKey: 'main', rewriteStyleMode: 'targeted' },
            { automatic: false, messageRef: msgRef, branchKey: 'main', rewriteStyleMode: 'full_passage' },
        ),
        false,
    );
});

test('v1.4.3: Full-passage disables json_object response_format, repairs literal \\n\\n/JSON outputs safely, and detects desktop/mobile dual layout', () => {
    // 1. buildAiRewriteGenerateRawConfig omits response_format for full_passage and keeps json_object for targeted
    const fullCfg = buildAiRewriteGenerateRawConfig('润色正文', { rewriteStyleMode: 'full_passage' }, 'gen-full');
    assert.equal('response_format' in fullCfg.custom_api.custom_include_body, false);

    const targetedCfg = buildAiRewriteGenerateRawConfig('局部改写', { rewriteStyleMode: 'targeted' }, 'gen-target');
    assert.deepEqual(targetedCfg.custom_api.custom_include_body.response_format, { type: 'json_object' });

    // 2. Full-passage response unescapes corrupted literal \n\n and unwraps JSON wrapper while keeping frozen placeholders intact
    const raw = '<context>第一段开头，他微微一震。\n\n<status>HP:100</status>\n\n第二段继续往前走。</context>';
    const { plan } = buildFullPassagePromptPlan(raw, [], baseScopeSettings, {
        rewriteStyleMode: 'full_passage',
        fullPassagePromptTemplate: '{{annotatedPassage}}',
    });
    assert.equal(plan.originalHasLiteralEscapedNewline, false);

    const corruptedLiteral = '<polished>第一段开头，他胸口一紧。\\n\\n[[BLAI_KEEP_0]]\\n\\n第二段稳步向前走去。</polished>';
    const repaired = parseAndRestoreFullPassageResponse(corruptedLiteral, plan);
    assert.ok(!repaired.includes('\\n'), 'literal \\n escapes must be converted to real newlines');
    assert.ok(repaired.includes('\n\n<status>HP:100</status>\n\n'), 'real paragraph breaks and protected block must be restored');

    const jsonWrapped = JSON.stringify({
        polished: '第一段开头，他眉峰微动。\n\n[[BLAI_KEEP_0]]\n\n第二段沿着长廊前行。',
    });
    const unwrapped = parseAndRestoreFullPassageResponse(jsonWrapped, plan);
    assert.equal(unwrapped, '<context>第一段开头，他眉峰微动。\n\n<status>HP:100</status>\n\n第二段沿着长廊前行。</context>');

    // 3. When original text legitimately contained literal \n, keep it intact
    const rawWithLiteral = '<context>日志格式：第一行\\n第二行，他微微一震。</context>';
    const { plan: literalPlan } = buildFullPassagePromptPlan(rawWithLiteral, [], baseScopeSettings, {
        rewriteStyleMode: 'full_passage',
        fullPassagePromptTemplate: '{{annotatedPassage}}',
    });
    assert.equal(literalPlan.originalHasLiteralEscapedNewline, true);
    const preserved = parseAndRestoreFullPassageResponse('<polished>日志格式：第一行\\n第二行，他抬起头。</polished>', literalPlan);
    assert.ok(preserved.includes('\\n'), 'legitimate literal \\n from original text must not be corrupted');

    // 4. Dual-layout breakpoint auto-detection (360px / 680px -> mobile, 681px / 1280px -> desktop)
    assert.equal(detectViewportLayout({ innerWidth: 360 }), 'mobile');
    assert.equal(detectViewportLayout({ innerWidth: 680 }), 'mobile');
    assert.equal(detectViewportLayout({ innerWidth: 681 }), 'desktop');
    assert.equal(detectViewportLayout({ innerWidth: 1280 }), 'desktop');
});

test('v1.4.4: Floor hits attach complete before/after sentenceContext for word replacement, word deletion, and clause surgery', () => {
    const prose = '窗外雨声渐密。她往后靠去，尾椎骨抵在温热的木栏上，又死死攥住了他的袖口。屋檐水珠连成一线。';
    const idx = prose.indexOf('尾椎骨');
    const sc = buildHitSentenceContext(prose, idx, idx + '尾椎骨'.length, '腰眼');
    assert.ok(sc);
    assert.equal(sc.beforePrefix, '她往后靠去，');
    assert.equal(sc.beforeMatch, '尾椎骨');
    assert.equal(sc.beforeSuffix, '抵在温热的木栏上，又死死攥住了他的袖口。');
    assert.equal(sc.afterReplacement, '腰眼');
    assert.equal(`${sc.afterPrefix}${sc.afterReplacement}${sc.afterSuffix}`, '她往后靠去，腰眼抵在温热的木栏上，又死死攥住了他的袖口。');

    // End-to-end via inspectScopedFloorGovernance
    const rules = [
        {
            name: '人体词汇',
            enabled: true,
            subRules: [
                { operator: 'hash_pool', mode: 'text', targets: ['尾椎骨'], replacements: ['腰眼'], enabled: true },
                { operator: 'word_delete', mode: 'text', targets: ['死死'], replacements: [''], enabled: true },
            ],
        },
    ];
    const inspected = inspectScopedFloorGovernance(`<context>${prose}</context>`, {
        ...baseScopeSettings,
        rules,
    });
    assert.equal(inspected.hits.length, 2);

    const replaceHit = inspected.hits.find((h) => h.matchedText === '尾椎骨');
    assert.ok(replaceHit?.sentenceContext);
    assert.equal(
        `${replaceHit.sentenceContext.beforePrefix}${replaceHit.sentenceContext.beforeMatch}${replaceHit.sentenceContext.beforeSuffix}`,
        '她往后靠去，尾椎骨抵在温热的木栏上，又死死攥住了他的袖口。',
    );
    assert.equal(
        `${replaceHit.sentenceContext.afterPrefix}${replaceHit.sentenceContext.afterReplacement}${replaceHit.sentenceContext.afterSuffix}`,
        '她往后靠去，腰眼抵在温热的木栏上，又死死攥住了他的袖口。',
    );

    const deleteHit = inspected.hits.find((h) => h.matchedText === '死死');
    assert.ok(deleteHit?.sentenceContext);
    assert.equal(deleteHit.sentenceContext.afterReplacement, '');
    assert.equal(
        `${deleteHit.sentenceContext.afterPrefix}${deleteHit.sentenceContext.afterSuffix}`,
        '她往后靠去，尾椎骨抵在温热的木栏上，又攥住了他的袖口。',
    );
});

test('v1.4.5: Streaming status-bar double-render guards & mobile modal checkbox CSS integrity', async () => {
    // 1. Rich status-bar DOM & HTML detectors catch newspaper / TavernHelper / iframe / style cards, not plain prose
    assert.equal(hasMountedRichStatusBarDom({ querySelector: () => null }), false);
    assert.equal(hasMountedRichStatusBarDom({ querySelector: (sel) => (sel.includes('newspaper') ? {} : null) }), true);
    assert.equal(containsRichTemplateMarkup('<p>普通正文段落。</p>'), false);
    assert.equal(containsRichTemplateMarkup('<div class="newspaper-status"><style>.newspaper-status{}</style></div>'), true);
    assert.equal(containsRichTemplateMarkup('<div class="TH-render"></div>'), true);
    assert.equal(containsRichTemplateMarkup('<iframe srcdoc="<html></html>"></iframe>'), true);

    // 2. refreshMessageDisplay strictly suppresses CHARACTER_MESSAGE_RENDERED when emitRenderedEvent === false
    //    (prevents newspaper status bar double-render during streaming-committed-final), while 'auto' still emits for post-hoc updates.
    const emitted = [];
    const updatedIndices = [];
    const mockChat = [{
        is_user: false,
        mes: '正文内容。\n<div class="newspaper"><html><style>.n{}</style></html></div>',
    }];
    const mockEventSource = {
        emit: (type, idx) => { emitted.push({ type, idx }); },
    };
    const mockEventTypes = {
        CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
        USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
        MESSAGE_UPDATED: 'MESSAGE_UPDATED',
    };
    initAppContext({
        chat: mockChat,
        eventSource: mockEventSource,
        event_types: mockEventTypes,
        updateMessageBlock: (idx) => { updatedIndices.push(idx); },
        getSillyTavernContext: () => ({
            chat: mockChat,
            eventSource: mockEventSource,
            eventTypes: mockEventTypes,
            updateMessageBlock: (idx) => { updatedIndices.push(idx); },
        }),
    });

    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (fn) => fn();
    try {
        refreshMessageDisplay(0, { emitRenderedEvent: false });
        await new Promise((r) => setTimeout(r, 0));
        assert.deepEqual(updatedIndices, [0]);
        assert.equal(emitted.length, 0, 'streaming finalization with emitRenderedEvent: false must NOT double-emit CHARACTER_MESSAGE_RENDERED');

        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 0));
        const charRendered = emitted.filter((e) => e.type === 'CHARACTER_MESSAGE_RENDERED');
        assert.equal(charRendered.length, 1, 'post-hoc template refresh with emitRenderedEvent: auto must emit CHARACTER_MESSAGE_RENDERED once');
        assert.equal(
            emitted.some((e) => e.type === TAVERN_HELPER_RENDER_MESSAGE_EVENT && e.idx === 0),
            true,
            'post-hoc template refresh also wakes JS-Slash-Runner via TH_REQUEST_RENDER_MESSAGE',
        );
    } finally {
        globalThis.requestAnimationFrame = prevRaf;
    }

    // 3. CSS regression guard: foundation.css must never apply bare .blai-modal-shell input sizing to checkboxes
    const foundationCss = readFileSync(new URL('../styles/foundation.css', import.meta.url), 'utf8');
    assert.doesNotMatch(
        foundationCss,
        /\.blai-modal-shell\s+input\s*,/,
        'foundation.css must exclude checkbox/radio/range from .blai-modal-shell input rules',
    );
    const responsiveCss = readFileSync(new URL('../styles/responsive.css', import.meta.url), 'utf8');
    assert.match(responsiveCss, /#blai-subrule-edit-modal\s+\.blai-subrule-gov-check\s+input\[type="checkbox"\]/);
    assert.match(responsiveCss, /#blai-purifier-popup\s+\.blai-gov-check-row\s+input\[type="checkbox"\]/);
    assert.match(responsiveCss, /#blai-purifier-popup\s+\.blai-clinic-skip-dialogue\s+input\[type="checkbox"\]/);
    assert.match(responsiveCss, /#blai-deep-clean-workspace\s+\.blai-deep-clean-choice\s+input\[type="checkbox"\]/);
    assert.match(responsiveCss, /appearance:\s*none\s*!important/);
});

test('v1.4.6: Floor hit inline grid, diff legend & smart monitor contrast, mobile swipe toolbar, and zero-scrollbar isolation', () => {
    const diffCss = readFileSync(new URL('../styles/diff.css', import.meta.url), 'utf8');
    const columnCss = readFileSync(new URL('../styles/column.css', import.meta.url), 'utf8');
    const responsiveCss = readFileSync(new URL('../styles/responsive.css', import.meta.url), 'utf8');

    // 1. Floor hit cards use 2-column horizontal grid so words and action buttons sit on the same row
    assert.match(diffCss, /\.blai-floor-hit-row\s*\{[\s\S]*?display:\s*grid\s*!important;[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto\s*!important;/);
    // 2. Smart monitor rows never use the broken nonexistent --bg-color white fallback
    assert.doesNotMatch(diffCss, /--bg-color/);
    // 3. Diff legend never collapses vertically inside flex modal card
    assert.match(diffCss, /\.blai-diff-legend\s*\{[\s\S]*?flex:\s*0\s+0\s+auto\s*!important;/);
    // 4. Desktop page-panel scrollbar rules in column.css are strictly gated behind @media (min-width: 681px)
    assert.match(columnCss, /@media\s*\(min-width:\s*681px\)\s*\{[\s\S]*?#blai-purifier-popup\.blai-app-shell\s+\.page-panel::-webkit-scrollbar/);
    // 5. Mobile home toolbar uses single-row horizontal swipe instead of ugly 2-line wrap
    assert.match(responsiveCss, /#blai-purifier-popup\s+\.blai-home-toolbar-actions,[\s\S]*?flex-wrap:\s*nowrap\s*!important;[\s\S]*?overflow-x:\s*auto\s*!important;/);
});

test('v1.4.7: Prevent newspaper/custom status-bar double render and orphaned .mes_block copy outside edit box', async () => {
    const newspaperMes = '<newspaper>\n07:42|2018.12.14|FRIDAY|南京·陵园路·公务车|阴冷/1°C|千重相思|有些话唱出来轻，听进去才知道重。|宁缺|71\n</newspaper>\n\n车窗外下着细雨，正文继续推进。';

    // 1. Custom status-bar source tag detection catches <newspaper> (even mid-stream unclosed),
    //    while keeping normal prose/reasoning wrappers (<think>, <content>) eligible for live streaming
    assert.equal(containsCustomStatusBarSourceTag(newspaperMes), true);
    assert.equal(containsCustomStatusBarSourceTag('<newspaper>\n07:42|2018.12.14'), true);
    assert.equal(containsCustomStatusBarSourceTag('<think>先思考一下剧情节奏</think>\n<content>正文内容。</content>'), false);
    assert.equal(containsRichTemplateMarkup('<pre><code class="language-html">&lt;style&gt;.card{}&lt;/style&gt;</code></pre>'), true);

    // Build a lightweight synthetic SillyTavern .mes / .mes_block DOM tree
    function makeEl(tagName, { className = '', textContent = '', style = {}, attrs = {} } = {}) {
        const el = {
            nodeType: 1,
            tagName: tagName.toUpperCase(),
            className,
            textContent,
            style: { ...style },
            childNodes: [],
            get children() { return this.childNodes.filter((n) => n.nodeType === 1); },
            parentElement: null,
            parentNode: null,
            getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
            matches: (sel) => {
                const classes = String(el.className || '').split(/\s+/).filter(Boolean);
                return sel.split(',').some((part) => {
                    const s = part.trim();
                    if (s.startsWith('.')) return classes.includes(s.slice(1));
                    return s.toLowerCase() === el.tagName.toLowerCase();
                });
            },
            querySelector: (sel) => {
                for (const child of el.children) {
                    if (child.matches(sel)) return child;
                    const found = child.querySelector(sel);
                    if (found) return found;
                }
                return null;
            },
            querySelectorAll: (sel) => {
                const list = [];
                for (const child of el.children) {
                    if (child.matches(sel)) list.push(child);
                    list.push(...child.querySelectorAll(sel));
                }
                return list;
            },
            appendChild(child) {
                child.parentElement = el;
                child.parentNode = el;
                el.childNodes.push(child);
                return child;
            },
            insertBefore(child, ref) {
                child.parentElement = el;
                child.parentNode = el;
                const idx = el.childNodes.indexOf(ref);
                if (idx >= 0) el.childNodes.splice(idx, 0, child);
                else el.childNodes.push(child);
                return child;
            },
            remove() {
                if (!el.parentNode) return;
                const idx = el.parentNode.childNodes.indexOf(el);
                if (idx >= 0) el.parentNode.childNodes.splice(idx, 1);
                el.parentNode = null;
                el.parentElement = null;
            },
            closest(sel) {
                let cur = el;
                while (cur) {
                    if (cur.matches?.(sel)) return cur;
                    cur = cur.parentElement;
                }
                return null;
            },
        };
        return el;
    }

    const cardText = '2018.12.14 · FRIDAY 07:42 PLACE 南京·陵园路·公务车 千重相思 阴冷/1°C 有些话唱出来轻，听进去才知道重。 SOMEWHERE IN THE QUIET 宁缺 71';
    const chatEl = makeEl('div', { attrs: { id: 'chat' } });
    const mesNode = makeEl('div', { className: 'mes', attrs: { mesid: '0' } });
    const mesBlock = makeEl('div', { className: 'mes_block' });
    const chName = makeEl('div', { className: 'ch_name', textContent: '宁缺' });
    const reasoning = makeEl('details', { className: 'mes_reasoning_details', textContent: 'REASONING 心有千千结' });
    // Custom-classed status card mounted OUTSIDE .mes_text (no literal "newspaper" class name!)
    const externalCard = makeEl('div', { className: 'quiet-card-header', textContent: cardText });
    const mesText = makeEl('div', { className: 'mes_text' });
    const floorBadge = makeEl('details', { className: 'blai-floor-badge', attrs: { 'data-blai-floor-badge': 'true' } });
    const unrelatedTtsBar = makeEl('div', { className: 'third-party-tts-bar', textContent: '播放语音' });

    mesBlock.appendChild(chName);
    mesBlock.appendChild(reasoning);
    mesBlock.appendChild(externalCard);
    mesBlock.appendChild(mesText);
    mesBlock.appendChild(floorBadge);
    mesBlock.appendChild(unrelatedTtsBar);
    mesNode.appendChild(mesBlock);
    chatEl.appendChild(mesNode);

    // 2. hasMountedRichStatusBarDom catches a non-native card already mounted in .mes_block before .mes_text
    assert.equal(hasMountedRichStatusBarDom(mesText), true);

    const prevDocument = globalThis.document;
    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.document = {
        getElementById: (id) => (id === 'chat' ? chatEl : null),
    };
    globalThis.requestAnimationFrame = (fn) => fn();

    try {
        // 3. When a healthy theme hides the raw card inside .mes_text (display: none) and shows 1 card in .mes_block,
        //    reconcileDuplicateStatusBarsInMessage must NOT delete the single visible external card
        const hiddenInner = makeEl('div', { className: 'raw-hidden', textContent: cardText, style: { display: 'none' } });
        mesText.appendChild(hiddenInner);
        assert.equal(reconcileDuplicateStatusBarsInMessage(0, { mes: newspaperMes }), 0);
        assert.equal(mesBlock.children.includes(externalCard), true, 'single visible external card must stay intact when .mes_text copy is hidden');

        // 4. When BOTH an external .mes_block card AND a visible .mes_text copy exist simultaneously (the reported bug),
        //    reconcileDuplicateStatusBarsInMessage removes the orphaned external copy while keeping native & unrelated siblings intact
        hiddenInner.style.display = '';
        assert.equal(reconcileDuplicateStatusBarsInMessage(0, { mes: newspaperMes }), 1);
        assert.equal(mesBlock.children.includes(externalCard), false, 'orphaned external duplicate outside .mes_text must be removed');
        assert.equal(mesBlock.children.includes(chName), true);
        assert.equal(mesBlock.children.includes(reasoning), true);
        assert.equal(mesBlock.children.includes(floorBadge), true);
        assert.equal(mesBlock.children.includes(unrelatedTtsBar), true, 'unrelated third-party sibling must never be removed');

        // 5. refreshMessageDisplay prunes stale external card BEFORE hostUpdateMessageBlock and avoids
        //    re-emitting CHARACTER_MESSAGE_RENDERED if a MutationObserver already remounted a fresh card
        const staleBeforeRefresh = makeEl('div', { className: 'quiet-card-header', textContent: cardText });
        mesBlock.insertBefore(staleBeforeRefresh, mesText);
        assert.equal(pruneExternalStatusBarsBeforeRefresh(0, { mes: newspaperMes }), 1);
        assert.equal(mesBlock.children.includes(staleBeforeRefresh), false);

        const emitted = [];
        const mockChat = [{ is_user: false, mes: newspaperMes }];
        const mockEventSource = { emit: (type, idx) => emitted.push({ type, idx }) };
        const mockEventTypes = {
            CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
            USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
            MESSAGE_UPDATED: 'MESSAGE_UPDATED',
        };
        let observerRemount = false;
        const updateBlock = () => {
            // Simulate hostUpdateMessageBlock rewriting .mes_text with fresh rendered card
            mesText.childNodes = [];
            mesText.appendChild(makeEl('div', { className: 'quiet-card-header', textContent: cardText }));
            if (observerRemount) {
                // Simulate a MutationObserver script moving the card into .mes_block synchronously
                const moved = mesText.childNodes.shift();
                moved.parentElement = null;
                moved.parentNode = null;
                mesBlock.insertBefore(moved, mesText);
            }
        };
        initAppContext({
            chat: mockChat,
            eventSource: mockEventSource,
            event_types: mockEventTypes,
            updateMessageBlock: updateBlock,
            getSillyTavernContext: () => ({
                chat: mockChat,
                eventSource: mockEventSource,
                eventTypes: mockEventTypes,
                updateMessageBlock: updateBlock,
            }),
        });

        // Case 5a: Stale external card exists before refresh, and MutationObserver immediately remounts 1 clean card
        observerRemount = true;
        mesBlock.insertBefore(makeEl('div', { className: 'quiet-card-header', textContent: cardText }), mesText);
        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(
            emitted.filter((e) => e.type === 'CHARACTER_MESSAGE_RENDERED').length,
            0,
            'skip redundant CHARACTER_MESSAGE_RENDERED when observer already remounted clean card',
        );
        assert.equal(mesBlock.querySelectorAll('.quiet-card-header').length, 1, 'exactly 1 status bar card remains after refresh');

        // Case 5b: Stale external card exists before refresh, and script only renders on CHARACTER_MESSAGE_RENDERED
        emitted.length = 0;
        observerRemount = false;
        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(
            emitted.filter((e) => e.type === 'CHARACTER_MESSAGE_RENDERED').length,
            1,
            'emit CHARACTER_MESSAGE_RENDERED once when no observer remounted the card',
        );
        assert.equal(mesBlock.querySelectorAll('.quiet-card-header').length, 1, 'no duplicate card left in .mes_block alongside .mes_text');
    } finally {
        resetDisplayRefreshRuntimeState();
        globalThis.document = prevDocument;
        globalThis.requestAnimationFrame = prevRaf;
    }
});

test('v1.4.8: TauriTavern 2.5 managed ChatSurface + BaiBai Toolkit v1.6.11 + TavernHelper coexistence & #curEditTextarea cleanup', async () => {
    function makeEl(tagName, { className = '', textContent = '', innerHTML = '', style = {}, attrs = {} } = {}) {
        const el = {
            nodeType: 1,
            tagName: tagName.toUpperCase(),
            id: attrs.id || '',
            className,
            textContent,
            innerHTML,
            style: { ...style },
            childNodes: [],
            get children() { return this.childNodes.filter((n) => n.nodeType === 1); },
            parentElement: null,
            parentNode: null,
            get previousElementSibling() {
                if (!this.parentElement) return null;
                const kids = this.parentElement.children;
                const i = kids.indexOf(this);
                return i > 0 ? kids[i - 1] : null;
            },
            get nextElementSibling() {
                if (!this.parentElement) return null;
                const kids = this.parentElement.children;
                const i = kids.indexOf(this);
                return i >= 0 && i < kids.length - 1 ? kids[i + 1] : null;
            },
            getAttribute: (k) => {
                if (k === 'id' && el.id) return el.id;
                return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
            },
            matches: (sel) => {
                const classes = String(el.className || '').split(/\s+/).filter(Boolean);
                return String(sel || '').split(',').some((part) => {
                    const s = part.trim();
                    if (!s) return false;
                    if (s.startsWith('#')) return el.id === s.slice(1);
                    if (s.startsWith('.')) return classes.includes(s.slice(1));
                    if (s.startsWith('[') && s.endsWith(']')) {
                        const attrName = s.slice(1, -1).split('=')[0].trim();
                        return el.getAttribute(attrName) !== null;
                    }
                    if (s.includes('.')) {
                        const [tagPart, clsPart] = s.split('.');
                        return el.tagName.toLowerCase() === tagPart.toLowerCase() && classes.includes(clsPart);
                    }
                    return s.toLowerCase() === el.tagName.toLowerCase();
                });
            },
            querySelector: (sel) => {
                for (const child of el.children) {
                    if (child.matches(sel)) return child;
                    const found = child.querySelector(sel);
                    if (found) return found;
                }
                return null;
            },
            querySelectorAll: (sel) => {
                const list = [];
                for (const child of el.children) {
                    if (child.matches(sel)) list.push(child);
                    list.push(...child.querySelectorAll(sel));
                }
                return list;
            },
            appendChild(child) {
                child.parentElement = el;
                child.parentNode = el;
                el.childNodes.push(child);
                return child;
            },
            insertBefore(child, ref) {
                child.parentElement = el;
                child.parentNode = el;
                const idx = el.childNodes.indexOf(ref);
                if (idx >= 0) el.childNodes.splice(idx, 0, child);
                else el.childNodes.push(child);
                return child;
            },
            remove() {
                if (!el.parentNode) return;
                const idx = el.parentNode.childNodes.indexOf(el);
                if (idx >= 0) el.parentNode.childNodes.splice(idx, 1);
                el.parentNode = null;
                el.parentElement = null;
            },
            closest(sel) {
                let cur = el;
                while (cur) {
                    if (cur.matches?.(sel)) return cur;
                    cur = cur.parentElement;
                }
                return null;
            },
        };
        return el;
    }

    const prevTauri = globalThis.__TAURITAVERN__;
    const prevBaiBai = globalThis.__baiBaiToolkitExtensionInstalled;
    const prevTavernHelper = globalThis.TavernHelper;
    const prevDocument = globalThis.document;
    const prevRaf = globalThis.requestAnimationFrame;

    const newspaperMes = '<newspaper>\n07:42|2018.12.14|FRIDAY|南京·陵园路·公务车|阴冷/1°C|千重相思|有些话唱出来轻，听进去才知道重。|宁缺|71\n</newspaper>\n\n正文段落。';
    const cardText = '2018.12.14 · FRIDAY 07:42 PLACE 南京·陵园路·公务车 千重相思 阴冷/1°C';

    const chatEl = makeEl('div', { attrs: { id: 'chat' } });
    const mesNode = makeEl('div', { className: 'mes', attrs: { mesid: '0' } });
    const avatarWrap = makeEl('div', { className: 'mesAvatarWrapper' });
    const mesBlock = makeEl('div', { className: 'mes_block' });
    const chName = makeEl('div', { className: 'ch_name', textContent: '宁缺' });
    const mesText = makeEl('div', { className: 'mes_text' });
    mesBlock.appendChild(chName);
    mesBlock.appendChild(mesText);
    mesNode.appendChild(avatarWrap);
    mesNode.appendChild(mesBlock);
    chatEl.appendChild(mesNode);

    globalThis.document = {
        getElementById: (id) => {
            if (id === 'chat') return chatEl;
            return chatEl.querySelector(`#${id}`);
        },
        querySelector: (sel) => chatEl.querySelector(sel),
        querySelectorAll: (sel) => chatEl.querySelectorAll(sel),
    };
    globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);

    try {
        resetDisplayRefreshRuntimeState();

        // 1. Coexistence: TauriTavern 2.5 managed ChatSurface + BaiBai Toolkit v1.6.11 + TavernHelper
        //    MUST NOT broadcast CHARACTER_MESSAGE_RENDERED (preventing duplicate <newspaper> cards)
        let managedMode = true;
        globalThis.__TAURITAVERN__ = {
            api: {
                chatSurface: {
                    isManagedOwnershipRequired: () => managedMode,
                },
            },
        };
        globalThis.__baiBaiToolkitExtensionInstalled = true;
        globalThis.TavernHelper = { getTavernHelperVersion: () => '4.0.0' };
        assert.equal(usesManagedTauriTavernChatSurface(), true);

        // Simulate external status bar mounted OUTSIDE .mes_block directly on .mes
        const externalRootCard = makeEl('div', { className: 'newspaper-outer-card', textContent: cardText });
        mesNode.insertBefore(externalRootCard, mesBlock);

        const emitted = [];
        const redisplayCalls = [];
        let hostGenerating = false;
        const mockChat = [{ is_user: false, mes: newspaperMes }];
        const mockEventSource = {
            emit: (type, idx) => {
                emitted.push({ type, idx });
                if (type === 'CHARACTER_MESSAGE_RENDERED') {
                    // Simulate ordinary <newspaper> listener that appends another external card if woken again
                    mesNode.insertBefore(makeEl('div', { className: 'newspaper-outer-card', textContent: cardText }), mesBlock);
                }
            },
        };
        const mockEventTypes = {
            CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
            USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
            MESSAGE_UPDATED: 'MESSAGE_UPDATED',
        };
        let updateBlockImpl = () => {
            mesText.childNodes = [];
            mesText.appendChild(makeEl('p', { textContent: '正文段落。' }));
        };
        const redisplayChat = async (opts) => {
            redisplayCalls.push(opts);
        };

        initAppContext({
            chat: mockChat,
            eventSource: mockEventSource,
            event_types: mockEventTypes,
            updateMessageBlock: (idx) => updateBlockImpl(idx),
            redisplayChat,
            isHostGenerating: () => hostGenerating,
            getSillyTavernContext: () => ({
                chatId: 'tauri25-coexist-chat',
                chat: mockChat,
                eventSource: mockEventSource,
                eventTypes: mockEventTypes,
                updateMessageBlock: (idx) => updateBlockImpl(idx),
                redisplayChat,
            }),
        });

        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 130));

        assert.equal(
            emitted.filter((e) => e.type === 'CHARACTER_MESSAGE_RENDERED').length,
            0,
            'BaiBai Toolkit presence must NEVER force CHARACTER_MESSAGE_RENDERED on managed ChatSurface',
        );
        assert.equal(
            mesNode.querySelectorAll('.newspaper-outer-card').length,
            1,
            'ordinary <newspaper> card outside .mes_block stays at strictly 1 copy without duplication',
        );
        assert.equal(redisplayCalls.length, 0, 'ordinary <newspaper> without unmounted full-HTML <pre> must not call redisplayChat');

        // Also verify non-managed plain prose with BaiBai installed does NOT force CHARACTER_MESSAGE_RENDERED,
        // while still waking TavernHelper via TH_REQUEST_RENDER_MESSAGE
        managedMode = false;
        emitted.length = 0;
        externalRootCard.remove();
        mockChat[0].mes = '这是一段没有任何模板标签的纯正文。';
        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(
            emitted.filter((e) => e.type === 'CHARACTER_MESSAGE_RENDERED').length,
            0,
            'BaiBai Toolkit must not force CHARACTER_MESSAGE_RENDERED on plain prose in standard mode either',
        );
        assert.equal(
            emitted.filter((e) => e.type === TAVERN_HELPER_RENDER_MESSAGE_EVENT && e.idx === 0).length,
            1,
            'TH_REQUEST_RENDER_MESSAGE wakes JS-Slash-Runner cleanly when TavernHelper is installed',
        );

        // 2. hasUnmountedHtmlDocumentPre: distinguishes bare .TH-render shell vs real mounted <iframe>
        mesText.childNodes = [];
        const bareThShell = makeEl('div', { className: 'TH-render' });
        const htmlPre = makeEl('pre');
        const htmlCode = makeEl('code', { textContent: '<!DOCTYPE html><html><head></head><body><div>MVU Status</div></body></html>' });
        htmlPre.appendChild(htmlCode);
        bareThShell.appendChild(htmlPre);
        mesText.appendChild(bareThShell);
        assert.equal(
            hasUnmountedHtmlDocumentPre(mesNode),
            true,
            'bare .TH-render folding shell WITHOUT <iframe> must NOT be misjudged as rendered',
        );

        const realIframe = makeEl('iframe', { attrs: { src: 'about:blank' } });
        bareThShell.appendChild(realIframe);
        assert.equal(
            hasUnmountedHtmlDocumentPre(mesNode),
            false,
            '.TH-render containing a real <iframe> is recognized as already mounted',
        );

        // Adjacent sibling real <iframe> outside .TH-render is also recognized as mounted
        mesText.childNodes = [];
        const standalonePre = makeEl('pre', { textContent: '<html><body>Panel</body></html>' });
        const siblingIframe = makeEl('iframe');
        mesText.appendChild(standalonePre);
        mesText.appendChild(siblingIframe);
        assert.equal(hasUnmountedHtmlDocumentPre(mesNode), false, 'adjacent real <iframe> sibling is recognized as mounted');

        // 3. TauriTavern 2.5 managed ChatSurface local redisplayChat fallback + 1200ms per-floor cooldown
        managedMode = true;
        resetDisplayRefreshRuntimeState();
        redisplayCalls.length = 0;
        mockChat[0].mes = '正文。\n```html\n<!DOCTYPE html><html><body>MVU 变量栏</body></html>\n```';
        updateBlockImpl = () => {
            // hostUpdateMessageBlock rebuilds .mes_text into raw <pre><code> (or bare .TH-render shell)
            mesText.childNodes = [];
            const shell = makeEl('div', { className: 'TH-render' });
            const pre = makeEl('pre');
            pre.appendChild(makeEl('code', { textContent: '<!DOCTYPE html><html><body>MVU 变量栏</body></html>' }));
            shell.appendChild(pre);
            mesText.appendChild(shell);
        };

        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 140));
        assert.deepEqual(
            redisplayCalls,
            [{ startIndex: 0, fade: false }],
            'managed ChatSurface triggers redisplayChat({ startIndex: index, fade: false }) after 1 frame + 80ms when HTML <pre> remains unmounted',
        );

        // Immediate second refresh within 1200ms cooldown must NOT spam redisplayChat again
        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 140));
        assert.equal(redisplayCalls.length, 1, '1200ms same-floor cooldown prevents duplicate redisplayChat thrashing');

        // 4. Edit mode (#curEditTextarea) and active generation strictly block redisplayChat AND clean duplicate external cards
        resetDisplayRefreshRuntimeState();
        redisplayCalls.length = 0;
        const editTextarea = makeEl('textarea', {
            className: 'edit_textarea',
            textContent: newspaperMes,
            attrs: { id: 'curEditTextarea' },
        });
        mesBlock.appendChild(editTextarea);

        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 140));
        assert.equal(redisplayCalls.length, 0, 'must NOT call redisplayChat while #curEditTextarea edit mode is active');

        // Verify edit-mode external status-bar duplicate cleanup even when .mes_text has display: none
        mockChat[0].mes = newspaperMes;
        mesText.style.display = 'none';
        mesText.childNodes = [];
        mesText.appendChild(makeEl('div', { className: 'rendered-newspaper-in-mes-text', textContent: cardText }));
        const orphanOutsideMesBlock = makeEl('div', { className: 'newspaper-outer-card', textContent: cardText });
        mesNode.insertBefore(orphanOutsideMesBlock, mesBlock);
        assert.equal(
            reconcileDuplicateStatusBarsInMessage(0, mockChat[0]),
            1,
            'cleans orphaned external status bar outside .mes_block even when .mes_text is hidden by #curEditTextarea edit mode',
        );
        assert.equal(mesNode.children.includes(orphanOutsideMesBlock), false);

        editTextarea.remove();
        mesText.style.display = '';

        // Active host generation also blocks redisplayChat
        resetDisplayRefreshRuntimeState();
        hostGenerating = true;
        mockChat[0].mes = '```html\n<!DOCTYPE html><html><body>Streaming...</body></html>\n```';
        refreshMessageDisplay(0, { emitRenderedEvent: 'auto' });
        await new Promise((r) => setTimeout(r, 140));
        assert.equal(redisplayCalls.length, 0, 'must NOT call redisplayChat while host generation is active');
    } finally {
        resetDisplayRefreshRuntimeState();
        if (prevTauri === undefined) delete globalThis.__TAURITAVERN__;
        else globalThis.__TAURITAVERN__ = prevTauri;
        if (prevBaiBai === undefined) delete globalThis.__baiBaiToolkitExtensionInstalled;
        else globalThis.__baiBaiToolkitExtensionInstalled = prevBaiBai;
        if (prevTavernHelper === undefined) delete globalThis.TavernHelper;
        else globalThis.TavernHelper = prevTavernHelper;
        globalThis.document = prevDocument;
        globalThis.requestAnimationFrame = prevRaf;
    }
});

test('v1.4.10: AI rewrite progress renders inline inside floor monitor bar with 终止 button and zero floating overlays', () => {
    const aiCss = readFileSync(new URL('../styles/ai.css', import.meta.url), 'utf8');
    const diffCss = readFileSync(new URL('../styles/diff.css', import.meta.url), 'utf8');

    assert.ok(!aiCss.includes('#blai-ai-rewrite-indicator'), 'ai.css must not contain floating progress overlay styles');
    assert.ok(!aiCss.includes('min-width: min(300px, 80vw)'), 'completion toast keeps slim width');
    assert.ok(diffCss.includes('.blai-floor-ai-stop'), 'diff.css styles inline 终止 button in floor bar');
    assert.ok(diffCss.includes('.blai-floor-badge-kicker.is-running'), 'diff.css styles running floor bar flex kicker');

    const prevToastr = globalThis.toastr;
    const prevDocument = globalThis.document;
    let toastrInfoCalls = 0;

    globalThis.toastr = {
        info() {
            toastrInfoCalls += 1;
            return null;
        },
        clear() {},
        remove() {},
    };

    const mockChat = [{ is_user: false, mes: '普通正文内容。' }];
    initAppContext({
        chat: mockChat,
        extension_settings: {
            [extensionName]: {
                ...defaultSettings,
                showFloorBadge: true,
                diffTrackDepth: 5,
            },
        },
        saveSettingsDebounced: () => {},
        saveChatDebounced: () => {},
        saveChat: async () => {},
    });

    // Minimal DOM stub for ensureMessageFloorBadge
    const badgeEl = {
        className: '',
        open: false,
        innerHTML: '',
        attrs: new Map(),
        setAttribute(k, v) { this.attrs.set(k, String(v)); },
        getAttribute(k) { return this.attrs.get(k) ?? null; },
        remove() {},
    };
    const mesText = {
        parentNode: null,
        insertAdjacentElement() {},
    };
    const mesBlock = {
        querySelector: (sel) => (sel === '.mes_text' ? mesText : null),
        appendChild() {},
    };
    mesText.parentNode = mesBlock;
    const mesNode = {
        nodeType: 1,
        matches: (sel) => sel === '.mes',
        closest: (sel) => (sel === '.mes' ? mesNode : null),
        getAttribute: (k) => (k === 'mesid' ? '0' : (k === 'is_user' ? 'false' : null)),
        classList: { contains: () => false },
        querySelector: (sel) => {
            if (sel === '.blai-floor-badge') return badgeEl.innerHTML ? badgeEl : null;
            if (sel === '.mes_block') return mesBlock;
            return null;
        },
        appendChild() {},
    };
    globalThis.document = {
        createElement: () => badgeEl,
        querySelector: (sel) => (sel.includes('mesid="0"') ? mesNode : null),
        querySelectorAll: () => [mesNode],
    };

    try {
        clearFloorAiRewriteStatuses();
        clearAiRewriteStatusToast();

        let abortCalled = false;
        const fakeController = { abort() { abortCalled = true; } };
        const task = {
            index: 0,
            branchKey: 'main',
            automatic: false,
            messageRef: mockChat[0],
            rewriteStyleMode: 'targeted',
            items: [{ text: 'a' }, { text: 'b' }],
        };
        aiRewriteState.activeController = fakeController;
        aiRewriteState.activeTask = task;
        aiRewriteState.runningTask = task;

        // 1. Progress update must NOT trigger toastr.info and MUST update floor status + progressText
        notifyAiRewriteProgress(task, 1, 2, 1, 3);
        assert.equal(toastrInfoCalls, 0, 'never spawns floating toastr.info during progress');
        const summary = computeFloorDiagnosticSummary(mockChat, 0, defaultSettings);
        assert.equal(summary.shouldRender, true, 'floor bar renders while AI rewrite is running even with 0 local hits');
        assert.equal(summary.aiStatus, 'running');
        assert.equal(summary.aiProgressText, '改写中 1/2…');

        // 2. Floor badge HTML shows live progress text + inline 终止 button right inside <summary>
        ensureMessageFloorBadge(0, mesNode);
        assert.ok(badgeEl.innerHTML.includes('改写中 1/2…'), 'floor bar displays live batch progress');
        assert.ok(
            badgeEl.innerHTML.includes('class="blai-floor-ai-stop is-summary" data-index="0"'),
            'floor bar summary renders inline 终止 button right next to 改写中 status',
        );

        // 3. Retry progress updates text cleanly in place
        notifyAiRewriteProgress(task, 1, 2, 2, 3);
        ensureMessageFloorBadge(0, mesNode);
        assert.ok(badgeEl.innerHTML.includes('改写重试 1/2…'), 'floor bar updates to retry status in place');

        // 4. Clicking 终止 (terminateAiRewriteForFloor) aborts active controller and resets floor bar to idle
        const stopped = terminateAiRewriteForFloor(0);
        assert.equal(stopped, true);
        assert.equal(abortCalled, true, 'terminating from floor bar aborts active request controller');
        assert.equal(computeFloorDiagnosticSummary(mockChat, 0, defaultSettings).aiStatus, 'idle');
        assert.equal(aiRewriteState.statusTask, null);
    } finally {
        clearFloorAiRewriteStatuses();
        clearAiRewriteStatusToast();
        aiRewriteState.activeController = null;
        aiRewriteState.activeTask = null;
        aiRewriteState.runningTask = null;
        globalThis.document = prevDocument;
        if (prevToastr === undefined) delete globalThis.toastr;
        else globalThis.toastr = prevToastr;
    }
});

test('v1.4.11 Performance: D2 read-only historical chat opening preserves old floors & avoids auto-save, while new messages and rule edits purify normally', () => {
    const settings = structuredClone(defaultSettings);
    settings.logLevel = 0;
    settings.trackedDiffMessages = 8;
    settings.cjkPunctuationNormalizeEnabled = false;
    settings.punctuationGovernanceEnabled = false;
    settings.targetScopeTags = [{ tagName: 'context', enabled: true }];
    settings.scopeTags = [];
    settings.scopeExcludePatterns = [];
    settings.rules = [
        {
            name: 'D2测试规则',
            enabled: true,
            subRules: [
                {
                    operator: 'word_delete',
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['不自觉地'],
                    replacements: [''],
                    skipDialogue: true,
                },
            ],
        },
    ];

    const historicalRaw = '<context>历史楼层：他不自觉地退后一步。</context>';
    const chat = [
        { is_user: true, mes: '开场' },
        { is_user: false, mes: historicalRaw, swipes: [historicalRaw], swipe_id: 0 },
    ];
    let saveCalls = 0;

    initAppContext({
        chat,
        extension_settings: { [extensionName]: settings },
        saveSettingsDebounced: () => {},
        saveChat: async () => { saveCalls += 1; },
        saveChatDebounced: () => { saveCalls += 1; },
        getSillyTavernContext: () => ({ chat }),
    });

    // 1. Default D2 performGlobalChatMaintenance leaves historical floor untouched and emits 0 saveChat calls
    performGlobalChatMaintenance();
    assert.equal(chat[1].mes, historicalRaw);
    assert.equal(saveCalls, 0);

    // Unbaselined historical floor diagnostic summary reports 0 applied ruleHits (no misleading "净化 1")
    const histSummary = computeFloorDiagnosticSummary(chat, 1, settings);
    assert.equal(histSummary.activeRuleHitCount, 0);

    // 2. Newly generated message (performIncrementalCleanse) still purifies & establishes baseline immediately
    const newRaw = '<context>新生成楼层：她不自觉地抬起头。</context>';
    chat.push({ is_user: false, mes: newRaw, swipes: [newRaw], swipe_id: 0 });
    const incRes = performIncrementalCleanse(2, { skipPurifyDom: false });
    assert.equal(incRes.dataChanged, true);
    assert.equal(chat[2].mes, '<context>新生成楼层：她抬起头。</context>');

    // 3. User-triggered rule edit / forceRecompute purifies tracked window cleanly
    reconcileTrackedChatFloors({ forceRecompute: true, refreshDom: false });
    assert.equal(chat[1].mes, '<context>历史楼层：他退后一步。</context>');
});

test('v1.4.11 Performance: C1 collapsed floor badge renders summary only and lazily materializes body on expand', () => {
    const prevDocument = globalThis.document;
    try {
        const settings = structuredClone(defaultSettings);
        settings.logLevel = 0;
        settings.showFloorGovernanceBadge = true;
        settings.cjkPunctuationNormalizeEnabled = false;
        settings.punctuationGovernanceEnabled = false;
        settings.targetScopeTags = [];
        settings.scopeTags = [];
        settings.scopeExcludePatterns = [];
        settings.rules = [
            {
                name: 'C1懒渲染测试',
                enabled: true,
                subRules: [
                    {
                        operator: 'word_delete',
                        mode: 'text',
                        rewriteMode: 'program',
                        enabled: true,
                        targets: ['稍微'],
                        replacements: [''],
                    },
                ],
            },
        ];

        const rawMes = '他稍微停顿了一下。';
        const chat = [{ is_user: false, mes: rawMes, swipes: [rawMes], swipe_id: 0 }];
        initAppContext({
            chat,
            extension_settings: { [extensionName]: settings },
            saveSettingsDebounced: () => {},
            saveChatDebounced: () => {},
            getSillyTavernContext: () => ({ chat }),
        });
        reconcileFloorAtIndex(0, { establishBaseline: true, refreshDom: false });

        const badgeEl = {
            className: '',
            open: false,
            innerHTML: '',
            attrs: new Map(),
            setAttribute(k, v) { this.attrs.set(k, String(v)); },
            getAttribute(k) { return this.attrs.get(k) ?? null; },
            querySelector(sel) {
                if (sel === '.blai-floor-badge-body') {
                    return this.innerHTML.includes('class="blai-floor-badge-body"') ? { present: true } : null;
                }
                if (sel === '.blai-floor-badge-summary') {
                    return this.innerHTML.includes('class="blai-floor-badge-summary"')
                        ? { outerHTML: '<summary class="blai-floor-badge-summary">kept</summary>' }
                        : null;
                }
                return null;
            },
            appendChild(frag) {
                this.innerHTML += frag?.html || '';
            },
            remove() {},
        };
        const mesText = {
            parentNode: null,
            insertAdjacentElement() {},
        };
        const mesBlock = {
            querySelector: (sel) => (sel === '.mes_text' ? mesText : null),
            appendChild() {},
        };
        mesText.parentNode = mesBlock;
        const mesNode = {
            nodeType: 1,
            matches: (sel) => sel === '.mes',
            closest: (sel) => (sel === '.mes' ? mesNode : null),
            getAttribute: (k) => (k === 'mesid' ? '0' : (k === 'is_user' ? 'false' : null)),
            classList: { contains: () => false },
            querySelector: (sel) => {
                if (sel === '.blai-floor-badge') return badgeEl.innerHTML ? badgeEl : null;
                if (sel === '.mes_block') return mesBlock;
                return null;
            },
            appendChild() {},
        };
        globalThis.document = {
            createElement: () => badgeEl,
            querySelector: (sel) => (sel.includes('mesid="0"') ? mesNode : null),
            querySelectorAll: () => [mesNode],
            createRange() {
                return {
                    selectNodeContents() {},
                    createContextualFragment(html) { return { html }; },
                };
            },
        };

        // Collapsed state: renders <summary> only, NO .blai-floor-badge-body HTML
        ensureMessageFloorBadge(0, mesNode);
        assert.ok(badgeEl.innerHTML.length > 0, 'floor badge mounted');
        assert.ok(badgeEl.innerHTML.includes('blai-floor-badge-summary'), 'summary rendered');
        assert.equal(badgeEl.innerHTML.includes('blai-floor-badge-body'), false, 'body deferred while collapsed');
        assert.equal(badgeEl.__blaiBodyRendered, false);

        // Expand state: materializeFloorBadgeBody populates .blai-floor-badge-body on demand
        badgeEl.open = true;
        materializeFloorBadgeBody(badgeEl);
        assert.equal(badgeEl.__blaiBodyRendered, true);
        assert.equal(badgeEl.innerHTML.includes('blai-floor-badge-body'), true, 'body rendered on expand');
    } finally {
        globalThis.document = prevDocument;
    }
});

test('v1.4.11 Performance: Prompt channel cache, radar regex cache, and on-demand pinyin obfuscation invalidate and match accurately', async () => {
    const settings = structuredClone(defaultSettings);
    settings.logLevel = 0;
    settings.promptChannelEnabled = true;
    settings.crossFloorRadarEnabled = false;
    settings.targetScopeTags = [];
    settings.scopeTags = [];
    settings.scopeExcludePatterns = [];
    settings.rules = [
        {
            name: '缓存与按需拼音测试',
            enabled: true,
            subRules: [
                {
                    operator: 'word_delete',
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    governance: { channel: 'prompt' },
                    targets: ['暗自思忖'],
                    replacements: [''],
                },
                {
                    operator: 'ai_assisted',
                    mode: 'text',
                    rewriteMode: 'ai',
                    enabled: true,
                    targets: ['喉结上下滚动'],
                },
            ],
        },
    ];

    initAppContext({
        chat: [],
        extension_settings: { [extensionName]: settings },
        saveSettingsDebounced: () => {},
        saveChatDebounced: () => {},
    });
    markRegexDirty(true);

    const messages1 = [{ role: 'assistant', content: '他暗自思忖着接下来的计划。' }];
    const res1 = applyPromptChannelToMessages(messages1, settings);
    assert.equal(res1.modifiedCount, 1);
    assert.equal(messages1[0].content, '他着接下来的计划。');

    // Second call hits prompt cache and produces identical output
    const messages2 = [{ role: 'assistant', content: '他暗自思忖着接下来的计划。' }];
    const res2 = applyPromptChannelToMessages(messages2, settings);
    assert.equal(res2.modifiedCount, 1);
    assert.equal(messages2[0].content, '他着接下来的计划。');

    // Modifying prompt rule invalidates prompt cache immediately
    settings.rules[0].subRules[0].replacements = ['心里想着'];
    markRegexDirty(true);
    const messages3 = [{ role: 'assistant', content: '他暗自思忖着接下来的计划。' }];
    applyPromptChannelToMessages(messages3, settings);
    assert.equal(messages3[0].content, '他心里想着着接下来的计划。');

    // Radar WeakMap cache hits & updates cleanly
    const radar1 = scanGovernanceRadar('他看着她，喉结上下滚动。', settings);
    const radar2 = scanGovernanceRadar('他看着她，喉结上下滚动。', settings);
    assert.equal(radar1.totalHits, 1);
    assert.equal(radar2.totalHits, 1);

    // Warm lazy pinyin dependency and verify pinyin_plain obfuscation
    const pinyinRules = [
        {
            name: '按需拼音',
            enabled: true,
            subRules: [
                {
                    operator: 'obfuscate',
                    obfuscateMode: 'pinyin_plain',
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['敏感词'],
                },
            ],
        },
    ];
    await warmActiveRuleDependencies(pinyinRules);
    const { dataProcessors } = compileProcessors(pinyinRules, { channel: 'display' });
    const out = applyScopedCompiledReplacements('测试敏感词过滤', dataProcessors, settings, {
        channel: 'display',
        hashSeed: 'test-lazy-pinyin',
    });
    assert.ok(out.includes('minganci'), `expected pinyin output, got ${out}`);
});
