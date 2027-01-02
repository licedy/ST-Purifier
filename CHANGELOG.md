# 更新日志（CHANGELOG）

本日志自全新重构统一的 **净化工坊（ST-Purifier）** `1.0.0` 正式版本起记录。

---

## [1.4.11] - 2027-01-02

### 面向多插件共存环境的全面启动减负与运行期性能优化
* **冷资源按需加载与 134KB 主面板懒挂载（`index.js`、`src/governance/obfuscateConfig.js`、`src/governance/obfuscate.js`、`src/rules/engine.js`、`src/ui/shell.js`、`src/ui/notifications.js`、`src/ui/fontScale.js`、`src/update/status.js`、`src/events.js`）**：
  * 保持本地离线 `vendor/pinyin-pro` 完整不动，将 539KB 拼音谐音混淆库从首屏静态依赖解耦，仅当启用规则实际使用拼音/同音字混淆模式时动态加载并自动重投影；同时将深度净化、病句框、反馈、导览及规则/范围/预设面板交互模块改为首次打开工坊或对应标签页时按需 `import()`。
  * 酒馆启动阶段仅挂载轻量的扩展设置入口与魔棒按钮，134KB 的 `templates/purifier.html` 延迟至首次打开工坊、透视弹窗、风险确认框或楼层跳规则时再挂载并初始化绑定；1.2MB 简繁词包恢复移出同步 `jQuery` 启动回调并消除重复 `ensureSettingsShape` 扫描。
* **历史聊天只读打开（D2）、分帧角标投影与 `#N 楼` 抽屉明细懒渲染（C1）（`src/chat/cleanse.js`、`src/host/lifecycleEvents.js`、`src/presets/application.js`、`src/governance/floorBadge.js`）**：
  * 打开/切换已有聊天或翻阅历史未建基线 Swipe 时默认保持只读（`establishBaseline: false`），不自动篡改旧楼层 `msg.mes`、不触发自动 `saveChat` 落盘与宿主重绘；新生成消息、用户主动修改规则/切换预设或点击楼层微调操作时仍正常建立基线并净化保存。
  * 切换聊天挂载可追踪楼层角标时优先即时渲染最新 2 楼，其余楼层按 `requestAnimationFrame` 分帧渐进投影（再次切聊天自动取消旧批次）；折叠态 `<details class="blai-floor-badge">` 仅渲染单行 `<summary>` 并按签名缓存跳过重复拼装，点击展开时再按需实例化 `.blai-floor-badge-body` 明细 DOM。
* **观察器减负、打字零干扰（B2）与流式净化节流 + 延迟开关（A1 + A2）（`src/dom/observer.js`、`src/clinic/chatSelection.js`、`src/clinic/events.js`、`src/dom/streaming.js`、`src/host/streaming.js`、`src/settings/defaults.js`、`src/settings/migration.js`、`templates/purifier.html`）**：
  * `#chat` `MutationObserver` 移除 `characterData: true` 逐字回调，对无关节点变更直接短路并通过 `requestAnimationFrame` 合并同帧注入；人设保护切换由 `1000ms` 轮询改为事件驱动，小剧场探测放宽为轻量 ID 检查；聊天划词收录剥离独立模块并移除全局 `keyup` 与空闲 `scroll` 监听。
  * `#send_textarea` 输入净化由全局 `input` 逐键捕获改为 `change` 提交态触发，且开启「跳过用户消息」时直接零开销短路。
  * 流式显示净化增加 `~64ms` 节流与同会话富状态栏检测记忆化（A1），并在「范围 → 全局治理」新增可选开关「流式结束后再净化显示」（`deferStreamingDisplayCleanse`，默认关闭，开启后流式中途零二次 DOM 格式化，生成收尾一次性净化，A2）。
* **全链路热路径缓存与面板渲染隔离（`src/scope/slicer.js`、`src/governance/promptChannel.js`、`src/governance/radar.js`、`src/governance/crossFloorRadar.js`、`src/rules/state.js`、`src/diff/view.js`、`styles/shell.css`）**：
  * 为两级作用域切片、提示词通道组装（预编译处理器 + 256 条 LRU 缓存）、智能监控正则（`WeakMap` 缓存）、跨层复读楼层特征提取（64 楼缓存）及定向透视按钮注入补齐缓存与脏标记失效机制；移除全屏不透明工坊面板背后的冗余 `backdrop-filter: blur(20px)` 图层并为滚动工作区启用 `contain: layout style` 重排隔离。

---

## [1.4.10] - 2026-12-29

### 彻底移除悬浮改写提示：将进度与「终止」键直接融入正文下方楼层监控条
* **零悬浮遮挡（`src/aiRewrite/runtime.js`、`src/aiRewrite/state.js`、`styles/ai.css`、`styles/foundation.css`、`src/ui/theme.js`、`src/ui/shell.js`）**：
  * 完全移除 AI 改写 / 全篇润色进行中的屏幕悬浮角标与 `toastr.info` 常驻进度弹窗，不再在屏幕任何位置漂浮遮挡正文。
  * `notifyAiRewriteProgress` 改为直接把实时进度文案（`改写中…` / `润色中…` / `改写中 1/2…` / `改写重试 1/2…` / `润色重试 1/2…`）写入楼层状态并就地刷新该楼层监控条。
* **楼层监控条行内「终止」键（`src/governance/floorBadge.js`、`src/aiRewrite/runtime.js`、`src/aiRewrite/index.js`、`styles/diff.css`）**：
  * 在楼层折叠监控条（`.blai-floor-badge-summary`）的 `改写中… / 润色中…` 状态后紧跟一个紧凑行内 `终止` 按钮（同时在展开工具栏也保留 `终止` 按钮），窄屏下锁定首部与 `终止` 按钮不截断、仅折叠尾部统计文本。
  * 点击 `终止` 阻止触发抽屉展开，直接调用新增的 `terminateAiRewriteForFloor(index)` 中止当前楼层 AI 请求并即时复位监控条状态。

