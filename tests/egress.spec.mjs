/**
 * 出站代理守卫（`src/egress.ts`）规格：路由判定 + 直连兜底 + 内置直连实现。
 *
 * 覆盖三件事：
 * 1. **路由判定与官方 `dsh-http-proxy` 同口径**：no_proxy 后缀/端口、loopback、
 *    `*`、HTTPS 回落 HTTP 代理、SOCKS 被拒后直连；
 * 2. **守卫决策**：代理可达 ⇒ 原链路；代理不可达 ⇒ 直连兜底（默认）；探针说通但真实请求
 *    连接失败 ⇒ 立即切直连重试；`onProxyDown: 'error'` ⇒ 424 可归因；直连 URL / loopback 放行；
 * 3. **内置直连实现**：JSON、流式分块、gzip 解压、重定向、POST body、AbortSignal。
 *
 * 跑法：`node tests/egress.spec.mjs`（run-all 会经 with-hooks 统一跑）。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { __directFetch, __resetEgressProbeCache, installEgressGuard, proxyForUrl, resolveProxyPolicy } from '../src/egress.ts'
import { classifyFailure } from '../src/chain.ts'

/** 临时设置代理环境变量，返回还原函数（规格之间不串味）。 */
function withProxyEnv(values) {
  const names = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY']
  const saved = new Map(names.map((name) => [name, process.env[name]]))
  const clear = () => {
    for (const name of names) delete process.env[name]
  }
  clear()
  for (const [name, value] of Object.entries(values)) process.env[name] = value
  return () => {
    clear()
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value
  }
}

/** 暂时接管 globalThis.fetch，返回 `{ calls, restore }`。 */
function stubFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input)
    calls.push(url)
    return handler(url, init)
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

/** 造一个插件上下文的 `effect` 假实现：收集拆卸函数。 */
function fakeCtx() {
  const disposers = []
  return {
    disposers,
    effect: (execute) => {
      disposers.push(execute())
    },
  }
}

/** 起一个本地 HTTP 服务，返回 `{ url, close }`。 */
async function serve(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 起一个只接受连接、不回话的 TCP 服务，充当「代理可达」。 */
async function tcpProxy() {
  const server = createTcpServer(() => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    proxy: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 安装守卫并返回拆卸函数。 */
function install(options) {
  const ctx = fakeCtx()
  const summary = installEgressGuard(ctx, options)
  return { summary, dispose: () => { for (const fn of ctx.disposers) fn() } }
}

// ── 1. 路由判定（与官方同口径） ────────────────────────────────────────────

test('https 走 HTTPS_PROXY，no_proxy 后缀放行且 loopback 恒直连', () => {
  const restore = withProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'api.deepseek.com,open.bigmodel.cn' })
  try {
    const policy = resolveProxyPolicy()
    assert.equal(policy.proxied, true)
    assert.equal(proxyForUrl(policy, new URL('https://example.invalid/zen/go/v1/models')), 'http://127.0.0.1:7897')
    assert.equal(proxyForUrl(policy, new URL('https://api.deepseek.com/chat')), undefined, 'NO_PROXY 后缀命中')
    assert.equal(proxyForUrl(policy, new URL('https://sub.api.deepseek.com/')), undefined, '子域同样命中后缀')
    assert.equal(proxyForUrl(policy, new URL('https://deepseek.com/')), 'http://127.0.0.1:7897', '父域不因后缀条目而放行')
    assert.equal(proxyForUrl(policy, new URL('http://127.0.0.1:50502/')), undefined, 'loopback 恒直连')
    assert.equal(proxyForUrl(policy, new URL('http://localhost:11434/api/tags')), undefined, 'localhost 直连')
  } finally {
    restore()
  }
})

test('HTTPS 无自己的变量时回落 HTTP 代理；ALL_PROXY 兜底 http', () => {
  const restore1 = withProxyEnv({ HTTP_PROXY: 'http://127.0.0.1:7897' })
  try {
    assert.equal(proxyForUrl(resolveProxyPolicy(), new URL('https://example.invalid/')), 'http://127.0.0.1:7897')
  } finally {
    restore1()
  }
  const restore2 = withProxyEnv({ ALL_PROXY: 'http://127.0.0.1:7999' })
  try {
    const policy = resolveProxyPolicy()
    assert.equal(proxyForUrl(policy, new URL('http://example.com/')), 'http://127.0.0.1:7999')
    assert.equal(proxyForUrl(policy, new URL('https://example.com/')), 'http://127.0.0.1:7999')
  } finally {
    restore2()
  }
})

test('no_proxy 可带端口；* 放行全部；SOCKS 被拒后该 scheme 直连', () => {
  const restore1 = withProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'example.com:8443' })
  try {
    const policy = resolveProxyPolicy()
    assert.equal(proxyForUrl(policy, new URL('https://example.com:8443')), undefined, '端口命中放行')
    assert.equal(proxyForUrl(policy, new URL('https://example.com')), 'http://127.0.0.1:7897', '端口不同仍走代理')
  } finally {
    restore1()
  }
  const restore2 = withProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: '*' })
  try {
    assert.equal(proxyForUrl(resolveProxyPolicy(), new URL('https://example.invalid/')), undefined)
  } finally {
    restore2()
  }
  const restore3 = withProxyEnv({ HTTPS_PROXY: 'socks5://127.0.0.1:7897' })
  try {
    const policy = resolveProxyPolicy()
    assert.equal(policy.proxied, false, 'SOCKS 不被支持 ⇒ 视为无代理')
    assert.equal(proxyForUrl(policy, new URL('https://example.invalid/')), undefined)
  } finally {
    restore3()
  }
})

