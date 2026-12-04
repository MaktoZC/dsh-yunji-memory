/**
 * 两段式提炼的纯逻辑测试：会话分批 + 场景分析提示词契约。
 * 不碰真实库（只 import 模块，distill.js 顶层不写盘）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupBatches, ANALYSIS_INSTRUCTION } from '../lib/distill.js'

const c = (sid, text) => ({ sid, text, role: 'user', ts: 0, li: 0 })

test('按会话分批：同 sid 合一批，sid 切换一定断批', () => {
  const chunks = [c('a', 'x'.repeat(100)), c('a', 'y'.repeat(100)), c('b', 'z'.repeat(100))]
  const batches = groupBatches(chunks, 10000)
  assert.equal(batches.length, 2)
  assert.equal(batches[0].sid, 'a')
  assert.equal(batches[0].chunks.length, 2)
  assert.equal(batches[1].sid, 'b')
})

test('按会话分批：同 sid 超字数上限也断批，余下的进下一批', () => {
  const chunks = [c('a', 'x'.repeat(80)), c('a', 'y'.repeat(80))]
  const batches = groupBatches(chunks, 100)
  assert.equal(batches.length, 2)
  assert.equal(batches[1].chunks.length, 1)
})

test('按会话分批：空输入给空数组', () => {
  assert.deepEqual(groupBatches([], 9000), [])
})

test('场景分析提示词包含看懂聊什么的关键要素', () => {
  for (const key of ['主题', '在做什么', '卡点', '决定', '结论', '偏好']) {
    assert.ok(ANALYSIS_INSTRUCTION.includes(key), `缺「${key}」`)
  }
  assert.ok(ANALYSIS_INSTRUCTION.includes('不要 JSON'))
})
