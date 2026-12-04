/**
 * lib/store.js —— 统一记忆总账
 * ============================================================================
 * 🔴 设计要点
 *  1) 单一权威库：$DSH_HOME/memory-hub/store.json。全局作用域，不随 session/workspace 切分。
 *  2) 唯一写者：只有本插件写。fish-memory / 灵枢 / soul-md 一律只读导入，绝不回写。
 *  3) 原子写：先写 .tmp 再 rename，避免半个 JSON 落盘把总账写废。
 *  4) 每条记忆自带 fingerprint（归一化正文的 hash），导入去重靠它 + 相似度兜底。
 * ============================================================================
 */
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync,
  copyFileSync, readdirSync, appendFileSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'

export const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
export const HUB_DIR = join(DSH_HOME, 'memory-hub')
export const STORE_PATH = join(HUB_DIR, 'store.json')
export const IMPORT_LOG = join(HUB_DIR, 'import.log')

const SCHEMA_VERSION = 2

// ---------------------------------------------------------------------------
// 两层结构（2026-11-13 用户要求：长期记忆 + 短期记忆短期记忆，像硬盘和内存条）
//   short = 短期记忆：新东西先进这儿，有强度、会按遗忘曲线衰减、被用到就增强
//   long  = 长期：比短期慢得多，但同样走遗忘曲线（2026-11-14 起）
//   转正（巩固）条件：复用够多次 或 强度够高 → short 提为 long
//   遗忘：强度掉到底 → status='faded'（不是归档，归档是人为的）
//   长期沉底 → 进「沉底层」，仍可被检索命中并复活；不删任何东西
// ---------------------------------------------------------------------------
export const TIER = { SHORT: 'short', LONG: 'long' }

export const TIER_RULES = {
  /** 短期强度半衰期（天）：7 天掉到 37%，约 20 天掉到 6% */
  tauDays: 7,
  /** 强度到这儿就够格转正 */
  consolidateStrength: 0.85,
  /** 复用次数到这儿也够格转正（重复出现＝重要） */
  consolidateHits: 3,
  /** 强度掉到这以下算忘了 */
  fadeBelow: 0.12,
  /** 重要度到这儿直接进长期，不经过短期记忆 */
  directToLong: 0.75,
  /**
   * 转正要等这么久（天）。刚写进来的东西强度必然是满的，
   * 不设这道闸，所有新记忆一出生就直接转正，短期记忆等于不存在。
   */
  consolidateMinAgeDays: 1,

  // ---- 长期层的衰减：慢，但不是不衰减 ----
  /**
   * 长期强度半衰期基数（天）。短期记忆是 7 天，长期 180 天——慢约 25 倍。
   * 为什么不是 Infinity：一条「长期」记忆如果三年再没被想起，
   * 它和没有的区别只剩占位。让它慢慢沉下去，但沉得足够慢：
   * 重要度 0.65 的长期记忆 tau≈180×1.185≈213 天，两年后仍有约 0.03。
   */
  longTauDays: 180,
  /**
   * 长期掉到这以下算「沉底」。比短期记忆的 0.12 更低：
   * 长期层就算很淡了也还有一层底子在，只有几乎归零才进沉底。
   */
  longFadeBelow: 0.05,
  /**
   * 沉底闸：不到这个年龄的长期记忆，强度再低也绝不进沉底。
   * 没有这道闸，把老数据从「不衰减」切到「也衰减」的那一瞬间，
   * 所有陈年条目强度都是按旧规则算的 1.0→按新规则重算直接见底，
   * 一次 tidy 就能把整个长期库清空。30 天足够让真正常用的先被想起。
   */
  longFadeMinAgeDays: 30,
  /**
   * 沉底里被检索命中、要复活所需的强度门槛。
   * 命中本身会加 hits / 刷 lastHitAt，但沉底里躺太久的那条即使被命中，
   * 算出来的强度也可能还是极低（age 太大）。0.35 的意思是：
   * 只是「碰巧撞上关键词」不算复活，得它真的还在够得着的地方。
   */
  longReviveStrength: 0.35,
}

/** 短期记忆要「被想起过」才够格转正（纯强度不算） */
const STABLE_CATEGORIES = ['identity', 'agreement', 'stable_profile']

/**
 * 分类白名单（2026-11-14 用户要求加「喜好」和「经验」两个维度，并在面板上各成一个栏目）。
 * ---------------------------------------------------------------------------
 * 为什么要有这张表：以前 category 是自由字符串，写错一个字（preferences / experience_）
 * 就成了一个谁也看不见的野分类 —— 面板上不显示、词云里也没有，条目等于掉进洞里。
 * 现在改条、加条都过这张表；表里没有的，一律拒掉而不是默默存下来。
 *
 * 两层归类：
 *   fact 事实 / event 事件 / task 任务 —— 记录「发生了什么」
 *   preference 喜好 / experience 经验 —— 记录「用户是什么样的人」，这两个是长期画像的来源，
 *     所以面板上单独成栏，不被几千条 event 淹掉。
 *   identity 身份 / agreement 约定 / stable_profile 长期画像 —— 骨架，直接进长期
 */
export const CATEGORIES = {
  preference: '喜好',
  experience: '经验',
  fact: '事实',
  event: '事件',
  task: '任务',
  identity: '身份',
  agreement: '约定',
  stable_profile: '长期画像',
}

/** 面板上单独成栏的那两类：用户亲自要求的两根柱子 */
export const PROFILE_CATEGORIES = ['preference', 'experience']

/** 是否是合法分类 */
export function isValidCategory(cat) {
  return Object.prototype.hasOwnProperty.call(CATEGORIES, String(cat || ''))
}

