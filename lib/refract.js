/**
 * lib/refract.js —— 画像沉淀（规则挖候选 → 待确认队列 → 人工确认才转正）
 * ============================================================================
 * 一句话：从现有记忆里用**规则**挑出「像喜好 / 像经验」的句子，放进
 *   $DSH_HOME/memory-hub/refract.json，用户确认了才写进画像两栏；
 *   不确认就一直躺在队列里等着，绝不自己写进 store。
 *
 * 🔴 这不是归纳，是打分 —— 别把它当模型
 *   插件里没有任何 LLM 调用（不 fetch、不读 API key、不加依赖）。
 *   这里能做的只有：关键词信号 + 句子长度 + 修订次数 的加权求和，
 *   再按分数线过滤。所以它一定会有误报，才必须有「待确认」这一层。
 *   要的不是替用户下结论，是把 143 条 event / 125 条 fact 里那几句
 *   真在讲取向的话先抬到人眼前。
 *
 * 🔴 为什么不能直接写进画像
 *   旧灌库链路里 k.role === 'user' 一律塞成 preference，等于「用户说过的都算喜好」，
 *   结果喜好栏被任务指令塞满（这就是 experience mh_mwgo44pr_0b 记下的那条教训：
 *   「按角色给记忆分类会把喜好栏塞满任务指令……分类要看句子在说什么」）。
 *   句子在说什么，只有人判断得准 —— 所以这一步留一个确认按钮。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import {
  HUB_DIR, PROFILE_CATEGORIES, TIER, normalize, similarity, fingerprint,
} from './store.js'

/** 待确认队列：和总账分开存，挖候选不碰 store.json（挖坏了最多队列脏，不伤记忆） */
export const REFRACT_PATH = join(HUB_DIR, 'refract.json')

/**
 * 幂等账本最多记多少个 id：只用来「别再冒出来」，不需要无限增长。
 * absorbed / dropped 各算各的额度，别互相挤掉对方的记忆。
 * 有意取舍：截断只留最近的，超期之后被挤出账本的 drop 过的候选可能重新冒出来 ——
 * 这是为了让队列文件不无限长付出的代价，比反过来（账本无上限、文件越写越大）划算。
 */
const MAX_ABSORBED_LEDGER = 500
const MAX_DROPPED_LEDGER = 500

/** 队列新鲜期：还有候选且没超过这个时间就不重挖，免得用户没看完就被换掉 */
const QUEUE_TTL_MS = 6 * 60 * 60 * 1000

/** 分数线默认值；下限 0.5 是为了防「填 0 把质量闸整个关掉」 */
const DEFAULT_MIN_SCORE = 1.5
const MIN_SCORE_FLOOR = 0.5

/** 候选和已有画像条目的相似度到这儿就算同一件事，不再提 */
const PROFILE_SIMILARITY = 0.7

// ---------------------------------------------------------------------------
// 打分规则（纯函数，能脱离宿主单测）
//   只认「这句话自己在说什么」，完全不看 role —— 按 role 分流正是旧链路的病根。
// ---------------------------------------------------------------------------
const PREF_RULES = [
  // (?<!不) 是必须的：「不喜欢」里也含「喜欢」，不排除掉会同时命中正反两条规则、
  // 同一条候选把「喜欢」和「讨厌」两个加分都吃了（2026-11-15 拿真库跑出来的虚高）
  { re: /(?<!不)喜欢|偏爱|爱看|爱吃|爱听|中意/, w: 1.35, why: '明确说了「喜欢」' },
  { re: /讨厌|不爱|不喜欢|受不了|看不下去|烦躁|反胃/, w: 1.35, why: '明确说了「讨厌／不喜欢」' },
  { re: /最好|宁可|宁愿|尽量别|不如|还是.{0,4}好/, w: 0.7, why: '给了取舍倾向' },
  { re: /偏好|习惯|口味|取向|风格|看得下去/, w: 0.6, why: '谈到自己的取向' },
  { re: /以后.{0,8}就|下次.{0,8}就|每次都/, w: 0.55, why: '说了「以后怎样」的稳定倾向' },
]

