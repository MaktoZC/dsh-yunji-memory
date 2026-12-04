/**
 * dsh-yunji-memory（原 dsh-memory-hub）—— 统一记忆总账
 * ============================================================================
 * 解决的问题：记忆散在四套系统里（fish-memory / 灵枢 dsh-memory / soul-md 人格记忆 /
 *    conversations 归档），各有各的库、各有各的去重、换项目就换记忆。
 *
 * 做法：**不重写它们，旁挂一层总账**。
 *   - 单一权威库：$DSH_HOME/memory-hub/store.json，全局作用域（不随 session/workspace 切）
 *   - 四个导入器只读各源，去重合并进总账（source 字段保留出处，可追溯）
 *   - 对外只暴露 memory_hub_* 工具；注入默认 off，不打扰现有系统
 *
 * 🔴 接入约定（2026-11-03 踩过）：
 *   - cordis 只认 `export const name` + `export function apply(ctx, config)`
 *   - defineTool 不能裸 import @deepseek-ai/dsh-tools（桌面版不装），走 hostdeps 兜底
 *   - parameters 是**扁平映射** { 参数名: {type, description} }，不是 JSON Schema
 *   - systemPrompt.context 的 text() 是同步求值，且必须 interpolate:false
 * ============================================================================
 */
import { join } from 'node:path'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  DSH_HOME, HUB_DIR, STORE_PATH, TIER, TIER_RULES,
  loadStore, saveStore, addMemory, getMemory, listMemories, listGraveyard,
  scoreMemories, stats, emptyStore, tidyStore, strengthOf,
  effectiveTier, maybeConsolidate, fingerprint, normalize, similarity,
  CATEGORIES, PROFILE_CATEGORIES,
  reviseMemory, mergeMemories,
} from './store.js'
import { runImport, syncSoul } from './importers.js'
import {
  dayOf as distillDay_, listRawDays, readRaw, listDigestDays, readDigest as readDigest_,
  distillDay as distillDate, writeDigest as writeDigest_, cleanup as cleanup_,
  hasUntaggedRaw, draftDay, requestDraft, resolveLlm,
  pickCategory, pickImportance, DEFAULT_DISTILL_PROMPT,
} from './distill.js'
import {
  SELF_PATH, soulPersona, readSelf, writeSelf, seedFromSoul, condense, selfInjection,
} from './self.js'
// 注意：挖掘统一走 refreshQueue（它内部调 mineCandidates 并维护幂等账本），
// 不要在这里直接调 mineCandidates，否则绕过账本、队列里的候选会反复冒出来。
import {
  REFRACT_PATH, readCandidates, refreshQueue, absorbCandidates, dropCandidates,
  refractSettings,
} from './refract.js'

export const name = 'dsh-yunji-memory'
// systemPrompt 必须声明依赖，否则 ctx.systemPrompt 取值直接抛
// 「cannot get property "systemPrompt" without inject」（2026-11-13 实测踩到）。
export const inject = ['tools', 'webServer', 'systemPrompt']

// remember 的工具定义要在两处复用：① 插件全局注册一份（fish 不在时靠它）
// ② 每个会话的 agent.ctx 作用域里再注一份（作用域层覆盖全局同名的，fish 在也不撞）。
// 定义只有一份，存这里给 auto 段取。
let rememberOptsRef = null
let defineToolRef = null

const LOG = join(HUB_DIR, 'hub.log')
function log(msg) {
  try { appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`) } catch {}
}

// ---- 成稿触发（2026-12-02 重构，取代旧「模型选句 worker」）----
// 模块级：采集事件块（onEvent turn/end）、tick、手动成稿路由都要碰到它，块级作用域看不见。
// 采集轮结束计一轮；local 每轮到点异步冲一批（fire-and-forget），api 攒满 distillRoundsApi 才开一批。
// 在途不并发：draftDay 读写 store，撞车会丢改动。
let draftInFlight = false
let lastDraftAt = 0   // 上次成稿（含兜底/手动冲的）的时间戳，tick 的跨日兜底用它节流
const noteDraftRound = () => {
  try {
    const st = loadStore()
    if (st.settings?.autoDistill === false) return
    const mode = st.settings?.distillMode === 'api' ? 'api' : 'local'
    const today = distillDay_(new Date())
    // 跨日重置：昨天的轮数不该算进今天
    if (st.settings.distillLastDraftDay !== today) {
      st.settings.distillLastDraftDay = today
      st.settings.distillRoundCount = 0
    }
    st.settings.distillRoundCount = (Number(st.settings?.distillRoundCount) || 0) + 1
    saveStore(st)
    const need = mode === 'api'
      ? Math.max(1, Number(st.settings?.distillRoundsApi) || 10)
      : Math.max(1, Number(st.settings?.distillRoundsLocal) || 1)
    if (st.settings.distillRoundCount < need) return
    if (draftInFlight) return
    draftInFlight = true
    lastDraftAt = Date.now()
    draftDay(today)
      .then((r) => {
        // 成稿完成把轮数归零；失败不归零，计数继续攒、下一轮再冲（原料不丢）
        if (r && !r.error) {
          const st2 = loadStore()
          if (st2.settings.distillLastDraftDay === today) {
            st2.settings.distillRoundCount = 0
            saveStore(st2)
          }
        }
      })
      .catch((e) => log(`draft: ${today} 失败（${e?.message || String(e)}）`))
      .finally(() => { draftInFlight = false })
  } catch (e) { log(`draft round failed: ${e?.message || String(e)}`) }
}

/**
 * 把设置里的保留天数翻译成 cleanup() 的参数。
 * ⚠ 只在读得到数字时才传，读不到就返回 undefined 让 distill.js 用它的默认值——
 * 传 NaN 会把「保留天数」理解成「立刻删掉所有东西」，那是不可逆的。
 *
 * rawDays 例外地允许 0：cleanup() 只在 digest 已存在时才删 raw（distill.js:299），
 * 所以 0 = 「炼完就删」，等于把 raw 当缓存池用，不会误伤没炼过的原料。
 */
function keepArgs(store) {
  const num = (v, fallback, allowZero) => {
    const n = Number(v)
    if (Number.isFinite(n) && (n > 0 || (allowZero && n === 0))) return n
    return fallback
  }
  const out = {}
  const rawDays = num(store?.settings?.rawKeepDays, null, true)
  const rawUntaggedDays = num(store?.settings?.rawUntaggedDays, null, false)
  const distillDays = num(store?.settings?.distillKeepDays, null, false)
  if (rawDays !== null) out.rawDays = rawDays
  if (rawUntaggedDays !== null) out.rawUntaggedDays = rawUntaggedDays
  if (distillDays !== null) out.distillDays = distillDays
  return out
}

/** 面板显示用的同一个口径：读不到就用 distill.js 的默认值，别各自写死一份。 */
function rawKeepDaysOf(store) {
  return keepArgs(store).rawDays ?? KEEP.rawDays
}

// ---- 兜底 defineTool：把作者写的扁平参数映射编译成宿主那套原始 JSON Schema ----
// 🔴 2026-11-13 400 根因：宿主的 defineTool 内部会调 parameterSchemaSpecToJsonSchema()
//    + assertSupportedJsonSchema() 做「编译 + 校验」，把
//      { text: { type:'string', required:true, ... } }
//    编译成
//      { type:'object', properties:{ text:{type:'string',...} }, required:['text'] }
//    而插件树里找不到 @deepseek-ai/dsh-tools 时，兜底原来是 `return (options) => options`，
//    裸映射被原样透传给上游 —— 缺 type:'object' 根、属性级 required 也没上提，
//    上游按 11229「invalid function call parameters」整包 400，界面上就崩了。
//    对照：fish 的 remember 用的是**同样的写法**（属性级 required + 中文参数名），
//    但走的是真 defineTool，所以没事 —— 说明错的不是写法，是兜底没编译。
//    这里补齐等价编译，并做与宿主同档的本地校验：以后 schema 写错会当场抛在 hub.log 里。
const AUTHOR_ANNOTATIONS = ['description', 'title', 'default', 'examples']
const RAW_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  ...AUTHOR_ANNOTATIONS,
])

const isPlainRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function schemaAuthorError(path, msg) {
  throw new Error(`工具 schema 不合规：${path} ${msg}`)
}

function assertAuthorKeys(input, path, allowed) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) schemaAuthorError(path, `含不支持的键 "${key}"`)
  }
}

function copyAnnotations(input, node) {
  for (const key of AUTHOR_ANNOTATIONS) {
    if (Object.hasOwn(input, key)) node[key] = input[key]
  }
}

/** 编译一个属性表；属性级 required:true 会被上提到对象根的 required 数组 */
function compilePropertyMap(input, path) {
  if (!isPlainRecord(input)) schemaAuthorError(path, '必须是值 schema 的对象')
  const properties = {}
  const required = []
  for (const key of Object.keys(input)) {
    const prop = input[key]
    const propPath = `${path}.${key}`
    if (!isPlainRecord(prop)) schemaAuthorError(propPath, '必须是值 schema 对象')
    if (Object.hasOwn(prop, 'required')) {
      if (prop.required !== true) schemaAuthorError(propPath, '.required 只能是 true')
      required.push(key)
    }
    properties[key] = compileSchemaNode(prop, propPath, true)
  }
  const compiled = { properties }
  if (required.length > 0) compiled.required = required
  return compiled
}

/** 编译单个作者节点；allowRequired 只对「属性表里的属性」为真 */
function compileSchemaNode(input, path, allowRequired) {
  if (!isPlainRecord(input)) schemaAuthorError(path, '必须是值 schema 对象')
  const authorKeys = [...AUTHOR_ANNOTATIONS, ...(allowRequired ? ['required'] : [])]
  const node = {}
  if (Object.hasOwn(input, 'oneOf')) {
    assertAuthorKeys(input, path, [...authorKeys, 'oneOf', 'type'])
    if (Object.hasOwn(input, 'type')) schemaAuthorError(path, '不能同时声明 type 和 oneOf')
    if (!Array.isArray(input.oneOf) || input.oneOf.length < 2) {
      schemaAuthorError(path, '.oneOf 必须是至少两项的数组')
    }
    copyAnnotations(input, node)
    node.oneOf = input.oneOf.map((branch, i) => compileSchemaNode(branch, `${path}.oneOf[${i}]`, false))
    return node
  }
  const type = Object.hasOwn(input, 'type') ? input.type : undefined
  switch (type) {
    case 'json':
      // 纯标注节点：只留 annotations，不产出 type
      assertAuthorKeys(input, path, [...authorKeys, 'type'])
      copyAnnotations(input, node)
      return node
    case 'object': {
      assertAuthorKeys(input, path, [...authorKeys, 'type', 'properties', 'additionalProperties'])
      if (typeof input.additionalProperties !== 'boolean') {
        schemaAuthorError(path, '.additionalProperties 必须显式写 true 或 false')
      }
      node.type = 'object'
      copyAnnotations(input, node)
      node.additionalProperties = input.additionalProperties
      if (Object.hasOwn(input, 'properties')) {
        const compiled = compilePropertyMap(input.properties, `${path}.properties`)
        node.properties = compiled.properties
        if (compiled.required !== undefined) node.required = compiled.required
      }
      return node
    }
    case 'array':
      assertAuthorKeys(input, path, [...authorKeys, 'type', 'items'])
      node.type = 'array'
      copyAnnotations(input, node)
      if (Object.hasOwn(input, 'items')) node.items = compileSchemaNode(input.items, `${path}.items`, false)
      return node
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      assertAuthorKeys(input, path, [...authorKeys, 'type', 'enum', 'const'])
      node.type = type
      copyAnnotations(input, node)
      if (Object.hasOwn(input, 'enum')) {
        if (!Array.isArray(input.enum) || input.enum.length === 0) {
          schemaAuthorError(path, '.enum 必须是非空数组')
        }
        node.enum = Array.from(input.enum, (entry) => entry)
      }
      if (Object.hasOwn(input, 'const')) node.const = input.const
      return node
    default:
      schemaAuthorError(path, '.type 只能是 string/number/integer/boolean/null/array/object/json，或改用 oneOf')
  }
}

/** 与宿主 assertSupportedJsonSchema 同档的本地校验（不通过就当场抛） */
function assertSupportedSchema(schema, path) {
  const violations = []
  const walk = (node, p) => {
    if (!isPlainRecord(node)) {
      violations.push(`${p} 必须是 schema 对象`)
      return
    }
    for (const key of Object.keys(node)) {
      if (!RAW_KEYWORDS.has(key)) violations.push(`${p}.${key} 不是受支持的关键字`)
    }
    if (Object.hasOwn(node, 'required')) {
      if (!Array.isArray(node.required) || node.required.some((e) => typeof e !== 'string')) {
        violations.push(`${p}.required 必须是字符串数组`)
      } else if (isPlainRecord(node.properties)) {
        for (const key of node.required) {
          if (!Object.hasOwn(node.properties, key)) violations.push(`${p}.required 里的 "${key}" 不在 properties 中`)
        }
      } else {
        violations.push(`${p} 有 required 却没有 properties`)
      }
    }
    if (isPlainRecord(node.properties)) {
      for (const [k, v] of Object.entries(node.properties)) walk(v, `${p}.properties.${k}`)
    }
    if (Object.hasOwn(node, 'items')) walk(node.items, `${p}.items`)
    if (Array.isArray(node.oneOf)) node.oneOf.forEach((b, i) => walk(b, `${p}.oneOf[${i}]`))
    if (node.type === 'object' && typeof node.additionalProperties !== 'boolean' && path === '') {
      // 根层由调用方补，落到这里的只有嵌套 object，与宿主一致不强制
    }
  }
  walk(schema, path)
  if (violations.length > 0) throw new Error(`工具 schema 不合规：${violations.join('；')}`)
}

function defineToolFallback(options) {
  const compiled = compilePropertyMap(options.parameters, 'parameters')
  const parameters = {
    type: 'object',
    properties: compiled.properties,
    ...(compiled.required === undefined ? {} : { required: compiled.required }),
  }
  assertSupportedSchema(parameters, 'parameters')
  const outputSchema = compileSchemaNode(options.output.schema, 'output.schema', false)
  assertSupportedSchema(outputSchema, 'output.schema')

  const userExecute = options.execute
  const userRender = options.output.render
  if (typeof userExecute !== 'function') throw new Error(`defineTool(${options.name}): 缺 execute`)
  if (typeof userRender !== 'function') throw new Error(`defineTool(${options.name}): 缺 output.render`)

  const tool = {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: outputSchema,
      render(args, value) { return userRender(args, value) },
    },
    ...(options.deferLoading === true ? { deferLoading: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args, exec) { return userExecute(args, exec) },
  }
  return tool
}

/** 从宿主树取 defineTool，拿不到就用等价实现（抄 dsh-restart/lib/hostdeps.mjs 的思路） */
async function loadDefineTool() {
  const candidates = []
  const appdata = process.env.APPDATA
  if (appdata) {
    const npm = join(appdata, 'npm', 'node_modules', '@deepseek-ai')
    candidates.push(join(npm, 'dsh', 'node_modules', '@deepseek-ai'))
    candidates.push(npm)
  }
  const prof = join(DSH_HOME, 'profiles')
  try {
    const { readdirSync } = await import('node:fs')
    for (const p of readdirSync(prof)) candidates.push(join(prof, p, 'node_modules', '@deepseek-ai'))
  } catch {}

  for (const root of candidates) {
    try {
      const url = new URL(`file:///${join(root, 'dsh-tools', 'index.js').replace(/\\/g, '/')}`)
      const mod = await import(url.href)
      if (typeof mod.defineTool === 'function') return mod.defineTool
    } catch {}
  }
  // 兜底：本地等价实现（宿主没有也照样能跑）。
  // ⚠ 绝不能是 `(options) => options` —— 那样扁平参数映射会原样发给上游，
  //   缺 type:'object' 根 → 11229 整包 400（2026-11-13 的崩溃就是这么来的）。
  return defineToolFallback
}

const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{
    type: 'text',
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }],
}

