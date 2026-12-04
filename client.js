/**
 * dsh-yunji-memory · client 半
 * ============================================================================
 * 左侧栏「云芨」——并进宿主侧栏的全局面板列表（`sidebar.panellist`），
 * 点开后在中心栏渲染整页（`main`，key 与侧栏 id 相同）。
 *
 * 中文名「云芨」（一梦→遗梦→梦黎→云芨，2026-11-25 改名；2026-12-02 包名改为
 * dsh-yunji-memory，数据目录 ~/.dsh/memory-hub 与 /dsh-memory-hub/ 路由前缀刻意保留旧名）。
 *
 * 六个页签：
 *   记忆     —— 概览条 + 检索 + 短期记忆 / 长期两段（段落有分段切换）
 *   喜好     —— preference 栏目
 *   经验     —— experience 栏目（含方法论步骤）
 *   对话     —— raw 原话流水（按天切、可搜、可只看一方），是回看不是归档
 *   自我认知 —— self.md 的读写、从 soul-md 卡播种、看这一轮会注入什么
 *   设置     —— injectMode / selfMode 等（以前只能改 store.json）
 *
 * 数据全走 host 半已注册的 HTTP 路由：
 *   GET  /dsh-memory-hub/state              统计
 *   GET  /dsh-memory-hub/search?q=          列表
 *   GET  /dsh-memory-hub/tidy               巩固一次
 *   GET  /dsh-memory-hub/self               自我认知正文 + 注入状态
 *   POST /dsh-memory-hub/self               { text } 写回
 *   POST /dsh-memory-hub/self/seed          { force } 从 soul-md 卡播种
 *   GET  /dsh-memory-hub/settings           设置
 *   POST /dsh-memory-hub/settings           { settings:{...} }
 *
 * 结构照 dsh-bili-digest / dsh-interim-narration 的 client.js：
 *   window.__ModuleLoader__.load({ id, factory }) → { inject:['slots'], apply(ctx) }
 *
 * —— 2026-11-14 呈现层重做（iOS 风格设计语言）——
 * 旧版把一条记忆的 6 个徽章（分类/强度/重要度/想起/匹配/来源）横排 + 正文 + 强度条 + 时间
 * 全平铺，每行字号 10~13px 几乎等重，卡片通高等间距 → 一屏 3~4 条、扫不动。
 * 现在：正文是唯一 14px 主角，其余收成「一行 11px 元信息」；标签折进展开区；
 * 分组标题改成吸顶小标；全部样式走类名 + CSS 变量（见 STYLE_ID 那段），
 * 作用域锁在 `.ym-root` 下面，一个字节都不外溢到宿主。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  // 必须等于 package.json 的 name，否则 web 启动会报
  // "loaded without registering <包名>"，侧栏那一项就不见了（2026-12-02 改名时踩到）。
  id: 'dsh-yunji-memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'dsh-yunji-memory'
    // 宿主自己的 Plugins 是 0、Schedule 是 10、任务看板 20、过程叙述 60。
    const PANEL_ORDER = 30

    /**
     * 记忆列表一次最多渲染多少条。
     * 0 = 不封顶。原来这里是 40，长期记忆一过 40 条用户就只能看到前 40 ——
     * 主视图要看全量，条数到几百也要能滚（不做客户端分页/虚拟滚动，
     * 面板的卡片墙是普通 DOM，几百个方块浏览器扛得住）。
     */
    const MEMORY_CAP = 0

    const CAT_LABEL = {
      identity: '身份', stable_profile: '长期画像', event: '事件',
      fact: '事实', preference: '喜好', agreement: '约定', task: '任务',
      experience: '经验',
    }

    const CAT_SHORT = {
      identity: '身份', stable_profile: '画像', event: '事件', fact: '事实',
      preference: '喜好', agreement: '约定', task: '任务', experience: '经验',
    }

    const INJECT_MODE = [
      ['off', '关', '不往提示里塞任何记忆'],
      ['digest', '摘要', '固定塞一段长期记忆摘要'],
      ['auto', '按轮检索', '每一轮按你说的话翻相关记忆（推荐）'],
      ['both', '两个都来', '摘要 + 按轮检索'],
    ]
    const SELF_MODE = [
      ['off', '关', '不注入自我认知'],
      ['digest', '摘要', '只留标题和每节第一条'],
      ['full', '全文', '整份 self.md 都进去'],
    ]

    // ---------------------------------------------------------------------------
    // 样式表
    // ---------------------------------------------------------------------------
    // 全部类名带 ym- 前缀，且每一条选择器都挂在 .ym-root 下：
    //   · 宿主用 :where() 压了优先级，插件里裸写元素选择器容易反噬；
    //   · <style> 一旦插进 document.head 就是全局的，作用域只能靠选择器自己收。
    // 没调用 attachStyle 之前（非浏览器环境、静态检查时）什么都不会发生。
    const STYLE_ID = 'dsh-yunji-memory-ui'

    const CSS_TEXT = `
.ym-root {
  --ym-accent: #0a84ff;
  --ym-accent-weak: rgba(10,132,255,0.10);
  --ym-ink: #1c1c1e;
  --ym-ink-2: #3c3c43;
  --ym-ink-3: #6c6c70;
  --ym-ink-4: #8e8e93;
  --ym-hair: rgba(60,60,67,0.12);
  --ym-hair-strong: rgba(60,60,67,0.20);
  --ym-group: #ffffff;
  --ym-fill: rgba(118,118,128,0.12);
  --ym-fill-2: rgba(118,118,128,0.07);
  --ym-pill: rgba(118,118,128,0.14);
  --ym-shadow: 0 1px 2px rgba(0,0,0,0.04), 0 8px 24px -14px rgba(0,0,0,0.18);
  /* 分段选中的「抬起」底色与投影：浅色是白瓷片，暗色是灰瓷片，靠变量切换而不是写死颜色 */
  --ym-raised: #ffffff;
  --ym-raised-shadow: 0 1px 3px rgba(0,0,0,0.10), 0 0 0 0.5px rgba(0,0,0,0.04);
  /* 详情浮层的不透明底色：半透明会透出下面的卡片文字，读起来像两张纸叠着 */
  --ym-sheet-bg: #ffffff;
  --ym-r: 16px;
  --ym-r-sm: 10px;

  box-sizing: border-box;
  display: flex; flex-direction: column;
  height: 100%; min-height: 0;
  padding: 22px 26px 18px;
  color: var(--ym-ink);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text",
    "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
.ym-root * { box-sizing: border-box; }
.ym-root button { font: inherit; color: inherit; }

/* 不带 @supports 也安全：浏览器不认识 backdrop-filter 时整行被丢弃，
   --ym-group 已经是不透明底色，不需要额外的回退分支。 */
@supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .ym-root {
    --ym-group: rgba(255,255,255,0.72);
    --ym-fill: rgba(118,118,128,0.10);
    --ym-fill-2: rgba(118,118,128,0.06);
  }
  .ym-root .ym-tabs, .ym-root .ym-card, .ym-root .ym-row, .ym-root .ym-panel,
  .ym-root .ym-kpis > * {
    -webkit-backdrop-filter: saturate(180%) blur(20px);
    backdrop-filter: saturate(180%) blur(20px);
  }
}

@media (prefers-color-scheme: dark) {
  .ym-root {
    --ym-accent: #0a84ff;
    --ym-accent-weak: rgba(10,132,255,0.18);
    --ym-ink: #f2f2f7;
    --ym-ink-2: #d1d1d6;
    --ym-ink-3: #a1a1a6;
    --ym-ink-4: #8e8e93;
    --ym-hair: rgba(255,255,255,0.10);
    --ym-hair-strong: rgba(255,255,255,0.18);
    --ym-group: #1c1c1e;
    --ym-fill: rgba(118,118,128,0.24);
    --ym-fill-2: rgba(118,118,128,0.16);
    --ym-pill: rgba(118,118,128,0.28);
    --ym-shadow: 0 1px 2px rgba(0,0,0,0.3), 0 10px 28px -16px rgba(0,0,0,0.6);
    --ym-raised: rgba(118,118,128,0.36);
    --ym-raised-shadow: 0 1px 3px rgba(0,0,0,0.35), 0 0 0 0.5px rgba(255,255,255,0.06);
    --ym-sheet-bg: #2c2c2e;
  }
  @supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
    .ym-root { --ym-group: rgba(28,28,30,0.72); }
  }
}

@media (prefers-reduced-motion: reduce) {
  .ym-root *, .ym-root *::before, .ym-root *::after {
    transition-duration: 0ms !important;
    animation-duration: 0ms !important;
  }
}

/* —— 页头 —— */
.ym-root .ym-head {
  flex: none; display: flex; align-items: flex-end; gap: 12px;
  flex-wrap: wrap; margin-bottom: 16px;
}
.ym-root .ym-title {
  margin: 0; font-size: 26px; font-weight: 700;
  letter-spacing: -0.022em; line-height: 1.15;
}
.ym-root .ym-sub { font-size: 12px; color: var(--ym-ink-4); line-height: 1.4; padding-bottom: 4px; }
.ym-root .ym-head-meta {
  margin-left: auto; display: flex; align-items: center; gap: 6px;
  font-size: 11.5px; color: var(--ym-ink-4); padding-bottom: 4px;
}
.ym-root .ym-head-meta b { font-weight: 600; color: var(--ym-ink-2); font-variant-numeric: tabular-nums; }

/* —— 分段控件 —— */
.ym-root .ym-tabs {
  flex: none; display: inline-flex; gap: 2px; align-self: flex-start;
  flex-wrap: wrap; max-width: 100%;
  padding: 3px; margin-bottom: 18px;
  border-radius: var(--ym-r-sm);
  background: var(--ym-fill);
}
.ym-root .ym-tab {
  appearance: none; border: 0; background: transparent; cursor: pointer;
  padding: 5px 14px; border-radius: 8px;
  font-size: 12.5px; font-weight: 500; color: var(--ym-ink-3);
  transition: color 160ms ease, background 160ms ease, box-shadow 160ms ease;
}
.ym-root .ym-tab:hover { color: var(--ym-ink); }
.ym-root .ym-tab.is-on {
  /* 用变量而不是写死 #fff：暗色模式下写死的白底会把浅色文字压到白底上（白字白底看不见） */
  color: var(--ym-ink); font-weight: 600; background: var(--ym-raised);
  box-shadow: var(--ym-raised-shadow);
}
.ym-root .ym-tab:focus-visible { outline: 2px solid var(--ym-accent); outline-offset: 1px; }

/* —— 滚动主体 —— */
.ym-root .ym-body {
  flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
  padding-right: 4px; padding-bottom: 8px;
  display: flex; flex-direction: column; gap: 22px;
}
.ym-root .ym-body::-webkit-scrollbar { width: 8px; }
.ym-root .ym-body::-webkit-scrollbar-thumb {
  background: var(--ym-hair-strong); border-radius: 8px;
  border: 2px solid transparent; background-clip: padding-box;
}
.ym-root .ym-body::-webkit-scrollbar-track { background: transparent; }

/* —— 概览条 —— */
.ym-root .ym-kpis { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(116px, 1fr)); flex: none; }
.ym-root .ym-kpis > * {
  display: flex; flex-direction: column; gap: 2px;
  padding: 11px 14px; border-radius: 14px;
  background: var(--ym-group); box-shadow: var(--ym-shadow);
}
.ym-root .ym-kpi-num {
  font-size: 21px; font-weight: 650; line-height: 1.15;
  letter-spacing: -0.02em; font-variant-numeric: tabular-nums;
}
.ym-root .ym-kpi-label { font-size: 11px; color: var(--ym-ink-3); }
.ym-root .ym-kpi-note { font-size: 10px; color: var(--ym-ink-4); margin-top: 1px; }

/* —— 工具条 —— */
.ym-root .ym-toolbar { position: sticky; z-index: 5; flex: none; }
.ym-root .ym-toolbar {
  top: 0; display: flex; gap: 8px; align-items: center;
  padding-bottom: 10px;
  background: linear-gradient(to bottom, var(--ym-page-bg, transparent) 60%, transparent);
}
.ym-root .ym-search {
  flex: 1 1 200px; min-width: 120px; height: 34px;
  padding: 0 12px; border-radius: 10px;
  border: 1px solid transparent; outline: none;
  background: var(--ym-fill); color: inherit; font: inherit; font-size: 13px;
  transition: border-color 160ms ease, background 160ms ease, box-shadow 160ms ease;
}
.ym-root .ym-search::placeholder { color: var(--ym-ink-4); }
.ym-root .ym-search:focus {
  background: var(--ym-group); border-color: var(--ym-accent);
  box-shadow: 0 0 0 3px var(--ym-accent-weak);
}
.ym-root .ym-btn {
  height: 34px; padding: 0 14px; border-radius: 10px; cursor: pointer;
  font-size: 12.5px; font-weight: 500; white-space: nowrap;
  border: 1px solid transparent; background: var(--ym-fill);
  transition: background 160ms ease, opacity 160ms ease, transform 160ms ease;
}
.ym-root .ym-btn:hover:not(:disabled) { background: var(--ym-pill); }
.ym-root .ym-btn:active:not(:disabled) { transform: scale(0.98); }
.ym-root .ym-btn:disabled { opacity: 0.45; cursor: default; }
.ym-root .ym-btn:focus-visible { outline: 2px solid var(--ym-accent); outline-offset: 1px; }
.ym-root .ym-btn.is-primary { background: var(--ym-accent); color: #fff; }
.ym-root .ym-btn.is-primary:hover:not(:disabled) { background: #0a76e0; }

/* —— 分组标题 —— */
.ym-root .ym-group-head {
  position: sticky; top: 0; z-index: 3;
  display: flex; align-items: baseline; gap: 8px;
  padding: 6px 2px 8px; margin-bottom: 2px;
  background: var(--ym-page-bg, transparent);
}
.ym-root .ym-group-head .ym-gt { font-size: 13px; font-weight: 650; letter-spacing: -0.005em; }
.ym-root .ym-group-head .ym-gn { font-size: 11px; color: var(--ym-ink-4); }
.ym-root .ym-group-head .ym-gc {
  margin-left: auto; font-size: 11px; color: var(--ym-ink-4);
  font-variant-numeric: tabular-nums;
}
.ym-root .ym-group-head .ym-gc.is-full { color: var(--ym-accent); }

/* —— 记忆：方形卡片墙 ——
   注意 .ym-row 是记忆和对话共用的类（对话流水的 .ym-flow 也挂它）。
   所以这里分两层：基础款给两边共用（有底色/圆角/阴影，形状还是长条），
   方形化只在 .ym-list > .ym-row 里生效 —— 对话列表用的是 .ym-flow-list，
   不会掉进这条选择器，形状和内边距都保持原样。 */
.ym-root .ym-row {
  position: relative;
  padding: 11px 14px 11px 18px; border-radius: 14px;
  background: var(--ym-group); box-shadow: var(--ym-shadow);
  transition: box-shadow 160ms ease, transform 160ms ease;
}
.ym-root .ym-row::before {
  content: ''; position: absolute; left: 7px; top: 14px; bottom: 14px; width: 3px;
  border-radius: 3px; background: var(--ym-ink-4); opacity: 0.28;
}
.ym-root .ym-row[data-status="superseded"], .ym-root .ym-row[data-status="archived"], .ym-root .ym-row[data-status="faded"] {
  opacity: 0.62;
}

/* 卡片墙本体 */
.ym-root .ym-list {
  display: grid; gap: 9px;
  grid-template-columns: repeat(auto-fill, minmax(152px, 1fr));
}
.ym-root .ym-list > .ym-row {
  display: flex; flex-direction: column;
  aspect-ratio: 1 / 1;
  padding: 13px 14px 12px 15px; border-radius: 16px;
  cursor: pointer; overflow: hidden;
}
.ym-root .ym-list > .ym-row:hover {
  box-shadow: 0 1px 2px rgba(0,0,0,0.05), 0 10px 26px -12px rgba(0,0,0,0.22);
  transform: translateY(-1px);
}
.ym-root .ym-list > .ym-row:focus-visible { outline: 2px solid var(--ym-accent); outline-offset: 2px; }
/* 方形里竖条太占地方，换成卡片顶部一道细线 */
.ym-root .ym-list > .ym-row::before {
  left: 14px; right: 14px; top: 0; bottom: auto; width: auto; height: 2px;
  border-radius: 0 0 2px 2px; background: var(--ym-ink-4); opacity: 0.22;
}
.ym-root .ym-list > .ym-row[data-tier="short"]::before { background: var(--ym-accent); opacity: 0.5; }
.ym-root .ym-txt {
  font-size: 13.5px; line-height: 1.5; color: var(--ym-ink);
  overflow-wrap: anywhere; white-space: pre-wrap;
  flex: 1 1 auto; min-height: 0;
  display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden;
}
.ym-root .ym-txt-2 { -webkit-line-clamp: 2; }
.ym-root .ym-txt.is-open { -webkit-line-clamp: unset; display: block; overflow: visible; }
/* 方形卡片高度是被 aspect-ratio 定死的：正文即便 clamp 到 6 行也会把底部的
   分类/时间挤出去（152px 宽、内容区约 113px，6 行 × 20.25 就顶满了）。
   方形里收到 5 行，正文和元信息才互不侵犯。 */
.ym-root .ym-list > .ym-row .ym-txt { -webkit-line-clamp: 5; font-size: 13px; }

/* —— 沉底卡片 ——
   长期记忆也会衰减，强度掉到底(status=faded)的进沉底层。视觉上要「一眼看出是旧的，
   但还是能读」：整体降饱和 + 文字变灰，不做半透明（半透明会和 archived 撞脸，
   而且灰度才是「旧」的信号，透明度更像「被禁用」）。
   卡片右下角留出按钮位，正文少一行，别被按钮压住。 */
.ym-root .ym-list > .ym-row.is-faded {
  filter: saturate(0.35);
  background: var(--ym-group);
  padding-bottom: 40px;
}
.ym-root .ym-list > .ym-row.is-faded .ym-txt { color: var(--ym-ink-3); }
.ym-root .ym-list > .ym-row.is-faded::before { background: var(--ym-ink-4); opacity: 0.16; }
.ym-root .ym-list > .ym-row.is-faded .ym-more { display: none; }
/* 角落小标记：贴在卡片右上，别挡正文首行 */
.ym-root .ym-flag.is-grave {
  position: absolute; right: 10px; top: 9px;
  background: var(--ym-fill); color: var(--ym-ink-4);
  font-size: 9.5px; letter-spacing: 0.03em;
}
/* 「捞回来」——只在沉底卡上出现，笔直线压在卡片底部 */
.ym-root .ym-revive {
  position: absolute; right: 10px; bottom: 9px;
  font: inherit; font-size: 11px; line-height: 1;
  padding: 5px 9px; border-radius: 7px;
  border: 1px solid var(--ym-line); background: var(--ym-panel);
  color: var(--ym-ink-2); cursor: pointer;
}
.ym-root .ym-revive:hover { color: var(--ym-accent); border-color: var(--ym-accent-weak); }
.ym-root .ym-revive:disabled { opacity: 0.5; cursor: default; }
/* 卡片底部的元信息：只留分类 + 时间，其余字段进浮层 */
.ym-root .ym-meta {
  display: flex; align-items: center; gap: 5px; flex-wrap: nowrap;
  margin-top: 8px; flex: none;
  font-size: 10.5px; color: var(--ym-ink-4); line-height: 1.3;
  overflow: hidden; white-space: nowrap;
}
.ym-root .ym-meta > * { white-space: nowrap; }
/* 日期是这一行里最可以被压短的：实在挤不下就省略，别把后面的点挤没 */
.ym-root .ym-meta .ym-when { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* 版本徽章是这条的身份之一，任何时候都不许被压缩 */
.ym-root .ym-meta .ym-flag { flex: none; }
.ym-root .ym-meta .ym-dot { opacity: 0.45; }
.ym-root .ym-meta .ym-src { overflow: hidden; text-overflow: ellipsis; max-width: 42%; }
.ym-root .ym-meta .ym-tag-more { color: var(--ym-ink-3); }
.ym-root .ym-conf {
  display: inline-flex; align-items: center; gap: 4px;
  font-variant-numeric: tabular-nums;
}
.ym-root .ym-conf i {
  display: block; width: 3px; height: 3px; border-radius: 50%;
  background: var(--ym-accent); opacity: 0.25;
}
.ym-root .ym-conf[data-lv="1"] i:nth-child(-n+1) { opacity: 0.9; }
.ym-root .ym-conf[data-lv="2"] i:nth-child(-n+2) { opacity: 0.9; }
.ym-root .ym-conf[data-lv="3"] i { opacity: 0.9; }
.ym-root .ym-flag {
  font-size: 10px; font-weight: 600; letter-spacing: 0.02em;
  padding: 0 5px; border-radius: 4px; line-height: 15px;
  background: var(--ym-fill); color: var(--ym-ink-3);
}
.ym-root .ym-flag.is-accent { background: var(--ym-accent-weak); color: var(--ym-accent); }
/* 版本徽章：只有改过的条（revision > 1）才挂，v2 / v3 一眼看出它长过版本 */
.ym-root .ym-flag.is-ver {
  font-variant-numeric: tabular-nums;
  background: var(--ym-accent-weak); color: var(--ym-accent);
  opacity: 0.9;
}
/* 卡片右下角的「展开」小箭头。它不定位，就排在元信息行末尾 ——
   absolute 压角落会盖掉日期/置信点（窄卡片尤其明显），进流就没这问题。 */
.ym-root .ym-row .ym-more {
  margin-left: auto; padding-left: 6px;
  font-size: 11px; line-height: 1;
  color: var(--ym-ink-4); opacity: 0.55;
  pointer-events: none;
}

/* —— 词云卡片 ——
   方块铺排：每个标签一个 inline-flex 小块，字号跟出现次数走（3 档），
   点一下就把这个词填进搜索框。flex-wrap + gap 让它自然错落，不做 canvas 定位。 */
.ym-root .ym-cloud {
  padding: 14px 16px 15px; border-radius: var(--ym-r);
  background: var(--ym-group); box-shadow: var(--ym-shadow);
}
.ym-root .ym-cloud-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 11px; }
.ym-root .ym-cloud-head .ym-ct { font-size: 13px; font-weight: 650; }
.ym-root .ym-cloud-head .ym-cn { font-size: 11px; color: var(--ym-ink-4); }
.ym-root .ym-cloud-head .ym-cn:last-child { margin-left: auto; }
.ym-root .ym-cloud-body { display: flex; flex-wrap: wrap; gap: 7px 8px; }
.ym-root .ym-word {
  appearance: none; border: 0; cursor: pointer;
  padding: 5px 10px; border-radius: 9px;
  background: var(--ym-fill-2); color: var(--ym-ink-2);
  font-weight: 550; line-height: 1.2; letter-spacing: -0.005em;
  transition: background 140ms ease, color 140ms ease, transform 140ms ease;
}
.ym-root .ym-word:hover { background: var(--ym-fill); color: var(--ym-ink); transform: translateY(-1px); }
.ym-root .ym-word.is-on { background: var(--ym-accent-weak); color: var(--ym-accent); }
/* 三档字号：出现最多的词最大，靠变量控制，别在 JS 里拼一堆 inline style */
.ym-root .ym-word[data-n="3"] { font-size: 15px; font-weight: 700; }
.ym-root .ym-word[data-n="2"] { font-size: 13px; }
.ym-root .ym-word[data-n="1"] { font-size: 11.5px; font-weight: 500; color: var(--ym-ink-3); }
.ym-root .ym-word b { font-weight: inherit; opacity: 0.5; font-size: 0.78em; margin-left: 3px; }

/* —— 详情浮层（点卡片弹开）——
   用 fixed 铺满视口：宿主面板是滚动容器，absolute 会被裁掉。
   背景蒙层接点击，点外面就关；Esc 也关（见 MemorySheet）。 */
.ym-root .ym-sheet-mask {
  position: fixed; inset: 0; z-index: 60;
  display: flex; align-items: center; justify-content: center;
  padding: 28px;
  background: rgba(0,0,0,0.32);
  animation: ym-fade 140ms ease both;
}
@keyframes ym-fade { from { opacity: 0; } to { opacity: 1; } }
.ym-root .ym-sheet {
  position: relative;
  width: min(560px, 100%); max-height: min(78vh, 640px);
  display: flex; flex-direction: column;
  padding: 20px 22px 18px; border-radius: 18px;
  background: var(--ym-sheet-bg);
  box-shadow: 0 24px 60px -18px rgba(0,0,0,0.45), 0 1px 3px rgba(0,0,0,0.12);
  animation: ym-pop 160ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes ym-pop { from { opacity: 0; transform: translateY(8px) scale(0.985); } to { opacity: 1; transform: none; } }
.ym-root .ym-sheet-top { display: flex; align-items: baseline; gap: 8px; margin-bottom: 12px; flex: none; }
.ym-root .ym-sheet-top .ym-st { font-size: 12px; font-weight: 650; color: var(--ym-ink-2); }
.ym-root .ym-sheet-top .ym-sn { font-size: 11px; color: var(--ym-ink-4); font-variant-numeric: tabular-nums; }
.ym-root .ym-sheet-x {
  margin-left: auto; appearance: none; border: 0; cursor: pointer;
  width: 26px; height: 26px; border-radius: 50%;
  background: var(--ym-fill); color: var(--ym-ink-3);
  font-size: 15px; line-height: 1; display: grid; place-items: center;
  transition: background 140ms ease, color 140ms ease;
}
.ym-root .ym-sheet-x:hover { background: var(--ym-fill-2); color: var(--ym-ink); }
.ym-root .ym-sheet-body { overflow-y: auto; min-height: 0; }
.ym-root .ym-sheet-body::-webkit-scrollbar { width: 8px; }
.ym-root .ym-sheet-body::-webkit-scrollbar-thumb {
  background: var(--ym-hair-strong); border-radius: 8px;
  border: 2px solid transparent; background-clip: padding-box;
}
/* 浮层里的正文：不再截断，整条读完 */
.ym-root .ym-sheet-txt {
  font-size: 14.5px; line-height: 1.65; color: var(--ym-ink);
  overflow-wrap: anywhere; white-space: pre-wrap;
}
.ym-root .ym-tags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 12px; }
.ym-root .ym-tag {
  font-size: 10.5px; line-height: 1; padding: 5px 9px; border-radius: 999px;
  background: var(--ym-accent-weak); color: var(--ym-accent); white-space: nowrap;
}
.ym-root .ym-tag.is-plain { background: var(--ym-fill); color: var(--ym-ink-3); }

/* 展开区：次要字段全在这里，默认不占一像素 */
.ym-root .ym-detail {
  margin-top: 8px; padding-top: 8px;
  border-top: 1px solid var(--ym-hair);
  display: flex; flex-wrap: wrap; gap: 5px;
  animation: ym-in 160ms ease both;
}
@keyframes ym-in { from { opacity: 0; transform: translateY(-2px); } to { opacity: 1; transform: none; } }
.ym-root .ym-chip {
  font-size: 10.5px; line-height: 1; padding: 5px 8px; border-radius: 999px;
  background: var(--ym-fill); color: var(--ym-ink-2); white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.ym-root .ym-chip.is-mono {
  font-family: ui-monospace, "SF Mono", "Cascadia Mono", Consolas, monospace;
  font-size: 10px; letter-spacing: -0.01em;
  max-width: 100%; overflow: hidden; text-overflow: ellipsis;
}
.ym-root .ym-chip.is-accent { background: var(--ym-accent-weak); color: var(--ym-accent); }
.ym-root .ym-strength {
  position: relative; flex: 1 1 100%; height: 3px; border-radius: 3px;
  background: var(--ym-fill); overflow: hidden;
}
.ym-root .ym-strength > i { display: block; height: 100%; border-radius: 3px; background: var(--ym-accent); }

/* 成长轨迹：一条竖线串起旧版本，最新一版在最上面、高亮。
   旧版本用左竖线而不是折线图 —— 这里是文字的原话，图形化反而看不清。 */
.ym-root .ym-tl { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--ym-hair); }
.ym-root .ym-tl-head {
  display: flex; align-items: baseline; gap: 8px; margin-bottom: 9px;
  font-size: 11px; color: var(--ym-ink-4);
}
.ym-root .ym-tl-head .ym-tl-t { font-size: 12px; font-weight: 650; color: var(--ym-ink-2); }
.ym-root .ym-tl-head .ym-tl-n { margin-left: auto; font-variant-numeric: tabular-nums; }
.ym-root .ym-tl-list { display: flex; flex-direction: column; gap: 0; }
.ym-root .ym-tl-row { display: flex; gap: 9px; }
.ym-root .ym-tl-v {
  flex: none; width: 40px; text-align: right; padding-top: 1px;
  font-size: 10px; font-weight: 650; color: var(--ym-ink-4);
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.ym-root .ym-tl-row.is-cur .ym-tl-v { color: var(--ym-accent); }
/* 竖线用小圆点 + 伪元素连成串，不用 border-left 免得首尾画多 */
.ym-root .ym-tl-rule { position: relative; flex: none; width: 7px; }
.ym-root .ym-tl-rule::before {
  content: ""; position: absolute; left: 3px; top: 5px; bottom: -9px;
  width: 1px; background: var(--ym-hair-strong);
}
.ym-root .ym-tl-row:last-child .ym-tl-rule::before { display: none; }
.ym-root .ym-tl-rule::after {
  content: ""; position: absolute; left: 0; top: 4px;
  width: 7px; height: 7px; border-radius: 50%;
  background: var(--ym-panel); border: 1.5px solid var(--ym-hair-strong);
}
.ym-root .ym-tl-row.is-cur .ym-tl-rule::after { background: var(--ym-accent); border-color: var(--ym-accent); }
.ym-root .ym-tl-body { min-width: 0; flex: 1; padding-bottom: 11px; }
.ym-root .ym-tl-row:last-child .ym-tl-body { padding-bottom: 0; }
.ym-root .ym-tl-txt {
  font-size: 12.5px; line-height: 1.55; color: var(--ym-ink-2);
  overflow-wrap: anywhere; white-space: pre-wrap;
}
.ym-root .ym-tl-row.is-cur .ym-tl-txt { color: var(--ym-ink); }
.ym-root .ym-tl-row.is-old .ym-tl-txt { color: var(--ym-ink-3); }
/* 当前版本那行不重复正文，只留一句提示，弱化处理 */
.ym-root .ym-tl-txt.is-cur-txt { font-size: 11.5px; color: var(--ym-ink-4); font-style: italic; }
.ym-root .ym-tl-sub {
  margin-top: 3px; display: flex; gap: 7px; flex-wrap: wrap;
  font-size: 10px; color: var(--ym-ink-4);
}
.ym-root .ym-tl-sub .ym-tl-note {
  padding: 0 5px; border-radius: 4px; line-height: 15px;
  background: var(--ym-fill); color: var(--ym-ink-3);
}
/* 卡片上的版本徽章样式见上方 .ym-flag.is-ver（同一份，不重复定义） */

/* —— 长条流水（对话页复用）—— */
.ym-root .ym-flow-list { display: flex; flex-direction: column; gap: 8px; }
.ym-root .ym-flow { cursor: pointer; }
.ym-root .ym-flow-top { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.ym-root .ym-flow-info { margin-left: auto; display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--ym-ink-4); }
.ym-root .ym-date { font-size: 12.5px; font-weight: 650; letter-spacing: -0.005em; font-variant-numeric: tabular-nums; }
.ym-root .ym-flow .ym-txt { margin-top: 4px; font-size: 13px; -webkit-line-clamp: 2; }
.ym-root .ym-flow.is-open .ym-txt { -webkit-line-clamp: unset; display: block; }

/* —— 面板（自我认知 / 设置）—— */
.ym-root .ym-card {
  display: flex; flex-direction: column; gap: 10px;
  padding: 16px 18px; border-radius: var(--ym-r);
  background: var(--ym-group); box-shadow: var(--ym-shadow);
}
.ym-root .ym-card-title { font-size: 13px; font-weight: 650; }
.ym-root .ym-row-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ym-root .ym-fields { display: grid; gap: 14px 16px; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); }
.ym-root .ym-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.ym-root .ym-field-label { font-size: 12px; font-weight: 600; color: var(--ym-ink-2); }
.ym-root .ym-input, .ym-root .ym-select, .ym-root .ym-textarea {
  width: 100%; color: inherit; font: inherit; font-size: 13px;
  border-radius: 10px; border: 1px solid transparent; background: var(--ym-fill);
  transition: border-color 160ms ease, background 160ms ease, box-shadow 160ms ease;
  outline: none;
}
.ym-root .ym-input, .ym-root .ym-select { height: 34px; padding: 0 11px; }
.ym-root .ym-select { padding-right: 26px; }
.ym-root .ym-textarea {
  padding: 11px 13px; min-height: 320px; flex: 1 1 auto; resize: vertical;
  line-height: 1.65; font-size: 12.5px;
  font-family: ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "PingFang SC", monospace;
}
.ym-root .ym-input:focus, .ym-root .ym-select:focus, .ym-root .ym-textarea:focus {
  background: var(--ym-group); border-color: var(--ym-accent); box-shadow: 0 0 0 3px var(--ym-accent-weak);
}
.ym-root .ym-hint { font-size: 11.5px; line-height: 1.55; color: var(--ym-ink-4); }
.ym-root .ym-kv { display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; color: var(--ym-ink-3); }
.ym-root .ym-kv code {
  font-family: ui-monospace, "SF Mono", "Cascadia Mono", Consolas, monospace;
  font-size: 10.5px; overflow-wrap: anywhere;
}
.ym-root .ym-check { display: flex; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
.ym-root .ym-check input { width: 15px; height: 15px; accent-color: var(--ym-accent); }
.ym-root .ym-ok { font-size: 12px; color: #2e9e5b; }
.ym-root .ym-err { font-size: 12px; color: #d94a48; }
.ym-root .ym-empty {
  font-size: 12.5px; color: var(--ym-ink-4);
  padding: 18px 16px; border-radius: 14px; background: var(--ym-fill-2);
}
.ym-root .ym-more {
  align-self: flex-start; margin-top: 2px;
  appearance: none; border: 0; background: transparent; cursor: pointer;
  font-size: 12px; font-weight: 600; color: var(--ym-accent); padding: 6px 4px;
}
.ym-root .ym-foot { font-size: 11px; color: var(--ym-ink-4); }
`

    function attachStyle(doc) {
      const d = doc && doc.head ? doc : (typeof document !== 'undefined' ? document : null)
      if (!d || !d.head || !d.getElementById || d.getElementById(STYLE_ID)) return
      const el = d.createElement('style')
      el.id = STYLE_ID
      el.textContent = CSS_TEXT
      d.head.appendChild(el)
    }

    /** 容器统一拿这个：保证样式表已注入，再挂 .ym-root。 */
    function Root(props) {
      attachStyle(typeof document !== 'undefined' ? document : null)
      return h('div', Object.assign({ className: 'ym-root' }, props))
    }

    // ---------------------------------------------------------------------------
    // 小工具
    // ---------------------------------------------------------------------------
    async function getJSON(url) {
      const res = await fetch(url, { credentials: 'same-origin' })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }

    async function postJSON(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
      let data = null
      try { data = await res.json() } catch {}
      if (!res.ok) throw new Error((data && (data.error || data.message)) || ('HTTP ' + res.status))
      return data || {}
    }

    /** 文件大小用的是本地函数，面板底下要显示，别让它变成「未使用」。 */
    function bytesOf(n) {
      const v = Number(n) || 0
      if (v < 1024) return v + ' B'
      if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
      return (v / 1024 / 1024).toFixed(2) + ' MB'
    }

    const pad2 = (n) => String(n).padStart(2, '0')

    /**
     * 人类时间。旧版一律印 `2026-11-03 09:41`：14 个字符，在 11px 元信息行里
     * 把整行都吃掉，还逼着所有行等宽。现在今天/昨天/本年内只说时分，
     * 跨年了才写全；完整时间戳塞进 title。
     */
    function fmtTime(v) {
      if (!v) return ''
      const d = new Date(v)
      if (Number.isNaN(d.getTime())) return String(v).slice(0, 16)
      const now = new Date()
      const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes())
      const sameDay = (a, b) => a.getFullYear() === b.getFullYear()
        && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
      const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
      if (sameDay(d, now)) return '今天 ' + hm
      if (sameDay(d, yest)) return '昨天 ' + hm
      const md = (d.getMonth() + 1) + '月' + d.getDate() + '日'
      if (d.getFullYear() === now.getFullYear()) return md + ' ' + hm
      return d.getFullYear() + '年' + md
    }

    function fmtFull(v) {
      if (!v) return ''
      const d = new Date(v)
      if (Number.isNaN(d.getTime())) return String(v)
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
        + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    }

    // 来源字段被切成半截是最难看的：`fish:session:session-2ac4c5b0-a755-4a26-`
    // 既读不出是什么，又把整行撑满。这里还原成「来源 · 会话」两段，超长再压。
    const SOURCE_LABEL = {
      fish: 'fish', ling: '灵枢', soul: '人设卡', manual: '手记',
    }

    function sourceOf(raw) {
      const s = String(raw || '').trim()
      if (!s) return { kind: '未知来源', sub: '', full: '' }
      const parts = s.split(':')
      const kind = SOURCE_LABEL[parts[0]] || parts[0]
      const rest = parts.slice(1)
      // fish:session:session-xxxx.json / fish:file:xxx
      let sub = ''
      if (rest.length) {
        const tail = rest[rest.length - 1] || ''
        const m = /session-([0-9a-f]{8})/i.exec(tail)
        sub = m ? '会话 ' + m[1] : tail.replace(/\.json$/i, '').slice(0, 18)
      }
      return { kind, sub, full: s }
    }

    /** 重要度/强度 → 0~3 档，用来点三级小点，不用色块也不用数字徽章。 */
    function confLevel(v) {
      const n = Number(v)
      if (!Number.isFinite(n)) return 0
      if (n >= 0.8) return 3
      if (n >= 0.6) return 2
      if (n >= 0.35) return 1
      return 0
    }

    function ConfDots({ level }) {
      return h('span', { className: 'ym-conf', 'data-lv': String(level) },
        h('i', null), h('i', null), h('i', null))
    }

    function Dot() {
      return h('span', { className: 'ym-dot', 'aria-hidden': 'true' }, '·')
    }

    function Kpi({ label, value, note }) {
      return h('div', null,
        h('div', { className: 'ym-kpi-num' }, String(value)),
        h('div', { className: 'ym-kpi-label' }, label),
        note ? h('div', { className: 'ym-kpi-note' }, note) : null)
    }

    // ---------------------------------------------------------------------------
    // 记忆行
    // ---------------------------------------------------------------------------
    /**
     * 旧 MemoryRow 的病灶全在这一段：6 个徽章横排在最上面（分类 / 强度 / 重要度 /
     * 想起 N 次 / 匹配 0.83 / 来源）——每个都是 10px 描边胶囊，各自 flex-wrap，
     * 窄一点就折成两三行；下面的正文 13px、强度条 3px、时间又一行。
     * 五段式纵向堆叠 + 卡片 gap 4 + padding 10/12，单条轻松 100px+，一屏三四条。
     *
     * 现在是"卡片墙"：一条记忆一块方瓷片，只露正文前几行 + 分类和时间；
     * 点开走浮层（MemorySheet）看全部字段 —— 行内展开会把方块撑成长条，
     * 一行一变高，网格就歪了，所以详情必须离开流。
     */
    function MemoryRow({ item, onOpen, onRevive, busy }) {
      const cat = CAT_LABEL[item.category] || item.category || ''
      const isShort = item.tier === 'short'
      const imp = typeof item.importance === 'number' ? item.importance : null
      const text = String(item.text || '')
      const status = item.status && item.status !== 'active' ? String(item.status) : ''
      const tags = Array.isArray(item.tags) ? item.tags.filter(Boolean) : []
      const lv = confLevel(isShort ? item.strength : imp)
      const faded = item.faded === true || item.status === 'faded'
      // 版本号只在 v2 以上露出来。v1 是绝大多数，标出来只会变成噪声。
      const ver = Number(item.revision) > 1 ? Number(item.revision) : 0

      const open = () => { if (onOpen) onOpen(item) }

      return h('div', {
        className: 'ym-row' + (faded ? ' is-faded' : ''),
        'data-tier': isShort ? 'short' : 'long',
        'data-status': status || 'active',
        'data-faded': faded ? '1' : '0',
        role: 'button',
        tabIndex: 0,
        title: faded ? '沉底里的旧记忆 —— 点开看全文' : '看详情',
        onClick: open,
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() }
        },
      },
        h('div', { className: 'ym-txt' + (text.length > 64 ? '' : ' ym-txt-2') }, text),
        h('div', { className: 'ym-meta' },
          cat ? h('span', null, CAT_SHORT[item.category] || cat) : null,
          // v2 徽章紧挨着分类：它修饰的是「这条记忆」，不是「这次点击」
          ver ? h('span', { className: 'ym-flag is-ver', title: '改写过 ' + (ver - 1) + ' 次' }, 'v' + ver) : null,
          cat && item.createdAt ? h(Dot) : null,
          item.createdAt ? h('span', null, fmtTime(item.createdAt)) : null,
          lv > 0 ? h(ConfDots, { level: lv }) : null,
          tags.length ? h('span', { className: 'ym-tag-more' }, '+' + tags.length) : null,
          h('span', { className: 'ym-more' }, '›')),
        faded
          ? h('span', { className: 'ym-flag is-grave' }, '沉底')
          : null,
        // 「捞回来」只挂在沉底卡上。stopPropagation 是必须的：
        // 卡片整体是 role="button" 会打开浮层，不拦住的话点一下就弹窗 + 复活一起触发。
        faded && onRevive
          ? h('button', {
            type: 'button',
            className: 'ym-revive',
            disabled: busy,
            title: '捞回来：把这条改回长期记忆（重新开始计龄）',
            onClick: (e) => { e.stopPropagation(); onRevive(item) },
            onKeyDown: (e) => e.stopPropagation(),
          }, '捞回来')
          : null)
    }

    /**
     * 详情浮层。挂在列表之后、铺满视口 —— 宿主面板是滚动容器，
     * absolute 会被裁成半截，所以用 fixed。
     * 关：点蒙层、点 ×、按 Esc。挂载时锁一下 document 的 keydown，
     * 卸载还原，不用全局监听器数组那套。
     */
    /**
     * 成长轨迹。只在这条被改写过（revision > 1）时出现 —— v1 没有历史可讲。
     * 倒序：当前版本压在最上面，往下越旧越灰。旧正文是原话，不做摘要。
     */
    function RevisionTimeline({ item }) {
      const rev = Number(item.revision) > 1 ? Number(item.revision) : 0
      const list = Array.isArray(item.revisions) ? item.revisions : []
      if (!rev || !list.length) return null

      // revisions 里存的是「被替换掉的旧版」，时间正序；拼上当前版本后整体倒序。
      // 当前版本不重复正文 —— 浮层顶上已经整段显示过了，再抄一遍只是噪声。
      const rows = [{ version: rev, text: '', at: item.lastRevisedAt || item.updatedAt, note: '', cur: true }]
        .concat(list.slice().reverse().map((r) => ({
          version: Number(r.revision) || 0,
          text: String(r.text || ''),
          at: r.at,
          note: r.note ? String(r.note) : '',
          cur: false,
        })))

      return h('div', { className: 'ym-tl' },
        h('div', { className: 'ym-tl-head' },
          h('span', { className: 'ym-tl-t' }, '成长轨迹'),
          h('span', null, '这条改写过 ' + (rev - 1) + ' 次'),
          h('span', { className: 'ym-tl-n' }, 'v1 → v' + rev)),
        h('div', { className: 'ym-tl-list' },
          rows.map((r) => h('div', {
            key: r.version,
            className: 'ym-tl-row ' + (r.cur ? 'is-cur' : 'is-old'),
          },
            h('span', { className: 'ym-tl-v' }, 'v' + r.version),
            h('span', { className: 'ym-tl-rule' }),
            h('div', { className: 'ym-tl-body' },
              r.cur
                ? h('div', { className: 'ym-tl-txt is-cur-txt' }, '当前版本（看上方正文）')
                : h('div', { className: 'ym-tl-txt' }, r.text),
              h('div', { className: 'ym-tl-sub' },
                r.at ? h('span', null, fmtFull(r.at)) : null,
                r.note ? h('span', { className: 'ym-tl-note' }, r.note) : null))))))
    }

    function MemorySheet({ item, onClose }) {
      React.useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])

      if (!item) return null
      const cat = CAT_LABEL[item.category] || item.category || ''
      const isShort = item.tier === 'short'
      const imp = typeof item.importance === 'number' ? item.importance : null
      const st = typeof item.strength === 'number' ? item.strength : null
      const hits = Number(item.hits) || 0
      const score = typeof item.score === 'number' ? item.score : null
      const src = sourceOf(item.source)
      const status = item.status && item.status !== 'active' ? String(item.status) : ''
      const tags = Array.isArray(item.tags) ? item.tags.filter(Boolean) : []
      const factsKey = item.factsKey ? String(item.factsKey) : ''

      return h('div', {
        className: 'ym-sheet-mask',
        role: 'presentation',
        onClick: onClose,
      },
        h('div', {
          className: 'ym-sheet',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '记忆详情',
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { className: 'ym-sheet-top' },
            h('span', { className: 'ym-st' }, cat || '记忆'),
            h('span', { className: 'ym-sn' }, isShort ? '短期记忆' : '长期'),
            h('button', {
              type: 'button', className: 'ym-sheet-x', onClick: onClose,
              'aria-label': '关闭', title: '关闭（Esc）',
            }, '×')),
          h('div', { className: 'ym-sheet-body' },
            h('div', { className: 'ym-sheet-txt' }, String(item.text || '')),
            tags.length
              ? h('div', { className: 'ym-tags' },
                tags.map((t, i) => h('span', { key: i, className: 'ym-tag' }, t)))
              : null,
            h('div', { className: 'ym-detail' },
              status ? h('span', { className: 'ym-chip' }, '状态 ' + status) : null,
              h('span', { className: 'ym-chip' }, isShort ? '短期记忆' : '长期'),
              imp !== null ? h('span', { className: 'ym-chip' }, '重要度 ' + imp.toFixed(2)) : null,
              st !== null ? h('span', { className: 'ym-chip is-accent' }, '强度 ' + st.toFixed(2)) : null,
              score !== null ? h('span', { className: 'ym-chip is-accent' }, '匹配 ' + score.toFixed(3)) : null,
              h('span', { className: 'ym-chip' }, '想起 ' + hits + ' 次'),
              item.createdAt ? h('span', { className: 'ym-chip' }, fmtFull(item.createdAt)) : null,
              item.lastHitAt ? h('span', { className: 'ym-chip' }, '最近想起 ' + fmtFull(item.lastHitAt)) : null,
              item.consolidatedAt ? h('span', { className: 'ym-chip' }, '转正 ' + fmtFull(item.consolidatedAt)) : null,
              factsKey ? h('span', { className: 'ym-chip is-mono' }, '键 ' + factsKey) : null,
              src.kind ? h('span', { className: 'ym-chip' }, '来源 ' + src.kind + (src.sub ? ' · ' + src.sub : '')) : null,
              item.id ? h('span', { className: 'ym-chip is-mono' }, String(item.id)) : null,
              isShort && st !== null
                ? h('div', { className: 'ym-strength' },
                  h('i', { style: { width: (Math.max(0, Math.min(1, st)) * 100).toFixed(1) + '%' } }))
                : null),
            h(RevisionTimeline, { item }),
            src.full
              ? h('div', { className: 'ym-foot', style: { marginTop: 10 } }, src.full)
              : null)))
    }

    /**
     * 词云。数据来自 /dsh-memory-hub/tags（全量 active 记忆统计）。
     * 不做 canvas 布局：瓷片式按钮 + flex-wrap，字号按频次分三档。
     * 点一个词 = 把它填进搜索框（父组件负责真的搜），再点一次取消。
     */
    function WordCloud({ tags, active, onPick, total }) {
      const list = Array.isArray(tags) ? tags : []
      if (!list.length) return null
      const max = list.reduce((a, t) => Math.max(a, t.count || 0), 1)
      const tier = (n) => (n >= max * 0.55 ? 3 : (n >= max * 0.25 ? 2 : 1))
      return h('div', { className: 'ym-cloud' },
        h('div', { className: 'ym-cloud-head' },
          h('span', { className: 'ym-ct' }, '词云'),
          h('span', { className: 'ym-cn' }, '点一个词按标签筛'),
          typeof total === 'number' && total > 0 ? h('span', { className: 'ym-cn' }, total + ' 个标签') : null),
        h('div', { className: 'ym-cloud-body' },
          list.map((t) => h('button', {
            key: t.tag, type: 'button',
            className: 'ym-word' + (active === t.tag ? ' is-on' : ''),
            'data-n': String(tier(t.count || 0)),
            title: '出现 ' + (t.count || 0) + ' 次',
            onClick: () => onPick(active === t.tag ? '' : t.tag),
          }, t.tag, h('b', null, String(t.count || 0))))))
    }

    // ---------------------------------------------------------------------------
    // 分组
    // ---------------------------------------------------------------------------
    /**
     * 记忆区分段：短期记忆 / 长期 两个分段，点一下只看一段，避免两个长列表叠着滚。
     * 「全部」仍然是把两段按顺序拼起来，和旧版默认视图一致。
     */
    /**
     * 记忆区分段：短期记忆 / 长期 / 沉底，点一下只看一段，避免几个长列表叠着滚。
     * 「全部」仍然是把三段按顺序拼起来 —— 沉底排在最后，正常记忆先看见。
     *
     * 以前这里有两层截断（LIST_CAP=40，以及「全部」时按短期待挤出来的 longCap），
     * 结果长期记忆一过 40 条就被吞掉一大截，主视图根本看不出库里到底有多少。
     * 现在 MEMORY_CAP=0 表示不封顶，全部渲染；条数靠每段标题里的「N 条」交代。
     */
    function MemorySection({
      seg, setSeg, shortItems, longItems, graveItems = [], busy, q, onOpen, onRevive,
      reviving, tag,
    }) {
      const cap = MEMORY_CAP > 0 ? MEMORY_CAP : Infinity

      const segs = [
        ['all', '全部', shortItems.length + longItems.length],
        ['short', '短期记忆', shortItems.length],
        ['long', '长期', longItems.length],
        ['grave', '沉底', graveItems.length],
      ]

      const groupHead = (title, note, n, shown) => h('div', { className: 'ym-group-head' },
        h('span', { className: 'ym-gt' }, title),
        h('span', { className: 'ym-gn' }, note),
        h('span', { className: 'ym-gn' }, n + ' 条'),
        shown < n ? h('span', { className: 'ym-gc is-full' }, '已显示 ' + shown) : null)

      const block = (key, title, note, items, emptyText, faded) => {
        const shown = items.slice(0, cap)
        return h('div', { key },
          groupHead(title, note, items.length, shown.length),
          items.length === 0
            ? h('div', { className: 'ym-empty' },
              busy ? '读取中…' : (tag ? '没有带「' + tag + '」这个标签的记忆。' : (q ? '没有匹配的「' + q + '」。' : emptyText)))
            : h('div', { className: 'ym-list' },
              shown.map((it) => h(MemoryRow, {
                key: String(it.id || '') + (faded ? ':g' : ''),
                item: it,
                onOpen,
                onRevive: faded ? onRevive : null,
                busy: reviving === (it && it.id),
              })),
              items.length > shown.length
                ? h('div', { className: 'ym-foot' },
                  '还有 ' + (items.length - shown.length) + ' 条没显示 —— 搜关键词缩小范围。')
                : null))
      }

      // 「全部」只拼短期记忆 + 长期：沉底是沉底的旧记忆，混在在用记忆里会把
      // 真正还活着的那批挤散。要看就点「沉底」那个分段。
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18 } },
        h('div', { className: 'ym-tabs', style: { marginBottom: 0 } },
          segs.map(([k, label, n]) => h('button', {
            key: k, type: 'button',
            className: 'ym-tab' + (seg === k ? ' is-on' : ''),
            onClick: () => setSeg(k),
          }, label + ' ' + n))),
        (seg === 'all' || seg === 'short')
          ? block('short', '短期记忆', '会衰减，用得多就转正', shortItems,
            '近期没有新东西。')
          : null,
        (seg === 'all' || seg === 'long')
          ? block('long', '长期', '稀用但记得住；强度掉到底才会沉底', longItems,
            '还没有长期记忆。')
          : null,
        seg === 'grave'
          ? block('grave', '沉底', '强度沉底了，但都留着；需要时能捞回来',
            graveItems, '还没有记忆沉到底。', true)
          : null)
    }

    // ---------------------------------------------------------------------------
    // 自我认知
    // ---------------------------------------------------------------------------
    function SelfPanel() {
      const [info, setInfo] = React.useState(null)
      const [text, setText] = React.useState('')
      const [busy, setBusy] = React.useState(true)
      const [msg, setMsg] = React.useState('')
      const [err, setErr] = React.useState('')
      const [dirty, setDirty] = React.useState(false)

      const load = React.useCallback(async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const d = await getJSON('/dsh-memory-hub/self')
          setInfo(d)
          setText(String(d.text || ''))
          setDirty(false)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy(false) }
      }, [])

      React.useEffect(() => { load() }, [load])

      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await postJSON('/dsh-memory-hub/self', { text })
          setMsg(`已保存（${bytesOf(r.bytes)}）`)
          const d = await getJSON('/dsh-memory-hub/self')
          setInfo(d); setDirty(false)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy(false) }
      }

      const seed = async () => {
        const force = !!(info && info.exists && String(text || '').trim())
        if (force && !window.confirm('self.md 里已经有内容了，播种会把它整份替换掉（旧版会留着备份）。继续？')) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await postJSON('/dsh-memory-hub/self/seed', { force })
          if (!r.ok) throw new Error(r.error || '播种失败')
          setMsg(`已从旧人设卡播种进 self.md（${bytesOf(r.bytes)}）`)
          const d = await getJSON('/dsh-memory-hub/self')
          setInfo(d); setText(String(d.text || '')); setDirty(false)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy(false) }
      }

      const yieldNote = info && info.yielding === 'soul-md'
        ? '检测到 profile 里挂着另一张人设卡，云芨先让它——要云芨接管，先把那张卡停用。'
        : (info && info.mode === 'off'
          ? '自我认知现在是关着的，这一轮一句话都不会注进去。'
          : (info && info.wouldInject
            ? `这一轮会注进去约 ${bytesOf(info.wouldInject.bytes)}（来源 ${info.wouldInject.source}）。`
            : '这一轮不会注入（正文是空的）。'))

      return h('div', { className: 'ym-body' },
        info
          ? h('div', { className: 'ym-card' },
            h('div', { className: 'ym-row-inline' },
              h('span', { className: 'ym-card-title' }, '注入状态'),
              h('span', { className: 'ym-chip' }, '模式 ' + String(info.mode || 'off')),
              h('span', { className: 'ym-chip' }, '上限 ' + (info.maxChars || 0) + ' 字'),
              h('span', { className: 'ym-chip' }, info.bytes ? bytesOf(info.bytes) : '空'),
              info.updatedAt
                ? h('span', { className: 'ym-chip', title: fmtFull(info.updatedAt) }, '改于 ' + fmtTime(info.updatedAt))
                : null),
            h('div', { className: 'ym-hint' }, yieldNote),
            h('div', { className: 'ym-kv' },
              h('div', null, '人设卡文件 ', h('code', null, info.path || '—'))))
          : null,
        h('div', { className: 'ym-row-inline' },
          h('button', {
            type: 'button',
            className: 'ym-btn is-primary',
            onClick: save,
            disabled: busy || !dirty,
          }, busy ? '…' : (dirty ? '保存' : '已保存')),
          h('button', { type: 'button', className: 'ym-btn', onClick: load, disabled: busy }, '载入人设卡'),
          info && info.soul && info.soul.present
            ? h('button', { type: 'button', className: 'ym-btn', onClick: seed, disabled: busy }, '从旧人设卡播种') : null,
          dirty ? h('span', { className: 'ym-hint' }, '有改动还没保存') : null,
          msg ? h('span', { className: 'ym-ok' }, msg) : null,
          err ? h('span', { className: 'ym-err' }, err) : null),
        h('textarea', {
          className: 'ym-textarea',
          value: text,
          spellCheck: false,
          placeholder: busy ? '读取中…' : '这里是「我是谁」——人设、底色、说话方式。空着就等于没有自我认知。',
          onChange: (e) => { setText(e.target.value); setDirty(true) },
        }),
        h('div', { className: 'ym-hint' },
          '这里写的是「我是什么样的人」；发生过什么写进记忆，别往这儿堆。改之前会留一份 .bak 备份。'))
    }

    // ---------------------------------------------------------------------------
    // 记忆
    // ---------------------------------------------------------------------------
    function MemoryPanel() {
      const [state, setState] = React.useState(null)
      const [items, setItems] = React.useState([])
      // 沉底（status='faded'）单独一股数据：它不在 items 里，避免和「全部」混着算。
      const [grave, setGrave] = React.useState([])
      // 正在「捞回来」的那条 id，用来只禁用那一张卡的按钮。
      const [reviving, setReviving] = React.useState('')
      const [q, setQ] = React.useState('')
      const [seg, setSeg] = React.useState('all')
      const [busy, setBusy] = React.useState(true)
      const [err, setErr] = React.useState('')
      // 词云：tags 全量统计只要拉一次（除非巩固/删条后手动刷）；tag 是当前筛选。
      const [tags, setTags] = React.useState([])
      const [tag, setTag] = React.useState('')
      // 详情浮层当前看的那条；null = 关着。
      const [detail, setDetail] = React.useState(null)

      const load = React.useCallback(async (query, tagArg) => {
        setBusy(true); setErr('')
        try {
          // 三路分开取：短期记忆、长期、沉底各自有上限（后端已去掉 50 的硬帽子，
          // limit=0 = 不封顶）。
          // 以前只发一路 tier=all 再在前端 filter，短期层被长期层挤到 50 条后面 → 永远 0 条。
          // 沉底单开一路 scope=graveyard：它是 status=faded 的那一堆，不和在用记忆混。
          const qs = (query ? '&q=' + encodeURIComponent(query) : '')
            + (tagArg ? '&tag=' + encodeURIComponent(tagArg) : '')
          const [st, shortRes, longRes, graveRes, tagRes] = await Promise.all([
            getJSON('/dsh-memory-hub/state'),
            getJSON('/dsh-memory-hub/search?tier=short&limit=0' + qs),
            getJSON('/dsh-memory-hub/search?tier=long&limit=0' + qs),
            getJSON('/dsh-memory-hub/search?scope=graveyard&limit=0' + qs),
            getJSON('/dsh-memory-hub/tags?limit=60'),
          ])
          setState(st)
          setItems([
            ...(Array.isArray(shortRes.items) ? shortRes.items : []),
            ...(Array.isArray(longRes.items) ? longRes.items : []),
          ])
          setGrave(Array.isArray(graveRes.items) ? graveRes.items : [])
          if (Array.isArray(tagRes.tags)) setTags(tagRes.tags)
        } catch (e) {
          setErr(String(e && e.message ? e.message : e))
        } finally { setBusy(false) }
      }, [])

      React.useEffect(() => { load('', '') }, [load])

      const onSearch = (e) => { e.preventDefault(); load(q.trim(), tag) }
      const onClear = () => { setQ(''); setTag(''); load('', '') }
      // 点词：立刻搜，不用再点「搜」—— 词云就是个快捷入口。
      const onPickTag = (t) => { setTag(t); load(q.trim(), t) }
      /**
       * 「捞回来」：把沉底里的条目改回 active 并钉成 long。
       * 走的是已有的 POST /dsh-memory-hub/update，不另开接口。
       * 那边 status 一旦不是 faded 就会自己删掉 fadedAt / fadedTier，
       * 并且给 long 补一个 lastHitAt —— 等于重新起算年龄，不然下次 tidy
       * 它按老 createdAt 一算又立刻沉回去。
       */
      const onRevive = async (item) => {
        const id = item && item.id ? String(item.id) : ''
        if (!id) return
        setReviving(id)
        try {
          await postJSON('/dsh-memory-hub/update', { id, status: 'active', tier: 'long' })
          await load(q.trim(), tag)
        } catch (e) {
          setErr('捞回来失败：' + String(e && e.message ? e.message : e))
        } finally { setReviving('') }
      }
      const onTidy = async () => {
        setBusy(true); setErr('')
        try { await getJSON('/dsh-memory-hub/tidy'); await load(q.trim(), tag) }
        catch (e) { setErr(String(e && e.message ? e.message : e)); setBusy(false) }
      }

      // 「全部」以前是 store.memories.length —— 里面裹着 62 条 archived，
      // 而下面两个卡片（byTier）只数 active，三个数永远对不上（190 vs 128 vs 126+2）。
      // 用户看面板是要知道「我现在在用多少条」，所以这里也只数 active，归档另标一行。
      const archivedN = state && state.byStatus ? (state.byStatus.archived || 0) : 0
      const activeN = state
        ? (state.byTier ? (state.byTier.short || 0) + (state.byTier.long || 0) : state.total)
        : '—'
      const shortN = state && state.byTier ? (state.byTier.short || 0) : '—'
      const longN = state && state.byTier ? (state.byTier.long || 0) : '—'
      const health = state && typeof state.shortHealth === 'number' ? state.shortHealth.toFixed(2) : '—'
      const healthNum = state && typeof state.shortHealth === 'number' ? state.shortHealth : null

      const shortItems = items.filter((it) => it.tier === 'short')
      const longItems = items.filter((it) => it.tier !== 'short')
      // 沉底的数量优先用 /state 的 graveyardCount（那是全库口径），
      // 列表本身可能是被搜索词筛过的子集，两个数不该互相打架。
      const graveN = state && typeof state.graveyardCount === 'number'
        ? state.graveyardCount
        : grave.length

      return h('div', { className: 'ym-body' },
        h('div', { className: 'ym-kpis' },
          h(Kpi, { label: '全部（在用）', value: activeN, note: archivedN ? `另有 ${archivedN} 条归档` : '' }),
          h(Kpi, { label: '短期记忆（近期）', value: shortN }),
          h(Kpi, { label: '长期记忆', value: longN }),
          h(Kpi, {
            label: '短期平均强度',
            value: health,
            note: healthNum === null ? '' : (healthNum >= 0.6 ? '健康' : (healthNum >= 0.35 ? '偏弱' : '在退')),
          }),
          // 沉底：长期记忆也会衰减，沉到底的进这里存着，检索时能捞回来。
          h(Kpi, {
            label: '沉底',
            value: graveN,
            note: graveN ? '都还留着，可捞回' : '空的',
          })),
        h('form', { className: 'ym-toolbar', onSubmit: onSearch },
          h('input', {
            className: 'ym-search',
            value: q,
            placeholder: '搜记忆…（留空看最近的）',
            'aria-label': '搜索记忆',
            onChange: (e) => setQ(e.target.value),
          }),
          h('button', { type: 'submit', className: 'ym-btn', disabled: busy }, busy ? '查…' : '搜'),
          q || tag ? h('button', { type: 'button', className: 'ym-btn', onClick: onClear }, '清空') : null,
          h('button', { type: 'button', className: 'ym-btn', onClick: onTidy, disabled: busy }, '巩固一次')),
        tag
          ? h('div', { className: 'ym-tabs', style: { marginTop: -6 } },
            h('button', { type: 'button', className: 'ym-tab is-on', onClick: () => onPickTag('') },
              '标签：' + tag + '  ×'))
          : null,
        h(WordCloud, { tags, active: tag, onPick: onPickTag, total: tags.length }),
        err ? h('div', { className: 'ym-err' }, err) : null,
        h(MemorySection, {
          seg, setSeg, shortItems, longItems, graveItems: grave, busy, q, tag,
          onOpen: setDetail, onRevive, reviving,
        }),
        detail ? h(MemorySheet, { item: detail, onClose: () => setDetail(null) }) : null,
        state && state.storePath
          ? h('div', { className: 'ym-foot' }, '库文件：' + state.storePath)
          : null)
    }

    // ---------------------------------------------------------------------------
    // 分类栏目（喜好 / 经验）
    // ---------------------------------------------------------------------------
    /**
     * 和「记忆」页签共用同一套卡片与浮层，只是取数多带一个 &category=。
     * 为什么要单独成栏而不是塞进记忆页签：
     *   event 那类「今天干了什么」有上百条，会把「用户喜欢什么、学到过什么」
     *   压到第 51 条以后 —— 页面上一屏根本看不见，等于没记。
     */
    // ---------------------------------------------------------------------------
    // 待确认（画像沉淀）
    // 规则挖出来的候选不直接进画像，先在这里让人过一眼：收下才转正，略过就记进
    // 账本、以后不再冒出来。每收下/略过一条都重拉一次，队列是服务端的真相。
    // ---------------------------------------------------------------------------
    function RefractPending({ category }) {
      const [list, setList] = React.useState([])
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [on, setOn] = React.useState(true)

      const load = React.useCallback(async () => {
        try {
          const d = await getJSON('/dsh-memory-hub/refract')
          setOn(!d.settings || d.settings.refractOn !== false)
          const all = Array.isArray(d.candidates) ? d.candidates : []
          setList(all.filter((c) => c.suggestCategory === category))
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
      }, [category])

      React.useEffect(() => { load() }, [load])

      const act = async (action, body, okText) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await postJSON('/dsh-memory-hub/refract', body)
          if (r && r.ok === false) throw new Error(r.error || '操作失败')
          setMsg(okText(r))
          await load()
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy(false) }
      }

      // 只有开关关着才整块收起。开关开着、队列空时仍然要显示这一块 ——
      // 否则「重挖一遍」这个入口跟着一起消失，队列空就把自己锁死了。
      if (!on) return null

      return h('div', { className: 'ym-card', style: { marginTop: 14 } },
        h('div', { className: 'ym-group-head' },
          h('span', { className: 'ym-gt' }, '待确认'),
          h('span', { className: 'ym-gn' }, list.length + ' 条候选'),
          h('button', {
            className: 'ym-btn', type: 'button', disabled: busy,
            style: { marginLeft: 'auto' },
            onClick: () => act('mine', { action: 'mine' },
              (r) => '重挖了一遍，' + (r.mined || 0) + ' 条候选'),
          }, busy ? '处理中…' : '重挖一遍')),
        h('div', { className: 'ym-hint', style: { margin: '6px 0 4px' } },
          '规则从记忆里挑出来的句子（是打分不是模型归纳）。归进来＝把那一条改归到画像两栏，正文不变、不会多出一条。'),
        err ? h('div', { className: 'ym-err' }, err) : null,
        msg ? h('div', { className: 'ym-hint', style: { marginBottom: 6 } }, msg) : null,
        list.length === 0
          ? h('div', { className: 'ym-empty' }, '没有待确认的候选')
          : h('div', { className: 'ym-list' }, list.map((c) => h('div', {
            key: c.id, className: 'ym-row',
          },
            h('div', { className: 'ym-txt' }, c.text),
            h('div', { className: 'ym-meta' },
              h('span', { className: 'ym-chip is-accent' }, '分 ' + Number(c.score || 0).toFixed(2)),
              h('span', { className: 'ym-chip' }, CAT_LABEL[c.suggestCategory] || c.suggestCategory)),
            c.reason ? h('div', { className: 'ym-hint', style: { marginTop: 2 } }, c.reason) : null,
            h('div', { className: 'ym-row-inline', style: { marginTop: 8 } },
              h('button', {
                className: 'ym-btn is-primary', type: 'button', disabled: busy,
                onClick: () => act('absorb', { action: 'absorb', ids: [c.id], category },
                  (r) => (r.recategorized ? '归进来了，已算作画像' : '这条没收成（' + (r.missing ? '来源记忆不在了' : '已处理过或已在画像里') + '）')),
              }, '归进来'),
              h('button', {
                className: 'ym-btn', type: 'button', disabled: busy,
                onClick: () => act('drop', { action: 'drop', ids: [c.id] },
                  (r) => '略过 ' + (r.dropped || 1) + ' 条'),
              }, '略过'))))))
    }

    function CategoryPanel({ category, emptyText, note }) {
      const [items, setItems] = React.useState([])
      const [busy, setBusy] = React.useState(true)
      const [err, setErr] = React.useState('')
      const [detail, setDetail] = React.useState(null)

      const load = React.useCallback(async () => {
        setBusy(true); setErr('')
        try {
          // 两路取：分类栏目要同时看到短期记忆和长期。
          // 只发一路 tier=all 的话，短期层会被长期层挤到 limit 后面。
          const base = '&category=' + encodeURIComponent(category) + '&limit=0'
          const [shortRes, longRes] = await Promise.all([
            getJSON('/dsh-memory-hub/search?tier=short' + base),
            getJSON('/dsh-memory-hub/search?tier=long' + base),
          ])
          const merge = [
            ...(Array.isArray(shortRes.items) ? shortRes.items : []),
            ...(Array.isArray(longRes.items) ? longRes.items : []),
          ]
          setItems(merge)
        } catch (e) {
          setErr(String(e && e.message ? e.message : e))
        } finally { setBusy(false) }
      }, [category])

      React.useEffect(() => { load() }, [load])

      const shortItems = items.filter((it) => it.tier === 'short')
      const longItems = items.filter((it) => it.tier !== 'short')

      return h('div', { className: 'ym-body' },
        h('div', { className: 'ym-kpis' },
          h(Kpi, { label: '共记下', value: busy ? '—' : String(items.length), note: note || '' }),
          h(Kpi, { label: '短期记忆（近期）', value: busy ? '—' : String(shortItems.length) }),
          h(Kpi, { label: '长期记忆', value: busy ? '—' : String(longItems.length) })),
        err ? h('div', { className: 'ym-err' }, err) : null,
        h('div', { className: 'ym-group-head' },
          h('span', { className: 'ym-gt' }, CAT_LABEL[category] || category),
          h('span', { className: 'ym-gn' }, items.length + ' 条')),
        items.length === 0
          ? h('div', { className: 'ym-empty' }, busy ? '读取中…' : emptyText)
          : h('div', { className: 'ym-list' },
            items.map((it) => h(MemoryRow, {
              key: String(it.id || ''),
              item: it,
              onOpen: setDetail,
            }))),
        h(RefractPending, { category }),
        detail ? h(MemorySheet, { item: detail, onClose: () => setDetail(null) }) : null)
    }

    // ---------------------------------------------------------------------------
    // 对话（raw 原话）
    // 采集链路一直在往 HUB_DIR/raw/YYYY-MM-DD.jsonl 写，但只有蒸馏能用、人看不见：
    // 想知道「今天到底聊了什么」「蒸馏凭什么挑中那句」，都得去翻 jsonl。
    // 所以单开一条 /dialogue 和这个页签。⚠ raw 是临时原料，按 rawKeepDays 会被
    // cleanup 删掉——这里是「回看」，不是归档。
    // ---------------------------------------------------------------------------
    const ROLE_LABEL = { user: '用户', assistant: 'AI' }

    /** 一条原话。长文本默认折起来：一轮里AI的答复经常上千字，全摊开没法看。 */
    function DialogueRow({ item, open, onToggle }) {
      const role = String(item.role || '')
      const text = String(item.text || '')
      const d = new Date(Number(item.ts) || 0)
      const hhmm = Number.isNaN(d.getTime())
        ? ''
        : pad2(d.getHours()) + ':' + pad2(d.getMinutes())
      const long = text.length > 160
      const shown = open || !long ? text : text.slice(0, 160)
      const sid = String(item.sid || '')
      // 会话 id 太长，掐头去尾留中段够认人（同一天的会话经常不止一个）。
      const sidShort = sid ? sid.replace(/^session-/, '').slice(0, 8) : ''

      // 用 ym-flow（长条流水）而不是 ym-list > ym-row：对话要能一眼顺读，
      // 排成方形卡片网格反而更难扫。（方形化规则只命中 .ym-list > .ym-row，这里不中。）
      return h('div', {
        className: 'ym-row ym-flow' + (open ? ' is-open' : ''),
        role: 'button',
        tabIndex: 0,
        'aria-expanded': open ? 'true' : 'false',
        onClick: onToggle,
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() }
        },
      },
        h('div', { className: 'ym-flow-top' },
          h('span', { className: 'ym-chip' + (role === 'user' ? ' is-accent' : '') },
            ROLE_LABEL[role] || role || '？'),
          h('span', { className: 'ym-date' }, hhmm),
          sidShort ? h('span', { className: 'ym-chip is-mono', title: sid }, sidShort) : null,
          h('span', { className: 'ym-flow-info' },
            text.length + ' 字', long ? (open ? ' · 收起' : ' · 点开') : '')),
        h('div', { className: 'ym-txt' + (open ? ' is-open' : '') }, shown + (long && !open ? '…' : '')))
    }

    function DialoguePanel() {
      const [data, setData] = React.useState(null)
      // day 三态：'' = 后端给的默认（今天，今天没料退回最近一天）；'all' = 所有天；'YYYY-MM-DD' = 指定天
      const [day, setDay] = React.useState('')
      const [role, setRole] = React.useState('all')
      const [q, setQ] = React.useState('')
      const [open, setOpen] = React.useState({})
      const [busy, setBusy] = React.useState(true)
      const [err, setErr] = React.useState('')

      const load = React.useCallback(async (dayArg, roleArg, qArg) => {
        setBusy(true); setErr('')
        try {
          const qs = '?day=' + encodeURIComponent(dayArg || '')
            + '&role=' + encodeURIComponent(roleArg || 'all')
            + (qArg ? '&q=' + encodeURIComponent(qArg) : '')
          const d = await getJSON('/dsh-memory-hub/dialogue' + qs)
          setData(d)
        } catch (e) {
          setErr(String(e && e.message ? e.message : e))
        } finally { setBusy(false) }
      }, [])

      React.useEffect(() => { load('', 'all', '') }, [load])

      const onSearch = (e) => { e.preventDefault(); load(day, role, q.trim()) }
      const onDay = (v) => { setDay(v); load(v, role, q.trim()) }
      const onRole = (v) => { setRole(v); load(day, v, q.trim()) }
      const toggle = (k) => setOpen((prev) => ({ ...prev, [k]: !prev[k] }))

      const items = data && Array.isArray(data.items) ? data.items : []
      const days = data && Array.isArray(data.days) ? data.days : []
      const counts = (data && data.counts) || {}
      // 搜索是跨天筛的子集，这时候再按天切卡片会让人以为「今天没聊过」，所以一直平铺。
      const byDay = new Map()
      for (const it of items) {
        if (!byDay.has(it.day)) byDay.set(it.day, [])
        byDay.get(it.day).push(it)
      }
      const dayKeys = [...byDay.keys()].sort().reverse()
      // ⚠ 不能写 `data.keepDays ? ... : 3`：0 是合法值（缓存池＝炼完就删），会被翻成 3，
      //   界面就会撒谎说「保留 3 天」，其实第二天就没了。
      const keepRaw = data ? Number(data.keepDays) : NaN
      const keepDays = Number.isFinite(keepRaw) && keepRaw >= 0 ? keepRaw : 3
      const truncated = !!(data && data.truncated)

      return h('div', { className: 'ym-body' },
        h('div', { className: 'ym-card' },
          h('div', { className: 'ym-card-title' }, '对话原话'),
          h('div', { className: 'ym-hint' },
            '这里是采集链路落盘的逐条原话（raw/*.jsonl），用来回看和核对蒸馏挑了什么。'
            + (keepDays === 0
              ? ' 现在设的是「缓存池」模式：当天原话蒸馏完就删，所以这里基本只剩还没炼过的。'
              : ' 它只保留最近 ' + keepDays + ' 天，过期的会被清理删掉——不是长期档案。'))),

        // 按天切换
        days.length
          ? h('div', { className: 'ym-tabs', role: 'tablist' },
            // 「全部」放前面：用户口味是先扫一眼总量，再挑天。
            h('button', {
              key: 'all', type: 'button', role: 'tab',
              'aria-selected': day === 'all' ? 'true' : 'false',
              className: 'ym-tab' + (day === 'all' ? ' is-on' : ''),
              onClick: () => onDay('all'),
            }, '全部'),
            days.map((d) => h('button', {
              key: d.day, type: 'button', role: 'tab',
              'aria-selected': day === (day === '' ? data?.day : day) && d.day === data?.day ? 'true' : 'false',
              className: 'ym-tab' + (d.day === data?.day && day !== 'all' ? ' is-on' : ''),
              title: (d.distilled ? '已蒸馏' : '还没蒸馏') + ' · ' + d.lines + ' 行',
              onClick: () => onDay(d.day),
            }, d.day.slice(5) + (d.distilled ? '' : ' ·未炼'))))
          : null,

        h('form', { className: 'ym-toolbar', onSubmit: onSearch },
          h('input', {
            className: 'ym-search',
            value: q,
            placeholder: '搜原话…（留空看全部）',
            'aria-label': '搜索原话',
            onChange: (e) => setQ(e.target.value),
          }),
          h('button', { type: 'submit', className: 'ym-btn', disabled: busy }, busy ? '查…' : '搜'),
          q || role !== 'all' ? h('button', {
            type: 'button', className: 'ym-btn',
            onClick: () => { setQ(''); setRole('all'); load(day, 'all', '') },
          }, '清空') : null,
          // 谁说的：默认两边都看，想单看一边点一下。
          h('button', {
            type: 'button', className: 'ym-btn' + (role === 'user' ? ' is-primary' : ''),
            onClick: () => onRole(role === 'user' ? 'all' : 'user'),
          }, '只看用户'),
          h('button', {
            type: 'button', className: 'ym-btn' + (role === 'assistant' ? ' is-primary' : ''),
            onClick: () => onRole(role === 'assistant' ? 'all' : 'assistant'),
          }, '只看AI')),

        err ? h('div', { className: 'ym-err' }, err) : null,

        h('div', { className: 'ym-hint' },
          items.length
            ? `这一屏 ${items.length} 条（用户 ${counts.user || 0} · AI ${counts.assistant || 0}）`
              + (truncated ? ' · 已经到上限，只显示最近的' : '')
            : (busy ? '读取中…' : '')),

        items.length === 0
          ? h('div', { className: 'ym-empty' },
            busy ? '读取中…'
              : (q
                ? '没有匹配的原话。'
                : '这几天还没有采集到原话 —— 看一眼设置里的「采集原话」是不是关着。'))
          : dayKeys.map((d) => h('div', { key: d, style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { className: 'ym-group-head' },
              h('span', { className: 'ym-gt' }, d === data?.today ? d + '（今天）' : d),
              h('span', { className: 'ym-gn' }, byDay.get(d).length + ' 条')),
            // 容器必须挂 ym-flow-list 而不是 ym-list：方形化规则是 `.ym-list > .ym-row`
            // 且带 aspect-ratio 1/1，套上来对话会被压成方块。对话沿用这套长条流水样式。
            h('div', { className: 'ym-flow-list' },
              byDay.get(d).map((it, i) => {
                const key = it.day + '|' + it.ts + '|' + i
                return h(DialogueRow, {
                  key, item: it, open: !!open[key], onToggle: () => toggle(key),
                })
              }))))
      )
    }


    // ---------------------------------------------------------------------------
    // 设置
    // ---------------------------------------------------------------------------
    const NUM_FIELDS = [
      ['digestMaxChars', '摘要上限（字）', 'digest 模式塞多长的摘要'],
      ['autoMaxItems', '按轮检索条数', '一轮最多塞几条'],
      ['autoMaxChars', '按轮检索上限（字）', '一轮记忆最多占多少字'],
      ['selfMaxChars', '自我认知上限（字）', 'full 模式截到多长'],
      ['tidyIntervalMin', '自动巩固间隔（分钟）', '多久整理一次短期层'],
      ['shortMaxItems', '短期记忆上限', '短期层最多留几条'],
      ['rawKeepDays', '原话保留（天）', '炼过的原始记录留几天；填 0 = 缓存池（炼完就删）'],
      ['distillKeepDays', '蒸馏摘要保留（天）', '日记式摘要留多久'],
      ['refractMinScore', '候选分数线', '低于这个分的候选不提'],
      ['refractMaxItems', '候选上限', '一次最多留几条'],
    ]

    const BOOL_FIELDS = [
      ['collectRaw', '采集原话', '每轮对话原样落盘，供事后蒸馏'],
      ['autoDistill', '自动蒸馏', '定时把没炼过的天压成摘要'],
      ['refractOn', '画像沉淀', '规则挖喜好/经验候选（只进待确认区）'],
      ['refractAutoAbsorb', '自动转正', '危险：不确认直接写进画像'],
    ]

    function SettingsPanel() {
      const [s, setS] = React.useState(null)
      const [busy, setBusy] = React.useState(true)
      const [msg, setMsg] = React.useState('')
      const [err, setErr] = React.useState('')

      const load = React.useCallback(async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const d = await getJSON('/dsh-memory-hub/settings')
          setS(d.settings || {})
          setPromptDefault(String(d.distillPromptDefault || ''))
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy(false) }
      }, [])

      React.useEffect(() => { load() }, [load])

      const set = (k, v) => setS((prev) => ({ ...(prev || {}), [k]: v }))

      // 「测一下」：不保存也能试——打当前激活端点（llmActiveProfile），让用户当场看见通不通、多快
      const testLlm = async (cur) => {
        setLlmTesting(true)
        setLlmTestMsg('测着…')
        try {
          const pool = Array.isArray(cur?.llmProfiles) ? cur.llmProfiles : []
          const ep = pool.find((p) => p && p.id === cur?.llmActiveProfile) || pool[0] || null
          const d = await postJSON('/dsh-memory-hub/llm/test', {
            url: ep?.url,
            model: ep?.model,
            key: ep?.key,
            noThink: ep ? ep.noThink !== false : cur?.llmNoThink !== false,
            prompt: cur?.distillPrompt,
          })
          setLlmTestMsg(d.ok
            ? `通了，${d.ms}ms · 回：${d.reply || '(空)'}`
            : `不通：${d.error || '未知错误'}${d.ms ? `（${d.ms}ms）` : ''}`)
        } catch (e) { setLlmTestMsg(`请求失败：${String(e && e.message ? e.message : e)}`) }
        finally { setLlmTesting(false) }
      }

      // ---- 端点池／连通测试的状态（独立于设置保存，改动即时落 settings）----
      // ⚠ hooks 必须在下面的 `if (!s) return …` 之前，否则加载态→有值态 hooks 数量变化会崩面板。
      const [llmTestMsg, setLlmTestMsg] = React.useState('')
      const [llmTesting, setLlmTesting] = React.useState(false)
      const [promptOpen, setPromptOpen] = React.useState(false)      // 提炼提示词：日常折叠
      const [promptDefault, setPromptDefault] = React.useState('')   // 内置默认提示词（settings 路由回传，用于留空预览）
      const [poolModels, setPoolModels] = React.useState({})   // { [端点id]: [模型名] }，按端点各拉各的
      const [poolFetching, setPoolFetching] = React.useState('') // 正在拉清单的端点 id
      const [poolErr, setPoolErr] = React.useState('')

      // ---- 模型端点池（llmProfiles + llmActiveProfile）：一套端点一条，激活哪条就用哪条 ----
      const poolOf = (cur) => (Array.isArray(cur?.llmProfiles) ? cur.llmProfiles.filter((p) => p && p.id) : [])
      const setPool = (i, k, v) => setS((prev) => {
        const pool = poolOf(prev).map((p, idx) => (idx === i ? { ...p, [k]: v } : p))
        const next = { ...(prev || {}), llmProfiles: pool }
        if (!String(next.llmActiveProfile || '').trim()) next.llmActiveProfile = pool[0]?.id || ''
        return next
      })
      const addPool = () => setS((prev) => {
        const pool = poolOf(prev)
        const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
        const next = { ...(prev || {}), llmProfiles: [...pool, { id, name: `端点 ${pool.length + 1}`, url: '', model: '', key: '', noThink: true }] }
        if (!String(next.llmActiveProfile || '').trim()) next.llmActiveProfile = id
        return next
      })
      const delPool = (i) => setS((prev) => {
        const pool = poolOf(prev).filter((_, idx) => idx !== i)
        const next = { ...(prev || {}), llmProfiles: pool }
        if (!pool.some((p) => p.id === next.llmActiveProfile)) next.llmActiveProfile = pool[0]?.id || ''
        return next
      })
      const activatePool = (i) => setS((prev) => ({ ...(prev || {}), llmActiveProfile: poolOf(prev)[i]?.id || '' }))
      // 按这一条自己的地址拉模型清单（不保存也能拉；点按钮才发请求，面板一开不狂打接口）
      const fetchPoolModels = async (i) => {
        const ep = poolOf(s)[i]
        if (!ep) return
        setPoolFetching(ep.id); setPoolErr('')
        try {
          const d = await getJSON(`/dsh-memory-hub/llm-models?url=${encodeURIComponent(ep.url || '')}&key=${encodeURIComponent(ep.key || '')}`)
          const list = Array.isArray(d.models) ? d.models : []
          setPoolModels((prev) => ({ ...prev, [ep.id]: list }))
          if (!list.length) setPoolErr(`${ep.name || ep.id}：${d.error || '没拉到模型'}`)
        } catch (e) { setPoolErr(String(e && e.message ? e.message : e)) }
        finally { setPoolFetching('') }
      }

      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await postJSON('/dsh-memory-hub/settings', { settings: s })
          setS(r.settings || s)
          setMsg(`已保存（改了 ${r.changed || 0} 项）`)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy(false) }
      }

      if (!s) {
        return h('div', { className: 'ym-body' },
          err ? h('div', { className: 'ym-err' }, err) : h('div', { className: 'ym-empty' }, '读取中…'))
      }

      const modeHint = (INJECT_MODE.find((m) => m[0] === s.injectMode) || [])[2] || ''
      const selfHint = (SELF_MODE.find((m) => m[0] === s.selfMode) || [])[2] || ''

      return h('div', { className: 'ym-body' },
        h('div', { className: 'ym-card' },
          h('div', { className: 'ym-card-title' }, '记忆注入'),
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-hint' }, '往提示里塞记忆的方式'),
            h('select', {
              className: 'ym-select', value: String(s.injectMode || 'off'),
              onChange: (e) => set('injectMode', e.target.value),
            }, INJECT_MODE.map(([v, label]) => h('option', { key: v, value: v }, label)))),
          h('div', { className: 'ym-hint' }, modeHint)),
        h('div', { className: 'ym-card' },
          h('div', { className: 'ym-card-title' }, '自我认知'),
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-hint' }, 'self.md 怎么进去'),
            h('select', {
              className: 'ym-select', value: String(s.selfMode || 'off'),
              onChange: (e) => set('selfMode', e.target.value),
            }, SELF_MODE.map(([v, label]) => h('option', { key: v, value: v }, label)))),
          h('div', { className: 'ym-hint' }, selfHint)),
        h('div', { className: 'ym-card' },
          h('div', { className: 'ym-card-title' }, '数字'),
          h('div', { className: 'ym-fields' },
            NUM_FIELDS.map(([k, label, hint]) => h('div', { key: k, className: 'ym-field' },
              h('span', { className: 'ym-field-label' }, label),
              h('input', {
                className: 'ym-input', type: 'number', min: 0, step: 1,
                value: s[k] === undefined || s[k] === null ? '' : String(s[k]),
                onChange: (e) => set(k, e.target.value === '' ? 0 : Number(e.target.value)),
              }),
              h('span', { className: 'ym-hint' }, hint))))),
        h('div', { className: 'ym-card' },
          h('div', { className: 'ym-card-title' }, '采集与蒸馏'),
          h('div', { className: 'ym-fields' },
            BOOL_FIELDS.map(([k, label, hint]) => h('label', { key: k, className: 'ym-field' },
              h('span', { className: 'ym-check' },
                h('input', {
                  type: 'checkbox',
                  checked: s[k] !== false,
                  onChange: (e) => set(k, e.target.checked),
                }),
                label),
              h('span', { className: 'ym-hint' }, hint))))),
        h('div', { className: 'ym-card' },
          h('div', { className: 'ym-card-title' }, '成稿（提炼入册）'),
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-field-label' }, '成稿模式'),
            h('select', {
              className: 'ym-select', value: s.distillMode === 'api' ? 'api' : 'local',
              onChange: (e) => {
                const v = e.target.value
                set('distillMode', v)
                // 切模式跟着给注入预算预设（和宿主路由同一口径）；之后仍可手改
                set('autoMaxItems', v === 'api' ? 6 : 10)
                set('autoMaxChars', v === 'api' ? 900 : 2000)
              },
            },
              h('option', { value: 'local' }, '本地（每轮结束成稿一批）'),
              h('option', { value: 'api' }, '网络 API（攒够轮数成稿一批）')),
            h('span', { className: 'ym-hint' }, '规则粗筛 → 模型成稿 → quote 校验后才入册；同 topic 走修订链，不并排入库。')),
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-field-label' }, 'local 成稿轮数'),
            h('input', {
              className: 'ym-input', type: 'number', min: 1, step: 1, style: { maxWidth: '6em' },
              value: s.distillRoundsLocal === undefined || s.distillRoundsLocal === null ? '1' : String(s.distillRoundsLocal),
              onChange: (e) => set('distillRoundsLocal', Number(e.target.value) || 1),
            }),
            h('span', { className: 'ym-hint' }, '每这么多个采集轮异步成稿一批（默认 1＝每轮结束都成稿）')),
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-field-label' }, 'API 成稿轮数'),
            h('input', {
              className: 'ym-input', type: 'number', min: 1, step: 1, style: { maxWidth: '6em' },
              value: s.distillRoundsApi === undefined || s.distillRoundsApi === null ? '10' : String(s.distillRoundsApi),
              onChange: (e) => set('distillRoundsApi', Number(e.target.value) || 10),
            }),
            h('span', { className: 'ym-hint' }, 'api 档：攒满这么多新采集轮才开一批（默认 10）')),
          // ---- 提炼提示词：日常折叠；留空回默认，并预览默认内容 ----
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-field-label' }, '提炼提示词'),
            h('button', { type: 'button', className: 'ym-btn', onClick: () => setPromptOpen(!promptOpen) },
              promptOpen ? '收起' : '展开'),
            promptOpen
              ? h('textarea', {
                  className: 'ym-input', rows: 8,
                  style: { minHeight: '9em', fontFamily: 'inherit' },
                  placeholder: '留空＝用内置默认提炼指令（格式契约段永远由代码追加，改不掉）',
                  value: String(s.distillPrompt || ''),
                  onChange: (e) => set('distillPrompt', e.target.value),
                })
              : h('span', { className: 'ym-hint' },
                  String(s.distillPrompt || '').trim()
                    ? `已有自定义提示词（${String(s.distillPrompt).length} 字），点「展开」编辑`
                    : `留空＝内置默认：${String(promptDefault || '').slice(0, 80)}…`),
            h('span', { className: 'ym-hint' }, '自定义只替换「提炼指令」段；成稿格式契约（type/tags/statement/cause/consequence/topic/quote）由代码固定')),
          // ---- 模型端点池：成稿与连通测试共用，激活哪条就用哪条 ----
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-field-label' }, '模型端点'),
            h('button', { type: 'button', className: 'ym-btn', onClick: () => addPool() }, '＋ 加一套'),
            h('span', { className: 'ym-hint' }, '本地 ollama、云端 API 都算一套；切机/断电就点「用这套」换过去。地址 OPENAI 兼容：可填 base、base/v1 或完整 …/chat/completions')),
          ...poolOf(s).map((ep, i) => {
            const isActive = ep.id === s.llmActiveProfile || (!String(s.llmActiveProfile || '').trim() && i === 0)
            const models = poolModels[ep.id] || []
            return h('div', {
              key: ep.id || i,
              className: 'ym-field',
              style: {
                border: `1px solid ${isActive ? 'var(--ym-accent)' : 'var(--ym-pill)'}`,
                borderRadius: 10, padding: '10px 12px', gap: 8, marginTop: 8,
                background: isActive ? 'var(--ym-accent-weak)' : 'transparent',
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('input', {
                  className: 'ym-input', type: 'text', style: { maxWidth: '9em' },
                  value: String(ep.name || ''), placeholder: '名称',
                  onChange: (e) => setPool(i, 'name', e.target.value),
                }),
                isActive
                  ? h('span', { className: 'ym-ok' }, '在用')
                  : h('button', { type: 'button', className: 'ym-btn is-primary', onClick: () => activatePool(i) }, '用这套'),
                h('button', { type: 'button', className: 'ym-btn', disabled: poolFetching === ep.id, onClick: () => fetchPoolModels(i) },
                  poolFetching === ep.id ? '拉着…' : '拉模型'),
                h('button', { type: 'button', className: 'ym-btn', onClick: () => delPool(i) }, '删掉')),
              h('input', {
                className: 'ym-input', type: 'text', placeholder: 'http://127.0.0.1:11434 或 https://…/v1',
                value: String(ep.url || ''), onChange: (e) => setPool(i, 'url', e.target.value),
              }),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                models.length
                  ? h('select', {
                      className: 'ym-select', style: { minWidth: '16em' },
                      value: models.includes(String(ep.model || '')) ? String(ep.model) : '',
                      onChange: (e) => setPool(i, 'model', e.target.value),
                    },
                      h('option', { value: '' }, '（从清单选）'),
                      models.map((m) => h('option', { key: m, value: m }, m)))
                  : null,
                h('input', {
                  className: 'ym-input', type: 'text', style: { maxWidth: '14em' },
                  placeholder: models.length ? '或手填模型名' : '模型名，如 qwen3.5:9b / deepseek-chat',
                  value: String(ep.model || ''), onChange: (e) => setPool(i, 'model', e.target.value),
                }),
                h('label', { className: 'ym-check' },
                  h('input', { type: 'checkbox', checked: ep.noThink !== false, onChange: (e) => setPool(i, 'noThink', e.target.checked) }),
                  '关思考')),
              h('input', {
                className: 'ym-input', type: 'password', autoComplete: 'new-password', style: { maxWidth: '20em' },
                value: String(ep.key || ''), placeholder: 'Key（本地 ollama 不用填）',
                onChange: (e) => setPool(i, 'key', e.target.value),
              }))
          }),
          poolErr ? h('span', { className: 'ym-err' }, poolErr) : null,
          h('div', { className: 'ym-hint' }, '思考开关：thinking 模型不关会先想几千 token，实测 8 句 96.7 秒 → 0.6 秒；接口不认这个参数就取消勾选。'),
          h('div', { className: 'ym-field' },
            h('span', { className: 'ym-field-label' }, '测一下'),
            h('button', { type: 'button', className: 'ym-btn', disabled: llmTesting, onClick: () => testLlm(s) },
              llmTesting ? '测着…' : '发一句试试'),
            h('span', { className: llmTesting ? 'ym-hint' : (llmTestMsg.startsWith('不通') || llmTestMsg.startsWith('请求失败') ? 'ym-err' : 'ym-ok') }, llmTestMsg)),
          h('div', { className: 'ym-hint' }, 'local 每轮异步成稿一批（几十秒），不影响采集；api 攒够轮数才成稿。保存后下一轮生效，不用重启。')),
        h('div', { className: 'ym-row-inline' },
          h('button', { type: 'button', className: 'ym-btn is-primary', onClick: save, disabled: busy },
            busy ? '…' : '保存'),
          h('button', { type: 'button', className: 'ym-btn', onClick: load, disabled: busy }, '重新读'),
          msg ? h('span', { className: 'ym-ok' }, msg) : null,
          err ? h('span', { className: 'ym-err' }, err) : null),
        h('div', { className: 'ym-hint' }, '设置存进 store.json，保存后下一轮生效，不用重启。'))
    }

    // ---------------------------------------------------------------------------
    function MemoryHubPage() {
      const [tab, setTab] = React.useState('memory')

      const tabs = [
        ['memory', '记忆'],
        ['pref', '喜好'],
        ['exp', '经验'],
        ['dialogue', '对话'],
        ['self', '自我认知'],
        ['settings', '设置'],
      ]

      return h(Root, null,
        h('div', { className: 'ym-head' },
          h('h2', { className: 'ym-title' }, '云芨'),
          h('span', { className: 'ym-sub' }, '记忆总账 · 记忆就长在这块地方'),
          h('div', { className: 'ym-head-meta' }, h('b', null, '云芨'), ' 记着你的事')),
        h('div', { className: 'ym-tabs', role: 'tablist' },
          tabs.map(([k, label]) => h('button', {
            key: k, type: 'button', role: 'tab',
            'aria-selected': tab === k ? 'true' : 'false',
            className: 'ym-tab' + (tab === k ? ' is-on' : ''),
            onClick: () => setTab(k),
          }, label))),
        tab === 'pref' ? h(CategoryPanel, {
          category: 'preference',
          note: '用户说过喜欢什么',
          emptyText: '还没记下用户的喜好 —— 对话里提到喜欢或讨厌的，会自动记一条。',
        })
          : tab === 'exp' ? h(CategoryPanel, {
            category: 'experience',
            note: '踩过的坑、验过的事',
            emptyText: '还没有经验条目 —— 做完一件事得出的结论，可以记成一条经验。',
          })
            : tab === 'dialogue' ? h(DialoguePanel)
              : tab === 'self' ? h(SelfPanel)
                  : tab === 'settings' ? h(SettingsPanel)
                    : h(MemoryPanel))
    }

    /** 侧栏行只画字形，按钮、标签、选中态都归宿主。 */
    function SidebarIcon(owner = {}) {
      const size = owner.size || 16
      return h('svg', {
        'data-dsh-panel-entry': PANEL_ID,
        viewBox: '0 0 16 16', width: size, height: size,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.3,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        h('path', { d: 'M3.2 5.2c0-1 .8-1.8 1.8-1.8h6c1 0 1.8.8 1.8 1.8v5.6c0 1-.8 1.8-1.8 1.8H5c-1 0-1.8-.8-1.8-1.8z' }),
        h('path', { d: 'M5.6 6.6h4.8M5.6 9.4h3' }))
    }

    let appliedCtx = null
    return {
      inject: ['slots'],
      apply(ctx) {
        if (ctx === appliedCtx) return
        appliedCtx = ctx

        // 样式表跟着面板挂：哪怕用户从没点开过「云芨」，也只在注入时才往 head 里补一次。
        attachStyle(typeof document !== 'undefined' ? document : null)

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: PANEL_ORDER,
          label: () => '云芨',
        }, SidebarIcon))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, MemoryHubPage))
      },
    }
  },
})




