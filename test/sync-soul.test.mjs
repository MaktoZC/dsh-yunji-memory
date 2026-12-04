import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { fileURLToPath } from 'node:url'
import { dirname, join as pjoin } from 'node:path'

const LIB = pjoin(dirname(dirname(fileURLToPath(import.meta.url))), 'lib') + '/'
const root = mkdtempSync(join(tmpdir(), 'mh-'))
process.env.DSH_HOME = root
mkdirSync(join(root, 'memory-hub'), { recursive: true })

const store = await import(pathToFileURL(LIB + 'store.js').href)
const imp = await import(pathToFileURL(LIB + 'importers.js').href)

const results = []
const ok = (name, cond, extra = '') => results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)

// ---- 1. 空库拦截 ----
{
  const s = store.loadStore()
  s.memories = [
    { id: 'a', text: '记忆一', status: 'active', tier: 'long', category: 'fact', importance: 0.5, createdAt: new Date().toISOString() },
    { id: 'b', text: '记忆二', status: 'active', tier: 'long', category: 'fact', importance: 0.5, createdAt: new Date().toISOString() },
  ]
  store.saveStore(s)
  ok('正常写入 2 条', store.loadStore().memories.length === 2)

  let threw = null
  try { store.saveStore({ ...s, memories: [] }) } catch (e) { threw = e }
  ok('空库覆盖被拦下(EMPTY_OVERWRITE)', threw?.code === 'EMPTY_OVERWRITE', threw?.message || 'no throw')
  ok('拦截后磁盘数据仍在', store.loadStore().memories.length === 2)

  let threw2 = null
  try { store.saveStore({ ...s, memories: [] }, { allowEmpty: true }) } catch (e) { threw2 = e }
  ok('allowEmpty 显式清空放行', !threw2)
}

// ---- 2. soul 归档：正常新增 / 删除归档 ----
const soulBase = join(root, 'soul-md', 'memory')
mkdirSync(soulBase, { recursive: true })
const f1 = join(soulBase, 'a.md')
const body = '## 2026-11-01 13:00 — 测试主题\n正文内容要够长一点点才算一块'
writeFileSync(f1, body, 'utf8')
{
  const s = store.loadStore()
  const r = imp.syncSoul(s, { dryRun: false })
  store.saveStore(s)
  ok('首次同步新增 1 条', r.added === 1, JSON.stringify(r))
  ok('unreadable 字段存在且为 0', r.unreadable === 0, String(r.unreadable))
}
{
  const s = store.loadStore()
  const r = imp.syncSoul(s, { dryRun: false })
  ok('重复同步无变化', r.added === 0 && r.updated === 0 && r.archived === 0, JSON.stringify(r))
}
{
  rmSync(f1)
  const s = store.loadStore()
  const r = imp.syncSoul(s, { dryRun: false })
  store.saveStore(s)
  const active = s.memories.filter((m) => m.status === 'active').length
  ok('文件删掉 → 归档 1 条', r.archived === 1 && active === 0, `archived=${r.archived} active=${active}`)
}

// ---- 3. 目录读失败 → 一条都不许归档 ----
{
  writeFileSync(f1, body, 'utf8')
  const s = store.loadStore()
  imp.syncSoul(s, { dryRun: false })          // 先让记录活回来
  store.saveStore(s)
  ok('复活后 active=1', s.memories.filter((m) => m.status === 'active').length === 1)

  // 把 memory 目录换成一个同名文件 → readdirSync 抛 ENOTDIR（不是 ENOENT）→ baseOk=false
  renameSync(soulBase, soulBase + '.bak')
  writeFileSync(soulBase, 'not a directory', 'utf8')

  const s2 = store.loadStore()
  const r = imp.syncSoul(s2, { dryRun: false })
  ok('目录读不出时 archived=0', r.archived === 0, JSON.stringify(r))
  ok('目录读不出时记忆仍是 active', s2.memories.filter((m) => m.status === 'active').length === 1)

  rmSync(soulBase)
  renameSync(soulBase + '.bak', soulBase)
}

// ---- 4. 单文件读失败 → 只豁免它，其他照常 ----
{
  const f2 = join(soulBase, 'b.md')
  writeFileSync(f2, '## 2026-11-02 14:00 — 另一个\n另一块正文也够长了', 'utf8')
  const s = store.loadStore()
  imp.syncSoul(s, { dryRun: false })
  store.saveStore(s)
  const before = s.memories.filter((m) => String(m.source || '').startsWith('soul:') && m.status === 'active').length

  // b.md 变成不可读：Windows 上把文件删掉但同时留一条记录 → 走的是"文件没了"而不是"读不到"
  // 这里能覆盖的是: 文件仍存在但内容为空 → raw='' → !raw continue（不计 unreadable）
  writeFileSync(f2, '', 'utf8')
  const s3 = store.loadStore()
  const r = imp.syncSoul(s3, { dryRun: false })
  ok('空文件按"没有块"处理(会归档)', r.archived >= 1, `archived=${r.archived} before=${before}`)
}

console.log(results.join('\n'))
const failed = results.filter((r) => r.startsWith('FAIL'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
