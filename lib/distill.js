/**
 * 云芨 · 蒸馏层
 * ============================================================================
 * 原话采集（collectRaw）只是「收」，这一层做「炼」。
 *
 * 设计原则（用户需求归纳）：
 *   收集的不只是用户消息，还有助理算出来的经验——那是花了时间和 token 换来的宝贵财富。
 *   重点在收集之后的处理分析：不要把大量无用信息堆积在硬盘里，也不要把精华浪费掉。
 *
 * 所以这一层干三件事：
 *   1. 从 raw jsonl 里挑出**有信息量**的句子 —— 尤其助理那边「算出来的结论」
 *      （路径、命令、数字、病因、决定），那是真正值钱的，不是寒暄。
 *   2. 把挑出的句子压成一天的短摘要（distill/YYYY-MM-DD.md + .json），
 *      原文随之可以删掉 —— 硬盘上留的是提炼物，不是流水。
 *   3. 摘要里的候选可以直接灌进记忆库（source='distill'），走 addMemory 的去重与巩固。
 *
 * 设计（2026-12-02 重构，spec: yunji-distill-refactor-spec.md）：
 *   入册不再靠「逐句打分」——那是病根（诊断见 yunji-distill-diagnosis.md）。
 *   现在三段混合：规则粗筛扔明显渣 → LLM 成稿（JSON 契约，draftDay）→
 *   校验入册（quote 必须在批次原文命中；同 topic 走 reviseMemory 修订链）。
 *   摘要文件（distillDay/writeDigest）保留给面板审阅与 memory_hub_distill 手动灌，
 *   不再自动入册。
 * ============================================================================
 */
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, unlinkSync, renameSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { HUB_DIR, addMemory, ensureLlmProfiles, findDuplicate, loadStore, reviseMemory, saveStore, similarity } from './store.js'

export const RAW_DIR = join(HUB_DIR, 'raw')
export const DISTILL_DIR = join(HUB_DIR, 'distill')

/** 默认保留：raw 里已进摘要的行 3 天；扫过低分、没进摘要的行 60 天；摘要 180 天 */
export const KEEP = { rawDays: 3, rawUntaggedDays: 60, distillDays: 180 }

/**
 * 把一句摘要归到喜好 / 经验 / 事实。
 * ----------------------------------------------------------------------------
 * 旧规则只有一条：`role === 'user' ? 'preference' : 'fact'`。
 * 结果是「经验」这一栏永远是空的 —— 助理算出来的教训全被塞进 fact，
 * 而 user 的每句话（哪怕只是一句需求）都被标成「喜好」，
 * 于是 preference 里躺着 7 条「洗稿要先拆硬事实」这种跟偏好无关的零碎。
 *
 * 现在改成看**句子本身在说什么**，角色只作为兜底信号：
 *   经验：结论、教训、踩过的坑、下次怎么做 —— 「因为/所以/下次/别再/其实/记住」
 *   喜好：我倾向于什么 —— 「喜欢/偏好/讨厌/习惯/更愿意/受不了」
 *   其余：事实。
 * 判不准就落 fact，宁可平淡也不要乱归类 —— 分类错了会污染内驱。
 */
// 强信号：出现就算「这是一条教训」——单独一个就够（计 2 分）
const EXP_STRONG = /(教训|踩坑|踩过|翻车|吃亏|吃过亏|下次|下回|别再|不要再|别用|改用|换成|记住|根因|病因|问题在|原因是|才知道|原来不是|结论是|经验是|得到教训)/
// 弱信号：只是「因果/主张」的语气词，单看不起眼，凑够两个才认（各计 1 分）
const EXP_WEAK = /(因为|所以|导致|否则|必须|一定|最好|建议|注意|避免|其实|应该|发现|说明)/
const PREF_RE = /(喜欢|偏好|讨厌|不喜欢|习惯|更愿意|更倾向|受不了|偏爱|中意|反感|向往|优先选|看不上|嫌弃|顺眼|不爽)/

/**
 * 经验判定：强信号 2 分、弱信号 1 分，满 2 分才算。
 * 为什么要计分而不是「命中即中」——`因为`/`不要`/`其实` 在正常叙述里到处都是，
 * 一命中就归类会让经验栏变成第二个 fact 垃圾桶，等于没修。
 */
export function experienceScore(text) {
  const s = String(text || '')
  let score = 0
  if (EXP_STRONG.test(s)) score += 2
  const weak = s.match(new RegExp(EXP_WEAK.source, 'g'))
  if (weak) score += Math.min(weak.length, 2)
  return score
}

export function pickCategory(role, text) {
  const s = String(text || '')
  if (!s) return 'fact'
  // 经验优先：讲「怎么办/为什么」的句子即使出自 user 也更有复用价值
  if (experienceScore(s) >= 2) return 'experience'
  if (PREF_RE.test(s)) return 'preference'
  // 兜底一律落 fact，不再按角色塞进 preference。
  // 教训：user 说的话里绝大多数是「让我去干某事」的需求，不是「我倾向于什么」。
  // 按角色兜底的结果就是喜好栏堆满 7 条任务指令（2026-11-14 实测），
  // 而这一栏是要当内驱动的 —— 宁可少收，也不能拿指令冒充取向。
  return 'fact'
}

/**
 * importance 口径（三处统一：成稿入册 / 手动灌 / autosummary）。
 * 经验是花代价换来的结论，值钱一档（0.68）；用户亲口说的 0.62；其余 0.5。
 */
export function pickImportance(category, role, tags = []) {
  if (category === 'experience') return 0.68
  if (role === 'user' || (Array.isArray(tags) && tags.includes('用户'))) return 0.62
  return 0.5
}

// raw 目录里是 YYYY-MM-DD.jsonl，distill 目录里是 YYYY-MM-DD.json / .md。
// 早先 listDigestDays 直接复用这个只认 .jsonl 的正则，导致蒸馏目录永远列不出天，
// 自动灌库实际上一整天都在扫空集合（2026-11-14 实测发现）。两个目录各用一个正则。
const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/
const DIGEST_RE = /^(\d{4}-\d{2}-\d{2})\.(json|md)$/

function ensureDir(d) {
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
}

export function dayOf(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 列出 raw 目录里有哪些天（升序） */
export function listRawDays() {
  try {
    if (!existsSync(RAW_DIR)) return []
    return readdirSync(RAW_DIR)
      .map((n) => (DAY_RE.exec(n) || [])[1])
      .filter(Boolean)
      .sort()
  } catch { return [] }
}

/**
 * 读某一天的原话；坏行跳过，不让一行脏数据毁掉整天。
 * 两个标记，两件事：
 *   dg = 已经进摘要（这条被用上了），清理时 rawDays 到期就删；
 *   ds = 只是被打分看过（没进摘要，但也不用再看了），留 rawUntaggedDays 天兜底。
 * includeTagged=false 跳过 dg 行；includeScanned=false 连 ds 行一起跳过 ——
 * 蒸馏只要「从没看过」的新行，否则每轮都会把同一批寒暄重打一次分。
 */
export function readRaw(day, { includeTagged = true, includeScanned = true } = {}) {
  const file = join(RAW_DIR, `${day}.jsonl`)
  if (!existsSync(file)) return []
  const out = []
  let buf = ''
  try { buf = readFileSync(file, 'utf8') } catch { return [] }
  const lines = buf.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim()
    if (!s) continue
    try {
      const r = JSON.parse(s)
      if (r && typeof r.text === 'string' && r.text) {
        if (!includeTagged && r.dg) continue
        if (!includeScanned && r.ds) continue
        r.__i = i                       // 在文件里的行号：打标签要靠它写回
        out.push(r)
      }
    } catch { /* 坏行跳过 */ }
  }
  return out
}

