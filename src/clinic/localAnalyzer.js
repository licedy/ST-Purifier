// Zero-latency offline heuristic diagnostic & clustering engine for Sentence Clinic (病句框).
// Diagnoses existing rule hits/gate blocks and infers ready-to-preview ST-Purifier operator drafts offline.

import { compileProcessors, inspectScopedFloorGovernance } from '../rules/engine.js';
import { getOperatorDisplayLabel, inferSubRuleOperator, normalizeSubRuleGovernance } from '../rules/model.js';
import { scanGovernanceRadar } from '../governance/radar.js';
import { collectAiMatches } from '../aiRewrite/matching.js';
import { simulateDraftOnSentences } from './model.js';

const HOLLOW_ADVERB_CANDIDATES = [
    '不自觉地', '下意识地', '微不可察地', '不可察觉地', '鬼使神差地', '莫名地', '不由自主地',
    '情不自禁地', '若有所思地', '似笑非笑地', '意味深长地', '漫不经心地', '不动声色地',
    '近乎贪婪地', '近乎虔诚地', '近乎残忍地', '近乎粗暴地', '一字一顿地', '一寸寸地', '一点点地',
];

const SOMATIC_ANCHOR_GROUPS = [
    {
        key: 'throat',
        label: '喉结吞咽躯体套话',
        keywords: ['喉结', '喉头'],
        verbs: ['滚动', '滑动', '一滚', '微动', '上下滚动', '吞咽'],
        skeleton: '(喉结|喉头) + (上下|轻轻|微微|艰难地)? + (滚动|滑动|一滚|微动)',
    },
    {
        key: 'knuckle',
        label: '指节/指尖紧绷套话',
        keywords: ['指节', '指骨', '指尖', '手指'],
        verbs: ['泛白', '发白', '微蜷', '蜷缩', '收紧', '发颤', '微颤'],
        skeleton: '(指节|指骨|指尖) + (微微|隐隐|轻轻|有些)? + (泛白|发白|微蜷|发颤)',
    },
    {
        key: 'gaze',
        label: '眼神瞳孔微表情套话',
        keywords: ['瞳孔', '眸色', '眼底', '眸光', '视线', '目光', '眼眸'],
        verbs: ['微缩', '骤缩', '一缩', '一暗', '微暗', '沉了沉', '深了深', '闪过', '掠过', '泛起'],
        skeleton: '(瞳孔|眸色|眼底|眸光) + (微微|骤然|瞬间)? + (一缩|微缩|一暗|沉了沉|深了深)',
    },
    {
        key: 'breath',
        label: '呼吸心跳停滞套话',
        keywords: ['呼吸', '心跳', '气息', '胸口'],
        verbs: ['一滞', '微滞', '一窒', '漏了一拍', '乱了一拍', '沉重', '发紧'],
        skeleton: '(呼吸|气息|心跳) + (微微|骤然|瞬间)? + (一滞|一窒|漏了一拍|乱了一拍)',
    },
    {
        key: 'lip_brow',
        label: '唇角眉梢机械弧度套话',
        keywords: ['嘴角', '唇角', '眉头', '眉心', '薄唇'],
        verbs: ['勾起', '扬起', '扯出', '微蹙', '紧锁', '抿成一条直线', '弧度'],
        skeleton: '(嘴角|唇角) + (微微|轻轻)? + (勾起|扯出) + (一抹|一丝|一个)? + (弧度|冷笑|笑意)?',
    },
];

