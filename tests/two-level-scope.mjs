import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    collectAttributedTagRanges,
    resolveTwoLevelScopePlan,
} from '../src/scope/slicer.js';
import {
    migrateLegacyCleanseInsideScopeSettings,
    normalizeScopeExcludePatternList,
    normalizeTargetScopeTagList,
    parseScopeExcludePatternInput,
    parseScopeTagInput,
} from '../src/scope/model.js';
import {
    applyScopedCompiledReplacements,
    compileProcessors,
    countScopedProcessorMatches,
} from '../src/rules/engine.js';
import {
    buildRewriteItems,
    collectAiMatches,
    resolveRewriteTrackedRanges,
} from '../src/aiRewrite/matching.js';
import { renderPromptPure } from '../src/aiRewrite/planning.js';

function compileProgramProcessors(targets, replacement = '平静地') {
    return compileProcessors([
        {
            name: '测试规则组',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets,
                    replacements: [replacement],
                },
            ],
        },
    ]).dataProcessors;
}

function createTwoLevelSettings(overrides = {}) {
    return {
        scopeTagMode: 'protect',
        twoLevelScopeMigrated: true,
        targetScopeTags: normalizeTargetScopeTagList([
            { tagName: 'context', label: '正文', enabled: true },
        ]),
        scopeTags: [
            { id: 'protect-status', startTag: '<status>', label: '状态栏', enabled: true },
            { id: 'protect-div', startTag: '<div>', label: '美化容器', enabled: true },
        ],
        scopeTagBuiltinDismissed: [
            '<UpdateVariable>',
            '<horae>',
            '<horaeevent>',
            '<tableEdit>',
            '<think>',
            '<thinking>',
        ],
        scopeExcludePatterns: normalizeScopeExcludePatternList([
            { pattern: '⟦[\\s\\S]*?⟧', label: '特殊状态块', enabled: true },
        ]),
        rules: [],
        ...overrides,
    };
}

test('parses attributed tags and inline remarks for target tags and beauty exclude regexes', () => {
    const parsedTag = parseScopeTagInput('<div class="card" data-id="1">//状态卡片');
    assert.equal(parsedTag.ok, true);
    assert.equal(parsedTag.value.tagName, 'div');
    assert.equal(parsedTag.value.startTag, '<div>');
    assert.equal(parsedTag.value.endTag, '</div>');
    assert.equal(parsedTag.value.label, '状态卡片');

    const parsedRegex = parseScopeExcludePatternInput('⟦[\\s\\S]*?⟧//状态栏');
    assert.equal(parsedRegex.ok, true);
    assert.equal(parsedRegex.value.pattern, '⟦[\\s\\S]*?⟧');
    assert.equal(parsedRegex.value.label, '状态栏');

    const parsedLiteralRegex = parseScopeExcludePatternInput('/<span class="badge">[\\s\\S]*?<\\/span>/gi//徽章');
    assert.equal(parsedLiteralRegex.ok, true);
    assert.equal(parsedLiteralRegex.value.pattern, '/<span class="badge">[\\s\\S]*?<\\/span>/gi');
    assert.equal(parsedLiteralRegex.value.label, '徽章');
});

test('Level 1 + Level 2 nested scope extracts attributed/nested target tags and strips inner tags and regex blocks', () => {
    const source = [
        '正文外的一丝丝不应该改写。',
        '<context id="scene-1" data-lang="zh">',
        '他一丝丝地走上前。',
        '<status class="hud">生命值：一丝丝</status>',
        '<div class="outer">外层一丝丝<div class="inner">内层一丝丝</div></div>',
        '⟦状态栏：一丝丝⟧',
        '随后他又一丝丝地叹了口气。',
        '</context>',
        '结尾外部一丝丝也保持原样。',
    ].join('');

    const settings = createTwoLevelSettings();
    const processors = compileProgramProcessors(['一丝丝'], '轻轻');
    assert.equal(countScopedProcessorMatches(source, processors, settings), 2);
    const resultText = applyScopedCompiledReplacements(source, processors, settings);

    assert.ok(resultText.startsWith('正文外的一丝丝不应该改写。'));
    assert.ok(resultText.includes('他轻轻地走上前。'));
    assert.ok(resultText.includes('<status class="hud">生命值：一丝丝</status>'));
    assert.ok(resultText.includes('<div class="outer">外层一丝丝<div class="inner">内层一丝丝</div></div>'));
    assert.ok(resultText.includes('⟦状态栏：一丝丝⟧'));
    assert.ok(resultText.includes('随后他又轻轻地叹了口气。'));
    assert.ok(resultText.endsWith('结尾外部一丝丝也保持原样。'));
});

test('same-name nested target tags match the outer balanced pair cleanly', () => {
    const source = '外部一丝丝<context id="outer">前段一丝丝<context>嵌套一丝丝</context>后段一丝丝</context>尾部一丝丝';
    const ranges = collectAttributedTagRanges(source, [{ tagName: 'context', startTag: '<context>', endTag: '</context>' }]);
    assert.equal(ranges.length, 1);
    assert.equal(source.slice(ranges[0].bodyStart, ranges[0].bodyEnd), '前段一丝丝<context>嵌套一丝丝</context>后段一丝丝');

    const settings = createTwoLevelSettings({ scopeTags: [], scopeExcludePatterns: [] });
    const processors = compileProgramProcessors(['一丝丝'], '微微');
    assert.equal(countScopedProcessorMatches(source, processors, settings), 3);
    const resultText = applyScopedCompiledReplacements(source, processors, settings);
    assert.equal(resultText, '外部一丝丝<context id="outer">前段微微<context>嵌套微微</context>后段微微</context>尾部一丝丝');
});

