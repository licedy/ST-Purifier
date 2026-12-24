import test from 'node:test';
import assert from 'node:assert/strict';

import { applyPunctuationFloodGovernance } from '../src/governance/punctuationGovernance.js';
import { maskCrossFloorRepeatsForPrompt, scanCrossFloorRepeats } from '../src/governance/crossFloorRadar.js';
import { validateAndGuardAiReplacements } from '../src/governance/aiGuard.js';
import {
    addFloorIgnoredFingerprint,
    buildRadarHitFingerprint,
    clearFloorPins,
    deleteMessageFloorPinsSwipe,
    getFloorIgnoredFingerprints,
    removeFloorIgnoredFingerprint,
} from '../src/governance/floorPins.js';
import { applyPromptChannelToMessages } from '../src/governance/promptChannel.js';
import { applyScopedCompiledReplacements, compileProcessors } from '../src/rules/engine.js';

const twoLevelScopeSettings = {
    twoLevelScopeMigrated: true,
    targetScopeTags: [{ tagName: 'context', startTag: '<context>', endTag: '</context>', enabled: true }],
    scopeTags: [{ tagName: 'status', startTag: '<status>', endTag: '</status>', enabled: true }],
    scopeExcludePatterns: [{ pattern: '⟦[\\s\\S]*?⟧', enabled: true, remark: '状态条' }],
    scopeTagBuiltinDismissed: [],
};

test('applyPunctuationFloodGovernance normalizes duplicates and caps excess marks strictly inside two-level narration scope', () => {
    const input = [
        '<think>思考————不要改！！！</think>',
        '<context>',
        '<status>HP————100！！！……</status>',
        '⟦提示————不要动！！！⟧',
        '他停顿了一下————没有说话，转身——望向窗外——又叹了口气。',
        '她喊道：“别走————！！！真的吗……？！”',
        '风吹过………雨落了……夜深了……灯灭了……',
        '太惊人了！！！真快！真冷！真远！真静！',
        '</context>',
    ].join('\n');

    const anchorText = '灯灭了';
    const anchorStart = input.indexOf(anchorText);
    const result = applyPunctuationFloodGovernance(input, {
        ...twoLevelScopeSettings,
        punctuationGovernance: {
            maxDashesPerFloor: 2,
            maxEllipsesPerFloor: 2,
            maxExclamationsPerFloor: 2,
            skipDialogue: true,
        },
    }, {
        trackedRanges: [{ start: anchorStart, end: anchorStart + anchorText.length }],
    });

    assert.equal(result.valid, true);
    assert.ok(result.stats.totalFixed > 0);
    // Outside <context>, inside <status>, inside ⟦...⟧, and inside dialogue quotes remain untouched
    assert.ok(result.text.includes('<think>思考————不要改！！！</think>'));
    assert.ok(result.text.includes('<status>HP————100！！！……</status>'));
    assert.ok(result.text.includes('⟦提示————不要动！！！⟧'));
    assert.ok(result.text.includes('“别走————！！！真的吗……？！”'));
    // Inside narration: 1st dash normalized to ——, 2nd dash kept as ——, 3rd dash downgraded to ，
    assert.ok(result.text.includes('他停顿了一下——没有说话，转身——望向窗外，又叹了口气。'));
    // Ellipses: 1st normalized to ……, 2nd kept, 3rd & 4th downgraded to 。
    assert.ok(result.text.includes('风吹过……雨落了……夜深了。灯灭了。'));
    // Exclamations: 1st collapsed to ！, 2nd kept, 3rd & 4th & 5th downgraded to 。
    assert.ok(result.text.includes('太惊人了！真快！真冷。真远。真静。'));
    // Tracked range still points cleanly to anchorText
    const projected = result.ranges[0];
    assert.equal(result.text.slice(projected.start, projected.end), anchorText);
});