/** 整份写回 raw（先写 .tmp 再改名，写一半崩掉不至于把整天弄坏） */
export function writeRaw(day, recs) {
  ensureDir(RAW_DIR)
  const file = join(RAW_DIR, `${day}.jsonl`)
  const tmp = `${file}.tmp`
  const body = recs.map((r) => JSON.stringify(r)).join('\n')
  writeFileSync(tmp, body ? body + '\n' : '', 'utf8')
  renameSync(tmp, file)
  return file
}

/** 这一天的 raw 里还有没有「没被处理过」的行（有 = 还能再炼一次） */
export function hasUntaggedRaw(day) {
  return readRaw(day, { includeTagged: false, includeScanned: false }).length > 0
}

// ---------------------------------------------------------------------------
// 打分：什么样的句子值得留下来
// ---------------------------------------------------------------------------
// 权重按「丢了会后悔的程度」定，不是按长度。
// 助理算出来的结论（路径 / 命令 / 数字 / 病因 / 决定）最容易丢，也最贵，权重最高。
const SIGNALS = [
  { re: /[A-Za-z]:\\[^\s，。；「」（）]{2,}/, w: 3, tag: 'path' },      // 绝对路径
  { re: /(?:^|[\s(])(?:\/[\w.-]+){2,}/, w: 2, tag: 'path' },          // 类 unix 路径
  { re: /\b[\w.-]+\.(?:js|ts|mjs|json|jsonl|md|yml|yaml|log|txt|py|sh|ps1)\b/, w: 2, tag: 'file' }, // 带文件名的相对路径
  { re: /\b(?:node|pnpm|npm|git|python|ffmpeg|ollama|pip)\s+\S+/, w: 2.5, tag: 'cmd' },
  { re: /(?::\d+|\b\d+\.\d+\b)/, w: 1.2, tag: 'line', count: 2 },      // 行号 / 小数
  { re: /\d+\s*(?:%|ms|秒|分钟|小时|条|字|MB|KB|GB|次|天)/i, w: 2, tag: 'num' },
  { re: /(?:改成|改为|决定|定下|定为|定在|约定|默认|以后|别再|不要|必须|推荐|不推荐|结论|根子|病因|方向是)/, w: 2.5, tag: 'decision' },
  { re: /(?:因为|所以|导致|否则|会误杀|会拖垮|踩过|踩到|避免)/, w: 1.8, tag: 'reason' },
  { re: /(?:实测|验证|生效|修好|修了|失败|报错|错误|成功|exit=0)/, w: 1.5, tag: 'result' },
  { re: /(?:记住|记一下|别忘了|重要|重点)/, w: 1.5, tag: 'keep' },
]

/** 纯过程词：这类句子再长也不值钱，直接压掉 */
const NOISE = [
  /^(?:好的|嗯|哦|啊|行|可以|收到|明白|继续|稍等|好|是的|对)[，。！？!?～\s]*$/,
  /^(?:读取了|查看了|运行了|执行了|调用了|搜索了|备份了|修改了|更新了|已修改|已写入)/,
  /^\[SWITCHMAN:/,
  /^\s*(?:===|---)\s*$/,
]

/**
 * 我的思考碎片、英文推理、工具调用旁白 —— 这些不是「事」，是过程的渣。
 * 中文占比低于三成的句子基本就是英文思考（2026-11-14 实测 11-13 那 40 条里 28 条是这玩意）。
 * 只对 assistant 侧生效：用户自己贴的英文、路径、报错原样要留。
 */
function isThinkingNoise(s, role) {
  if (role !== 'assistant') return false
  // 先剥掉前导的项目符号 / 引用标记：摘要和推理常以「· 」「- 」开头，
  // 不剥的话下面的开头匹配全部失效（2026-11-14 实测漏进一条 `· Let me check…`）。
  const t = String(s).replace(/^[\s·•*#>|\-—]+/, '')
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length
  const letters = (t.match(/[A-Za-z]/g) || []).length
  if (letters >= 12 && cjk / (cjk + letters) < 0.3) return true   // 英文推理
  // 英文开头、后半句才是中文的（「Two reviews converge. Let me verify… 两份复审都给了 6/10」）：
  // 整句中文占比够高，上面的比例判据放它过去，但开头那截就是没说完的推理。
  const lead = t.split(/[\u4e00-\u9fa5]/)[0] || ''
  if ((lead.match(/[A-Za-z][A-Za-z'-]*/g) || []).length >= 3) return true
  if (/^(?:Let me|I'll|I need|Now |First,|Actually|Wait,|Hmm,|OK,|The |This |We )/i.test(t)) return true
  if (/(?:tool[ -]call|tool[ -]result|m\d{5}|acp tokens|system-reminder|raw has|distill ran)/i.test(t)) return true
  // 计划旁白：「· 先侦察文件结构，再决定是自己读还是派子代理」——
  // 说的是「我打算怎么干」，不是干出来的结果。这类句子靠「决定/接下来」拿到分数，
  // 但一条都不该进摘要（实测 11-13 那 35 条里有 8 条是这种）。
  if (/^(?:接下来|先|这次|(?:我|人家)(?:再|先|直接|可以|需要|确认|去|打算|把|要))/i.test(t)) return true
  // 「另外 / 同时 / 然后」不能算计划词：它们常挂在真结论前面
  // （「同时前面那个结论已经很清楚：主程序整个是加密的」），
  // 按开头一刀切会把结论整条删掉。2026-11-14 实测踩到。
  // 清单碎片：「· 1. host.js 的工具注册区（372-450）」——剥掉项目符号后的编号项，
  // 单独一句没有主语也没有结论，收了只会把摘要撑成一堆半截子。
  if (/^\d+[.、)）]\s*/.test(t) && t.length < 40) return true
  if (/^(?:用户(?:此刻|现在)|我直接给|我应该给)/.test(t)) return true
  // 自我叮嘱：「不要自己擅自发」「老实说明白，然后问他要不要发」「并且问要不要现在发」——
  // 这是我对自己的指令，既不是事实也不是定下来的决定，进摘要只会把当天的线搅浑。
  // 2026-11-14 实测：光靠上面那张计划词表，这类还剩一大把。
  // 自我叮嘱：「不要自己擅自发」「老实说明白，然后问他要不要发」「并且问要不要现在发」——
  // 这是我对自己的指令，既不是事实也不是定下来的决定，进摘要只会把当天的线搅浑。
  // 只认会直接暴露「在给自己下指令」的词；「现在 / 还有 / 需要 / 顺便」不算：
  // 2026-11-14 实测把它们也列进来，会误删两条真结论——
  // 「现在修改 crypto.py 的三处硬缺陷…」「现在库是 212 条，active 150…」。
  if (/^(?:不要|别|老实|并且)/.test(t)) return true
  return false
}

// ---------------------------------------------------------------------------
// 粗筛负词表（2026-12-02 spec §3）：成稿流水线的「明显是渣」清单。
// 在 NOISE + isThinkingNoise 之外再拦：· 开头的残句、纯疑问句、日常流水。
// 只拦负样本，不做正向打分——「值不值得记」的判断交给模型。
// ---------------------------------------------------------------------------
const COARSE_NOISE = [
  // 纯符号碎渣（剥掉项目符号后什么都不剩）
  /^[\s·•*\-—|>#]+$/,
  // 「· 继续下一步」这类项目符号开头的半截残句：没主语没结论
  /^[\s·•*\-—|>]+[\s\S]{0,12}$/,
  // 纯疑问句：短问句不是「事」，答案才值钱（答案在另一行里）
  /^[^。！？；\n]{2,40}[？?]\s*$/,
  // 寒暄变体：一句「随便」「不急」不该占名额
  /^(?:随便|不急|没事|算了|都行|不用|先这样|就这样)[，。！？!?～\s]*$/,
  // 承接式过程话：「好的，我继续处理下一部分」——应答词开头再接一句「继续做」，
  // 没有任何新信息，2026-12-02 冒烟测试实测漏拦。
  /^(?:好的|收到|明白|嗯+|哦+|行|ok|OK|嗯嗯)[，、\s]*(?:我|人家)?(?:现在|继续|接着|下一)/u,
  // 日常流水：过程汇报本身（跑了第几批、花了多少秒、马上做）
  /^(?:读取了|查看了|运行了|执行了|调用了|搜索了|备份了|修改了|更新了|已修改|已写入|已跑|跑完|全部跑完|第\s*\d+\s*[批轮])/u,
  /(?:^|[\s，])(?:马上|稍后|等下|下一批|继续下一|再看一眼|换种办法|先试试|继续(?:处理|做|改|跑|看|写)|接着(?:处理|做|改|跑|看|写)|下一部分|下一段|下一轮)/u,
]

/** 粗筛判定：明显渣 = 已有 NOISE/英文渣 + 上面这张新表 */
function isCoarseNoise(s, role) {
  const t = String(s || '').trim()
  if (!t) return true
  for (const n of NOISE) if (n.test(t)) return true
  if (isThinkingNoise(t, role)) return true
  for (const n of COARSE_NOISE) if (n.test(t)) return true
  return false
}

/** 归一化空白（quote 命中判定用：模型改不改空格都算命中，改字就不算） */
function normWs(s) { return String(s || '').replace(/\s+/g, '') }

/** topic 归一：去空白、掐尾标点，不超过 16 字；键形如 topic.<名词>，不含具体值 */
function normTopic(t) {
  const s = normWs(t).replace(/[，。；：、,.!！?？""]+$/, '')
  return s ? s.slice(0, 16) : ''
}

function score(text) {
  const s = String(text || '')
  if (!s || s.length < 8) return { score: 0, tags: [] }
  for (const n of NOISE) if (n.test(s.trim())) return { score: 0, tags: [] }
  let total = 0
  const tags = []
  for (const sig of SIGNALS) {
    const g = new RegExp(sig.re.source, sig.re.flags.includes('g') ? sig.re.flags : sig.re.flags + 'g')
    const hits = (s.match(g) || []).length
    if (!hits) continue
    // 同一个信号重复出现（比如一句话里三个数字）最多算两遍，免得数字堆砌的句子霸榜
    total += sig.w * Math.min(hits, sig.count || 1)
    tags.push(sig.tag)
  }
  // 太长的多半是整段粘贴/日志，压成短句更有用
  if (s.length > 400) total -= 1
  return { score: total, tags }
}

/**
 * 把一天的原话蒸馏成候选。
 * ---------------------------------------------------------------------------
 * 挑句子的口径（2026-11-14 用户定）：
 *   「不用按日期分级，可以按时间戳，然后算法逻辑可以选重要信息进行打分」
 * 所以名额不再按天硬切 40 条 —— 那会按分数砍掉后半天聊的内容。
 * 现在按**分数水位线**收：过 keepScore 的全留，时间戳只用来决定顺序和
 * 给极长的一天兜个安全上限（maxItems，默认 400，正常聊不到）。
 * @returns {{day, raw:number, kept:Array<{text,role,ts,score,tags}>, dropped:number, tagged:number}}
 */
export function distillDay(day, {
  minScore = 1.2, keepScore = 2.0, maxItems = 400, maxChars = 160, userQuota = 0.6,
  includeTagged = false, includeScanned = false,
} = {}) {
  // 默认只读「从没处理过」的行：进过摘要的（dg）和扫过没选上的（ds）都不重读。
  const recs = readRaw(day, { includeTagged, includeScanned })
  const kept = []
  const seen = new Set()
  recs.forEach((r, ri) => {
    // 一条消息可能很长，按句子切开分别打分 —— 价值往往集中在其中一句
    const chunks = String(r.text)
      .split(/(?<=[。！？!?；;\n])/)
      .map((x) => x.replace(/\s+/g, ' ').trim())
      .filter((x) => x.length >= 8)

    for (const c of chunks) {
      // 我的英文推理 / 工具旁白直接扔：那不是事，是过程渣
      if (isThinkingNoise(c, r.role)) continue
      const { score: sc, tags: rawTags } = score(c)
      // 用户的话自带权重：他说出口的就是要求/偏好/决定，比我的过程叙述贵。
      // 但也不是无脑加 —— 一句「随便」不该占掉一个名额。
      const bonus = r.role === 'user' && sc > 0 ? 1.2 : 0
      const finalScore = sc + bonus
      if (finalScore < minScore) continue
      const tags = bonus ? [...rawTags, '用户说的'] : rawTags
      const norm = c.replace(/[\s，。；：、]/g, '').slice(0, 60)
      if (seen.has(norm)) continue       // 同一天里同一句反复出现只留最早一次
      seen.add(norm)
      kept.push({
        text: c.length > maxChars ? c.slice(0, maxChars - 1) + '…' : c,
        role: r.role,
        ts: r.ts,
        score: Number(finalScore.toFixed(1)),
        tags,
        li: r.__i,                       // 出自 raw 的第几行（打标签用；写盘时剥掉）
        ri,
      })
    }
  })
  kept.sort((a, b) => b.score - a.score || a.ts - b.ts)
  // 分数水位线：过线就要，不按天砍。水位线以下的一律不进摘要。
  const above = kept.filter((k) => k.score >= keepScore)
  // 用户/我两个池子都按分数收，但用户的话全收 —— 他的要求丢了最贵。
  const mine = above.filter((k) => k.role === 'user')
  const rest = above.filter((k) => k.role !== 'user')
  const picked = [...mine, ...rest].slice(0, maxItems)
  // 输出按时间排回去，读起来才有上下文
  picked.sort((a, b) => a.ts - b.ts)
  return {
    day,
    raw: recs.length,
    kept: picked,
    dropped: kept.length - picked.length,
    tagged: new Set(picked.map((k) => k.ri)).size,
    // 这一轮读过哪些行（文件行号）：选中的打 dg，没选中的打 ds，别再重打一遍分
    scannedLines: recs.map((r) => r.__i).filter(Number.isInteger),
  }
}

/** 渲染成给人/给模型看的 Markdown */
export function renderDigest(d) {
  const t = (ts) => new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  const lines = [
    `# ${d.day} 蒸馏`,
    '',
    `原话 ${d.raw} 条 → 挑出 ${d.kept.length} 句${d.dropped > 0 ? `（另有 ${d.dropped} 句低分未收）` : ''}`,
    '',
    '按时间排，标「用户」的是他的要求/偏好，「AI」的是助理算出来的结论。',
    '',
  ]
  // 一条时间线比按角色分组好读：结论的来龙去脉是连着的，切断就散了
  for (const k of d.kept) {
    const who = k.role === 'user' ? '用户' : 'AI'
    lines.push(`- ${t(k.ts)}｜${who}｜${k.text}`)
  }
  return lines.join('\n')
}

/** 读 raw 的每一行原文（连坏行也留着，写回时不能丢） */
function readRawLines(day) {
  const file = join(RAW_DIR, `${day}.jsonl`)
  if (!existsSync(file)) return []
  let buf = ''
  try { buf = readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  const lines = buf.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]
    if (!text.trim()) continue
    let rec = null
    try { rec = JSON.parse(text) } catch { rec = null }
    out.push({ i, text, rec })
  }
  return out
}

/**
 * 给这一轮**看过**的原话行盖章。两种章，两种命运：
 * ---------------------------------------------------------------------------
 *   dg（distilled）：进了摘要 —— 这是「用上了」，rawDays 到期就删；
 *   ds（scanned） ：看过但没进摘要（寒暄、英文推理、低分句）—— 留着，
 *                   但别再重打一遍分，rawUntaggedDays 到期才删。
 *
 * 之前整份删的口径问题：139 句挑 40 句，剩 99 句跟着一起消失。
 * 现在没选中的句子只是被盖章留档，不是被扔掉；真要捞回来把 ds 去掉就行。
 */
export function markTagged(day, kept, now = Date.now(), scannedLines = null) {
  const items = (kept || []).filter((k) => Number.isInteger(k?.li))
  const want = new Map(items.map((k) => [k.li, k]))
  // scannedLines 给的是「这轮读过的所有行号」，不给就只按 kept 打 dg
  const seen = Array.isArray(scannedLines) ? new Set(scannedLines) : null
  if (!want.size && !seen) return { tagged: 0, scanned: 0 }
  const lines = readRawLines(day)
  if (!lines.length) return { tagged: 0, scanned: 0 }
  let tagged = 0
  let scanned = 0
  for (const ln of lines) {
    if (!ln.rec) continue
    if (want.has(ln.i)) {
      if (ln.rec.dg) continue              // 已经打过，保留最早那次
      ln.rec.dg = now
      tagged++
      continue
    }
    if (seen && seen.has(ln.i) && !ln.rec.dg && !ln.rec.ds) {
      ln.rec.ds = now
      scanned++
    }
  }
  if (tagged || scanned) {
    const file = join(RAW_DIR, `${day}.jsonl`)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, lines.map((l) => (l.rec ? JSON.stringify(l.rec) : l.text)).join('\n') + '\n', 'utf8')
    renameSync(tmp, file)
  }
  return { tagged, scanned }
}

/** 同一天被炼两次时把候选并起来（第一次是白天的原话，凌晨又收了新行），别覆盖 */
function mergeDigest(prev, cur) {
  const { scannedLines, ...base } = cur      // 只用于盖章，不进摘文件
  if (!prev?.kept?.length) return { ...base, kept: base.kept.map(stripLi) }
  const key = (k) => String(k.text).replace(/[\s，。；：、]/g, '').slice(0, 60)
  const map = new Map()
  for (const k of prev.kept) map.set(key(k), k)
  for (const k of base.kept) {
    const old = map.get(key(k))
    // 同一句留下分更高的那次；时间戳用更早的（那才是它第一次出现）
    if (!old || (k.score || 0) > (old.score || 0)) map.set(key(k), stripLi(k))
  }
  const kept = [...map.values()].sort((a, b) => a.ts - b.ts)
  // dropped 是「读过的候选里没进摘要的句子数」。
  // 同一份 raw 重炼（raw 没变）时两轮的落选句是同一批，累加会虚高一倍（实测 67+23=90
  // 而这一天总共只有 62 个候选句）；只有凌晨追加了新行（raw 变多）才该把两批相加。
  // 重炼同一份 raw 时候选集完全一样，落选句就是同一批，只能取本次的数——
  // 取 max 会把历史虚高一直保住（实测 67 降不下来），累加更会翻倍。
  const dropped = (base.raw || 0) > (prev.raw || 0)
    ? (prev.dropped || 0) + (base.dropped || 0)
    : (base.dropped || 0)
  return {
    ...base,
    raw: Math.max(prev.raw || 0, base.raw || 0),
    kept,
    dropped,
  }
}

/** li 是写盘用的临时字段，不进摘文件和记忆库 */
function stripLi(k) {
  const { li, ...rest } = k
  return rest
}

/**
 * 把某天的蒸馏结果写盘（md + json），并给进摘要的原话行打 dg。
 * 返回里 tagged 是这次新打标记的行数。
 */
export function writeDigest(d) {
  ensureDir(DISTILL_DIR)
  const merged = mergeDigest(readDigest(d.day), d)
  const md = join(DISTILL_DIR, `${d.day}.md`)
  const json = join(DISTILL_DIR, `${d.day}.json`)
  writeFileSync(md, renderDigest(merged), 'utf8')
  writeFileSync(json, JSON.stringify(merged, null, 2), 'utf8')
  // 这一轮读过的行全部盖章：选中的 dg，没选中的 ds
  const mark = markTagged(d.day, d.kept, Date.now(), d.scannedLines || null)
  return { md, json, tagged: mark.tagged, scanned: mark.scanned, kept: merged.kept.length }
}

/** 读已存在的蒸馏 */
export function readDigest(day) {
  const json = join(DISTILL_DIR, `${day}.json`)
  if (!existsSync(json)) return null
  try { return JSON.parse(readFileSync(json, 'utf8')) } catch { return null }
}

/**
 * 把摘要里过线的条目灌进记忆库（自动闭环的最后一步）。
 * ---------------------------------------------------------------------------
 * 为什么要单独抽成函数：这段原来内联在 host.js 的 tick 里，既没法回归测试，
 * 也不好接「手动灌某一天」。抽出来之后 host 只负责调用与落盘。
 *
 * 幂等靠 settings.absorbedDays 记账，**不靠 memory.sourceRef**：
 * 某天一条都不过线时，库里根本不会有带 `distill:<day>` 的条目，
 * 用 sourceRef 判断就会每轮重扫同一个空壳。
 * 现在只有「这天所有过线条目都进了库」才记账；被名额截断的天不记，
 * 下一轮接着收 —— 宁可重读一遍摘要，也不许把没进库的句子标成已处理。
 */
export function absorbDigests(store, {
  minScore = 2.0, maxItems = 20, userOnly = false, maxDays = 7, only = null,
} = {}) {
  if (!Array.isArray(store.settings.absorbedDays)) store.settings.absorbedDays = []
  const done = new Set(store.settings.absorbedDays)
  // 老写法 days.slice(-maxDays) 只够得着最近 7 天：更早的天永远排不进窗口，
  // 又因为没记账，每一轮都还是「待吸收」，越积越多的历史摘要等于永久搁浅。
  // 现在按日期从早到晚吃，一轮最多 maxDays 天，吃完再吃下一批。
  const days = (only ? [only] : listDigestDays().filter((d) => !done.has(d))).sort()
  const out = { days: 0, added: 0, dup: 0, skippedDays: [], picked: [] }
  const budget = Math.max(1, Number(maxItems) || 20)
  const maxN = Math.max(1, Number(maxDays) || 7)

  let left = budget
  for (const d of days) {
    if (out.days >= maxN || left <= 0) break
    const dg = readDigest(d)
    out.days++
    if (!dg || !dg.kept?.length) { out.skippedDays.push(d); if (!done.has(d)) store.settings.absorbedDays.push(d); continue }

    const eligible = dg.kept
      .filter((k) => (k.score || 0) >= minScore)
      .filter((k) => (userOnly ? k.role === 'user' : true))
      .sort((a, b) => (b.score || 0) - (a.score || 0))   // 先高分后低分，名额不够时别让低分挤掉高分

    // ⚠ 必须在分名额前剔掉「库里已经有」的句子。否则上一轮吃进去的高分句
    //   这一轮照样占名额、再被判一次重复，真正的新句子永远轮不上一一
    //   名额被自己的影子吃光，这一天永远记不了账。
    const fresh = eligible.filter((k) => !findDuplicate(store, k.text))
    const take = fresh.slice(0, left)
    for (const k of take) {
      // 分类看句子本身在讲什么，不看是谁说的：
      // 「下次先跑一遍 node --check」这种教训出自谁都该进经验栏，
      // 而 user 的一句普通需求也不该被标成「喜好」。
      const cat = pickCategory(k.role, k.text)
      const r = addMemory(store, {
        text: k.text,
        category: cat,
        // 经验是花代价换来的结论，比普通事实值钱一档；喜好同理（它带着取向）
        importance: pickImportance(cat, k.role, k.tags),
        tags: ['distill', ...(k.tags || [])],
        source: 'distill',
        sourceRef: `distill:${d}`,
      })
      if (r.added) { out.added++; out.picked.push(r.record.text.slice(0, 40)) } else out.dup++
    }
    out.dup += eligible.length - fresh.length
    left -= take.length
    // 这天过线的全收完了才记账；被截断的留在待办里，下一轮继续
    if (fresh.length <= take.length && !done.has(d)) store.settings.absorbedDays.push(d)
  }
  // 记账只留最近 200 天；摘要文件过期后这些记录也没用了
  if (store.settings.absorbedDays.length > 200) {
    store.settings.absorbedDays = store.settings.absorbedDays.slice(-200)
  }
  return out
}

/** 已经蒸馏过的天 */
export function listDigestDays() {
  try {
    if (!existsSync(DISTILL_DIR)) return []
    return [...new Set(readdirSync(DISTILL_DIR).map((n) => (DIGEST_RE.exec(n) || [])[1]).filter(Boolean))].sort()
  } catch { return [] }
}

/**
 * 清理：只删**已经被提炼进摘要**的原话行，摘要久了自己也过期。
 * ---------------------------------------------------------------------------
 * 老写法：这一天炼过 → 文件放满 rawDays 天 → 整份删。
 *   「炼过」不等于「这一天每句都用上了」。139 句里挑 40 句，剩下 99 句是
 *   被规则判为低分，不是被判为垃圾 —— 它们只是还没轮到，删掉就真没了。
 * 新写法：逐行看 dg 标记。打过标记（= 已进摘要）且标记时间超过 rawDays，删；
 *   没标记的行一律留着，下次蒸馏还能再挑（readRaw 默认跳过已标记的，不会重复）。
 * 文件里一行不剩就把文件删掉。
 */
export function cleanup({
  rawDays = KEEP.rawDays, rawUntaggedDays = KEEP.rawUntaggedDays,
  distillDays = KEEP.distillDays, now = Date.now(),
} = {}) {
  const out = { rawDeleted: [], rawLinesDeleted: 0, rawTrimmed: [], distillDeleted: [], skipped: [] }

  for (const day of listRawDays()) {
    const file = join(RAW_DIR, `${day}.jsonl`)
    const lines = readRawLines(day)
    if (!lines.length) continue
    const cutTagged = now - rawDays * 86400000          // 进摘要的：短保
    const cutScanned = now - rawUntaggedDays * 86400000 // 看过没选上的：长保兜底
    const keepLines = []
    let dropped = 0
    for (const ln of lines) {
      const dg = ln.rec && Number(ln.rec.dg)
      const ds = ln.rec && Number(ln.rec.ds)
      if (dg && dg <= cutTagged) { dropped++; continue }      // 用上了，过期删
      if (!dg && ds && ds <= cutScanned) { dropped++; continue } // 看过、没选上、放够久了
      keepLines.push(ln)                                       // 没看过的一律留
    }
    if (!dropped) { out.skipped.push(day); continue }
    out.rawLinesDeleted += dropped
    if (!keepLines.length) {
      try { unlinkSync(file); out.rawDeleted.push(day) } catch { /* 删不掉就留着，不影响 */ }
      continue
    }
    try {
      const tmp = `${file}.tmp`
      writeFileSync(tmp, keepLines.map((l) => (l.rec ? JSON.stringify(l.rec) : l.text)).join('\n') + '\n', 'utf8')
      renameSync(tmp, file)
      out.rawTrimmed.push({ day, kept: keepLines.length, deleted: dropped })
    } catch { /* 写不动就整份留着，绝不半删 */ }
  }

  const dcut = now - distillDays * 86400000
  for (const day of listDigestDays()) {
    const t = Date.parse(`${day}T00:00:00`)
    if (!Number.isFinite(t) || t > dcut) continue
    for (const ext of ['md', 'json', 'ai.md']) {
      const f = join(DISTILL_DIR, `${day}.${ext}`)
      if (!existsSync(f)) continue
      try { unlinkSync(f) } catch { /* 同上 */ }
    }
    out.distillDeleted.push(day)
  }
  return out
}


/**
 * 对话提炼成稿（2026-12-02 重构，spec: yunji-distill-refactor-spec.md）。
 * ----------------------------------------------------------------------------
 * 三段混合流水线：规则粗筛 → LLM 成稿 → 校验入册。取代原来「逐句打分入册」
 * （pickByLlm + absorbDigests 自动路径）——打分挑句是病根：半截残句、过程流水
 * 靠信号词就能过线，一条聊天被拆成好几条碎片记忆（诊断见 yunji-distill-diagnosis.md）。
 *
 * 成稿的硬约束：
 * - quote 必须能在批次原文里命中（归一化空白后子串匹配）；命不中丢整条并记日志——
 *   这是防模型编造句子的闸，比任何提示词都可靠。
 * - topic 归一成 factsKey（形如 topic.<名词>，不含具体值）；同 topic 走
 *   store.js 的 reviseMemory 修订链（同一件事长出新版本，不并排堆条目）。
 * - 内容 sha 精确重复（findDuplicate 的 fingerprint）直接跳过。
 *
 * 端点用 store.settings 的端点池：llmActiveProfile 指向 llmProfiles 里的一套
 * （每项 {id,name,url,model,key,noThink}，面板可存多套随时切）。
 * distillMode 只决定节奏：local 每轮采集结束冲一批；api 攒满 distillRoundsApi 轮开一批。
 */

/** 内置「提炼指令」段：settings.distillPrompt 非空时替换这一段，契约段永远由代码追加 */
const DISTILL_INSTRUCTION = [
  '你是记忆成稿员。输入是一天对话里粗筛过的原话批次，每行形如「编号|用户/AI|句子」。',
  '把值得长期记住的内容写成条目：一条只讲一件事，用完整的陈述句，别照抄聊天口气。',
  '值得记的：事实与数字（端口、版本、大小、配置项、路径、命令参数）、决定与约定、偏好与禁忌、结论与原因（为什么这样、修了什么、判定依据）、做过的调整与尝试、踩过的坑与教训。',
  '粒度：每次调整单独一条。写清「改了什么 → 为什么改 → 结果如何」，结果用 outcome 标出来：worked 有效 / failed 失败回退 / mixed 部分有效；失败的要讲清哪里失败、后来怎么修好。一天的改造不要压成一条总结。',
  '完整链路也要写：出了问题怎么发现的、试了什么、最后怎么验证好使——这些细节比结论本身更值钱。',
  '经验条的方法论要能复现：把「怎么发现→试了什么→怎么验证」浓缩进 consequence，写成下次能照着做的步骤（命令、路径、配置项、检查顺序）。这些经验是花了大量时间和 token 换来的精华，步骤丢了就等于白干。',
  '分类要准：experience=干活得到的结论/坑/方法；preference=用户的喜好/禁忌/要求；fact=客观数字与配置；event=一次性的改动动作；decision=多选项里的取舍。喜好和经验是两个检索栏目，分错筐条目就找不到了。',
  'tags 是栏目检索入口：写领域词、专名、动作词这类具体名词（如 ssh、github、插件改名、记忆库清空），最多 6 个；禁止「问题」「方法」「重要」「记忆」这种泛词——泛词会把所有条目混在一起。',
  '栏目词表（优先从中挑，也可加自己的专名）：视频剪辑、文案、游戏开发、插件、配置、部署、git、github、测试、bug、模型、记忆、工作台、DSH、B站、口播。',
  '输入开头可能有【库里已有】清单（主题｜条目大意）：批次里的事若已有条目，同一件事不要再写一遍；要补充前因后果或新细节时，topic 必须照抄清单里那个已有主题词、一个字都不改（会并入旧条目）；没有新信息就跳过。',
  '不同调整用不同的 topic（如「插件改名」「记忆库清空」），不要共用同一主题词，否则会被修订链并成一条。',
  '不记流水：读了哪个文件、跑了几批、花了多少秒、查了哪个范围——这些是过程噪音，不是教训。',
  '拿不准就不写；但做过、试过、踩过的坑只要带结论就值得记。一天写不出条目是正常结果，输出空数组即可。',
  '用户（标「用户」的行）亲口定的事值得记，tags 里带上「用户」。',
].join('\n')

/** 「格式契约」段：永远由代码追加，用户提示词改不到它 */
const DISTILL_CONTRACT = [
  '只输出一个 JSON 对象：{"items":[...]}，不要解释、不要思考过程、不要代码块围栏。',
  '每个条目字段：',
  'type: "experience" | "preference" | "fact" | "event" | "decision" 之一；',
  'tags: 数组，最多 6 个短词；',
  'statement: 一句话正文，不超过 120 字，脱离上下文也能独立看懂；',
  'cause: 可选，前因/触发，不超过 80 字；',
  'consequence: 可选；experience 条目必填，写成可照做的步骤（命令、路径、配置项、检查顺序），不超过 120 字；其他类型写后果/要照做的规矩，不超过 80 字；',
  'outcome: 可选，"worked"（有效）| "failed"（失败/回退）| "mixed"（部分有效）；只有「做过的调整/尝试」类条目才填，纯事实或偏好省略；',
  'topic: 归一主题词，名词短语，不超过 12 字，不含具体数值（同一件事两次必须用同一个 topic）；',
  'quote: 从批次原文里连续摘出的原句，10~40 字，一个字都不能改写——编造会整条被丢。',
].join('\n')

/** 完整默认提示词（指令段 + 契约段）：面板留空时回显这个做预览 */
export const DEFAULT_DISTILL_PROMPT = `${DISTILL_INSTRUCTION}\n\n${DISTILL_CONTRACT}`

/**
 * 「场景分析」段：两段式提炼的第一段（2026-12-03 用户提议）。
 * 先让模型看懂这段对话在做什么、卡在哪、怎么解决、定下什么，再交给成稿段抽条目——
 * 直接按 9000 字切片段去抽，跨句的前因后果容易丢，标签也只能凭片段猜。
 * 分析卡落 distill/analysis-<day>.md 供回看，不注入、不占上下文。
 */
export const ANALYSIS_INSTRUCTION = [
  '你是对话整理员。输入是一段对话的原文批次，每行形如「编号|用户/AI|句子」。',
  '先看懂这段对话在做什么，再输出一张「场景分析卡」，只写原文里真有的，别补戏：',
  '- 主题：这段对话围绕什么（一句话）',
  '- 在做什么：用户的目标是什么，AI 按什么步骤在做',
  '- 卡点与解决：出了什么问题、怎么发现的、试了什么、最后怎么解决（或还没解决）',
  '- 决定与约定：用户拍板了什么、定下什么规矩',
  '- 结论与经验：有效的方法、失败的尝试、可复用的步骤',
  '- 情绪与偏好：用户明显喜欢/讨厌/要求的（有才写）',
  '没有的部分写「无」，不要编。输出纯文本，不要 JSON，不要代码块，300 字以内。',
].join('\n')

const ANALYSIS_SYSTEM = `${ANALYSIS_INSTRUCTION}\n只输出纯文本分析卡。`

/**
 * 当前用哪套端点。distillMode 只决定成稿节奏和注入渲染风格，
 * 真正打给谁由 llmActiveProfile 指向的池项决定；池空时由 ensureLlmProfiles 从旧键合成。
 * @returns {{id,name,url,model,key,noThink}}
 */
export function resolveLlm(s) {
  ensureLlmProfiles(s)
  const list = Array.isArray(s?.llmProfiles) ? s.llmProfiles.filter((p) => p && String(p.url || '').trim()) : []
  const p = list.find((x) => String(x.id) === String(s?.llmActiveProfile || '')) || list[0] || null
  const fallbackModel = String(s?.llmDigestModel || 'qwen3.5:9b')
  if (!p) {
    return {
      id: '', name: '',
      url: String(s?.llmDigestUrl || 'http://127.0.0.1:11434'),
      model: fallbackModel,
      key: String(s?.llmApiKey || '').trim(),
      noThink: s?.llmNoThink !== false,
    }
  }
  return {
    id: String(p.id || ''),
    name: String(p.name || ''),
    url: String(p.url).trim(),
    model: String(p.model || '').trim() || fallbackModel,
    key: String(p.key || '').trim(),
    noThink: p.noThink === false ? false : s?.llmNoThink !== false,
  }
}

/** 接口地址归一：支持 base、base/v1、完整的 …/chat/completions 三种写法 */
function chatUrlOf(base) {
  const b = String(base || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '')
  if (/\/chat\/completions$/.test(b)) return b
  if (/\/v1$/.test(b)) return `${b}/chat/completions`
  return `${b}/v1/chat/completions`
}

/** 一次成稿调用：OpenAI-compatible chat/completions，照 askPickOne 的调用方式（温度 0、可关思考） */
async function askDraft(url, model, sys, batch, { key = '', noThink = true, timeout = 60000 } = {}) {
  const payload = {
    model,
    stream: false,
    temperature: 0,
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: batch },
    ],
  }
  // qwen3.5 这类 thinking 模型不关思考会先想几千 token 才回正文；服务不认就关掉这个开关
  if (noThink) payload.reasoning_effort = 'none'
  const headers = { 'content-type': 'application/json' }
  if (key) headers.authorization = `Bearer ${key}`
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeout)
  timer.unref?.()
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    const text = String(data?.choices?.[0]?.message?.content || '')
    let parsed = null
    try { parsed = JSON.parse(text) } catch {
      // 模型爱加围栏/前言：抠出第一个 JSON 对象再解析
      const m = text.match(/\{[\s\S]*\}/)
      if (m) { try { parsed = JSON.parse(m[0]) } catch { /* 下面统一报解析失败 */ } }
    }
    const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null)
    if (!items) throw new Error(`没回 JSON（${text.slice(0, 60)}）`)
    return items
  } finally { clearTimeout(timer) }
}

/** 一次场景分析调用：不要求 JSON，回纯文本分析卡；失败由调用方退回直接提炼 */
async function analyzeBatch(url, model, batch, { key = '', noThink = true, timeout = 60000 } = {}) {
  const payload = {
    model,
    stream: false,
    temperature: 0,
    messages: [
      { role: 'system', content: ANALYSIS_SYSTEM },
      { role: 'user', content: batch },
    ],
  }
  if (noThink) payload.reasoning_effort = 'none'
  const headers = { 'content-type': 'application/json' }
  if (key) headers.authorization = `Bearer ${key}`
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeout)
  timer.unref?.()
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    return String(data?.choices?.[0]?.message?.content || '').trim()
  } finally { clearTimeout(timer) }
}

/**
 * 找语义相近的已有条目（字符 2-gram Jaccard ≥ 0.25，且标签至少重叠一个）。
 * 专给成稿用：同一天同一件事被写成两种说法时，并到旧条，不让它在库里长成两三条。
 * 实测改写句相似度只有 0.2~0.35；findDuplicate 的 0.86 是「同一句话」，这里是「同一件事」。
 * 单靠相似度会误伤（两条 gitignore 话题 0.159 却不相干、而不同分类的两条可能 0.25+），
 * 所以加一道闸：共享标签 ≥1 才算同一件事 —— 改写句总带着同样的词。
 */
function findSimilar(store, text, tags = [], threshold = 0.25) {
  const probe = tags.filter((t) => t !== 'distill')
  let best = null
  let bestScore = 0
  for (const m of store.memories) {
    if (m.status !== 'active') continue
    const score = similarity(m.text, text)
    if (score < threshold) continue
    if (!probe.length || !probe.some((t) => (m.tags || []).includes(t))) continue
    if (score > bestScore) { best = m; bestScore = score }
  }
  return best
}

/**
 * 按会话分批：同一段对话（sid 相同）优先放一批，不切碎；单批超过 batchChars 才断。
 * 会话切换一定断批——两段不同对话揉在一起，场景分析卡会串。纯函数，测试用。
 */
export function groupBatches(chunks, batchChars = 9000) {
  const out = []
  let cur = null
  for (const c of chunks) {
    const size = String(c.text || '').length
    if (cur && c.sid === cur.sid && cur.chars + size <= batchChars) {
      cur.chunks.push(c)
      cur.chars += size
    } else {
      cur = { sid: c.sid || '', chunks: [c], chars: size }
      out.push(cur)
    }
  }
  return out
}

/**
 * 一天的成稿：粗筛 → 交给模型 → 校验 → 入册。
 * 只吃「从没处理过」的 raw 行（dg/ds 都没打的）；批次有字符上限，超出的行留到下一轮。
 * @returns {{day, mode, model, candidates, items, dropped, added, revised, dup}}
 */
export async function draftDay(day, { batchChars = 9000, timeoutMs = 0 } = {}) {
  const s = loadStoreSettings()
  if (!s) throw new Error('读不到 store.settings')
  const mode = s.distillMode === 'api' ? 'api' : 'local'
  const ep = resolveLlm(s)
  if (!ep.url) throw new Error('没配端点（llmProfiles 全空）')
  const key = ep.key
  const url = chatUrlOf(ep.url)
  const model = ep.model
  // 超时按端点是否在本机判断，不按 distillMode（切到远程 API 后不再给 120 秒白等）
  const isLocalEp = /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(ep.url)
  const timeout = Number(timeoutMs) || (isLocalEp ? 120000 : 60000)
  const recs = readRaw(day, { includeTagged: false, includeScanned: false })
  const chunks = []
  const seen = new Set()
  let chars = 0
  let capped = false
  for (const r of recs) {
    for (const raw of String(r.text).split(/(?<=[。！？!?；;\n])/)) {
      const c = raw.replace(/\s+/g, ' ').trim()
      if (c.length < 8 || c.length > 200) continue
      if (isCoarseNoise(c, r.role)) continue
      const norm = normWs(c).slice(0, 60)
      if (seen.has(norm)) continue
      seen.add(norm)
      if (chars + c.length > batchChars) { capped = true; break }
      chars += c.length
      chunks.push({ text: c, role: r.role, ts: r.ts, li: r.__i, sid: String(r.sid || '') })
    }
    if (capped) break
  }

  const out = { day, mode, model, candidates: chunks.length, items: 0, dropped: 0, added: 0, revised: 0, dup: 0, capped, batches: 0, analyzed: 0 }
  if (!chunks.length) return out

  const store = loadStore()
  const instruction = String(s.distillPrompt || '').trim() || DISTILL_INSTRUCTION
  const sys = `${instruction}\n\n${DISTILL_CONTRACT}`
  const analysisOn = s.analysisOn !== false
  const now = Date.now()
  const passedLi = []
  const sentChunks = []
  const cards = []

  for (const bc of groupBatches(chunks, batchChars)) {
    out.batches++
    // 库里已有条目的紧凑清单：让模型看见「这事已经记过」，同件事不重写、补全时复用 topic。
    // 每批重算一次——前一批成的条目，后一批就出现在清单里。
    const digestLines = store.memories
      .filter((m) => m.status === 'active')
      .slice(-60)
      .map((m) => `${m.factsKey ? m.factsKey.replace(/^topic\./, '') : m.category}｜${String(m.text).slice(0, 36)}`)
    const digest = digestLines.length ? `【库里已有】\n${digestLines.join('\n')}\n\n` : ''
    const linesText = bc.chunks.map((k, i) => `${i + 1}|${k.role === 'user' ? '用户' : 'AI'}|${k.text}`).join('\n')

    // 第一段：先看懂这段对话在做什么（失败退回直接提炼，不挡入册）
    let analysis = ''
    if (analysisOn) {
      try {
        analysis = await analyzeBatch(url, model, `${digest}${linesText}`, { key, noThink: ep.noThink, timeout })
        if (analysis) out.analyzed++
      } catch (e) {
        logLine(`draft: ${day} 第${out.batches}段场景分析失败（${e?.name === 'AbortError' ? '超时' : e?.message || e}），退回直接提炼`)
      }
    }
    // 第二段：分析卡 + 原文一起给成稿段，前因后果和标签有场景可依
    const batchText = analysis
      ? `${digest}【本段场景分析】\n${analysis}\n\n【本段原文】\n${linesText}`
      : `${digest}${linesText}`
    const items = await askDraft(url, model, sys, batchText, { key, noThink: ep.noThink, timeout })
    sentChunks.push(...bc.chunks)
    if (analysis) cards.push({ n: out.batches, sid: bc.sid, analysis, from: bc.chunks[0]?.ts, to: bc.chunks[bc.chunks.length - 1]?.ts })

    for (const it of items) {
      const statement = String(it?.statement || '').replace(/\s+/g, ' ').trim().slice(0, 160)
      if (!statement) { out.dropped++; continue }
      const quote = String(it?.quote || '').trim()
      const quoteNorm = normWs(quote)
      // 防编造硬门：引文归一化后不足 10 字（「嗯」「好的」这类碎片能命中任意原文）直接丢。
      // 允许跨句引用：模型常从连续叙述里摘一句，逐 chunk 找会把它全丢——归一化拼接后仍是原文子串，编造照样过不了。
      let src = quoteNorm.length >= 10 ? bc.chunks.find((k) => normWs(k.text).includes(quoteNorm)) : null
      if (!src && quoteNorm.length >= 10 && bc.chunks.map((k) => normWs(k.text)).join('').includes(quoteNorm)) {
        src = bc.chunks.find((k) => normWs(k.text).includes(quoteNorm.slice(0, 12))) || bc.chunks[0]
      }
      let quoteFix = ''
      if (!src && quoteNorm.length >= 10) {
        // 引文被模型改写（方法论链常栽在这）：按 2-gram 相似度找最接近的 chunk，≥0.6 就以那行原文作证据挂上，条目保留
        let best = null, bestScore = 0
        for (const k of bc.chunks) {
          const s = similarity(normWs(k.text).slice(0, 60), quoteNorm)
          if (s > bestScore) { bestScore = s; best = k }
        }
        if (best && bestScore >= 0.6) {
          src = best
          quoteFix = best.text.slice(0, 60)
          logLine(`draft: ${day} quote 被改写→近似挂原文(${bestScore.toFixed(2)})：${statement.slice(0, 30)}`)
        }
      }
      if (!src) {
        out.dropped++
        logLine(`draft: ${day} 丢一条（${quoteNorm.length < 10 ? `引文太短(${quoteNorm.length}字<10)` : 'quote 没在原文命中'}：${statement.slice(0, 40)}）`)
        continue
      }
      out.items++
      passedLi.push(src)
      const type = String(it?.type || 'fact').trim()
      const category = (type === 'experience' || type === 'preference' || type === 'event') ? type
        : (type === 'decision' || type === 'agreement' ? 'agreement' : 'fact')
      const tags = Array.isArray(it?.tags) ? it.tags.map((x) => String(x).slice(0, 16)).filter(Boolean).slice(0, 6) : []
      const topicNorm = normTopic(it?.topic)
      // topic 里带具体数值就丢掉主题键（值一变会并排出新键）——退回内容去重
      const factsKey = topicNorm && !/\d/.test(topicNorm) ? `topic.${topicNorm}` : null
      const importance = pickImportance(category, src.role, tags)
      const input = {
        text: statement,
        category,
        importance,
        factsKey,
        tags: ['distill', ...tags],
        source: 'distill',
        sourceRef: `draft:${day}`,
        cause: String(it?.cause || '').trim().slice(0, 80) || undefined,
        consequence: String(it?.consequence || '').trim().slice(0, 120) || undefined,
        outcome: (category === 'experience' || category === 'event') && ['worked', 'failed', 'mixed'].includes(String(it?.outcome || '').trim()) ? String(it?.outcome || '').trim() : undefined,
        quote: (quoteFix || quote).slice(0, 60) || undefined,
      }
      // 同 topic：走修订链（不靠 addMemory 按分类兜底——fact 类同键会并排入库）
      if (factsKey) {
        const prev = store.memories.find((m) => m.factsKey === factsKey && m.status === 'active')
        if (prev) {
          const r = reviseMemory(store, prev, input)
          if (r.revised) out.revised++
          else out.dup++
          continue
        }
      }
      // 内容 sha 精确重复（归一化正文同 fingerprint）：跳过
      if (findDuplicate(store, statement)) { out.dup++; continue }
      // 说法不同但讲的是同一件事（相似度 ≥0.25 且共享标签）：并到旧条，不让同一件事在库里长成两三条
      const near = findSimilar(store, statement, tags)
      if (near) {
        const r2 = reviseMemory(store, near, input)
        if (r2.revised) out.revised++
        else out.dup++
        continue
      }
      const r = addMemory(store, input)
      if (r.added) out.added++
      else out.dup++
    }
  }

  saveStore(store)
  // 进过成稿的行打 dg；ds 只打真送进批次的行——被批次上限挡住的下一轮还要读（不打标，否则余料静默沉没到 cleanup 被删）
  markTagged(day, passedLi, now, [...new Set(sentChunks.map((k) => k.li).filter(Number.isInteger))])
  if (cards.length) writeAnalysis(day, cards)
  logLine(`draft: ${day} ${mode}/${ep.name || ep.id || 'ep'}(${model}) 候选 ${chunks.length}（${out.batches}段） → 成稿 ${out.items}｜丢 ${out.dropped}｜入 ${out.added}｜修 ${out.revised}｜重 ${out.dup}｜场景分析 ${out.analyzed}${capped ? '｜批次到上限，余量下一轮' : ''}`)
  return out
}

/** 场景分析卡落盘：distill/analysis-<day>.md，按段追加，供回看；写失败不影响入册 */
function writeAnalysis(day, cards) {
  try {
    ensureDir(DISTILL_DIR)
    const file = join(DISTILL_DIR, `analysis-${day}.md`)
    const timeOf = (ms) => (ms ? new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }) : '')
    const lines = [`# 场景分析 ${day}（${cards.length} 段）`, '']
    for (const c of cards) {
      lines.push(`## 第${c.n}段 ${timeOf(c.from)}–${timeOf(c.to)}${c.sid ? ` · ${c.sid.slice(-8)}` : ''}`, '', c.analysis, '')
    }
    appendFileSync(file, lines.join('\n') + '\n', 'utf8')
  } catch { /* 分析卡写不进去不影响入册 */ }
}
/** 异步包装（fire-and-forget，不返结果）：采集轮结束冲一批；失败只记日志，绝不影响采集 */
export function requestDraft(day) {
  draftDay(day)
    .catch((e) => logLine(`draft: ${day} 失败（${e?.name === 'AbortError' ? `超时` : e?.message || e}），不影响采集`))
}


/** 读 store.settings（只读这几个键，避免循环依赖 store 的完整 loadStore） */
function loadStoreSettings() {
  try {
    const file = join(HUB_DIR, 'store.json')
    if (!existsSync(file)) return null
    const j = JSON.parse(readFileSync(file, 'utf8'))
    return j?.settings || null
  } catch { return null }
}

/** distill.js 里没有自己的 log，挂到 HUB_DIR 的 log 文件（与 host.js 的 log 同一份） */
function logLine(msg) {
  try {
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    appendFileSync(join(HUB_DIR, 'memory-hub.log'), `[${ts}] ${msg}\n`, 'utf8')
  } catch { /* 日志写不进去就算了 */ }
}