/** 空库骨架 */
export function emptyStore() {
  return {
    version: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    memories: [],
    imports: {},   // { [sourceName]: { at, count, added, dup } }
    settings: {
      // 注入模式：off 不注入 / digest 只注入摘要 / auto 按相关度注入
      injectMode: 'off',
      digestMaxChars: 300,
      autoMaxItems: 6,
      autoMaxChars: 900,
      // 每轮自动遗忘/巩固的间隔（分钟）；0 = 关掉定时器
      tidyIntervalMin: 30,
      // 注入时短期记忆最多占多少条（工作集，别把上下文撑爆）
      shortMaxItems: 4,
      // 「我是谁」层：off 不注入 / digest 注入骨架（默认）/ full 注入全文。
      // soul-md 还活着时一律不注（它已经在注完整人设卡，重复注入会打架）。
      selfMode: 'digest',
      selfMaxChars: 1200,
      // 原话采集：把每轮对话原样落到 HUB_DIR/raw/YYYY-MM-DD.jsonl。
      // 这是「事后判断」的原料，默认开 —— 检索当场判断不出来，靠它兜底。
      collectRaw: true,
      // 自动蒸馏：定时把「还没炼过的天」压成 HUB_DIR/distill/YYYY-MM-DD.md。
      autoDistill: true,
      // 自动灌库：炼完把摘要里过线的条目收进记忆库（2026-11-14 加，默认开）。
      // 只炼不灌会让整条链路停在半截——摘要没人看，记忆库永远不涨。
      autoAbsorb: true,
      // 入库分数线（distill 打分为基准，2.0 起步）／每天最多收几条／只收用户的话
      absorbMinScore: 2.0,
      absorbMaxItems: 20,
      absorbUserOnly: false,
      // 已经灌过的天（幂等记账）。为空时由 absorbDigests 自动初始化。
      absorbedDays: [],
      // 原料保留天数（进摘要的才删）／扫过但没选上的句子兜底保留天数／摘要保留天数
      rawKeepDays: 3,
      rawUntaggedDays: 60,
      distillKeepDays: 180,
      // ---- 画像沉淀（2026-11-15 用户要的「写回去」机制）----
      // 规则从现有记忆里挖「像喜好 / 像经验」的句子，先放进待确认队列（refract.json），
      // 人工确认了才写进画像两栏。默认只挖不写 —— 挖错了最多是多一条待确认，无损。
      refractOn: true,
      // 候选分数线：打分是关键词信号 + 长度 + 修订次数的加权和，1.5 起步（有信号才提）
      refractMinScore: 1.5,
      // 一次最多留几条候选：待确认区是让人看的，堆一百条就等于没有
      refractMaxItems: 10,
      // 自动转正：默认关。开了就是不确认直接写进画像 —— 那是垃圾进画像的唯一入口。
      refractAutoAbsorb: false,
      // ---- 处理模型兜底端点（旧字段）：端点池 profiles 为空时按这两项合成默认本地端点 ----
      llmDigestModel: 'qwen3.5:9b',
      llmDigestUrl: 'http://127.0.0.1:11434',
      // 云端/第三方接口的密钥；留空就不带 Authorization（本地 ollama 不需要）
      llmApiKey: '',
      // ---- 对话提炼成稿（2026-12-02 重构，见 yunji-distill-refactor-spec.md）----
      // 三段流水线：规则粗筛 → LLM 成稿 → 校验入册（lib/distill.js draftDay）。
      // local = 本地小模型成稿，每轮采集结束异步冲一批；api = 网络 API 成稿，攒满轮数开一批。
      distillMode: 'local',
      // 轮数闸：api 档攒多少新采集轮开一批；local 档每几轮冲一次（默认 1＝每轮）
      distillRoundsApi: 10,
      distillRoundsLocal: 1,
      // 提炼提示词：填了替换内置提示词的「提炼指令」段；「格式契约」段永远由代码追加
      distillPrompt: '',
      // 两段式提炼（2026-12-03 用户要的）：先场景分析，再抽条目；关掉退回直接提炼
      analysisOn: true,
      // 网络 API 档专属端点：OpenAI 兼容 chat/completions 的 base（或完整 …/chat/completions）、模型、密钥
      llmApiUrl: '',
      llmApiModel: '',
      // ---- 成稿轮账（内部计数，成稿成功后重置/更新）----
      // distillRoundCount：距上次成稿的新采集轮数；distillLastDraftDay：上次成稿的日期（跨日兜底用）
      distillRoundCount: 0,
      distillLastDraftDay: '',
      // 关掉思考模式：thinking 模型（qwen3.5 等）不关会先想几千 token。
      // 实测 8 句 96.7s → 0.6s。接口不认这个字段时可以关掉。
      llmNoThink: true,
      // ---- 端点池（2026-12-02 用户要的：地址/模型/key 可存多套、随时切）----
      // 每项 { id, name, url, model, key, noThink }。
      // distillMode 从此只管「成稿节奏」（每轮 vs 攒轮），用哪套端点由 llmActiveProfile 决定。
      llmProfiles: [],
      llmActiveProfile: '',
    },
  }
}

/**
 * 端点池兜底：profiles 为空时，把旧的两个端点字段（llmDigestUrl/Model、llmApiUrl/Model/Key）
 * 合成两条固定 id 的配置，并让 llmActiveProfile 指向旧行为对应的那条。
 * 固定 id + 空时只读不写 = 幂等：同一份 store 每次读出来都一样，不会每次 tick 换一个 id。
 */
export function ensureLlmProfiles(s) {
  if (!s || typeof s !== 'object') return s
  if (Array.isArray(s.llmProfiles) && s.llmProfiles.length) return s
  const localUrl = String(s.llmDigestUrl || '').trim()
  const localModel = String(s.llmDigestModel || '').trim()
  const apiUrl = String(s.llmApiUrl || '').trim()
  const apiModel = String(s.llmApiModel || '').trim()
  const noThink = s.llmNoThink !== false
  const list = []
  if (localUrl || localModel) {
    list.push({ id: 'legacy-local', name: '本地 ollama', url: localUrl || 'http://127.0.0.1:11434', model: localModel || 'qwen3.5:9b', key: '', noThink })
  }
  if (apiUrl || apiModel) {
    list.push({ id: 'legacy-api', name: '网络 API', url: apiUrl, model: apiModel, key: String(s.llmApiKey || ''), noThink })
  }
  if (!list.length) {
    list.push({ id: 'legacy-local', name: '本地 ollama', url: 'http://127.0.0.1:11434', model: 'qwen3.5:9b', key: '', noThink })
  }
  s.llmProfiles = list
  const cur = String(s.llmActiveProfile || '').trim()
  if (!cur || !list.some((p) => p.id === cur)) {
    const api = list.find((p) => p.id === 'legacy-api')
    s.llmActiveProfile = s.distillMode === 'api' && api ? 'legacy-api' : list[0].id
  }
  return s
}

function ensureDir() {
  if (!existsSync(HUB_DIR)) mkdirSync(HUB_DIR, { recursive: true })
}

