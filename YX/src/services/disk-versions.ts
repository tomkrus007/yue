/**
 * 云盘历史版本扩展接口（panServerUri，/pan/v1）。
 *
 * 现有列表/下载/还原仍在 `disk-pan.ts`；本文件只补官方 5.2.97 新文档模块
 * `link-module-document` 里的版本扩展接口（避免与并行任务同时修改 disk-pan.ts）：
 *   预览       GET  /v1/file/version/{versionId}/preview?fileId=
 *   删除单版本 POST /v1/file/version/{versionId}/delete       JSON { versionId, fileId }
 *   写版本备注 POST /v1/file/version/update/remark            JSON { versionId, remark }
 *   读保留数量 GET  /v1/file/version/number?fileId=
 *   改保留数量 POST /v1/file/version/update/number            JSON { fileId, versionNum }
 *   版本设置   GET  /v1/files/settings
 *
 * 说明：
 * - 所有请求只认 query `access_token`，响应统一 `{ code, message, data, total }`，
 *   `code === 200` 视为成功；401 时刷新 token 后重试一次。
 * - 以上路径/请求体来自原版 bundle 的 API 映射（静态证据），字段做了容错，
 *   尚未用生产账号逐一联调；若真实响应字段不同，集中在这里调整即可。
 * - 不重复实现 list/download/restore，文件末尾转出 disk-pan.ts 的现有实现。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'

/** 保留版本数允许范围：原版 `VersionModal` 校验提示为「数量限制为1-999」 */
export const VERSION_NUMBER_MIN = 1
export const VERSION_NUMBER_MAX = 999
/** 版本备注最大长度：原版编辑备注输入框 maxlength=20 */
export const VERSION_REMARK_MAX_LENGTH = 20

/** `GET /v1/files/settings` 里与历史版本相关的设置 */
export interface PanFileVersionSettings {
  /**
   * 是否允许用户修改保留版本数（原版字段 `allowUserSetVersionLimit`）。
   * 字段缺失时按 true 容错（待联调）：真正无权限时由保存接口返回权限错误并映射成中文提示。
   */
  allowUserSetVersionLimit: boolean
}

interface PanEnvelope {
  code?: number | string
  message?: string
  msg?: string
  error?: string
  err?: string
  data?: unknown
  total?: number | string
}

function base(): string {
  const b = String(getServerPaths().panServerUri || '').replace(/\/+$/, '')
  if (!b) throw new Error('缺少 panServerUri')
  return b
}

function withToken(path: string, token: string): string {
  const sep = path.includes('?') ? '&' : '?'
  return base() + path + sep + 'access_token=' + encodeURIComponent(token)
}

/** 错误文案脱敏：plugin-http 的网络错误会带完整请求地址（含 access_token） */
function sanitize(text: string): string {
  return String(text || '')
    .replace(/https?:\/\/[^\s)]+/g, '[请求地址]')
    .trim()
}

const PAN_CODE_MESSAGES: Record<number, string> = {
  400: '请求参数有误',
  401: '登录已过期，请重新登录',
  403: '没有执行该操作的权限',
  404: '资源不存在或已被删除',
  430004: '请求参数不完整或格式有误',
  430601: '该文件类型不支持在线预览',
  45111001: '没有执行该操作的权限',
  500: '云盘服务异常，请稍后重试',
  502: '云盘服务暂时不可用，请稍后重试',
  503: '云盘服务暂时不可用，请稍后重试',
}

/** 把服务端业务 code / HTTP 状态 / 英文错误统一映射成可读中文 */
function mapPanError(
  code: unknown,
  message: unknown,
  httpStatus: number,
  fallback: string,
): string {
  const raw = sanitize(String(message ?? ''))
  const numericCode = Number(code)
  // 服务端已经返回中文原因时优先保留原文（可能包含具体权限/参数信息）
  if (raw && /[\u4e00-\u9fff]/.test(raw)) return raw
  if (Number.isFinite(numericCode) && PAN_CODE_MESSAGES[numericCode]) {
    return PAN_CODE_MESSAGES[numericCode]
  }
  if (raw) {
    if (/permission|forbidden|not allowed|denied|unauthori[sz]ed/i.test(raw)) {
      return '没有执行该操作的权限'
    }
    if (/not found|not exist|no such|deleted/i.test(raw)) {
      return '资源不存在或已被删除'
    }
    if (/token|login|expired/i.test(raw)) return '登录已过期，请重新登录'
    if (/network|timeout|timed out|failed to fetch|error sending request|connection/i.test(raw)) {
      return '网络请求失败，请检查网络或稍后重试'
    }
  }
  if (httpStatus === 401) return '登录已过期，请重新登录'
  if (httpStatus === 403) return '没有执行该操作的权限'
  if (httpStatus === 404) return '资源不存在或已被删除'
  if (httpStatus >= 500) return '云盘服务暂时不可用，请稍后重试'
  return raw || fallback
}