test('falls back to whole text minus Level 2 protections when no Level 1 target tag is enabled', () => {
    const source = '全文一丝丝<status data-kind="top">状态一丝丝</status>中间一丝丝⟦装饰一丝丝⟧末尾一丝丝';
    const settings = createTwoLevelSettings({ targetScopeTags: [] });
    const processors = compileProgramProcessors(['一丝丝'], '悄悄');
    assert.equal(countScopedProcessorMatches(source, processors, settings), 3);
    const resultText = applyScopedCompiledReplacements(source, processors, settings);
    assert.equal(resultText, '全文悄悄<status data-kind="top">状态一丝丝</status>中间悄悄⟦装饰一丝丝⟧末尾悄悄');
});

test('streaming mode handles unclosed target tags and unclosed protected child tags safely', () => {
    const streamingFrame = '头部一丝丝<context>正文一丝丝<status class="live">流式未闭合一丝丝';
    const settings = createTwoLevelSettings();
    const plan = resolveTwoLevelScopePlan(streamingFrame, settings, {
        allowUnclosedTarget: true,
        allowUnclosedProtected: true,
    });
    assert.equal(plan.editableRanges.length, 1);
    assert.equal(
        streamingFrame.slice(plan.editableRanges[0].start, plan.editableRanges[0].end),
        '正文一丝丝'
    );

    const processors = compileProgramProcessors(['一丝丝'], '缓缓');
    assert.equal(countScopedProcessorMatches(streamingFrame, processors, settings, {
        allowUnclosedTarget: true,
        allowUnclosedProtected: true,
    }), 1);
    const resultText = applyScopedCompiledReplacements(streamingFrame, processors, settings, {
        allowUnclosedTarget: true,
        allowUnclosedProtected: true,
    });
    assert.equal(resultText, '头部一丝丝<context>正文缓缓<status class="live">流式未闭合一丝丝');
});

test('AI rewrite matching, tracked ranges, and prompt redaction honor two-level nested scope', () => {
    const source = [
        '外部不禁笑了。',
        '<context id="ch1">',
        '第一段他不禁笑了。',
        '<status class="hud">状态：不禁</status>',
        '⟦提示：不禁⟧',
        '第二段她不禁抬头。',
        '</context>',
    ].join('');

    const settings = createTwoLevelSettings({
        rules: [
            {
                name: 'AI 规则组',
                enabled: true,
                subRules: [
                    {
                        mode: 'text',
                        rewriteMode: 'ai',
                        enabled: true,
                        targets: ['不禁'],
                        replacements: [],
                        aiPromptTemplate: '替换为更自然的动作描写。',
                    },
                ],
            },
        ],
    });
    const aiSettings = { xmlScopeTag: '', maxContextChars: 12000 };

    const matches = collectAiMatches(source, settings, aiSettings);
    assert.equal(matches.length, 2);
    assert.equal(source.slice(matches[0].start, matches[0].end), '不禁');
    assert.equal(source.slice(matches[1].start, matches[1].end), '不禁');

    const items = buildRewriteItems(source, matches, settings, aiSettings);
    assert.equal(items.length, 2);
    assert.ok(items.every((item) => !item.text.includes('状态：不禁') && !item.text.includes('提示：不禁')));

    const tracked = resolveRewriteTrackedRanges(source, items, aiSettings, { settings });
    assert.equal(tracked.valid, true);
    const sentenceRanges = tracked.ranges.filter((range) => range.rangeType === 'sentence');
    assert.equal(sentenceRanges.length, 2);
    assert.ok(sentenceRanges.every((range) => range.start >= source.indexOf('第一段') && range.end <= source.indexOf('</context>')));

    const prompt = renderPromptPure(source, items, settings, aiSettings, '全局模板');
    assert.ok(!prompt.includes('状态：不禁'));
    assert.ok(!prompt.includes('提示：不禁'));
    assert.ok(prompt.includes('[已保护内容]'));
});

test('migrates legacy cleanse-inside settings into Level 1 targetScopeTags without losing builtin protected tags', () => {
    const legacySettings = {
        scopeTagMode: 'cleanse-inside',
        twoLevelScopeMigrated: false,
        targetScopeTags: [],
        scopeTags: [
            { id: 'custom-context', startTag: '<context>', label: '正文', enabled: true },
            { id: 'builtin-scope-tag-5', startTag: '<think>', label: 'COT思维链', enabled: false, builtinKey: '<think>', builtin: true },
        ],
        scopeTagBuiltinDismissed: [],
    };

    const migrated = migrateLegacyCleanseInsideScopeSettings(legacySettings);
    assert.equal(migrated, true);
    assert.equal(legacySettings.scopeTagMode, 'protect');
    assert.equal(legacySettings.twoLevelScopeMigrated, true);
    assert.equal(legacySettings.targetScopeTags.length, 1);
    assert.equal(legacySettings.targetScopeTags[0].tagName, 'context');
    assert.equal(legacySettings.targetScopeTags[0].enabled, true);
    assert.equal(legacySettings.scopeTags.some((tag) => tag.startTag === '<context>'), false);
    assert.equal(legacySettings.scopeTags.some((tag) => tag.startTag === '<think>' && tag.enabled === false), true);
});
