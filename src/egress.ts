/**
 * 出站代理故障转移（egress failover）：本地代理退出时，**全部改走直连**，而不是让每个供应商都失败。
 *
 * ## 为什么需要它
 *
 * 常见配置是用一个本地代理（带混合端口的 HTTP 代理）出网：`HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1`
 * 让宿主 Node 的每一次 `fetch` 都经它。代理进程一退出，端口没有监听，所有走代理的供应商请求
 * 都会在连接阶段 `ECONNREFUSED`；而 `openai` SDK 把任何 fetch 异常统一包成
 * `APIConnectionError("Connection error.")`，于是用户只看到「失败原因：Connection error.」
 * + 重试退避，归因线索（代理没开）在传输层被吞掉。
 *
 * 官方 `@deepseek-ai/dsh-http-proxy` 在**启动时**解析一次代理策略（进程级唯一答案），
 * 运行时不会再探测代理死活——这是对的设计，但代价是代理中途消失时框架不知道。
 *
 * ## 本模块做什么
 *
 * 在 `globalThis.fetch` 外面包一层。对每一个 HTTP(S) 请求：
 *
 *   1. 用**与官方 dispatcher 同一套规则**判断这个 URL 该不该走代理
 *      （`no_proxy`/loopback/端口/scheme 回退都在这里重算一遍；规则逐字抄自
 *       `@deepseek-ai/dsh-http-proxy` 的 `lib/index.js`，MIT）；
 *   2. 不该走代理 ⇒ 原样放行（**直连供应商零改动**，第一硬约束）；
 *   3. 该走代理 ⇒ 先做一次 TCP 探针（可达缓存 30s / 不可达缓存 `probeCacheMs`）：
 *      · 代理通 ⇒ 原样放行，走系统代理；
 *      · 代理不通 ⇒ **用内置的直连实现发这次请求**（node:http(s)，含重定向、gzip/br 解压、
 *        流式响应、AbortSignal），效果等于「这次请求临时绕开代理」；
 *   4. 兜底：代理探针说通、但真实请求仍以连接类错误失败（典型：代理刚退出、
 *      30s 可达缓存还没过期）⇒ 立刻把该代理标记为不可达，并用直连实现**重试一次**。
 *      这让「关掉本地代理」在下一个请求就生效，而不用等缓存过期。
 *
 * 直连实现是**按需启用**的：代理正常时完全不参与，所以不会改变既有链路；
 * 直连失败时仍按标准 `TypeError: fetch failed` 抛错，上游的失败分类照旧工作。
 *
 * ## 取舍与边界（写进配置说明，避免后人踩坑）
 *
 * · **不改 `NO_PROXY`、不改 `HTTPS_PROXY`、不要求本地代理常开**——守卫只影响
 *   「策略上本来就要走代理、但代理端点死了」这一种情形；直连供应商的路径一个字节都不动。
 * · **策略只在安装时解析一次**：与官方 dispatcher 的「一次解析、一个匹配器」同口径。
 * · **直连实现是精简版 fetch**：支持 http(s)、常见 body（string/Buffer/ArrayBuffer/Blob/
 *   URLSearchParams）、重定向、流式响应、AbortSignal、gzip/deflate/br 解压。
 *   `FormData`/`ReadableStream` body 不支持——这种请求在代理不可达时会退回
 *   `424` 可归因错误（而不是静默走错路）。
 * · 只在**进程内**生效。模型写的 PTC/工作流子进程有独立出网策略（官方刻意不给它们代理），
 *   不归本守卫管；官方 `dsh-web-fetch-http` 有自己的 pinned transport，不走全局 fetch，
 *   因此它的请求不在本守卫覆盖范围内（它自己会在工具层报 `fetch failed`）。
 * · 任何自身异常都回退到原始 fetch：守卫是诊断/容错层，不允许因为它自己出问题挡住请求。
 *
 * @module dsh-szg-model-chain/egress
 */

import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

/** 安装守卫所需的最小上下文（只用到 `effect` 的自动拆卸）。 */
export interface EgressGuardContext {
  effect: (execute: () => () => void, label?: string) => void
}

/** 出站代理守卫配置（来自模型链插件 config 的 `egress*` 三项）。 */
export interface EgressGuardOptions {
  /** 关掉后完全不安装守卫（fetch 保持原样）。 */
  enabled?: boolean
  /** 单次 TCP 探针超时（毫秒）。 */
  probeTimeoutMs?: number
  /** 「代理不可达」结果的缓存时长（毫秒）；可达结果固定缓存 30s。 */
  probeCacheMs?: number
  /**
   * 代理不可达时的处置：`direct`（默认）= 改直连；`error` = 返回 424 可归因错误（旧行为）。
   */
  onProxyDown?: 'direct' | 'error'
  /** 宿主日志函数。 */
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
  /** 仅供测试注入直连实现；生产不传。 */
  directFetchImpl?: (input: unknown, init?: unknown) => Promise<Response>
}

