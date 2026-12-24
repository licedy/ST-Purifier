import test from 'node:test';
import assert from 'node:assert/strict';

import { fnv1a32, computeTextFingerprint, pickDeterministicFromPool } from '../src/governance/hash.js';
import { collectDialogueRanges, isRangeOverlappingAny } from '../src/governance/dialogue.js';
import { stitchDeletedBoundary, isMatchProtectedByWords } from '../src/governance/punctuation.js';
import { buildFlavorWorkshopRulePack, mergeFlavorWorkshopRulePack } from '../src/governance/flavorPresets.js';
import { scanGovernanceRadar } from '../src/governance/radar.js';
import { applyPromptChannelToMessages } from '../src/governance/promptChannel.js';
import { applyGovernanceToSubRule, hasAdvancedGovernance, normalizeSubRuleGovernance, parseProtectWordsInput } from '../src/rules/model.js';
import {
    applyCompiledReplacements,
    applyCompiledReplacementsWithTrackedRanges,
    applyScopedCompiledReplacements,
    applyScopedCompiledReplacementsWithTrackedRanges,
    compileProcessors,
    countScopedProcessorMatches,
} from '../src/rules/engine.js';
import { collectAiMatches } from '../src/aiRewrite/matching.js';

test('FNV-1a hash & deterministic pool rotation stay identical across runs and rotate across occurrences', () => {
    const h1 = fnv1a32('净化工坊-seed');
    const h2 = fnv1a32('净化工坊-seed');
    assert.equal(h1, h2);
    assert.ok(Number.isInteger(h1) && h1 >= 0);

    const fp1 = computeTextFingerprint('一段测试文本内容');
    const fp2 = computeTextFingerprint('一段测试文本内容');
    assert.equal(fp1, fp2);

    const pool = ['低声说道', '轻轻开口', '缓缓答道'];
    const p0 = pickDeterministicFromPool(pool, 'floor-1:rule-a', 0);
    const p1 = pickDeterministicFromPool(pool, 'floor-1:rule-a', 1);
    const p2 = pickDeterministicFromPool(pool, 'floor-1:rule-a', 2);
    const p0Again = pickDeterministicFromPool(pool, 'floor-1:rule-a', 0);

    assert.equal(p0, p0Again);
    assert.equal(new Set([p0, p1, p2]).size, 3);
});

test('dialogue protection skips Chinese/Japanese/ASCII quotes while purifying narration', () => {
    const rules = [{
        name: '跳过对白测试',
        enabled: true,
        subRules: [{
            mode: 'text',
            rewriteMode: 'program',
            targets: ['不由自主地'],
            replacements: [''],
            skipDialogue: true,
            clauseSurgery: true,
        }],
    }];
    const { dataProcessors } = compileProcessors(rules, { channel: 'display' });
    const source = '他不由自主地停下脚步，说：“我真的不由自主地想笑。”「她也不由自主地愣住了」';
    const result = applyCompiledReplacements(source, dataProcessors);

    assert.equal(result, '他停下脚步，说：“我真的不由自主地想笑。”「她也不由自主地愣住了」');

    const ranges = collectDialogueRanges(source);
    assert.equal(ranges.length, 2);
    assert.equal(isRangeOverlappingAny(source.indexOf('真的') + 2, source.indexOf('真的') + 7, ranges), true);
});

test('protectWords preserves enclosed normal compounds while purifying standalone hits', () => {
    assert.equal(isMatchProtectedByWords('他表现得很积极，态度极其认真。', 5, 7, ['积极', '极限']), true);
    assert.deepEqual(parseProtectWordsInput('积极, 极限、归咎于\n积极'), ['积极', '极限', '归咎于']);

    const rules = [{
        name: '保护词测试',
        enabled: true,
        subRules: [
            {
                mode: 'text',
                rewriteMode: 'program',
                targets: ['极'],
                replacements: ['很'],
                protectWords: ['积极', '极限'],
            },
            {
                mode: 'text',
                rewriteMode: 'program',
                targets: ['由于'],
                replacements: ['因为'],
                protectWords: ['归咎于'],
            },
        ],
    }];
    const { dataProcessors } = compileProcessors(rules, { channel: 'display' });
    const source = '他积极突破极限，且极认真；并非归咎于你，而是由于时间紧。';
    const result = applyCompiledReplacements(source, dataProcessors);

    assert.equal(result, '他积极突破极限，且很认真；并非归咎于你，而是因为时间紧。');
});

