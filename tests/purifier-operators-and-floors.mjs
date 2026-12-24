import test from 'node:test';
import assert from 'node:assert/strict';

import { buildFlavorWorkshopRulePack, DEFAULT_PURIFIER_PRESET_NAME } from '../src/governance/flavorPresets.js';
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
} from '../src/rules/engine.js';
import { applyGovernanceToSubRule, inferSubRuleOperator } from '../src/rules/model.js';
import { describePresetContentChanges } from '../src/presets/application.js';
import { buildPresetEntry } from '../src/presets/model.js';
import { collectAiMatches, collectCrossFloorAiMatches } from '../src/aiRewrite/matching.js';
import { computeFloorDiagnosticSummary } from '../src/governance/floorBadge.js';
import { scanCrossFloorRepeats } from '../src/governance/crossFloorRadar.js';
import { initAppContext } from '../src/host/appContext.js';
import { defaultSettings, extensionName } from '../src/settings/defaults.js';
import {
    performGlobalChatMaintenance,
    reconcileFloorAtIndex,
    reconcileTrackedChatFloors,
    toggleFloorRevertAtIndex,
} from '../src/chat/cleanse.js';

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

    // 5. Automatic AI Rewrite skips monitor capsules, whereas manual 1-click "AI 润色本楼" (includeMonitor: true) collects them for Secondary API sentence polish!
    const autoMatches = collectAiMatches(purified, settings, settings.aiRewrite, { includeMonitor: false });
    assert.equal(autoMatches.length, 0);
    const manualFloorMatches = collectAiMatches(purified, settings, settings.aiRewrite, { includeMonitor: true });
    assert.ok(manualFloorMatches.length >= 2);
    assert.ok(manualFloorMatches.some((m) => m.matchedText === '指缝'));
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

    // 1. Opening an existing chat immediately establishes baseline & purifies historical tracked floor #1
    performGlobalChatMaintenance();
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
    performGlobalChatMaintenance();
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

