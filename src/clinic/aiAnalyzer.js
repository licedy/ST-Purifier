// Built-in Secondary API Rule Clinic Assistant for ST-Purifier (病句框 AI 拆解与批量聚类归纳助手).
// Feeds ST-Purifier's 5 Gates + 7 Execution Operators + active rule group directory into the configured Secondary API,
// returning structured clusters, plain-Chinese pathology explanations, and live-simulated rule drafts.

import {
    buildAiRewriteGenerateRawConfig,
    getAiRewriteTransport,
    getTavernHelperGenerationApi,
    requestAiRewrite,
} from '../aiRewrite/generation.js';
import { requestAiRewriteViaProxy } from '../aiRewrite/isolatedRequest.js';
import { getSillyTavernContextSnapshot } from '../host/context.js';
import { summarizeExistingRuleGroups, simulateDraftOnSentences } from './model.js';

const CLINIC_ENGINE_SPEC_PROMPT = `你是【净化工坊（ST-Purifier）】内置的文本治理架构师与病句规则归纳专家。
你的任务是帮不会写正则和槽位骨架的用户：
1) 看穿病句为什么读着“油腻、AI味重、机械复读或别扭”，判断问题大不大（该直接自动删改、仅胶囊监测按需润色、还是偶发正常描写不必动）；
2) 在病句框有多条句子时，把【句式/套路雷同】的句子聚成同一簇（Cluster），告诉用户哪些是高频共性病灶；
3) 为每一簇精准匹配净化工坊的【底层执行算子 + 生效通道 + 现有规则组】，生成可直接落盘执行的规则草稿。

【净化工坊的底层运作机制（你必须严格遵循）】
一、五大防误伤门禁：
- skipDialogue（默认 true）：自动跳过对话引号（“”「」『』），只改旁白，保护角色台词。
- maxClauseLen（6~40，默认 18）：仅对净字数不超过上限的短分句动刀，绝不误删长剧情句。
- 介词及物动作保护：分句含“着/把/被/像/对/往/朝/落/到”时，分句手术刀自动放行，防止砍断真正推动剧情的动作。

二、七大底层执行算子（operator 枚举值必须严格取以下之一）：
1. "clause_surgery"（分句手术刀）：
   - 适用：独立成短分句的躯体/眼神/喉结/呼吸/微表情废话（如“他的指节微微泛白，” “喉结上下滚动了一下。”）。
   - 效果：整句切除该短分句，自动将前移主语过继给下一分句（“他的指节泛白，转身走了。”→“他转身走了。”），句尾删后自动把前逗号晋升为句号。
   - 写法：mode 填 "text"，replacements 填 [""]，优先在 skeletons 数组中写可读槽位组合骨架（用 + 连接槽位，? 表示可选槽位，括号内用 | 分隔同义词），例如：
     "(喉结|喉头) + (上下|轻轻|微微)? + (滚动|滑动|一滚)"
     同时可在 targets 填入 1~4 个最典型的字面短语兜底（注意去掉开头的“他/她/他的”主语，以免阻碍主语过继！）。
2. "word_delete"（直删瘦身）：
   - 适用：嵌在句子中间、删掉后主谓宾依然完整通顺的虚浮修饰词/心理垫词/冗余副词（如“不自觉地”、“微不可察地”、“莫名地”）。
   - 写法：mode 填 "text"，targets 填具体词条数组，replacements 填 [""]（引擎会自动缝合删词后多余标点）。
3. "pattern_unwrap"（句壳拆解）：
   - 适用：固定伪深刻句法套壳（如“不是A，而是B”、“与其说A，不如说B”、“某种名为‘X’的情绪”、句尾“，像是在确认什么似的”）。
   - 写法：mode 必须填 "regex"，targets 填 JavaScript 正则字符串（严禁写可能匹配空串的正则，量词须有上下界如 {1,20}，且不带首尾斜杠 /.../），replacements 填捕获组提取（如 ["$1"] 保留核心词，或 [""] 削去句尾说明书尾巴）。
4. "hash_pool"（词池平替）：
   - 适用：仅用于北方儿化音/语域校准（如“那儿”→["那里","那边"]）或极高频干瘪突兀动词降级（如“猛地”→["忽然","突然","一下子"]）。
   - 【铁律】：严禁把躯体/神态套话替换成另一句同义八股（例如严禁把“指节发白”替换成“指节绷得泛白”）！躯体废话一律用 clause_surgery 切掉或用 monitor_only 监测！
5. "monitor_only"（软八股监测胶囊）：
   - 适用：高频意象或与真实剧情动作紧紧缠在一起的套路（直接用程序删改会把句子砍断、造成语病）。
   - 效果：channel 填 "monitor"，正文不硬删，在楼层底部标亮橙色胶囊；用户觉得腻时点“AI 润色本楼”整句换写。
6. "ai_rewrite"（副 API 句级润色）：
   - 适用：确实需要每次自动/手动由副模型重写整句的复杂油腻句式。rewriteMode 填 "ai"，并在 aiPromptTemplate 写明简短改写指令。
7. "obfuscate"（避敏混淆）：仅用于敏感词插符/拼音防拦截，普通文风治理不要选它。

三、四大生效通道（channel 枚举值）：
- "both"：正文直接净化 + 发给主模型前同步洗净防传染（最常用，适用于 clause_surgery / word_delete / pattern_unwrap / hash_pool）。
- "prompt"：仅不喂给 AI（聊天界面保留原文不动，但在发给主模型生成下一楼时静默剥离，切断模型照抄复读）。
- "monitor"：仅软八股胶囊标亮提醒（配合点击“AI 润色本楼”整句改写）。
- "display"：仅修改当前显示正文。`;