/** 读总账；不存在返回空骨架。损坏时备份后返回空骨架，绝不静默丢数据。 */
export function loadStore() {
  ensureDir()
  if (!existsSync(STORE_PATH)) return emptyStore()
  let raw
  try {
    raw = readFileSync(STORE_PATH, 'utf8')
  } catch (e) {
    // 🔴 读不到 ≠ 没数据。文件明明存在却读不出来（权限/占用/IO），必须留证，
    //    否则返回空库后下次 saveStore 会把整库覆盖成空的。
    rescueCorrupt(`store 读取失败（文件存在但读不出）：${e?.message || e}`)
    return emptyStore()
  }
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object') {
      rescueCorrupt('store 解析结果不是对象')
      return emptyStore()
    }
    if (!Array.isArray(data.memories)) data.memories = []
    if (!data.imports || typeof data.imports !== 'object') data.imports = {}
    if (!data.settings) data.settings = emptyStore().settings
    else data.settings = { ...emptyStore().settings, ...data.settings }
    // 端点池为空时从旧的两个端点字段合成，读时幂等补（不落盘，等用户保存时才写）
    data.settings = ensureLlmProfiles(data.settings)
    if (data.version !== SCHEMA_VERSION) migrateStore(data)
    return data
  } catch (e) {
    rescueCorrupt(`store 解析失败：${e?.message || e}`)
    return emptyStore()
  }
}

/** 损坏/读失败 → 留证 + 空库（备份失败也不阻断，只是没证据） */function rescueCorrupt(reason) {
  try {
    const bak = STORE_PATH + '.corrupt-' + Date.now()
    copyFileSync(STORE_PATH, bak)
    appendLog(`${reason}，已备份到 ${bak}`)
  } catch (e) {
    appendLog(`${reason}，且备份失败：${e?.message || e}`)
  }
}

/**
 * v1 → v2 迁移：老数据（没有 tier 字段）一律视为长期记忆。
 * 理由是它们已经被人审阅/使用过，等于已经巩固；进短期记忆再衰减一遍没意义。
 */
function migrateStore(data) {
  let touched = 0
  for (const m of data.memories) {
    if (!m.tier) {
      m.tier = TIER.LONG
      m.consolidatedAt = m.consolidatedAt || m.updatedAt || m.createdAt || new Date().toISOString()
      m.hits = m.hits || 0
      m.lastHitAt = m.lastHitAt || m.createdAt || null
      touched++
    }
  }
  data.version = SCHEMA_VERSION
  try {
    saveStore(data)
    appendLog(`migrated v1→v2：${touched} 条补上 tier=long`)
  } catch {}
  return data
}

/**
 * 原子写。
 * 🔴 空库拦截：待写 memories 为空、而磁盘上现有非空 → 拒绝写入并留证。
 *    这是防"读失败返回空库 → 立刻 saveStore 覆盖原库"这条链的最后一道闸。
 *    真要清空请显式传 allowEmpty: true（当前没有任何合法清空入口）。
 */
export function saveStore(store, { allowEmpty = false } = {}) {
  ensureDir()
  const incoming = Array.isArray(store?.memories) ? store.memories.length : 0
  if (incoming === 0 && !allowEmpty) {
    let onDisk = 0
    try {
      if (existsSync(STORE_PATH)) {
        const cur = JSON.parse(readFileSync(STORE_PATH, 'utf8'))
        onDisk = Array.isArray(cur?.memories) ? cur.memories.length : 0
      }
    } catch { onDisk = 0 }
    if (onDisk > 0) {
      appendLog(`拒绝以空库覆盖：磁盘上现有 ${onDisk} 条记忆，本次写入被拦下`)
      const err = new Error(`refusing to overwrite ${onDisk} memories with an empty store`)
      err.code = 'EMPTY_OVERWRITE'
      throw err
    }
  }
  store.updatedAt = new Date().toISOString()
  const tmp = STORE_PATH + '.tmp-' + process.pid
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
  renameSync(tmp, STORE_PATH)
  return true
}

