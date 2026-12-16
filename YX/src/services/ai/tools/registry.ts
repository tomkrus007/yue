/**
 * AI 工具注册表（契约桩，T2 实现）。
 */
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

export function createDefaultToolRegistry(): ToolRegistry {
  const registry = createToolRegistry()
  registerContactTools(registry)
  registerImTools(registry)
  registerMailTools(registry)
  registerCalendarTools(registry)
  registerDiskTools(registry)
  return registry
}