export function extractJsonObjectFromText(rawText = '') {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) throw new Error('副 API 返回内容为空');

    const unfenced = trimmed
        .replace(/^```(?:json)?\s*/iu, '')
        .replace(/\s*```$/iu, '')
        .trim();

    try {
        return JSON.parse(unfenced);
    } catch {
        const firstBrace = unfenced.indexOf('{');
        const lastBrace = unfenced.lastIndexOf('}');
        if (firstBrace >= 0 && lastBrace > firstBrace) {
            return JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
        }
        throw new Error('副 API 返回结果不是合法的 JSON 结构，请重试或检查模型是否支持 JSON 输出');
    }
}

export async function invokeClinicSecondaryApi(prompt, aiSettings = {}, signal = null) {
    const baseUrl = String(aiSettings?.baseUrl || '').trim();
    const model = String(aiSettings?.model || '').trim();
    if (!baseUrl || !model) {
        throw new Error('尚未配置副 API：请先在左侧【副 API】页填写 Base URL、API Key 与模型名称（或直接使用无需联网的【⚡ 本地快速识别】）');
    }

    const generationId = `st-purifier-clinic-${Date.now()}`;
    const transport = getAiRewriteTransport();
    const hasTavernHelper = Boolean(getTavernHelperGenerationApi());
    const context = getSillyTavernContextSnapshot();

    if (transport === 'sillytavern-chat-completions-proxy' || (!hasTavernHelper && typeof context?.getRequestHeaders === 'function')) {
        const requestConfig = buildAiRewriteGenerateRawConfig(prompt, {
            ...aiSettings,
            streamingEnabled: false,
        }, generationId);
        return requestAiRewriteViaProxy(requestConfig, signal);
    }

    return requestAiRewrite(prompt, {
        ...aiSettings,
        streamingEnabled: false,
    }, signal, {
        automatic: false,
        generationId,
        scheduleSource: 'sentence-clinic',
    });
}

function buildRuleDirectoryContext(rules = []) {
    const summary = summarizeExistingRuleGroups(rules);
    if (summary.length === 0) return '（当前方案暂无现成规则组，请全部按新建规则组 create_group 输出）';
    return JSON.stringify(summary.map((g) => ({
        name: g.name,
        operator: g.operator,
        channel: g.channel,
        samples: g.sampleTargets,
    })), null, 2);
}

