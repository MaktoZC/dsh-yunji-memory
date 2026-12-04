/**
 * lib/importers.js —— 从现有各套记忆系统只读导入
 * ============================================================================
 * 🔴 铁律：这里只读，绝不回写源系统。所有源的格式差异都在本文件里消化。
 *
 * 四个源：
 *   fish   —— dsh-fish-memory：~/.dsh/fish-memory/*.json，{version, policy, memories[]}
 *             条目形状 {id,text,at,createdAt,category,importance,tags,source}
 *   ling   —— 灵枢 dsh-memory：~/.dsh/.dsh-memory/data/mdcg/contextual/*.md（YAML frontmatter + 正文）
 *             这些是原始对话片段，不是提炼记忆 → 默认标低 importance，且过滤短句
 *   lingd  —— 灵枢 hippocampus/decisions.jsonl：审核决议，转成 event 类记忆
 *   soul   —— dsh-soul-md：memory/*.md + memory/<persona>/core.md + memory/<persona>/topics/*.md
 *             人格长期记忆，按 "## 日期 — 主题" 分块，一块一条
 *             除一次性导入 importSoul 外，还有增量同步 syncSoul（按相对路径 + 标题对齐）
 * ============================================================================
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DSH_HOME, addMemory, findDuplicate, fingerprint, appendLog } from './store.js'

const MAX_FILE_BYTES = 40 * 1024 * 1024

function readJson(file) {
  try {
    if (!existsSync(file)) return null
    if (statSync(file).size > MAX_FILE_BYTES) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch { return null }
}

function readText(file) {
  try { return readFileSync(file, 'utf8') } catch { return null }
}

function listFiles(dir, filter) {
  try {
    return readdirSync(dir)
      .filter(filter)
      .map((n) => join(dir, n))
      .filter((p) => { try { return statSync(p).isFile() } catch { return false } })
  } catch { return [] }
}

/** ---------- 1) fish-memory ---------- */
export function importFish(store, { dryRun }) {
  const dir = join(DSH_HOME, 'fish-memory')
  const files = listFiles(dir, (n) => n.endsWith('.json') && !n.endsWith('.bak'))
  const results = []
  for (const file of files) {
    const j = readJson(file)
    if (!j || !Array.isArray(j.memories)) continue
    const name = file.split(/[\\/]/).pop()
    const isWs = name.startsWith('ws_')
    for (const m of j.memories) {
      const text = String(m?.text || '').trim()
      if (text.length < 6) continue   // 太短没有信息量
      const input = {
        text,
        category: m.category || 'fact',
        importance: typeof m.importance === 'number' ? m.importance : 0.5,
        factsKey: m.factsKey || null,
        tags: Array.isArray(m.tags) ? m.tags : [],
        source: isWs ? `fish:ws:${name.slice(0, 40)}` : `fish:session:${name.slice(0, 48)}`,
        sourceRef: m.id || null,
        createdAt: m.createdAt || m.at || null,
      }
      if (dryRun) {
        results.push({ text: text.slice(0, 40), dup: !!findDuplicate(store, text) })
      } else {
        const r = addMemory(store, input)
        results.push({ text: text.slice(0, 40), added: r.added })
      }
    }
  }
  return results
}

/** ---------- 2) 灵枢 contextual（原始对话片段，低价值） ---------- */
const TRIVIAL_RE = /^(好|嗯|哦|行|可以|继续|谢谢|ok|OK|你好|在吗|测试)[。！？!?.…~～]*$/
const QUESTION_ONLY_RE = /^[^。！？!?]{2,40}(吗|呢|？|\?)$/