---

## [1.4.9] - 2026-12-29

### 优化 AI 改写 / 全篇润色进行中提示：轻量角标自动静默收起，告别遮挡正文
* **以主题自适应轻量角标替代顶部蓝底大弹窗（`src/aiRewrite/runtime.js`、`src/aiRewrite/state.js`、`styles/ai.css`、`styles/foundation.css`、`src/ui/theme.js`、`src/ui/shell.js`）**：
  * 将原常驻顶部的 `toastr.info` 大面积蓝底提示替换为挂载在右下角输入栏上方的独立轻量磨砂微条（`#blai-ai-rewrite-indicator`，高度约 28px，单行精简显示 `全篇润色中 / 局部改写 1/2 / 改写重试 1/2` + `终止` + `×`，跟随酒馆/浅色/深色主题自动配色，完整字数与目标明细收敛至悬停 `title`）。
  * **3.2 秒自动静默折叠**：启动提示显示 3.2 秒后自动切换为低透明度（`0.46`）、仅约 24px 高的极简角落小标签（`润色中 / 改写 1/2`），不遮挡正文、不干扰阅读；悬停或点击即可随时展开操作（再次点击立即收起，点击 `×` 可彻底隐藏本轮提示而后台改写继续运行）。
  * **就地无感刷新**：多批进度推进或自动重试时直接更新现有角标文案，不销毁重建 DOM、不强行重新展开已收起的角标，也不会在用户关闭后再次弹出。
* **精简完成提示卡片与缩短成功提示时长（`src/aiRewrite/runtime.js`、`styles/ai.css`）**：
  * 移除 `.blai-ai-rewrite-toast` 的 `min-width: min(300px, 80vw)` 强制宽框并收紧内边距与字号，同时将常规 `success` 完成提示停留时长由 `5000ms` 缩短至 `2400ms`（悬停延长 `3000ms`），读文体验更清爽。

---

## [1.4.8] - 2026-12-25

### 修复 TauriTavern 2.5（托管 ChatSurface）+ 酒馆助手（JS-Slash-Runner）+ 柏宝箱 v1.6.11 共存双渲染与变量状态栏爆代码
* **移除柏宝箱强制广播 `CHARACTER_MESSAGE_RENDERED`（`src/chat/display.js`）**：
  * 删除 `shouldNotifyRenderedEvent` 上的 `|| isBaiBaiInstalled` 强制覆盖（柏宝箱 v1.6.11 已不再依赖外部插件代发该事件），并在 `usesManagedTauriTavernChatSurface() === true` 时严格禁止补发 `CHARACTER_MESSAGE_RENDERED`，彻底消除与柏宝箱共存时重复唤醒 `<newspaper>` 等外部普通状态栏脚本产生双份卡片或裸露在 `#curEditTextarea` 上方的问题。
  * 在托管 ChatSurface 模式下不再预先删除唯一外挂卡片（因为不会补发 `CHARACTER_MESSAGE_RENDERED`），仅对可见重复卡片做收敛去重，确保单份外挂状态栏稳定保留 1 份。
* **酒馆助手 `TH_REQUEST_RENDER_MESSAGE` 精准唤醒 + TauriTavern 2.5 托管 ChatSurface 局部补渲兜底（`src/chat/display.js`、`src/dom/message.js`、`src/integrations/tavernHelper.js`、`index.js`、`src/host/appContext.js`）**：
  * 在非静默刷新且检测到酒馆助手或模板/代码消息时，派发 JS-Slash-Runner 私有事件 `TH_REQUEST_RENDER_MESSAGE`（兼容标准模式与 `allow_streaming` 流式渲染模式，不惊动普通状态栏脚本）。
  * 当 `usesManagedTauriTavernChatSurface() === true` 时，在 `hostUpdateMessageBlock` 后延迟一帧 + `80ms` 检查目标楼层 `.mes_text pre`：若仍存在含完整 HTML 文档特征（`<!doctype html` / `<html` / `<head` / `<body`）的未挂载 `<pre>`（严格校验真实 `<iframe>`，不把无 `<iframe>` 的裸 `.TH-render` 折叠壳误判为已渲染），且当前不在铅笔编辑态（无 `#curEditTextarea`）、不在生成中，则按同楼层 `1200ms` 冷却防抖调用宿主 `redisplayChat({ startIndex: index, fade: false })` 重新挂载变量状态栏 `<iframe>`，并在完成后自动恢复楼层角标与透视按钮。
* **编辑态与 `.mes_block` 外层重复状态栏清理加固（`src/dom/message.js`、`src/dom/streaming.js`、`src/dom/observer.js`、`src/diff/view.js`）**：
  * 扩展外部状态栏扫描范围至 `.mes` 根节点直属非原生子节点（`.mes_block` 外部）与 `.mes_block` 内非原生子节点；当楼层处于 `#curEditTextarea` 铅笔编辑态（`.mes_text` 被宿主临时隐藏）时，仍准确识别 `.mes_text` 内已有卡片并清理遗留在编辑框外侧的重复状态栏节点。

---

## [1.4.7] - 2026-12-25