const STRUCTURAL_SHELL_PATTERNS = [
    {
        id: 'not_a_but_b',
        label: '“不是…而是…”否定对照伪深刻句壳',
        testRegex: /不是([^，。！？；\n]{1,18})[，,]\s*而是([^，。！？；\n]{1,24})/u,
        targetRegex: '不是[^，。！？；\\n]{1,18}[，,]\\s*而是([^，。！？；\\n]{1,24})',
        replacement: '$1',
    },
    {
        id: 'rather_than',
        label: '“与其说…不如说…”否定对照句壳',
        testRegex: /与其说(?:是)?([^，。！？；\n]{1,18})[，,]\s*不如说(?:是)?([^，。！？；\n]{1,24})/u,
        targetRegex: '与其说(?:是)?[^，。！？；\\n]{1,18}[，,]\\s*不如说(?:是)?([^，。！？；\\n]{1,24})',
        replacement: '$1',
    },
    {
        id: 'emotion_named',
        label: '“某种名为 X 的情绪”心理贴标签句壳',
        testRegex: /(?:某种|一种)(?:名为|叫做)[“"「]?([^”"」，。！？\n]{1,10})[”"」]?的(?:情绪|情愫|感觉|冲动|欲望)/u,
        targetRegex: '(?:某种|一种)(?:名为|叫做)[“"「]?([^”"」，。！？\\n]{1,10})[”"」]?的(?:情绪|情愫|感觉|冲动|欲望)',
        replacement: '$1',
    },
    {
        id: 'as_if_confirming',
        label: '“像是在确认什么/宣示主权”心理说明书尾巴',
        testRegex: /[，,]\s*(?:像是在|仿佛在|似乎在)(?:确认|证明|宣示|掩饰|克制|压抑)着?什么(?:似的|一般)?/u,
        targetRegex: '[，,]\\s*(?:像是在|仿佛在|似乎在)(?:确认|证明|宣示|掩饰|克制|压抑)着?什么(?:似的|一般)?',
        replacement: '',
    },
    {
        id: 'fraction_ratio',
        label: '“三分…七分…”扇形图比例情绪套话',
        testRegex: /[三两四]分[^，。！？\n]{1,6}[，,、]?\s*[六七八]分[^，。！？\n]{1,8}/u,
        operator: 'monitor_only',
        targetRegex: '[三两四]分[^，。！？\\n]{1,6}[，,、]?\\s*[六七八]分[^，。！？\\n]{1,8}',
        replacement: '',
    },
];

function findBestExistingGroupName(rules = [], operator, keywordHint = '') {
    const list = Array.isArray(rules) ? rules : [];
    if (keywordHint) {
        const byHint = list.find((r) => String(r?.name || '').includes(keywordHint) && r?.enabled !== false);
        if (byHint) return byHint.name;
    }
    const byOp = list.find((r) => {
        const sub = Array.isArray(r?.subRules) ? r.subRules[0] : null;
        return sub && inferSubRuleOperator(sub) === operator;
    });
    return byOp ? byOp.name : '';
}

/**
 * Checks whether a sentence ALREADY hits active/disabled/monitor/prompt rules in settings.rules,
 * and explains clearly why it did or did not modify the sentence.
 */