// ── 2. 守卫决策 ────────────────────────────────────────────────────────────

test('代理不可达 ⇒ 走直连兜底（不再返回 424）', async () => {
  __resetEgressProbeCache()
  const restoreEnv = withProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'api.deepseek.com' })
  const stub = stubFetch(() => new Response('proxy-ok', { status: 200 }))
  const directCalls = []
  try {
    const { summary, dispose } = install({
      probeTimeoutMs: 250,
      probeCacheMs: 500,
      directFetchImpl: async (input) => {
        directCalls.push(String(input))
        return new Response('direct-ok', { status: 200 })
      },
    })
    try {
      assert.equal(summary.installed, true)
      assert.equal(summary.onProxyDown, 'direct')
      const response = await globalThis.fetch('https://example.invalid/zen/go/v1/models')
      assert.equal(await response.text(), 'direct-ok', '代理不可达时应走直连兜底')
      assert.equal(stub.calls.length, 0, '代理不可达时不再打到代理路径')
      assert.equal(directCalls.length, 1)
      assert.match(directCalls[0], /example\.invalid/)

      // 直连供应商（NO_PROXY）原样放行。
      const passthrough = await globalThis.fetch('https://api.deepseek.com/chat')
      assert.equal(await passthrough.text(), 'proxy-ok')
    } finally {
      dispose()
    }
  } finally {
    stub.restore()
    restoreEnv()
  }
})

test('代理可达 ⇒ 保持原链路（代理路径）', async () => {
  __resetEgressProbeCache()
  const { proxy, close } = await tcpProxy()
  const restoreEnv = withProxyEnv({ HTTPS_PROXY: proxy })
  const stub = stubFetch(() => new Response('proxy-ok', { status: 200 }))
  const directCalls = []
  try {
    const { dispose } = install({
      probeTimeoutMs: 250,
      directFetchImpl: async () => {
        directCalls.push('direct')
        return new Response('direct-ok', { status: 200 })
      },
    })
    try {
      const response = await globalThis.fetch('https://example.invalid/')
      assert.equal(await response.text(), 'proxy-ok')
      assert.equal(stub.calls.length, 1)
      assert.equal(directCalls.length, 0)
    } finally {
      dispose()
    }
  } finally {
    stub.restore()
    restoreEnv()
    await close()
  }
})

test('探针说通但真实请求连接失败 ⇒ 立即切直连重试（不等缓存过期）', async () => {
  __resetEgressProbeCache()
  const { proxy, close } = await tcpProxy()
  const restoreEnv = withProxyEnv({ HTTPS_PROXY: proxy })
  const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
  const stub = stubFetch(() => { throw refused })
  const directCalls = []
  try {
    const { dispose } = install({
      probeTimeoutMs: 250,
      directFetchImpl: async () => {
        directCalls.push('direct')
        return new Response('direct-ok', { status: 200 })
      },
    })
    try {
      const response = await globalThis.fetch('https://example.invalid/')
      assert.equal(await response.text(), 'direct-ok', '连接失败后应直连重试')
      assert.equal(stub.calls.length, 1, '先尝试了一次代理路径')
      assert.equal(directCalls.length, 1)
    } finally {
      dispose()
    }
  } finally {
    stub.restore()
    restoreEnv()
    await close()
  }
})