### 彻底修复 `newspaper` 等前端状态栏双渲染及点开编辑框仍残留外侧副本的问题
* **根因定位**：部分前端状态栏/美化脚本会在渲染时将 `<newspaper>` 等状态栏卡片挂载到 `.mes_block` 内、`.mes_text` 之前；而流式中途二次覆写，或流式收尾 / 自动 AI 润色 / 楼层操作调用宿主 `updateMessageBlock` 仅重写 `.mes_text` 时，原先已挂载在 `.mes_block` 里的第一份卡片不会被清除，导致 `.mes_text` 内又生成第二份卡片（点开铅笔编辑时宿主仅隐藏/清空 `.mes_text`，因此外侧第一份仍留在编辑框上方，只有翻页重建 DOM 才会恢复）。
* **流式中途防重绘加固（`src/dom/streaming.js`、`src/dom/message.js`）**：
  * 新增 `containsCustomStatusBarSourceTag`，在流式逐帧净化渲染前即识别 `<newspaper>` 等自定义 XML 状态栏标签（即使尚未闭合，同时放行 `<think>` / `<content>` 等纯正文/思考包裹标签），并扩展检测转义 HTML 模板代码块与 `.mes_block` 内已提前挂载在 `.mes_text` 之前的外挂卡片，直接跳过流式中途二次覆写。
* **刷新前外挂清理 + 防重发事件 + 收敛去重（`src/chat/display.js`、`src/dom/message.js`）**：
  * 每次调用 `hostUpdateMessageBlock` 前执行 `pruneExternalStatusBarsBeforeRefresh`，基于显式前端渲染标记与自定义 XML 载荷分段特征精准清理 `.mes_block` 内旧外挂状态栏残留（严格白名单保护 `.ch_name` / `.mes_reasoning_details` / `.mes_text` / `.blai-floor-badge` 等原生节点与第三方无关按钮）。
  * `scheduleRenderedEvent` 在补发 `CHARACTER_MESSAGE_RENDERED` 前检查是否已由宿主 `MutationObserver` 重绘外挂卡片，避免双触发；并在刷新同步期及收敛窗口（`80ms / 260ms / 520ms`）运行 `reconcileDuplicateStatusBarsInMessage`，仅当 `.mes_block` 外挂卡片与 `.mes_text` 内存在可见重复或 `.mes_block` 堆叠多份同款卡片时清除孤立副本（完整保留「外挂单份显示 + 内层 `display: none`」的健康主题形态）。

---

## [1.4.6] - 2026-12-24

### 楼层处置单行重构、透视弹窗图例与智能监控对比度/紧凑度重制、手机端零滚动条与单行横滑工具栏
* **楼层「规则处置」卡片改为左右同行紧贴布局（`styles/diff.css`、`styles/responsive.css`、`src/governance/floorBadge.js`）**：
  * 将 `.blai-floor-hit-row` 从容易折行的 Flex（原 `flex-basis: 180px` 导致窄屏强制把按钮挤到下一行）改为 `grid-template-columns: minmax(0, 1fr) auto` 左右双列网格，词组与 `换词 / 全句 / 手改 / 放行` 按钮紧贴同一行，消除右侧大片空白并让卡片高度压缩近一半；展开的「全句」对比框与「手改」编辑栏自动跨满整行（`grid-column: 1 / -1`）。
* **修复透视弹窗颜色说明被压扁截断 & 「智能监控」白底发灰看不清（`styles/diff.css`、`styles/responsive.css`、`templates/purifier.html`、`src/diff/events.js`）**：
  * `.blai-diff-legend` 锁定 `flex: 0 0 auto` 防止在弹性弹窗内被压扁，允许自然换行并精简标签为 `原文 · 程序 · AI 改写 · 手改 · AI 未改`（360px 一行完整展示零裁切），透视标题精简为 `#N 楼 · 净化透视`。
  * 根除 `.blai-diff-radar-row` 误用不存在的 `--bg-color` 变量回退成 `rgba(255,255,255,0.5)` 半透明白底导致深色模式下灰白字迹几乎看不清的缺陷，并清除按钮默认最小高度膨胀；重构为无嵌套边框的高对比度紧凑极简分割行（单行约 28~30px，正文主色清晰可读，规则名退为次级辅色，`放行` 按钮收敛为 22px 精致小按钮）。
* **彻底根除手机端残余滚动条 & 首页操作栏改为单行左右滑动（`styles/column.css`、`styles/responsive.css`）**：
  * 将 `styles/column.css` 中原先高优先级、无媒体查询限制的 14px `.page-panel::-webkit-scrollbar` 严格收进 `@media (min-width: 681px)`，仅桌面端保留滚动条，手机端全程真正零滚动条。
  * 手机端首页顶部操作栏（`+ 新建分组 / 补齐内置规则 / 展开全部 / 批量管理 / 反序 / 详搜`）及批量操作栏同步改为与下方分类标签一致的单行左右滑动条，消除 4+2 折行留白。

---

## [1.4.5] - 2026-12-24

### 全站自定义复选框重绘、移动端弹窗精修与修复流式渲染状态栏重复渲染两次
* **根治手机端复选框被拉成白竖条 & 全站复选框统一重绘（`styles/foundation.css`、`styles/responsive.css`、`styles/home.css`、`styles/clinic.css`）**：
  * 修复 `styles/foundation.css` 移动端媒体查询中 `.blai-modal-shell input` 未排除 `checkbox / radio / range` 导致弹窗内复选框被强制拉伸成 `min-height: 38px` 白色竖条、无法分辨勾选状态的缺陷。
  * 全面排查全项目全部 4 处可见复选框（规则编辑弹窗「判定条件」、范围页全局治理开关、病句框忽略引号、深度净化资源列表），统一使用 `appearance: none` 重绘为高对比度 16×16 圆角方框与主题自适应对勾（同步清除宿主主题 `::before` 伪元素残留），深浅主题均清晰可辨。
* **规则编辑弹窗移动端细节精修（`styles/home.css`、`styles/foundation.css`）**：
  * 修复顶部模式下拉框（如 `正则表达式 ⌄`）因受通用 `.blai-modal-shell .blai-input` 边框影响而左贴边裁切的问题，改为带合适左右内边距的独立圆角胶囊下拉并校准箭头位置。
  * 优化顶部关闭按钮尺寸与边框比例、增加正文滚动区顶部呼吸间距，并统一底部「删除」与「保存」按钮高度对齐（桌面 44px / 手机 40px）。
