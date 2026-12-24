import test from 'node:test';
import assert from 'node:assert/strict';

import {
    addSentencesToInbox,
    clearInboxSentences,
    commitClinicRuleDraft,
    simulateDraftOnSentences,
    toggleSentenceResolved,
} from '../src/clinic/model.js';
import {
    analyzeSentenceLocally,
    clusterInboxLocally,
    diagnoseExistingRuleCoverage,
} from '../src/clinic/localAnalyzer.js';
import { extractJsonObjectFromText } from '../src/clinic/aiAnalyzer.js';
import { buildFlavorWorkshopRulePack } from '../src/governance/flavorPresets.js';
import { normalizeImportedRulesPayload } from '../src/presets/model.js';
import { applyScopedCompiledReplacements, compileProcessors } from '../src/rules/engine.js';
import { inferSubRuleOperator } from '../src/rules/model.js';

test('Sentence Inbox stores sentences non-destructively, deduplicates pending entries, and archives on rule commit', () => {
    const settings = {
        rules: buildFlavorWorkshopRulePack(),
        sentenceInbox: [],
    };
    const beforeRuleSnapshot = JSON.stringify(settings.rules);

    // 1. Adding sentences never mutates active rules
    const res1 = addSentencesToInbox(settings, '他的指节微微泛白，转身走出了房间。\n她不自觉地握紧了杯子。', {
        note: '高频套话观察',
        sourceLabel: '#12 楼 · Swipe 2/3',
    });
    assert.equal(res1.addedCount, 2);
    assert.equal(res1.pendingCount, 2);
    assert.equal(JSON.stringify(settings.rules), beforeRuleSnapshot);

    // 2. Re-adding identical pending sentence deduplicates cleanly
    const resDup = addSentencesToInbox(settings, '她不自觉地握紧了杯子。');
    assert.equal(resDup.addedCount, 0);
    assert.equal(resDup.duplicateCount, 1);
    assert.equal(resDup.pendingCount, 2);

    // 3. Committing a draft appends/merges into target rule group and archives associated inbox sentences
    const targetId = settings.sentenceInbox[0].id;
    const commitRes = commitClinicRuleDraft(settings, {
        action: 'append_existing',
        targetRuleName: settings.rules[0].name,
        operator: 'clause_surgery',
        channel: 'both',
        mode: 'text',
        targets: ['喉头轻轻一滚'],
        skeletons: ['(喉结|喉头) + (轻轻)? + (一滚|滚动)'],
        replacements: [''],
    }, [targetId]);

    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.mergedIntoExisting, true);
    assert.equal(commitRes.resolvedCount, 1);
    assert.equal(settings.sentenceInbox.find((it) => it.id === targetId).status, 'resolved');

    // 4. Clearing resolved sentences preserves remaining pending items
    const cleared = clearInboxSentences(settings, { onlyResolved: true });
    assert.equal(cleared, 1);
    assert.equal(settings.sentenceInbox.length, 1);
    assert.equal(settings.sentenceInbox[0].status, 'pending');
    toggleSentenceResolved(settings, settings.sentenceInbox[0].id);
    assert.equal(settings.sentenceInbox[0].status, 'resolved');
});

test('Local Fast Analyzer diagnoses existing rule hits, structural shells, short somatic clauses vs plot-coupled monitor clauses, and clusters repeated inbox phrases', () => {
    const settings = {
        rules: buildFlavorWorkshopRulePack(),
        sentenceInbox: [],
    };

    // 1. Existing coverage diagnosis detects active display & monitor hits
    const coverage = diagnoseExistingRuleCoverage('安静的房间里只有钟表的滴答声，他不自觉地退后半步。', settings);
    assert.ok(coverage.some((c) => c.type === 'active_display'));
    assert.ok(coverage.some((c) => c.type === 'active_monitor'));

    // 2. Structural shell ("不是...而是...") recommends pattern_unwrap with live preview
    const shellAnalysis = analyzeSentenceLocally('那不是温柔，而是彻底的冷漠。', settings);
    const unwrapProp = shellAnalysis.proposals.find((p) => p.draft?.operator === 'pattern_unwrap');
    assert.ok(unwrapProp, 'expected pattern_unwrap proposal for 不是...而是...');
    assert.equal(unwrapProp.previews[0].changed, true);
    assert.ok(unwrapProp.previews[0].after.includes('彻底的冷漠'));
    assert.ok(!unwrapProp.previews[0].after.includes('不是温柔'));

    // 3. Short standalone somatic clause -> clause_surgery; transitive somatic clause with "把" -> monitor_only (never chops sentence!)
    const shortSomatic = analyzeSentenceLocally('他喉结上下滚动，推门走了出去。', settings);
    const surgeryProp = shortSomatic.proposals.find((p) => p.draft?.operator === 'clause_surgery');
    assert.ok(surgeryProp);
    assert.equal(surgeryProp.previews[0].after, '他推门走了出去。');

    const transitiveSomatic = analyzeSentenceLocally('他喉结滚动着把苦涩的药汁咽了下去。', settings);
    assert.ok(
        transitiveSomatic.proposals.some((p) => p.draft?.operator === 'monitor_only'),
        'transitive plot clause containing 着/把 must recommend non-destructive monitor_only instead of blind deletion',
    );

    // 4. Local clustering mines repeated 4+ char phrases across pending inbox items
    addSentencesToInbox(settings, [
        '他说这话时轻得像在说一件特别日常的事。',
        '她垂下眼帘，语气轻得像在说一件特别日常的事。',
        '他嘴角勾起一抹冷笑，转身离开。',
        '男人唇角扯出一丝弧度，没有再看她。',
    ]);
    const clusters = clusterInboxLocally(settings.sentenceInbox, settings);
    assert.ok(clusters.length >= 2);
    assert.ok(clusters.some((c) => c.title.includes('轻得像在说一件特别日常的事')));
});

