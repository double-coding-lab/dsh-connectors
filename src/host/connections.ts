import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { fileURLToPath } from 'node:url'

import type { CardAuth, ConnectorCard, ConnectionView, CustomConfigView, HostFeatures, ToolInfo } from '../shared/types.js'
import { BUILTIN_CATEGORIES, MAX_EXAMPLES, resolveCategory, validateCategory } from '../shared/categories.js'
import { CUSTOM_SECRET_PLACEHOLDER } from '../shared/customConfig.js'
import { ROUTE_PREFIX } from '../shared/types.js'
import { ConnectError } from './errors.js'
import { resolveInstanceUrl } from './instanceUrl.js'
import { assertPrivateUrlsAllowed, parseMcpServers } from './mcpServers.js'
import { openExternal } from './openExternal.js'

import {
  buildAuthorizeUrl,
  createPkce,
  createState,
  exchangeCode,
  fetchOAuthMetadata,
  refreshAccessToken,
  registerOAuthClient,
  type OAuthClient,
  type OAuthMetadata,
} from './oauth.js'
import { defineConnectorDomain, type ConnectionRecord, type CustomConnectorRecord } from './store.js'
import type { CustomTranslations } from '../shared/types.js'

const SSE_BRIDGE_PATH = fileURLToPath(new URL('./sse-bridge.js', import.meta.url))

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const ENTRY_PREFIX = 'dsh-connectors'
const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000
const OAUTH_FLOW_TTL_MS = 2 * 60 * 1000
const OAUTH_REFRESH_SKEW_MS = 60 * 1000
const OAUTH_METADATA_TTL_MS = 10 * 60 * 1000
const MANAGER_OAUTH_URL_WAIT_MS = 15_000
// GitLab.com 的 initialize + tools/list 实测可达 15s，5s 会让正常连接误判失败
const TOOL_WAIT_TIMEOUT_MS = 30_000
// stdio 首次由 npx 拉包实测要 80s 以上才完成 initialize，按 HTTP 的 30s 会误判
const STDIO_TOOL_WAIT_TIMEOUT_MS = 120_000

function toolWaitTimeout(transport: string): number {
  return transport === 'stdio' ? STDIO_TOOL_WAIT_TIMEOUT_MS : TOOL_WAIT_TIMEOUT_MS
}

function toolWaitMessage(transport: string, timeoutMs: number, lead: string): string {
  const seconds = timeoutMs / 1000
  if (transport === 'stdio') {
    return `${lead}${seconds} 秒内没有发现工具：启动命令没有就绪。请先在终端运行该命令确认能启动，首次用 npx 运行还需要先下载依赖`
  }
  return `${lead}${seconds} 秒内没有发现工具，请检查服务地址或凭据`
}

interface OAuthPending {
  connectorId: string
  verifier: string
  redirectUri: string
  client: OAuthClient
  metadata: OAuthMetadata
  tokenMethod: 'POST' | 'GET'
  serverUrl: string
  createdAt: number
}

interface OAuthFlow {
  connectorId: string
  status: 'pending' | 'done' | 'error'
  message?: string
  createdAt: number
}

interface LoaderFace {
  resolve: (id: string) => { options?: { config?: Record<string, unknown> } } | undefined
  create: (options: { id: string; name: string; config: Record<string, unknown>; disabled?: boolean }) => Promise<unknown>
  update: (id: string, options: { config?: Record<string, unknown>; disabled?: boolean }) => Promise<unknown>
  remove: (id: string) => Promise<unknown>
}

interface McpManagerStatus {
  state: string
  lastError?: string
}

interface McpOAuthAttempt {
  id: string
  phase: 'starting' | 'waiting-browser' | 'exchanging' | 'committing' | 'authorized' | 'cancelled' | 'failed'
  authorizationUrl?: string
  lastError?: string
}

interface McpManagerView {
  name: string
  status: McpManagerStatus
  authorization?: McpOAuthAttempt
}

// startAuthorization 等方法是 DSH 0.2.3 才有的；旧宿主没有它们，继续用插件自己的 OAuth 流程
export interface McpManagerFace {
  register: (name: string, entry: Record<string, unknown>) => () => void
  list: () => McpManagerView[]
  startAuthorization?: (name: string) => Promise<McpOAuthAttempt>
  cancelAuthorization?: (name: string, id: string) => Promise<void>
  signOut?: (name: string) => Promise<void>
}

interface ManagedOAuthFlow {
  connectorId: string
  serverName: string
  createdAt: number
}

const OFFICIAL_CONNECTORS: Record<string, string> = {
  dingtalk: '钉钉',
  feishu: '飞书',
  linear: 'Linear',
  notion: 'Notion',
  'tencent-docs': '腾讯文档',
  'tencent-meeting': '腾讯会议',
  wecom: '企业微信',
}

interface ManagedRegistration {
  serverName: string
  fingerprint: string
  dispose: () => void
}

interface ToolsFace {
  schemas?: () => Array<{ name?: string; description?: string }>
  getAll?: () => Array<{ name?: string; description?: string }>
}

interface StorageDomainFace {
  open: (spec: ReturnType<typeof defineConnectorDomain>) => Promise<Domain<ReturnType<typeof defineConnectorDomain>>>
}

export interface ConnectionContext {
  loader?: LoaderFace
  tools?: ToolsFace
  storageDomain?: StorageDomainFace
}

function entryId(connectorId: string): string {
  return `${ENTRY_PREFIX}-${connectorId}`
}

function headersFor(record: ConnectionRecord): Record<string, string> {
  const headers = { ...(record.headers ?? {}) }
  if (record.oauth !== undefined) {
    headers.Authorization = `Bearer ${record.oauth.accessToken}`
  } else if (record.auth !== undefined) {
    headers[record.auth.header] = `${record.auth.prefix}${record.auth.token}`
  }
  return headers
}

function redactCustomUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.search === '' && url.hash === '') return value
    return `${url.origin}${url.pathname}?${CUSTOM_SECRET_PLACEHOLDER}`
  } catch {
    return value
  }
}

function restoreCustomUrl(value: string, previous: string | undefined): string {
  const marker = `?${CUSTOM_SECRET_PLACEHOLDER}`
  if (!value.endsWith(marker) || previous === undefined) return value
  try {
    const url = new URL(previous)
    return `${value.slice(0, -marker.length)}${url.search}${url.hash}`
  } catch {
    return value
  }
}

function redactValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(values).map(key => [key, CUSTOM_SECRET_PLACEHOLDER]))
}

function mergeSecretValues(
  next: Record<string, string> | undefined,
  previous: Record<string, string> | undefined,
  label: string,
): Record<string, string> | undefined {
  if (next === undefined) return undefined
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(next)) {
    if (value !== CUSTOM_SECRET_PLACEHOLDER) {
      merged[key] = value
      continue
    }
    const stored = previous?.[key]
    if (stored === undefined) {
      throw new ConnectError(
        'invalid_custom_config',
        `${label}.${key} 是占位值，但没有已保存的值，请填写新值`,
      )
    }
    merged[key] = stored
  }
  return merged
}