* **修复流式生成时 `newspaper` 等前端状态栏渲染两次（`src/dom/streaming.js`、`src/host/streaming.js`、`src/host/lifecycleEvents.js`、`src/chat/cleanse.js`、`src/chat/display.js`）**：
  * 流式最后一帧（`isFinal === true`）跳过冗余的 `renderStreamingProgram` 二次写入，并在 `streaming-committed-final` 收尾净化调用 `refreshMessageDisplay` 时传入 `emitRenderedEvent: false`（`display.js` 严格静默 `CHARACTER_MESSAGE_RENDERED` 与 `MESSAGE_UPDATED`），避免抢在 SillyTavern 宿主 `finishStreaming()` 之前多派发一次渲染事件导致状态栏被触发渲染两次。
  * 流式中途新增 `hasMountedRichStatusBarDom` 与 `containsRichTemplateMarkup` 检测：当 `.mes_text` 已挂载或格式化结果包含 `iframe` / `.TH-render` / `<style>` / `<script>` / `status-bar` / `newspaper` 等富状态栏组件时，不再中途重复调用 `applyStreamFadeIn` 或覆盖 DOM，留待流式结束一次性洁净落盘与单次渲染。

---

## [1.4.4] - 2026-12-24

### 楼层折叠条直达「透视」、修复「手改」按钮溢出并新增单条「全句」改前/改后对比
* **未展开透明条最右侧直达「透视」（`src/governance/floorBadge.js`、`styles/diff.css`、`styles/responsive.css`）**：
  * 将「`透视`」按钮从展开后的工具栏移至楼层透明摘要条最右侧（正常态与已撤回态均常驻显示），未展开抽屉时即可一键直接打开对照透视弹窗，点击不误触折叠条展开；展开后的工具栏更清爽紧凑。
* **修复「手改」行内编辑栏保存/取消错位溢出（`styles/diff.css`、`src/governance/floorBadge.js`）**：
  * 将 `.blai-floor-inline-editor` 重构为 `grid-template-columns: minmax(0, 1fr) auto auto` 并强制输入框 `min-width: 0; width: 100%; margin: 0`，彻底根除窄屏及主题默认输入框宽度下「`取消`」按钮被挤出卡片与屏幕边界的问题；再次点击「`手改`」可直接收起编辑框。
* **单条词组替换新增「全句」改前/改后完整句子预览（`src/governance/clauseSurgery.js`、`src/rules/engine.js`、`src/governance/floorBadge.js`、`styles/diff.css`）**：
  * 引擎在收集每条规则命中（词池平替、直删瘦身、句壳拆解、避敏混淆、分句手术刀及已放行条目）时自动提取完整所在句子的 `sentenceContext`（同步反映删词后的标点拼接）。
  * 在楼层规则处置条目的「`手改`」按钮正前方新增「`全句`」切换按钮，点一下即可原地展开查看带高亮的「**改前**」与「**改后**」完整句子，再点即收起。

---

## [1.4.3] - 2026-12-24

### 修复全篇润色字面 `\n\n` 乱码与桌面/手机（360px）自动识别双布局全面重制
* **修复全篇润色输出字面 `\n\n` 与乱码问题（`src/aiRewrite/generation.js`、`src/aiRewrite/planning.js`、`src/aiRewrite/response.js`、`src/settings/defaults.js`）**：
  * `buildAiRewriteGenerateRawConfig` 在 `full_passage` 全篇润色模式下不再强制注入 `response_format: { type: 'json_object' }`（仅精准局部改写保留 JSON 模式），根除副模型被迫把整篇正文编码成 JSON 转义字符串输出 `\n\n` / `\n <!` 的问题。
  * 在 `parseAndRestoreFullPassageResponse` 新增 JSON 包装自动解包与异常字面换行（`\n` / `\r\n` / `\t` / `\"`）安全还原兜底（若原文自身含字面 `\n` 则保持不动，且严格保持 `[[BLAI_KEEP_k]]` 占位符不变），并在默认全篇提示词中明确禁止输出 JSON 或字面转义换行。
* **桌面端 + 360px 手机端自动识别双布局与全页排版重制（`styles/responsive.css`、`style.css`、`styles/diff.css`、`src/ui/shell.js`、`src/rules/view.js`）**：
  * 新增自动视口监听（`<= 680px` 自动切换 `data-blai-layout="mobile"`，`> 680px` 保持 `desktop`）：**手机端彻底隐藏全部滚动条**，**桌面端保留清晰可辨的细滚动条**与居中窗口/左侧导航栏。
  * **规则列表手机排版重构**：将算子分类标签（如 `句壳拆解 · 正则`、`词池平替`、`直删瘦身 · 组合`）从拥挤的左侧标题行移至右侧控制按钮（`显示+提示词` / `智能监控/AI`）正上方对齐，彻底解决左侧标题被挤碎与右侧留白失衡的问题；同时消除无备注规则连续重复显示两遍原词的冗余行。
  * **透视弹窗与全站 360px 空间利用率提升**：修复 `#blai-diff-ai-full-passage` 在手机端未隐藏文字导致按钮重叠的问题并区分局部/全篇图标色；手机端隐藏装饰性副标题与冗长说明、消除双层左右留白与底部 84px 空白区、将首页 6 项全局治理闸门改为紧凑 2 列、修复副 API 页右侧 35% 空白死区、筛选标签与快捷预设改为单行流畅横滑。

---

## [1.4.2] - 2026-12-24

