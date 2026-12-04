import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { fileURLToPath } from 'node:url'
import { dirname, join as pjoin } from 'node:path'

const LIB = pjoin(dirname(dirname(fileURLToPath(import.meta.url))), 'lib') + '/'
const root = mkdtempSync(join(tmpdir(), 'mh2-'))
process.env.DSH_HOME = root
mkdirSync(join(root, 'memory-hub'), { recursive: true })
const store = await import(pathToFileURL(LIB + 'store.js').href)

const results = []
const ok = (n, c, e = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? '  — ' + e : ''}`)

// store.json 变成一个同名目录 → existsSync=true 但 readFileSync 抛 EISDIR
const p = join(root, 'memory-hub', 'store.json')
mkdirSync(p, { recursive: true })

let s, threw = null
try { s = store.loadStore() } catch (e) { threw = e }
ok('读不出时不抛异常', threw === null, threw?.message)
ok('读不出时返回空骨架', Array.isArray(s?.memories) && s.memories.length === 0)

// 关键：返回空库后立刻 save，必须被拦下（这才是真正防覆盖的那一步）
rmSync(p, { recursive: true })
writeFileSync(p, JSON.stringify({ version: 2, memories: [{ id: 'x', text: '原有记忆', status: 'active', tier: 'long', category: 'fact', importance: 0.5 }], imports: {}, settings: {} }), 'utf8')

// 模拟"读到空库 → 拿去写"
let threw2 = null
try { store.saveStore({ memories: [], imports: {}, settings: {} }) } catch (e) { threw2 = e }
ok('空库回写被拦下', threw2?.code === 'EMPTY_OVERWRITE', threw2?.message || 'no throw')

const after = store.loadStore()
ok('原有记忆未被覆盖', after.memories.length === 1 && after.memories[0].text === '原有记忆', `${after.memories.length} 条`)

console.log(results.join('\n'))
const bad = results.filter((r) => r.startsWith('FAIL'))
console.log(`\n${results.length - bad.length}/${results.length} passed`)
process.exit(bad.length ? 1 : 0)
