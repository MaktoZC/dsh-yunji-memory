// memory_hub_autosummary 的离线用例（模块级规则 + addMemory 真实入册，不依赖宿主）。
// 从 lib/host.js 源码中直接取出规则常量做验证，避免把实现抄成另一份。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { emptyStore, addMemory, effectiveTier } from '../lib/store.js'

const src = readFileSync(join(import.meta.dirname, '..', 'lib', 'host.js'), 'utf-8')
assert.match(src, /name: 'memory_hub_autosummary'/)
assert.match(src, /AUTOSUMMARY_RULES\s*=\s*\{/)
assert.doesNotMatch(src.slice(src.indexOf("name: 'memory_hub_autosummary'")), /status: 'simulated'|mockContext/)

// 规则与 host.js 中 AUTOSUMMARY_RULES 保持一致（正则字面量核对）
const rules = {
  preferences: /喜欢|偏好|更.*好/,
  tasks: /做|开始|测试|运行|改了/,
  tasksExclude: /不|别|停止/,
  decisions: /ok|可以|同意|批准|好的|定下来/,
  questions: /[？?]/,
}
assert.match(src, /preferences: \/喜欢\|偏好\|更\.\*好\//)
assert.match(src, /tasks: \/做\|开始\|测试\|运行\|改了\//)
assert.match(src, /tasksExclude: \/不\|别\|停止\//)
assert.match(src, /decisions: \/ok\|可以\|同意\|批准\|好的\|定下来\//)
assert.match(src, /questions: \/\[\？\?\]\//)

const messages = [
  { id: 'm1', role: 'user', content: '我更喜欢蓝色的' },
  { id: 'm2', role: 'user', content: '开始测试插件' },
  { id: 'm3', role: 'user', content: '不做这个了' },
  { id: 'm4', role: 'user', content: '好的，定下来' },
  { id: 'm5', role: 'user', content: '这个怎么用？' },
  { id: 'm6', role: 'assistant', content: '我喜欢机器人' }, // 助手消息不抽
]
const summary = { decisions: [], preferences: [], tasks: [], questions: [] }
for (const msg of messages) {
  if (msg.role !== 'user') continue
  const text = msg.content.toLowerCase()
  let bucket = null
  if (rules.preferences.test(text)) bucket = 'preferences'
  else if (rules.tasks.test(text) && !rules.tasksExclude.test(text)) bucket = 'tasks'
  else if (rules.decisions.test(text)) bucket = 'decisions'
  else if (rules.questions.test(msg.content)) bucket = 'questions'
  if (bucket) summary[bucket].push({ source: msg.id, text: msg.content })
}
assert.deepEqual(summary.decisions.map((x) => x.source), ['m4'])
assert.deepEqual(summary.preferences.map((x) => x.source), ['m1'])
assert.deepEqual(summary.tasks.map((x) => x.source), ['m2'])
assert.deepEqual(summary.questions.map((x) => x.source), ['m5'])

// 真实入册：走 store.js 的 addMemory，确认条目可检索、分类/来源正确
const store = emptyStore()
const cfg = {
  preferences: { category: 'preference', prefix: '用户偏好：', importance: 0.6 },
  tasks: { category: 'task', prefix: '任务确认：', importance: 0.5 },
  decisions: { category: 'agreement', prefix: '用户批准：', importance: 0.6 },
  questions: { category: 'fact', prefix: '待回答问题：', importance: 0.4 },
}
for (const [bucket, items] of Object.entries(summary)) {
  for (const item of items) {
    const c = cfg[bucket]
    const r = addMemory(store, {
      text: c.prefix + item.text,
      category: c.category,
      importance: c.importance,
      tags: ['autosummary', bucket],
      source: 'autosummary',
      sourceRef: `autosummary:${item.source}`,
    })
    assert.equal(r.added, true)
  }
}
assert.equal(store.memories.length, 4)
assert.ok(store.memories.every((m) => m.source === 'autosummary' && m.tags.includes('autosummary')))
console.log('autosummary: ok')