### 修复全篇润色任务快照、拆分楼层「局部改写 / 全篇润色」双按钮与重构规则编辑动线
* **修复「全篇润色」未生效问题（`src/aiRewrite/task.js`、`src/aiRewrite/runtime.js`）**：
  * 补全 `snapshotAiRewriteTaskSettings` 对 `rewriteStyleMode`、`fullPassagePromptTemplate`、`aiGuardConfig`、`aiGuardOilPatterns`、`crossFloorRadarEnabled` 与 `crossFloorConfig` 的快照传递，彻底解决切换「全篇润色」后仍回退走「句子目标」局部改写的问题。
  * 进度弹窗与完成提示清晰区分「全篇润色中（全篇正文约 N 字 · 标出问题 M 处）」与「局部改写中（句子目标 N 处）」。
* **楼层与透视栏拆分「局部改写」与「全篇润色」双手动操作（`src/governance/floorBadge.js`、`src/aiRewrite/state.js`、`src/aiRewrite/runtime.js`、`src/diff/events.js`、`src/aiRewrite/settingsEvents.js`、`templates/purifier.html`、`styles/diff.css`）**：
  * 副 API 页面将选项明确为「默认润色模式（自动触发）」，并保持「全篇润色提示词」常驻可编辑。
  * 楼层操作栏与透视顶栏同时提供独立的 **`局部改写`** 与 **`全篇润色`** 按钮，随时按需触发且互不修改默认自动配置；楼层状态徽标同步区分 `已局部改写` / `已全篇润色` / `改写中…` / `润色中…` / `改写失败` / `润色失败`。
* **重构单条规则编辑弹窗动线（`templates/purifier.html`、`src/rules/events.js`、`src/rules/view.js`、`styles/home.css`）**：
  * 调整为符合直觉的自上而下主干顺序：**匹配方式 → 执行算子 → 备注 → 匹配/替换内容 → 生效位置（必选，移出判定条件） → 判定条件卡片（内含 `兼容 AI 改写` 及勾选后紧贴正下方展开的 `单条改写要求`） → 效果预览**，彻底消除改写要求框与勾选框被待删词组割裂的问题。

---

## [1.4.1] - 2026-12-24

### 紧急热修
* **修复扩展启动加载 `SyntaxError`（`src/events.js`）**：修正 `DEFAULT_PUNCTUATION_GOVERNANCE` 的导入路径（由 `./governance/punctuation.js` 更正为 `./governance/punctuationGovernance.js`），并完成全量 137 个原生 ES Module 模块导入/导出依赖静态校验，确保 SillyTavern / TauriTavern 零报错加载。

---

## [1.4.0] - 2026-12-24

### 统一「智能改写 / 智能监控」、全篇润色、加权词池控频、规则编辑器对比度重制与全透明治理面板
* **统一「智能改写 / 智能监控」体系（`src/rules/model.js`、`src/governance/radar.js`、`src/aiRewrite/matching.js`、`src/rules/view.js`、`src/rules/events.js`）**：
  * 将原先割裂的「软八股监测」与「副 API 局部润色」合并为统一的 **`智能改写`** 算子（共六大执行算子），旧规则与预设自动无损兼容。
  * 开启「自动 AI 改写」时，命中条目随本楼一次副 API 请求直接改写；关闭自动时零 API 开销，自动汇总至楼层卡片与透视窗的 **`智能监控`** 面板，随时一键点 **`AI 润色`** 统一改写。
* **副 API 新增「全篇润色」模式与规则 `aiScope` 范围隔离（`src/settings/defaults.js`、`src/aiRewrite/planning.js`、`src/aiRewrite/response.js`、`src/aiRewrite/runtime.js`、`src/aiRewrite/settingsEvents.js`、`templates/purifier.html`）**：
  * 副 API 页面新增 **`润色模式`** 切换（`精准局部改写` / `全篇润色`）及可编辑的 **`全篇润色提示词`**（含一键恢复默认）。
  * 全篇润色模式会将状态栏、生图块等保护区块自动冻结为不可变占位符 `[[BLAI_KEEP_k]]`，把已定位的全部规则问题与跨层高频套路高亮标注后连同整篇正文交给副模型进行上下文级整句提质重写，写回前严格校验占位符完整度与篇幅比例。
  * 单条 `智能改写` 规则新增 **`仅全篇润色生效`** 勾选，本地算子的 `兼容 AI 改写` 右侧新增 `全部 AI 模式` / `仅全篇润色` 下拉，避免偏宽泛的文风要求污染精准局部改写。
* **加权候选词池与抽中原词静默留原（`src/rules/model.js`、`src/rules/engine.js`）**：
  * `词池平替` 现支持在候选词池中重复写词（如 `一会儿, 一会儿, 一会儿, 片刻`）或使用简写 **`原词*权重`**（如 `一会儿*3, 片刻`），按独立份数比例抽签控频。
  * 抽中原词时静默保持原文且不向透视窗或楼层角标记入无意义的 `A → A` 改动；点击 `↻ 换词` 自动对候选词去重轮换，避免连点多次仍在原词打转；单句实时预览自动提示替换概率。
* **规则编辑弹窗视觉对比度升级、多行真说明书 `?` 提示与酒馆原生「显示 / 提示词」术语（`styles/home.css`、`src/rules/events.js`、`src/rules/view.js`、`src/clinic/view.js`、`templates/purifier.html`）**：
  * 为弹窗内所有输入框、文本域、下拉选择框赋予清晰的区分底色、实体边框、SVG 下拉箭头与聚焦高亮环，复选框升级为有边框可点选芯片，收紧多行文本框高度，并修复 `[hidden]` 被 CSS 覆盖导致 `清理残余标点` 误显的 Bug；移除不再使用的 **`同楼频次门槛`** 前端选项（旧数据静默兼容）。
  * 生效位置全面采用酒馆原生正则术语：**`显示与提示词`** / **`仅提示词`** / **`仅显示`**；全弹窗 `?` 按钮提示全面重写为支持换行的多行真说明书，逐项讲清效果差异。