export function appendLog(line) {
  try {
    ensureDir()
    appendFileSync(IMPORT_LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {}
}

/** 正文归一化：去空白、去标点差异、小写（中文不受影响） */
export function normalize(text) {
  return String(text || '')
    .replace(/\s+/g, '')
    .replace(/[，。！？、；：""''（）【】《》…—~～]/g, '')
    .toLowerCase()
    .trim()
}

export function fingerprint(text) {
  return createHash('sha1').update(normalize(text)).digest('hex').slice(0, 16)
}

/** 字符级 Jaccard 相似度（中文按 2-gram），给去重兜底用 */
export function similarity(a, b) {
  const ga = grams(normalize(a))
  const gb = grams(normalize(b))
  if (!ga.size || !gb.size) return 0
  let inter = 0
  for (const g of ga) if (gb.has(g)) inter++
  return inter / (ga.size + gb.size - inter)
}

function grams(s) {
  const set = new Set()
  if (s.length < 2) { if (s) set.add(s); return set }
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
  return set
}

/** 找已有同条（指纹一致直接命中；否则相似度 >= 0.86 视为同条） */
export function findDuplicate(store, text) {
  const fp = fingerprint(text)
  for (const m of store.memories) {
    if (m.fingerprint === fp) return m
  }
  for (const m of store.memories) {
    if (similarity(m.text, text) >= 0.86) return m
  }
  return null
}

let seq = 0
export function newId() {
  seq = (seq + 1) % 1000
  return `mh_${Date.now().toString(36)}_${seq.toString(36).padStart(2, '0')}`
}

// ---------------------------------------------------------------------------
// 强度（维护量）：记忆的「新鲜度 × 复用次数」，决定它还在不在短期记忆里
//   强度不进衰减存储，每次现算，免得定时器没跑就不准
// ---------------------------------------------------------------------------

/** 距今多少天 */
function ageDays(iso, now = Date.now()) {
  const t = new Date(iso || 0).getTime()
  if (!Number.isFinite(t)) return 999
  return Math.max(0, (now - t) / 86400000)
}

/**
 * 当前强度 0~1。
 *   exp(-age/tau) 是遗忘曲线；tau 随重要度拉长（重要的事忘得慢）；
 *   hits 每多一次多存一段（复用＝重新巩固）；lastHitAt 是重新起算的锚点。
 *   2026-11-14：长期层也走同一条曲线，只是 tau 换成 longTauDays（180 天）。
 *   以前 long 一律当 1.0，等于永不衰减，那些条目其实只是一直占着注入位。
 */
export function strengthOf(m, now = Date.now()) {
  if (!m) return 0
  const anchor = m.lastHitAt || m.createdAt
  const imp = typeof m.importance === 'number' ? m.importance : 0.5
  // 半衰期：短期 4.2~10.5 天，长期 108~270 天（imp 0~1 时）
  const baseTau = effectiveTier(m) === TIER.LONG ? TIER_RULES.longTauDays : TIER_RULES.tauDays
  const tau = baseTau * (0.6 + imp * 0.9)
  const decayed = Math.exp(-ageDays(anchor, now) / tau)
  // 复用加成：0 次 1.0、1 次 1.18、2 次 1.36、3 次起 1.55 封顶
  const boost = 1 + 0.18 * Math.min(m.hits || 0, 3)
  return Math.max(0, Math.min(1, decayed * boost))
}

/** 是否够格从短期转长期 */
export function shouldConsolidate(m, now = Date.now()) {
  if (!m || m.tier !== TIER.SHORT) return false
  const hits = m.hits || 0
  // 反复出现＝重要，这一条不受年龄限制
  if (hits >= TIER_RULES.consolidateHits) return true
  // 只靠「记得牢」转正：得被想起过、还得沉淀过，否则新条目一出生就转正
  if (hits < 1) return false
  if (ageDays(m.createdAt, now) < TIER_RULES.consolidateMinAgeDays) return false
  return strengthOf(m, now) >= TIER_RULES.consolidateStrength
}

/** 按内容判断新条目该进哪一层 */
export function initialTier(input) {
  const cat = String(input?.category || 'fact')
  const imp = typeof input?.importance === 'number' ? input.importance : 0.5
  if (STABLE_CATEGORIES.includes(cat)) return TIER.LONG
  if (imp >= TIER_RULES.directToLong) return TIER.LONG
  return TIER.SHORT
}

/**
 * 加一条记忆。重复则返回 { added:false, existing }，重复本身会增强强度。
 * @param {object} store
 * @param {{text:string, category?:string, importance?:number, factsKey?:string, tags?:string[],
 *          source?:string, sourceRef?:string, createdAt?:string, tier?:string}} input
 */
export function addMemory(store, input) {
  const text = String(input?.text || '').trim()
  if (!text) return { added: false, reason: 'empty' }
  // 负边界（2026-11-16 从灵枢移植）：一条记忆除了「什么时候想起它」，
  // 还该有「什么时候不算数」。没有例外说明的约定/经验，检索命中后会被
  // 当成处处适用的通则 —— 实测 26 条 agreement/identity 里只有 15% 带限定句。
  // exceptions 存的是可读字符串列表（如「临时排查时不适用」），检索命中时随行展示。
  const exceptions = Array.isArray(input?.exceptions)
    ? input.exceptions.map((s) => String(s).trim()).filter(Boolean).slice(0, 8)
    : []

  // 经验修订链（2026-11-14 用户定）：
  // 「同一件事反复想明白，就写到原来那条上，旧版留着」——
  // 所以「经验」撞上同一个 factsKey 时不再新开一条把旧条标成 superseded，
  // 而是**原地改写**：旧正文进 revisions，版本号 +1，改过一次就进长期。
  // 其它分类保持原语义（喜好变了就是变了，旧的埋在历史里是对的）。
  const revKey = String(input?.factsKey || '').trim()
  if (revKey) {
    const prev = store.memories.find((m) => m.factsKey === revKey && m.status === 'active')
    const catIn = String(input?.category || '').trim()
    // 画像两栏（喜好 / 经验）都走修订链：
    //   经验是「同一件事想得更明白了」，喜好是「越看越清楚自己偏爱什么」——
    //   两者都是同一事物长出新版本，不是换了一个人。
    //   事实/事件/约定保持 supersede 语义：旧值作废就是作废，不该再被想起。
    if (prev && (PROFILE_CATEGORIES.includes(prev.category) || PROFILE_CATEGORIES.includes(catIn))) {
      return reviseMemory(store, prev, input)
    }
  }

  const dup = findDuplicate(store, text)
  if (dup) {
    // 重复出现＝被再次想起一次：加一次命中，可能就此转正
    dup.hits = (dup.hits || 0) + 1
    dup.lastHitAt = new Date().toISOString()
    if (typeof input.importance === 'number') {
      dup.importance = Math.max(dup.importance || 0, Math.min(1, input.importance))
    }
    // 撞上的是一条已经沉底（沉底）的记忆：不能只加 hits 就返回。
    // 那样调用方会回「这条已经记过了」，而它在面板上根本看不见 —— 等于
    // 用户说要记住的这句话被静默吞掉了。同一件事说第二遍是最正常的行为，
    // 所以这里直接把它捞回 active：重新被想起，就是它重新值得占用注入位的证据。
    if (dup.status === 'faded') {
      dup.status = 'active'
      dup.tier = dup.fadedTier === TIER.SHORT ? TIER.SHORT : TIER.LONG
      dup.revivedAt = dup.lastHitAt
      dup.updatedAt = dup.lastHitAt
      delete dup.fadedAt
      delete dup.fadedTier
      return { added: false, existing: dup, promoted: false, revived: true }
    }
    const promoted = maybeConsolidate(dup)
    return { added: false, existing: dup, promoted }
  }

  const now = new Date().toISOString()
  // 分类过白名单：写错的分类名（preferences / experience_）会变成一个
  // 面板上永远看不见的野分类 —— 条目等于掉进洞里。认不出来就退回 fact，
  // 宁可归错筐，也不要静默丢一条记忆。
  const catIn = String(input.category || '').trim()
  const category = CATEGORIES[catIn] ? catIn : 'fact'
  const rec = {
    id: newId(),
    text,
    fingerprint: fingerprint(text),
    category,
    importance: typeof input.importance === 'number' ? input.importance : 0.5,
    tier: input.tier || initialTier(input),
    factsKey: input.factsKey || null,
    tags: Array.isArray(input.tags) ? input.tags.slice(0, 12) : [],
    source: input.source || 'manual',
    sourceRef: input.sourceRef || null,
    createdAt: input.createdAt || now,
    updatedAt: now,
    status: 'active',
    supersededBy: null,
    hits: 0,
    lastHitAt: null,
    consolidatedAt: null,
    // 画像两栏（喜好/经验）的成长轨迹：v1 是初版，每改一次 +1，旧正文进 revisions。
    // 其它分类也留着这两个字段（统一形状，面板不用分支判断）。
    revision: 1,
    revisions: [],
    lastRevisedAt: null,
    exceptions,
    // 成稿契约附加字段（2026-12-02 spec §2）：前因/后果/原文摘句。
    // 旧条目没这些字段照常工作：渲染按 text 兜底，检索不受影响。
    cause: input.cause ? String(input.cause) : null,
    consequence: input.consequence ? String(input.consequence) : null,
    quote: input.quote ? String(input.quote) : null,
    // 调整结果（2026-12-02 细粒度成稿）：worked 有效 / failed 失败回退 / mixed 部分有效。
    // 只有「做了某次调整」类条目才有这个值；纯事实/偏好条目留 null。
    outcome: input.outcome ? String(input.outcome) : null,
  }

  // factsKey 同键 → 旧条标记被取代（值变了，旧版本留着可恢复）
  if (rec.factsKey) {
    for (const m of store.memories) {
      if (m.factsKey === rec.factsKey && m.status === 'active') {
        m.status = 'superseded'
        m.supersededBy = rec.id
        m.updatedAt = now
      }
    }
  }

  store.memories.push(rec)
  return { added: true, record: rec }
}

/** 修订链最多留多少版旧正文 */
const MAX_REVISIONS = 20

/**
 * 原地改写一条画像型记忆（喜好 / 经验）。
 * ---------------------------------------------------------------------------
 * 为什么不是新开一条 + 把旧条标 superseded：
 *   取代的语义是「旧值作废，别再想起它」；而经验是「同一件事我想得更明白了」，
 *   旧版不是错的，是被验证过的上一级台阶 —— 它该留着，而且该看得到。
 *   所以旧正文压进 revisions，版本号 +1，正文原地换掉。
 *
 * 改过一次（revision >= 2）就直接进长期：
 *   反复修订过的结论已经被生活验证过，不该再丢进短期记忆等它衰减。
 *
 * @returns {{added:false, existing:object, revised:boolean, revision:number, promoted:boolean}}
 */
export function reviseMemory(store, m, input) {
  const text = String(input?.text || '').trim()
  if (!text) return { added: false, reason: 'empty' }
  const now = new Date().toISOString()

  // 正文没变（含只改标点/空白）→ 不算一次修订，只当又被想起了一次
  if (normalize(text) === normalize(m.text)) {
    m.hits = (m.hits || 0) + 1
    m.lastHitAt = now
    m.updatedAt = now
    if (typeof input.importance === 'number') {
      m.importance = Math.max(m.importance || 0, Math.min(1, input.importance))
    }
    const promoted = maybeConsolidate(m)
    return { added: false, existing: m, revised: false, revision: m.revision || 1, promoted }
  }

  if (!Array.isArray(m.revisions)) m.revisions = []
  if (typeof m.revision !== 'number' || m.revision < 1) m.revision = 1
  // 旧正文入档：带上它当时的版本号和时间，成长轨迹才读得出来
  m.revisions.push({
    revision: m.revision,
    text: m.text,
    at: m.updatedAt || m.createdAt || now,
    source: m.source || null,
    ...(input?.note ? { note: String(input.note) } : {}),
  })
  if (m.revisions.length > MAX_REVISIONS) m.revisions = m.revisions.slice(-MAX_REVISIONS)

  m.revision += 1
  m.text = text
  m.fingerprint = fingerprint(text)
  m.updatedAt = now
  m.lastRevisedAt = now
  m.hits = (m.hits || 0) + 1
  m.lastHitAt = now
  // 负边界随正文一起修订：新版正文配新例外，旧例外不作数（它们讲的是旧正文）
  if (Array.isArray(input?.exceptions)) {
    m.exceptions = input.exceptions.map((s) => String(s).trim()).filter(Boolean).slice(0, 8)
  }
  // 成稿契约的附加字段随正文一起修订（2026-12-02 spec §2；旧条目没这些字段，不受影响）
  if (Array.isArray(input?.tags)) {
    m.tags = input.tags.map((s) => String(s).trim()).filter(Boolean).slice(0, 12)
  }
  if (input?.cause) m.cause = String(input.cause)
  if (input?.consequence) m.consequence = String(input.consequence)
  if (input?.quote) m.quote = String(input.quote)
  if (input?.outcome) m.outcome = String(input.outcome)
  // 改了分类就跟着改（面板上从「事实」挪进「经验」走的就是这条路）
  const catIn = String(input?.category || '').trim()
  if (catIn && CATEGORIES[catIn] && catIn !== 'fact') m.category = catIn
  // 重要度：取三者最大 —— 旧值、本次传入、以及「改得越多越重要」的生长项
  const grow = 0.5 + 0.12 * (m.revision - 1)
  m.importance = Math.max(m.importance || 0.5, typeof input.importance === 'number' ? input.importance : 0, grow)
  m.importance = Math.min(1, m.importance)

  // 修订过就进长期：这种结论不该在短期记忆里靠 hits 熬
  let promoted = false
  if (m.revision >= 2 && effectiveTier(m) === TIER.SHORT) {
    m.tier = TIER.LONG
    m.consolidatedAt = m.consolidatedAt || now
    promoted = true
  }
  m.importance = Math.max(m.importance, m.tier === TIER.LONG ? 0.65 : m.importance)

  return { added: false, existing: m, revised: true, revision: m.revision, promoted }
}

/**
 * 合体：把几条撞车的记忆并成一条，其余作为历史版本收进 revisions。
 * ---------------------------------------------------------------------------
 * 用在「同一个人被记了三遍，角度不同」这种场合 —— 单条都不完整，
 * 但也不该三条并排占三个注入位。被并掉的条不是被删除，是降级成历史，
 * 面板上仍能翻到（status=superseded + mergedFrom 指回主条）。
 *
 * @param {object} store
 * @param {string[]} ids 要合并的记忆 id，第一条（或 opts.into）当主条
 * @param {{text?:string, into?:string, importance?:number}} opts
 */
export function mergeMemories(store, ids, opts = {}) {
  const list = (Array.isArray(ids) ? ids : [ids])
    .map((id) => getMemory(store, String(id || '')))
    .filter((m) => m && m.status === 'active')
  // 去重（同一个 id 传两次不该当两条）
  const uniq = []
  for (const m of list) if (!uniq.includes(m)) uniq.push(m)
  if (uniq.length < 2) return { ok: false, error: '至少要有两条能合并的 active 记忆' }

  const primary = (opts.into && uniq.find((m) => m.id === opts.into)) || uniq[0]
  const others = uniq.filter((m) => m !== primary)
  const now = new Date().toISOString()

  if (!Array.isArray(primary.revisions)) primary.revisions = []
  if (typeof primary.revision !== 'number' || primary.revision < 1) primary.revision = 1

  for (const o of others) {
    primary.revisions.push({
      revision: primary.revision,
      text: o.text,
      at: o.updatedAt || o.createdAt || now,
      source: o.source || null,
      mergedFrom: o.id,
    })
    primary.revision += 1
    o.status = 'superseded'
    o.supersededBy = primary.id
    o.updatedAt = now
    primary.importance = Math.max(primary.importance || 0.5, o.importance || 0.5)
    if (!primary.factsKey && o.factsKey) primary.factsKey = o.factsKey
  }
  if (primary.revisions.length > MAX_REVISIONS) primary.revisions = primary.revisions.slice(-MAX_REVISIONS)

  if (typeof opts.text === 'string' && opts.text.trim()) {
    primary.text = opts.text.trim()
    primary.fingerprint = fingerprint(primary.text)
  }
  if (typeof opts.importance === 'number') {
    primary.importance = Math.max(primary.importance || 0.5, Math.min(1, opts.importance))
  }
  primary.updatedAt = now
  primary.lastRevisedAt = now
  primary.revision = Math.max(primary.revision, 2)
  // 合过体的一定进长期：它已经是好几条记忆折成的结论
  primary.tier = TIER.LONG
  primary.consolidatedAt = primary.consolidatedAt || now
  primary.importance = Math.max(primary.importance, 0.65)

  return { ok: true, record: primary, merged: others.length, mergedIds: others.map((m) => m.id) }
}

/** 原地判断并转正；返回是否发生了转正 */
export function maybeConsolidate(m, now = Date.now()) {
  if (!shouldConsolidate(m, now)) return false
  m.tier = TIER.LONG
  m.consolidatedAt = new Date().toISOString()
  m.updatedAt = m.consolidatedAt
  // 转正时把重要度抬一档，进长期就别太容易被忘
  m.importance = Math.max(m.importance || 0.5, 0.65)
  return true
}

/**
 * 全库维护：两层各算一遍强度 —— 够格的转正，掉到底的遗忘/沉底。
 * 幂等，定时器和读取前都能调。
 * 短期沉底 → faded（可被检索复活）；
 * 长期沉底 → 同样 faded，另记 fadedTier=long 标明它是从哪个层沉下去的，
 *            面板据此把它归进「沉底」而不是和普通遗忘混在一起。
 * 长期有年龄闸（longFadeMinAgeDays）：见 TIER_RULES 里的说明。
 * @returns {{promoted:number, faded:number, sentToGraveyard:number, shortLeft:number}}
 */
export function tidyStore(store, now = Date.now()) {
  let promoted = 0
  let faded = 0
  let sentToGraveyard = 0
  for (const m of store.memories) {
    if (m.status !== 'active') continue
    if (!m.tier) m.tier = TIER.LONG   // 老数据没有 tier → 视为已巩固的长期
    if (m.tier === TIER.SHORT) {
      if (maybeConsolidate(m, now)) { promoted++; continue }
      if (strengthOf(m, now) < TIER_RULES.fadeBelow) {
        m.status = 'faded'
        m.fadedAt = new Date(now).toISOString()
        m.fadedTier = TIER.SHORT
        m.updatedAt = m.fadedAt
        faded++
      }
      continue
    }
    // 长期层：不到年龄闸的绝不判死，避免把老库一次性清空
    if (ageDays(m.createdAt, now) < TIER_RULES.longFadeMinAgeDays) continue
    if (strengthOf(m, now) < TIER_RULES.longFadeBelow) {
      m.status = 'faded'
      m.fadedAt = new Date(now).toISOString()
      m.fadedTier = TIER.LONG
      m.updatedAt = m.fadedAt
      faded++
      sentToGraveyard++
    }
  }
  return {
    promoted, faded, sentToGraveyard,
    shortLeft: store.memories.filter((m) => m.status === 'active' && m.tier === TIER.SHORT).length,
  }
}

/** 按 id 取 */
export function getMemory(store, id) {
  return store.memories.find((m) => m.id === id || m.fingerprint === id) || null
}

/**
 * 列表（默认只给 active）；tier 可筛 short / long。
 * limit=0 或 Infinity 表示不封顶 —— 面板要看到全部长期记忆（几十条上限是
 * 用户反复抱怨的那个「长期只能看到 50 条」的根）。
 * 默认值仍留 50：别的调用方（MCP 工具）不该被一次吐几百条出去。
 */
export function listMemories(store, { status = 'active', category, tier, limit = 50, query, exclude = null } = {}) {
  let out = store.memories
  if (status && status !== 'all') out = out.filter((m) => m.status === status)
  if (tier) out = out.filter((m) => effectiveTier(m) === tier)
  if (category) out = out.filter((m) => m.category === category)
  // 调用方给的 exclude：某些分类不进默认列表，显式点名时仍能取到
  if (exclude && exclude.length && !category) out = out.filter((m) => !exclude.includes(m.category))
  if (query) {
    const q = normalize(query)
    out = out.filter((m) => normalize(m.text).includes(q))
  }
  if (!limit || limit === Infinity) return out
  return out.slice(0, limit)
}

/** 老数据没有 tier → 视为长期（已经巩固过的） */
export function effectiveTier(m) {
  return m?.tier === TIER.SHORT ? TIER.SHORT : TIER.LONG
}

// ---------------------------------------------------------------------------
// 检索索引（IDF 加权 + 同篇共现扩展）
//   旧算法是纯字面重叠（2-gram 覆盖率 >= 0.30 且重合词对 >= 2），两个致命问题：
//     ① 泛词（「插件」「文件夹」「进度」）与专有词（「极屏道」「Autocut」）权重一样，
//        一条几十字的长问句投进去，反而不如一条撞上两个泛词的短噪声条；
//     ② 换个说法就完全不重合 —— 「卡点剪辑」和「对标卡点、123 个镜头」共用字面不到一半，
//        字面法必然漏，靠人猜关键词又不可维护。
//   这里用 IDF 压掉泛词权重，再用「同篇共现」把查询词扩到库里真会同现的说法上。
//   参数是 2026-11-16 用 hub.log 里 368 条历史查询（去重后 23 正 / 79 负）网格标定的。
// ---------------------------------------------------------------------------

const CUE_K = 6          // 取 IDF 最高的几个 gram 当「核心线索」
const PER_CUE = 2        // 每个线索最多拉几个共现扩展词
const MIN_RATIO = 0.6    // 共现比：与线索同篇出现的篇数 / 线索自己的篇数
const EXPAND_W = 0.45    // 扩展词权重（低于原生词，避免扩展把噪声顶上来）
const MIN_RELEVANCE = 3.0 // 自动注入的相关度地板（IDF 加权分，不是 0~1 比值）
const RARE_ONE = 13      // 只命中一个核心词时，该词得多稀有才算数
const EXPAND_MIN_DF = 4  // 共现词至少要在 4 篇里出现过，否则「出现即共现」，扩展没意义
const MAX_CO_DOC_GRAMS = 400 // 超长条（整段日志）两两配对会产生几十万条共现，噪声压过信号

// loadStore() 每次从磁盘重新解析，对象身份每次都变，WeakMap 拴不住；
// 用「条数 + 各条指纹」当 key，内容一变就失效，没变就复用。
const INDEX_CACHE = { key: '', idx: null }

function retrievalIndex(pool) {
  const key = pool.length + '|' + pool.map((m) => m.fingerprint || m.id).join('|')
  if (INDEX_CACHE.key === key && INDEX_CACHE.idx) return INDEX_CACHE.idx
  const n = pool.length
  const docs = pool.map((m) => grams(normalize(m.text)))
  const df = new Map()
  for (const g of docs) for (const x of g) df.set(x, (df.get(x) || 0) + 1)
  const co = new Map()
  for (const g of docs) {
    if (g.size > MAX_CO_DOC_GRAMS) continue
    for (const a of g) {
      let mm = co.get(a)
      if (!mm) { mm = new Map(); co.set(a, mm) }
      for (const b of g) if (b !== a) mm.set(b, (mm.get(b) || 0) + 1)
    }
  }
  // 泛词：超过 35% 的条目都含它 → 没有区分度，不配当线索（否则「插件」一词能召回半库）
  const generic = new Set()
  for (const [g, c] of df) if (c > n * 0.35) generic.add(g)
  const idx = { pool, docs, df, co, n, generic, idf: (g) => Math.log(1 + n / (df.get(g) || 1)) }
  INDEX_CACHE.key = key
  INDEX_CACHE.idx = idx
  return idx
}

function planQuery(idx, query) {
  // 🔴 光按 idf 排线索会翻车，这是实测出来的：
  //    「极屏道最近的数据怎么样」里 `极屏`/`屏道` 的 idf 只有 2.93（df=14），
  //    而跨词边界拼出来的 `近的`（df=1）idf 高达 5.52，前 6 个名额全被这些废拼占满，
  //    真正的主角词进不了候选 —— 整条查询 0 命中，而库里明明有十几条讲极屏道的。
  //    df=1 的 gram 之所以「稀有」，常常不是因为专有，而是因为它根本就是个假词：
  //    把两个词的头尾硬拼起来，全库自然只有那一篇含它。
  // 所以线索分数 = idf ×（1 + 内部共现强度）：
  //    一个 gram 若和查询里别的 gram 大量同篇出现，它才是这句子里的真词；
  //    假拼词跟谁都不共现，加成接近 0，自然掉出候选。
  const all = [...grams(normalize(query))]
  const cands = all.filter((g) => !idx.generic.has(g) && (idx.df.get(g) || 0) >= 1)
  const rank = new Map()
  for (const g of cands) {
    let cohesion = 0
    const mm = idx.co.get(g)
    if (mm) for (const h of cands) if (h !== g && mm.has(h)) cohesion += idx.idf(h)
    rank.set(g, idx.idf(g) * (1 + cohesion))
  }
  const cues = cands.sort((a, b) => rank.get(b) - rank.get(a)).slice(0, CUE_K)
  const cueSet = new Set(cues)
  const exp = new Map()
  for (const c of cues) {
    const mm = idx.co.get(c)
    if (!mm) continue
    const dc = idx.df.get(c) || 1
    const cands = []
    for (const [b, cnt] of mm) {
      if (cueSet.has(b) || idx.generic.has(b) || (idx.df.get(b) || 0) < EXPAND_MIN_DF) continue
      const ratio = cnt / dc
      if (ratio >= MIN_RATIO) cands.push([b, ratio, cnt])
    }
    cands.sort((x, y) => y[1] - x[1] || y[2] - x[2])
    for (const [b, ratio] of cands.slice(0, PER_CUE)) {
      exp.set(b, Math.max(exp.get(b) || 0, ratio))
    }
  }
  // topIdf 要让「只命中一个核心词也能过闸」那条规则用，必须取候选里最稀有的那个，
  // 不能取排第一的 —— 重排之后排第一的往往是「跟谁都共现」的常见词，idf 并不高。
  const topIdf = cues.length ? Math.max(...cues.map((g) => idx.idf(g))) : 0
  return { cues, topIdf, exp }
}

/**
 * 简单相关度打分：字符重合 + importance + 新鲜度；给 auto 注入用。
 * 命中一条算「想起一次」：加 hits、刷 lastHitAt —— 这就是短期记忆被激活。
 * 只在 reinforce:true 时写（搜索接口别把纯浏览操作当成回忆）。
 *
 * includeFaded:true 时，沉底（status==='faded'）的条目也参与打分 ——
 *   这是「真需要时把沉底里的捞出来」的唯一入口。配合 reinforce:true，
 *   命中且够强的那条会被复活（rebirth），返回项上标 revived:true。
 */
export function scoreMemories(store, query, { max = 6, reinforce = false, tier, minOverlap = 0, exclude = null, includeFaded = false } = {}) {
  const qg = grams(normalize(query))
  const now = Date.now()
  // 先按 status/tier 筛出候选池，索引只在池子内建（沉底检索不该被 active 的 IDF 稀释）
  const pool = store.memories.filter((m) => {
    if (m.status !== 'active' && !(includeFaded && m.status === 'faded')) return false
    if (exclude && exclude.length && exclude.includes(m.category)) return false
    if (tier && effectiveTier(m) !== tier) return false
    return true
  })
  const idx = retrievalIndex(pool)
  const plan = planQuery(idx, query)
  const scored = []
  for (let i = 0; i < pool.length; i++) {
    const m = pool[i]
    const mg = idx.docs[i]
    let shared = 0
    for (const g of qg) if (mg.has(g)) shared++
    // overlap 只作为诊断字段保留（语义已换成 IDF 加权分），旧调用点若传 minOverlap
    // 则退回字面口径，免得外部行为被悄悄改掉。
    const overlap = qg.size ? shared / Math.min(qg.size, mg.size || 1) : 0

    // ---- IDF 加权相关度 ----
    //  核心线索逐个计 idf；扩展词（只在库里真跟线索同篇出现过的说法）打折计入。
    //  门槛两道：至少要打中两个线索，或打中一个「极稀有」线索
    //  （「极屏道」这种词全库就一篇含它，一个就够定身份，不必强求第二个）。
    let cueHit = 0
    let relevance = 0
    let topCue = 0
    for (const c of plan.cues) {
      if (!mg.has(c)) continue
      cueHit++
      const w = idx.idf(c)
      relevance += w
      if (w > topCue) topCue = w
    }
    if (cueHit && (cueHit >= 2 || (cueHit === 1 && topCue >= RARE_ONE))) {
      for (const [c, ratio] of plan.exp) {
        if (mg.has(c)) relevance += idx.idf(c) * EXPAND_W * ratio
      }
    } else {
      relevance = 0   // 没打出线索的条目不配拿扩展分
    }

    const fresh = strengthOf(m, now)
    // 排序分：相关度归一 + importance + 新鲜度。relevance 除以 10 是为了让三者的
    // 量纲接近（idf 实测单条线索 2~15 分），final 只用于排序，门槛另算。
    const score = (relevance / 10) * 0.60 + (m.importance || 0.5) * 0.22 + fresh * 0.18
    scored.push({ m, score, overlap, shared, relevance })
  }
  scored.sort((a, b) => b.score - a.score || b.relevance - a.relevance)
  // 过门：
  //   minOverlap>0（自动注入）→ 走 IDF 加权口径，relevance >= MIN_RELEVANCE。
  //     这里的 minOverlap 只当「开严格模式」的开关用，阈值内部已换成更靠谱的相关度分。
  //   否则（/search 档案浏览）→ 保留原来的宽松口径，只要有一点重合就给。
  const hits = scored
    .filter((x) => (minOverlap > 0
      ? x.relevance >= MIN_RELEVANCE
      : (x.overlap > 0 || x.relevance > 0 || x.score > 0.35)))
    .slice(0, max)
  if (reinforce) {
    for (const hit of hits) {
      const m = hit.m
      m.hits = (m.hits || 0) + 1
      m.lastHitAt = new Date().toISOString()
      if (m.status === 'faded') {
        // 复活判定要用「被想起之后」的强度，不能直接用现在的。
        // 沉底条按定义强度都低于 longFadeBelow（0.05），拿旧值去比 longReviveStrength
        // （0.35）永远不成立 —— 那就等于沉底只进不出。刷新 lastHitAt/hits 之后重算，
        // 才是在问「这次想起之后，它还立得住吗」。这道闸于是只筛掉时间戳坏掉的脏数据
        // （ageDays 返回 999 那种），正常条目命中即复活。
        if (strengthOf(m, now) >= TIER_RULES.longReviveStrength) {
          m.status = 'active'
          // 从哪儿沉下去就回哪儿：长期回长期；短期沉底的回到短期记忆，
          // 让它重新走一遍「复用够多才转正」的流程，而不是借复活直接跳级进长期。
          m.tier = m.fadedTier === TIER.SHORT ? TIER.SHORT : TIER.LONG
          m.revivedAt = new Date(now).toISOString()
          m.updatedAt = m.revivedAt
          delete m.fadedAt
          delete m.fadedTier
          hit.revived = true
        }
      } else {
        maybeConsolidate(m)
      }
    }
  }
  return hits
}

/**
 * 沉底层：所有已经沉底的条目，最沉的排前面。
 * 排序用强度升序而不是 fadedAt 倒序：用户翻沉底是想「看哪些快烂光了」，
 * 强度升序天然把最该决定「留还是彻底忘」的排在最前；同强度用 id 兜底保证稳定。
 * limit=0 表示全给（沉底就是拿来翻的，不该再有 50 条那种上限）。
 */
export function listGraveyard(store, { limit = 0 } = {}) {
  const now = Date.now()
  const out = store.memories
    .filter((m) => m.status === 'faded')
    .map((m) => ({ m, strength: strengthOf(m, now) }))
    .sort((a, b) => a.strength - b.strength || String(a.m.id).localeCompare(String(b.m.id)))
  const sliced = (!limit || limit === Infinity) ? out : out.slice(0, limit)
  return sliced.map(({ m, strength }) => ({ m, strength }))
}

/** 统计 */
export function stats(store) {
  const byStatus = {}
  const bySource = {}
  const byCategory = {}
  const byTier = { short: 0, long: 0 }
  for (const m of store.memories) {
    byStatus[m.status] = (byStatus[m.status] || 0) + 1
    bySource[m.source] = (bySource[m.source] || 0) + 1
    byCategory[m.category] = (byCategory[m.category] || 0) + 1
    if (m.status === 'active') byTier[effectiveTier(m)]++
  }
  const now = Date.now()
  const activeShort = store.memories.filter((m) => m.status === 'active' && effectiveTier(m) === TIER.SHORT)
  return {
    total: store.memories.length,
    byStatus, bySource, byCategory, byTier,
    /** 沉底条数：面板和「捞回来」入口都靠它判断要不要给入口 */
    graveyardCount: byStatus.faded || 0,
    /** 短期记忆工作集的平均强度：低于 0.3 说明近期很少被用到 */
    shortHealth: activeShort.length
      ? Number((activeShort.reduce((s, m) => s + strengthOf(m, now), 0) / activeShort.length).toFixed(3))
      : null,
    rules: TIER_RULES,
    imports: store.imports,
    storePath: STORE_PATH,
    updatedAt: store.updatedAt,
  }
}

