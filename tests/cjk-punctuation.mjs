import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeScopedCjkPunctuation } from '../src/governance/cjkPunctuation.js';
import { applyScopedCompiledReplacements, compileProcessors } from '../src/rules/engine.js';
import { applyPromptChannelToMessages } from '../src/governance/promptChannel.js';
import { initAppContext } from '../src/host/appContext.js';
import { extensionName } from '../src/settings/defaults.js';
import { cleanseMessageDataAtIndex } from '../src/chat/cleanse.js';
import { getMessageDiffMeta } from '../src/diff/messageMeta.js';

const scopedSettings = {
    twoLevelScopeMigrated: true,
    cjkPunctuationNormalizeEnabled: true,
    targetScopeTags: [{ tagName: 'context', startTag: '<context>', endTag: '</context>', enabled: true }],
    scopeTags: [{ tagName: 'status', startTag: '<status>', endTag: '</status>', enabled: true }],
    scopeExcludePatterns: [
        { pattern: 'image###[\\s\\S]*?###', enabled: true, remark: '生图块' },
        { pattern: '<!--[\\s\\S]*?-->', enabled: true, remark: 'HTML注释' },
        { pattern: '⟦[\\s\\S]*?⟧', enabled: true, remark: '状态栏' },
    ],
    scopeTagBuiltinDismissed: [],
};

test('normalizeScopedCjkPunctuation converts English prose punctuation inside Chinese paragraphs while preserving protected blocks, code, URLs, macros, numbers, and pure-English lines', () => {
    const input = [
        '<think>Wait, "don\'t touch CoT!" 3.14?</think>',
        '<context>',
        '<status>HP: 1,000 / Time: 12:30 / Mode: " combat "</status>',
        'image###1girl, solo, "smile", best quality!###',
        '<!-- author note: don\'t send, keep "ascii"! -->',
        '⟦Mood: " Calm ", Rate: 98.5%⟧',
        '她停下脚步, 抬头看向窗外: "今天真的不走了吗?!" 他低声回答: \'再等五分钟...\' (声音很轻).',
        '账单共计1,250.50元, 约定在12:30见面; 详情见 https://example.com/test?a=1&b=2 与 `config.json` 或 {{char}}.',
        'She whispered, "Don\'t worry, it\'s only 3.14 miles away!"',
        '```js',
        'const tip = "中文注释在代码块里也不该改, 对吧?!";',
        '```',
        '最后一句也没写中文句号.',
        '</context>',
    ].join('\n');

    const anchor = '再等五分钟';
    const anchorStart = input.indexOf(anchor);
    const res = normalizeScopedCjkPunctuation(input, scopedSettings, {
        trackedRanges: [{ start: anchorStart, end: anchorStart + anchor.length }],
    });

    assert.equal(res.valid, true);
    assert.ok(res.stats.totalFixed >= 10);

    // Protected CoT, status tag, image###...###, HTML comment, ⟦...⟧, fenced code block, and pure-English paragraph remain untouched
    assert.ok(res.text.includes('<think>Wait, "don\'t touch CoT!" 3.14?</think>'));
    assert.ok(res.text.includes('<status>HP: 1,000 / Time: 12:30 / Mode: " combat "</status>'));
    assert.ok(res.text.includes('image###1girl, solo, "smile", best quality!###'));
    assert.ok(res.text.includes('<!-- author note: don\'t send, keep "ascii"! -->'));
    assert.ok(res.text.includes('⟦Mood: " Calm ", Rate: 98.5%⟧'));
    assert.ok(res.text.includes('She whispered, "Don\'t worry, it\'s only 3.14 miles away!"'));
    assert.ok(res.text.includes('const tip = "中文注释在代码块里也不该改, 对吧?!";'));

    // Chinese prose paragraph has comma, colon, double quotes, ?!, single quotes, ellipsis, parentheses, and period converted cleanly
    assert.ok(res.text.includes('她停下脚步，抬头看向窗外：“今天真的不走了吗？！”他低声回答：‘再等五分钟……’（声音很轻）。'));

    // Numbers, decimals, time colons, URLs, inline code, and {{char}} macro remain intact while surrounding Chinese prose punctuation converts
    assert.ok(res.text.includes('账单共计1,250.50元，约定在12:30见面；详情见 https://example.com/test?a=1&b=2 与 `config.json` 或 {{char}}。'));
    assert.ok(res.text.includes('最后一句也没写中文句号。'));

    // Tracked range projection stays exact
    const projected = res.ranges[0];
    assert.equal(res.text.slice(projected.start, projected.end), anchor);
});