/** 官方策略给 loopback 追加的四个字面量条目（与 `dsh-http-proxy` 一致）。 */
const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1', '0.0.0.0']

/** 官方只接受 http(s) 代理；SOCKS / PAC 一律报告并让该 scheme 直连。 */
const SUPPORTED_PROXY_PROTOCOLS = new Set(['http:', 'https:'])
const SOCKS_PROTOCOLS = new Set(['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])

/** 解析后的代理策略（进程级唯一答案，安装时解析一次）。 */
interface ProxyPolicy {
  httpProxy?: string
  httpsProxy?: string
  noProxy: string
  /** 是否至少有一个 scheme 会走代理。 */
  proxied: boolean
}

/** 一个代理槽位的三态：没设 / 可用 / 设了但不可用（不可用 ⇒ 该 scheme 直连，不回落）。 */
type ProxySlot = { kind: 'absent' } | { kind: 'accepted'; value: string } | { kind: 'rejected' }

const ABSENT: ProxySlot = { kind: 'absent' }

/**
 * 读一个代理环境变量：小写优先、大写兜底，空串视为未设置（与官方 `readEnv` 同口径）。
 * @param lower - 小写变量名。
 * @returns 去除首尾空白后的值；两个大小写都没设或为空时返回 undefined。
 */
function readEnv(lower: string): string | undefined {
  const names = [lower, lower.toUpperCase()]
  for (const name of names) {
    const value = process.env[name]?.trim()
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

/**
 * 校验一个代理 URL 能否被使用。
 * @param raw - 环境变量里的原始值。
 * @returns 三态槽位；SOCKS / 非 http(s) / 不可解析都记为 rejected。
 */
function slotOf(raw: string | undefined): ProxySlot {
  if (raw === undefined) return ABSENT
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { kind: 'rejected' }
  }
  if (SOCKS_PROTOCOLS.has(parsed.protocol)) return { kind: 'rejected' }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) return { kind: 'rejected' }
  return { kind: 'accepted', value: raw }
}

/**
 * 一个 scheme 的代理：自己的槽位优先；自己空着才按序回落；自己「设了但不可用」则直连。
 * @param own - 该 scheme 自己的槽位。
 * @param fallbacks - 回落候选（ALL_PROXY，HTTPS 还会回落 HTTP 代理）。
 * @returns 代理 URL 或 undefined（直连）。
 */
function resolveScheme(own: ProxySlot, ...fallbacks: Array<string | undefined>): string | undefined {
  if (own.kind === 'accepted') return own.value
  if (own.kind === 'rejected') return undefined
  return fallbacks.find((value) => value !== undefined)
}

/**
 * 把 loopback 条目并入 bypass 列表（保留用户原有条目与顺序；`*` 原样返回）。
 * @param noProxy - 环境里的原始 bypass 列表。
 * @returns 生效的 bypass 列表。
 */
function withLoopback(noProxy: string | undefined): string {
  const entries = (noProxy ?? '').split(/[,\s]+/).map((entry) => entry.trim()).filter((entry) => entry !== '')
  if (entries.includes('*')) return '*'
  const present = new Set(entries.map((entry) => entry.toLowerCase()))
  return [...entries, ...LOOPBACK_NO_PROXY.filter((entry) => !present.has(entry))].join(',')
}

/**
 * 解析本进程的出站代理策略（在插件安装时调用一次）。
 * @returns 冻结的策略；两个 scheme 都没有代理时 `proxied` 为 false。
 */
export function resolveProxyPolicy(): ProxyPolicy {
  const all = slotOf(readEnv('all_proxy'))
  const allValue = all.kind === 'accepted' ? all.value : undefined
  const httpProxy = resolveScheme(slotOf(readEnv('http_proxy')), allValue)
  const httpsProxy = resolveScheme(slotOf(readEnv('https_proxy')), allValue, httpProxy)
  const proxied = httpProxy !== undefined || httpsProxy !== undefined
  return {
    ...(httpProxy === undefined ? {} : { httpProxy }),
    ...(httpsProxy === undefined ? {} : { httpsProxy }),
    noProxy: withLoopback(readEnv('no_proxy')),
    proxied,
  }
}

/**
 * 拆一个 bypass 条目为 host 与可选 port（裸 IPv6 含多个冒号，只有单冒号条目才拆 port）。
 * @param entry - 已小写化的一个条目。
 * @returns host 与（若条目带端口时的）port。
 */
function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']')
    if (close !== -1) {
      const rest = entry.slice(close + 1)
      const host = entry.slice(1, close)
      return rest.startsWith(':') ? { host, port: rest.slice(1) } : { host }
    }
  }
  const colon = entry.indexOf(':')
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1) return { host: entry.slice(0, colon), port: entry.slice(colon + 1) }
  return { host: entry }
}