const OUTPUT_SCHEMA_INSTRUCTION = `【严格 JSON 输出格式】
必须只输出一个合法 JSON 对象，禁止输出任何 Markdown 代码块标记或额外说明文字。结构如下：
{
  "overview": "一句话总结本次诊断结论（例如发现几类高频套路、哪些值得入库、哪些不必硬改）",
  "clusters": [
    {
      "title": "病灶类别简明标题（如：独立短句喉结/呼吸躯体套话）",
      "severity": "high | medium | observe",
      "severityLabel": "高频共性·建议自动切除 | 耦合剧情·建议胶囊监测 | 偶发描写·建议暂不入库",
      "explanation": "用直白好懂的中文告诉用户：这句/这组句子问题出在哪、大不大、为什么选这个算子最稳妥不误伤",
      "sentenceIndices": [1, 3],
      "shouldCreateRule": true,
      "draft": {
        "action": "append_existing 或 create_group（若现有规则组目录里有同算子且主题吻合的组，优先填 append_existing 并把 targetRuleName 填为该组精确名称）",
        "targetRuleName": "匹配的现有规则组精确名称（新建时填空字符串）",
        "newGroupName": "若新建分组时的建议分组名",
        "operator": "clause_surgery | word_delete | pattern_unwrap | hash_pool | monitor_only | ai_rewrite",
        "channel": "both | prompt | monitor | display",
        "mode": "text | regex",
        "skipDialogue": true,
        "maxClauseLen": 18,
        "targets": ["词条或正则（clause_surgery 请去掉句首他/她/他的）"],
        "skeletons": ["仅 clause_surgery 填写，如 (喉结|喉头) + (轻轻|上下)? + (滚动|滑动|一滚)；其他算子填空数组 []"],
        "replacements": [""],
        "aiPromptTemplate": "仅 ai_rewrite 填写简短改写要求，其余填空字符串",
        "remark": "简短规则备注"
      }
    }
  ]
}`;

function hydrateAiClusters(parsed, inputEntries, settings) {
    const rawClusters = Array.isArray(parsed?.clusters) ? parsed.clusters : [];
    const rules = settings?.rules || [];

    return rawClusters.map((cluster, idx) => {
        const indices = Array.isArray(cluster?.sentenceIndices)
            ? cluster.sentenceIndices
                .map((n) => Number(n) - 1)
                .filter((i) => Number.isInteger(i) && i >= 0 && i < inputEntries.length)
            : [];
        const matchedEntries = indices.length > 0
            ? indices.map((i) => inputEntries[i])
            : inputEntries.slice(0, 3);
        const sampleSentences = matchedEntries.map((e) => e.text);
        const sentenceIds = matchedEntries.map((e) => e.id).filter(Boolean);

        const shouldCreateRule = cluster?.shouldCreateRule !== false && cluster?.draft && typeof cluster.draft === 'object';
        const sim = shouldCreateRule
            ? simulateDraftOnSentences(sampleSentences, cluster.draft, rules)
            : { draft: null, previews: [] };

        return {
            id: `ai_cluster_${Date.now().toString(36)}_${idx}`,
            source: 'ai',
            title: String(cluster?.title || `归纳病灶 #${idx + 1}`).trim(),
            severity: ['high', 'medium', 'observe'].includes(cluster?.severity) ? cluster.severity : 'medium',
            severityLabel: String(
                cluster?.severityLabel
                || (shouldCreateRule ? 'AI 归纳 · 推荐治理规则' : '偶发正常描写 · 建议保留观察'),
            ).trim(),
            explanation: String(cluster?.explanation || '').trim(),
            shouldCreateRule,
            hitCount: matchedEntries.length,
            sampleSentences,
            sentenceIds,
            draft: sim.draft,
            previews: sim.previews,
        };
    });
}

/**
 * Sends a single puzzling sentence to the built-in AI Rule Clinic Assistant for instant dissection & rule drafting.
 */
