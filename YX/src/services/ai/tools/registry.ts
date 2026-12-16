/** AI 工具注册表与模型参数的基础 JSON Schema 校验。 */
import type { AiToolSchema, ToolDefinition, ToolRegistry } from '../types'
import { registerContactTools } from './contacts'
import { registerImTools } from './im'
import { registerMailTools } from './mail'
import { registerCalendarTools } from './calendar'
import { registerDiskTools } from './disk'

export function createToolRegistry(): ToolRegistry {
  const map = new Map<string, ToolDefinition>()
  return {
    register(def: ToolDefinition) {
      // 后注册覆盖先注册，便于按账号或运行环境替换某个业务适配器。
      map.set(def.name, def)
    },
    get(name: string) {
      return map.get(name)
    },
    list() {
      return [...map.values()]
    },
    schemas(): AiToolSchema[] {
      return [...map.values()].map(def => ({
        type: 'function',
        function: {
          name: def.name,
          description: def.description,
          parameters: def.parameters,
        },
      }))
    },
  }
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return true
  }
}

function validateValue(value: unknown, schema: Record<string, unknown>, path: string): string[] {
  const errors: string[] = []
  const declaredType = schema.type
  const types = Array.isArray(declaredType)
    ? declaredType.filter((item): item is string => typeof item === 'string')
    : typeof declaredType === 'string'
      ? [declaredType]
      : []
  if (types.length && !types.some(type => matchesType(value, type))) {
    return [`${path} 类型应为 ${types.join(' 或 ')}`]
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path} 不在允许取值范围内`)
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path} 长度不能小于 ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path} 长度不能大于 ${schema.maxLength}`)
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path} 不能小于 ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path} 不能大于 ${schema.maximum}`)
    }
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    const itemSchema = schema.items as Record<string, unknown>
    value.forEach((item, index) => {
      errors.push(...validateValue(item, itemSchema, `${path}[${index}]`))
    })
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    errors.push(...validateObject(value as Record<string, unknown>, schema, path))
  }
  return errors
}

function validateObject(
  args: Record<string, unknown>,
  schema: Record<string, unknown>,
  path = '参数',
): string[] {
  const errors: string[] = []
  const properties =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {}
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : []
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) errors.push(`${path}.${key} 为必填项`)
  }
  for (const [key, value] of Object.entries(args)) {
    const propertySchema = properties[key]
    if (propertySchema) errors.push(...validateValue(value, propertySchema, `${path}.${key}`))
  }
  return errors
}

/** 返回可回填给模型的错误列表；空数组表示通过。 */
export function validateToolArguments(
  def: ToolDefinition,
  args: Record<string, unknown>,
): string[] {
  return validateObject(args, def.parameters)
}

export function createDefaultToolRegistry(): ToolRegistry {
  const registry = createToolRegistry()
  registerContactTools(registry)
  registerImTools(registry)
  registerMailTools(registry)
  registerCalendarTools(registry)
  registerDiskTools(registry)
  return registry
}