/** 一个合法 IPv4 octet，避免把 `127.999.1.1` 误当 loopback。 */
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
/** 整个 127.0.0.0/8 段。 */
const LOOPBACK_IPV4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`)

/**
 * 判断主机名是否指向本机（loopback / unspecified / IPv4 映射写法）。
 * @param hostname - URL 的 hostname（可带方括号）。
 * @returns 是否为本机。
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true
  const mappedHigh = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host)?.[1]
  if (mappedHigh !== undefined) return Number.parseInt(mappedHigh, 16) >>> 8 === 127
  return LOOPBACK_IPV4.test(host.startsWith('::ffff:') ? host.slice(7) : host)
}

/**
 * 判断 bypass 列表是否放行某个 URL。
 * 条目按「主机名 + 其下所有子域」匹配；可带 `:port`；`*` 放行全部；CIDR 不参与匹配。
 * @param noProxy - 生效的 bypass 列表。
 * @param url - 请求 URL。
 * @returns 是否必须直连。
 */
function bypassesProxy(noProxy: string, url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80'
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    const split = splitHostPort(entry)
    if (split.port !== undefined && split.port !== port) continue
    const candidate = split.host.replace(/^\*?\./, '').replace(/\.$/, '')
    if (candidate === '') continue
    if (host === candidate || host.endsWith(`.${candidate}`)) return true
  }
  return false
}

/**
 * 按策略判断一个 URL 该走哪个代理。
 * @param policy - 已解析的策略。
 * @param url - 请求 URL。
 * @returns 代理 URL；直连时返回 undefined。
 */
export function proxyForUrl(policy: ProxyPolicy, url: URL): string | undefined {
  const proxy = url.protocol === 'https:' ? policy.httpsProxy : url.protocol === 'http:' ? policy.httpProxy : undefined
  if (proxy === undefined) return undefined
  if (isLoopbackHost(url.hostname)) return undefined
  return bypassesProxy(policy.noProxy, url) ? undefined : proxy
}

/** 探针缓存：按代理 URL 记最后一次结果。 */
const probeCache = new Map<string, { up: boolean; at: number }>()

/**
 * TCP 探一下代理端点是否在监听。
 * @param proxyUrl - 代理 URL（只取其 host 与 port）。
 * @param timeoutMs - 连接超时。
 * @returns 是否可连接。
 */
function probeProxy(proxyUrl: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let url: URL
    try {
      url = new URL(proxyUrl)
    } catch {
      resolve(false)
      return
    }
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number(url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80')
    if (!Number.isInteger(port) || port <= 0) {
      resolve(false)
      return
    }
    let settled = false
    const socket = connect({ host, port })
    const finish = (up: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(up)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * 判断代理当前是否可达（带缓存）。
 * @param proxyUrl - 代理 URL。
 * @param timeoutMs - 探针超时。
 * @param downTtlMs - 「不可达」结果缓存时长。
 * @returns true = 已确认可达。
 */
async function proxyIsUp(proxyUrl: string, timeoutMs: number, downTtlMs: number): Promise<boolean> {
  const now = Date.now()
  const cached = probeCache.get(proxyUrl)
  if (cached !== undefined && now - cached.at < (cached.up ? 30_000 : downTtlMs)) return cached.up
  const up = await probeProxy(proxyUrl, timeoutMs)
  probeCache.set(proxyUrl, { up, at: Date.now() })
  return up
}

/** fetch 的入参形态（字符串 / URL / Request）。 */
type FetchInput = Parameters<typeof fetch>[0]
type FetchInit = Parameters<typeof fetch>[1]

/**
 * 从 fetch 的入参里取 URL。
 * @param input - fetch 第一个参数。
 * @returns 可解析的 URL；无法解析时返回 undefined（守卫随即放行）。
 */
function urlOf(input: unknown): URL | undefined {
  try {
    if (typeof input === 'string') return new URL(input)
    if (input instanceof URL) return input
    if (typeof input === 'object' && input !== null && 'url' in input) {
      const raw = (input as { url?: unknown }).url
      if (typeof raw === 'string') return new URL(raw)
    }
  } catch {
    // 相对 URL / 非标准形态：交给原始 fetch 去报错，守卫不接管。
  }
  return undefined
}

/** 连接类错误（代理/目标不可达），用于「探针说通但真实请求失败」时快切直连。 */
const CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ENOTFOUND'])

/**
 * 判断一个 fetch 异常是否是连接类失败（典型：本地代理刚退出，30s 可达缓存还没过期）。
 * @param error - 原始异常。
 * @returns true = 快速切直连重试。
 */
function isConnectFailure(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && CONNECT_ERROR_CODES.has(code)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/**
 * 把 fetch 的 body 统一成 Buffer；不支持的形态抛错（由守卫转成 424 可归因错误）。
 * @param body - fetch init.body。
 * @returns 字节；undefined 表示没有 body。
 */
async function bodyToBuffer(body: unknown): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (typeof Blob !== 'undefined' && body instanceof Blob) return Buffer.from(await body.arrayBuffer())
  throw new TypeError('direct fetch: unsupported request body type')
}

/**
 * 合并 headers（后者覆盖后者里出现的键）。
 * @param base - 初始 headers。
 * @param extra - init.headers。
 * @returns 合并后的 Headers。
 */
function mergeHeaders(base: Headers, extra: unknown): Headers {
  const merged = new Headers(base)
  if (extra === undefined || extra === null) return merged
  if (extra instanceof Headers) {
    extra.forEach((value, key) => merged.set(key, value))
    return merged
  }
  if (Array.isArray(extra)) {
    for (const pair of extra) if (Array.isArray(pair) && pair.length >= 2) merged.set(String(pair[0]), String(pair[1]))
    return merged
  }
  if (typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra as Record<string, unknown>)) {
      if (value === undefined) continue
      merged.set(key, Array.isArray(value) ? value.map(String).join(', ') : String(value))
    }
  }
  return merged
}

/** 单次直连请求的描述。 */
interface DirectRequest {
  url: URL
  method: string
  headers: Headers
  body: Buffer | undefined
  signal: AbortSignal | undefined
  redirect: RequestRedirect
}

/**
 * 把 fetch 入参转成直连请求描述。
 * @param input - fetch 第一个参数。
 * @param init - fetch 第二个参数。
 * @returns 请求描述。
 */
async function describeRequest(input: FetchInput, init?: FetchInit): Promise<DirectRequest> {
  let url: URL
  let method = 'GET'
  let headers = new Headers()
  let body: Buffer | undefined
  let signal: AbortSignal | undefined = init?.signal ?? undefined
  let redirect: RequestRedirect = init?.redirect ?? 'follow'
  if (typeof input === 'string' || input instanceof URL) {
    url = new URL(String(input))
  } else if (typeof input === 'object' && input !== null && 'url' in input) {
    const request = input as Request
    url = new URL(request.url)
    method = request.method
    headers = new Headers(request.headers)
    signal = init?.signal ?? request.signal
    redirect = init?.redirect ?? request.redirect
    if (init?.body !== undefined) body = await bodyToBuffer(init.body)
    else if (request.body !== null) body = Buffer.from(await request.arrayBuffer())
  } else {
    throw new TypeError('direct fetch: unsupported input type')
  }
  if (init?.method !== undefined) method = String(init.method).toUpperCase()
  if (init?.headers !== undefined) headers = mergeHeaders(headers, init.headers)
  if (init?.body !== undefined) body = await bodyToBuffer(init.body)
  if (init?.signal !== undefined) signal = init.signal
  return { url, method, headers, body, signal, redirect }
}

/**
 * 把 Node 的 IncomingMessage 流转成 fetch 的 Response。
 * @param incoming - Node 响应。
 * @param request - 对应请求（判断 HEAD / 无 body 状态与编码）。
 * @returns fetch Response。
 */
function toResponse(incoming: IncomingMessage, request: DirectRequest): Response {
  const status = incoming.statusCode ?? 0
  const headers = new Headers()
  for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
    try {
      headers.append(incoming.rawHeaders[index] as string, incoming.rawHeaders[index + 1] as string)
    } catch {
      // 非法 header 名/值：跳过，不让一个坏头毁掉整条响应。
    }
  }
  const noBody = request.method === 'HEAD' || status === 204 || status === 304
  if (noBody) {
    incoming.resume()
    return new Response(null, { status, statusText: incoming.statusMessage ?? '' , headers })
  }
  const encoding = (incoming.headers['content-encoding'] ?? '').toString().toLowerCase()
  let stream: Readable = incoming
  const decoder = encoding.includes('br') ? createBrotliDecompress()
    : encoding.includes('gzip') ? createGunzip()
      : encoding.includes('deflate') ? createInflate()
        : undefined
  if (decoder !== undefined) {
    stream = incoming.pipe(decoder)
    headers.delete('content-encoding')
    headers.delete('content-length')
  }
  const body = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
  return new Response(body, { status, statusText: incoming.statusMessage ?? '', headers })
}

/**
 * 发一次直连请求（不处理重定向）。
 * @param request - 请求描述。
 * @returns Node 响应流。
 */
function sendOnce(request: DirectRequest): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const headers = new Headers(request.headers)
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity')
    if (request.body !== undefined && !headers.has('content-length')) headers.set('content-length', String(request.body.length))
    const sender = request.url.protocol === 'https:' ? httpsRequest : httpRequest
    const outgoing = sender(request.url, {
      method: request.method,
      headers: Object.fromEntries(headers.entries()),
    }, resolve)
    const abort = (): void => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      outgoing.destroy(error)
      reject(error)
    }
    if (request.signal !== undefined) {
      if (request.signal.aborted) {
        abort()
        return
      }
      request.signal.addEventListener('abort', abort, { once: true })
      outgoing.once('close', () => request.signal?.removeEventListener('abort', abort))
    }
    outgoing.on('error', (error) => {
      reject(new TypeError('fetch failed', { cause: error }))
    })
    if (request.body !== undefined && request.body.length > 0) outgoing.write(request.body)
    outgoing.end()
  })
}

/** 重定向状态码。 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * 内置直连 fetch：代理不可达时用它临时绕开代理（语义对齐 Node 内置 fetch 的常用子集）。
 * @param input - fetch 第一个参数。
 * @param init - fetch 第二个参数。
 * @returns fetch Response。
 */
async function directFetch(input: FetchInput, init?: FetchInit): Promise<Response> {
  let request = await describeRequest(input, init)
  for (let hop = 0; hop <= 20; hop += 1) {
    const incoming = await sendOnce(request)
    const status = incoming.statusCode ?? 0
    if (request.redirect !== 'manual' && REDIRECT_STATUSES.has(status)) {
      const location = incoming.headers.location
      incoming.resume()
      if (location !== undefined && location !== '') {
        const next = new URL(location, request.url)
        const switchesToGet = status === 303 || ((status === 301 || status === 302) && request.method === 'POST')
        request = {
          ...request,
          url: next,
          method: switchesToGet ? 'GET' : request.method,
          body: switchesToGet ? undefined : request.body,
        }
        if (switchesToGet) {
          const headers = new Headers(request.headers)
          headers.delete('content-length')
          headers.delete('content-type')
          request = { ...request, headers }
        }
        continue
      }
    }
    return toResponse(incoming, request)
  }
  throw new TypeError('fetch failed: too many redirects')
}

/** 失败诊断文件：直连兜底也失败时落一行证据（便于区分「代理没开」与「直连被墙/被拒」）。 */
const FAILURE_LOG = ((): string => {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'szg-model-chain', 'egress-failures.log')
})()

/**
 * 记录一次「直连兜底也失败」的证据（最多保留 ~256KB，超出即重写）。
 * @param url - 目标 URL。
 * @param error - 失败原因。
 * @param init - 原始 fetch init（用于判断 body 形态等）。
 */
function recordDirectFailure(url: URL, error: unknown, init?: unknown): void {
  try {
    const cause = (error as { cause?: { code?: unknown; message?: unknown } })?.cause
    const record = {
      time: new Date().toISOString(),
      url: `${url.protocol}//${url.host}${url.pathname}`,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      causeCode: cause?.code === undefined ? undefined : String(cause.code),
      causeMessage: cause?.message === undefined ? undefined : String(cause.message),
      bodyKind: typeof (init as { body?: unknown } | undefined)?.body,
      initKeys: init !== null && typeof init === 'object' ? Object.keys(init as Record<string, unknown>).join(',') : undefined,
    }
    mkdirSync(join(FAILURE_LOG, '..'), { recursive: true })
    try {
      if (statSync(FAILURE_LOG).size > 256 * 1024) writeFileSync(FAILURE_LOG, '')
    } catch {
      // 文件不存在或读不到大小：直接追加即可。
    }
    appendFileSync(FAILURE_LOG, JSON.stringify(record) + '\n', 'utf8')
  } catch {
    // 诊断落盘失败绝不影响请求路径。
  }
}