test('densityGate stays silent below minFloorHits and keeps first K across nested two-level scope slices', () => {
    const scopeSettings = {
        targetScopeTags: [{ tagName: 'context', enabled: true }],
        scopeTags: [{ tagName: 'status', enabled: true }],
        scopeExcludePatterns: [{ pattern: '⟦[\\s\\S]*?⟧', enabled: true }],
    };
    const rules = [{
        name: '躯体化同楼闸门',
        enabled: true,
        subRules: [{
            mode: 'text',
            rewriteMode: 'program',
            targets: ['指节发白', '喉结滚动', '瞳孔微缩'],
            replacements: ['手背绷紧', '停顿片刻', '目光一凝'],
            pickStrategy: 'hash',
            densityGate: { enabled: true, minFloorHits: 3, keepFirst: 1 },
        }],
    }];
    const { dataProcessors } = compileProcessors(rules, { channel: 'display' });

    // Only 2 valid hits inside editable slices (the one in <status> is excluded) -> below threshold 3 -> 0 replacements!
    const belowText = '<context>他指节发白，<status>指节发白</status>接着喉结滚动。</context>';
    assert.equal(countScopedProcessorMatches(belowText, dataProcessors, scopeSettings), 0);
    assert.equal(applyScopedCompiledReplacements(belowText, dataProcessors, scopeSettings, { hashSeed: 'floor-5' }), belowText);

    // 3 valid hits split across <status> and ⟦...⟧ -> keeps 1st hit verbatim, replaces 2nd & 3rd deterministically!
    const aboveText = '<context>他指节发白，<status>指节发白</status>接着喉结滚动，⟦装饰：瞳孔微缩⟧最后瞳孔微缩。</context>';
    assert.equal(countScopedProcessorMatches(aboveText, dataProcessors, scopeSettings), 2);
    const out1 = applyScopedCompiledReplacements(aboveText, dataProcessors, scopeSettings, { hashSeed: 'floor-5' });
    const out2 = applyScopedCompiledReplacements(aboveText, dataProcessors, scopeSettings, { hashSeed: 'floor-5' });

    assert.equal(out1, out2);
    assert.ok(out1.includes('<status>指节发白</status>'));
    assert.ok(out1.includes('⟦装饰：瞳孔微缩⟧'));
    assert.ok(out1.startsWith('<context>他指节发白，'));
    assert.ok(!out1.includes('接着喉结滚动'));
    assert.ok(!out1.includes('最后瞳孔微缩'));
});

test('clauseSurgery stitches orphan punctuation cleanly and keeps tracked ranges valid', () => {
    assert.deepEqual(stitchDeletedBoundary('他，', '，转身走了。'), { left: '他，', right: '转身走了。' });
    assert.deepEqual(stitchDeletedBoundary('。', '，他抬起头。'), { left: '。', right: '他抬起头。' });
    assert.deepEqual(stitchDeletedBoundary('他，', '。'), { left: '他', right: '。' });

    const rules = [{
        name: '标点缝合',
        enabled: true,
        subRules: [{
            mode: 'text',
            rewriteMode: 'program',
            targets: ['不由自主地', '微不可察地'],
            replacements: [''],
            clauseSurgery: true,
        }],
    }];
    const { dataProcessors } = compileProcessors(rules, { channel: 'display' });
    const source = '不由自主地，他，微不可察地，点点头。';
    const anchor = '点点头';
    const anchorStart = source.indexOf(anchor);
    const tracked = [{ id: 'a1', start: anchorStart, end: anchorStart + anchor.length }];

    const res = applyCompiledReplacementsWithTrackedRanges(source, dataProcessors, tracked);
    assert.equal(res.valid, true);
    assert.equal(res.text, '他，点点头。');
    assert.equal(res.text.slice(res.ranges[0].start, res.ranges[0].end), anchor);
});