export function diagnoseExistingRuleCoverage(sentence, settings = {}) {
    const text = String(sentence || '').trim();
    if (!text) return [];
    const isolatedSettings = {
        ...settings,
        twoLevelScopeMigrated: true,
        targetScopeTags: [],
        scopeTags: [],
        scopeExcludePatterns: [],
    };

    const findings = [];

    // 1. Display channel active hits
    const displayInspection = inspectScopedFloorGovernance(text, isolatedSettings, {
        channel: 'display',
        hashSeed: 'clinic-diagnose',
    });
    for (const hit of (displayInspection.hits || [])) {
        findings.push({
            type: 'active_display',
            label: `已被现有规则净化：《${hit.ruleName}》`,
            detail: `命中「${hit.matchedText}」→ ${hit.replacementText ? `替换为「${hit.replacementText}」` : '直接切除'}（若某楼未生效，请检查该词是否在对话引号或受保护标签内）`,
        });
    }

    // 2. Monitor channel hits
    const radar = scanGovernanceRadar(text, isolatedSettings);
    for (const item of (radar?.items || [])) {
        findings.push({
            type: 'active_monitor',
            label: `已命中软八股监测：《${item.ruleName}》`,
            detail: `命中「${item.matchedText}」——当前策略为“仅胶囊标亮不硬删”，点击楼层「AI 润色本楼」即可由副 API 改写整句。`,
        });
    }

    // 3. Prompt-only channel hits
    const { dataProcessors: promptProcs } = compileProcessors(settings.rules || [], { channel: 'prompt' });
    if (promptProcs.length > 0 && (displayInspection.hits || []).length === 0) {
        const promptInspected = inspectScopedFloorGovernance(text, isolatedSettings, {
            channel: 'prompt',
            hashSeed: 'clinic-diagnose',
        });
        for (const hit of (promptInspected.hits || [])) {
            findings.push({
                type: 'active_prompt',
                label: `已命中 Prompt 防传染规则：《${hit.ruleName}》`,
                detail: `命中「${hit.matchedText}」——该规则设为“仅不喂 AI”，聊天界面保留原文，但在发给模型生成下一楼时会自动剥离。`,
            });
        }
    }

    // 4. Secondary API auto-rewrite rule hits
    const aiHits = collectAiMatches(text, isolatedSettings, { forceWholeMessage: true }, { includeMonitor: false });
    for (const hit of aiHits) {
        findings.push({
            type: 'active_ai',
            label: `已命中副 API 润色规则：《${hit.ruleName || hit.ruleLabel}》`,
            detail: `命中「${hit.matchedText}」——开启副 API 自动触发或点「AI 润色本楼」时会整句改写。`,
        });
    }

    // 5. Disabled rule check
    for (const rule of (settings.rules || [])) {
        if (rule?.enabled !== false) continue;
        for (const sub of (rule.subRules || [])) {
            for (const t of (sub?.targets || [])) {
                if (t && (sub.mode || 'text') === 'text' && text.includes(t)) {
                    findings.push({
                        type: 'disabled_rule',
                        label: `命中已关闭的规则组：《${rule.name}》`,
                        detail: `包含词条「${t}」，但该规则组当前处于关闭状态，开启即可生效。`,
                    });
                    break;
                }
            }
        }
    }

    return findings;
}

/**
 * Splits a sentence into sub-clauses and produces instant offline rule draft recommendations.
 */