const EXP_RULES = [
  { re: /踩坑|踩过|翻车|报错|根因|真凶|教训|坑/, w: 1.35, why: '记了踩坑 / 根因' },
  { re: /实测|验证过|跑过|试过|复现|对过/, w: 0.85, why: '有实测依据' },
  {
    // 「以后」后面紧跟的必须是动作词，窗口要窄、且不许跨括号：
    // 原先 .{0,8} 会把「Series 9 及以后（且要 iPhone 11+）」误判成「以后该怎么做」，
    // 一句纯事实就被当成经验候选了（2026-11-15 真库实测）。
    re: /以后[^（(，,。]{0,6}(先|一定|要|别|一律|记得)|下次[^（(，,。]{0,6}(先|要|别)|必须先|一定要|别再/,
    w: 1.05,
    why: '给了以后该怎么做',
  },
  { re: /结论|所以|因此|原因是/, w: 0.45, why: '带因果结论' },
]

/** 长度加成：短句信息不够，长句才可能是完整结论 */
function lengthBonus(text) {
  const n = String(text || '').length
  if (n >= 60) return 0.4
  if (n >= 30) return 0.3
  if (n >= 12) return 0.15
  return 0
}

/**
 * 候选得是「一句话的结论」，不是一篇东西。
 * 实测（2026-11-15 拿真实 341 条库跑）踩到的坑：蒸馏摘要和日记是多行长文，
 * 里面总会顺带出现「报错」「实测」「结论」，于是整篇被当成一条经验候选、
 * 还拿满分。画像要的是句子，不是日报 —— 长文里真有好句子，让用户自己写。
 */
export function candidateShape(text) {
  const t = String(text || '').trim()
  if (!t) return { ok: false, why: '空' }
  if (t.includes('\n')) return { ok: false, why: '多行长文（日记／摘要）' }
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return { ok: false, why: '带日期头的流水' }
  if (/^[-*•]\s/.test(t)) return { ok: false, why: '列表项' }
  if (t.length > 260) return { ok: false, why: '太长，不像一句结论' }
  if (t.length < 8) return { ok: false, why: '太短，信息不够' }
  // 长文里常见的堆叠：分号/顿号五六个以上的多半是罗列，不是一句判断
  if ((t.match(/[；;]/g) || []).length >= 4) return { ok: false, why: '罗列堆叠' }
  // 文档摘录不是记忆：带 markdown 粗体小标题、或「路径.txt:108–184」这种行号引用的，
  // 都是干活时抄下来的段落（实测这类会靠「坑」「实测」阴进来当经验候选）。
  if (/\*\*[^*]+\*\*/.test(t)) return { ok: false, why: 'markdown 标题，像文档摘录' }
  if (/[\w-]+\.(txt|md|markdown|js|mjs|cjs|json|py|html|css|yml|yaml):\d/.test(t)) {
    return { ok: false, why: '带文件行号引用，像文档摘录' }
  }
  return { ok: true }
}

function scoreByRules(text, rules) {
  const t = String(text || '').trim()
  if (!t) return { score: 0, hits: 0, why: [] }
  let score = 0
  const why = []
  for (const r of rules) {
    if (r.re.test(t)) { score += r.w; why.push(r.why) }
  }
  if (!why.length) return { score: 0, hits: 0, why: [] }
  const b = lengthBonus(t)
  if (b) { score += b; why.push('句子有信息量') }
  return { score: Number(Math.min(score, 3).toFixed(2)), hits: 1, why }
}

/** 喜好分：这条句子像不像在讲「我偏爱什么」 */
export function scorePreference(text) { return scoreByRules(text, PREF_RULES) }

/** 经验分：这条句子像不像在讲「踩过什么、以后该怎么做」 */
export function scoreExperience(text) { return scoreByRules(text, EXP_RULES) }

/**
 * 一条记忆 → 候选（0 或 1 条）。
 * 一条只归一个方向：两边都像时取分高的，平手归经验
 * （经验是「怎么做」，误收了还能当操作守则；误收成喜好就污染画像了）。
 */
export function judgeMemory(m) {
  const text = String(m?.text || '').trim()
  if (!text) return []
  // 先过形状：多行日子／摘要里必定夹着「报错」「实测」，不加这道闸它们会拿满分
  if (!candidateShape(text).ok) return []
  const pref = scorePreference(text)
  const exp = scoreExperience(text)
  if (!pref.hits && !exp.hits) return []
  const isPref = pref.score > exp.score
  const pick = isPref ? { cat: 'preference', s: pref } : { cat: 'experience', s: exp }
  const why = pick.s.why.slice()
  let score = pick.s.score
  const rev = Array.isArray(m.revisions) ? m.revisions.length : 0
  if (rev > 0) {
    score = Math.min(3, score + 0.25)
    why.push(`这条已经改过 ${rev + 1} 版，说明反复在想`)
  }
  return [{
    // id 用正文指纹派生：同一条话反复挖出来还是同一个 id，幂等才可能
    id: 'rf_' + fingerprint(text).slice(0, 12),
    text,
    suggestCategory: pick.cat,
    score: Number(score.toFixed(2)),
    // sourceId：这条候选是从哪条记忆里挖出来的。
    // 「收下」不是复制一份，而是把这条记忆改归到画像两栏 —— 所以必须记牢来源。
    sourceId: m.id || null,
    evidenceIds: [m.id].filter(Boolean),
    reason: why.join('；'),
  }]
}

/** 现有画像条目（用来去重：已经在喜好/经验里的不再提） */
function profileEntries(store) {
  const out = []
  for (const m of store?.memories || []) {
    if (!m || !PROFILE_CATEGORIES.includes(m.category)) continue
    if (m.status && m.status !== 'active') continue
    out.push(m)
  }
  return out
}

function alreadyProfiled(text, profiled) {
  const n = normalize(text)
  if (!n) return true
  for (const p of profiled) {
    if (normalize(p.text) === n) return true
    if (similarity(p.text, text) >= PROFILE_SIMILARITY) return true
  }
  return false
}

/**
 * 挖候选 —— 只读，不改 store、不写盘。
 * @returns {Array<{id,text,suggestCategory,score,sourceId,evidenceIds,reason}>}
 */
export function mineCandidates(store, { max = 10, minScore = 1.5, excludeIds = null } = {}) {
  const skip = excludeIds instanceof Set ? excludeIds : new Set(Array.from(excludeIds || []))
  const profiled = profileEntries(store)
  const picked = []
  const byKey = new Map()   // 归一化正文 → 已在 picked 里的候选下标（同文多条要合并）

  for (const m of store?.memories || []) {
    if (!m || !m.text) continue
    if (m.status !== 'active') continue
    // 已经是画像的两栏不用再挖（它们的成长靠修订链，不靠这里）
    if (PROFILE_CATEGORIES.includes(m.category)) continue

    for (const c of judgeMemory(m)) {
      if (skip.has(c.id)) continue
      if (!(c.score >= minScore)) continue
      const key = normalize(c.text)
      if (!key) continue

      // 同一句话可能被记过好几次（不同 id、同样的正文）：
      // 合成一条候选，evidenceIds 全留下，sourceId 取分最高的那条（同分取先出现的）。
      const at = byKey.get(key)
      if (at !== undefined) {
        const prev = picked[at]
        if (!prev.evidenceIds.includes(m.id)) prev.evidenceIds.push(m.id)
        if (c.score > prev.score) {
          prev.score = c.score
          prev.sourceId = c.sourceId
          prev.reason = c.reason
        }
        continue
      }
      if (alreadyProfiled(c.text, profiled)) continue
      byKey.set(key, picked.length)
      picked.push(c)
    }
  }

  picked.sort((a, b) => b.score - a.score || a.text.length - b.text.length)
  return picked.slice(0, Math.max(0, Number(max) || 0))
}

// ---------------------------------------------------------------------------
// 队列文件读写（结构：{ version, generatedAt, absorbedIds, droppedIds, candidates }）
//   absorbedIds = 确认收下的（别再来问）；droppedIds = 人工略过的（同样别再来问）
// ---------------------------------------------------------------------------
function emptyQueue() {
  return { version: 1, generatedAt: null, absorbedIds: [], droppedIds: [], candidates: [] }
}

export function readCandidates() {
  try {
    if (!existsSync(REFRACT_PATH)) return emptyQueue()
    const data = JSON.parse(readFileSync(REFRACT_PATH, 'utf8'))
    if (!data || typeof data !== 'object') return emptyQueue()
    return {
      version: Number(data.version) || 1,
      generatedAt: data.generatedAt || null,
      absorbedIds: Array.isArray(data.absorbedIds) ? data.absorbedIds.map(String) : [],
      droppedIds: Array.isArray(data.droppedIds) ? data.droppedIds.map(String) : [],
      candidates: Array.isArray(data.candidates)
        ? data.candidates.filter((c) => c && c.id && c.text)
        : [],
    }
  } catch {
    // 队列读坏了就当空的：它是待确认区的草稿，不是记忆本身，丢了还能重新挖
    return emptyQueue()
  }
}

export function writeCandidates(queue) {
  const body = {
    version: 1,
    generatedAt: queue?.generatedAt || new Date().toISOString(),
    // 两个账本各截各的：合并成一个池子截断会让「收下」的记录挤掉「略过」的记录，
    // 于是略过的垃圾过一阵又冒出来，等于让人重复点同一批。
    absorbedIds: (Array.isArray(queue?.absorbedIds) ? queue.absorbedIds : []).map(String).slice(-MAX_ABSORBED_LEDGER),
    droppedIds: (Array.isArray(queue?.droppedIds) ? queue.droppedIds : []).map(String).slice(-MAX_DROPPED_LEDGER),
    candidates: Array.isArray(queue?.candidates) ? queue.candidates : [],
  }
  try {
    if (!existsSync(HUB_DIR)) mkdirSync(HUB_DIR, { recursive: true })
    const tmp = REFRACT_PATH + '.tmp-' + process.pid
    writeFileSync(tmp, JSON.stringify(body, null, 2), 'utf8')
    renameSync(tmp, REFRACT_PATH)
    return { ok: true, ...body }
  } catch (e) {
    return { ok: false, error: e?.message || String(e), ...body }
  }
}

/** 从设置里取四个参数，缺的/写坏的一律走默认（host 的 tick 和路由共用这一份） */
export function refractSettings(store) {
  const s = store?.settings || {}
  // Number(null) === 0、Number('') === 0 —— 用 isFinite(Number(v)) 判断的话，
  // 面板上把分数线清空会变成 0，等于把质量闸整个关掉。
  // 所以：null / undefined / 空串 / 非数值 / <= 0 一律回落默认；有效值再夹下限。
  const num = (v, d) => {
    if (v === null || v === undefined || v === '') return d
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0) return d
    return n
  }
  return {
    on: s.refractOn !== false,
    minScore: Math.max(MIN_SCORE_FLOOR, num(s.refractMinScore, DEFAULT_MIN_SCORE)),
    max: Math.max(1, Math.floor(num(s.refractMaxItems, 10))),
    autoAbsorb: s.refractAutoAbsorb === true,
  }
}

/**
 * 重挖一遍并把队列换新（唯一会写队列文件的自动入口）。
 * 旧候选整体丢弃：队列是「现在能确认的候选」，不是档案；
 * 已经收下/略过的 id 记在账本里，不会因为重挖又冒出来。
 * force=true 时无视新鲜期（面板上的「重挖一遍」用）。
 */
export function refreshQueue(store, { max = 10, minScore = 1.5, force = false } = {}) {
  const prev = readCandidates()
  // 队列还新鲜（有候选 + generatedAt 在新鲜期内）→ 原样返回，不覆盖。
  // tick 每轮都会调这里，不设这道闸的话用户还没看完候选就被换掉一批。
  const gen = prev.generatedAt ? new Date(prev.generatedAt).getTime() : 0
  const fresh = Number.isFinite(gen) && gen > 0 && (Date.now() - gen) < QUEUE_TTL_MS
  if (!force && fresh && prev.candidates.length) {
    return { queue: prev, mined: prev.candidates.length, wrote: false, skipped: true }
  }
  const ledger = new Set([...prev.absorbedIds, ...prev.droppedIds])
  const candidates = mineCandidates(store, { max, minScore, excludeIds: ledger })
  const queue = { ...prev, generatedAt: new Date().toISOString(), candidates }
  const w = writeCandidates(queue)
  return {
    queue: {
      ...queue,
      absorbedIds: w.absorbedIds || queue.absorbedIds,
      droppedIds: w.droppedIds || queue.droppedIds,
    },
    mined: candidates.length,
    wrote: !!w.ok,
    error: w.error,
  }
}

/**
 * 收下候选 —— 「承认这条记忆本身就是我的喜好 / 经验」，于是**把那条记忆改归到画像两栏**。
 * ---------------------------------------------------------------------------
 * 🔴 为什么不是「复制一条新记忆写进画像」
 *   候选正文就是来源记忆的原文（judgeMemory 直接取 m.text）。原先的做法是把它再交给
 *   addMemory 写一遍，而 addMemory 第一步就做指纹全等查重（store.js findDuplicate），
 *   必然命中来源那条，直接返回 {added:false} —— 点了「收下」什么都不会发生，
 *   记忆数不变、分类也不变（2026-11-15 复审实测复现）。
 *   正确的语义只有一个：这条记忆归错筐了，把它挪进画像。
 *
 * 改归时保留原有信息：旧分类记进 revisions（形状对齐 store.js 的 reviseMemory），
 * 不动正文、不动 hits（hits 记的是「被想起过几次」，分类变更不是一次想起）。
 * 人工确认过是长期取向，所以不是 long 的顺手升到 long。
 *
 * ⚠ 只改 store 内存，落盘交给调用方（tick 统一 saveStore，HTTP 路由自己 saveStore）。
 * @returns {{recategorized:number, skipped:number, missing:number,
 *            absorbed:string[], skippedIds:string[], missingIds:string[]}}
 */
export function absorbCandidates(store, ids, { category } = {}) {
  const q = readCandidates()
  const want = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x || '').trim()).filter(Boolean)
  const out = {
    recategorized: 0,
    skipped: 0,
    missing: 0,
    absorbed: [],
    skippedIds: [],
    missingIds: [],
  }
  if (!want.length) return { ...out, error: '没有给候选 id' }

  const picked = q.candidates.filter((c) => want.includes(c.id))
  // 队列里压根没有这个 id：可能已经被收过/略过，也可能是过期的 id
  for (const id of want) {
    if (!picked.some((c) => c.id === id)) {
      out.missing++
      out.missingIds.push(id)
    }
  }

  const catArg = String(category || '').trim()
  const now = new Date().toISOString()
  const memById = new Map((store?.memories || []).map((m) => [m.id, m]))

  for (const c of picked) {
    // 路由/工具显式指定了合法分类就听它的（可以把一条候选改归到另一栏），否则用建议值
    const cat = PROFILE_CATEGORIES.includes(catArg) ? catArg : c.suggestCategory
    if (!PROFILE_CATEGORIES.includes(cat)) {
      out.skipped++
      out.skippedIds.push(c.id)
      continue
    }

    const src = c.sourceId ? memById.get(c.sourceId) : null
    // 来源记忆没了（被删 / id 对不上）：跳过的**不进 absorbedIds**，
    // 否则这条候选就被永久拉黑而其实什么都没改（复审抓到的 B2）。
    if (!src) {
      out.missing++
      out.missingIds.push(c.id)
      continue
    }
    if (src.status && src.status !== 'active') {
      out.skipped++
      out.skippedIds.push(c.id)
      continue
    }
    // 已经在画像两栏里：不用改，也不拉黑（挖候选本来就会排除它们）
    if (PROFILE_CATEGORIES.includes(src.category)) {
      out.skipped++
      out.skippedIds.push(c.id)
      continue
    }

    // ---- 真正改归 ----
    if (!Array.isArray(src.revisions)) src.revisions = []
    if (typeof src.revision !== 'number' || src.revision < 1) src.revision = 1
    // 旧分类入档，形状和 reviseMemory 的 push 一致（revision/text/at/source/note）
    src.revisions.push({
      revision: src.revision,
      text: src.text,
      at: src.updatedAt || src.createdAt || now,
      source: src.source || null,
      note: `画像沉淀：分类 ${src.category || 'fact'} → ${cat}`,
    })
    if (src.revisions.length > 20) src.revisions = src.revisions.slice(-20)

    src.revision += 1
    src.category = cat
    src.updatedAt = now
    src.lastRevisedAt = now
    // 人工确认过是长期画像，不再放短期记忆里等衰减
    if (src.tier !== TIER.LONG) {
      src.tier = TIER.LONG
      src.consolidatedAt = src.consolidatedAt || now
    }
    // hits 不动：分类改归不是「又被想起一次」

    out.recategorized++
    out.absorbed.push(c.id)
    q.absorbedIds.push(c.id)
  }

  // 只有真改成功的才进 absorbedIds / 从队列移除；
  // 失败与跳过的留在队列里，下次还能看到（否则「提示收下 0 条」却永久消失）。
  if (out.absorbed.length) {
    q.candidates = q.candidates.filter((c) => !out.absorbed.includes(c.id))
    writeCandidates(q)
  }
  return out
}

/** 略过候选：从队列移到 droppedIds，以后不再挖出来 */
export function dropCandidates(ids) {
  const want = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x || '').trim()).filter(Boolean)
  const q = readCandidates()
  if (!want.length) return { queue: q, dropped: 0, missing: [], error: '没有给候选 id' }
  const hit = q.candidates.filter((c) => want.includes(c.id)).map((c) => c.id)
  if (hit.length) {
    q.droppedIds.push(...hit)
    q.candidates = q.candidates.filter((c) => !hit.includes(c.id))
    writeCandidates(q)
  }
  return { queue: q, dropped: hit.length, missing: want.filter((id) => !hit.includes(id)) }
}