test('channel isolation works across display, prompt anti-contagion, and monitor radar channels', () => {
    const scopeSettings = {
        promptChannelEnabled: true,
        targetScopeTags: [{ tagName: 'context', enabled: true }],
        scopeTags: [{ tagName: 'status', enabled: true }],
        scopeExcludePatterns: [],
        rules: [
            {
                name: '仅不喂AI规则',
                enabled: true,
                subRules: [{
                    mode: 'text',
                    rewriteMode: 'program',
                    targets: ['综上所述'],
                    replacements: ['说到这儿'],
                    channel: 'prompt',
                    pickStrategy: 'hash',
                }],
            },
            {
                name: '仅正文落盘规则',
                enabled: true,
                subRules: [{
                    mode: 'text',
                    rewriteMode: 'program',
                    targets: ['一丝'],
                    replacements: ['一点'],
                    channel: 'display',
                }],
            },
            {
                name: '仅雷达监测规则',
                enabled: true,
                subRules: [{
                    mode: 'text',
                    rewriteMode: 'program',
                    targets: ['空气仿佛凝固'],
                    replacements: ['屋里静了下来'],
                    channel: 'monitor',
                }],
            },
        ],
    };

    const displayProcs = compileProcessors(scopeSettings.rules, { channel: 'display' }).dataProcessors;
    const rawAssistantText = '<context>综上所述，空气仿佛凝固，露出一丝笑意。<status>综上所述，一丝</status></context>';

    // Display channel applies ONLY 'display' (and 'both'), leaving 'prompt' and 'monitor' untouched.
    const displayed = applyScopedCompiledReplacements(rawAssistantText, displayProcs, scopeSettings);
    assert.equal(displayed, '<context>综上所述，空气仿佛凝固，露出一点笑意。<status>综上所述，一丝</status></context>');

    // Prompt channel applies ONLY 'prompt' (and 'both') on assistant messages, leaving user/system & <status> untouched!
    const messages1 = [
        { role: 'system', content: '<context>综上所述</context>' },
        { role: 'user', content: '<context>综上所述</context>' },
        { role: 'assistant', content: rawAssistantText },
    ];
    const stats = applyPromptChannelToMessages(messages1, scopeSettings);
    assert.equal(stats.scannedCount, 1);
    assert.equal(stats.modifiedCount, 1);
    assert.equal(messages1[0].content, '<context>综上所述</context>');
    assert.equal(messages1[1].content, '<context>综上所述</context>');
    assert.equal(messages1[2].content, '<context>说到这儿，空气仿佛凝固，露出一丝笑意。<status>综上所述，一丝</status></context>');

    // Prefix cache determinism check: running again produces exact same output
    const messages2 = [{ role: 'assistant', content: rawAssistantText }];
    applyPromptChannelToMessages(messages2, scopeSettings);
    assert.equal(messages2[0].content, messages1[2].content);

    // Radar scan reports both monitor and prompt-only hits inside editable scope without mutating text!
    const radar = scanGovernanceRadar(rawAssistantText, scopeSettings);
    assert.equal(radar.totalHits, 2);
    assert.equal(radar.monitorHits, 1);
    assert.equal(radar.promptOnlyHits, 1);
    assert.ok(radar.items.some((item) => item.matchedText === '空气仿佛凝固' && item.channel === 'monitor'));
    assert.ok(radar.items.some((item) => item.matchedText === '综上所述' && item.channel === 'prompt'));

    // Disabling promptChannelEnabled makes prompt channel a no-op
    const disabledMessages = [{ role: 'assistant', content: rawAssistantText }];
    const disabledStats = applyPromptChannelToMessages(disabledMessages, { ...scopeSettings, promptChannelEnabled: false });
    assert.equal(disabledStats.modifiedCount, 0);
    assert.equal(disabledMessages[0].content, rawAssistantText);
});