async function requestPan<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const doFetch = async (token: string): Promise<Response> => {
    try {
      return await fetch(withToken(path, token), {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(mapPanError(0, message, 0, '云盘请求失败'))
    }
  }

  let resp = await doFetch(authService.getAccessToken())
  if (resp.status === 401) {
    const fresh = await authService.refreshToken()
    if (!fresh) throw new Error('登录已过期，请重新登录')
    resp = await doFetch(fresh)
  }

  const text = await resp.text()
  let json: PanEnvelope | null = null
  try {
    json = text ? (JSON.parse(text) as PanEnvelope) : null
  } catch {
    json = null
  }
  const code =
    json && json.code !== undefined && json.code !== null ? Number(json.code) : undefined
  if (!resp.ok || !json || code !== 200) {
    const rawMessage = json
      ? json.message || json.msg || json.error || json.err
      : ''
    throw new Error(
      mapPanError(
        code,
        rawMessage || (json ? '' : text.slice(0, 120)),
        resp.status,
        `云盘请求失败（HTTP ${resp.status}）`,
      ),
    )
  }
  return json.data as T
}

/** 历史版本预览地址（原版 `data` 直接是打开地址字符串，这里兼容常见对象字段） */
export async function versionPreviewUrl(
  fileId: string,
  versionId: string,
): Promise<string> {
  const q = new URLSearchParams({ fileId })
  const data = await requestPan<unknown>(
    'GET',
    `/v1/file/version/${encodeURIComponent(versionId)}/preview?${q.toString()}`,
  )
  const record =
    data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  const url =
    typeof data === 'string'
      ? data
      : String(
          record?.previewUrl || record?.url || record?.href || record?.downloadSign || '',
        )
  if (!url) throw new Error('服务端未返回历史版本预览地址')
  return url
}

/** 删除单个历史版本（按 versionId 定位；当前版本不要传） */
export async function deleteFileVersion(
  fileId: string,
  versionId: string,
): Promise<void> {
  await requestPan<unknown>(
    'POST',
    `/v1/file/version/${encodeURIComponent(versionId)}/delete`,
    { versionId, fileId },
  )
}

/** 写版本备注（传空字符串可清空备注） */
export async function setVersionRemark(
  versionId: string,
  remark: string,
): Promise<void> {
  await requestPan<unknown>('POST', '/v1/file/version/update/remark', {
    versionId,
    remark: String(remark ?? ''),
  })
}

/** 读取文件保留版本数（原版 `data` 为数字；兼容 { versionNum/versionNumber/number/count }） */
export async function getVersionNumber(fileId: string): Promise<number> {
  const q = new URLSearchParams({ fileId })
  const data = await requestPan<unknown>(
    'GET',
    `/v1/file/version/number?${q.toString()}`,
  )
  let value: unknown = data
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>
    value = rec.versionNum ?? rec.versionNumber ?? rec.number ?? rec.num ?? rec.count
  }
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error('服务端未返回保留版本数')
  return Math.floor(n)
}

/** 修改文件保留版本数（范围 1-999，与原版前端校验一致） */
export async function setVersionNumber(
  fileId: string,
  versionNum: number,
): Promise<void> {
  const n = Number(versionNum)
  if (!Number.isInteger(n) || n < VERSION_NUMBER_MIN || n > VERSION_NUMBER_MAX) {
    throw new Error(
      `保留版本数需为 ${VERSION_NUMBER_MIN}-${VERSION_NUMBER_MAX} 的整数`,
    )
  }
  await requestPan<unknown>('POST', '/v1/file/version/update/number', {
    fileId,
    versionNum: n,
  })
}

/** 读取文件版本设置（原版 `GET /v1/files/settings`） */
export async function getFileVersionSettings(): Promise<PanFileVersionSettings> {
  const data = await requestPan<unknown>('GET', '/v1/files/settings')
  const rec =
    data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  // 原版字段 allowUserSetVersionLimit；兼容 allowSetVersion 别名；缺失时默认允许
  const raw = rec?.allowUserSetVersionLimit ?? rec?.allowSetVersion
  const allow = !(raw === false || raw === 0 || raw === 'false' || raw === '0')
  return { allowUserSetVersionLimit: allow }
}

// 现有列表/下载/还原仍由 disk-pan.ts 实现，这里转出便于调用方统一引用
export {
  listFileVersions,
  restoreFileVersion,
  versionDownloadUrl,
  type PanFileVersion,
  type PanFileVersionList,
} from './disk-pan'