test('applyScopedCompiledReplacements and applyPromptChannelToMessages honor cjkPunctuationNormalizeEnabled', () => {
    const settings = {
        ...scopedSettings,
        promptChannelEnabled: true,
        rules: [
            {
                name: '瘦身',
                enabled: true,
                subRules: [
                    { enabled: true, mode: 'text', rewriteMode: 'program', targets: ['不由得'], replacements: [''] },
                ],
            },
        ],
    };
    const processors = compileProcessors(settings.rules, { channel: 'display' }).dataProcessors;
    const sample = '<context>她不由得叹了口气, 轻声说: "算了吧!"</context>';
    const displayOut = applyScopedCompiledReplacements(sample, processors, settings, { channel: 'display' });
    assert.equal(displayOut, '<context>她叹了口气，轻声说：“算了吧！”</context>');

    const messages = [{ role: 'assistant', content: sample }];
    const promptRes = applyPromptChannelToMessages(messages, settings);
    assert.equal(promptRes.modifiedCount, 1);
    assert.equal(messages[0].content, '<context>她叹了口气，轻声说：“算了吧！”</context>');
});

test('cleanseMessageDataAtIndex normalizes message text silently without polluting Diff Viewer baseline with punctuation-only edits', () => {
    const chat = [
        {
            is_user: false,
            mes: '<context>他推开门, 轻声问: "你在吗?"</context>',
        },
        {
            is_user: false,
            mes: '<context>他不由得推开门, 轻声问: "你在吗?"</context>',
        },
    ];

    const settings = {
        ...scopedSettings,
        enabled: true,
        diffRetentionLimit: 10,
        rules: [
            {
                name: '测试删词',
                enabled: true,
                subRules: [
                    { enabled: true, mode: 'text', rewriteMode: 'program', targets: ['不由得'], replacements: [''] },
                ],
            },
        ],
    };

    initAppContext({
        chat,
        extension_settings: { [extensionName]: settings },
        saveSettingsDebounced: () => {},
        markWindowedChatDirtyFromIndex: () => {},
        getSillyTavernContext: () => ({ chatMetadata: {} }),
    });

    // Case 1: Only punctuation changed -> msg.mes is normalized, and diff baseline equals programMes (zero diff noise!)
    cleanseMessageDataAtIndex(0);
    assert.equal(chat[0].mes, '<context>他推开门，轻声问：“你在吗？”</context>');
    const meta0 = getMessageDiffMeta(chat[0]);
    assert.ok(meta0);
    assert.equal(meta0.originalMes, meta0.programMes);

    // Case 2: Both punctuation AND content rule ("不由得" -> "") changed ->
    // msg.mes has both applied, while meta1.originalMes already has Chinese punctuation so Diff highlights ONLY "不由得"!
    cleanseMessageDataAtIndex(1);
    assert.equal(chat[1].mes, '<context>他推开门，轻声问：“你在吗？”</context>');
    const meta1 = getMessageDiffMeta(chat[1]);
    assert.ok(meta1);
    assert.equal(meta1.originalMes, '<context>他不由得推开门，轻声问：“你在吗？”</context>');
    assert.equal(meta1.programMes, '<context>他推开门，轻声问：“你在吗？”</context>');
});
