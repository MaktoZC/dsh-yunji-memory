/**
 * lib/self.js —— 「我是谁」层（自我认知）
 * ============================================================================
 * 🔴 为什么单独一层
 *   人设卡讲的是「我是什么样的人」，记忆讲的是「发生过什么」。混在一张表里，
 *   记忆一多就把人设冲淡了；人设一改又得翻整个库。所以单独存一个 self.md。
 *
 * 🔴 和 dsh-soul-md 的关系：让位，不抢
 *   soul-md 已经往系统提示里注了一份人设（section `soul:persona`）。
 *   我们再注一遍，上下文里就有两份「我是谁」—— 这不是功能，是污染。
 *   所以规矩跟 remember 那套一致：
 *     soul-md 活着 → 云芨只读不注（安静让位，但 self.md 照样能读写）
 *     soul-md 关掉 → 云芨接管注入
 *   判断偏向「它活着」：宁可少注，不可重复注。
 *
 * 🔴 存储
 *   $DSH_HOME/memory-hub/self.md，纯 Markdown。人能直接改，也能导出。
 * ============================================================================
 */
import {
  existsSync, readFileSync, writeFileSync, renameSync, copyFileSync, statSync,
} from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DSH_HOME, HUB_DIR } from './store.js'

export const SELF_PATH = join(HUB_DIR, 'self.md')
const PROFILE_DIR = join(DSH_HOME, 'profiles', 'desktop')
const PATCH_YML = join(PROFILE_DIR, 'cordis.patch.yml')
const PKG_JSON = join(PROFILE_DIR, 'package.json')

/** 人设卡解析缓存（按 mtime） */
let cardCache = { mtimeMs: -1, value: null }

function readTextCached(file) {
  try {
    const st = statSync(file)
    return { mtimeMs: st.mtimeMs, text: readFileSync(file, 'utf8') }
  } catch {
    return null
  }
}

function loadYaml(text) {
  try {
    const req = createRequire(join(PROFILE_DIR, 'noop.js'))
    const yaml = req('js-yaml')
    return yaml.load(text)
  } catch {
    return null
  }
}

/**
 * 读 soul-md 当前的人设卡。
 * 返回 { present, active, cards, card, reason }
 *   present = soul-md 这个插件还挂在 profile 上（判断偏向 true）
 */
export function soulPersona() {
  const out = { present: false, active: null, cards: [], card: null, text: null, reason: '' }

  // ① 插件装没装：模块目录在不在（装了就偏向「在」）
  try {
    out.present = existsSync(join(PROFILE_DIR, 'node_modules', 'dsh-soul-md', 'index.js'))
  } catch {}

  // ② profile 的 bundles 里还留着 dsh-soul-md 吗（不在就等于没挂上，等于关）
  try {
    const raw = readFileSync(PKG_JSON, 'utf8')
    const pkg = JSON.parse(raw)
    const bundles = pkg?.dsh?.profile?.bundles
    if (Array.isArray(bundles) && bundles.length) {
      out.present = bundles.some((b) => String(b).includes('soul-md'))
    }
  } catch {}

  // ③ 卡片正文：cordis.patch.yml 的 - id: soul-md / config.cards
  const file = readTextCached(PATCH_YML)
  if (!file) { out.reason = 'cordis.patch.yml 读不到'; return out }
  if (cardCache.mtimeMs === file.mtimeMs && cardCache.value) return cardCache.value

  const doc = loadYaml(file.text)
  const list = Array.isArray(doc) ? doc : (doc?.plugins || doc?.list || [])
  const entry = list.find((x) => x && x.id === 'soul-md')
  if (!entry) { out.reason = 'cordis.patch.yml 里没有 soul-md 条目'; return out }
  if (entry.disabled === true || entry.enabled === false) {
    out.present = false
    out.reason = 'soul-md 条目被禁用'
  }
  const cards = entry.config?.cards || {}
  out.cards = Object.keys(cards)
  out.active = entry.config?.active || null
  const name = out.active && cards[out.active] !== undefined ? out.active : out.cards[0] || null
  out.card = name
  out.text = name ? cards[name] : null

  cardCache = { mtimeMs: file.mtimeMs, value: out }
  return out
}