export function importLing(store, { dryRun, minChars = 12, skipQuestions = true, maxImportance = 0.4 } = {}) {
  const dir = join(DSH_HOME, '.dsh-memory', 'data', 'mdcg', 'contextual')
  const files = listFiles(dir, (n) => n.endsWith('.md'))
  const results = []
  let skipped = 0

  for (const file of files) {
    const raw = readText(file)
    if (!raw) continue
    // frontmatter 与正文以第一个独立 --- 分隔
    const parts = raw.split(/^---\s*$/m)
    const body = (parts.length >= 3 ? parts.slice(2).join('---') : raw).trim()
    const fmText = parts.length >= 3 ? parts[1] : ''

    const text = body
      .replace(/\[SWITCHMAN:[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim()

    if (text.length < minChars) { skipped++; continue }
    if (TRIVIAL_RE.test(text)) { skipped++; continue }
    if (skipQuestions && QUESTION_ONLY_RE.test(text)) { skipped++; continue }
    // 过长的对话正文不是记忆，是转录
    if (text.length > 1200) { skipped++; continue }

    const role = /role:\s*"?user"?/.test(fmText) ? 'user' : 'assistant'
    const created = (fmText.match(/created_at:\s*([\d.]+)/) || [])[1]
    const createdAt = created ? new Date(parseFloat(created) * 1000).toISOString() : null
    const id = (fmText.match(/id:\s*"?([\w]+)"?/) || [])[1] || null

    const input = {
      text,
      category: 'event',
      importance: role === 'user' ? maxImportance - 0.1 : maxImportance,
      factsKey: null,
      tags: ['灵枢', role],
      source: 'ling:contextual',
      sourceRef: id,
      createdAt,
    }
    if (dryRun) {
      results.push({ text: text.slice(0, 40), dup: !!findDuplicate(store, text) })
    } else {
      const r = addMemory(store, input)
      results.push({ text: text.slice(0, 40), added: r.added })
    }
  }
  return { results, skipped, total: files.length }
}

/** ---------- 3) 灵枢 decisions ---------- */
export function importLingDecisions(store, { dryRun } = {}) {
  const file = join(DSH_HOME, '.dsh-memory', 'data', 'mdcg', 'hippocampus', 'decisions.jsonl')
  const raw = readText(file)
  if (!raw) return { results: [], total: 0 }
  const results = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    const reason = String(j?.reason || '').trim()
    if (reason.length < 10) continue
    const input = {
      text: `灵枢审核（${j.decision || 'accept'}）：${reason}`,
      category: 'event',
      importance: 0.45,
      tags: ['灵枢', '审核', j.decision || 'accept'],
      source: 'ling:decisions',
      sourceRef: j.pid || null,
      createdAt: j.t ? new Date(j.t * 1000).toISOString() : null,
    }
    if (dryRun) {
      results.push({ text: input.text.slice(0, 40), dup: !!findDuplicate(store, input.text) })
    } else {
      const r = addMemory(store, input)
      results.push({ text: input.text.slice(0, 40), added: r.added })
    }
  }
  return { results, total: results.length }
}

/** ---------- 4) soul-md 人格记忆 ---------- */

/**
 * 扫 ~/.dsh/soul-md/memory，列出全部要读的文件。
 * 三个位置：
 *   memory/*.md                  → kind='flat'    （旧扁平文件）
 *   memory/<persona>/core.md     → kind='core'
 *   memory/<persona>/topics/*.md → kind='topic'   （每个 topic 文件一个来源）
 * rel 是相对 memory 根的路径（正斜杠统一）：'persona.md' / 'persona/core.md' /
 * 'AI/topics/project-foo.md'。不同 persona、不同 topic 因此不会撞。
 */
/**
 * 扫 soul-md/memory 下的所有 .md。
 * 🔴 必须回报 baseOk：base 读不到时 files 会是空的，而空列表会让 syncSoul 认为
 *    "文件全没了" → 把全部 soul 记忆归档。读不到 ≠ 文件被删，调用方要能分辨。
 */
function collectSoulFiles() {
  const base = join(DSH_HOME, 'soul-md', 'memory')
  const relOf = (file) => file.slice(base.length + 1).split(/[\\/]/).join('/')
  const files = []

  for (const f of listFiles(base, (n) => n.endsWith('.md'))) {
    files.push({ file: f, kind: 'flat', rel: relOf(f), personaTag: 'soul' })
  }

  let dirs = []
  let baseOk = true
  try {
    dirs = readdirSync(base)
  } catch (e) {
    // 目录不存在属于"真的没有"，算正常；其他错误（权限/IO）是读失败，不能当成空
    baseOk = e?.code === 'ENOENT'
    dirs = []
  }
  for (const d of dirs) {
    const p = join(base, d)
    try { if (!statSync(p).isDirectory()) continue } catch { continue }

    const core = join(p, 'core.md')
    if (existsSync(core)) files.push({ file: core, kind: 'core', rel: relOf(core), personaTag: d })

    // topics/ 可能根本不存在 —— listFiles 内部有 try/catch，返回 []，不抛
    for (const tf of listFiles(join(p, 'topics'), (n) => n.endsWith('.md'))) {
      files.push({ file: tf, kind: 'topic', rel: relOf(tf), personaTag: d })
    }
  }
  return { base, files, baseOk }
}

/** 把一个 soul 文件按 "## " 切块：一块 = 一条记忆（日期 — 主题） */
function splitSoulBlocks(raw) {
  const out = []
  for (const block of raw.split(/^##\s+/m).slice(1)) {
    const lines = block.split(/\r?\n/)
    const heading = (lines[0] || '').trim()
    const body = lines.slice(1).join('\n').trim()
    if (!heading) continue
    const text = body ? `${heading}\n${body}` : heading
    if (text.length < 10) continue
    const dateMatch = heading.match(/(\d{4}-\d{2}-\d{2})/)
    out.push({
      heading,
      text,
      createdAt: dateMatch ? new Date(`${dateMatch[1]}T00:00:00+08:00`).toISOString() : null,
    })
  }
  return out
}

function soulTags(meta) {
  return [meta.personaTag, '人格记忆']
}

/** 标题里的日期时间前缀，例如 "2026-11-10 13:58 — 配置 / GLM-4.6" → "2026-11-10 13:58" */
function stampOf(heading) {
  const m = String(heading || '').match(/^(\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2})?)/)
  return m ? m[1].replace(/\s+/g, ' ') : null
}

function soulInput(block, meta) {
  return {
    text: block.text,
    category: 'identity',
    importance: 0.72,
    factsKey: null,
    tags: soulTags(meta),
    source: `soul:${meta.kind}`,
    sourceRef: meta.rel,
    createdAt: block.createdAt,
  }
}

/** 按 soul 来源建索引：rel → 该文件的记忆数组（保持 store 里的出现顺序） */
function buildSoulIndex(store, rels) {
  const relByBase = new Map()
  for (const rel of rels) {
    const b = rel.split('/').pop()
    if (!relByBase.has(b)) relByBase.set(b, [])
    relByBase.get(b).push(rel)
  }
  // 旧数据的 sourceRef 只是文件名（core.md / persona.md）—— 唯一同名时可映射到新路径。
  // 不映射的话：旧条会被判成"消失"而归档，新块又被 addMemory 的全局去重吸住加不进来，
  // 等于两头落空。
  const resolve = (ref) => {
    if (!ref) return null
    if (rels.has(ref)) return ref
    if (!ref.includes('/')) {
      const cands = relByBase.get(ref) || []
      if (cands.length === 1) return cands[0]
    }
    return null
  }

  const byRel = new Map()
  for (const m of store.memories) {
    if (!String(m.source || '').startsWith('soul:')) continue
    const rel = resolve(m.sourceRef)
    if (!rel) continue           // 映射不上 → 留作 archiveMissing 处理
    if (!byRel.has(rel)) byRel.set(rel, [])
    byRel.get(rel).push(m)
  }
  return { byRel, resolve }
}

/** ---------- 4.1) 一次性导入（保留原签名与返回结构） ---------- */
export function importSoul(store, { dryRun } = {}) {
  const { files } = collectSoulFiles()
  const results = []
  for (const meta of files) {
    const raw = readText(meta.file)
    if (!raw) continue
    for (const block of splitSoulBlocks(raw)) {
      if (dryRun) {
        results.push({ text: block.heading.slice(0, 40), dup: !!findDuplicate(store, block.text) })
      } else {
        const r = addMemory(store, soulInput(block, meta))
        results.push({ text: block.heading.slice(0, 40), added: r.added })
      }
    }
  }
  return results
}

/**
 * ---------- 4.2) 增量同步（soul-md → 总账） ----------
 * 块的身份 = 相对路径 + 块标题行（标题里的日期时间前缀作次选），序号只在
 * "本文件记录数 == 块数"时兜底；全库同正文的孪生记录只保护不改写。
 * 于是：新增块 → 新增；正文变了 → 原地更新（importance 保持原值）；文件里没了 → 归档。
 * 重复跑不产生变化；archiveMissing 只影响"消失的块"。
 * @returns {{scanned:number, added:number, updated:number, archived:number, unchanged:number}}
 */
export function syncSoul(store, { dryRun = false, archiveMissing = true } = {}) {
  const { files, baseOk } = collectSoulFiles()
  const rels = new Set(files.map((f) => f.rel))
  const { byRel, resolve } = buildSoulIndex(store, rels)

  // 🔴 读失败的文件：它们的块这轮没进 seen，但那是"没读到"不是"文件没了"。
  //    这些 rel 下已有的记录必须豁免归档，否则一次权限抖动就能整批清空。
  const unreadable = new Set()
  if (!baseOk) {
    appendLog('syncSoul: soul-md/memory 目录读取失败，本轮跳过一切归档')
  }

  // 🔴 全库同正文索引：addMemory 是全库去重，"persona.md" 与 "persona/core.md" 前几块
  //    正文完全相同时，store 里只会留一条记录、且只挂在其中一个文件名下。另一个文件
  //    的对应块必须认得这条"孪生记录"（视为 unchanged 并保护起来），否则它会按序号
  //    错认成别的块去改写正文，两个文件每轮互相翻转，永远不会收敛。
  const byTextGlobal = new Map()
  for (const m of store.memories) {
    if (!String(m.source || '').startsWith('soul:')) continue
    const k = String(m.text || '')
    if (!byTextGlobal.has(k)) byTextGlobal.set(k, [])
    byTextGlobal.get(k).push(m)
  }

  const now = new Date().toISOString()
  const seen = new Set()      // 本轮"文件里还有"的记忆对象（对象引用）
  const used = new Set()      // 本轮已被某个块认领的记录（全局，防一条被认两次）
  let scanned = 0, added = 0, updated = 0, archived = 0, unchanged = 0

  for (const meta of files) {
    const raw = readText(meta.file)
    if (raw === null) {
      // 读失败 ≠ 文件没了：这个 rel 下的现存记录本轮豁免归档
      unreadable.add(meta.rel)
      appendLog(`syncSoul: 读不到 ${meta.rel}，其下记忆本轮不归档`)
      continue
    }
    if (!raw) continue
    const blocks = splitSoulBlocks(raw)
    const list = byRel.get(meta.rel) || []

    // 文件内索引：标题行、标题里的日期时间前缀
    const byHeading = new Map()
    const byStamp = new Map()
    for (const m of list) {
      const first = String(m.text || '').split('\n')[0].trim()
      if (!byHeading.has(first)) byHeading.set(first, [])
      byHeading.get(first).push(m)
      const st = stampOf(first)
      if (st) {
        if (!byStamp.has(st)) byStamp.set(st, [])
        byStamp.get(st).push(m)
      }
    }
    const take = (arr) => (arr || []).find((m) => !used.has(m)) || null

    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index]
      scanned++

      // ① 标题行完全一致 → 就是这条（正文变了就原地更新，序号不会错位）
      let existing = take(byHeading.get(block.heading))
      // ② 标题被改过：用标题里的日期时间前缀认领
      if (!existing) existing = take(byStamp.get(stampOf(block.heading)))
      // ③ 全库同正文的孪生记录（被 addMemory 去重合并到别的文件名下）→ 什么都不做
      let collapsed = false
      if (!existing) {
        const twin = (byTextGlobal.get(block.text) || []).find((m) => !used.has(m))
        if (twin) { existing = twin; collapsed = true }
      }
      // ④ 兜底：只有条数与块数严格相等时，才敢按序号对位
      if (!existing && list.length === blocks.length) {
        const at = list[index]
        if (at && !used.has(at)) existing = at
      }

      if (existing) {
        used.add(existing)
        seen.add(existing)
        // 孪生记录：正文已一致，绝不改它的 source/sourceRef，否则两边互相翻转
        if (collapsed) { unchanged++; continue }

        const source = `soul:${meta.kind}`
        const tags = soulTags(meta)
        const tagsSame = Array.isArray(existing.tags)
          && existing.tags.length === tags.length
          && tags.every((t) => existing.tags.includes(t))
        const changed = existing.text !== block.text
          || existing.status === 'archived'
          || existing.source !== source
          || existing.sourceRef !== meta.rel
          || !tagsSame
        if (!changed) { unchanged++; continue }

        updated++
        if (!dryRun) {
          existing.text = block.text
          // 正文变了必须重算指纹，否则全库去重（findDuplicate）会拿旧指纹误判
          existing.fingerprint = fingerprint(block.text)
          existing.tags = tags
          existing.source = source
          existing.sourceRef = meta.rel
          if (existing.status === 'archived') existing.status = 'active'
          existing.updatedAt = now
          // importance 刻意保持原值：用户在 GUI 里调过就别被同步重置
        }
        continue
      }

      // ---- 新增块 ----
      if (dryRun) {
        const dup = findDuplicate(store, block.text)
        if (dup) { unchanged++; seen.add(dup) } else added++
        continue
      }
      const r = addMemory(store, soulInput(block, meta))
      if (r.added) {
        added++
        // 🔴 必须记进 seen：否则下面的 archiveMissing 会把"刚加进来的"当成
        //    "文件里已经没有的"，同一轮里自己把自己归档掉。
        if (r.record) seen.add(r.record)
        continue
      }
      // 被全库去重吸收：算"没变化"，并把它护住，别在同轮又被判成消失
      unchanged++
      if (r.existing) seen.add(r.existing)
    }
  }

  if (archiveMissing && baseOk) {
    for (const m of store.memories) {
      if (!String(m.source || '').startsWith('soul:')) continue
      if (seen.has(m)) continue
      if (m.status === 'archived') continue
      // 本轮读失败的文件 → 豁免（"读不到"不是"文件里没了"）
      const rel = resolve(m.sourceRef)
      if (rel && unreadable.has(rel)) continue
      archived++
      if (!dryRun) { m.status = 'archived'; m.updatedAt = now }
    }
  }

  return { scanned, added, updated, archived, unchanged, unreadable: unreadable.size }
}