export function analyzeSentenceLocally(sentence, settings = {}) {
    const text = String(sentence || '').trim();
    const rules = settings?.rules || [];
    const existingFindings = diagnoseExistingRuleCoverage(text, settings);
    const proposals = [];

    if (!text) {
        return { sentence: text, existingFindings, proposals };
    }

    // 1. Check structural shells (不是...而是..., 某种名为..., 像是在确认什么...)
    for (const shell of STRUCTURAL_SHELL_PATTERNS) {
        const matched = shell.testRegex.exec(text);
        if (!matched) continue;
        const op = shell.operator || 'pattern_unwrap';
        const targetGroup = findBestExistingGroupName(
            rules,
            op,
            op === 'monitor_only' ? '监测' : '句壳',
        );
        const rawDraft = {
            action: targetGroup ? 'append_existing' : 'create_group',
            targetRuleName: targetGroup,
            newGroupName: targetGroup || `${getOperatorDisplayLabel(op)}·句式治理`,
            operator: op,
            channel: op === 'monitor_only' ? 'monitor' : 'both',
            mode: 'regex',
            rewriteMode: 'program',
            skipDialogue: true,
            targets: [shell.targetRegex],
            replacements: [shell.replacement],
            remark: shell.label,
        };
        const sim = simulateDraftOnSentences([text], rawDraft, rules);
        proposals.push({
            id: `local_${shell.id}`,
            source: 'local',
            title: shell.label,
            severityLabel: op === 'monitor_only' ? '建议胶囊监测 + AI润色' : '固定句壳 · 建议自动拆解',
            explanation: op === 'monitor_only'
                ? `检测到典型比例式套话「${matched[0]}」，直接硬删易留残句，建议归入软八股监测胶囊，按需一键交由副 API 润色。`
                : `检测到高频 AI 伪深刻句壳「${matched[0]}」，可用【句壳拆解（正则捕获）】剥去外壳、保留核心表意。`,
            sampleSentences: [text],
            sentenceIds: [],
            draft: sim.draft,
            previews: sim.previews,
        });
    }

    // 2. Check hollow adverbs (X地)
    const hitAdverbs = HOLLOW_ADVERB_CANDIDATES.filter((adv) => text.includes(adv));
    if (hitAdverbs.length > 0) {
        const targetGroup = findBestExistingGroupName(rules, 'word_delete', '状语')
            || findBestExistingGroupName(rules, 'word_delete', '直删');
        const rawDraft = {
            action: targetGroup ? 'append_existing' : 'create_group',
            targetRuleName: targetGroup,
            newGroupName: targetGroup || '直删瘦身·虚浮状语清理',
            operator: 'word_delete',
            channel: 'both',
            mode: 'text',
            rewriteMode: 'program',
            skipDialogue: true,
            targets: hitAdverbs,
            replacements: [''],
            remark: '虚浮心理/程度修饰副词直删',
        };
        const sim = simulateDraftOnSentences([text], rawDraft, rules);
        proposals.push({
            id: 'local_hollow_adverb',
            source: 'local',
            title: `冗余虚浮状语（${hitAdverbs.join('、')}）`,
            severityLabel: '高频水词 · 建议直删瘦身',
            explanation: `句中「${hitAdverbs.join('、')}」属于典型的 AI 机械垫词，删去后不影响主谓宾剧情动作，更干净利落。`,
            sampleSentences: [text],
            sentenceIds: [],
            draft: sim.draft,
            previews: sim.previews,
        });
    }

    // 3. Check short somatic / micro-expression clauses for Clause Surgery
    const clauses = text
        .split(/[，,。！？；\n]+/u)
        .map((c) => c.replace(/[“”‘’「」『』]/gu, '').trim())
        .filter((c) => c.length >= 3);

    for (const group of SOMATIC_ANCHOR_GROUPS) {
        const hitClause = clauses.find((cl) => (
            group.keywords.some((kw) => cl.includes(kw))
            && (group.verbs.some((vb) => cl.includes(vb)) || cl.length <= 14)
        ));
        if (!hitClause) continue;
        const hasGuardChar = /[着把被像对往朝落到]/u.test(hitClause);
        const netLen = hitClause.length;

        if (!hasGuardChar && netLen <= 20) {
            const targetGroup = findBestExistingGroupName(rules, 'clause_surgery', '分句手术');
            const strippedClause = hitClause.replace(/^(?:他|她|你|我|男人|女人|少年|少女)的?/u, '').trim();
            const rawDraft = {
                action: targetGroup ? 'append_existing' : 'create_group',
                targetRuleName: targetGroup,
                newGroupName: targetGroup || '分句手术·独立微表情与躯体套话切除',
                operator: 'clause_surgery',
                channel: 'both',
                mode: 'text',
                rewriteMode: 'program',
                skipDialogue: true,
                maxClauseLen: Math.max(18, netLen + 2),
                targets: strippedClause.length >= 3 ? [strippedClause] : [],
                skeletons: [group.skeleton],
                replacements: [''],
                remark: group.label,
            };
            const sim = simulateDraftOnSentences([text], rawDraft, rules);
            proposals.push({
                id: `local_somatic_${group.key}`,
                source: 'local',
                title: `独立短分句套话：${group.label}`,
                severityLabel: '独立废分句 · 推荐分句手术刀',
                explanation: `短分句「${hitClause}」（净长 ${netLen} 字）是独立插入的躯体反应套话。使用【分句手术刀】可整句切除并自动继承前移主语、缝合句末标点；且内置介词保护（着/把/被）不会误删真正的及物剧情长句。`,
                sampleSentences: [text],
                sentenceIds: [],
                draft: sim.draft,
                previews: sim.previews,
            });
        } else {
            // Long or transitive somatic clause -> recommend monitor_only + AI polish instead of reckless deletion!
            const targetGroup = findBestExistingGroupName(rules, 'monitor_only', '软八股');
            const anchorHit = group.keywords.find((kw) => hitClause.includes(kw)) || hitClause.slice(0, 6);
            const rawDraft = {
                action: targetGroup ? 'append_existing' : 'create_group',
                targetRuleName: targetGroup,
                newGroupName: targetGroup || '软八股监测·高频躯体与意象胶囊',
                operator: 'monitor_only',
                channel: 'monitor',
                mode: 'text',
                rewriteMode: 'program',
                skipDialogue: true,
                targets: [hitClause.length <= 12 ? hitClause : anchorHit],
                replacements: [''],
                remark: `${group.label}（耦合剧情，建议胶囊监测）`,
            };
            const sim = simulateDraftOnSentences([text], rawDraft, rules);
            proposals.push({
                id: `local_somatic_monitor_${group.key}`,
                source: 'local',
                title: `与动作耦合的${group.label}`,
                severityLabel: '长句/带介词 · 建议软八股监测',
                explanation: `分句「${hitClause}」长度为 ${netLen} 字或带有及物关联字（着/把/被等），直接用程序硬删容易把前后动作砍断。建议放入【软八股监测】标亮胶囊，看到腻了点「AI 润色本楼」整句自然改写。`,
                sampleSentences: [text],
                sentenceIds: [],
                draft: sim.draft,
                previews: sim.previews,
            });
        }
    }

    // 4. Fallback proposal when no built-in heuristic matched yet: provide an editable template + guide user to click AI拆解
    if (proposals.length === 0) {
        const shortClauses = clauses.filter((c) => c.length >= 4 && c.length <= 16);
        const seedPhrase = shortClauses[0] || text.slice(0, Math.min(14, text.length));
        const preferMonitor = text.length > 18 || /[着把被让给向往]/u.test(seedPhrase);
        const op = preferMonitor ? 'monitor_only' : 'clause_surgery';
        const targetGroup = findBestExistingGroupName(rules, op);
        const rawDraft = {
            action: targetGroup ? 'append_existing' : 'create_group',
            targetRuleName: targetGroup,
            newGroupName: targetGroup || `${getOperatorDisplayLabel(op)}·病句框自定义`,
            operator: op,
            channel: op === 'monitor_only' ? 'monitor' : 'both',
            mode: 'text',
            rewriteMode: 'program',
            skipDialogue: true,
            maxClauseLen: 18,
            targets: [seedPhrase],
            replacements: [''],
            remark: '病句框手动/快速提取',
        };
        const sim = simulateDraftOnSentences([text], rawDraft, rules);
        proposals.push({
            id: 'local_custom_fallback',
            source: 'local',
            title: '未命中固定内置模板（可点「✨ AI 拆解此句」深度归纳，或直接微调下方草稿）',
            severityLabel: preferMonitor ? '建议先设监测或交 AI 归纳' : '可按短分句切除微调',
            explanation: '此句不属于单一固定连接词套壳，可能属于复合描写习惯。建议点击【✨ AI 拆解此句】或积攒多句后点击【✨ AI 批量聚类归纳】，让内置 AI 归纳共性槽位骨架。',
            sampleSentences: [text],
            sentenceIds: [],
            draft: sim.draft,
            previews: sim.previews,
        });
    }

    return {
        sentence: text,
        existingFindings,
        proposals,
    };
}

