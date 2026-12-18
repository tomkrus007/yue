/**
 * 服务端点配置 —— 逆向自 web/config.json
 * 登录时优先从配置中心拉取真实地址，失败时回落到这里的默认值。
 */

export interface AppConfig {
  /** 用户中心 */
  uamUrl: string
  /** WebOS */
  webosUrl: string
  /** Web 资源 */
  webUrl: string
  /** SSO 单点登录 */
  ssoUrl: string
  /** 应用商店 */
  storeUrl: string
  /** ★ IM WebSocket 地址 */
  embUrl: string
  /** 动态 */
  dynamicUrl: string
  /** 配置中心 */
  microServiceUrl: string
  /** 配置中心 Basic Auth（用户名:密码） */
  microServiceAuth: string
  /** ★ 网盘 Drive */
  diskDriveUrl: string
  /** ★ 网盘 OpenAPI */
  diskOpenApiUrl: string
  /** ★ 云盘搜索索引服务（pan-index） */
  panIndexServerUri: string
  /** ★ 用户中心 API（联系人/好友/群组），结尾无斜杠 */
  uamApiUrl: string
  /** IM HTTP API */
  embHttpUrl: string
  /** IM 历史查询 API */
  embQueryUrl: string
  /** 对象存储 */
  storeUrlBase: string
  /** 日程 */
  scheduleUrl: string
  /** 升级检查 */
  updateCheckUrl: string
  /** OAuth2 客户端 */
  clientId: string
  clientSecret: string
  /** 登录名后缀 */
  loginNameSuffix: string
  /** RSA 公钥（密码加密） */
  rsaPublicKey: string
  /** 网盘 appId */
  diskAppId: string
  /** IM 协议版本 */
  embProtocolVersion: number
  /** 客户端版本 */
  version: string
  /** callAjax 用的 version 头 */
  version2: string
  /** IM 心跳间隔（秒） */
  heartbeatInterval: number
}

export const DEFAULT_CONFIG: AppConfig = {
  uamUrl: 'https://yxgroupuam.bingolink.biz/uam/',
  webosUrl: 'https://www.bingolink.biz/webos/',
  webUrl: 'https://yxgroup.bingolink.biz/web/',
  ssoUrl: 'https://www.bingolink.biz/sso',
  storeUrl: 'https://yxgroupstore.bingolink.biz/store',
  /** IM WebSocket（配置中心下发，真实值；config.json 里的 ws://msg... 只是兜底） */
  embUrl: 'wss://yxgroupembwss.bingolink.biz',
  dynamicUrl: 'https://yxgroup.bingolink.biz/blogapi/',
  /** 配置中心（登录前后都可拉取，可覆盖以下端点） */
  microServiceUrl:
    'https://config.bingolink.biz/config/server/configs/yuexiu',
  microServiceAuth: 'lconfig:config$$2018Link',
  /** ★ 网盘 Drive */
  diskDriveUrl: 'https://pan.bingolink.biz/drive',
  /** ★ 网盘 OpenAPI */
  diskOpenApiUrl: 'https://streamapi.bingolink.biz/openapi',
  /** ★ 云盘搜索索引服务（pan-index） */
  panIndexServerUri: 'https://pan.bingolink.biz/pan-index',
  /** ★ 用户中心 API——联系人/好友/群组 */
  uamApiUrl: 'https://yxgroup.bingolink.biz/uamapi',
  /** IM HTTP（消息历史等） */
  embHttpUrl: 'https://yxgroupemb.bingolink.biz',
  /** IM 历史查询（实测：embquery 域名） */
  embQueryUrl: 'https://embquery.bingolink.biz/embquery',
  /** 对象存储（聊天附件） */
  storeUrlBase: 'https://yxgroupstore.bingolink.biz/store/',
  scheduleUrl: 'https://www.bingolink.biz/linkweb/todo.html',
  updateCheckUrl: 'https://vrmapi.bingolink.biz/vrm/yuexiunew/check',
  clientId: 'link_desktop',
  clientSecret: 'bGlua19jbGllbnRfc2VjcmV1',
  loginNameSuffix: '@yuexiu',
  rsaPublicKey:
    'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCDqDV9+DSIDSHT8J4pUYzuDpgk2Sn5bGDi/N0I1Ctmn9x38L5VVBJWj8FP9ZK6vvCqrbkcH3pGl7TiVcBbxdbkNKSoYSh8ViWpxCIm0Xc+c4AYNsnKbIgjFT83Xjkh4Oa2uQgiqiLI8BRXHABqyIzO+XD+OJjmZnV4SZ4CANlEAwIDAQAB',
  diskAppId: 'BingoCloudDisk',
  embProtocolVersion: 2.8,
  version: '5.2.97',
  version2: '5.2.4',
  heartbeatInterval: 25,
}