/** 读 self.md */
export function readSelf() {
  try {
    if (!existsSync(SELF_PATH)) return { exists: false, text: '', bytes: 0, updatedAt: null }
    const st = statSync(SELF_PATH)
    const text = readFileSync(SELF_PATH, 'utf8')
    return { exists: true, text, bytes: text.length, updatedAt: new Date(st.mtimeMs).toISOString() }
  } catch (e) {
    return { exists: false, text: '', bytes: 0, updatedAt: null, error: e?.message || String(e) }
  }
}

/** 写 self.md：先备份再原子替换 */
export function writeSelf(text) {
  const body = String(text ?? '')
  try {
    if (existsSync(SELF_PATH)) {
      const bak = SELF_PATH + '.bak-' + Date.now()
      try { copyFileSync(SELF_PATH, bak) } catch {}
    }
    const tmp = SELF_PATH + '.tmp'
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, SELF_PATH)
    return { ok: true, bytes: body.length }
  } catch (e) {
    return { ok: false, error: e?.message || String(e) }
  }
}

/** 从 soul-md 的卡播种成 self.md（人设卡只当一次种子，之后归云芨管） */
export function seedFromSoul({ force = false } = {}) {
  const s = soulPersona()
  if (!s.text) return { ok: false, error: s.reason || 'soul-md 里没找到人设卡' }
  const cur = readSelf()
  if (cur.exists && cur.text.trim() && !force) {
    return { ok: false, error: 'self.md 已经有内容了；要覆盖传 force:true', bytes: cur.bytes }
  }
  const r = writeSelf(s.text)
  if (!r.ok) return r
  return { ok: true, card: s.card, bytes: r.bytes, source: PATCH_YML }
}

/**
 * 把长文压成骨架：保留标题行 + 每节第一条有内容的行。
 * 目的是「知道我是谁」，不是「背下整张卡」。
 */
export function condense(text, maxChars = 1200) {
  const lines = String(text || '').split(/\r?\n/)
  const keep = []
  let inFence = false
  let awaitingFirst = false
  for (const raw of lines) {
    const line = raw.trimEnd()
    if (/^\s*```/.test(line)) { inFence = !inFence; continue }
    if (inFence) continue
    if (/^#{1,6}\s+/.test(line)) {
      keep.push(line)
      awaitingFirst = true
      continue
    }
    if (!line.trim()) { awaitingFirst = false; continue }
    if (awaitingFirst) {
      keep.push(line.replace(/^[-*]\s*/, '· '))
      awaitingFirst = false
    }
  }
  let out = keep.join('\n')
  if (out.length > maxChars) out = out.slice(0, maxChars - 1) + '…'
  return out
}

/**
 * 决定这一轮要不要注入自我认知。
 * 返回 { text, yield: 'soul-md' | null, bytes }
 */
export function selfInjection(settings) {
  const mode = String(settings?.selfMode || 'off')
  if (mode !== 'digest' && mode !== 'full') return { text: '', yield: null }

  const soul = soulPersona()
  // soul-md 还活着 → 让位。它注的是完整卡，比我们的摘要更全。
  if (soul.present) return { text: '', yield: 'soul-md' }

  const self = readSelf()
  let body = self.text
  let src = 'self.md'
  // self.md 还没播种 → 退而用 soul-md 的卡（它只是不注入了，文件还在）
  if (!body.trim() && soul.text) { body = soul.text; src = 'soul-md 卡（未播种）' }
  if (!body.trim()) return { text: '', yield: null }

  const maxChars = Number(settings?.selfMaxChars) || 1200
  const out = mode === 'full' ? body.slice(0, Math.max(maxChars, body.length)) : condense(body, maxChars)
  if (!out.trim()) return { text: '', yield: null }
  return {
    text: `【我是谁】\n${out.trim()}`,
    yield: null,
    bytes: out.length,
    source: src,
  }
}