/**
 * Offline N-gram & category fast clustering across all pending sentences in settings.sentenceInbox.
 * Surfaces repeated CJK phrases (4~12 chars appearing across >= 2 inbox sentences) plus shared heuristic families!
 */
export function clusterInboxLocally(inboxItems = [], settings = {}) {
    const pending = (Array.isArray(inboxItems) ? inboxItems : []).filter((it) => it && it.status !== 'resolved' && it.text);
    if (pending.length === 0) return [];

    const rules = settings?.rules || [];
    const clusters = [];

    // 1. Exact shared CJK substring mining (4..12 chars across >= 2 pending sentences)
    const gramMap = new Map();
    pending.forEach((item) => {
        const cleanChunks = item.text.match(/[\p{Script=Han}]{4,28}/gu) || [];
        const seenInItem = new Set();
        for (const chunk of cleanChunks) {
            const maxL = Math.min(18, chunk.length);
            for (let len = maxL; len >= 4; len--) {
                for (let i = 0; i + len <= chunk.length; i++) {
                    const sub = chunk.slice(i, i + len);
                    if (seenInItem.has(sub)) continue;
                    seenInItem.add(sub);
                    let bucket = gramMap.get(sub);
                    if (!bucket) {
                        bucket = [];
                        gramMap.set(sub, bucket);
                    }
                    bucket.push(item);
                }
            }
        }
    });

    const repeatedPhrases = [...gramMap.entries()]
        .filter(([, items]) => items.length >= 2)
        .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length);

    const chosenPhrases = [];
    for (const [phrase, items] of repeatedPhrases) {
        if (chosenPhrases.some((prev) => prev.phrase.includes(phrase) || phrase.includes(prev.phrase))) {
            continue;
        }
        chosenPhrases.push({ phrase, items });
        if (chosenPhrases.length >= 6) break;
    }

    chosenPhrases.forEach(({ phrase, items }, idx) => {
        const sampleTexts = items.map((it) => it.text);
        const sentenceIds = items.map((it) => it.id);
        const isShortStandalone = phrase.length <= 10 && !/[着把被让在从向]/u.test(phrase);
        const op = isShortStandalone ? 'clause_surgery' : 'monitor_only';
        const targetGroup = findBestExistingGroupName(rules, op);
        const rawDraft = {
            action: targetGroup ? 'append_existing' : 'create_group',
            targetRuleName: targetGroup,
            newGroupName: targetGroup || `${getOperatorDisplayLabel(op)}·高频共性套话`,
            operator: op,
            channel: op === 'monitor_only' ? 'monitor' : 'both',
            mode: 'text',
            rewriteMode: 'program',
            skipDialogue: true,
            maxClauseLen: 18,
            targets: [phrase],
            replacements: [''],
            remark: `病句框共性短语（出现 ${items.length} 次）`,
        };
        const sim = simulateDraftOnSentences(sampleTexts, rawDraft, rules);
        clusters.push({
            id: `local_cluster_phrase_${idx}`,
            source: 'local-cluster',
            title: `高频重复短语：【${phrase}】（共 ${items.length} 句命中）`,
            severityLabel: items.length >= 3 ? `高频共性 (${items.length}次) · 建议立即治理` : `重复出现 (${items.length}次)`,
            explanation: isShortStandalone
                ? `该表达在你的病句框中重复出现 ${items.length} 次，属于短句惯用套话，可用【分句手术刀】在独立成句时自动切除。`
                : `该短语在病句框中重复出现 ${items.length} 次，因与句子动作耦合较紧，默认推荐【软八股监测】（标亮胶囊 + 一键 AI 润色本楼），也可切换为其他算子。`,
            sampleSentences: sampleTexts,
            sentenceIds,
            draft: sim.draft,
            previews: sim.previews,
        });
    });

    // 2. Group remaining items by local heuristic family
    const familyBuckets = new Map();
    for (const item of pending) {
        const local = analyzeSentenceLocally(item.text, settings);
        const top = local.proposals[0];
        if (!top || top.id === 'local_custom_fallback') continue;
        let bucket = familyBuckets.get(top.id);
        if (!bucket) {
            bucket = { template: top, items: [] };
            familyBuckets.set(top.id, bucket);
        }
        bucket.items.push(item);
    }

    for (const [familyId, { template, items }] of familyBuckets.entries()) {
        const sampleTexts = items.map((it) => it.text);
        const sentenceIds = items.map((it) => it.id);
        const sim = simulateDraftOnSentences(sampleTexts, template.draft, rules);
        clusters.push({
            id: `local_family_${familyId}`,
            source: 'local-cluster',
            title: `${template.title}（病句框命中 ${items.length} 句）`,
            severityLabel: items.length >= 2 ? `同类病灶 (${items.length}句) · 建议并入规则` : template.severityLabel,
            explanation: template.explanation,
            sampleSentences: sampleTexts,
            sentenceIds,
            draft: sim.draft,
            previews: sim.previews,
        });
    }

    return clusters;
}
