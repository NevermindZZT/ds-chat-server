const COMPUTED_ID = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const PLACEHOLDER = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g
const INPUT_TYPES = new Set(['input', 'select', 'slider', 'textarea'])
const NON_TEMPLATE_KEYS = new Set([
  'html',
  'code',
  'option',
  'src',
  'href',
  'poster',
  'action',
  'expr',
  'id',
  'type',
])

const collectInputIds = (value, ids) => {
  if (Array.isArray(value)) {
    value.forEach((item) => collectInputIds(item, ids))
    return
  }
  if (value === null || typeof value !== 'object') {
    return
  }
  if (
    INPUT_TYPES.has(value.type) &&
    typeof value.id === 'string' &&
    COMPUTED_ID.test(value.id) &&
    !(value.type === 'input' && value.inputType === 'password')
  ) {
    ids.add(value.id)
  }
  Object.values(value).forEach((child) => collectInputIds(child, ids))
}

const collectReferencedInputs = (value, inputIds, computedIds, referenced, key) => {
  if (typeof value === 'string') {
    if (NON_TEMPLATE_KEYS.has(key)) {
      return
    }
    for (const match of value.matchAll(PLACEHOLDER)) {
      const id = match[1]
      if (!computedIds.has(id) && inputIds.has(id)) {
        referenced.add(id)
      }
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectReferencedInputs(item, inputIds, computedIds, referenced, key))
    return
  }
  if (value === null || typeof value !== 'object') {
    return
  }
  const keys = Object.keys(value)
  if (keys.length === 1 && keys[0] === '$computed') {
    const id = value.$computed
    if (typeof id === 'string' && !computedIds.has(id) && inputIds.has(id)) {
      referenced.add(id)
    }
    return
  }
  for (const [childKey, child] of Object.entries(value)) {
    collectReferencedInputs(child, inputIds, computedIds, referenced, childKey)
  }
}

const rewriteReferences = (value, aliases, key) => {
  if (typeof value === 'string') {
    if (NON_TEMPLATE_KEYS.has(key)) {
      return value
    }
    return value.replace(PLACEHOLDER, (match, id) => {
      const alias = aliases.get(id)
      return alias === undefined ? match : `{{${alias}}}`
    })
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteReferences(item, aliases, key))
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  const keys = Object.keys(value)
  if (keys.length === 1 && keys[0] === '$computed') {
    const id = value.$computed
    const alias = typeof id === 'string' ? aliases.get(id) : undefined
    return alias === undefined ? { ...value } : { $computed: alias }
  }
  return Object.fromEntries(
    Object.entries(value).map(([childKey, child]) => [
      childKey,
      rewriteReferences(child, aliases, childKey),
    ])
  )
}

const uniqueAlias = (id, used) => {
  const base = `__in_${id}`.slice(0, 64)
  let alias = base
  let index = 2
  while (used.has(alias)) {
    const suffix = `_${index}`
    alias = `${base.slice(0, 64 - suffix.length)}${suffix}`
    index += 1
  }
  used.add(alias)
  return alias
}

/**
 * 为 {{inputId}} / {"$computed":"inputId"} 形式的输入控件引用补充只读 computed 别名。
 * GenUI 的占位符只解析根级 computed 字段，模型偶尔会直接引用滑块等控件 id，
 * 导致整个围栏校验失败回退为代码块。没有可修复引用时返回 null。
 */
export const repairGenuiInputReferences = (raw) => {
  if (typeof raw !== 'string' || (!raw.includes('{{') && !raw.includes('$computed'))) {
    return null
  }
  let root
  try {
    root = JSON.parse(raw)
  } catch {
    return null
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root) || !Array.isArray(root.items)) {
    return null
  }
  if (root.computed !== undefined && !Array.isArray(root.computed)) {
    return null
  }
  const inputIds = new Set()
  collectInputIds(root, inputIds)
  if (inputIds.size === 0) {
    return null
  }
  const computed = Array.isArray(root.computed) ? root.computed : []
  const computedIds = new Set(
    computed
      .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
      .map((entry) => entry.id)
  )
  const referenced = new Set()
  collectReferencedInputs(root, inputIds, computedIds, referenced, undefined)
  if (referenced.size === 0 || computed.length + referenced.size > 50) {
    return null
  }
  const used = new Set([...computedIds, ...inputIds])
  const aliases = new Map()
  const added = []
  for (const id of [...referenced].sort()) {
    const alias = uniqueAlias(id, used)
    aliases.set(id, alias)
    added.push({ id: alias, expr: id })
  }
  const repaired = rewriteReferences(root, aliases, undefined)
  repaired.computed = [...computed, ...added]
  return JSON.stringify(repaired)
}