/**
 * 合成一条「代理不可达」的可归因失败响应（仅在 `onProxyDown: 'error'` 或直连不可用时使用）。
 * @param proxyUrl - 不可达的代理端点。
 * @param url - 被拒绝的目标请求。
 * @returns 424 + 纯文本的 Response。
 */
function unreachableResponse(proxyUrl: string, url: URL): Response {
  const message = `本机代理未运行：代理端点 ${proxyUrl} 无监听（本地代理可能已退出）。`
    + `这条请求的目标 ${url.host} 按当前代理策略必须经代理，且直连兜底不可用；`
    + `直连供应商（如 DeepSeek 官方、智谱、月之暗面、方舟、本地网关）不受影响。`
    + `启动本地代理后重试即可。`
  return new Response(message, {
    status: 424,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-dsh-egress': 'proxy-unreachable',
    },
  })
}

/**
 * 安装出站代理守卫（幂等：重复调用时先由上一实例的 `ctx.effect` 还原）。
 *
 * @param ctx - 插件上下文（只用 `effect` 做自动拆卸）。
 * @param options - 守卫配置。
 * @returns 安装摘要（策略是否走代理、端点），供插件日志使用。
 */
export function installEgressGuard(ctx: EgressGuardContext, options: EgressGuardOptions = {}): {
  installed: boolean
  proxied: boolean
  endpoints: string[]
  onProxyDown: 'direct' | 'error'
} {
  const policy = resolveProxyPolicy()
  const proxied = policy.proxied
  const endpoints = [...new Set([policy.httpProxy, policy.httpsProxy].filter((value): value is string => value !== undefined))]
  const onProxyDown: 'direct' | 'error' = options.onProxyDown === 'error' ? 'error' : 'direct'
  if (options.enabled === false) return { installed: false, proxied, endpoints, onProxyDown }
  if (!proxied) return { installed: false, proxied, endpoints, onProxyDown }

  const original = globalThis.fetch
  if (typeof original !== 'function') return { installed: false, proxied, endpoints, onProxyDown }

  const timeoutMs = Math.max(50, Math.min(5000, Math.trunc(options.probeTimeoutMs ?? 250)))
  const downTtlMs = Math.max(250, Math.min(60_000, Math.trunc(options.probeCacheMs ?? 2000)))
  const log = options.log ?? ((): void => {})
  // 全局 dispatcher 切换只在生产路径启用；测试注入 directFetchImpl 时不碰宿主模块。
  const globalFailover = options.directFetchImpl === undefined
  guardLog = log
  const direct = options.directFetchImpl ?? ((input: unknown, init?: unknown) => directFetch(input as FetchInput, init as FetchInit))
  /** 告警节流：同一分钟内只写一条宿主日志，避免每次请求刷屏。 */
  let warnedAt = 0

  const warnFailover = (proxy: string, url: URL): void => {
    if (Date.now() - warnedAt <= 60_000) return
    warnedAt = Date.now()
    log('warn', `出站代理不可达（${proxy} 无监听，本地代理可能已退出）：`
      + `本应走代理的请求已自动改直连（例：${url.host}）；直连供应商不受影响。`)
  }

  const fallback = async (proxy: string, url: URL, input: FetchInput, init?: FetchInit): Promise<Response> => {
    warnFailover(proxy, url)
    if (onProxyDown === 'error') return unreachableResponse(proxy, url)
    // 直连路由有时会瞬断（例如某些直连线路偶发 ECONNRESET）：
    // 连接类错误做两次小间隔重试，仍失败才落诊断并抛错。请求 body 是 string/Buffer 时可安全重放。
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await direct(input, init)
      } catch (error) {
        lastError = error
        if (!isConnectFailure(error) || attempt >= 2) break
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)))
      }
    }
    // 直连兜底也失败：落一行诊断（区分「代理没开」「直连被墙」「body 形态不支持」），再按原错误抛出。
    recordDirectFailure(url, lastError, init)
    throw lastError
  }

  /** 代理不可达时的失败转移：优先切官方全局 dispatcher（覆盖 web_fetch 等），失败再退回本地直连实现。 */
  const failover = async (proxy: string, url: URL, input: FetchInput, init?: FetchInit): Promise<Response> => {
    if (onProxyDown === 'error') return fallback(proxy, url, input, init)
    if (globalFailover && await ensureDirectMode()) {
      try {
        return await original(input, init)
      } catch (error) {
        if (!isConnectFailure(error)) throw error
        return fallback(proxy, url, input, init)
      }
    }
    return fallback(proxy, url, input, init)
  }

  /**
   * 代理健康守护：不依赖「有没有走守卫的请求」。
   *
   * ★为什么必须常驻：官方 `web_fetch` 用自己的 undici transport，不经过 globalThis.fetch 守卫；
   *   如果只在守卫被调用时才切换全局 dispatcher，本地代理 关闭后 web_fetch 仍会先失败一次。
   *   这里用**不经缓存**的 TCP 探针定期检查：不可达 ⇒ 立即切全局直连；恢复 ⇒ 立即切回代理。
   */
  let monitorTimer: ReturnType<typeof setTimeout> | undefined
  const stopHealthMonitor = (): void => {
    if (monitorTimer !== undefined) {
      clearTimeout(monitorTimer)
      monitorTimer = undefined
    }
  }
  const probeAndSync = async (): Promise<boolean> => {
    const endpoint = endpoints[0]
    if (endpoint === undefined) return true
    const up = await probeProxy(endpoint, timeoutMs)
    probeCache.set(endpoint, { up, at: Date.now() })
    if (up && directMode) await ensureProxyMode()
    else if (!up && !directMode && onProxyDown === 'direct') await ensureDirectMode()
    return up
  }
  const scheduleHealthMonitor = (delayMs: number): void => {
    stopHealthMonitor()
    monitorTimer = setTimeout(() => {
      void (async () => {
        let up = true
        try {
          up = await probeAndSync()
        } catch {
          // 探针异常按「可达」处理：宁可留在代理链路，也不因探针抖动误切全局直连。
          up = true
        }
        scheduleHealthMonitor(up ? 10_000 : 2500)
      })()
    }, delayMs)
    ;(monitorTimer as unknown as { unref?: () => void }).unref?.()
  }

  const guard = async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    let url: URL | undefined
    let proxy: string | undefined
    try {
      url = urlOf(input)
      if (url !== undefined && (url.protocol === 'http:' || url.protocol === 'https:')) proxy = proxyForUrl(policy, url)
    } catch {
      // 判定异常：按原样放行，绝不因为守卫自己出错挡住请求。
      return original(input, init)
    }
    if (url === undefined || proxy === undefined) return original(input, init)
    // 代理可达：优先保持原链路（代理链路）；若之前切过全局直连则先恢复。
    if (await proxyIsUp(proxy, timeoutMs, downTtlMs)) {
      if (directMode) await ensureProxyMode()
      try {
        return await original(input, init)
      } catch (error) {
        // 探针有 30s 可达缓存：本地代理刚退出时第一次仍会走代理并 ECONNREFUSED。
        // 连接类失败 ⇒ 立即标记不可达并改直连重试一次。
        if (onProxyDown === 'direct' && isConnectFailure(error)) {
          probeCache.set(proxy, { up: false, at: Date.now() })
          return failover(proxy, url, input, init)
        }
        throw error
      }
    }
    return failover(proxy, url, input, init)
  }

  globalThis.fetch = guard as typeof globalThis.fetch
  ctx.effect(() => () => {
    // 只还原本实例装上去的那一层：若期间被别的包装层覆盖，保持现状不误删。
    if (globalThis.fetch === (guard as typeof globalThis.fetch)) globalThis.fetch = original
    stopHealthMonitor()
    // 拆卸时若还停在全局直连模式，恢复代理策略，把进程还原成接手前的样子。
    if (directMode) void ensureProxyMode()
  }, 'szg-model-chain:egress-guard')
  // 预热官方 http-proxy 模块：拿到与启动器同一实例时，可做全局 dispatcher 级 fail-open
  // （连官方 web_fetch 的 pinned undici transport 一起覆盖）。
  if (globalFailover) {
    void loadOfficialModule()
    // 启动即对一次账（不等第一个请求）：本地代理已关 ⇒ 立刻切全局直连；恢复 ⇒ 立刻切回代理。
    // 之后按 2.5s（不可达）/ 10s（可达）自适应轮询，`web_fetch` 这种不经过守卫的路径也覆盖。
    scheduleHealthMonitor(0)
  }

  return { installed: true, proxied, endpoints, onProxyDown }
}