* **楼层角标自然两字标签、去除 Swipe 胶囊、AI 润色 4 态反馈与透视窗紧凑分组（`src/governance/floorBadge.js`、`src/aiRewrite/state.js`、`src/aiRewrite/runtime.js`、`src/diff/events.js`、`styles/diff.css`）**：
  * 移除楼层角标中的 `Swipe X/Y` 胶囊与透视窗标题中的 `Swipe` 后缀（底层多 Swipe 独立基线与改写记录完全保留）。
  * 楼层摘要采用自然两字标签（`净化 N` / `监控 N` / `放行 N`），新增 4 种清晰可辨的 AI 润色状态徽标与按钮反馈（`未润色` / `润色中…` / `已润色` / `润色失败` 及失败原因提示行）。
  * 透视窗顶部 `智能监控` 改为按 `跨层高频套路` / `智能改写` / `仅提示词` 紧凑分组、每条严格单行展示并消除短语重复显示。
* **全局治理模块全透明前端参数面板（`src/governance/crossFloorRadar.js`、`src/governance/aiGuard.js`、`src/events.js`、`templates/purifier.html`、`styles/clean.css`）**：
  * 首页「全局治理闸门」新增 **`详细参数`** 快捷跳转按钮；「范围 → 高阶治理与诊断」下为 **`标点防泛滥治理`**、**`跨楼层防复读与高频套路`**（回看层数、套路最短字数、最多提取数、3 项检测维度与 3 项处理方式开关）及 **`副 API 防复油二次校验`**（4 项把关开关与可编辑油腻禁词表 + 恢复默认）全部提供可展开的参数抽屉与运作原理说明。

---

## [1.3.0] - 2026-12-24

### 360px 极简楼层卡片、极简规则编辑体验、跨层 AI 弹性联动与语义改动对比
* **360px 手机端极简单行楼层卡片与选中双击病句气泡（`src/governance/floorBadge.js`、`styles/diff.css`、`src/clinic/events.js`、`styles/clinic.css`）**：
  * 楼层卡片彻底去除 `净化明细`、`收起/展开`、底部 `+ 记入病句框` 与 `当前明细与操作仅针对 Swipe X/Y` 等冗余说明；顶栏与按钮栏（`AI 润色` / `透视` / `撤回` / `重置`）在 360px 窄屏严格各占单行不折行。
  * 跨层高频套路统一合并为单次顶部 `跨层高频套路` 标题，下方每条精简为 `#楼号  重复句段  [忽略]`。
  * 病句快捷收录严格收紧为「先选中正文文本（≥2字），再在已选文字上双击」弹出轻量悬浮小气泡（`+ 加入病句框` / `去拆解`），仅划选或对未选中文字直接双击绝不误触。
* **极简规则编辑界面、`?` 简明注释与单句实时 `效果预览`（`templates/purifier.html`、`src/rules/events.js`、`src/rules/view.js`、`src/rules/engine.js`、`src/clinic/view.js`、`styles/home.css`）**：
  * 彻底去除下拉框与分类标题后的括号长尾巴及界面常驻多行说明段落，按当前所选算子严格隐藏无关表单项。
  * 机制说明统一收纳至字段右侧轻量 `?` 按钮（点按展开 1~2 句直白机制说明，不含例句）；弹窗底部新增单句实时 **`效果预览`**，输入测试句即时运行真实净化算子展示改后结果。
* **本地算子 `兼容 AI 改写` 混合联动与跨层高频套路跨删词弹性复位（`src/rules/model.js`、`src/aiRewrite/matching.js`、`src/aiRewrite/runtime.js`、`src/aiRewrite/apply.js`）**：
  * 本地直接净化算子（直删瘦身 / 词池平替 / 分句手术刀 / 句壳拆解）新增 **`兼容 AI 改写`** 勾选项：未启用副 API 时按本地算子直接净化兜底，开启自动或手动 AI 润色时交由副模型整句自然重写。
  * 打通跨层高频套路在自动副 API 改写与手动 `AI 润色` 下的整句换写，并在本地删词导致 `mes` 与 `originalMes` 字面产生微差时，支持单分句内跨删词弹性锚点复位。
* **楼层直跳规则编辑、免批量快捷删除与语义级未保存改动检测（`src/governance/floorBadge.js`、`src/rules/events.js`、`src/presets/application.js`、`src/events.js`、`src/presets/events.js`）**：
  * 楼层明细中的规则名升级为可点击跳转链接，一键直达该条规则编辑弹窗，保存后自动重刷当前楼层。
  * 规则工作台每组标题栏、每条规则行右侧及单条编辑弹窗底部均新增快捷删除入口，无需开启批量管理即可一键删除。
  * 预设未保存改动升级为规范化语义对比：开关规则后恢复原状实现零假警报，真实改动时在提示弹窗内明确列出具体变动项。

---

## [1.2.0] - 2026-12-24

### 新增「病句框与智能规则归纳工坊」
* **病句随手沉淀池与楼层内一键点选收录（`src/clinic/model.js`、`src/clinic/events.js`、`src/governance/floorBadge.js`、`templates/purifier.html`）**：
  * 新增独立 **`病句框`** 导航页（带待归纳角标计数），并在聊天楼层 `#N 楼净化明细` 工具栏新增 **`+ 记入病句框`** 快捷按钮（自动提取本楼正文分句气泡供一键点选，亦会自动带入鼠标划选文本）。
  * 句子存入病句框后**不立即修改正文或规则**，方便阅读过程中零打断沉淀别扭句式，积攒后集中分析。