export async function analyzeSingleSentenceWithAi(sentenceText, settings = {}, options = {}) {
    const text = String(sentenceText || '').trim();
    if (!text) throw new Error('请先输入或粘贴需要分析的句子');

    const inputEntries = [{ id: options.sentenceId || '', text }];
    const prompt = [
        CLINIC_ENGINE_SPEC_PROMPT,
        '',
        '【用户当前方案已有的规则组目录（优先匹配并入）】',
        buildRuleDirectoryContext(settings?.rules || []),
        '',
        '【待拆解的单条病句】',
        `[1] ${text}`,
        options.note ? `用户补充感受：${String(options.note).trim()}` : '',
        '',
        '请拆解这句话让人觉得别扭或 AI 味重的核心病灶（如果一句话里同时含有两类不同层级的毛病，例如既有虚浮副词又有独立躯体短分句，可以拆成 1~2 个 cluster 分别给出最稳妥的算子草稿）。',
        OUTPUT_SCHEMA_INSTRUCTION,
    ].filter(Boolean).join('\n');

    const rawResponse = await invokeClinicSecondaryApi(prompt, settings?.aiRewrite || {}, options.signal);
    const parsed = extractJsonObjectFromText(rawResponse);
    const clusters = hydrateAiClusters(parsed, inputEntries, settings);

    return {
        overview: String(parsed?.overview || '已完成单句病灶拆解与规则机制匹配。').trim(),
        clusters,
    };
}

/**
 * Sends all pending sentences in the user's Sentence Inbox (病句框) to the AI Rule Clinic Assistant
 * to cluster recurring patterns, evaluate frequency/severity, and synthesize iterative purification rules.
 */
export async function analyzeInboxClustersWithAi(inboxItems = [], settings = {}, options = {}) {
    const pending = (Array.isArray(inboxItems) ? inboxItems : [])
        .filter((it) => it && it.status !== 'resolved' && String(it.text || '').trim())
        .slice(0, 40);

    if (pending.length === 0) {
        throw new Error('病句框中暂无「待归纳」的句子，请先收录几句觉得别扭的句子再来聚类分析');
    }

    const numberedLines = pending.map((item, idx) => {
        const noteSuffix = item.note ? ` （备注：${item.note}）` : '';
        const floorSuffix = item.sourceLabel ? ` [${item.sourceLabel}]` : '';
        return `[${idx + 1}]${floorSuffix} ${item.text}${noteSuffix}`;
    }).join('\n');

    const prompt = [
        CLINIC_ENGINE_SPEC_PROMPT,
        '',
        '【用户当前方案已有的规则组目录（优先匹配并入）】',
        buildRuleDirectoryContext(settings?.rules || []),
        '',
        `【用户病句框中积攒的 ${pending.length} 条待归纳句子】`,
        numberedLines,
        '',
        '请对以上病句做【跨句共性聚类归纳】：',
        '1. 找出其中句式、词汇、躯体反应、心理说明书或节奏套路雷同的句子归为一簇，按出现频率从高到低排序；',
        '2. 明确区分：高频共性且适合自动净化的给高优先级规则草稿；与具体剧情耦合深、硬删易断句的推荐 monitor_only（软八股胶囊）或 prompt（仅不喂AI防复读）；纯属偶发且其实没啥大问题的归入最后一簇并将 shouldCreateRule 设为 false，提醒用户不必过度误杀；',
        '3. 每簇必须在 sentenceIndices 中准确列出命中的句子编号（1 到 N）。',
        OUTPUT_SCHEMA_INSTRUCTION,
    ].join('\n');

    const rawResponse = await invokeClinicSecondaryApi(prompt, settings?.aiRewrite || {}, options.signal);
    const parsed = extractJsonObjectFromText(rawResponse);
    const clusters = hydrateAiClusters(parsed, pending, settings);

    return {
        overview: String(parsed?.overview || `已完成 ${pending.length} 条病句的共性聚类与治理机制匹配。`).trim(),
        clusters,
    };
}