/** 仅供单元测试：重置探针缓存。 */
export function __resetEgressProbeCache(): void {
  probeCache.clear()
}

/** 仅供单元测试：直接拿直连实现。 */
export const __directFetch = directFetch

// ── 全局 fail-open：切官方进程级 dispatcher（覆盖 web_fetch / MCP / 全部 undici 请求）────────
//
// 官方 `@deepseek-ai/dsh-http-proxy` 导出 `installProxyFromEnvironment(env, report)`：
// 传一个空环境就安装「直连策略」并返回 disposer（再调一次即恢复原代理策略与 dispatcher）。
// 前提：必须拿到**启动器加载的同一个模块实例**，否则它内部的 `active` 策略是空的，切换无效果。
// 判据：`proxyRouteFor(https://example.invalid/)` 返回 `proxied: true`（说明实例里装着启动器的策略）。

/** 官方模块的最小形状（只声明用到的两个导出）。 */
interface OfficialProxyModule {
  installProxyFromEnvironment: (env: unknown, report: (message: string) => void) => Promise<() => Promise<void>>
  proxyRouteFor: (url: URL) => { proxied?: boolean; proxy?: string; dispatcher?: unknown }
}

/** 探测日志（一次性，便于热加载后确认官方模块状态）。 */
function probeLogPath(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'szg-model-chain', 'egress-official-probe.log')
}