test('scanCrossFloorRepeats detects opening, closing, and recurring motifs while skipping user/status/dialogue and honoring ignored pins', () => {
    const chat = [
        {
            is_user: false,
            mes: '<context><status>血量99</status>夜色悄然降临在静谧的庭院里，她轻轻摩挲着袖口，随后说道：“明天见。”空气里飘着淡淡茶香，一切归于沉寂无声。</context>',
        },
        {
            is_user: true,
            mes: '夜色悄然降临在静谧的庭院里，一切归于沉寂无声。',
        },
        {
            is_user: false,
            mes: '<context><status>血量99</status>夜色悄然降临在静谧的庭院里，他低头端起瓷杯，她轻轻摩挲着袖口。“早点休息。”月光洒在石阶上，一切归于沉寂无声。</context>',
        },
    ];

    const report = scanCrossFloorRepeats(chat, 2, twoLevelScopeSettings);
    assert.equal(report.openingRepeats, 1);
    assert.equal(report.closingRepeats, 1);
    assert.ok(report.motifRepeats >= 1);
    assert.ok(report.items.some((item) => item.kind === 'motif-repeat' && item.matchedText.includes('轻轻摩挲着袖口')));
    // Floor numbers must match SillyTavern 0-based mesid (#0 楼 is assistant, #1 楼 is user — never report #1)
    for (const item of report.items) {
        assert.ok(item.snippet.includes('#0 楼'), `expected 0-indexed #0 楼 in snippet, got: ${item.snippet}`);
        assert.ok(!item.snippet.includes('#1'), `must never shift #0 assistant into #1 user floor: ${item.snippet}`);
    }
    // Status block text must never be flagged
    assert.ok(!report.items.some((item) => item.matchedText.includes('血量')));

    // Ignoring the opening fingerprint suppresses it on subsequent scans
    const openHit = report.items.find((item) => item.kind === 'opening-repeat');
    const filtered = scanCrossFloorRepeats(chat, 2, twoLevelScopeSettings, {
        ignoredFingerprints: new Set([openHit.fingerprint]),
    });
    assert.equal(filtered.openingRepeats, 0);
    assert.equal(filtered.closingRepeats, 1);

    // A repeated 10-char phrase inside long clauses must emit 1 full motif capsule instead of shifted 8-char fragments
    const overlapChat = [
        { is_user: false, mes: '<context>黑暗里指尖反复碾过前壁最酸软的那团嫩肉，直到呼吸彻底乱了节奏。</context>' },
        { is_user: true, mes: '……' },
        { is_user: false, mes: '<context>温热掌心再次擦过前壁最酸软的那团嫩肉，带起一阵细密的颤栗。</context>' },
    ];
    const overlapReport = scanCrossFloorRepeats(overlapChat, 2, twoLevelScopeSettings);
    const motifHits = overlapReport.items.filter((item) => item.kind === 'motif-repeat' && item.rawPhrase.includes('酸软'));
    assert.equal(motifHits.length, 1);
    assert.ok(motifHits[0].rawPhrase.includes('前壁最酸软的那团嫩肉'));
    assert.ok(motifHits[0].snippet.includes('#0 楼'));
});

test('maskCrossFloorRepeatsForPrompt and applyPromptChannelToMessages trim earlier duplicate openings/closings deterministically', () => {
    const messages = [
        {
            role: 'assistant',
            content: '<context><status>OK</status>雨点密集地敲打着窗棂。她在桌前整理好所有信件与账册，然后点亮铜灯继续核对。夜色渐深万籁俱寂。</context>',
        },
        { role: 'user', content: '继续' },
        {
            role: 'assistant',
            content: '<context><status>OK</status>雨点密集地敲打着窗棂。他推开木门走进廊下，顺手收起湿漉漉的油纸伞放在门边。夜色渐深万籁俱寂。</context>',
        },
    ];

    const result = applyPromptChannelToMessages(messages, {
        ...twoLevelScopeSettings,
        promptChannelEnabled: true,
        crossFloorRadarEnabled: true,
        punctuationGovernanceEnabled: false,
        rules: [],
    });

    assert.ok(result.maskedCrossFloorClauses >= 2);
    // Earlier duplicate floor loses repeated opening & closing clauses while preserving core body & <status>
    assert.ok(!messages[0].content.includes('雨点密集地敲打着窗棂'));
    assert.ok(!messages[0].content.includes('夜色渐深万籁俱寂'));
    assert.ok(messages[0].content.includes('<status>OK</status>'));
    assert.ok(messages[0].content.includes('她在桌前整理好所有信件与账册'));
    // Most recent assistant floor remains completely intact for narrative continuity
    assert.ok(messages[2].content.includes('雨点密集地敲打着窗棂'));
    assert.ok(messages[2].content.includes('夜色渐深万籁俱寂'));

    // Re-running is idempotent (prefix-cache friendly)
    const snapshot0 = messages[0].content;
    const secondPass = maskCrossFloorRepeatsForPrompt(messages, {
        ...twoLevelScopeSettings,
        crossFloorRadarEnabled: true,
    });
    assert.equal(secondPass.modifiedCount, 0);
    assert.equal(messages[0].content, snapshot0);
});