test('extractJsonObjectFromText & simulateDraftOnSentences safely parse fenced AI JSON and block empty/broken regexes', () => {
    const fenced = '```json\n{"overview":"共归纳1类","clusters":[{"title":"测试","sentenceIndices":[1],"draft":{"operator":"word_delete","targets":["莫名地"]}}]}\n```';
    const parsed = extractJsonObjectFromText(fenced);
    assert.equal(parsed.overview, '共归纳1类');
    assert.equal(parsed.clusters.length, 1);

    // Broken regex is safely flagged with isValid=false without throwing
    const badSim = simulateDraftOnSentences(['测试句子'], {
        operator: 'pattern_unwrap',
        mode: 'regex',
        targets: ['(未闭合括号'],
        replacements: ['$1'],
    });
    assert.equal(badSim.draft.isValid, false);
    assert.ok(badSim.draft.warnings.length > 0);
});

test('Legacy 词汇映射 v1.2 / v1.4 JSON presets (bare arrays, wrapped objects, text/simple/regex/ai modes without operator field) import and execute 100% compatibly', () => {
    const legacy12Array = [
        {
            name: '旧版1.2纯文本删词与替换',
            enabled: true,
            subRules: [
                { enabled: true, mode: 'text', targets: ['不由得'], replacements: [''] },
                { enabled: true, mode: 'text', targets: ['眸子'], replacements: ['眼睛', '双眼'] },
                { enabled: true, mode: 'regex', targets: ['带着一丝([^，。]{1,6})的笑'], replacements: ['$1地笑'] },
                {
                    enabled: true,
                    mode: 'text',
                    rewriteMode: 'ai',
                    targets: ['空气仿佛凝固了'],
                    replacements: [],
                    aiPromptTemplate: '自然改写环境氛围',
                },
            ],
        },
    ];
    const legacy14Wrapped = {
        version: '1.4.0',
        rules: legacy12Array,
        aiRewrite: { temperature: 0.6 },
    };

    const imported12 = normalizeImportedRulesPayload(legacy12Array);
    const imported14 = normalizeImportedRulesPayload(legacy14Wrapped);
    assert.equal(imported12.length, 1);
    assert.equal(imported14.length, 1);

    // Operator inference maps legacy subRules cleanly to the new 7-operator engine
    const subs = imported14[0].subRules;
    assert.equal(inferSubRuleOperator(subs[0]), 'word_delete');
    assert.equal(inferSubRuleOperator(subs[1]), 'hash_pool');
    assert.equal(inferSubRuleOperator(subs[2]), 'pattern_unwrap');
    assert.equal(inferSubRuleOperator(subs[3]), 'ai_rewrite');

    const { dataProcessors } = compileProcessors(imported14, { channel: 'display' });
    const out = applyScopedCompiledReplacements(
        '他不由得抬起眸子，脸上带着一丝苦涩的笑。',
        dataProcessors,
        { twoLevelScopeMigrated: true, targetScopeTags: [], scopeTags: [], scopeExcludePatterns: [] },
        { hashSeed: 'legacy-compat' },
    );
    assert.ok(!out.includes('不由得'));
    assert.ok(!out.includes('眸子'));
    assert.ok(out.includes('苦涩地笑'));
});