/** 写一行探测日志（失败不影响主流程）。 */
function writeProbe(value: Record<string, unknown>): void {
  try {
    const logPath = probeLogPath()
    mkdirSync(join(logPath, '..'), { recursive: true })
    appendFileSync(logPath, JSON.stringify({ time: new Date().toISOString(), ...value }) + '\n', 'utf8')
  } catch {
    // 探测日志失败不影响主流程。
  }
}

/** 插件安装时注入的日志函数（全局切换也会用到）。 */
let guardLog: (level: 'info' | 'warn' | 'error', message: string) => void = (): void => {}

/** 官方模块加载结果（只加载一次）。 */
let officialModulePromise: Promise<OfficialProxyModule | undefined> | undefined
/** 是否拿到了「装着启动器策略」的同一实例。 */
let officialSameInstance = false
/** 处于直连模式时，用于恢复原代理策略的 disposer。 */
let proxyRestore: (() => Promise<void>) | undefined
/** 当前是否处于「全局直连」模式。 */
let directMode = false
/** 切换串行化队列：避免并发请求同时切 dispatcher/恢复。 */
let switchQueue: Promise<unknown> = Promise.resolve()

/**
 * 串行执行一次 dispatcher 切换。
 * @param task - 要执行的任务。
 * @returns 任务结果。
 */