test('validateAndGuardAiReplacements rejects length explosion, empty collapse, and re-oiling while sanitizing unprompted em-dashes', () => {
    const original = '他站在门口看着她。她轻轻点点头，没有再说话。走廊里一片漆黑，只有远处的路灯亮着微弱的光。';
    const s1Start = 0;
    const s1End = '他站在门口看着她。'.length;
    const s2Start = s1End;
    const s2End = s2Start + '她轻轻点点头，没有再说话。'.length;
    const s3Start = s2End;
    const s3End = original.length;

    const guarded = validateAndGuardAiReplacements(original, [
        {
            start: s1Start,
            end: s1End,
            rewritten: '他站在门口看着她，微不可察地挑了挑眉。',
            strategy: 'sentence',
        },
        {
            start: s2Start,
            end: s2End,
            rewritten: '她停顿片刻——随后点了点头。',
            strategy: 'sentence',
        },
        {
            start: s3Start,
            end: s3End,
            rewritten: '他'.repeat(260),
            strategy: 'sentence',
        },
    ], { aiRewriteGuardEnabled: true });

    assert.equal(guarded.rejectedCount, 2);
    assert.equal(guarded.sanitizedCount, 1);
    // 1st rejected for newly introducing "微不可察"
    assert.equal(guarded.replacements[0].strategy, 'ai-guard-oil-rejected');
    assert.equal(guarded.replacements[0].rewritten, original.slice(s1Start, s1End));
    // 2nd sanitized unprompted em-dash to comma
    assert.equal(guarded.replacements[1].strategy, 'sentence');
    assert.equal(guarded.replacements[1].rewritten, '她停顿片刻，随后点了点头。');
    // 3rd rejected for length explosion
    assert.equal(guarded.replacements[2].strategy, 'ai-guard-length-rejected');
    assert.equal(guarded.replacements[2].rewritten, original.slice(s3Start, s3End));

    // Cliché already present in original slice is allowed if not newly introduced
    const preOily = '他微不可察地笑了笑。';
    const allowExisting = validateAndGuardAiReplacements(preOily, [
        { start: 0, end: preOily.length, rewritten: '他微不可察地点了点头。', strategy: 'sentence' },
    ], { aiRewriteGuardEnabled: true });
    assert.equal(allowExisting.rejectedCount, 0);
    assert.equal(allowExisting.replacements[0].rewritten, '他微不可察地点了点头。');
});

test('floorPins stores branch-scoped ignored fingerprints and shifts swipe indices on swipe deletion', () => {
    const msg = { swipes: ['a', 'b', 'c'], swipe_id: 2, mes: 'c' };
    const fp1 = buildRadarHitFingerprint({ channel: 'monitor', ruleName: '软八股', matchedText: '仿佛', snippet: '…【仿佛】…' });
    const fp2 = 'cross:open:deadbeef';

    assert.equal(addFloorIgnoredFingerprint(msg, fp1, 'swipe:0'), true);
    assert.equal(addFloorIgnoredFingerprint(msg, fp1, 'swipe:0'), false);
    assert.equal(addFloorIgnoredFingerprint(msg, fp2, 'swipe:2'), true);

    assert.equal(getFloorIgnoredFingerprints(msg, 'swipe:0').has(fp1), true);
    assert.equal(getFloorIgnoredFingerprints(msg, 'swipe:2').has(fp2), true);

    // Deleting swipe 1 shifts swipe:2 -> swipe:1 while keeping swipe:0 intact
    assert.equal(deleteMessageFloorPinsSwipe(msg, 1), true);
    assert.equal(getFloorIgnoredFingerprints(msg, 'swipe:0').has(fp1), true);
    assert.equal(getFloorIgnoredFingerprints(msg, 'swipe:1').has(fp2), true);
    assert.equal(getFloorIgnoredFingerprints(msg, 'swipe:2').size, 0);

    assert.equal(removeFloorIgnoredFingerprint(msg, fp2, 'swipe:1'), true);
    assert.equal(getFloorIgnoredFingerprints(msg, 'swipe:1').size, 0);
    assert.equal(clearFloorPins(msg, 'swipe:0'), true);
    assert.equal(msg.__blai_floor_pins, undefined);
});

test('applyScopedCompiledReplacements runs punctuation flood governance when enabled on settings', () => {
    const settings = {
        ...twoLevelScopeSettings,
        punctuationGovernanceEnabled: true,
        punctuationGovernance: { maxDashesPerFloor: 1, maxEllipsesPerFloor: 1, maxExclamationsPerFloor: 1 },
        rules: [
            {
                name: '测试',
                enabled: true,
                subRules: [
                    { enabled: true, mode: 'text', rewriteMode: 'program', targets: ['非常'], replacements: ['很'] },
                ],
            },
        ],
    };
    const processors = compileProcessors(settings.rules, { channel: 'display' }).dataProcessors;
    const input = '<context>非常冷——风刮过——雪落了！门开了！</context>';
    const output = applyScopedCompiledReplacements(input, processors, settings, { channel: 'display' });
    assert.equal(output, '<context>很冷——风刮过，雪落了！门开了。</context>');
});