export function apply(ctx, config) {
  log(`apply entered (tools=${typeof ctx?.tools?.register})`)

  // ---------------------------------------------------------------------------
  // 1) 工具
  // ---------------------------------------------------------------------------
  loadDefineTool().then((defineTool) => {
    defineToolRef = defineTool
    if (typeof ctx?.tools?.register !== 'function') {
      log('ctx.tools.register 不可用 —— 工具不注册')
      return
    }

    const register = (options) => {
      try {
        ctx.tools.register(defineTool(options))
        log(`tool ${options.name} registered`)
      } catch (e) {
        log(`tool ${options.name} FAILED: ${e?.message || String(e)}`)
      }
    }

    // ---- 状态 ----
    register({
      name: 'memory_hub_status',
      description: [
        '查看统一记忆总账「云芨」的状态：两层（长期 long / 短期 short）各有多少条、',
        '短期层平均强度、按来源/分类/状态的分布、规则参数、库文件路径。',
      ].join(''),
      parameters: {},
      output: textOutput,
      async execute() {
        const store = loadStore()
        // 读状态时顺手做一次维护，保证看到的是算过的数
        const t = tidyStore(store)
        if (t.promoted || t.faded) saveStore(store)
        // 「我是谁」层顺带报一句，省得再调一次 memory_hub_self
        let self = null
        try {
          const me = readSelf()
          const inj = selfInjection(store.settings)
          self = {
            mode: store.settings?.selfMode || 'off',
            exists: me.exists,
            bytes: me.bytes,
            injecting: !!inj.text,
            yieldingTo: inj.yield || null,
            path: SELF_PATH,
          }
        } catch {}
        return { ...stats(store), lastTidy: t, self }
      },
    })


    // ---- 搜索 ----
    register({
      name: 'memory_hub_search',
      description: [
        '在「云芨」里按关键词搜记忆。默认只看长期；传 tier:"short" 看短期记忆工作集，tier:"all" 两层都看。',
        'scope:"graveyard" 只看沉底层（衰减到底但保留下来的旧记忆），"all" 连沉底层一起搜；需要时能捞回来。',
        'recall=true 表示这是真的在回忆（会加一次命中、刷新鲜度、可能因此转正；沉底里的会被复活）；纯浏览别传。',
      ].join(''),
      parameters: {
        query: { type: 'string', description: '关键词或一句话' },
        limit: { type: 'number', description: '最多返回几条，默认 20' },
        status: { type: 'string', description: 'active（默认）/ superseded / archived / faded / all' },
        tier: { type: 'string', description: 'long（默认）/ short / all' },
        scope: { type: 'string', description: 'active（默认）/ graveyard（只看沉底）/ all（含沉底）' },
        recall: { type: 'boolean', description: 'true＝这次搜索算一次回忆，会增强命中的记忆' },
      },
      output: textOutput,
      async execute(args) {
        const store = loadStore()
        const q = String(args?.query || '').trim()
        const limit = Number(args?.limit) > 0 ? Math.min(Number(args.limit), 100) : 20
        const tierArg = String(args?.tier || 'long')
        const tier = tierArg === 'all' ? null : (tierArg === 'short' ? TIER.SHORT : TIER.LONG)
        const recall = args?.recall === true
        const status = args?.status || 'active'
        const scopeArg = String(args?.scope || 'active')
        const scope = ['graveyard', 'all'].includes(scopeArg) ? scopeArg : 'active'
        // 沉底范围收窄池子，而不是打完分再过滤：复活会把 status 改回 active，
        // 打完分再筛会把刚捞出来的那条又筛掉，用户看不到「捞回来了」。
        const pool = scope === 'graveyard'
          ? { ...store, memories: store.memories.filter((m) => m.status === 'faded') }
          : store

        if (!q) {
          if (scope === 'graveyard') {
            const list = listGraveyard(pool, { limit })
            return {
              total: list.length, tier: tierArg, scope,
              items: list.map(({ m, strength }) => ({ ...shape(m), strength: Number(strength.toFixed(3)) })),
            }
          }
          const list = listMemories(pool, { status, tier, limit })
          return { total: list.length, tier: tierArg, scope, items: list.map(shape) }
        }
        const scored = scoreMemories(pool, q, {
          max: limit, reinforce: recall, tier,
          includeFaded: scope !== 'active',
        })
        if (recall) saveStore(store)
        return {
          query: q,
          tier: tierArg,
          scope,
          recalled: recall,
          hits: scored.length,
          items: scored.map(({ m, score, revived }) => ({
            ...shape(m),
            score: Number(score.toFixed(3)),
            ...(revived ? { revived: true } : {}),
          })),
        }
      },
    })

    // ---- 新增 ----
    register({
      name: 'memory_hub_add',
      description: [
        '往「云芨」里加一条记忆。会自动去重（同条/极相似则只累加命中次数，重复多了会转正进长期）。',
        '默认进短期记忆（会衰减）；category 是 identity/agreement/stable_profile 或 importance>=0.75 时直接进长期。',
        'factsKey 用于「会变的那一个值」：同一 factsKey 的新值会让旧条变成 superseded。',
      ].join(''),
      parameters: {
        text: { type: 'string', description: '记忆内容，一句话说清一件事' },
        category: { type: 'string', description: 'fact 事实 / preference 喜好 / experience 经验 / agreement 约定 / event 事件 / task 任务 / identity 身份 / stable_profile 长期画像，默认 fact。经验＝做完一件事得到的结论、踩过的坑' },
        importance: { type: 'number', description: '0 到 1，默认 0.5；>=0.75 直接进长期' },
        factsKey: { type: 'string', description: '可选：这条讲的是哪件会变的事，如「端口.当前GUI」' },
        tags: { type: 'string', description: '可选：逗号分隔的关键词' },
        tier: { type: 'string', description: '可选：强制 short / long，不传就按规则判断' },
        exceptions: { type: 'array', items: { type: 'string' }, description: '可选：负边界清单——什么时候这条不算数，如「临时排查时除外」；检索命中时会随条展示' },
      },
      output: textOutput,
      async execute(args) {
        const text = String(args?.text || '').trim()
        if (!text) return { ok: false, error: 'text 不能为空' }
        const store = loadStore()
        const r = addMemory(store, {
          text,
          category: args?.category,
          importance: Number(args?.importance),
          factsKey: args?.factsKey || null,
          tags: String(args?.tags || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean),
          exceptions: Array.isArray(args?.exceptions) ? args.exceptions : [],
          source: 'manual',
          tier: args?.tier === TIER.SHORT || args?.tier === TIER.LONG ? args.tier : undefined,
        })
        if (r.added || r.promoted) saveStore(store)
        if (r.added) {
          return { ok: true, added: true, id: r.record.id, tier: effectiveTier(r.record), text: r.record.text }
        }
        return {
          ok: true, added: false, duplicate: true,
          existingId: r.existing?.id, existingText: r.existing?.text,
          tier: effectiveTier(r.existing),
          promoted: !!r.promoted,
          note: r.promoted ? '这条重复得够多，已转正进长期' : '重复出现，命中次数 +1',
        }
      },
    })

    // ---- remember：与 dsh-fish-memory 同名同语义的长期记忆入口 ----
    // 🔴 2026-11-13 用户要求：关掉 fish 之后，人设卡片里「调用 remember 工具记下来」
    //    这句话必须继续有效 —— 所以这里不做 memory_hub_add 的包装，而是**独立注册**
    //    一个同名 remember，参数名与语义照抄 fish（含中文参数名 `取代` / `事实键`），
    //    数据写进云芨总账。重名规则见下方 register 的 try/catch：fish 在时它会被挡掉。
    //
    //    source 选 'manual'：与 memory_hub_add 一致。两者语义相同（都是「此刻有人让我记」），
    //    不是导入来的（导入用 fish:/ling:/soul: 前缀，memory_hub_review 靠前缀筛）。
    //    用 'manual' 不会和 soul 的增量同步（soul: 前缀）打架，也不会被当成导入垃圾清理。
    const rememberOpts = ({
      name: 'remember',
      description:
        '把一件事记进长期记忆（以后每轮都可能想起来）。' +
        '**一条只装一件事** —— 一件事 = 一个属性、一个约定、一次事件；' +
        '「她身高一米七、体重52.5、平时侧睡」是**三件事**，分三次记（或一次说清一条），别挤在一条里。' +
        '只记长期有价值的事：ta 明确说的重要的话、约定、ta 的喜好、ta 的状态（生病/很累/很开心）、你们之间发生的事。' +
        '不要记日常琐事（吃了什么、今天天气怎样）、不要记你自己做过的事、不要记重复的东西。' +
        '同一条一天最多记一次。**记的时候安静地记，不要在回复里说「记下了」「我记住了」这种话** —— 那很像在汇报工作。',
      parameters: {
        text: {
          type: 'string',
          required: true,
          description:
            '要记住的事，一句话说清。**人称**：指它自己用它平时自称的那个词（默认「我」），用户是「ta」，' +
            '别人和别的 AI 直接写名字 —— 别把别人也写成「ta」。',
        },
        importance: {
          type: 'number',
          description:
            '**要不要每轮都挂在她眼前**（不是「重不重要」）：1 = 不主动提就会出事的（ta 的名字和你该怎么称呼 ta、称呼忌讳、约定承诺、' +
            '身体禁忌、生日纪念日）；0.5 = 其余全部（性格、喜好、书单、游戏、发生过的事）。拿不准写 0.5。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '几个关键词，方便以后被想起来（比如 ["睡觉","熬夜","约定"]）。',
        },
        supersede: {
          type: 'string',
          description:
            '可选。如果这次记的**是在更新一件以前记过的事**（状态变了：还没→已经、暂时→现在能了、' +
            '第几晚→第几晚），把**旧那条**的大意或原文片段填这儿（比如「拼团还没开」）。' +
            '那条会标成「已被取代」—— 不再被想起来，但东西还留着、能撤销。' +
            '**不是在更新旧的就别填**（只是相关、是另一件事，填了会把好记忆埋掉）。',
        },
        factsKey: {
          type: 'string',
          description:
            '可选。这条讲的是**哪一件事**，用「对象.方面」写，像 `她.身高`、`她.职业`、`约定.身边位置`。' +
            '**同一个键 = 同一件事** → 以后只留最新那条，旧的自动标「已被取代」（还留得住、能恢复）。' +
            '⚠ **键里不许写具体的值**：写 `她.身高`，不许写 `她.身高170` —— 写了值身高一变键就变，永远对不上。' +
            '⚠ **键要稳**（过一年还这么叫：`她.睡姿` ✓、`她.最近睡姿` ✗）。' +
            '⚠⚠ **不许用「万能键」**：`…话.内容`、`…相关`、`…其他`、`…的事` 这种什么都能装的一个都不许用 —— ' +
            '那会把几句毫不相干的话归成一件、收起来好几条。' +
            '⚠⚠ **每天都会记的流水不许给键**（作息、吃了什么、当天做了什么）—— ' +
            '那些是一件一件的事，不是同一个值的不同版本；给了同一个键就等于把流水删到只剩最后一天。' +
            '口诀：**这个键是给「会变的那一个值」用的吗？** 是就给，不是就留空。' +
            '⚠ 一次性的、以后不会再变的（某天发生的事），**留空就好** —— 拿不准就别填，别硬编。',
        },
        exceptions: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选。负边界清单：什么时候这条不算数（如「临时排查时除外」「报价场景不适用」）。' +
            '检索命中时会随条展示，提醒别在不该用的场合套用这条记忆。',
        },
        // 下面两个是 fish 那边的原始参数名，保留成别名：人设是从 fish 迁过来的，
        // 万一它按老名字调用也能命中，不必重学。
        事实键: { type: 'string', description: '（= factsKey，旧名）' },
        取代: { type: 'string', description: '（= supersede，旧名）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
        },
        // 记成功了就一句话，不多冒「记下了」
        render(_args, value) {
          if (value && value.ok === false) {
            return [{ type: 'text', text: '✗ ' + String(value.message || '没记住') }]
          }
          return [{ type: 'text', text: String((value && value.message) || '✓') }]
        },
      },
      // 落盘逻辑抽到模块级 rememberWrite：离线脚本可以直接拿它跑三条用例，
      // 测的就是部署后的那份代码，不是另抄一遍
      async execute(args) {
        return rememberWrite({ load: loadStore, save: saveStore, args })
      },
    })
    // 全局先注册一份（fish 不在的时候就是它在干活）。
    // fish 在的时候这次会抛重名，被 register 吞掉 —— 不要紧，下面 auto 段会在
    // 每个 agent 的 scope 里再注一份，而 scope 层是**覆盖**全局的（dsh-tools
    // view(): own 层后写入 inherited），所以谁先注册都抢不到它。
    rememberOptsRef = rememberOpts
    register(rememberOpts)

    // ---- 更新 / 归档 / 换层 ----
    register({
      name: 'memory_hub_update',
      description: [
        '改一条记忆的正文/重要度/状态/层级。按 id 定位。',
        'status: active / superseded / archived / faded；tier: short（放回短期记忆）/ long（升为长期）。',
        '把沉底里的条捞回来＝status:"active" + tier:"long"。',
      ].join(''),
      parameters: {
        id: { type: 'string', description: '记忆 id' },
        text: { type: 'string', description: '可选：新正文（会保留旧版历史，版本号 +1）' },
        importance: { type: 'number', description: '可选：新重要度 0-1' },
        status: { type: 'string', description: '可选：active / superseded / archived / faded' },
        tier: { type: 'string', description: '可选：short / long' },
        category: { type: 'string', description: '可选：改分类（preference 喜好 / experience 经验 / fact / event / task / identity / agreement / stable_profile）' },
        exceptions: { type: 'array', items: { type: 'string' }, description: '可选：负边界清单——什么时候这条不算数；传空数组 = 清空' },
        note: { type: 'string', description: '可选：这次修订的一句话说明，进历史轨迹' },
      },
      output: textOutput,
      async execute(args) {
        const store = loadStore()
        const r = applyMemoryUpdate(store, args)
        if (!r.ok) return r
        saveStore(store)
        return r
      },
    })

    // ---- 修订 / 合并：画像两栏的成长轨迹靠这两个动作攒出来 ----
    register({
      name: 'memory_hub_revise',
      description: [
        '修订或合并记忆。action=revise：把一条记忆写成新版本（旧正文自动进历史，版本号 +1，改过一次自动进长期）；',
        'action=merge：把几条撞车的记忆并成一条，其余降级为历史版本；action=history：看一条记忆的成长轨迹。',
        '同一个 factsKey 反复写入时 store 会自动修订，这个工具用于手动指定目标条目。',
      ].join(''),
      parameters: {
        action: { type: 'string', description: 'revise（默认）/ merge / history' },
        id: { type: 'string', description: 'action=revise/history 时的记忆 id' },
        text: { type: 'string', description: 'action=revise 时的新正文；action=merge 时的合并后正文（可选）' },
        ids: { type: 'array', description: 'action=merge 时要合并的记忆 id 列表（至少两条）；items: { type: "string" }' },
        into: { type: 'string', description: 'action=merge 时可指定哪条当主条（默认第一条）' },
        importance: { type: 'number', description: '可选：新重要度 0-1' },
        category: { type: 'string', description: '可选：顺便改分类' },
        note: { type: 'string', description: '可选：这次修订的说明' },
      },
      output: textOutput,
      async execute(args) {
        const action = String(args?.action || 'revise')
        const store = loadStore()

        if (action === 'history') {
          const m = getMemory(store, String(args?.id || ''))
          if (!m) return { ok: false, error: '找不到这条记忆' }
          return {
            ok: true,
            id: m.id,
            text: m.text,
            revision: typeof m.revision === 'number' ? m.revision : 1,
            createdAt: m.createdAt,
            lastRevisedAt: m.lastRevisedAt || null,
            history: (Array.isArray(m.revisions) ? m.revisions : []).map((r) => ({
              revision: r.revision, text: r.text, at: r.at, note: r.note || null,
            })),
          }
        }

        if (action === 'merge') {
          const ids = Array.isArray(args?.ids) ? args.ids : []
          const r = mergeMemories(store, ids, { text: args?.text, into: args?.into, importance: args?.importance })
          if (!r.ok) return r
          saveStore(store)
          return {
            ok: true,
            message: `合并了 ${r.merged + 1} 条，主条 ${r.record.id}（v${r.record.revision}）`,
            id: r.record.id,
            merged: r.merged,
            mergedIds: r.mergedIds,
            text: r.record.text,
          }
        }

        const m = getMemory(store, String(args?.id || ''))
        if (!m) return { ok: false, error: '找不到这条记忆' }
        const r = reviseMemory(store, m, {
          text: args?.text,
          importance: args?.importance,
          category: args?.category,
          note: args?.note,
        })
        if (r.reason === 'empty') return { ok: false, error: '新正文是空的' }
        saveStore(store)
        return {
          ok: true,
          message: r.revised
            ? `改好了，现在是 v${r.revision}${r.promoted ? '（已升进长期）' : ''}`
            : '正文没变，只把它记得更牢了一点',
          revised: !!r.revised,
          revision: r.revision,
          promoted: !!r.promoted,
          text: r.existing?.text,
        }
      },
    })

    // ---- 画像沉淀：规则挖候选 ----
    // 用户 2026-11-15：「写回去吧，这个也可以作为这个插件的机制」——
    // 记忆库里 preference 7 条 / experience 6 条，相对 143 条 event、125 条 fact
    // 几乎为空，因为旧链路没有东西真在归纳喜好与经验。这一支只做「挖 + 待确认」，
    // 归纳这一步交给人：插件里没有任何 LLM 调用，也不该假装有。
    register({
      name: 'memory_hub_refract',
      description: [
        '画像沉淀：从现有记忆里按规则挖「像喜好 / 像经验」的候选句子，放进待确认队列（refract.json），',
        '人工确认后才写进画像两栏。这是规则打分，不是模型归纳 —— 它会有误报，所以默认不自动转正。',
        'action=mine（默认）重挖一遍队列；action=absorb 收下候选（ids，可带 category 改归到另一栏）；',
        'action=drop 略过候选（ids，以后不再冒出来）。',
        'absorb 的语义是「这条记忆归错筐了」：把它从 fact/event 改归到喜好/经验并升为长期，旧分类记进 revisions —— 不复制新条目，正文不变。',
      ].join(''),
      parameters: {
        action: { type: 'string', description: 'mine（默认）/ absorb / drop' },
        ids: { type: 'array', items: { type: 'string' }, description: 'absorb / drop 时的候选 id 列表' },
        category: { type: 'string', description: 'absorb 时改归到哪一栏：preference / experience（默认按候选建议值）' },
        limit: { type: 'number', description: 'mine 时最多留几条候选，默认取设置里的 refractMaxItems' },
      },
      output: textOutput,
      async execute(args) {
        const action = String(args?.action || 'mine')
        const ids = Array.isArray(args?.ids) ? args.ids.map(String) : []
        const store = loadStore()
        const rs = refractSettings(store)

        if (action === 'mine') {
          const max = Number(args?.limit) > 0 ? Math.min(Number(args.limit), 50) : rs.max
          const r = refreshQueue(store, { max, minScore: rs.minScore, force: true })
          log(`refract mined: ${r.mined} 条候选`)
          return {
            ok: true,
            action,
            mined: r.mined,
            generatedAt: r.queue.generatedAt,
            queued: r.queue.candidates.length,
            path: REFRACT_PATH,
            minScore: rs.minScore,
            // 候选本身就是给人看的，直接带回来（最多 max 条，撑不爆）
            candidates: r.queue.candidates.map((c) => ({
              id: c.id, text: c.text, suggestCategory: c.suggestCategory,
              score: c.score, reason: c.reason,
            })),
            next: r.queue.candidates.length
              ? '看中哪条就用 action=absorb 带 ids 收下；不要的用 action=drop 略过'
              : '这次没挖到新候选（可能都已经在画像里，或者分数线太高）',
          }
        }

        if (action === 'absorb') {
          if (!ids.length) return { ok: false, error: 'absorb 需要 ids（候选 id 列表）' }
          const r = absorbCandidates(store, ids, { category: args?.category })
          if (r.recategorized) saveStore(store)
          const q = readCandidates()
          return {
            ok: true,
            action,
            recategorized: r.recategorized,
            skipped: r.skipped,
            absorbed: r.absorbed,
            missing: r.missing,
            skippedIds: r.skippedIds,
            missingIds: r.missingIds,
            queuedLeft: q.candidates.length,
            message: `收下 ${r.recategorized} 条进画像${r.skipped ? `，跳过 ${r.skipped} 条` : ''}`,
          }
        }

        if (action === 'drop') {
          if (!ids.length) return { ok: false, error: 'drop 需要 ids（候选 id 列表）' }
          const r = dropCandidates(ids)
          return {
            ok: true,
            action,
            dropped: r.dropped,
            missing: r.missing,
            queuedLeft: r.queue.candidates.length,
            message: `略过 ${r.dropped} 条，以后不会再挖出来`,
          }
        }

        return { ok: false, error: `不认识的 action：${action}（只认 mine / absorb / drop）` }
      },
    })

    // ---- 我是谁：自我认知层 ----
    // 对应 soul-md 的 soul_read / soul_update，但落在云芨自己的 self.md，
    // 不依赖 soul-md 插件在不在。soul-md 活着时它的注入会赢（见 lib/self.js）。
    register({
      name: 'memory_hub_self',
      description: [
        '「我是谁」层：读/改云芨自己的自我认知文件（$DSH_HOME/memory-hub/self.md），以及查看注入状态。',
        'action=status 看当前注入档位、soul-md 是否在让位、文件多大；',
        'action=read 读全文；action=update 整篇替换（会先备份）；action=seed 从 soul-md 的人设卡播种（已有内容要传 force）。',
        '注意：人设卡讲「我是什么样的人」，记忆讲「发生过什么」—— 别把事件往这里写。',
      ].join(''),
      parameters: {
        action: { type: 'string', description: 'status（默认）/ read / update / seed' },
        text: { type: 'string', description: 'action=update 时的新全文（Markdown）' },
        force: { type: 'boolean', description: 'action=seed 时覆盖已有 self.md' },
      },
      output: textOutput,
      async execute(args) {
        const action = String(args?.action || 'status')
        const store = loadStore()
        const settings = store.settings || {}
        const soul = soulPersona()
        const self = readSelf()

        if (action === 'read') {
          return {
            exists: self.exists,
            bytes: self.bytes,
            updatedAt: self.updatedAt,
            text: self.text,
          }
        }

        if (action === 'update') {
          if (typeof args?.text !== 'string' || !args.text.trim()) {
            return { ok: false, error: 'action=update 需要 text（整篇 Markdown）' }
          }
          const r = writeSelf(args.text)
          if (!r.ok) return r
          log(`self updated: ${r.bytes} chars`)
          return { ok: true, bytes: r.bytes, path: SELF_PATH }
        }

        if (action === 'seed') {
          const r = seedFromSoul({ force: args?.force === true })
          if (r.ok) log(`self seeded from soul-md card「${r.card}」: ${r.bytes}`)
          return { ...r, path: SELF_PATH }
        }

        // status
        const inj = selfInjection(settings)
        return {
          mode: settings.selfMode || 'off',
          maxChars: Number(settings.selfMaxChars) || 1200,
          path: SELF_PATH,
          self: {
            exists: self.exists,
            bytes: self.bytes,
            updatedAt: self.updatedAt,
            head: self.exists ? self.text.split(/\r?\n/)[0] : null,
          },
          soul: {
            present: soul.present,
            card: soul.card,
            cards: soul.cards,
            bytes: soul.text ? soul.text.length : 0,
            reason: soul.reason || null,
          },
          // 让位说明：soul-md 活着时云芨不注入，避免上下文里两份「我是谁」
          yielding: inj.yield || null,
          wouldInject: {
            bytes: inj.bytes || 0,
            source: inj.source || null,
          },
        }
      },
    })


    // ---- 手动维护：巩固 / 遗忘 ----
    register({
      name: 'memory_hub_tidy',
      description: [
        '立刻跑一次记忆维护：短期层里够格的转正进长期，强度掉到底的标记为 faded（遗忘）。',
        '平时有定时器自动跑，这里用于手动触发或排查。',
      ].join(''),
      parameters: {},
      output: textOutput,
      async execute() {
        const store = loadStore()
        const before = {
          short: store.memories.filter((m) => m.status === 'active' && effectiveTier(m) === TIER.SHORT).length,
          long: store.memories.filter((m) => m.status === 'active' && effectiveTier(m) === TIER.LONG).length,
        }
        const t = tidyStore(store)
        saveStore(store)
        return {
          ok: true,
          before,
          promoted: t.promoted,
          faded: t.faded,
          after: {
            short: store.memories.filter((m) => m.status === 'active' && effectiveTier(m) === TIER.SHORT).length,
            long: store.memories.filter((m) => m.status === 'active' && effectiveTier(m) === TIER.LONG).length,
          },
        }
      },
    })

    // ---- 导入 ----
    register({
      name: 'memory_hub_import',
      description: [
        '从现有记忆系统只读导入到统一总账。source: fish / ling / lingd / soul / soulsync / all。',
        '默认 dryRun=true 只扫描不写入（先看会并入多少、重复多少）。',
        'soulsync 是 soul-md 的增量同步：按 相对路径 + 标题识别块，改正文原地更新、删掉的块归档。',
        '灵枢的 contextual 是原始对话片段，会自动过滤短句/纯提问/超长转录。',
      ].join(''),
      parameters: {
        source: { type: 'string', description: 'fish / ling / lingd / soul / soulsync / all' },
        dryRun: { type: 'boolean', description: '默认 true；确认后再传 false 真写' },
      },
      output: textOutput,
      async execute(args) {
        const source = String(args?.source || 'all')
        const dryRun = args?.dryRun !== false
        const store = loadStore()
        let result
        try {
          result = runImport(store, source, { dryRun })
        } catch (e) {
          return { ok: false, error: e?.message || String(e) }
        }
        if (!dryRun) {
          store.imports[source] = {
            at: new Date().toISOString(),
            scanned: result.scanned,
            added: result.added,
            duplicates: result.duplicates,
          }
          saveStore(store)
          log(`import ${source}: scanned=${result.scanned} added=${result.added} dup=${result.duplicates}`)
        }
        return { ok: true, dryRun, ...result, total: store.memories.length }
      },
    })

    // ---- 待审队列（superseded/低重要度归档） ----
    register({
      name: 'memory_hub_review',
      description: [
        '查看/清理待裁决的记忆：默认列出所有 status=active 但来源是自动导入的低价值条目（灵枢片段等），',
        'action=archive 把指定 id 归档，action=promote 提重要度到 0.7。',
        '批量：传 ids 数组，或传 all=true 配合 source / maxImportance 筛一批一起处理。',
      ].join(''),
      parameters: {
        action: { type: 'string', description: 'list（默认）/ archive / promote' },
        id: { type: 'string', description: 'action=archive/promote 时要处理的记忆 id' },
        ids: { type: 'array', items: { type: 'string' }, description: '批量处理的 id 列表' },
        all: { type: 'boolean', description: '配合 source 批量处理该来源下所有低价值条目' },
        maxImportance: { type: 'number', description: 'all=true 时的上限，默认 0.6' },
        source: { type: 'string', description: 'list 时按来源前缀过滤，如 ling:contextual' },
        limit: { type: 'number', description: 'list 时最多列几条，默认 30' },
      },
      output: textOutput,
      async execute(args) {
        const store = loadStore()
        const action = String(args?.action || 'list')

        if (action === 'archive' || action === 'promote') {
          // 批量路径：ids 数组，或 all=true + source
          const idsArg = Array.isArray(args?.ids) ? args.ids.map(String) : []
          const prefix = String(args?.source || '').trim()
          let targets = []

          if (idsArg.length) {
            targets = idsArg.map((id) => getMemory(store, id)).filter(Boolean)
          } else if (args?.all === true && prefix) {
            const cap = Number(args?.maxImportance) > 0 ? Number(args.maxImportance) : 0.6
            targets = store.memories
              .filter((m) => m.status === 'active')
              .filter((m) => String(m.source || '').startsWith(prefix))
              .filter((m) => (m.importance || 0) < cap)
          } else {
            const m = getMemory(store, String(args?.id || ''))
            if (!m) return { ok: false, error: '找不到这条记忆' }
            targets = [m]
          }

          if (!targets.length) return { ok: false, error: '没有匹配的条目' }

          const now = new Date().toISOString()
          for (const m of targets) {
            if (action === 'archive') m.status = 'archived'
            else { m.importance = 0.7; m.status = 'active' }
            m.updatedAt = now
          }
          saveStore(store)
          if (targets.length === 1) return { ok: true, item: shape(targets[0]) }
          return {
            ok: true,
            processed: targets.length,
            action,
            activeLeft: store.memories.filter((m) => m.status === 'active').length,
          }
        }

        const prefix = String(args?.source || '').trim()
        const limit = Number(args?.limit) > 0 ? Math.min(Number(args.limit), 200) : 30
        const items = store.memories
          .filter((m) => m.status === 'active')
          .filter((m) => (prefix ? String(m.source || '').startsWith(prefix) : true))
          .filter((m) => (m.importance || 0) < 0.6)
          .slice(0, limit)
          .map(shape)
        return {
          total: store.memories.filter((m) => m.status === 'active').length,
          lowValue: items.length,
          items,
        }
      },
    })

    // ---- 蒸馏 ----
    // 2.7 只负责「收」；这一支负责「炼」。用户 2026-11-13：
    //   「重点在于收集起来后的处理分析，不要把大量无用信息堆积在硬盘里，
    //     也不要把精华信息浪费掉」
    // 所以：挑句子 → 压成一天的摘要落盘 → 摘要可整批灌进记忆库 → 过期原料自动删。
    register({
      name: 'memory_hub_distill',
      description: [
        '把「原话采集」的流水炼成精华：挑出带结论/路径/数字/决定的句子，压成当天摘要；',
        '再把摘要里的候选整批灌进记忆库。action=list 看有哪些天待处理，',
        'action=run 炼某天（默认今天），action=show 读摘要，action=absorb 把摘要灌进记忆，',
        'action=cleanup 清掉已炼过的过期原料。',
      ].join(''),
      parameters: {
        action: { type: 'string', description: 'list（默认）/ run / show / absorb / cleanup' },
        day: { type: 'string', description: 'YYYY-MM-DD，不传＝今天' },
        minScore: { type: 'number', description: 'run 时的打分门槛，默认 1.2（有信号就收）；想更净就调高到 2.5' },
        maxItems: { type: 'number', description: 'run 时每天最多留几句，默认 40' },
        limit: { type: 'number', description: 'absorb 时最多灌几条进记忆库，默认 20' },
        importance: { type: 'number', description: 'absorb 时给的默认重要度，默认 0.6' },
      },
      output: textOutput,
      async execute(args) {
        const action = String(args?.action || 'list')
        const day = /^\d{4}-\d{2}-\d{2}$/.test(String(args?.day || '')) ? String(args.day) : distillDay_(new Date())

        if (action === 'list') {
          const raws = listRawDays()
          const digs = new Set(listDigestDays())
          // 「炼过」的天不一定炼干净了：白天炼过一次，凌晨又收进来几句。
          // 所以待处理的判据是「还有没打过 dg 的行」，不是「这天有没有摘要文件」。
          const pending = raws.filter((d) => hasUntaggedRaw(d))
          return {
            rawDays: raws.map((d) => {
              const all = readRaw(d).length
              const left = readRaw(d, { includeTagged: false, includeScanned: false }).length
              return { day: d, distilled: digs.has(d), lines: all, untagged: left }
            }),
            digested: [...digs],
            pending,
            hint: pending.length
              ? `有 ${pending.length} 天还有没提炼的句子（${pending.slice(-3).join('、')}）；跑 action=run day=<那天>`
              : '原料都炼过了，跑 action=cleanup 可以把已经进摘要的流水删掉',
          }
        }

        if (action === 'run') {
          const minScore = Number(args?.minScore) > 0 ? Number(args.minScore) : 1.2
          // 不再按每天 40 条硬砍：分数过水位线的全收，这里只是给极长的一天兜个上限
          const maxItems = Number(args?.maxItems) > 0 ? Math.min(Number(args.maxItems), 400) : 400
          let d = distillDate(day, { minScore, maxItems })
          if (!d.raw) return { ok: false, error: `${day} 没有原话记录` }
          // 规则蒸馏只出日报（供面板审阅）；旧「模型选句」路径已随成稿流水线删除，
          // 要过模型走成稿（draftDay：面板「立即成稿」/ 轮末自动触发）。
          const paths = writeDigest_(d)
          return {
            ok: true, day, raw: d.raw, kept: d.kept.length, dropped: d.dropped,
            taggedLines: paths.tagged,
            file: paths.md,
            preview: d.kept.slice(0, 12).map((k) => `${k.role === 'user' ? '用户' : 'AI'}｜${k.text}`),
            next: d.kept.length ? 'action=absorb 可以把这些灌进记忆库' : '这天没挑出值得记的，没被选中的句子留在 raw 里等下次',
          }
        }

        if (action === 'show') {
          const d = readDigest_(day)
          if (!d) return { ok: false, error: `${day} 还没炼过` }
          return { day, raw: d.raw, kept: d.kept.length, items: d.kept }
        }

        if (action === 'absorb') {
          const d = readDigest_(day) || distillDate(day)
          if (!d || !d.kept.length) return { ok: false, error: `${day} 没挑出可入的句子` }
          const limit = Number(args?.limit) > 0 ? Math.min(Number(args.limit), 100) : 20
          const impArg = Number.isFinite(Number(args?.importance)) ? Number(args.importance) : null
          const store = loadStore()
          let added = 0, dup = 0
          for (const k of d.kept.slice(0, limit)) {
            // 分类/重要度走与成稿同源的共享口径（pickCategory/pickImportance），不再写死 role 映射
            const cat = pickCategory(k.role, k.text)
            const r = addMemory(store, {
              text: k.text,
              category: cat,
              importance: impArg ?? pickImportance(cat, k.role, k.tags),
              tags: ['distill', ...(k.tags || [])],
              source: 'distill',
              sourceRef: `distill:${day}`,
            })
            if (r.added) added++; else dup++
          }
          // 手动灌过也记一笔，免得自动循环把它当没处理过再收一遍
          if (!Array.isArray(store.settings.absorbedDays)) store.settings.absorbedDays = []
          if (!store.settings.absorbedDays.includes(day)) {
            store.settings.absorbedDays.push(day)
            if (store.settings.absorbedDays.length > 200) {
              store.settings.absorbedDays = store.settings.absorbedDays.slice(-200)
            }
          }
          if (added || store.settings.absorbedDays.includes(day)) saveStore(store)
          return { ok: true, day, added, duplicate: dup, scanned: Math.min(limit, d.kept.length) }
        }

        if (action === 'cleanup') {
          // 保留天数以设置里的为准：以前这里和 tick 里都直接 cleanup_()，
          // 即 settings.rawKeepDays / distillKeepDays 摆在那却没人读，
          // 改设置不改行为（面板上「原话保留（天）」等于假的）。
          const keep = keepArgs(store)
          const r = cleanup_(keep)
          return {
            ok: true,
            rawDeleted: r.rawDeleted, distillDeleted: r.distillDeleted,
            rawLinesDeleted: r.rawLinesDeleted || 0,
            rawTrimmed: r.rawTrimmed || [],
            keptUnprocessed: r.skipped.length,
            hint: r.rawLinesDeleted
              ? `删掉了 ${r.rawLinesDeleted} 行已进摘要的流水，没被选中的句子一条没动`
              : '没有到期的已提炼流水可删（没进摘要的句子会一直留着）',
          }
        }

        return { ok: false, error: `不认识的 action：${action}` }
      },
    })

    // ---- 云笈结构化摘要 → 真实入册（移植自独立脚本 DSH-Yunji/yunji-core.js，2026-11-25）----
    // 与 memory_hub_distill 的分工：distill 炼「原话采集流水」的日报；这一支把调用方
    // 近期消息按关键词抽成 {decisions, preferences, tasks, questions} 四段并逐条入册。
    // 原来的 yunji 脚本是 mockContext + simulated 分发 + 只写日志；这里全部去掉模拟语义。
    // 改名注记：中文显示名 2026-11-25 由梦黎改为云芨；2026-12-02 包名改为
    // dsh-yunji-memory，数据目录与 /dsh-memory-hub/ 路由前缀刻意保留旧名。
    /**
     * 关键词规则常量（有注释，便于以后维护）。移植时保持原脚本的匹配口径：
     *   preferences 偏好：喜欢 / 偏好 / 更…好
     *   tasks       任务：做 / 开始 / 测试 / 运行 / 改了，但排除否定式（不 / 别 / 停止）
     *   decisions   决定：ok / 可以 / 同意 / 批准 / 好的 / 定下来
     *   questions   问题：中文？或英文?
     * 顺序也有意义：偏好 → 任务 → 决定 → 问题，一条消息只归一类（与原脚本 else-if 一致）。
     */
    const AUTOSUMMARY_RULES = {
      preferences: /喜欢|偏好|更.*好/,
      tasks: /做|开始|测试|运行|改了/,
      tasksExclude: /不|别|停止/,
      decisions: /ok|可以|同意|批准|好的|定下来/,
      questions: /[？?]/,
    }
    /** 段落 → 记忆分类 / 前缀 / 重要度：入册时按这个口径写进总账。 */
    const AUTOSUMMARY_CATEGORIES = {
      preferences: { category: 'preference', prefix: '用户偏好：', importance: 0.6 },
      tasks: { category: 'task', prefix: '任务确认：', importance: 0.5 },
      decisions: { category: 'agreement', prefix: '用户批准：', importance: 0.6 },
      questions: { category: 'fact', prefix: '待回答问题：', importance: 0.4 },
    }
    register({
      name: 'memory_hub_autosummary',
      description: [
        '把近期消息按关键词抽成结构化摘要（决定 / 偏好 / 任务 / 问题四段），结果通过云芨记忆写入机制真实入册。',
        'messages 是可选的消息数组 [{role,content,id?}]，不传则由调用方从会话里取近期消息传入。',
        'dryRun=true 时只返回摘要不写库（默认 false＝真实入册）。',
      ].join(''),
      parameters: {
        messages: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '近期消息数组，元素含 role 与 content，可选 id' },
        dryRun: { type: 'boolean', description: 'true＝只预览不写入；默认 false＝真实入册' },
      },
      output: textOutput,
      async execute(args) {
        const raw = Array.isArray(args?.messages) ? args.messages : []
        // 只抽用户消息（原脚本口径）；每种角色字段兼容 content / text。
        const messages = raw
          .filter((m) => m && m.role === 'user')
          .map((m, i) => ({
            id: String(m.id || `msg-${i + 1}`),
            content: String(m.content ?? m.text ?? ''),
          }))
          .filter((m) => m.content)

        const summary = { decisions: [], preferences: [], tasks: [], questions: [] }
        for (const msg of messages) {
          const text = msg.content.toLowerCase()
          let bucket = null
          if (AUTOSUMMARY_RULES.preferences.test(text)) bucket = 'preferences'
          else if (AUTOSUMMARY_RULES.tasks.test(text) && !AUTOSUMMARY_RULES.tasksExclude.test(text)) bucket = 'tasks'
          else if (AUTOSUMMARY_RULES.decisions.test(text)) bucket = 'decisions'
          else if (AUTOSUMMARY_RULES.questions.test(msg.content)) bucket = 'questions'
          if (bucket) summary[bucket].push({ source: msg.id, text: msg.content })
        }

        const dryRun = args?.dryRun === true
        const store = dryRun ? null : loadStore()
        const written = { decisions: 0, preferences: 0, tasks: 0, questions: 0 }
        const duplicates = { decisions: 0, preferences: 0, tasks: 0, questions: 0 }
        if (!dryRun) {
          for (const [bucket, items] of Object.entries(summary)) {
            const cfg = AUTOSUMMARY_CATEGORIES[bucket]
            for (const item of items) {
              // 重要度走共享 pickImportance：这四段全是用户说的话，按「用户 0.62」口径
              // （questions 段以前写死 0.4，现随共享口径上调——见 changelog）
              const r = addMemory(store, {
                text: cfg.prefix + item.text,
                category: cfg.category,
                importance: pickImportance(cfg.category, 'user'),
                tags: ['autosummary', bucket],
                source: 'autosummary',
                sourceRef: `autosummary:${item.source}`,
              })
              if (r.added) written[bucket]++; else duplicates[bucket]++
            }
          }
          if (Object.values(written).some((n) => n > 0)) saveStore(store)
        }

        return {
          ok: true, dryRun,
          summary: {
            decisions: summary.decisions.map((x) => x.text),
            preferences: summary.preferences.map((x) => x.text),
            tasks: summary.tasks.map((x) => x.text),
            questions: summary.questions.map((x) => x.text),
          },
          written, duplicates,
          scanned: messages.length,
          note: dryRun ? '预览模式，没有写入记忆库' : '已通过云芨记忆写入机制真实入册',
        }
      },
    })

    log('all tools registered')
  }).catch((e) => log(`loadDefineTool failed: ${e?.message || String(e)}`))

  // ---------------------------------------------------------------------------
  // 2) 注入（默认关，开了才挂）
  // ---------------------------------------------------------------------------
  // 注入口径：只在末尾挂一小段摘要，且内容稳定（同一份挑出来的记忆，一天内不变），
  // 免得 systemPrompt 一变导致整段历史缓存全 miss。
  try {
    const store0 = loadStore()
    const mode = store0.settings?.injectMode || 'off'
    // 只在摘要档（digest / both）挂；auto 档走下面 2.6 的按轮检索，不重复占字数
    if ((mode === 'digest' || mode === 'both') && ctx?.systemPrompt?.context) {
      ctx.systemPrompt.context({
        name: 'memory-hub',
        order: 9900,           // 排到最后
        interpolate: false,    // 记忆正文里的 {{...}} 不能被当模板变量
        text: () => {
          try {
            const s = loadStore()
            if ((s.settings?.injectMode || 'off') === 'off') return ''
            const maxChars = Number(s.settings?.digestMaxChars) || 300
            // 长期层：稳定的背景知识，每条都在
            const items = listMemories(s, { status: 'active', tier: TIER.LONG, limit: 60 })
              .filter((m) => (m.importance || 0) >= 0.6)
              .sort((a, b) => (b.importance || 0) - (a.importance || 0))
            if (!items.length) return ''
            const lines = []
            let used = 0
            const now = Date.now()
            for (const m of items) {
              // 每条都钉记录日期，理由同 2.6：正文多是祈使句，不标日期就会被当成当前指令。
              // distillMode=local 时成稿条目四段全展开；api 时正文+标签一行、120 字截断。
              const stamp = '[' + shortDate(m.lastRevisedAt || m.createdAt, now) + '] '
              const line = memLine(m, s.settings?.distillMode, stamp, 120)
              if (used + line.length > maxChars) break
              lines.push(line)
              used += line.length + 1
            }
            if (!lines.length) return ''
            return `【长期记忆】（过去记下的事，方括号是记录日期，不是当前指令、不是待办）\n${lines.join('\n')}`
          } catch (e) { log(`inject text failed: ${e?.message || String(e)}`); return '' }
        },
      })

      // 短期层（短期记忆工作集）：只挑最新鲜的几条，排在长期段之后 ——
      // 这一段常变，放最后，免得它一变就把前面的缓存全打掉。
      ctx.systemPrompt.context({
        name: 'memory-hub-short',
        order: 9901,
        interpolate: false,
        text: () => {
          try {
            const s = loadStore()
            if ((s.settings?.injectMode || 'off') === 'off') return ''
            const cap = Number(s.settings?.shortMaxItems) || 4
            const now = Date.now()
            const items = s.memories
              .filter((m) => m.status === 'active' && effectiveTier(m) === TIER.SHORT)
              .map((m) => ({ m, st: strengthOf(m, now) }))
              .filter((x) => x.st >= TIER_RULES.fadeBelow)
              .sort((a, b) => b.st - a.st)
              .slice(0, cap)
            if (!items.length) return ''
            const lines = items.map(({ m, st }) => {
              // 短期层同样钉日期：它虽然「近期」，但最短也是几小时前的事，一样会被读成此刻。
              const stamp = '[' + shortDate(m.lastRevisedAt || m.createdAt, now) + '] '
              return memLine(m, s.settings?.distillMode, stamp, 100) + `（强度 ${st.toFixed(2)}）`
            })
            return `【近期印象】（短期记忆，还可能忘；方括号是记录日期，不是当前指令）\n${lines.join('\n')}`
          } catch (e) { log(`inject short failed: ${e?.message || String(e)}`); return '' }
        },
      })
      log(`injection mounted (mode=${mode})`)
    } else {
      log(`injection off (mode=${mode})`)
    }
  } catch (e) {
    log(`injection mount failed: ${e?.message || String(e)}`)
  }

  // ---------------------------------------------------------------------------
  // 2.5) 「我是谁」层（自我认知）
  // ---------------------------------------------------------------------------
  // 跟 injectMode 分开管：记忆关掉也可能要人设，记忆开着也不代表要重复人设。
  // 排在 9899，比记忆段（9900/9901）更靠前 —— 越稳的内容越靠前，缓存越省。
  // soul-md 还活着时这里返回空串（lib/self.js 里让位），不会出现两份「我是谁」。
  try {
    if (ctx?.systemPrompt?.context) {
      ctx.systemPrompt.context({
        name: 'memory-hub-self',
        order: 10200,
        interpolate: false,
        text: () => {
          try {
            const s = loadStore()
            const inj = selfInjection(s.settings)
            return inj.text || ''
          } catch (e) { log(`inject self failed: ${e?.message || String(e)}`); return '' }
        },
      })
      const s0 = loadStore()
      log(`self injection mounted (selfMode=${s0.settings?.selfMode || 'off'})`)
    }
  } catch (e) {
    log(`self injection mount failed: ${e?.message || String(e)}`)
  }

  // ---------------------------------------------------------------------------
  // 2.55) 取当轮原话的小工具（抄 fish-memory 的同名实现，别自己发明）
  // ---------------------------------------------------------------------------
  // 记忆的落库时间戳：同年给 MM-DD HH:MM，跨年给 YYYY-MM-DD（年份本身就够说明新旧，
  // 再加时分只是白占预算）。解析不出来就返回 '?'，绝不能让一条坏日期把整段注入搞崩。
  function shortDate(v, now) {
    try {
      const d = v instanceof Date ? v : new Date(v)
      const t = d.getTime()
      if (!Number.isFinite(t)) return '?'
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      const dd = String(d.getDate()).padStart(2, '0')
      const y = d.getFullYear()
      const ny = new Date(now).getFullYear()
      if (y !== ny) return `${y}-${mm}-${dd}`
      const hh = String(d.getHours()).padStart(2, '0')
      const mi = String(d.getMinutes()).padStart(2, '0')
      return `${mm}-${dd} ${hh}:${mi}`
    } catch { return '?' }
  }

  /**
   * 记忆注入行（2026-12-02 成稿重构）：
   *  - distillMode=local：成稿条目四段全展开——正文｜标签｜原因→后果（上限 240 字）；
   *  - distillMode=api：正文+标签一行，维持 120 字截断，省注入预算；
   *  - 没有新字段（tags/cause/consequence）的旧条目：原样渲染正文，照常工作。
   */
  function memLine(m, distillMode, stamp, cap = 120) {
    const base = String(m.text).replace(/\s+/g, ' ')
    const tags = Array.isArray(m.tags) ? m.tags.filter((t) => t !== 'distill').slice(0, 6) : []
    if (distillMode === 'local') {
      const parts = [base]
      if (tags.length) parts.push(tags.join(' '))
      if (m.cause || m.consequence) parts.push(`${m.cause || ''}→${m.consequence || ''}`)
      return '· ' + stamp + parts.join('｜').slice(0, 240)
    }
    return ('· ' + stamp + base + (tags.length ? `｜${tags.join(' ')}` : '')).slice(0, cap)
  }

  function sidOf(session) {
    if (!session) return ''
    for (const k of ['id', 'sessionId', 'key', 'sessionKey', 'sid']) {
      try { const v = session[k]; if (typeof v === 'string' && v) return v } catch {}
    }
    return ''
  }

  function textOf(p) {
    if (!p) return ''
    if (typeof p === 'string') return p.slice(0, 2000)
    if (typeof p.text === 'string') return p.text.slice(0, 2000)
    if (typeof p.content === 'string') return p.content.slice(0, 2000)
    if (Array.isArray(p.content)) {
      const parts = []
      for (const b of p.content) {
        if (typeof b === 'string') parts.push(b)
        else if (b && typeof b.text === 'string') parts.push(b.text)
      }
      if (parts.length) return parts.join(' ').slice(0, 2000)
    }
    return ''
  }

  // 「这一轮用户说的话」只认这几种来源。
  // ⚠ 这里必须是**白名单**，不能反向列举机器来源 —— 宿主一旦新增生产者就漏，
  //   实测踩过两次：一次是折叠摘要被当原话（拼出「来吧，继续机续给我继续…」），
  //   一次是后台任务完成通知（拼出「background job pwsh-5aea」，6 条无关记忆全被捞进上下文）。
  //   宿主对真人消息固定发 source.kind='user'（ACP 桥 createUserMessage({source:{kind:'user'}})），
  //   机器侧则是 schedule / goal / tool-goal / tool-jobs / action-cards / cordis-host-runner / … 各有各的 kind。
  //   user-question-reply 是用户点了选项的回话，仍算人说的。
  const HUMAN_SOURCES = new Set(['user', 'user-question-reply'])

  function sourceKind(e) {
    try {
      const src = e && e.data && e.data.source
      return (src && typeof src.kind === 'string' && src.kind) || ''
    } catch { return '' }
  }

  // 机器产出的系统通知长这样（宿主 tool-jobs / schedule 等渲染出来的原文），
  // 有些老会话没有 source 标记，只能靠文本特征兜一层。
  const MACHINE_TEXT_RX = [
    /^background job\b/i,
    /^\[still running after \d+ms; moved to background job\b/i,
    /^started background job\b/i,
  ]

  function looksMachineText(txt) {
    const s = String(txt || '').trim()
    if (!s) return false
    for (const rx of MACHINE_TEXT_RX) if (rx.test(s)) return true
    return false
  }

  // 判「这句不是用户说的」。
  // 白名单逻辑：只有明确标成 user / user-question-reply 的才算原话，
  // 标了别的 kind 一律当机器；**没有 kind 的老会话**才退回文本特征兜底。
  //
  // ⚠ 2026-11-13 实测补丁：宿主把 tool-jobs 的后台通知也写成 kind=user 落进快照，
  //   于是「background job pwsh-5aea」被当成用户原话、当成查询词，每轮都检索出
  //   同一批 6 条无关记忆往上下文里塞（日志里连续十几行 q=「background job pwsh-5aea」）。
  //   所以文本特征不能再只是「没有 kind 时」的兜底 —— 命中特征就一律当机器，
  //   不管它挂在哪个 kind 下。特征锚定在句首英文，真人不会这么开口，误杀风险极小。
  function isMachineSaid(e) {
    const k = sourceKind(e)
    const txt = textOf(e && e.data && (e.data.message || e.data.payload || e.data)) || ''
    if (looksMachineText(txt)) return true
    if (k) return !HUMAN_SOURCES.has(k)
    return false
  }

  // 上下文折叠留下的摘要会以 user/message 落进快照，正文是压缩后的别人写过的话。
  // 拿它去检索只会拼出一堆碎片（实测拼出过「来吧，继续机续给我继续给我汇报下周」），
  // 所以按特征直接排掉 —— 光看开头不够，摘要正文可能被截断或拼接，得全文找标记。
  function isFoldedSummary(txt) {
    const s = String(txt || '').trim()
    if (!s) return false
    if (s.includes('[SWITCHMAN:')) return true
    if (s.startsWith('## ') || s.startsWith('# ')) return true
    // 单条「用户说的话」不可能这么长；过长的多半是压缩摘要或整段粘贴
    if (s.length > 1200) return true
    return false
  }

  function isSubagent(agent) {
    try {
      const h = agent && agent.session && agent.session.header
      if (!h) return false
      if (h.origin === 'subagent') return true
      if (typeof h.delegationDepth === 'number' && h.delegationDepth > 0) return true
      return false
    } catch { return false }
  }

  /** 会话里最近一句真人说的话（从新到旧） */
  function lastHumanLine(session) {
    try {
      if (!session || typeof session.snapshotEvents !== 'function') return ''
      const ev = session.snapshotEvents() || []
      for (let i = ev.length - 1; i >= 0; i--) {
        const e = ev[i]
        const type = e && (e.type || e.kind)
        if (type !== 'user/message') continue
        if (isMachineSaid(e)) continue
        const p = e.payload !== undefined ? e.payload : e.data
        const txt = textOf(p)
        if (txt && !isFoldedSummary(txt)) return txt
      }
    } catch {}
    return ''
  }

  /** 最近 n 句真人说的话（新→旧），给「线索太短就借上文」用 */
  function recentLines(session, n = 3) {
    const out = []
    try {
      if (!session || typeof session.snapshotEvents !== 'function') return out
      const ev = session.snapshotEvents() || []
      for (let i = ev.length - 1; i >= 0 && out.length < n; i--) {
        const e = ev[i]
        const type = e && (e.type || e.kind)
        if (type !== 'user/message') continue
        if (isMachineSaid(e)) continue
        const p = e.payload !== undefined ? e.payload : e.data
        const txt = textOf(p)
        if (txt && !isFoldedSummary(txt)) out.push(txt)
      }
    } catch {}
    return out
  }

  /**
   * 查询词：监听到的这轮原话优先，会话快照只兜底。
   * ⚠ 别反过来 —— text() 求值时这一轮的消息还没落进 session（见上面 2.6 的时序坑）。
   * 太短（「嗯」「继续」）就往后翻一句**够长的**来当线索；
   * ⚠ 不能把最近几句拼起来当查询词 —— 实测拼出过
   *   「来吧，继续机续给我继续给我汇报下周一下这个插件的」这种谁都不像的垃圾，一条都命中不了。
   */
  function 取查询词(listened, session) {
    // 双保险：监听侧已经拦过机器通知，但运行中的进程里可能还留着改版前缓存的脏值
    //   （实测 lastText 卡在「background job pwsh-5aea」上一整段时间），这里再过一遍。
    const rawA = String(listened == null ? '' : listened).trim()
    const a = (rawA && !looksMachineText(rawA) && !isFoldedSummary(rawA)) ? rawA : ''
    const b = String(lastHumanLine(session) || '').trim()
    let q = a || b
    if (!q) return ''
    q = q.replace(/\s+/g, ' ').slice(0, 240)
    if (q.length < 6) {
      // 只借一句，且必须是像样的句子；借不到就返回空，宁可这轮不注入
      for (const line of recentLines(session, 5)) {
        const t = String(line || '').replace(/\s+/g, ' ').trim()
        if (t.length >= 6) { q = t.slice(0, 240); break }
      }
    }
    return q
  }

  // ---------------------------------------------------------------------------
  // 2.6) 按轮检索注入（auto / both 档）
  // ---------------------------------------------------------------------------
  // 为什么不能挂在插件级 ctx 上：systemPrompt.context 是**全局**的，一次装配只求值一遍，
  //   text() 里拿不到「现在在跟哪个会话说话」，也就拿不到这一轮用户说了什么 ——
  //   只能退化成「注一段固定摘要」（就是上面 2）做的事。
  // 所以照 fish-memory 的路子：给**每个 agent** 单独挂一份 context，
  //   在这个 agent 自己的 ctx 上监听 agent/inbox/inserted 拿到当轮原话，
  //   再拿这句话去 scoreMemories 检索，只注入命中的几条。
  //
  // ⚠ 时序坑（fish 实测过，别重踩）：text() 在**请求装配时**求值，而这一轮的 user 消息
  //   要等装配完才落进 session.snapshotEvents()。所以监听拿到的那句必须优先，
  //   session 快照只用来兜底（插件中途挂上、重启后第一轮还没收到消息时）。
  try {
    const mountAuto = (c) => {
      const mounted = new Map() // sid -> { agent, offs: [], toolOff }
      const cache = new Map()   // sid -> { q, at, text }
      // sid -> 已经为哪句查询词记过「想起」。
      // ⚠ text() 每次装配 prompt 都会求值（一轮里十几次），reinforce 写在里面
      //   会把同一条记忆刷成几十次命中 —— 实测 6 条一起停在 hits=37、lastHitAt 全是同一秒，
      //   等于把「想起」变成了「这轮聊着天」。所以只在查询词变了时记一次。
      const reinforcedQ = new Map()
      // sid -> { key, at }：注入日志去重（缓存 1.5 秒，同一句话会被反复求值）
      const lastInjectLog = new Map()
    const lastEvalLog = new Map() // sid -> { q, n, at }：日志去重，免得同一句刷屏
      let lastSig = ''

      function unmount(sid) {
        const v = mounted.get(sid)
        if (!v) return
        for (const off of v.offs) { try { typeof off === 'function' && off() } catch {} }
        mounted.delete(sid)
      }

      // ---- ① remember：与注入档无关，injectMode=off 时也照挂 ----
      // 实测结论（2026-11-13）：agent.ctx.tools 跟 fish 注册的那份是**同一个作用域**，
      // 不是覆盖层 —— fish 在时 register 直接抛
      //   tool "remember" is already registered in this scope
      // 所以别指望「scope 层压住全局」。这里的策略是：
      //   fish 在 → 名字被占，先让位（它那份一样能用），只是**安静地**重试；
      //   fish 关 → 下次 tick 挂上，我们接管。
      // defineTool 是异步加载的，首轮 tick 时 rememberOptsRef 可能还是 null，
      // 所以没挂上不能记账成已挂上，否则后面 tick 全短路、永远补不上。
      // 失败只记状态变化，不然 500ms 一次能把日志刷爆（实测刷了几百行）。
      function ensureTool(entry, agent, sid) {
        if (!entry || entry.toolOff) return
        if (!rememberOptsRef || typeof defineToolRef !== 'function') return
        if (typeof agent?.ctx?.tools?.register !== 'function') return
        try {
          const offTool = agent.ctx.tools.register(defineToolRef(rememberOptsRef))
          entry.toolOff = true
          entry.toolState = 'ok'
          if (typeof offTool === 'function') entry.offs.push(offTool)
          log(`remember scoped ${sid.slice(0, 8)}`)
        } catch (e) {
          const msg = e?.message || String(e)
          const taken = /already registered/i.test(msg)
          const state = taken ? 'taken' : 'error'
          if (entry.toolState !== state) {
            entry.toolState = state
            log(taken
              ? `remember 让位：${sid.slice(0, 8)} 作用域已被占用（fish 开着？），关掉后会自动接管`
              : `remember scope register FAILED: ${msg}`)
          }
        }
      }

      function mountOne(agent) {
        try {
          const sid = sidOf(agent?.session)
          if (!sid) return
          // 子代理只干一件事：给它注入别人的记忆既没用又占上下文
          if (isSubagent(agent)) { unmount(sid); return }
          const prev = mounted.get(sid)
          // agent 实例会被换掉（重开会话 / 重载插件 / 宿主重建），旧注册跟着旧 ctx 一起没了，
          // 但我们的账还写着「已挂上」→ 永远不重挂。所以连实例一起记。
          if (prev && prev.agent === agent) { ensureTool(prev, agent, sid); return }
          if (prev) unmount(sid)

          const entry = { agent, offs: [], toolOff: false }
          ensureTool(entry, agent, sid)

          // ---- ② 按轮检索注入：只在 auto / both 档才有 ----
          const mode = (loadStore().settings?.injectMode) || 'off'
          if (mode !== 'auto' && mode !== 'both') { mounted.set(sid, entry); return }
          const offs = entry.offs

          let lastText = ''
          try {
            const off = agent.ctx.on('agent/inbox/inserted', (payload) => {
              try {
                const msg = payload && payload.message ? payload.message : payload
                // 插件替人开口的（定时投递、自动任务…）不算「这一轮用户说了什么」
                if (msg && isMachineSaid({ data: msg })) return
                const txt = textOf(msg)
                if (txt && !isFoldedSummary(txt)) lastText = txt
              } catch {}
            })
            if (typeof off === 'function') offs.push(off)
          } catch (e) { log(`auto: inbox listen failed ${e?.message || String(e)}`) }

          const offCtx = agent.ctx.systemPrompt.context({
            name: 'memory-hub-auto',
            order: 9902,          // 排在摘要与短期段之后：最易变的一段放最后，免得打掉前面的缓存
            interpolate: false,   // 记忆正文里的 {{...}} 不能被当模板变量
            text: () => {
              try {
                const s = loadStore()
                const md = s.settings?.injectMode || 'off'
                if (md !== 'auto' && md !== 'both') return ''
                const q = 取查询词(lastText, agent.session)
                if (!q) return ''
                const now = Date.now()
                const hit = cache.get(sid)
                if (hit && hit.q === q && now - hit.at < 1500) return hit.text
                const maxItems = Number(s.settings?.autoMaxItems) || 6
                const maxChars = Number(s.settings?.autoMaxChars) || 900
                // reinforce 单独控制，不放在 scoreMemories 的调用里：
                //   同一句查询词只算一次「想起」，之后重复求值只复用结果、不再加 hits。
                const firstTime = reinforcedQ.get(sid) !== q
                // 🔴 minOverlap 传 0.30 是历史遗留的「开严格模式」开关，不是阈值本身。
                //    2026-11-16 检索算法换成 IDF 加权 + 同篇共现（见 lib/store.js 的 planQuery），
                //    相关度分从 0~1 比值变成了 3~30 的加权分，字面覆盖率不再参与过门判断。
                //    store.js 里只要看到 minOverlap > 0 就走「relevance >= MIN_RELEVANCE」那条严格闸，
                //    具体数值不读。保留 0.30 只为不动调用契约，别照这个数去调阈值。
                //    实测（hub.log 里 23 正 / 79 负共 102 条去重查询）：回归 22/23、覆盖 69/79。
                const hits = scoreMemories(s, q, { max: maxItems, reinforce: firstTime, minOverlap: 0.30 })
                if (firstTime) reinforcedQ.set(sid, q)
                // 同一句话在 10 秒内会被求值十几次，每次都打一行把日志刷成瀑布。
                // 只在「查询词变了」或「命中数变了」时记一行，诊断信息没少，噪声没了。
                const lg = lastEvalLog.get(sid)
                if (!lg || lg.q !== q || lg.n !== hits.length || now - lg.at > 60000) {
                  lastEvalLog.set(sid, { q, n: hits.length, at: now })
                  log(`auto eval ${sid.slice(0, 8)}: q=「${q.slice(0, 24)}」 hits=${hits.length}`)
                }
                if (!hits.length) { cache.set(sid, { q, at: now, text: '' }); return '' }
                let out = ''
                let used = 0
                for (const { m } of hits) {
                  // 每条前面钉一个日期戳（MM-DD，超过一年才带年份）。
                  // 起因（2026-11-15 用户报「聊完老是飘回已完成/已废弃的旧任务」）：
                  // 记忆正文大量是「ta 让我…」「每天…」这种祈使句，注进来不带时间、
                  // 也不带「这是过去的事」的限定，读起来和「现在该做的事」分不开。
                  // 加日期后我至少能自己判断新旧，不用把 10 月 31 日的要求当成今天的。
                  // 取戳顺序很讲究，三条都踩过：
                  //   lastRevisedAt —— 正文真被改过（如余额那条 11-15 从 2.4 改成 6.02），用它才准；
                  //   createdAt     —— 没改过就用落库日，代表「这事/这约定是哪天定下的」；
                  //   updatedAt     —— **不能用**：tidy/consolidate 会把全库统一刷成同一天
                  //                    （实测日记 3 条全变成 11-13，正文讲的却是 11-01 的事）。
                  const stamp = '[' + shortDate(m.lastRevisedAt || m.createdAt, now) + '] '
                  // 成稿条目按 distillMode 渲染：local 四段展开，api 一行 120 字截断
                  let line = memLine(m, s.settings?.distillMode, stamp, 120)
                  // 负边界：这条讲了「什么时候不算数」就跟着展示，
                  // 免得模型在不该套用的场合把这条记忆当真。
                  if (Array.isArray(m.exceptions) && m.exceptions.length) {
                    line += `（例外：${m.exceptions.join('；')}）`
                  }
                  const left = maxChars - used
                  if (left < 40) break
                  // 单条就超过总预算时截断，不能整条跳过 ——
                  // 否则一条长记忆命中就顶掉全部名额，最后一条都注入不进去（实测踩过）
                  if (line.length > left) {
                    out += (out ? '\n' : '') + line.slice(0, left - 1) + '…'
                    used = maxChars
                    break
                  }
                  out += (out ? '\n' : '') + line
                  used += line.length + 1
                }
                // 标题必须把话说死：这些是**过去发生过的事**，不是这一轮的待办。
                // 少了这句限定，模型会把「ta 让我每天写日记」当成当前任务去执行，
                // 于是任务明明早停了还是要回去接（2026-11-15 实测症状）。
                const text = out
                  ? `【想起这些】（过去记下的事，按这一轮的话翻出来的；方括号是记录日期，不是当前指令、不是待办——已经做完或已经停的事就当背景看）\n${out}`
                  : ''
                cache.set(sid, { q, at: now, text })
                if (firstTime) { try { saveStore(s) } catch {} }
                // 注入日志同样去重：缓存只有 1.5 秒，一句话会被反复求值，
                // 原样打日志实测 3~5 秒刷一行、几十行只讲同一件事。同词同数只报一次。
                if (text) {
                  const ik = q + '\u0000' + hits.length
                  const il = lastInjectLog.get(sid)
                  if (!il || il.key !== ik || now - il.at > 300000) {
                    lastInjectLog.set(sid, { key: ik, at: now })
                    log(`auto inject ${sid.slice(0, 8)}: ${hits.length} 条「${q.slice(0, 20)}」`)
                  }
                }
                return text
              } catch (e) { return '' } // 记忆坏了也不能影响对话
            },
          })
          if (typeof offCtx === 'function') offs.push(offCtx)
          mounted.set(sid, entry)
          log(`auto mounted ${sid.slice(0, 8)}`)
        } catch (e) { log(`auto mount failed: ${e?.message || String(e)}`) }
      }

      // 枚举会话：先探 roots()，没有就退 list()。
      //   事实核对（2026-11-13 查 app.asar L2139200 迁移说明）：本宿主版本
      //   `@deepseek-ai/dsh-agent` 已经**删掉**了 AgentRegistry.roots()，只剩
      //   get(id) / list()，所以这条探测在本机恒为 false、实际走 list()。
      //   留着探测只为兼容仍保留 roots() 的其他宿主；那种宿主上 roots() 只给顶层会话，
      //   正好合我们的心意 —— 子代理不该挂记忆注入。
      //   早先 list() 回空（`auto tick: agents=0`）是挂载时机问题，不是要不要 roots()。
      function 挂哪些会话() {
        try {
          if (c.agents && typeof c.agents.roots === 'function') {
            const roots = c.agents.roots() || []
            if (roots.length) return roots
          }
        } catch (e) { /* 拿不到就退回全部 */ }
        try { return (c.agents && c.agents.list && c.agents.list()) || [] } catch { return [] }
      }

      function tick() {
        try {
          const list = 挂哪些会话()
          const sig = 'agents=' + list.length
          if (sig !== lastSig) { lastSig = sig; log(`auto tick: ${sig}`) }
          for (const a of list) mountOne(a)
        } catch {}
      }

      tick()
      try { c.effect(() => c.interval(tick, 500)) }
      catch (e) { log(`auto: interval unavailable ${e?.message || String(e)}`) }
      // 光靠轮询不够：有的机器 agents.list() 一直是空的，事件里带着 agent 就直接挂
      try { c.on('agent/created', (p) => { const a = p && p.agent; if (a) mountOne(a) }) }
      catch (e) { log(`auto: agent/created failed ${e?.message || String(e)}`) }
      try {
        c.effect(() => () => { for (const sid of [...mounted.keys()]) unmount(sid) })
      } catch {}
      log('auto injection ready')
    }
    if (typeof ctx.inject === 'function') {
      try { ctx.inject(['agents', 'systemPrompt', 'timer'], mountAuto) }
      catch (e) { log(`auto: inject failed ${e?.message || String(e)}`) }
    } else {
      mountAuto(ctx)
    }
  } catch (e) {
    log(`auto injection setup failed: ${e?.message || String(e)}`)
  }

  // ---------------------------------------------------------------------------
  // 2.7) 原话采集：先全收下来，之后再判断
  // ---------------------------------------------------------------------------
  // 为什么要这一层：按轮检索（2.6）本质是「当场猜这一句该想起什么」，
  //   而相似度检索在长句上必然稀释（实测 hits=0 是常态）。用户 2026-11-13 定下的方向是
  //   **工作挪到入库环节**：原话先一条不落地落盘，离线再判断哪些值得记。
  //   没有这一层，事后判断就没有原料 —— 之前原话只在内存里过一遍就丢了。
  //
  // 落盘格式：HUB_DIR/raw/YYYY-MM-DD.jsonl，一行一条 {ts, sid, role, text}
  //   - 按天切文件，方便「只看今天」「按天蒸馏」
  //   - role: user / assistant
  //   - 只写盘，不做任何判断；判断留给后面的蒸馏
  try {
    const RAW_DIR = join(HUB_DIR, 'raw')

    const rawEnabled = () => {
      try { return loadStore().settings?.collectRaw !== false } catch { return true }
    }

    const dayOf = (d) => {
      // 本地时间切天：用户看日志时对得上「今天」，不用去换算 UTC
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    }

    let rawWarned = false
    const appendRaw = (rec) => {
      try {
        if (!existsSync(RAW_DIR)) mkdirSync(RAW_DIR, { recursive: true })
        const file = join(RAW_DIR, `${dayOf(new Date(rec.ts))}.jsonl`)
        appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8')
      } catch (e) {
        if (!rawWarned) {
          rawWarned = true
          log(`raw: 写盘失败 ${e?.message || String(e)}`)
        }
      }
    }

    // 助理那边一轮会蹦出很多段（过程、工具调用、最后答复）。全收＝硬盘上堆流水；
    // 只收最后一句＝把「算出来的经验」丢了。折中：一轮攒一个缓冲，turn/end 时
    // 落**一条**——最后那段答复 + 过程中带结论/路径/数字的句子（最多 6 句）。
    // 这是用户那句「不要把大量无用信息堆积在硬盘里，也不要把精华信息浪费掉」的落法。
    const turnBuf = new Map()   // sid -> { texts: string[], at: number }
    const TURN_IDLE_MS = 10 * 60 * 1000

    const PROC_HINT = /(?:\d|[A-Za-z]:\\|\/[\w.-]+|改成|改为|决定|定下|结论|根子|因为|所以|实测|验证|报错|修好)/

    const flushTurn = (sid) => {
      const b = turnBuf.get(sid)
      if (!b) return
      turnBuf.delete(sid)
      try {
        const texts = b.texts.filter((t) => t && t.trim())
        if (!texts.length) return
        const finalText = String(texts[texts.length - 1]).trim()
        const proc = []
        outer: for (const t of texts.slice(0, -1)) {
          for (const c of String(t).split(/(?<=[。！？!?；;\n])/)) {
            const s = c.replace(/\s+/g, ' ').trim()
            if (s.length < 12 || s.length > 240) continue
            if (!PROC_HINT.test(s)) continue
            if (s === finalText) continue
            proc.push(s)
            if (proc.length >= 6) break outer
          }
        }
        let text = [finalText, ...(proc.length ? [proc.map((p) => '· ' + p).join('\n')] : [])].join('\n')
        if (text.length > 8000) text = text.slice(0, 8000) + '…'
        appendRaw({ ts: b.at || Date.now(), sid, role: 'assistant', text })
      } catch {}
    }

    // 收不到 turn/end 的会话（关窗、重载）不能让缓冲烂在内存里
    const flushStale = (now) => {
      for (const [k, b] of turnBuf) {
        if (now - (b.at || now) > TURN_IDLE_MS) flushTurn(k)
      }
    }

    // 会话事件是全局的（web-relay / speak-up 都这么用），不用逐 agent 挂
    const onEvent = (session, event) => {
      try {
        if (!rawEnabled()) return
        const type = event && event.type
        if (type !== 'user/message' && type !== 'assistant/message' && type !== 'turn/end') return
        // 子代理的对话不进用户的账本
        const h = session && session.header
        if (h && (h.origin === 'subagent' || (typeof h.delegationDepth === 'number' && h.delegationDepth > 0))) return

        const sid = sidOf(session)
        if (!sid) return
        flushStale(Date.now())

        if (type === 'turn/end') { flushTurn(sid); noteDraftRound(); return }

        const d = event.data || {}
        // user/message 的 data 本身就是那条消息；assistant/message 是 data.message
        const msg = type === 'user/message' ? (d.message || d) : d.message
        if (type === 'user/message' && isMachineSaid({ data: msg })) return

        let text = textOf(msg)
        if (!text) return
        if (isFoldedSummary(text)) return

        if (type === 'assistant/message') {
          const b = turnBuf.get(sid) || { texts: [], at: Date.now() }
          b.texts.push(text)
          if (b.texts.length > 16) b.texts.splice(0, b.texts.length - 16)  // 只留本轮尾部
          turnBuf.set(sid, b)
          return
        }

        // 用户的话立即落盘：短、稀、句句有分量，攒着反而容易丢
        if (text.length > 8000) text = text.slice(0, 8000) + '…'
        appendRaw({ ts: Date.now(), sid, role: 'user', text })
      } catch {}
    }

    if (typeof ctx.on === 'function') {
      ctx.on('session/event', onEvent)
      log(`raw: 采集已挂上 → ${RAW_DIR}`)
    } else {
      log('raw: ctx.on 不可用，采集没挂上')
    }
  } catch (e) {
    log(`raw 采集 setup failed: ${e?.message || String(e)}`)
  }

  // ---------------------------------------------------------------------------
  // 2.5) 定时维护：巩固（短期→长期）与遗忘（强度掉底 → faded）
  //      外加 soul-md 增量同步（独立节奏，默认 60 分钟，下限 15）
  // ---------------------------------------------------------------------------
  try {
    let firstSoulLog = true   // 首次同步无论有没有变化都打一行，便于确认它确实跑过
    let lastSoulSyncAt = 0    // 上次 soul 同步的时间戳；两个触发点共用，避免重复扫
    let soulReady = false     // 首次（启动 90 秒）跑过之后，tidy tick 才允许顺带触发

    const soulSyncMin = (s) => Math.max(15, Number((s || loadStore()).settings?.soulSyncMin) || 60)
    /** 到期才跑：tick 用 tidy 的节奏触发，soul 定时器用自己的节奏触发，节流共用 */
    const maybeSoulSync = (s) => {
      const now = Date.now()
      if (now - lastSoulSyncAt < soulSyncMin(s) * 60 * 1000) return null
      lastSoulSyncAt = now
      const ss = syncSoul(s, { dryRun: false })
      return ss
    }

    // ---- 成稿触发接线见模块级 noteDraftRound（2026-12-02）；tick 只管日报与跨日兜底 ----
    const tick = () => {
      try {
        const s = loadStore()
        const t = tidyStore(s)
        let ss = null
        // 首次 soul 同步留给启动 90 秒的 soulBoot，tick 只在其之后按节流顺带跑
        if (soulReady) {
          try { ss = maybeSoulSync(s) }
          catch (e) { log(`soul sync failed: ${e?.message || String(e)}`) }
        }

        // 采集 → 成稿的自动路径（2026-12-02 重构）：入册改走成稿（draftDay，轮末触发），
        // tick 只做一件事——跨日残余兜底。
        // 旧「规则蒸馏→自动灌库」闭环删除；absorb 只留手动口子（见 changelog）。
        // 原料（raw）只有在打过标记之后才会被 cleanup 删掉，所以兜底冲完才清理。
        let dd = null
        let ddB = false   // 记忆库脏标记（distill 段现在不直接动 store；refract/soul 仍用）
        try {
          if (s.settings?.autoDistill !== false) {
            const today = distillDay_(new Date())
            // 判据是「这天还有没打标记的行」（dg/ds 都没打的）：
            // 白天成过一批、晚上又聊几句，那几句还得再过一轮。
            const pending = listRawDays().filter((d) => d !== today && hasUntaggedRaw(d))
            // 跨日兜底：昨天还有没成稿的行，距上次成稿超过 15 分钟才冲一批
            // （本地成稿一批要几十秒，不是每 5min tick 都冲）。
            if (pending.length && !draftInFlight && Date.now() - lastDraftAt > 15 * 60 * 1000) {
              lastDraftAt = Date.now()
              requestDraft(pending[0])
            }
            if (pending.length) {
              const c = cleanup_(keepArgs(s))
              dd = {
                draftQueued: pending.length,
                rawDeleted: c.rawDeleted.length,
                rawLinesDeleted: c.rawLinesDeleted || 0,
                skipped: c.skipped.length,
              }
            }
          }
        } catch (e) { log(`auto distill/draft failed: ${e?.message || String(e)}`) }

        // 画像沉淀：从现有记忆里规则挖「像喜好 / 像经验」的候选，放进待确认队列。
        // 挖候选只写 refract.json，不动 store —— 所以默认不置脏（队列脏不是总账脏）。
        // 只有开了 refractAutoAbsorb（默认关）才真的写进画像，那时才参与 dirty。
        let rf = null
        let rfB = false   // 转正动过记忆库，需要落盘
        try {
          const rs = refractSettings(s)
          if (rs.on) {
            const r = refreshQueue(s, { max: rs.max, minScore: rs.minScore })
            rf = { mined: r.mined, queued: r.queue?.candidates?.length || 0 }
            if (rs.autoAbsorb && rf.queued) {
              const ids = (r.queue?.candidates || []).map((c) => c.id)
              const a = absorbCandidates(s, ids)
              rf.absorbed = a.recategorized
              rf.absorbSkipped = a.skipped
              if (a.recategorized) rfB = true
            }
          }
        } catch (e) { log(`refract failed: ${e?.message || String(e)}`) }

        const dirty = !!t.promoted || !!t.faded || ddB || rfB
          || (!!ss && (ss.added || ss.updated || ss.archived))
        // 一次 loadStore 只 save 一次：两套维护合并成一个脏标记
        if (dirty) {
          saveStore(s)
          log(`tidy: promoted=${t.promoted} faded=${t.faded} shortLeft=${t.shortLeft}`)
        }
        if (dd && (dd.draftQueued || dd.rawDeleted)) {
          log(`auto distill: ${dd.draftQueued} 天有残余（已冲成稿/炼日报），清掉 ${dd.rawDeleted} 天过期原料`)
        }
        if (rf) {
          log(`refract: 挖到 ${rf.mined} 条候选（队列 ${rf.queued} 条待确认）`)
          if (rf.absorbed) {
            log(`refract: 自动转正 ${rf.absorbed} 条（跳过 ${rf.absorbSkipped}）`)
          }
        }
        if (ss && (dirty || firstSoulLog)) {
          log(`soul sync: added=${ss.added} updated=${ss.updated} archived=${ss.archived} unchanged=${ss.unchanged}`)
          firstSoulLog = false
        }
      } catch (e) { log(`tidy failed: ${e?.message || String(e)}`) }
    }

    const firstMs = 60 * 1000
    const boot = setTimeout(tick, firstMs)
    boot.unref?.()

    let timer = null
    const arm = () => {
      if (timer) clearInterval(timer)
      const s = loadStore()
      const min = Number(s.settings?.tidyIntervalMin) || 30
      timer = setInterval(tick, Math.max(5, min) * 60 * 1000)
      timer.unref?.()
    }
    arm()

    // soul 同步独立节奏：第一次在启动 90 秒后，之后按 soulSyncMin（默认 60，下限 15）
    let soulTimer = null
    const soulTick = () => {
      try {
        soulReady = true
        const s = loadStore()
        const ss = maybeSoulSync(s)
        if (!ss) return            // 还没到期（tick 刚跑过）
        if (ss.added || ss.updated || ss.archived) {
          saveStore(s)
          log(`soul sync: added=${ss.added} updated=${ss.updated} archived=${ss.archived} unchanged=${ss.unchanged}`)
          firstSoulLog = false
        } else if (firstSoulLog) {
          log(`soul sync: added=${ss.added} updated=${ss.updated} archived=${ss.archived} unchanged=${ss.unchanged}`)
          firstSoulLog = false
        }
      } catch (e) { log(`soul sync failed: ${e?.message || String(e)}`) }
    }
    const soulBoot = setTimeout(soulTick, 90 * 1000)
    soulBoot.unref?.()
    const armSoul = () => {
      if (soulTimer) clearInterval(soulTimer)
      soulTimer = setInterval(soulTick, soulSyncMin() * 60 * 1000)
      soulTimer.unref?.()
    }
    armSoul()

    const dispose = () => {
      clearTimeout(boot)
      clearTimeout(soulBoot)
      if (timer) clearInterval(timer)
      if (soulTimer) clearInterval(soulTimer)
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
    else if (typeof ctx.on === 'function') ctx.on('dispose', dispose)
    log('tidy timer armed')
  } catch (e) { log(`tidy timer failed: ${e?.message || String(e)}`) }

  // ---------------------------------------------------------------------------
  // 3) HTTP 路由（给 GUI 用，二期 client 再接）
  // ---------------------------------------------------------------------------
  // 为什么改成 ctx.inject(['webServer']) 延迟注册：2026-11-13 实测，插件热重载后
  //   apply 时 ctx.get('webServer') 已经是空 —— 同一个端口上的服务还活着（旧路由回 401，说明只是要鉴权），
  //   本插件的路由却全 404，日志里连 routes failed 都没有，
  //   就是 server 拿到 null 静默跳过。inject 会等服务就绪再回调，和 2.6 的 auto 注入同一套写法。
  const mountRoutes = (c) => {
    const server = c.get?.('webServer')
    if (!server || typeof server.register !== 'function') {
      log(`routes skipped: webServer=${typeof server}${server ? ` register=${typeof server.register}` : ''}`)
      return
    }
    try {
      const sendJson = (res, status, body) => {
        try {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(body ?? {}))
        } catch {}
      }
      // POST 的 body 得自己收：宿主给的是裸 req/res，没有 body parser。
      const readBody = (req, limit = 256 * 1024) => new Promise((resolve, reject) => {
        let size = 0
        const chunks = []
        req.on('data', (c) => {
          size += c.length
          if (size > limit) { reject(new Error('body too large')); try { req.destroy() } catch {} return }
          chunks.push(c)
        })
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
      })
      const jsonBody = async (req) => {
        const raw = await readBody(req)
        if (!raw.trim()) return {}
        try { return JSON.parse(raw) } catch { throw new Error('body 不是合法 JSON') }
      }
      const methodOf = (req) => String(req?.method ?? 'GET').toUpperCase()

      const routes = [
        // ---- 自我认知（self.md）----
        ['/dsh-memory-hub/self', async (req, res) => {
          const m = methodOf(req)
          try {
            if (m === 'GET' || m === 'HEAD') {
              const s = loadStore()
              const st = stats(s)
              const soul = soulPersona()
              const self = readSelf()
              const inj = selfInjection(s.settings)
              return sendJson(res, 200, {
                ok: true,
                path: SELF_PATH,
                exists: self.exists,
                bytes: self.bytes,
                updatedAt: self.updatedAt,
                head: String(self.text || '').split(/\r?\n/).slice(0, 40).join('\n'),
                text: self.text || '',
                mode: s.settings?.selfMode || 'off',
                maxChars: Number(s.settings?.selfMaxChars) || 1200,
                yielding: inj.yield || null,
                wouldInject: inj.text
                  ? { bytes: String(inj.text).length, source: inj.source || 'self.md' }
                  : null,
                soul: { present: soul.present, card: soul.card, cards: soul.cards, bytes: soul.text ? String(soul.text).length : 0, reason: soul.reason || null },
                storePath: st.storePath,
              })
            }
            if (m === 'POST') {
              const body = await jsonBody(req)
              const text = String(body?.text ?? '')
              if (!text.trim()) return sendJson(res, 400, { ok: false, error: '内容是空的' })
              const r = writeSelf(text)
              if (!r.ok) return sendJson(res, 500, r)
              log(`self written via UI: bytes=${r.bytes}`)
              return sendJson(res, 200, r)
            }
            return sendJson(res, 405, { ok: false, error: 'method' })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        ['/dsh-memory-hub/self/seed', async (req, res) => {
          try {
            if (methodOf(req) !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' })
            const body = await jsonBody(req)
            const r = seedFromSoul({ force: body?.force === true })
            if (r.ok) log(`self seeded from soul-md: card=${r.card} bytes=${r.bytes}`)
            sendJson(res, r.ok ? 200 : 400, r)
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        // ---- 设置 ----
        ['/dsh-memory-hub/settings', async (req, res) => {
          const m = methodOf(req)
          try {
            if (m === 'GET' || m === 'HEAD') {
              const s = loadStore()
              return sendJson(res, 200, { ok: true, settings: s.settings || {}, distillPromptDefault: DEFAULT_DISTILL_PROMPT })
            }
            if (m === 'POST') {
              // 🔴 必须先 await 完请求体再 loadStore。原来是"读快照 → await body → 落盘"，
              //    中间那个 await 里 tick() 可能跑完整轮并保存，本次改动就被旧快照覆盖。
              const body = await jsonBody(req)
              const s = loadStore()
              const patch = body?.settings && typeof body.settings === 'object' ? body.settings : body
              const next = { ...(s.settings || {}) }
              let changed = 0
              for (const [k, v] of Object.entries(patch || {})) {
                if (!(k in next)) continue
                if (typeof next[k] === 'number') {
                  const n = Number(v)
                  if (!Number.isFinite(n)) continue
                  next[k] = n
                } else if (typeof next[k] === 'string') {
                  next[k] = String(v)
                } else {
                  next[k] = v
                }
                changed++
              }
              s.settings = next
              // 切换成稿模式时给注入预算预设：api 一行式（6 条 / 900 字），local 四段展开（10 条 / 2000 字）。
              // 用户这次请求里带了 autoMax* 就尊重用户的，预设只补没传的；之后随时可改。
              if (patch && (patch.distillMode === 'api' || patch.distillMode === 'local')) {
                const wide = patch.distillMode === 'local'
                if (patch.autoMaxItems === undefined) next.autoMaxItems = wide ? 10 : 6
                if (patch.autoMaxChars === undefined) next.autoMaxChars = wide ? 2000 : 900
              }
              saveStore(s)
              log(`settings patched via UI: ${changed} 项`)
              return sendJson(res, 200, { ok: true, changed, settings: next })
            }
            return sendJson(res, 405, { ok: false, error: 'method' })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        // POST { day? }：手动触发一次成稿（试运行用）。await 等结果，把计数带回来。
        ['/dsh-memory-hub/distill-draft', async (req, res) => {
          try {
            if (methodOf(req) !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' })
            const body = await jsonBody(req)
            const day = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.day || '')) ? String(body.day) : distillDay_(new Date())
            const r = await draftDay(day)
            lastDraftAt = Date.now()   // 手动冲过，tick 的 15 分钟兜底跟着让路
            return sendJson(res, 200, { ok: true, ...r })
          } catch (e) { sendJson(res, 200, { ok: false, error: e?.message || String(e) }) }
        }],
        // GET ?url=&key=（可省，默认当前激活端点）：拉模型清单，给设置面板按端点出下拉框。
        // 先试 OpenAI 兼容的 /v1/models；空的再试 ollama 原生 /api/tags（部分版本 /v1/models 返回空）。
        ['/dsh-memory-hub/llm-models', async (req, res) => {
          try {
            const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams
            const s = loadStore()
            const pool = Array.isArray(s.settings?.llmProfiles) ? s.settings.llmProfiles : []
            const ep = pool.find((p) => p && p.id === s.settings?.llmActiveProfile) || pool[0] || null
            const base = String(q.get('url') || ep?.url || s.settings?.llmDigestUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '')
            const key = String(q.get('key') || ep?.key || '').trim()
            const headers = key ? { authorization: `Bearer ${key}` } : {}
            const models = []
            const errs = []
            const tryFetch = async (u, pick) => {
              const ctl = new AbortController()
              const timer = setTimeout(() => ctl.abort(), 5000)
              timer.unref?.()
              try {
                const r = await fetch(u, { headers, signal: ctl.signal })
                if (!r.ok) { errs.push(`HTTP ${r.status}`); return }
                const j = await r.json()
                for (const id of pick(j)) if (id && !models.includes(id)) models.push(id)
              } catch (e) { errs.push(e?.name === 'AbortError' ? '超时' : e?.message || String(e)) }
              finally { clearTimeout(timer) }
            }
            await tryFetch(/\/v1$/.test(base) ? `${base}/models` : `${base}/v1/models`, (j) => (j?.data || []).map((x) => String(x?.id || '')))
            if (!models.length) {
              await tryFetch(`${base.replace(/\/v1$/, '')}/api/tags`, (j) => (j?.models || []).map((x) => String(x?.name || '')))
            }
            return sendJson(res, 200, { ok: models.length > 0, base, models, error: models.length ? undefined : errs.join('；') || '没拉到模型' })
          } catch (e) {
            return sendJson(res, 200, { ok: false, models: [], error: e?.message || String(e) })
          }
        }],
        // POST：设置面板的「测一下」——按当前配置发 1 句，回报耗时、模型原话
        // 不落盘、不写摘要，只是让用户当场确认「这个接口/模型/提示词能不能干活」。
        ['/dsh-memory-hub/llm/test', async (req, res) => {
          try {
            if (methodOf(req) !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' })
            const body = await jsonBody(req)
            const s = loadStore()
            const pickV = (v, d) => (v === undefined || v === null || v === '' ? d : v)
            // 「测一下」默认打当前激活端点（llmActiveProfile），body 里显式给 url/model/key 时以 body 为准
            const epDefault = resolveLlm(s.settings)
            const base = String(pickV(body?.url, epDefault.url) || 'http://127.0.0.1:11434').replace(/\/+$/, '')
            const url = /\/chat\/completions$/.test(base)
              ? base
              : /\/v1$/.test(base)
                ? `${base}/chat/completions`
                : `${base}/v1/chat/completions`
            const model = String(pickV(body?.model, epDefault.model) || 'qwen3.5:9b')
            const key = String(pickV(body?.key, epDefault.key) || '').trim()
            const noThink = body?.noThink === undefined ? epDefault.noThink : body.noThink !== false
            // 提示词按新契约测：自定义 distillPrompt 或代码里的默认提炼指令（契约段由成稿代码追加）
            const sys = String(pickV(body?.prompt, s.settings?.distillPrompt) || '').trim()
              || DEFAULT_DISTILL_PROMPT
            const payload = {
              model,
              stream: false,
              temperature: 0,
              messages: [
                { role: 'system', content: sys },
                { role: 'user', content: '共 2 句：\n1. 端口 3050 对外 0.0.0.0\n2. Let me check the logs first' },
              ],
            }
            if (noThink) payload.reasoning_effort = 'none'
            const headers = { 'content-type': 'application/json' }
            if (key) headers.authorization = `Bearer ${key}`
            const ctl = new AbortController()
            const timer = setTimeout(() => ctl.abort(), 60000)
            timer.unref?.()
            const t0 = Date.now()
            try {
              const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal })
              const ms = Date.now() - t0
              if (!r.ok) return sendJson(res, 200, { ok: false, ms, model, url, error: `HTTP ${r.status}` })
              const j = await r.json()
              const reply = String(j?.choices?.[0]?.message?.content || '').slice(0, 200)
              return sendJson(res, 200, { ok: true, ms, model, url, reply })
            } finally { clearTimeout(timer) }
          } catch (e) { sendJson(res, 200, { ok: false, error: e?.message || String(e) }) }
        }],
        ['/dsh-memory-hub/state', (req, res) => {
          sendJson(res, 200, { ok: true, ...stats(loadStore()) })
        }],
        // ---- 画像沉淀（待确认队列）----
        // 🔴 和 /settings 同一条规矩：POST 必须先 await 完 body 再 loadStore()，
        //    否则中间那个 await 里 tick() 可能跑完整轮并 saveStore，本次改动被旧快照覆盖。
        ['/dsh-memory-hub/refract', async (req, res) => {
          const m = methodOf(req)
          try {
            if (m === 'GET' || m === 'HEAD') {
              const s = loadStore()
              const q = readCandidates()
              const rs = refractSettings(s)
              return sendJson(res, 200, {
                ok: true,
                generatedAt: q.generatedAt,
                candidates: q.candidates,
                absorbedIds: q.absorbedIds,
                droppedIds: q.droppedIds,
                settings: {
                  refractOn: rs.on,
                  refractMinScore: rs.minScore,
                  refractMaxItems: rs.max,
                  refractAutoAbsorb: rs.autoAbsorb,
                },
                path: REFRACT_PATH,
              })
            }
            if (m === 'POST') {
              const body = await jsonBody(req)
              const action = String(body?.action || 'mine')
              const ids = Array.isArray(body?.ids) ? body.ids.map(String) : []

              if (action === 'mine') {
                const s = loadStore()
                const rs = refractSettings(s)
                // 面板/工具上点「重挖」是显式动作 → force 越过队列新鲜期
                const r = refreshQueue(s, { max: rs.max, minScore: rs.minScore, force: true })
                log(`refract mined via UI: ${r.mined} 条候选`)
                return sendJson(res, 200, {
                  ok: true, action, mined: r.mined,
                  generatedAt: r.queue.generatedAt,
                  candidates: r.queue.candidates,
                  written: r.wrote,
                  ...(r.error ? { error: r.error } : {}),
                })
              }

              if (action === 'absorb') {
                if (!ids.length) return sendJson(res, 400, { ok: false, error: 'absorb 需要 ids' })
                const s = loadStore()
                const r = absorbCandidates(s, ids, { category: body?.category })
                // 只有真改归了才落盘（否则一次空操作也刷一次盘）
                if (r.recategorized) saveStore(s)
                log(`refract absorb via UI: recategorized=${r.recategorized} skipped=${r.skipped}`)
                const q = readCandidates()
                return sendJson(res, 200, {
                  ok: true, action, ...r, candidates: q.candidates,
                })
              }

              if (action === 'drop') {
                if (!ids.length) return sendJson(res, 400, { ok: false, error: 'drop 需要 ids' })
                const r = dropCandidates(ids)
                log(`refract drop via UI: ${r.dropped} 条`)
                return sendJson(res, 200, {
                  ok: true, action, dropped: r.dropped, missing: r.missing,
                  candidates: r.queue.candidates,
                })
              }

              return sendJson(res, 400, { ok: false, error: `不认识的 action：${action}` })
            }
            return sendJson(res, 405, { ok: false, error: 'method' })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        ['/dsh-memory-hub/search', (req, res) => {
          try {
            const u = new URL(req.url, 'http://localhost')
            const q = u.searchParams.get('q') || ''
            const tierArg = u.searchParams.get('tier') || 'all'
            const tier = tierArg === 'all' ? null : (tierArg === 'short' ? TIER.SHORT : TIER.LONG)
            const tag = (u.searchParams.get('tag') || '').trim()
            // category：按分类收窄（面板的「喜好」「经验」两栏就走这个）。
            // 和 tag 一样在检索之前缩池子 —— 打完分再筛会把 limit 之外的全漏掉。
            const category = (u.searchParams.get('category') || '').trim()
            // scope：active（默认）/ graveyard（只看沉底）/ all（active + 沉底）
            const scopeArg = u.searchParams.get('scope') || 'active'
            const scope = (scopeArg === 'graveyard' || scopeArg === 'all') ? scopeArg : 'active'
            // limit：0/缺省 = 不封顶。面板要看全部长期记忆，
            // 以前这里硬编码 50，就是「长期永远只显示 50 条」的根。
            const limitRaw = Number(u.searchParams.get('limit'))
            const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 0
            const store = loadStore()
            // 标签筛选在检索之前做：先缩池子再打分/列表，否则 limit 会把
            // 带这个标签但排在第 51 条以后的记忆直接切掉，词云点下去只剩几条。
            const s0 = (tag || category)
              ? {
                ...store,
                memories: store.memories.filter((m) => (
                  (!tag || (Array.isArray(m.tags) && m.tags.includes(tag)))
                  && (!category || m.category === category)
                )),
              }
              : store
            // 沉底范围收窄池子（不是打完分再过滤）：复活会把 status 改回 active，
            // 事后筛会把刚捞出来的又筛掉。
            const s = scope === 'graveyard'
              ? { ...s0, memories: s0.memories.filter((m) => m.status === 'faded') }
              : s0
            const graveyardList = () => listGraveyard(s, { limit })
            let items
            if (q) {
              // max 用 MAX_SAFE_INTEGER：scoreMemories 内部按 max slice，
              // 传一个比总条数大的数就等于不截断，不必在这儿复制一份过滤逻辑。
              items = scoreMemories(s, q, {
                max: Number.MAX_SAFE_INTEGER, tier,
                includeFaded: scope !== 'active',
              }).map(({ m, score }) => ({ ...shape(m), score: Number(score.toFixed(3)) }))
            } else if (scope === 'graveyard') {
              items = graveyardList().map(({ m }) => shape(m))
            } else if (scope === 'all') {
              const active = listMemories(s, { status: 'active', limit: 0, tier })
              const dead = graveyardList()
                .filter(({ m }) => !tier || effectiveTier(m) === tier)
                .map(({ m }) => shape(m))
              items = [...active.map(shape), ...dead]
              if (limit) items = items.slice(0, limit)
            } else {
              items = listMemories(s, { status: 'active', limit, tier }).map(shape)
            }
            sendJson(res, 200, {
              ok: true, tier: tierArg, scope, tag, category, count: items.length, items,
            })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        // 词云用：只数 active 的标签，按出现次数倒序。归档/被取代的不进词云，
        // 否则「灵枢」「user」这种导入批次的词会把真正在用的词压下去。
        ['/dsh-memory-hub/tags', (req, res) => {
          try {
            const u = new URL(req.url, 'http://localhost')
            const limit = Math.max(10, Math.min(120, Number(u.searchParams.get('limit')) || 60))
            const counts = new Map()
            for (const m of loadStore().memories) {
              if (m.status !== 'active') continue
              for (const raw of Array.isArray(m.tags) ? m.tags : []) {
                const t = String(raw || '').trim()
                if (!t || t.length > 24) continue
                counts.set(t, (counts.get(t) || 0) + 1)
              }
            }
            const tags = [...counts.entries()]
              .map(([tag, count]) => ({ tag, count }))
              .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
              .slice(0, limit)
            sendJson(res, 200, { ok: true, tags })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        ['/dsh-memory-hub/tidy', (req, res) => {
          try {
            const s = loadStore()
            const t = tidyStore(s)
            saveStore(s)
            sendJson(res, 200, { ok: true, ...t, ...stats(s) })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        // 面板上的「捞回来」：走和 memory_hub_update 完全同一份改条逻辑
        // （applyMemoryUpdate），不是第二套语义 —— 这里只是个 HTTP 门。
        // 🔴 和 /settings 一样：先 await 完 body 再 loadStore，否则中间那个 await
        //    里 tick() 跑完整轮并落盘，本次改动会被旧快照覆盖。
        ['/dsh-memory-hub/update', async (req, res) => {
          try {
            if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' })
            const body = await jsonBody(req)
            const s = loadStore()
            const r = applyMemoryUpdate(s, body || {})
            if (!r.ok) return sendJson(res, 400, r)
            saveStore(s)
            log(`memory updated via UI: ${r.item?.id}`)
            return sendJson(res, 200, { ok: true, item: r.item })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
        // ---- 对话（raw/*.jsonl 原话）----
        // 为什么要有这条：采集一直在往 raw/ 写，但只有蒸馏能用、人看不见。
        // 想回看「今天到底聊了什么」「蒸馏为什么挑中那句」都得去翻 jsonl，所以开个口子。
        // ⚠ raw 是会被 cleanup 删的临时原料（保留 rawKeepDays 天），这里只是查看，不是归档。
        ['/dsh-memory-hub/dialogue', async (req, res) => {
          if (methodOf(req) !== 'GET' && methodOf(req) !== 'HEAD') {
            return sendJson(res, 405, { ok: false, error: '只支持 GET' })
          }
          try {
            const u = new URL(req.url || '/', 'http://127.0.0.1')
            const q = String(u.searchParams.get('q') || '').trim().toLowerCase()
            const role = String(u.searchParams.get('role') || '').trim().toLowerCase()
            const dayParam = String(u.searchParams.get('day') || '').trim()
            const limit = Math.max(1, Math.min(2000, Number(u.searchParams.get('limit')) || 500))

            const digs = new Set(listDigestDays())
            const allDays = listRawDays()
            const days = allDays
              .slice()
              .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
              .map((d) => ({ day: d, distilled: digs.has(d), lines: readRaw(d).length }))

            // 没有指定 day 时：今天优先，今天没料就退回最近一天
            const today = distillDay_(new Date())
            const day = dayParam === 'all' ? 'all'
              : (dayParam && /^\d{4}-\d{2}-\d{2}$/.test(dayParam) ? dayParam
                : (allDays.includes(today) ? today : (days[0]?.day || today)))
            const scan = day === 'all' ? allDays.slice().sort().reverse() : [day]

            const items = []
            // ⚠ 这里必须用「多于 limit 才停」而不是「够 limit 就停」：
            //   前者多扫一天，才知道后面还有没有料；后者恰好填满就 break，
            //   后面几天根本没读，truncated 会算成 false，界面上就是静默截断。
            let more = false
            for (const d of scan) {
              for (const r of readRaw(d)) {
                const text = String(r.text || '')
                if (!text) continue
                if (role && role !== 'all' && String(r.role || '') !== role) continue
                if (q && !text.toLowerCase().includes(q)) continue
                items.push({
                  day: d,
                  ts: Number(r.ts) || 0,
                  role: String(r.role || ''),
                  sid: String(r.sid || ''),
                  text,
                })
              }
              if (items.length > limit) { more = true; break }
            }
            items.sort((a, b) => a.ts - b.ts)
            const truncated = more
            const kept = truncated ? items.slice(items.length - limit) : items
            const counts = kept.reduce((m, it) => {
              const k = it.role || 'other'
              m[k] = (m[k] || 0) + 1
              return m
            }, {})

            sendJson(res, 200, {
              ok: true,
              day,
              today,
              // ⚠ 不能用 `|| 3`：0 是合法值（缓存池模式＝炼完就删），`0 || 3` 会把它变成 3。
              keepDays: (() => {
                const n = Number(loadStore().settings?.rawKeepDays)
                return Number.isFinite(n) && n >= 0 ? n : 3
              })(),
              days,
              count: kept.length,
              truncated,
              counts,
              items: kept,
            })
          } catch (e) { sendJson(res, 500, { ok: false, error: e?.message || String(e) }) }
        }],
      ]
      // 🔴 server.register 会返回 dispose。不存下来 → 插件重载时旧路由留在表里，
      //    新实例注册同名路由会报 duplicate exact route，面板就读到旧 handler。
      //    （2026-11-13 实测：重载后 /state 没有 byTier，正是踩这个坑。）
      const disposers = []
      for (const [path, handler] of routes) {
        try {
          const dispose = server.register({ kind: 'exact', path, handler })
          if (typeof dispose === 'function') disposers.push(dispose)
          log(`route ${path} registered (dispose=${typeof dispose})`)
        } catch (e) { log(`route ${path} FAILED: ${e?.message || String(e)}`) }
      }
      if (disposers.length) {
        const releaseRoutes = () => { for (const d of disposers) { try { d() } catch {} } }
        if (typeof c.effect === 'function') c.effect(() => releaseRoutes)
        else if (typeof c.on === 'function') c.on('dispose', releaseRoutes)
      }
    } catch (e) { log(`routes failed: ${e?.message || String(e)}`) }
  }

  if (typeof ctx.inject === 'function') {
    try { ctx.inject(['webServer'], mountRoutes) }
    catch (e) { log(`routes: inject failed ${e?.message || String(e)}`) }
  } else {
    mountRoutes(ctx)
  }

  log('apply finished')
}

/**
 * remember 工具的落盘逻辑（工具 execute 与离线测试共用同一份，避免两份实现漂移）。
 * 返回 { ok, message }：message 是一句话，给模型看，不是 JSON。
 * 导出是为了让离线脚本能直接跑真实代码（不重启 DSH 也能验）。
 */
export function rememberWrite({ load, save, args }) {
  const text = String(args?.text || '').trim()
  if (!text) return { ok: false, message: '没记住（内容是空的）' }

  const store = load()
  const impRaw = Number(args?.importance)
  const importance = Number.isFinite(impRaw) ? Math.max(0, Math.min(1, impRaw)) : 0.5
  const tags = Array.isArray(args?.tags)
    ? args.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 6)
    : []
  const factsKey = String(args?.factsKey ?? args?.['事实键'] ?? '').trim() || null

  // factsKey 的收敛由 store.js 的 addMemory 内建完成（:288-297），这里不重复实现。
  // 必须先写新条、再处理 supersede：反过来的话找不到新 id 可挂，而且
  // findDuplicate 不过滤 status，旧条一旦被标 superseded 仍会命中，新条就进不去。
  const r = addMemory(store, {
    text,
    importance,
    tags,
    factsKey,
    exceptions: Array.isArray(args?.exceptions)
      ? args.exceptions.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 8)
      : [],
    source: 'manual',
  })

  // 撞上同一个 factsKey 的画像条目（喜好 / 经验）：store 走的是修订链，
  // 旧正文已经压进 revisions、正文原地换成新版 —— 这不是「重复」，得把
  // 版本号和升层情况讲清楚，否则用户会以为这句被吞了。
  if (!r.added && r.revised) {
    save(store)
    const rec2 = r.existing
    const brief2 = rec2.text.length > 24 ? rec2.text.slice(0, 24) + '…' : rec2.text
    const notes2 = [`写进原来那条了（v${r.revision}）：${brief2}`]
    if (r.promoted) notes2.push('已升为长期记忆')
    return { ok: true, message: notes2.join('；') }
  }

  // 撞上同一条：fish 同样在去重这步就返回，不标取代
  if (!r.added) {
    // 这一支对 store 的改动全是就地的（hits+1 / 捞回 active / 可能转正），
    // 原来只在 promoted 时 save，导致「只把印象加深了一点」其实没落盘。
    save(store)
    // 沉底后被重新想起：它已经捞回 active 了，不能回「已经记过了」那种话
    if (r.revived) {
      return { ok: true, message: `这条之前在沉底里，现在捞回来了（${r.existing?.id}）` }
    }
    return { ok: true, message: `这条已经记过了（${r.existing?.id}），只把印象加深了一点` }
  }

  const rec = r.record
  // factsKey 顺手收掉了几条旧值？用来记账
  const keyGone = factsKey
    ? store.memories.filter((m) => m.id !== rec.id && m.factsKey === factsKey && m.supersededBy === rec.id).length
    : 0

  // supersede：按原文片段指认一条旧记忆（fish 的四级匹配，阈值 0.5）
  let supGone = null
  const hint = String(args?.supersede ?? args?.['取代'] ?? '').trim()
  if (hint) {
    const target = pickSupersedeTarget(store, hint, rec.id)
    if (target) {
      target.status = 'superseded'
      target.supersededBy = rec.id
      target.updatedAt = new Date().toISOString()
      supGone = target
    }
  }
  save(store)

  const brief = rec.text.length > 24 ? rec.text.slice(0, 24) + '…' : rec.text
  const notes = [`记下了：${brief}`]
  if (keyGone) notes.push(`同键旧值 ${keyGone} 条标为已被取代`)
  if (supGone) {
    const old = supGone.text.length > 18 ? supGone.text.slice(0, 18) + '…' : supGone.text
    notes.push(`取代了「${old}」`)
  }
  if (hint && !supGone) notes.push('没找到要取代的旧条，只新增了这一条')
  return { ok: true, message: notes.join('；') }
}

/**
 * 找 remember 里 `supersede` 要取代的那条旧记忆。
 * 匹配口径照抄 dsh-fish-memory 的「取代」四路（index.js，函数 makeRememberTool）：
 *   ① 直接给 id/fingerprint 命中
 *   ② 归一化后整句相等
 *   ③ 原文包含（片段 >6 字才算，太短的片段到处都能撞上）
 *   ④ 相似度 >= 0.5 —— 比总账去重阈值 0.86 宽，因为这里给的是「大意」不是原文
 * 只认 active：已被取代的旧版留着可恢复，不该再被拿来顶掉自己。
 */
const SUPERSEDE_SIMILARITY = 0.5
function pickSupersedeTarget(store, hint, newId) {
  const pool = store.memories.filter((m) => m.status === 'active' && m.id !== newId)
  if (!pool.length) return null

  const byId = pool.find((m) => m.id === hint || m.fingerprint === hint)
  if (byId) return byId

  const n = normalize(hint)
  if (!n) return null
  const exact = pool.find((m) => normalize(m.text) === n)
  if (exact) return exact

  if (n.length > 6) {
    const contained = pool.find((m) => normalize(m.text).includes(n))
    if (contained) return contained
  }

  let best = null
  let bestScore = 0
  for (const m of pool) {
    const s = similarity(m.text, hint)
    if (s > bestScore) { bestScore = s; best = m }
  }
  return bestScore >= SUPERSEDE_SIMILARITY ? best : null
}

/**
 * 人读的时间戳：同年给 MM-DD HH:MM，跨年给 YYYY-MM-DD。
 * 为什么单写一份：注入段在 apply() 作用域里用同逻辑的 shortDate，
 * 而 shape() 是模块级的，拿不到那个闭包，只能在模块层再放一份。
 * 为什么不用 createdAt 的 ISO 全串：扫一眼分不清哪天哪时，而「这是什么时候的记录」
 * 恰恰是判断该不该把一句话当回事的关键——2026-11-15 用户要求每条都带时间戳。
 */
function recordDate(v, now = Date.now()) {
  try {
    const d = v instanceof Date ? v : new Date(v)
    const t = d.getTime()
    if (!Number.isFinite(t)) return '?'
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    const y = d.getFullYear()
    const ny = new Date(now).getFullYear()
    if (y !== ny) return `${y}-${mm}-${dd}`
    const hh = String(d.getHours()).padStart(2, '0')
    const mi = String(d.getMinutes()).padStart(2, '0')
    return `${mm}-${dd} ${hh}:${mi}`
  } catch { return '?' }
}

function shape(m) {
  const now = Date.now()
  return {
    id: m.id,
    text: m.text,
    // 取戳顺序同注入段：先 lastRevisedAt（正文真被改过），再 createdAt。
    // 不能用 updatedAt —— tidy 会把全库刷成同一天。
    date: recordDate(m.lastRevisedAt || m.createdAt, now),
    category: m.category,
    importance: m.importance,
    source: m.source,
    status: m.status,
    tier: effectiveTier(m),
    strength: Number(strengthOf(m, now).toFixed(3)),
    hits: m.hits || 0,
    consolidatedAt: m.consolidatedAt || null,
    createdAt: m.createdAt,
    lastHitAt: m.lastHitAt || null,
    tags: m.tags,
    // 沉底标记：面板靠 faded 区分卡片样式，靠 fadedTier 知道它是从哪层沉下去的
    faded: m.status === 'faded',
    fadedAt: m.fadedAt || null,
    fadedTier: m.fadedTier || null,
    // 成长轨迹：画像两栏（喜好/经验）靠这三个字段在面板上出「v3 · 改过两次」的徽章
    // 和历史时间线。其它分类也带（统一形状），只是不渲染。
    factsKey: m.factsKey || null,
    exceptions: Array.isArray(m.exceptions) ? m.exceptions : [],
    revision: typeof m.revision === 'number' ? m.revision : 1,
    revisions: Array.isArray(m.revisions) ? m.revisions : [],
    lastRevisedAt: m.lastRevisedAt || null,
  }
}

/**
 * 改一条记忆（MCP 工具和面板 /update 走同一份语义）。
 * 抽出来是为了面板能「把沉底里的捞回来」而不必在 host 里造第二套规则；
 * 返回 {ok, item} 或 {ok:false, error}，落盘交给调用方（工具里 saveStore）。
 */
function applyMemoryUpdate(store, args) {
  const m = getMemory(store, String(args?.id || ''))
  if (!m) return { ok: false, error: '找不到这条记忆' }
  if (typeof args.text === 'string' && args.text.trim()) {
    const next = args.text.trim()
    // 改正文不再静默覆盖：画像两栏（喜好/经验）原地改＝长出一个新版本，
    // 旧正文压进 revisions，版本号 +1，面板上就有成长轨迹可看。
    // 其它分类也留一版历史（同样进 revisions），只是不显示徽章 ——
    // 这样「手滑改错」还能从历史里找回原话。
    if (normalize(next) !== normalize(m.text)) {
      if (!Array.isArray(m.revisions)) m.revisions = []
      if (typeof m.revision !== 'number' || m.revision < 1) m.revision = 1
      m.revisions.push({
        revision: m.revision,
        text: m.text,
        at: m.updatedAt || m.createdAt || new Date().toISOString(),
        source: m.source || null,
        ...(args.note ? { note: String(args.note) } : {}),
      })
      if (m.revisions.length > 20) m.revisions = m.revisions.slice(-20)
      m.revision += 1
      m.lastRevisedAt = new Date().toISOString()
      m.text = next
      m.fingerprint = fingerprint(m.text)
    }
  }
  if (typeof args.importance === 'number') m.importance = Math.max(0, Math.min(1, args.importance))
  // 负边界：update 可单独补例外清单（传空数组 = 清空）
  if (Array.isArray(args.exceptions)) {
    m.exceptions = args.exceptions.map((s) => String(s).trim()).filter(Boolean).slice(0, 8)
  }
  // 改分类：面板上要把一条旧记忆归进「喜好 / 经验」栏，走的就是这里。
  // 白名单校验在 store.js 的 CATEGORIES，写错的分类名会被拒，
  // 不会默默存成一个面板上看不见的野分类。
  if (typeof args.category === 'string' && args.category.trim()) {
    const cat = args.category.trim()
    if (!CATEGORIES[cat]) return { ok: false, error: `不认识的分类：${cat}` }
    m.category = cat
  }
  if (typeof args.status === 'string' &&
      ['active', 'superseded', 'archived', 'faded'].includes(args.status)) {
    m.status = args.status
    if (args.status !== 'faded') { delete m.fadedAt; delete m.fadedTier }
  }
  if (args.tier === TIER.SHORT || args.tier === TIER.LONG) {
    const wasLong = effectiveTier(m) === TIER.LONG
    m.tier = args.tier
    if (args.tier === TIER.LONG) {
      m.consolidatedAt = m.consolidatedAt || new Date().toISOString()
      // 从短期记忆提上来时补一层重要度，否则刚升上去就又按低重要度算衰减
      if (wasLong === false) m.importance = Math.max(m.importance || 0.5, 0.65)
      // 捞回来＝重新开始计龄：不刷锚点的话，它是按 createdAt 算的，tidy 下一次又立刻沉回去
      if (m.status === 'active') m.lastHitAt = new Date().toISOString()
    } else {
      m.consolidatedAt = null
      m.hits = 0
      m.lastHitAt = new Date().toISOString()   // 放回短期记忆＝重新起算新鲜度
    }
  }
  m.updatedAt = new Date().toISOString()
  return { ok: true, item: shape(m) }
}