* **零延迟本地快速识别 + 内置机制感知的副 API 聚类归纳助手（`src/clinic/localAnalyzer.js`、`src/clinic/aiAnalyzer.js`、`src/clinic/view.js`、`styles/clinic.css`）**：
  * **⚡ 本地快速识别 / 本地共性初筛**：离线秒级诊断句子是否已命中现有规则或因防误伤门禁（对话引号、介词 `着/把/被`、句长上限、仅监测通道）放行，并自动提取固定句壳、虚浮状语、短躯体分句与多句重复短语。
  * **✨ AI 单句拆解 / AI 批量聚类归纳**：向已配置的副 API 完整注入净化工坊「五大防误伤门禁 + 七大底层执行算子 + 四大通道 + 用户当前方案已有规则组目录」，自动将病句框中雷同的套路聚成同类簇、标注高频优先级与耦合风险（区分该自动切除、仅胶囊监测还是偶发不必动），免手写正则与 `A + B? + C` 分句骨架。
  * **真实引擎所见即所得预览与一键入库**：每张规则草稿卡片均直接调用真实净化引擎对样句跑出 `原句 → 净化后效果` 实时预览，修改算子/通道/词条/骨架即时重算，点击 **`✓ 一键并入规则并生效`** 即可并入目标现有规则组（或新建分组）、自动归档关联病句并同步刷新当前追踪楼层。

---

## [1.1.1] - 2026-12-24

### 多 Swipe 翻页独立区分、跨层雷达对齐与「AI 润色本楼」闭环修复
* **多 Swipe 翻页显式区分与多页独立同步对账（`src/governance/floorBadge.js`、`src/chat/cleanse.js`、`src/host/lifecycleEvents.js`、`src/diff/events.js`、`styles/diff.css`）**：
  * `#N 楼净化明细` 摘要栏、展开说明及 `净化前文透视` 弹窗标题均新增 **`Swipe X/Y`** 页码胶囊（同一楼存在多页 Swipe 时高亮提示当前页码），确保不同翻页的净化状态、换词/手改/放行记录及忽略胶囊彼此完全独立隔离。
  * 按 `floor-${index}:${branchKey}` 生成每页独立词池哈希种子；在切到未建立基线的已有历史 Swipe 页时安全补齐净化基线（自动避让新生成 Swipe 流式输出），并在开关规则时同步重算同一楼层下已建立基线的非激活 Swipe 页。
  * 修复 `#N 楼净化明细` 中多候选词池平替（如 `猛地`、`一会儿`）未显示 **`↻ 换词`** 按钮的问题，并消除 `词池平替 · 词池平替 · ...` 等重复算子前缀。
* **打通「AI 润色本楼」对跨层高频套路与监测规则的一键整句换写（`src/aiRewrite/matching.js`、`src/aiRewrite/runtime.js`、`src/aiRewrite/apply.js`）**：
  * 修复楼层下方展示 `跨层高频套路` 或 `仅监测（program 模式）` 胶囊、点击上方 **`AI 润色本楼`** 却提示「未命中 AI 润色或软八股监测规则」的断链问题。
  * 手动点击 `AI 润色本楼` 时，现会自动收集当前 Swipe 页所有未点「忽略」的跨层高频套路（起手复读 / 收尾复读 / 跨层高频短语）及全部监测通道规则所在整句，一并移交副 API 在保留原剧情动作的前提下换写去复读，并在写回后立即自动重刷本楼 `#N 楼净化明细`。
* **跨层复读雷达楼层编号 0 基对齐与重叠碎片合并（`src/governance/crossFloorRadar.js`）**：
  * 修正跨层雷达提示中的历史楼层号与 SillyTavern 界面原生 0 基 `#N` 楼层号完全一致（修复原先 `+1` 偏移导致 `#30`、`#32` 助手楼层被误显示成 `#31`、`#33` User 楼层的问题），并进一步收紧仅扫描助手楼层。
  * 将连续中文高频套路窗口上限扩展至整分句（14 字）并加入子串与二元重合度去重，同一处 10 字重复短语不再拆成多条错位 8 字碎片刷屏。

---

## [1.1.0] - 2026-12-24

### 底层算子内核与全新独立净化工坊重构
* **七大统一执行算子与五大判定门禁全面落地（`src/governance/clauseSurgery.js`、`src/governance/obfuscate.js`、`src/governance/dialogue.js`、`src/rules/model.js`、`src/rules/engine.js`）**：
  * **分句手术刀（`clause_surgery`）**：实装真正的短分句级外科切除引擎——支持可独立开关的槽位组合骨架、短句净字数上限（`maxClauseLen` 6~40 字防误删剧情长句）、及物介词动作保护（`着/把/被/像/对/往/朝/落/到`）、前移主语自动过继（`他的指节微微泛白，转身走了。` → `他转身走了。`）与句末逗号自动晋升句号（`他收回手，指节微微泛白。` → `他收回手。`）。
  * **直删瘦身（`word_delete`）与句壳拆解（`pattern_unwrap`）**：直删冗余程度/心理状语并自动缝合边界残余标点；精准剥离 `不是 A，而是 B`、`某种名为“X”的情绪` 等伪深刻句法外壳（智能区分旁白内嵌短引词与角色真实对白）。
  * **词池平替（`hash_pool`）与离线避敏混淆（`obfuscate`）**：保留 FNV-1a 确定性多候选轮换用于语域/去儿化音/微距量词校准；基于本地离线 `vendor/pinyin-pro` 原生支持分隔符插符、同音字+拼音混排、无调拼音、带调拼音、首字母缩写五种防拦截混淆模式。
  * **软八股监测胶囊与副 API 一键整句润色（`monitor_only` + `src/aiRewrite/runtime.js`）**：对拿不准意象（如 `指缝`、`砂纸`、`涟漪`）与油腻句式（如 `安静的…里只有…声`、`三分…七分…`）仅做无损胶囊标亮而不粗暴乱删，支持在楼层明细中一键点击 **`AI 润色本楼`** 移交副 API 整句精修并经防复油校验写回。