function enqueueSwitch<T>(task: () => Promise<T>): Promise<T> {
  const next = switchQueue.then(task, task)
  switchQueue = next.catch(() => undefined)
  return next
}

/**
 * 加载官方 http-proxy 模块，并判断是否与启动器同实例。
 * @returns 可用时返回模块；不同实例或 import 失败返回 undefined。
 */
function loadOfficialModule(): Promise<OfficialProxyModule | undefined> {
  if (officialModulePromise === undefined) {
    officialModulePromise = (async () => {
      try {
        const module = (await import('@deepseek-ai/dsh-http-proxy')) as unknown as OfficialProxyModule
        const route = module.proxyRouteFor(new URL('https://example.invalid/'))
        officialSameInstance = route.proxied === true
        writeProbe({
          ok: true,
          sameInstance: officialSameInstance,
          proxied: route.proxied,
          hasDispatcher: route.dispatcher !== undefined,
          keys: Object.keys(module as unknown as Record<string, unknown>),
        })
        return officialSameInstance ? module : undefined
      } catch (error) {
        writeProbe({ ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
        return undefined
      }
    })()
  }
  return officialModulePromise
}

/**
 * 切入「全局直连」：把进程级 dispatcher 换成直连策略（服务端仍可恢复）。
 * @returns 是否切换成功（官方模块不可用时返回 false，调用方退回本地直连实现）。
 */
async function ensureDirectMode(): Promise<boolean> {
  return enqueueSwitch(async () => {
    if (directMode) return true
    const module = await loadOfficialModule()
    if (module === undefined) return false
    try {
      const restore = await module.installProxyFromEnvironment(new Map(), (message) => guardLog('warn', message))
      const route = module.proxyRouteFor(new URL('https://example.invalid/'))
      if (route.proxied === true) {
        // 不同实例：切换没有真正生效，撤回并让调用方走本地直连实现。
        try {
          await restore()
        } catch {
          // 撤回失败也不影响：未生效的 disposer 是幂等的。
        }
        return false
      }
      proxyRestore = restore
      directMode = true
      guardLog('warn', '代理不可达：全局出网已切直连（web_fetch / MCP / 全部 fetch 一并生效）')
      return true
    } catch (error) {
      guardLog('warn', `全局切直连失败（退回本地直连实现）：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  })
}

/**
 * 恢复「全局代理」链路（本地代理重新可用时调用）。
 * @returns 是否恢复成功。
 */
async function ensureProxyMode(): Promise<boolean> {
  return enqueueSwitch(async () => {
    if (!directMode) return true
    const restore = proxyRestore
    proxyRestore = undefined
    directMode = false
    try {
      await restore?.()
      guardLog('info', '代理恢复：全局出网已回到代理链路')
      return true
    } catch (error) {
      guardLog('warn', `恢复代理策略失败（保持直连）：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  })
}

/**
 * 探测官方 `@deepseek-ai/dsh-http-proxy` 是否能在运行时被本插件 import。
 * （保留给测试/诊断：触发一次加载并返回结果。）
 * @returns 能否做全局切换。
 */
export async function __probeOfficialProxyModule(): Promise<boolean> {
  return (await loadOfficialModule()) !== undefined
}
