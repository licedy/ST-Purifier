// Built-in Flavor Workshop (滤味工坊) curated rule packs using Unified Rule Schema.
// Every imported rule is 100% editable, toggleable, and customizable in the frontend rule editor.

export const FLAVOR_PACK_PRESET_TAG = 'flavor-workshop-pack-v1';

export function buildFlavorWorkshopRulePack() {
    return [
        {
            name: '滤味·程度副词防增殖',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['极其地', '极其的', '极其', '极为地', '极为的', '极为', '极度地', '极度的', '极度'],
                    replacements: [''],
                    remark: '清理双音节「极」类程度副词，自动保护常见实词与成语',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: true,
                    protectWords: ['极其地道', '极其地方', '极端', '极限', '极致', '积极', '消极', '终极', '太极', '极光', '极地'],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['放得极轻'],
                    replacements: ['放得很轻', '放得格外轻', '放得轻了些', '放得十分轻'],
                    remark: '单音节「极」多源哈希轮换，防单一新八股',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: [],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['压得极低'],
                    replacements: ['压得很低', '压得格外低', '压得低了些', '压得十分低'],
                    remark: '确定性哈希词池轮换',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: [],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['藏得极深'],
                    replacements: ['藏得很深', '藏得格外深', '藏得十分深', '藏得相当深'],
                    remark: '确定性哈希词池轮换',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: [],
                },
            ],
        },
        {
            name: '滤味·虚浮修饰与翻译腔瘦身',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: [
                        '不由自主地', '下意识地', '情不自禁地', '不动声色地',
                        '漫不经心地', '恰到好处地', '不着痕迹地', '毫无征兆地',
                        '悄无声息地', '轻描淡写地', '意味深长地', '若有所思地',
                        '慢条斯理地', '似笑非笑地',
                        '微不可察地', '微不可察的', '微不可查地', '微不可查的',
                        '难以觉察地', '难以觉察的', '几不可闻地', '几不可闻的',
                    ],
                    replacements: [''],
                    remark: '删除虚浮动作状语与微不可察套词，自动缝合残留顿号与逗号',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: true,
                    clauseSurgery: true,
                    protectWords: ['令人难以觉察的', '让人难以觉察的', '轻得几不可闻的'],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['由于'],
                    replacements: ['因为'],
                    remark: '清理翻译腔「由于」增殖，自动护住归咎于/源于/出于',
                    channel: 'prompt',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: ['归咎于', '源于', '出于'],
                },
            ],
        },
        {
            name: '滤味·僵硬动词池轮换',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['死死攥住'],
                    replacements: ['紧紧攥住', '攥紧', '用力攥住'],
                    remark: 'FNV-1a 哈希多源轮换，消除高频「死死」',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: [],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['死死盯着'],
                    replacements: ['紧盯着', '盯着', '目光锁在'],
                    remark: 'FNV-1a 哈希多源轮换',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: [],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['死死咬住'],
                    replacements: ['咬紧', '紧紧咬住', '咬得死紧'],
                    remark: 'FNV-1a 哈希多源轮换',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: [],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['死死按住'],
                    replacements: ['按紧', '牢牢按住', '用力压住'],
                    remark: 'FNV-1a 哈希多源轮换',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: false,
                    clauseSurgery: false,
                    protectWords: [],
                },
            ],
        },
        {
            name: '滤味·全楼高密度躯体化闸门',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['喉咙发紧', '嗓子发紧'],
                    replacements: ['咽不下气', '喉头绷得难受', '喉间发堵'],
                    remark: '全楼满 2 留 1 替余：偶尔出现保留自然体感，扎堆时自动轮换',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: true,
                    clauseSurgery: false,
                    densityGate: { enabled: true, minFloorHits: 2, keepFirst: 1 },
                    protectWords: [],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['指尖发凉', '手指发凉'],
                    replacements: ['指尖冰凉', '指尖冷得往袖口缩', '手指透着寒意'],
                    remark: '全楼满 2 留 1 替余，严格跳过引号内对白',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: true,
                    clauseSurgery: false,
                    densityGate: { enabled: true, minFloorHits: 2, keepFirst: 1 },
                    protectWords: [],
                },
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: ['指节发白'],
                    replacements: ['指节绷得泛白', '捏得指骨凸起', '手背青筋微凸'],
                    remark: '全楼满 2 留 1 替余',
                    channel: 'both',
                    pickStrategy: 'hash',
                    skipDialogue: true,
                    clauseSurgery: false,
                    densityGate: { enabled: true, minFloorHits: 2, keepFirst: 1 },
                    protectWords: [],
                },
            ],
        },
        {
            name: '滤味·官腔转场防传染（仅不喂AI）',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'program',
                    enabled: true,
                    targets: [
                        '值得注意的是', '值得一提的是', '不可否认的是',
                        '显而易见的是', '毫无疑问的是', '毋庸置疑的是',
                        '从某种意义上来说', '在某种意义上', '在某种程度上',
                        '换句话说', '换言之', '归根结底', '总的来说',
                    ],
                    replacements: [''],
                    remark: '仅在喂给 AI 的上下文通道静默剥离并缝合逗号，阻断滚雪球复读',
                    channel: 'prompt',
                    pickStrategy: 'hash',
                    skipDialogue: true,
                    clauseSurgery: true,
                    protectWords: [],
                },
            ],
        },
        {
            name: '滤味·软八股与烂熟比喻雷达',
            enabled: true,
            subRules: [
                {
                    mode: 'text',
                    rewriteMode: 'ai',
                    enabled: true,
                    targets: [
                        '砂纸', '砂砾', '生锈的齿轮', '石子投入湖面',
                        '提线木偶', '受惊的小兽', '唇角的弧度', '嘴角的弧度',
                        '理智的弦', '心防崩塌', '刻进骨子里', '古井无波',
                        '破碎感', '宿命感', '冷冽', '清冽', '邪魅', '狡黠',
                    ],
                    replacements: [],
                    remark: '雷达监测烂熟比喻与塑料质地词：默认仅标亮监测，改为双通道后可交副 API 做最小外科去味润色',
                    channel: 'monitor',
                    pickStrategy: 'hash',
                    skipDialogue: true,
                    clauseSurgery: false,
                    protectWords: [],
                    aiPromptTemplate: '将命中处的烂熟比喻或塑料质地套词改落为具体可感的动作、神态或眼前画面；保留原句事实与引号内台词，绝不新引入破折号、微微/轻轻/一丝/一抹/弧度等新八股。',
                },
            ],
        },
    ];
}

/**
 * Merges the curated Flavor Workshop rule pack into existing rules without overwriting user rules.
 * Skips rule groups whose names already exist in `existingRules`.
 * @param {Array<object>} existingRules
 * @returns {{ nextRules: Array<object>, addedGroups: number, skippedGroups: number }}
 */
export function mergeFlavorWorkshopRulePack(existingRules = []) {
    const current = Array.isArray(existingRules) ? existingRules : [];
    const existingNames = new Set(current.map((rule) => String(rule?.name || '').trim()).filter(Boolean));
    const pack = buildFlavorWorkshopRulePack();
    const toAdd = [];
    let skippedGroups = 0;

    for (const group of pack) {
        if (existingNames.has(group.name)) {
            skippedGroups += 1;
            continue;
        }
        toAdd.push(structuredClone(group));
    }

    return {
        nextRules: [...current, ...toAdd],
        addedGroups: toAdd.length,
        skippedGroups,
    };
}