test('AI Rewrite matcher skips full_passage-only rules in targeted mode and honors skipDialogue & protectWords', () => {
    const settings = {
        targetScopeTags: [{ tagName: 'context', enabled: true }],
        scopeTags: [],
        scopeExcludePatterns: [],
        rules: [{
            name: 'AI 治理测试',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'ai',
                    targets: ['空气仿佛凝固'],
                    replacements: [],
                    aiScope: 'full_passage',
                },
                {
                    mode: 'text',
                    rewriteMode: 'ai',
                    targets: ['极'],
                    replacements: [],
                    skipDialogue: true,
                    protectWords: ['积极'],
                },
            ],
        }],
    };
    const text = '<context>空气仿佛凝固。“极好！”他很积极，但神情极冷。</context>';
    const matches = collectAiMatches(text, settings, { xmlScopeTag: 'context' });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].matchedText, '极');
    assert.equal(text.slice(matches[0].start - 2, matches[0].end + 1), '神情极冷');
});

test('Flavor Workshop curated rule pack merges idempotently and serializes cleanly via rule governance helpers', () => {
    const pack = buildFlavorWorkshopRulePack();
    assert.equal(pack.length, 12);
    assert.ok(pack.every((rule) => rule.name && Array.isArray(rule.subRules) && rule.subRules.length > 0));
    assert.ok(pack.some((rule) => rule.name.includes('分句手术')));
    assert.ok(pack.some((rule) => rule.name.includes('句壳拆解')));
    assert.ok(pack.some((rule) => rule.name.includes('词池平替')));

    const userRule = { name: '用户自定义规则', enabled: true, subRules: [{ mode: 'text', targets: ['测试词'], replacements: ['替换词'] }] };
    const first = mergeFlavorWorkshopRulePack([userRule]);
    assert.equal(first.addedGroups, 12);
    assert.equal(first.skippedGroups, 0);
    assert.equal(first.nextRules.length, 13);

    const second = mergeFlavorWorkshopRulePack(first.nextRules);
    assert.equal(second.addedGroups, 0);
    assert.equal(second.skippedGroups, 12);
    assert.equal(second.nextRules.length, 13);

    const sub = { mode: 'text', targets: ['A'], replacements: ['B'] };
    assert.equal(hasAdvancedGovernance(sub), false);
    applyGovernanceToSubRule(sub, { channel: 'prompt', pickStrategy: 'hash', skipDialogue: true });
    assert.equal(hasAdvancedGovernance(sub), true);
    assert.equal(normalizeSubRuleGovernance(sub).channel, 'prompt');
    applyGovernanceToSubRule(sub, { channel: 'both', pickStrategy: 'random', skipDialogue: false });
    assert.equal(hasAdvancedGovernance(sub), false);
    assert.equal('channel' in sub, false);

    // Ensure scoped tracked ranges work with advanced governance
    const scopedSource = '<context>他，不由自主地，点点头。</context>';
    const scopedAnchorStart = scopedSource.indexOf('点点头');
    const trackedRes = applyScopedCompiledReplacementsWithTrackedRanges(
        scopedSource,
        compileProcessors([{
            name: 'test',
            enabled: true,
            subRules: [{ mode: 'text', targets: ['不由自主地'], replacements: [''], clauseSurgery: true }],
        }]).dataProcessors,
        { targetScopeTags: [{ tagName: 'context', enabled: true }], scopeTags: [], scopeExcludePatterns: [] },
        [{ id: 't1', start: scopedAnchorStart, end: scopedAnchorStart + 3 }],
    );
    assert.equal(trackedRes.valid, true);
    assert.equal(trackedRes.text, '<context>他，点点头。</context>');
    assert.equal(trackedRes.text.slice(trackedRes.ranges[0].start, trackedRes.ranges[0].end), '点点头');
});