* **开箱即用《净化工坊·默认全能规则集》（`src/governance/flavorPresets.js`、`src/settings/`）**：
  * 彻底抛弃旧版将躯体套话替换成同义新八股（如“指节发白 → 指节绷得泛白”）的臃肿词表，重制 12 大规则组覆盖全部七大算子，首次启用与旧版升级自动平滑接管。
* **历史楼层实时基线投影与 `#N 楼净化明细` 交互抽屉（`src/chat/cleanse.js`、`src/governance/floorBadge.js`、`src/governance/floorPins.js`、`styles/diff.css`）**：
  * 打开已有聊天、切换方案或开关任意规则/分句骨架/通道时，自动基于追踪楼层保留的 `originalMes` 基线实时重算并刷新正文与明细角标。
  * 楼层尾 `#N 楼净化明细` 抽屉支持逐条命中 **`↻ 换词`**、无弹窗行内 **`手改`**、单处 **`放行 / 恢复`**、整层 **`撤回本楼 / 恢复净化`**、**`AI 润色本楼`** 与 **`对照透视`**。
* **全新独立净化工坊界面与零干扰体验（`templates/purifier.html`、`src/rules/view.js`、`src/rules/events.js`、`src/events.js`、`styles/home.css`）**：
  * 工作台按七大算子清晰分类筛选，行内直接提供一键通道切换（`正文净化` / `仅不喂AI` / `仅监测`）与分句手术刀快捷调节条（短句上限 + 骨架 1..K 独立开关）。
  * 移除首次打开插件时自动弹出的干扰式导览遮罩（保留顶栏手动「界面导览」按钮），彻底清除旧版插件残留外壳文案。

---

## [1.0.0] - 2026-12-23

### 净化工坊（ST-Purifier）全新架构首发
* **现代化一体治理工作台（`templates/purifier.html`、`src/rules/`、`src/ui/`、`styles/`）**：
  * 重构四页工作台结构（**治理 / 副 API / 范围 / 工具**），摒弃传统旧版双栏映射布局。
  * 治理主页内置六大核心治理引擎快捷开关矩阵、即时关键词检索与策略分类筛选（全部 / 删词净化 / 词池轮换 / 密度闸门 / 仅不喂AI / 雷达监测 / 副API润色）、备注优先的可读规则行、行内启用勾选与单次点击直达编辑。
  * 全面兼容桌面端、平板与移动端触屏视口，支持 100%~160% 界面字号无横向溢出缩放，并修复移动端导入规则集软键盘视口偏移问题。
* **内置 18 组《滤味工坊·全量完整版》独立方案（`src/governance/flavorPresets.js`、`src/settings/`）**：
  * 完整收录 18 组滤味治理规则组（含导致/致使因果句与被动视觉归因、不是…而是…/与其说…否定对照句、去文言文化、程度副词与单字“极”、虚浮状语瘦身、一丝/一抹量词、僵硬动词 FNV-1a 哈希轮换、全楼躯体化密度闸门、视线扇形图、嗓音质感套话、大脑空白套话、空气凝固环境套话、官腔转场与心理说明书防传染、面部机械弧度动作、陈腐比喻雷达、油腻霸总雷达及亲密戏套话雷达）。
  * 首次安装自动初始化 `滤味工坊·全量完整版` 独立预设方案，支持主页一键切换/恢复全量方案或一键并入当前任意自定义方案。
* **两级嵌套正文作用域与一键屏蔽模板（`src/scope/`）**：
  * 支持一级目标正文标签白名单提取（如 `<context>`、`<content>`、`<story>`，兼容带属性与同名嵌套标签）与二级内部保护子标签（`<status>`、`<summary>`、`<think>` 等）加自定义正则块同时剥离。
  * 范围页内置一键常用屏蔽模板（`image###…###` 生图提示块、`<!--…-->` HTML 注释、`⟦…⟧` 状态栏、代码块等），免手写正则即可精准隔离非正文内容。
* **Claude 正文英文标点无感转中文引擎（`src/governance/cjkPunctuation.js`、`src/chat/cleanse.js`）**：
  * 一键识别两级正文作用域内中文写作段落中的英文半角标点（`,`、`"`、`'`、`!`、`?`、`:`、`;`、`.`、`...`、`(中文)`）并规整为规范中文全角标点。
  * 自动跳过标签、HTML 注释、生图块、代码段、链接、酒馆宏、数字小数/千分位/时间（`1,000`、`3.14`、`12:30`）、英文缩写（`don't`）与纯英文段落；格式转换默认对前文透视（Diff）与楼层角标保持静默无痕，绝不掩盖真正的内容级增删改。
* **全链路高阶治理、副 API 二次把关与楼层尾诊断角标（`src/governance/`、`src/aiRewrite/`、`src/diff/`）**：
  * **双通道统一规则内核**：支持双通道、仅不喂 AI（`CHAT_COMPLETION_PROMPT_READY` 内存防传染）、仅正文、仅雷达监测四种生效通道，配备对白引号保护、上下文保护词与删词标点自动缝合。
  * **标点防泛滥与跨楼层复读治理**：自动收敛连续破折号/省略号/感叹号密度，并在最近助手楼层窗口内检测与静默裁减跨层起手/收尾复读套路。
  * **副 API 局部改写与防复油二次校验**：内置 OpenAI 兼容副 API 局部精修底座，写回前自动拦截字数异常暴走、意外删句与新增油腻套词。
  * **楼层尾轻量折叠角标与 TauriTavern 深度兼容**：按 Swipe 分支安全持久化单处忽略锁定，完整兼容 SillyTavern 与 TauriTavern 桌面/移动端存储与旧目录无损迁移。