/** 统一入口 */
export function runImport(store, source, opts = {}) {
  const dryRun = opts.dryRun !== false
  const before = store.memories.length
  let out
  switch (source) {
    case 'fish': out = { results: importFish(store, { dryRun }) }; break
    case 'ling': out = importLing(store, { dryRun, ...opts }); break
    case 'lingd': out = importLingDecisions(store, { dryRun }); break
    case 'soul': out = { results: importSoul(store, { dryRun }) }; break
    case 'soulsync': {
      const ss = syncSoul(store, { dryRun })
      out = { results: [], sync: ss }
      break
    }
    case 'all': {
      const all = []
      all.push(...importFish(store, { dryRun }))
      const l = importLing(store, { dryRun, ...opts })
      all.push(...l.results)
      all.push(...importLingDecisions(store, { dryRun }).results)
      all.push(...importSoul(store, { dryRun }))
      out = { results: all, lingSkipped: l.skipped, lingTotal: l.total }
      break
    }
    default: throw new Error(`未知来源：${source}（可选 fish / ling / lingd / soul / soulsync / all）`)
  }
  const after = store.memories.length
  const added = after - before
  const results = out.results || []

  // soulsync 的计数来自自身统计（归档/更新不计入 memories 长度差）
  if (out.sync) {
    return {
      source,
      dryRun,
      scanned: out.sync.scanned,
      added: out.sync.added,
      duplicates: out.sync.unchanged,
      updated: out.sync.updated,
      archived: out.sync.archived,
      unchanged: out.sync.unchanged,
      sample: [],
    }
  }

  return {
    source,
    dryRun,
    scanned: results.length,
    added,
    duplicates: results.filter((r) => r.dup === true || r.added === false).length,
    ...(out.lingSkipped !== undefined ? { lingSkipped: out.lingSkipped, lingTotal: out.lingTotal } : {}),
    sample: results.slice(0, 8),
  }
}