/**
 * 配置中心下发的服务地址表（只列用到的）。
 * 键名与官方 localStorage 一致，便于和抓包结果对照。
 */
export interface ServerPaths {
  /** 仅用于覆盖 ssoUrl */
  ssoUri?: string
  /** 腾讯会议（TMSDK）账号配置服务，形如 https://host/，拼接 v1/tencent/meeting/config */
  rtcUri?: string
  embWebSocketUri?: string
  embHttpUri?: string
  embQueryUri?: string
  uamApiUri?: string
  storeUri?: string
  /** 云盘文档服务（panServerUri），列目录/写操作/分享等 /pan/v1 */
  panServerUri?: string
  /** 在线文档打开（panDocUri），/v1/doc/open */
  panDocUri?: string
  /** 云盘搜索索引（panIndexServerUri），/v2/search */
  panIndexServerUri?: string
  /** 原版新文档模块同步服务（panSyncServerUri），MVP 单向下行同步暂不直连该服务 */
  panSyncServerUri?: string
  /** 云盘操作日志/最近使用（panLogsServerUri） */
  panLogsServerUri?: string
  /** 文件隔离区（panSecurityUri） */
  panSecurityUri?: string
  /** 知识库/知识化扩展服务（ragExtendUri） */
  ragExtendUri?: string
  /** 视频转码/预览服务（panConvertUri） */
  panConvertUri?: string
  /** 团队任务/正式团队群（taskUri），/v1/group/formal/page */
  taskUri?: string
  appApiUri?: string
  serviceNoUri?: string
  toDoUri?: string
  [key: string]: unknown
}

export const SERVER_PATHS_KEY = 'serverPaths'

/** 读取运行时服务地址：配置中心结果 > 手工 localStorage 覆盖 > 内置默认。 */
export function getServerPaths(): Required<
  Pick<
    ServerPaths,
    | 'ssoUri'
    | 'embWebSocketUri'
    | 'embHttpUri'
    | 'embQueryUri'
    | 'uamApiUri'
    | 'storeUri'
    | 'panIndexServerUri'
  >
> &
  ServerPaths {
  let saved: ServerPaths = {}
  try {
    saved = JSON.parse(localStorage.getItem(SERVER_PATHS_KEY) || '{}') || {}
  } catch {
    saved = {}
  }
  const panServerUri = String(saved.panServerUri || '').replace(/\/+$/, '')
  const derivedPanIndex = /\/pan\/?$/.test(panServerUri)
    ? panServerUri.replace(/\/pan\/?$/, '/pan-index')
    : ''
  return {
    ...saved,
    ssoUri:
      localStorage.getItem('ssoUrl') ||
      saved.ssoUri ||
      DEFAULT_CONFIG.ssoUrl,
    embWebSocketUri: saved.embWebSocketUri || DEFAULT_CONFIG.embUrl,
    embHttpUri: saved.embHttpUri || DEFAULT_CONFIG.embHttpUrl,
    embQueryUri: saved.embQueryUri || DEFAULT_CONFIG.embQueryUrl,
    uamApiUri: saved.uamApiUri || DEFAULT_CONFIG.uamApiUrl,
    storeUri: saved.storeUri || DEFAULT_CONFIG.storeUrlBase,
    panIndexServerUri:
      saved.panIndexServerUri ||
      derivedPanIndex ||
      DEFAULT_CONFIG.panIndexServerUri,
    toDoUri: saved.toDoUri || 'https://gw.yuexiu.com/todosrvapi',
  }
}

export function saveServerPaths(paths: ServerPaths): void {
  localStorage.setItem(SERVER_PATHS_KEY, JSON.stringify(paths || {}))
}

/** localStorage 键 */
export const STORAGE_KEYS = {
  accessToken: 'AccessToken',
  authAccessToken: 'auth_accessToken',
  refreshToken: 'refresh_token',
  currentUserId: 'CurrentUserId',
  currentUserName: 'CurrentUserName',
  deviceId: 'DeviceId',
  loginId: 'LoginId',
  expiresAt: 'expires_at',
  imSessions: 'yl.im.sessions',
  imHiddenSessions: 'yl.im.hiddenSessions',
  imSessionBoosts: 'yl.im.sessionBoosts',
  imMessages: 'yl.im.messages',
  imUnread: 'yl.im.unread',
  imUnreadAt: 'yl.im.unreadAt',
  imUnreadIds: 'yl.im.unreadIds',
  imFolded: 'yl.im.folded',
  imPinned: 'yl.im.pinned',
  imMuted: 'yl.im.muted',
  imGroupMeta: 'yl.im.groupMeta',
  imLeftGroups: 'yl.im.leftGroups',
  imTab: 'yl.im.tab',
  savedCreds: 'yl.creds',
} as const