function sameStringArray(left: string[] | undefined, right: string[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function sameStringMap(
  left: Record<string, string> | undefined,
  right: Record<string, string> | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
}

function validateCustomTranslations(input: CustomTranslations | undefined): CustomTranslations | undefined {
  if (input === undefined) return undefined
  const out: CustomTranslations = {}
  for (const [locale, raw] of Object.entries(input)) {
    if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(locale)) {
      throw new ConnectError('invalid_translation', `语言代码 "${locale}" 不合法`)
    }
    const description = raw.description?.trim()
    if (description !== undefined && Array.from(description).length > 120) {
      throw new ConnectError('invalid_description', `translations.${locale}.description 最多 120 字`)
    }
    const category = raw.category?.trim()
    if (category !== undefined && Array.from(category).length > 64) {
      throw new ConnectError('invalid_category', `translations.${locale}.category 最多 64 字`)
    }
    const examples = raw.examples?.map(item => item.trim()).filter(item => item !== '')
    if (examples !== undefined && examples.length > MAX_EXAMPLES) {
      throw new ConnectError('invalid_examples', `translations.${locale}.examples 最多 ${MAX_EXAMPLES} 条`)
    }
    if (description !== undefined || category !== undefined || (examples !== undefined && examples.length > 0)) {
      out[locale] = {
        ...(description === undefined ? {} : { description }),
        ...(category === undefined ? {} : { category }),
        ...(examples === undefined || examples.length === 0 ? {} : { examples }),
      }
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

function mergeCustomTranslations(
  base: CustomTranslations | undefined,
  override: CustomTranslations | undefined,
): CustomTranslations | undefined {
  if (base === undefined) return override
  if (override === undefined) return base
  const out: CustomTranslations = { ...base }
  for (const [locale, value] of Object.entries(override)) {
    out[locale] = { ...(base[locale] ?? {}), ...value }
  }
  return out
}

function sameConnectionConfig(
  left: CustomConnectorRecord,
  right: CustomConnectorRecord,
): boolean {
  return left.url === right.url
    && left.command === right.command
    && left.cwd === right.cwd
    && sameStringArray(left.args, right.args)
    && sameStringMap(left.env, right.env)
    && sameStringMap(left.headers, right.headers)
}

function entryConfig(record: ConnectionRecord, failOnStartupError: boolean): Record<string, unknown> {
  if (record.transport === 'sse') {
    if (record.url === undefined) throw new ConnectError('invalid_connector', 'SSE 连接缺少地址')
    return {
      transport: 'stdio',
      serverName: record.serverName,
      command: process.execPath,
      args: [SSE_BRIDGE_PATH],
      env: {
        DSH_SSE_URL: record.url,
        DSH_SSE_HEADERS: JSON.stringify(headersFor(record)),
        ELECTRON_RUN_AS_NODE: '1',
      },
      failOnStartupError,
    }
  }
  if (record.transport === 'stdio') {
    if (record.command === undefined) throw new ConnectError('invalid_connector', 'stdio 连接缺少启动命令')
    return {
      transport: 'stdio',
      serverName: record.serverName,
      command: record.command,
      args: record.args ?? [],
      ...(record.env === undefined ? {} : { env: record.env }),
      ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
      failOnStartupError,
    }
  }
  if (record.url === undefined) throw new ConnectError('invalid_connector', 'HTTP 连接缺少地址')
  return {
    transport: 'streamable-http',
    serverName: record.serverName,
    url: record.url,
    headers: headersFor(record),
    failOnStartupError,
  }
}

// mcpManager 会把 ${…} 当作凭据模板解析；带这种字面量的条目继续走 loader，保持原样传给服务
function hasTemplateMarker(config: Record<string, unknown>): boolean {
  const strings: unknown[] = [
    config.command,
    config.cwd,
    config.url,
    ...(Array.isArray(config.args) ? config.args : []),
    ...Object.values((config.env ?? {}) as Record<string, unknown>),
    ...Object.values((config.headers ?? {}) as Record<string, unknown>),
  ]
  return strings.some(value => typeof value === 'string' && value.includes('${'))
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function secretValues(record: ConnectionRecord): string[] {
  const values = [
    ...(record.auth === undefined ? [] : [record.auth.token]),
    ...(record.oauth === undefined
      ? []
      : [
          record.oauth.accessToken,
          ...(record.oauth.refreshToken === undefined ? [] : [record.oauth.refreshToken]),
          ...(record.oauth.clientSecret === undefined ? [] : [record.oauth.clientSecret]),
        ]),
    ...Object.values(record.headers ?? {}),
    ...Object.values(record.env ?? {}),
  ]
  return values.filter(value => value.length >= 4).sort((left, right) => right.length - left.length)
}

function describeError(error: unknown, record?: ConnectionRecord): string {
  let message = error instanceof Error ? error.message : String(error)
  if (record !== undefined) {
    for (const secret of secretValues(record)) message = message.split(secret).join('***')
  }
  return message.length > 600 ? `${message.slice(0, 600)}…` : message
}

function parseRedirectUri(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ConnectError('invalid_request', 'OAuth 回调地址不合法')
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.pathname !== `${ROUTE_PREFIX}/api/oauth/callback`
    || url.search !== ''
    || url.hash !== ''
  ) {
    throw new ConnectError('invalid_request', 'OAuth 回调地址不合法')
  }
  const host = url.hostname
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
    throw new ConnectError('invalid_request', 'OAuth 回调地址必须是本机地址')
  }
  return url.toString()
}

export class ConnectionService {
  private readonly domainPromise: Promise<Domain<ReturnType<typeof defineConnectorDomain>>>
  private readonly oauthPending = new Map<string, OAuthPending>()
  private readonly oauthFlows = new Map<string, OAuthFlow>()
  private readonly oauthClients = new Map<string, OAuthClient>()
  private readonly oauthMetadata = new Map<string, { metadata: OAuthMetadata; at: number }>()
  private readonly managerFlows = new Map<string, ManagedOAuthFlow>()
  private disposing = false
  private manager: McpManagerFace | undefined
  private readonly registrations = new Map<string, ManagedRegistration>()
  private restoreTail: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: ConnectionContext,
    private readonly catalog: () => ConnectorCard[],
  ) {
    if (ctx.loader === undefined) throw new Error('loader service is unavailable')
    if (ctx.storageDomain === undefined) throw new Error('storageDomain service is unavailable')
    this.domainPromise = ctx.storageDomain.open(defineConnectorDomain())
  }

  private async table() {
    const domain = await this.domainPromise
    return domain.table('connections')
  }

  private async customTable() {
    const domain = await this.domainPromise
    return domain.table('custom_connectors')
  }

  async dispose(): Promise<void> {
    this.disposing = true
    const domain = await this.domainPromise
    await domain.close()
  }

  async list(): Promise<ConnectionView[]> {
    const table = await this.table()
    return [...table.entries()].map(([, record]) => this.view(record))
  }

  async listCards(): Promise<ConnectorCard[]> {
    const customTable = await this.customTable()
    const custom = [...customTable.entries()]
      .sort(([, left], [, right]) => left.createdAt - right.createdAt)
      .map(([, record]) => this.customCard(record))

    // 全部 Tab 按分类块连续排列：分类顺序沿用 Tab 顺序，组内保持 provider order，自定义接在同分类内置之后
    const buckets = new Map<string, ConnectorCard[]>()
    const labels: string[] = []
    for (const card of [...this.catalog(), ...custom]) {
      const bucket = buckets.get(card.category)
      if (bucket === undefined) {
        buckets.set(card.category, [card])
        labels.push(card.category)
      } else {
        bucket.push(card)
      }
    }
    const rank = new Map<string, number>(BUILTIN_CATEGORIES.map((category, index) => [category, index]))
    const fallback = BUILTIN_CATEGORIES.length
    labels.sort((left, right) => {
      const leftRank = rank.get(left) ?? fallback
      const rightRank = rank.get(right) ?? fallback
      return leftRank - rightRank || left.localeCompare(right, 'zh-CN')
    })
    return labels.flatMap(label => buckets.get(label) ?? [])
  }

  // 宿主没有 mcpManager（0.2.2-rc.1 及更早）时等不到 attachManager，超时后用 loader 恢复
  async start(graceMs = 5000): Promise<void> {
    const deadline = Date.now() + graceMs
    while (this.manager === undefined && !this.disposing && Date.now() < deadline) await sleep(100)
    if (this.manager !== undefined || this.disposing) return
    await this.restore()
  }

  async attachManager(manager: McpManagerFace): Promise<void> {
    this.manager = manager
    this.registrations.clear()
    await this.restore()
  }

  detachManager(): void {
    this.manager = undefined
    this.registrations.clear()
  }

  // loader 恢复与管理器恢复可能前后脚发生，串行执行避免同一连接两边各建一份
  restore(): Promise<void> {
    const run = this.restoreTail.then(() => this.restoreOnce())
    this.restoreTail = run.catch(() => undefined)
    return run
  }

  private async restoreOnce(): Promise<void> {
    const table = await this.table()
    for (const [, record] of table.entries()) {
      if (!record.enabled || this.disposing) continue
      const card = this.cardFor(record.connectorId)
      if (card?.instance !== undefined && record.url === undefined) continue
      if (
        this.needsAuth(card)
        && record.auth === undefined
        && record.oauth === undefined
        && !this.usesManagerOAuth(record)
      ) continue
      try {
        const fresh = await this.ensureFreshOAuth(record)
        if (fresh !== record) await table.put(fresh.key, fresh)
        await this.provision(fresh, false)
      } catch (error) {
        await this.rememberError(record.key, describeError(error, record))
      }
    }
  }

  async connect(connectorId: string, token?: string, instanceUrl?: string): Promise<ConnectionView> {
    const builtinCard = this.catalog().find(item => item.id === connectorId)
    const table = await this.table()
    const previous = table.get(connectorId)
    const now = Date.now()
    let record: ConnectionRecord

    if (builtinCard !== undefined && builtinCard.published) {
      if (builtinCard.instance !== undefined) {
        return this.connectInstance(builtinCard, token, instanceUrl)
      }
      if (builtinCard.auth.type === 'oauth2') return this.installOAuth(builtinCard)
      if (
        (builtinCard.auth.type === 'bearer' || builtinCard.auth.type === 'header')
        && (token === undefined || token.trim() === '')
      ) {
        return this.installToken(builtinCard)
      }
      const server = builtinCard.server
      record = {
        key: builtinCard.id,
        connectorId: builtinCard.id,
        name: builtinCard.name,
        serverName: server.serverName,
        transport: server.transport,
        url: server.url,
        command: server.command,
        args: server.args,
        auth: this.authFor(builtinCard, token),
        enabled: true,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      }
    } else {
      const custom = (await this.customTable()).get(connectorId)
      if (custom === undefined) throw new ConnectError('not_found', '连接器不存在或未发布')
      record = {
        key: custom.connectorId,
        connectorId: custom.connectorId,
        name: custom.name,
        serverName: custom.serverName,
        transport: custom.transport,
        url: custom.url,
        command: custom.command,
        args: custom.args,
        env: custom.env,
        cwd: custom.cwd,
        headers: custom.headers,
        enabled: true,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      }
    }

    try {
      await this.provision(record, true)
      // 管理器宿主统一按需加载，工具不进列表，注册后 connected 即成功；走 loader 的条目仍需等工具出现
      const onDemand = this.registrations.has(record.connectorId) && this.features().toolLoading
      if (!onDemand) {
        const timeoutMs = toolWaitTimeout(record.transport)
        const tools = await this.waitForTools(record.serverName, timeoutMs)
        if (tools.length === 0) {
          await this.removeEntry(record.connectorId)
          throw new ConnectError('connect_failed', toolWaitMessage(record.transport, timeoutMs, '连接已提交，但 '))
        }
      }
    } catch (error) {
      if (previous !== undefined) await this.rememberError(record.key, describeError(error, record))
      if (error instanceof ConnectError) throw error
      throw new ConnectError('connect_failed', describeError(error, record))
    }

    await table.put(record.key, record)
    return this.view(record)
  }

  private async connectInstance(card: ConnectorCard, token?: string, instanceUrl?: string): Promise<ConnectionView> {
    const table = await this.table()
    const previous = table.get(card.id)
    const now = Date.now()
    const raw = instanceUrl?.trim()
    let url = previous?.url
    if (raw !== undefined && raw !== '') url = resolveInstanceUrl(raw)

    const base: ConnectionRecord = {
      key: card.id,
      connectorId: card.id,
      name: card.name,
      serverName: card.server.serverName,
      transport: card.server.transport,
      enabled: true,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }

    if (url === undefined) {
      await this.removeEntry(card.id)
      await table.put(base.key, base)
      return this.view(base)
    }

    if (card.auth.type === 'oauth2') {
      await this.removeEntry(card.id)
      const record: ConnectionRecord = { ...base, url }
      await table.put(record.key, record)
      if (this.usesManagerOAuth(record)) await this.provision(record, false)
      return this.view(record)
    }

    if (
      (card.auth.type === 'bearer' || card.auth.type === 'header')
      && (token === undefined || token.trim() === '')
    ) {
      await this.removeEntry(card.id)
      const record: ConnectionRecord = { ...base, url }
      await table.put(record.key, record)
      return this.view(record)
    }

    const record: ConnectionRecord = { ...base, url, auth: this.authFor(card, token) }
    try {
      await this.provision(record, true)
      const onDemand = this.registrations.has(record.connectorId) && this.features().toolLoading
      if (!onDemand) {
        const timeoutMs = TOOL_WAIT_TIMEOUT_MS
        const tools = await this.waitForTools(record.serverName, timeoutMs)
        if (tools.length === 0) {
          await this.removeEntry(record.connectorId)
          throw new ConnectError(
            'connect_failed',
            `连接已提交，但 ${timeoutMs / 1000} 秒内没有发现工具，请检查服务地址或凭据`,
          )
        }
      }
    } catch (error) {
      if (previous !== undefined) await this.rememberError(record.key, describeError(error, record))
      if (error instanceof ConnectError) throw error
      throw new ConnectError('connect_failed', describeError(error, record))
    }

    await table.put(record.key, record)
    return this.view(record)
  }

  async disconnect(connectorId: string): Promise<void> {
    const table = await this.table()
    const record = table.get(connectorId)
    if (record !== undefined && this.usesManagerOAuth(record)) {
      // 卸载时一并删除管理器里的授权，重装不会再悄悄复用旧凭据
      await this.signOutManager(record).catch((error: unknown) => {
        console.warn('[dsh-connectors] sign out failed', describeError(error, record))
      })
    }
    await this.removeEntry(connectorId)
    await table.delete(connectorId)
  }

  async revokeOAuth(connectorId: string): Promise<ConnectionView> {
    const table = await this.table()
    const record = table.get(connectorId)
    if (record === undefined) throw new ConnectError('not_found', '连接记录不存在')
    if (this.usesManagerOAuth(record)) {
      try {
        await this.signOutManager(record)
      } catch (error) {
        throw new ConnectError('oauth_failed', describeError(error, record))
      }
      const updated: ConnectionRecord = { ...record, lastError: undefined, updatedAt: Date.now() }
      await table.put(connectorId, updated)
      return this.view(updated)
    }
    if (record.oauth === undefined) return this.view(record)

    await this.removeEntry(connectorId)
    const { oauth: _oauth, ...rest } = record
    const updated: ConnectionRecord = {
      ...rest,
      enabled: true,
      lastError: undefined,
      updatedAt: Date.now(),
    }
    await table.put(connectorId, updated)
    return this.view(updated)
  }

  async reconfigureInstance(connectorId: string, instanceUrl: string): Promise<ConnectionView> {
    const card = this.catalog().find(item => item.id === connectorId)
    if (card === undefined || !card.published || card.instance === undefined) {
      throw new ConnectError('not_found', '连接器不存在或不支持更换地址')
    }
    const table = await this.table()
    const previous = table.get(connectorId)
    if (previous === undefined) throw new ConnectError('not_installed', '请先安装连接器')

    const url = resolveInstanceUrl(instanceUrl)

    for (const [state, pending] of this.oauthPending) {
      if (pending.connectorId === connectorId) this.oauthPending.delete(state)
    }
    for (const [state, flow] of this.oauthFlows) {
      if (flow.connectorId === connectorId) this.oauthFlows.delete(state)
    }
    for (const [flowId, flow] of this.managerFlows) {
      if (flow.connectorId === connectorId) this.managerFlows.delete(flowId)
    }

    if (previous.url === url) return this.view(previous)

    if (this.usesManagerOAuth(previous)) {
      await this.signOutManager(previous).catch(() => undefined)
    }
    await this.removeEntry(connectorId)
    const { oauth: _oauth, auth: _auth, ...rest } = previous
    const updated: ConnectionRecord = {
      ...rest,
      url,
      enabled: true,
      lastError: undefined,
      updatedAt: Date.now(),
    }
    await table.put(connectorId, updated)
    return this.view(updated)
  }

  async setEnabled(connectorId: string, enabled: boolean): Promise<ConnectionView> {
    const table = await this.table()
    const record = table.get(connectorId)
    if (record === undefined) throw new ConnectError('not_found', '连接记录不存在')
    if (record.enabled === enabled) return this.view(record)

    if (!enabled) {
      await this.removeEntry(connectorId)
      const updated: ConnectionRecord = {
        ...record,
        enabled: false,
        lastError: undefined,
        updatedAt: Date.now(),
      }
      await table.put(connectorId, updated)
      return this.view(updated)
    }

    if (
      this.needsAuth(this.cardFor(connectorId))
      && record.auth === undefined
      && record.oauth === undefined
      && !this.usesManagerOAuth(record)
    ) {
      const updated: ConnectionRecord = {
        ...record,
        enabled: true,
        lastError: undefined,
        updatedAt: Date.now(),
      }
      await table.put(connectorId, updated)
      return this.view(updated)
    }

    if (this.usesManagerOAuth(record)) {
      const next: ConnectionRecord = { ...record, enabled: true, lastError: undefined, updatedAt: Date.now() }
      try {
        await this.provision(next, false)
        if (this.managerAuthorized(next)) await this.waitForManagerConnected(next, toolWaitTimeout(next.transport))
      } catch (error) {
        await this.removeEntry(connectorId).catch(() => undefined)
        const message = describeError(error, next)
        await table.put(connectorId, { ...next, enabled: false, lastError: message, updatedAt: Date.now() })
        if (error instanceof ConnectError) throw error
        throw new ConnectError('connect_failed', message)
      }
      await table.put(connectorId, next)
      return this.view(next)
    }

    const updated: ConnectionRecord = {
      ...record,
      enabled: true,
      lastError: undefined,
      updatedAt: Date.now(),
    }
    let fresh = updated
    try {
      fresh = await this.ensureFreshOAuth(updated)
      await this.provision(fresh, true)
      const timeoutMs = toolWaitTimeout(fresh.transport)
      const tools = await this.waitForTools(fresh.serverName, timeoutMs)
      if (tools.length === 0) {
        await this.removeEntry(connectorId)
        throw new ConnectError('connect_failed', toolWaitMessage(fresh.transport, timeoutMs, '启用失败：'))
      }
    } catch (error) {
      await this.removeEntry(connectorId).catch(() => undefined)
      const message = describeError(error, fresh)
      await table.put(connectorId, {
        ...fresh,
        enabled: false,
        lastError: message,
        updatedAt: Date.now(),
      })
      if (error instanceof ConnectError) throw error
      throw new ConnectError('connect_failed', message)
    }
    await table.put(connectorId, fresh)
    return this.view(fresh)
  }

  private async installOAuth(card: ConnectorCard): Promise<ConnectionView> {
    if (card.auth.type !== 'oauth2') {
      throw new ConnectError('oauth_required', `${card.name} 需要 OAuth 授权，请使用授权流程`)
    }
    if (card.instance !== undefined) {
      throw new ConnectError('invalid_connector', '带 instance 的连接器需要先填写服务地址')
    }
    const server = card.server
    if (server.url === undefined) throw new ConnectError('invalid_connector', '连接器没有可用的 MCP Server')

    const table = await this.table()
    const previous = table.get(card.id)
    if (previous?.oauth !== undefined || (previous !== undefined && this.usesManagerOAuth(previous) && this.managerAuthorized(previous))) {
      return this.view(previous)
    }

    const url = server.url

    const now = Date.now()
    const record: ConnectionRecord = {
      key: card.id,
      connectorId: card.id,
      name: card.name,
      serverName: server.serverName,
      transport: server.transport,
      url,
      command: server.command,
      args: server.args,
      enabled: true,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    await this.removeEntry(card.id)
    await table.put(record.key, record)
    // 交给管理器的 OAuth：先注册带 oauth 的条目，授权由管理器的 startAuthorization 发起
    if (this.usesManagerOAuth(record)) await this.provision(record, false)
    return this.view(record)
  }

  private async installToken(card: ConnectorCard): Promise<ConnectionView> {
    const server = card.server

    const table = await this.table()
    const previous = table.get(card.id)
    if (previous?.auth !== undefined) return this.view(previous)

    const now = Date.now()
    const record: ConnectionRecord = {
      key: card.id,
      connectorId: card.id,
      name: card.name,
      serverName: server.serverName,
      transport: server.transport,
      url: server.url,
      command: server.command,
      args: server.args,
      enabled: true,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    await this.removeEntry(card.id)
    await table.put(record.key, record)
    return this.view(record)
  }

  private needsAuth(card: ConnectorCard | undefined): boolean {
    return card?.auth.type === 'oauth2' || card?.auth.type === 'bearer' || card?.auth.type === 'header'
  }

  private cardFor(connectorId: string): ConnectorCard | undefined {
    return this.catalog().find(item => item.id === connectorId)
  }

  features(): HostFeatures {
    const manager = this.manager
    const managerOAuth = manager !== undefined
      && typeof manager.startAuthorization === 'function'
      && typeof manager.cancelAuthorization === 'function'
      && typeof manager.signOut === 'function'
    return { managerOAuth, toolLoading: managerOAuth }
  }

  private managerViewByName(serverName: string): McpManagerView | undefined {
    return this.manager?.list().find(view => view.name === serverName)
  }

  // 只有标准发现 + DCR/固定 clientId 的 OAuth 才能交给管理器；需要用户填应用密钥的仍走插件自己的流程。
  // 升级前已拿到令牌的记录继续用旧令牌，避免管理器条目同时带 OAuth 与 Authorization 头而被拒绝。
  private usesManagerOAuth(record: ConnectionRecord): boolean {
    if (!this.features().managerOAuth) return false
    if (record.oauth !== undefined) return false
    const auth = this.cardFor(record.connectorId)?.auth
    if (auth?.type !== 'oauth2') return false
    if (auth.registration === 'user' || auth.endpoints !== undefined) return false
    return record.transport === 'streamable-http'
  }

  private managerAuthorized(record: ConnectionRecord): boolean {
    const view = this.managerViewByName(record.serverName)
    if (view === undefined) return false
    if (view.status.state === 'connected' || view.status.state === 'reconnecting') return true
    return view.authorization?.phase === 'authorized'
  }

  private pruneManagerFlows(): void {
    const now = Date.now()
    for (const [flowId, flow] of this.managerFlows) {
      if (now - flow.createdAt > OAUTH_PENDING_TTL_MS) this.managerFlows.delete(flowId)
    }
  }

  private async waitForManagerConnected(record: ConnectionRecord, timeoutMs: number): Promise<void> {
    if (this.manager === undefined) return
    // 走 loader 的条目（含 ${…} 字面量）不在管理器列表里，不能按管理器状态等
    if (!this.registrations.has(record.connectorId)) return
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const status = this.managerViewByName(record.serverName)?.status
      if (status?.state === 'connected') return
      if (status?.state === 'waiting-authorization') return
      if (status !== undefined && status.state !== 'connecting' && status.state !== 'reconnecting') {
        throw new ConnectError('connect_failed', status.lastError ?? `MCP 服务启动失败（${status.state}）`)
      }
      if (Date.now() >= deadline) return
      await sleep(200)
    }
  }

  private async signOutManager(record: ConnectionRecord): Promise<void> {
    const manager = this.manager
    if (manager?.signOut === undefined) return
    if (!manager.list().some(view => view.name === record.serverName)) return
    await manager.signOut(record.serverName)
  }

  async startOAuth(connectorId: string, redirectUri: string, fallbackRedirectUri?: string): Promise<{ authorizeUrl: string; flowId: string; opened: boolean }> {
    const card = this.catalog().find(item => item.id === connectorId)
    if (card === undefined || !card.published || card.auth.type !== 'oauth2') {
      throw new ConnectError('not_found', '连接器不存在或未发布')
    }

    const managedRecord = (await this.table()).get(connectorId)
    if (managedRecord !== undefined && this.usesManagerOAuth(managedRecord)) {
      return this.startManagerOAuth(managedRecord)
    }

    let redirect: string
    let usedFallback = false
    try {
      redirect = parseRedirectUri(redirectUri)
    } catch (error) {
      if (fallbackRedirectUri === undefined) throw error
      usedFallback = true
      redirect = parseRedirectUri(fallbackRedirectUri)
      console.warn('[dsh-connectors] OAuth callback from client is invalid; using host callback', {
        received: redirectUri,
        used: redirect,
      })
    }
    const table = await this.table()
    const previous = table.get(connectorId)
    if (previous === undefined) {
      throw new ConnectError('not_installed', '请先安装连接器，再发起授权')
    }
    const serverUrl = previous.url
    if (serverUrl === undefined) {
      throw card.instance !== undefined
        ? new ConnectError('instance_required', '请先填写服务地址')
        : new ConnectError('invalid_connector', '连接记录缺少服务地址')
    }
    const auth = card.auth
    if (usedFallback && auth.registration === 'user') {
      const parsed = new URL(redirect)
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') {
        parsed.hostname = 'localhost'
        redirect = parsed.toString()
      }
    }
    let metadata: OAuthMetadata
    if (auth.endpoints !== undefined) {
      metadata = {
        authorizationEndpoint: auth.endpoints.authorization,
        tokenEndpoint: auth.endpoints.token,
        scope: auth.scopes === undefined ? '' : auth.scopes.join(' '),
        ...(auth.authorizeParams === undefined ? {} : { authorizeParams: auth.authorizeParams }),
      }
    } else {
      const cachedMetadata = this.oauthMetadata.get(serverUrl)
      const baseMetadata = cachedMetadata !== undefined && Date.now() - cachedMetadata.at < OAUTH_METADATA_TTL_MS
        ? cachedMetadata.metadata
        : await fetchOAuthMetadata(serverUrl)
      this.oauthMetadata.set(serverUrl, { metadata: baseMetadata, at: Date.now() })
      const scope = auth.scopes !== undefined ? auth.scopes.join(' ') : baseMetadata.scope
      metadata = { ...baseMetadata, scope }
    }

    const clientKey = `${serverUrl}|${redirect}`
    const cached = auth.registration === 'dcr' ? this.oauthClients.get(clientKey) : undefined
    const staticClient = auth.registration === 'dcr' || auth.registration === 'user' ? undefined : auth.registration
    const previousClient = previous.oauth !== undefined
      && previous.oauth.redirectUri === redirect
      && (auth.registration === 'dcr' || staticClient?.clientId === previous.oauth.clientId)
      ? { clientId: previous.oauth.clientId, clientSecret: previous.oauth.clientSecret }
      : undefined
    let client: OAuthClient
    if (auth.registration === 'user') {
      const stored = previous.oauthClient
        ?? (previous.oauth !== undefined && previous.oauth.clientSecret !== undefined
          ? { clientId: previous.oauth.clientId, clientSecret: previous.oauth.clientSecret }
          : undefined)
      if (stored === undefined) {
        throw new ConnectError('oauth_client_required', `${card.name} 需要先填写应用的 AppKey 与 SecretKey`)
      }
      client = stored
    } else {
      client = previousClient ?? cached ?? await this.oauthClientFor(auth, metadata, redirect)
    }
    if (auth.registration === 'dcr') this.oauthClients.set(clientKey, client)

    const usePkce = auth.pkce !== false
    const { verifier, challenge } = usePkce ? createPkce() : { verifier: '', challenge: undefined as string | undefined }
    const state = createState()
    const now = Date.now()
    this.pruneOAuthPending()
    this.pruneOAuthFlows()
    this.oauthPending.set(state, {
      connectorId,
      verifier,
      redirectUri: redirect,
      client,
      metadata,
      tokenMethod: auth.tokenMethod ?? 'POST',
      serverUrl,
      createdAt: now,
    })
    this.oauthFlows.set(state, { connectorId, status: 'pending', createdAt: now })
    const authorizeUrl = buildAuthorizeUrl(metadata, {
      clientId: client.clientId,
      redirectUri: redirect,
      state,
      ...(challenge === undefined ? {} : { challenge }),
    })
    const opened = await openExternal(authorizeUrl)
    return { authorizeUrl, flowId: state, opened }
  }

  // DSH 0.2.3 起管理器自己做发现、DCR、回调与凭据刷新；插件只负责注册条目、发起授权并映射状态
  private async startManagerOAuth(record: ConnectionRecord): Promise<{ authorizeUrl: string; flowId: string; opened: boolean }> {
    const manager = this.manager
    if (manager?.startAuthorization === undefined) {
      throw new ConnectError('oauth_failed', 'DSH MCP 管理器不支持授权，请升级宿主')
    }
    await this.provision(record, false)
    const attempt = await manager.startAuthorization(record.serverName)
    const authorizeUrl = await this.waitForAuthorizationUrl(record.serverName, attempt.id)
    this.pruneManagerFlows()
    this.managerFlows.set(attempt.id, {
      connectorId: record.connectorId,
      serverName: record.serverName,
      createdAt: Date.now(),
    })
    const opened = await openExternal(authorizeUrl)
    return { authorizeUrl, flowId: attempt.id, opened }
  }

  private async waitForAuthorizationUrl(serverName: string, attemptId: string): Promise<string> {
    const deadline = Date.now() + MANAGER_OAUTH_URL_WAIT_MS
    for (;;) {
      const attempt = this.managerViewByName(serverName)?.authorization
      if (attempt !== undefined && attempt.id === attemptId) {
        if (attempt.authorizationUrl !== undefined) return attempt.authorizationUrl
        if (attempt.phase === 'failed') {
          throw new ConnectError('oauth_failed', attempt.lastError ?? '授权失败，请重试')
        }
        if (attempt.phase === 'cancelled') throw new ConnectError('oauth_cancelled', '已取消授权')
      }
      if (Date.now() >= deadline) {
        throw new ConnectError('oauth_failed', '授权服务没有返回授权地址，请重试')
      }
      await sleep(200)
    }
  }

  async saveOAuthClient(connectorId: string, clientId: string, clientSecret: string): Promise<ConnectionView> {
    const card = this.cardFor(connectorId)
    if (card === undefined || card.auth.type !== 'oauth2' || card.auth.registration !== 'user') {
      throw new ConnectError('invalid_request', '该连接器不需要配置应用凭据')
    }
    const table = await this.table()
    const record = table.get(connectorId)
    if (record === undefined) throw new ConnectError('not_installed', '请先安装连接器，再配置应用')
    if (record.oauthClient?.clientId === clientId && record.oauthClient.clientSecret === clientSecret) {
      return this.view(record)
    }
    const next: ConnectionRecord = {
      ...record,
      oauthClient: { clientId, clientSecret },
      updatedAt: Date.now(),
    }
    delete next.oauth
    delete next.lastError
    await this.removeEntry(connectorId)
    await table.put(next.key, next)
    return this.view(next)
  }

  private async oauthClientFor(
    auth: Extract<CardAuth, { type: 'oauth2' }>,
    metadata: OAuthMetadata,
    redirect: string,
  ): Promise<OAuthClient> {
    if (auth.registration === 'dcr') {
      if (metadata.registrationEndpoint === undefined) {
        throw new ConnectError('oauth_failed', '该实例未提供动态客户端注册，暂不支持；请升级实例或使用自定义连接器')
      }
      return registerOAuthClient(metadata, redirect, auth.clientName ?? 'DSH 连接器')
    }
    if (auth.registration === 'user') {
      throw new ConnectError('oauth_client_required', '请先填写应用的 AppKey 与 SecretKey')
    }
    return { clientId: auth.registration.clientId }
  }

  async completeOAuth(state: string, code: string): Promise<ConnectionView> {
    this.pruneOAuthPending()
    const pending = this.oauthPending.get(state)
    if (pending === undefined) {
      throw new ConnectError('oauth_state_invalid', '授权状态无效或已过期，请回到连接器面板重新授权')
    }
    this.oauthPending.delete(state)
    try {
      const view = await this.finishOAuth(pending, code)
      this.oauthFlows.set(state, {
        connectorId: pending.connectorId,
        status: 'done',
        createdAt: pending.createdAt,
      })
      return view
    } catch (error) {
      this.oauthFlows.set(state, {
        connectorId: pending.connectorId,
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
        createdAt: pending.createdAt,
      })
      throw error
    }
  }

  oauthFlowStatus(flowId: string): { status: 'pending' | 'done' | 'error' | 'expired'; message?: string } {
    this.pruneManagerFlows()
    const managed = this.managerFlows.get(flowId)
    if (managed !== undefined) {
      const attempt = this.managerViewByName(managed.serverName)?.authorization
      if (attempt === undefined || attempt.id !== flowId) return { status: 'expired' }
      if (attempt.phase === 'authorized') return { status: 'done' }
      if (attempt.phase === 'failed') return { status: 'error', message: attempt.lastError ?? '授权失败，请重试' }
      if (attempt.phase === 'cancelled') return { status: 'error', message: '已取消授权' }
      return { status: 'pending' }
    }
    this.pruneOAuthFlows()
    const flow = this.oauthFlows.get(flowId)
    if (flow === undefined) return { status: 'expired' }
    return {
      status: flow.status,
      ...(flow.message === undefined ? {} : { message: flow.message }),
    }
  }

  failOAuthFlow(flowId: string, message: string): void {
    this.pruneOAuthFlows()
    const flow = this.oauthFlows.get(flowId)
    if (flow === undefined) return
    this.oauthPending.delete(flowId)
    this.oauthFlows.set(flowId, { ...flow, status: 'error', message })
  }

  async cancelOAuth(flowId: string): Promise<void> {
    this.pruneManagerFlows()
    const managed = this.managerFlows.get(flowId)
    if (managed !== undefined) {
      this.managerFlows.delete(flowId)
      const manager = this.manager
      if (manager?.cancelAuthorization !== undefined) {
        await manager.cancelAuthorization(managed.serverName, flowId).catch(() => undefined)
      }
      return
    }
    this.pruneOAuthPending()
    this.oauthPending.delete(flowId)
    this.oauthFlows.delete(flowId)
  }

  private async finishOAuth(pending: OAuthPending, code: string): Promise<ConnectionView> {
    const card = this.catalog().find(item => item.id === pending.connectorId)
    if (card === undefined || !card.published) throw new ConnectError('not_found', '连接器已下架')
    const server = card.server

    const tokens = await exchangeCode(pending.metadata.tokenEndpoint, {
      code,
      redirectUri: pending.redirectUri,
      clientId: pending.client.clientId,
      ...(pending.client.clientSecret === undefined ? {} : { clientSecret: pending.client.clientSecret }),
      ...(pending.verifier === '' ? {} : { verifier: pending.verifier }),
      ...(pending.metadata.resource === undefined ? {} : { resource: pending.metadata.resource }),
      tokenMethod: pending.tokenMethod,
    })

    const table = await this.table()
    const previous = table.get(card.id)
    const now = Date.now()
    const record: ConnectionRecord = {
      key: card.id,
      connectorId: card.id,
      name: card.name,
      serverName: server.serverName,
      transport: server.transport,
      url: pending.serverUrl,
      command: server.command,
      args: server.args,
      oauth: {
        provider: card.id,
        clientId: pending.client.clientId,
        ...(pending.client.clientSecret === undefined ? {} : { clientSecret: pending.client.clientSecret }),
        redirectUri: pending.redirectUri,
        tokenEndpoint: pending.metadata.tokenEndpoint,
        tokenMethod: pending.tokenMethod,
        authorizationEndpoint: pending.metadata.authorizationEndpoint,
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
        ...(tokens.expiresAt === undefined ? {} : { expiresAt: tokens.expiresAt }),
        scope: tokens.scope ?? pending.metadata.scope,
        ...(pending.metadata.resource === undefined ? {} : { resource: pending.metadata.resource }),
      },
      enabled: true,
      ...(pending.client.clientSecret === undefined
        ? (previous?.oauthClient === undefined ? {} : { oauthClient: previous.oauthClient })
        : { oauthClient: { clientId: pending.client.clientId, clientSecret: pending.client.clientSecret } }),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }

    try {
      await this.provision(record, true)
      const tools = await this.waitForTools(record.serverName, toolWaitTimeout(record.transport))
      if (tools.length === 0) {
        await this.removeEntry(record.connectorId)
        throw new ConnectError('connect_failed', `授权成功，但 ${toolWaitTimeout(record.transport) / 1000} 秒内没有发现 ${card.name} 工具，请稍后重试`)
      }
    } catch (error) {
      await this.removeEntry(record.connectorId).catch(() => undefined)
      const message = describeError(error, record)
      await table.put(record.key, {
        ...record,
        enabled: false,
        lastError: message,
        updatedAt: Date.now(),
      })
      if (error instanceof ConnectError) throw error
      throw new ConnectError('connect_failed', message)
    }

    await table.put(record.key, record)
    return this.view(record)
  }

  private async ensureFreshOAuth(record: ConnectionRecord): Promise<ConnectionRecord> {
    const oauth = record.oauth
    if (oauth === undefined || oauth.expiresAt === undefined) return record
    if (oauth.expiresAt - Date.now() > OAUTH_REFRESH_SKEW_MS) return record
    if (oauth.refreshToken === undefined) {
      throw new ConnectError('oauth_expired', `${record.name} 授权已过期，请回到连接器面板重新授权`)
    }
    const tokens = await refreshAccessToken(oauth.tokenEndpoint, {
      refreshToken: oauth.refreshToken,
      clientId: oauth.clientId,
      ...(oauth.clientSecret === undefined ? {} : { clientSecret: oauth.clientSecret }),
      ...(oauth.resource === undefined ? {} : { resource: oauth.resource }),
      ...(oauth.tokenMethod === undefined ? {} : { tokenMethod: oauth.tokenMethod }),
    })
    return {
      ...record,
      oauth: {
        ...oauth,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? oauth.refreshToken,
        expiresAt: tokens.expiresAt ?? oauth.expiresAt,
        scope: tokens.scope ?? oauth.scope,
      },
      updatedAt: Date.now(),
    }
  }

  private pruneOAuthPending(): void {
    const now = Date.now()
    for (const [state, pending] of this.oauthPending) {
      if (now - pending.createdAt > OAUTH_PENDING_TTL_MS) this.oauthPending.delete(state)
    }
  }

  private pruneOAuthFlows(): void {
    const now = Date.now()
    for (const [state, flow] of this.oauthFlows) {
      const ttl = flow.status === 'pending' ? OAUTH_PENDING_TTL_MS : OAUTH_FLOW_TTL_MS
      if (now - flow.createdAt > ttl) this.oauthFlows.delete(state)
    }
  }

  async importCustom(
    text: string,
    allowPrivate: boolean,
    options: { category?: string; description?: string; examples?: string[]; translations?: CustomTranslations } = {},
  ): Promise<ConnectorCard[]> {
    const seeds = parseMcpServers(text)
    assertPrivateUrlsAllowed(seeds, allowPrivate)

    if (options.category !== undefined) {
      const problem = validateCategory(options.category)
      if (problem !== undefined) throw new ConnectError('invalid_category', problem)
    }
    const batchDescription = options.description?.trim()
    if (batchDescription !== undefined && batchDescription !== '' && Array.from(batchDescription).length > 120) {
      throw new ConnectError('invalid_description', '描述最多 120 字')
    }
    const batchExamples = options.examples === undefined
      ? undefined
      : options.examples.map(item => item.trim()).filter(item => item !== '')
    if (batchExamples !== undefined && batchExamples.length > MAX_EXAMPLES) {
      throw new ConnectError('invalid_examples', `示例提示词最多 ${MAX_EXAMPLES} 条`)
    }
    const categoryOverride = options.category === undefined || options.category.trim() === ''
      ? undefined
      : options.category
    const descriptionOverride = batchDescription === undefined || batchDescription === ''
      ? undefined
      : batchDescription
    const examplesOverride = batchExamples === undefined || batchExamples.length === 0
      ? undefined
      : batchExamples
    const translationsOverride = validateCustomTranslations(options.translations)

    const customTable = await this.customTable()
    const connections = await this.table()
    const usedNames = new Set<string>()
    for (const card of this.catalog()) {
      usedNames.add(card.server.serverName)
    }
    for (const [, record] of customTable.entries()) usedNames.add(record.serverName)
    for (const [, record] of connections.entries()) usedNames.add(record.serverName)

    for (const seed of seeds) {
      if (usedNames.has(seed.serverName)) {
        const internal = seed.displayName === seed.serverName ? '' : `（内部名称 "${seed.serverName}"）`
        throw new ConnectError('server_name_conflict', `serverName "${seed.displayName}"${internal} 已被占用，请改名后重试`)
      }
      usedNames.add(seed.serverName)
    }

    const now = Date.now()
    const cards: ConnectorCard[] = []
    for (const seed of seeds) {
      const rawCategory = categoryOverride ?? seed.category
      if (rawCategory !== undefined) {
        const problem = validateCategory(rawCategory)
        if (problem !== undefined) {
          throw new ConnectError('invalid_category', `${seed.displayName}: ${problem}`)
        }
      }
      const category = resolveCategory(rawCategory)
      const rawDescription = descriptionOverride ?? seed.description
      const description = rawDescription?.trim()
      if (description !== undefined && description !== '' && Array.from(description).length > 120) {
        throw new ConnectError('invalid_description', `${seed.displayName}: 描述最多 120 字`)
      }
      const examples = examplesOverride ?? seed.examples ?? []
      const translations = mergeCustomTranslations(seed.translations, translationsOverride)
      const record: CustomConnectorRecord = {
        key: seed.connectorId,
        connectorId: seed.connectorId,
        name: seed.displayName,
        serverName: seed.serverName,
        transport: seed.transport,
        url: seed.url,
        headers: seed.headers,
        command: seed.command,
        args: seed.args,
        env: seed.env,
        cwd: seed.cwd,
        category,
        ...(description === undefined || description === '' ? {} : { description }),
        ...(examples.length === 0 ? {} : { examples }),
        ...(translations === undefined ? {} : { translations }),
        createdAt: now,
        updatedAt: now,
      }
      await customTable.put(record.key, record)
      cards.push(this.customCard(record))
    }
    return cards
  }

  async removeCustom(connectorId: string): Promise<void> {
    const customTable = await this.customTable()
    if (customTable.get(connectorId) === undefined) {
      throw new ConnectError('not_found', '自定义连接器不存在')
    }
    const connections = await this.table()
    if (connections.get(connectorId) !== undefined) {
      await this.removeEntry(connectorId)
      await connections.delete(connectorId)
    }
    await customTable.delete(connectorId)
  }

  async customConfig(connectorId: string): Promise<CustomConfigView> {
    const record = (await this.customTable()).get(connectorId)
    if (record === undefined) throw new ConnectError('not_found', '自定义连接器不存在')

    const server: Record<string, unknown> = {}
    if (record.url !== undefined) server.url = redactCustomUrl(record.url)
    if (record.transport === 'sse') server.type = 'sse'
    if (record.command !== undefined) server.command = record.command
    if (record.args !== undefined) server.args = record.args
    if (record.env !== undefined) server.env = redactValues(record.env)
    if (record.cwd !== undefined) server.cwd = record.cwd
    if (record.headers !== undefined) server.headers = redactValues(record.headers)
    const metadata: Record<string, unknown> = {}
    if (record.category !== undefined) metadata.category = record.category
    if (record.description !== undefined) metadata.description = record.description
    if (record.examples !== undefined) metadata.examples = record.examples
    if (record.translations !== undefined) metadata.translations = record.translations
    if (Object.keys(metadata).length > 0) server['x-dsh'] = metadata

    const connections = await this.table()
    return {
      json: JSON.stringify({ mcpServers: { [record.name]: server } }, null, 2),
      installed: connections.get(connectorId) !== undefined,
    }
  }

  async updateCustom(
    connectorId: string,
    text: string,
    allowPrivate: boolean,
    options: { category?: string; description?: string; examples?: string[]; translations?: CustomTranslations } = {},
  ): Promise<{ card: ConnectorCard; disconnected: boolean }> {
    const customTable = await this.customTable()
    const previous = customTable.get(connectorId)
    if (previous === undefined) throw new ConnectError('not_found', '自定义连接器不存在')

    const seeds = parseMcpServers(text)
    if (seeds.length !== 1) {
      throw new ConnectError('invalid_custom_config', '编辑时只能保留一个 Server')
    }
    const seed = seeds[0]
    if (seed === undefined) {
      throw new ConnectError('invalid_custom_config', '编辑时只能保留一个 Server')
    }
    if (seed.serverName !== previous.serverName) {
      throw new ConnectError('server_name_conflict', `编辑时不能修改 serverName（内部名称 "${previous.serverName}"）`)
    }
    assertPrivateUrlsAllowed(seeds, allowPrivate)

    if (options.category !== undefined) {
      const problem = validateCategory(options.category)
      if (problem !== undefined) throw new ConnectError('invalid_category', problem)
    }
    const batchDescription = options.description?.trim()
    if (batchDescription !== undefined && batchDescription !== '' && Array.from(batchDescription).length > 120) {
      throw new ConnectError('invalid_description', '描述最多 120 字')
    }
    const batchExamples = options.examples === undefined
      ? undefined
      : options.examples.map(item => item.trim()).filter(item => item !== '')
    if (batchExamples !== undefined && batchExamples.length > MAX_EXAMPLES) {
      throw new ConnectError('invalid_examples', `示例提示词最多 ${MAX_EXAMPLES} 条`)
    }

    const rawCategory = options.category ?? seed.category
    if (rawCategory !== undefined) {
      const problem = validateCategory(rawCategory)
      if (problem !== undefined) {
        throw new ConnectError('invalid_category', `${seed.displayName}: ${problem}`)
      }
    }
    const category = resolveCategory(rawCategory)
    const rawDescription = batchDescription === undefined || batchDescription === ''
      ? seed.description
      : batchDescription
    const description = rawDescription?.trim()
    if (description !== undefined && description !== '' && Array.from(description).length > 120) {
      throw new ConnectError('invalid_description', `${seed.displayName}: 描述最多 120 字`)
    }
    const examples = batchExamples !== undefined && batchExamples.length > 0
      ? batchExamples
      : seed.examples ?? []
    const translations = mergeCustomTranslations(seed.translations, validateCustomTranslations(options.translations))

    const url = seed.url === undefined ? undefined : restoreCustomUrl(seed.url, previous.url)
    if (url !== undefined && url.endsWith(`?${CUSTOM_SECRET_PLACEHOLDER}`)) {
      throw new ConnectError('invalid_custom_config', 'URL 中的占位值没有已保存的查询参数，请填写完整地址')
    }
    const headers = mergeSecretValues(seed.headers, previous.headers, `${seed.displayName}.headers`)
    const env = mergeSecretValues(seed.env, previous.env, `${seed.displayName}.env`)

    const { description: _oldDescription, examples: _oldExamples, ...rest } = previous
    const record: CustomConnectorRecord = {
      ...rest,
      name: seed.displayName,
      transport: seed.transport,
      url,
      command: seed.command,
      args: seed.args,
      env,
      cwd: seed.cwd,
      headers,
      category,
      ...(description === undefined || description === '' ? {} : { description }),
      ...(examples.length === 0 ? {} : { examples }),
      ...(translations === undefined ? {} : { translations }),
      updatedAt: Date.now(),
    }
    await customTable.put(connectorId, record)

    const changed = !sameConnectionConfig(previous, record)
    let disconnected = false
    if (changed) {
      const connections = await this.table()
      if (connections.get(connectorId) !== undefined) {
        await this.removeEntry(connectorId)
        await connections.delete(connectorId)
        disconnected = true
      }
    }
    return { card: this.customCard(record), disconnected }
  }

  private authFor(card: ConnectorCard, token?: string): ConnectionRecord['auth'] {
    const auth = card.auth
    if (auth.type === 'none') return undefined
    if (auth.type === 'oauth2') {
      throw new ConnectError('oauth_required', `${card.name} 需要 OAuth 授权，请使用安装流程中的授权按钮`)
    }
    const value = token?.trim()
    if (value === undefined || value === '') {
      throw new ConnectError('missing_token', `请填写 ${auth.label}`)
    }
    if (auth.type === 'bearer') {
      return { mode: 'bearer', header: 'Authorization', prefix: 'Bearer ', token: value }
    }
    return { mode: 'api-key', header: auth.header, prefix: auth.prefix ?? '', token: value }
  }

  private toolDetailsFor(serverName: string): ToolInfo[] {
    let schemas: Array<{ name?: string; description?: string }> = []
    try {
      const tools = this.ctx.tools
      if (typeof tools?.schemas === 'function') schemas = tools.schemas()
      else if (typeof tools?.getAll === 'function') schemas = tools.getAll()
    } catch {
      schemas = []
    }
    const prefix = `mcp__${serverName}__`
    return schemas
      .filter(schema => typeof schema.name === 'string' && schema.name.startsWith(prefix))
      .map(schema => ({
        name: schema.name as string,
        ...(typeof schema.description === 'string' && schema.description !== ''
          ? { description: schema.description }
          : {}),
      }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  private toolsFor(serverName: string): string[] {
    return this.toolDetailsFor(serverName).map(tool => tool.name)
  }

  private async waitForTools(serverName: string, timeoutMs = 5000): Promise<string[]> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const tools = this.toolsFor(serverName)
      if (tools.length > 0 || Date.now() >= deadline) return tools
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }

  private view(record: ConnectionRecord): ConnectionView {
    const toolDetails = record.enabled ? this.toolDetailsFor(record.serverName) : []
    const card = this.cardFor(record.connectorId)
    const endpointReady = card?.instance === undefined || record.url !== undefined
    return {
      connectorId: record.connectorId,
      name: record.name,
      serverName: record.serverName,
      transport: record.transport,
      enabled: record.enabled,
      authorized: endpointReady
        && (!this.needsAuth(card)
          || record.auth !== undefined
          || record.oauth !== undefined
          || (this.usesManagerOAuth(record) && this.managerAuthorized(record))),
      ...(toolDetails.some(tool => tool.name === `mcp__${record.serverName}__load_tools`)
        ? { toolLoading: 'on-demand' as const }
        : {}),
      ...(card?.instance === undefined ? {} : { instanceReady: record.url !== undefined }),
      ...(card?.auth.type === 'oauth2' && card.auth.registration === 'user'
        ? { oauthClientReady: record.oauthClient !== undefined || record.oauth !== undefined }
        : {}),
      tools: toolDetails.map(tool => tool.name),
      toolDetails,
      error: record.lastError ?? (record.enabled ? this.managedFailure(record) : undefined),
      createdAt: record.createdAt,
    }
  }

  private customCard(record: CustomConnectorRecord): ConnectorCard {
    const stdio = record.transport === 'stdio'
    return {
      id: record.connectorId,
      name: record.name,
      vendor: '自定义',
      category: resolveCategory(record.category),
      summary: record.description ?? (stdio
        ? '通过 mcpServers 导入的本地 stdio MCP Server。'
        : record.transport === 'sse'
          ? '通过 mcpServers 导入的 SSE MCP Server。'
          : '通过 mcpServers 导入的 Streamable HTTP MCP Server。'),
      ...(record.description === undefined ? {} : { description: record.description }),
      ...(record.examples === undefined ? {} : { examples: record.examples }),
      ...(record.translations === undefined ? {} : { translations: record.translations }),
      tags: ['自定义', resolveCategory(record.category), record.transport],
      published: true,
      auth: { type: 'none' },
      source: 'custom',
      server: {
        serverName: record.serverName,
        transport: record.transport,
        ...(record.url === undefined ? {} : { url: record.url }),
      },
    }
  }

  private async rememberError(connectorId: string, message: string): Promise<void> {
    const table = await this.table()
    const current = table.get(connectorId)
    if (current === undefined) return
    await table.put(connectorId, { ...current, lastError: message, updatedAt: Date.now() })
  }

  private async provision(record: ConnectionRecord, failOnStartupError: boolean): Promise<void> {
    const config = entryConfig(record, failOnStartupError)
    const manager = this.manager
    if (manager !== undefined && !hasTemplateMarker(config)) {
      await this.removeLoaderEntry(record.connectorId)
      await this.registerManaged(manager, record, config, failOnStartupError)
      return
    }
    await this.unregisterManaged(record.connectorId)
    const loader = this.ctx.loader
    if (loader === undefined) throw new ConnectError('loader_unavailable', 'DSH loader 服务不可用')
    const id = entryId(record.connectorId)
    if (this.hasEntry(id)) {
      await loader.update(id, { config, disabled: false })
    } else {
      await loader.create({ id, name: MCP_CLIENT, config, disabled: false })
    }
  }

  private async registerManaged(
    manager: McpManagerFace,
    record: ConnectionRecord,
    config: Record<string, unknown>,
    waitForStartup: boolean,
  ): Promise<void> {
    const { serverName: _serverName, failOnStartupError: _failOnStartupError, ...transportEntry } = config
    const serverName = record.serverName
    const startupTimeoutMs = toolWaitTimeout(record.transport)
    const entry: Record<string, unknown> = { ...transportEntry, startupTimeoutMs }
    if (this.features().toolLoading) entry.toolLoading = 'on-demand'
    if (this.usesManagerOAuth(record)) {
      const auth = this.cardFor(record.connectorId)?.auth
      entry.oauth = {
        // 固定键位，重装后仍复用同一份授权
        credentialKey: `mcp-client/${serverName}`,
        ...(auth?.type === 'oauth2' && auth.scopes !== undefined && auth.scopes.length > 0
          ? { scope: auth.scopes.join(' ') }
          : {}),
      }
    }
    const fingerprint = JSON.stringify(entry)
    const current = this.registrations.get(record.connectorId)
    if (
      !waitForStartup
      && current !== undefined
      && current.serverName === serverName
      && current.fingerprint === fingerprint
    ) return

    await this.unregisterManaged(record.connectorId)
    let dispose: () => void
    try {
      dispose = manager.register(serverName, entry)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('already configured or registered')) {
        const official = OFFICIAL_CONNECTORS[serverName]
        throw new ConnectError(
          'connect_failed',
          official === undefined
            ? `已有同名 MCP 服务 "${serverName}"，请先在 DSH 设置或其他插件中移除同名服务`
            : `已有同名 MCP 服务 "${serverName}"：可能是官方 ${official} 插件已启用。请在插件页使用官方插件，或先停用后重试`,
        )
      }
      throw error
    }
    this.registrations.set(record.connectorId, { serverName, fingerprint, dispose })
    if (!waitForStartup) return

    // 管理器不会让启动失败的注册抛错，而是转入重连；用户主动连接时要立刻拿到失败原因
    const deadline = Date.now() + startupTimeoutMs
    for (;;) {
      if (this.manager !== manager) throw new ConnectError('connect_failed', 'DSH MCP 管理服务已重启，请重试')
      const status = manager.list().find(view => view.name === serverName)?.status
      if (status?.state === 'connected') return
      // 交给管理器的 OAuth：条目已注册，等待用户授权不算启动失败
      if (status?.state === 'waiting-authorization') return
      if (status !== undefined && status.state !== 'connecting') {
        await this.unregisterManaged(record.connectorId)
        throw new Error(status.lastError ?? `MCP 服务启动失败（${status.state}）`)
      }
      if (Date.now() >= deadline) {
        await this.unregisterManaged(record.connectorId)
        throw new ConnectError('connect_failed', toolWaitMessage(record.transport, startupTimeoutMs, ''))
      }
      await sleep(200)
    }
  }

  private async unregisterManaged(connectorId: string): Promise<void> {
    const current = this.registrations.get(connectorId)
    if (current === undefined) return
    this.registrations.delete(connectorId)
    current.dispose()
    const manager = this.manager
    if (manager === undefined) return
    // 注销后实例异步卸载，等它从列表消失再返回，后续同名注册和工具查询才不会撞上旧实例
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && manager.list().some(view => view.name === current.serverName)) {
      await sleep(50)
    }
  }

  private managedFailure(record: ConnectionRecord): string | undefined {
    const registration = this.registrations.get(record.connectorId)
    if (registration === undefined || this.manager === undefined) return undefined
    const status = this.manager.list().find(view => view.name === registration.serverName)?.status
    if (status?.state !== 'failed') return undefined
    return describeError(new Error(status.lastError ?? 'MCP 服务已停止重连'), record)
  }

  private async removeEntry(connectorId: string): Promise<void> {
    await this.unregisterManaged(connectorId)
    await this.removeLoaderEntry(connectorId)
  }

  private async removeLoaderEntry(connectorId: string): Promise<void> {
    const loader = this.ctx.loader
    if (loader === undefined) return
    const id = entryId(connectorId)
    if (!this.hasEntry(id)) return
    await loader.remove(id)
  }

  private hasEntry(id: string): boolean {
    try {
      return this.ctx.loader?.resolve(id) !== undefined
    } catch {
      return false
    }
  }
}