test('onProxyDown=error ⇒ 424 可归因文案（保留旧行为）', async () => {
  __resetEgressProbeCache()
  const restoreEnv = withProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:1' })
  const stub = stubFetch(() => new Response('proxy-ok', { status: 200 }))
  try {
    const { dispose } = install({ probeTimeoutMs: 250, onProxyDown: 'error' })
    try {
      const response = await globalThis.fetch('https://example.invalid/')
      assert.equal(response.status, 424)
      assert.equal(response.headers.get('x-dsh-egress'), 'proxy-unreachable')
      const text = await response.text()
      assert.match(text, /本机代理未运行/)
      assert.match(text, /直连供应商.*不受影响/)
    } finally {
      dispose()
    }
  } finally {
    stub.restore()
    restoreEnv()
  }
})

test('无代理策略时不安装守卫', () => {
  const restoreEnv = withProxyEnv({})
  try {
    const { summary } = install({})
    assert.equal(summary.installed, false)
    assert.equal(summary.proxied, false)
  } finally {
    restoreEnv()
  }
})

// ── 3. 内置直连实现 ────────────────────────────────────────────────────────

test('直连实现：JSON 响应', async () => {
  const server = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, method: req.method }))
  })
  try {
    const response = await __directFetch(`${server.url}/json`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, method: 'GET' })
  } finally {
    await server.close()
  }
})

test('直连实现：流式分块响应可逐块读取', async () => {
  const server = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: one\n\n')
    setTimeout(() => {
      res.write('data: two\n\n')
      res.end()
    }, 20)
  })
  try {
    const response = await __directFetch(`${server.url}/stream`)
    const text = await response.text()
    assert.equal(text, 'data: one\n\ndata: two\n\n')
  } finally {
    await server.close()
  }
})

test('直连实现：gzip 响应自动解压', async () => {
  const payload = JSON.stringify({ message: '压缩内容' })
  const server = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
    res.end(gzipSync(Buffer.from(payload, 'utf8')))
  })
  try {
    const response = await __directFetch(`${server.url}/gzip`)
    assert.equal(await response.text(), payload)
  } finally {
    await server.close()
  }
})

test('直连实现：跟随重定向（303 改 GET）', async () => {
  const server = await serve((req, res) => {
    if (req.url === '/start') {
      res.writeHead(303, { location: '/final' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`final:${req.method}`)
  })
  try {
    const response = await __directFetch(`${server.url}/start`, { method: 'POST', body: 'x=1' })
    assert.equal(await response.text(), 'final:GET')
  } finally {
    await server.close()
  }
})

test('直连实现：POST body 原样送达', async () => {
  const server = await serve((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(Buffer.concat(chunks).toString('utf8'))
    })
  })
  try {
    const response = await __directFetch(`${server.url}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '你好' }),
    })
    assert.equal(await response.text(), JSON.stringify({ prompt: '你好' }))
  } finally {
    await server.close()
  }
})

test('直连实现：AbortSignal 取消', async () => {
  const server = await serve(() => { /* 永不响应 */ })
  try {
    const controller = new AbortController()
    const pending = __directFetch(`${server.url}/hang`, { signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    await assert.rejects(pending, (error) => {
      assert.equal(error.name, 'AbortError')
      return true
    })
  } finally {
    await server.close()
  }
})

// ── 4. 失败分类（424 路径仍可归因） ────────────────────────────────────────

test('失败分类：代理不可达文案 ⇒ unknown（不重试、不降级）', () => {
  const classification = classifyFailure({
    code: 'PI_AI_ERROR',
    message: '本机代理未运行：代理端点 http://127.0.0.1:7897 无监听（本地代理可能已退出）。'
      + '这条请求的目标 example.invalid 按当前代理策略必须经代理，且直连兜底不可用；直连供应商不受影响。',
  })
  assert.equal(classification.kind, 'unknown')
  assert.equal(classification.failover, false)
  assert.match(classification.reason, /本机代理未运行/)
  assert.equal(classification.scope, 'none')
})
