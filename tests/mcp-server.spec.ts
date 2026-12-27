import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configFromEnv, createMcpServer, loadConfigFile, parseConfigArg } from '../src/mcp-server.ts'
import type { ResolvedConfig } from '../src/types.ts'
import { FAST_DELAYS, fixture, mockResponse } from './helpers/mock-response.ts'

const LINK_REDIRECT_HTML = fixture('link-redirect.html')
const SEARCH_PAGE_HTML = fixture('search-page.html')
const ALBUM_API_JSON = fixture('album-api.json')

/** 零延迟基线自 FAST_DELAYS 派生,新增延迟参数无需再逐 spec 同步。 */
const FAST_CONFIG: Partial<ResolvedConfig> = {
  requestTimeoutMs: 5000,
  ...FAST_DELAYS,
}

/** 用 InMemoryTransport 连接一个真实 client 与被测 server。 */
async function connectPair(): Promise<Client> {
  const server = createMcpServer(FAST_CONFIG)
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  return client
}

/** 取 CallToolResult 首个 text 内容块;错误分支可能没有 content,返回空串。 */
function firstText(res: unknown): string {
  const content = (res as { content?: unknown }).content
  const blocks = (content ?? []) as { type: string; text: string }[]
  return blocks[0]?.text ?? ''
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createMcpServer', () => {
  it('listTools 暴露 5 个工具,名称与必填参数和 dsh 入口一致', async () => {
    const client = await connectPair()

    const { tools } = await client.listTools()
    const byName = new Map(tools.map(tool => [tool.name, tool]))

    expect([...byName.keys()]).toEqual(['weixin_search', 'weixin_search_all', 'get_weixin_album_articles', 'get_weixin_article_content', 'resolve_weixin_links'])
    expect(byName.get('weixin_search')?.inputSchema).toMatchObject({ type: 'object', required: ['query'] })
    expect(byName.get('weixin_search_all')?.inputSchema).toMatchObject({ type: 'object', required: ['query'] })
    expect(byName.get('get_weixin_album_articles')?.inputSchema).toMatchObject({ type: 'object', required: ['album_url'] })
    expect(byName.get('get_weixin_article_content')?.inputSchema).toMatchObject({ type: 'object', required: ['real_url'] })
    expect(byName.get('resolve_weixin_links')?.inputSchema).toMatchObject({ type: 'object', required: ['links'] })
  })

  it('callTool weixin_search 返回 JSON 序列化的结果行', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 会话预热(首页)
      .mockResolvedValueOnce(mockResponse({ body: SEARCH_PAGE_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
    const client = await connectPair()

    const res = await client.callTool({ name: 'weixin_search', arguments: { query: '测试关键词' } })
    const parsed = JSON.parse(firstText(res)) as { results: unknown[]; blocked: boolean }

    expect(parsed.blocked).toBe(false)
    expect(parsed.results).toHaveLength(3)
  })

  it('callTool resolve_weixin_links 批量还原真实链接', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 会话预热(首页)
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
    const client = await connectPair()

    const res = await client.callTool({
      name: 'resolve_weixin_links',
      arguments: { links: ['https://weixin.sogou.com/link?url=a', '/link?url=b'] },
    })
    const parsed = JSON.parse(firstText(res)) as { results: Array<{ real_url: string }> }

    expect(parsed.results).toHaveLength(2)
    expect(parsed.results.every(row => row.real_url.startsWith('https://mp.weixin.qq.com/'))).toBe(true)
    // 1 次共享预热 + 2 次链接解析。
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('callTool resolve_weixin_links 跳过非搜狗域链接', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
    const client = await connectPair()

    const res = await client.callTool({
      name: 'resolve_weixin_links',
      arguments: { links: ['https://example.com/a', 'https://weixin.sogou.com/link?url=b'] },
    })
    const parsed = JSON.parse(firstText(res)) as { results: Array<{ real_url: string }> }

    expect(parsed.results[0]?.real_url).toBe('')
    expect(parsed.results[1]?.real_url.startsWith('https://mp.weixin.qq.com/')).toBe(true)
    // 1 次预热 + 仅 1 次合法链接的解析。
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('callTool get_weixin_article_content 对无效链接返回失败说明字符串', async () => {
    const client = await connectPair()

    const res = await client.callTool({ name: 'get_weixin_article_content', arguments: { real_url: '' } })

    expect(firstText(res)).toBe('获取文章内容失败: 未拿到有效的微信公众号文章链接')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('callTool get_weixin_album_articles 返回合集列表 JSON,且无需会话预热', async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ url: 'https://mp.weixin.qq.com/mp/appmsgalbum', body: ALBUM_API_JSON }),
    )
    const client = await connectPair()

    const res = await client.callTool({
      name: 'get_weixin_album_articles',
      arguments: {
        album_url:
          'https://mp.weixin.qq.com/mp/appmsgalbum?action=getalbum&__biz=MzI0NTU3NTc5Ng==&album_id=4482506796406177793',
      },
    })
    const parsed = JSON.parse(firstText(res)) as { album_title: string; has_more: boolean; articles: unknown[] }

    expect(parsed.album_title).toBe('智能体设计模式')
    expect(parsed.has_more).toBe(true)
    expect(parsed.articles).toHaveLength(3)
    // 合集接口匿名公开,无会话预热,仅 1 次请求。
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('callTool get_weixin_album_articles 游标不成对返回错误说明', async () => {
    const client = await connectPair()

    const res = await client.callTool({
      name: 'get_weixin_album_articles',
      arguments: {
        album_url: 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=x&album_id=y',
        begin_msgid: '1',
      },
    })
    const parsed = JSON.parse(firstText(res)) as { error?: string }

    expect(parsed.error).toContain('成对')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('callTool count 超上限自动钳制为 100 而非拒参', async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ url: 'https://mp.weixin.qq.com/mp/appmsgalbum', body: ALBUM_API_JSON }),
    )
    const client = await connectPair()

    const res = await client.callTool({
      name: 'get_weixin_album_articles',
      arguments: {
        album_url: 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=x&album_id=y',
        count: 500,
      },
    })
    const parsed = JSON.parse(firstText(res)) as { articles: unknown[] }

    expect(res.isError).toBeUndefined()
    expect(parsed.articles).toHaveLength(3)
    const u = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(u.searchParams.get('count')).toBe('100')
  })

  it('参数校验:缺少必填 query 时返回 isError 而非抛出异常', async () => {
    const client = await connectPair()

    const res = await client.callTool({ name: 'weixin_search', arguments: {} })

    expect(res.isError).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('MCP 入口配置', () => {
  let cfgDir: string

  beforeEach(() => {
    cfgDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-cfg-'))
  })

  afterEach(() => {
    rmSync(cfgDir, { recursive: true, force: true })
  })

  /** 在临时目录写一份配置文件,返回其路径。 */
  function writeTmpConfig(content: string): string {
    const path = join(cfgDir, 'config.json')
    writeFileSync(path, content, 'utf8')
    return path
  }

  it('configFromEnv 未设置变量时不产生覆盖', () => {
    expect(configFromEnv({})).toEqual({})
  })

  it('configFromEnv 驼峰字段映射 WECHAT_MP_SEARCH_* 变量', () => {
    const overrides = configFromEnv({
      WECHAT_MP_SEARCH_PAGE_DELAY_MS: '1500',
      WECHAT_MP_SEARCH_MAX_PAGES: '50',
      WECHAT_MP_SEARCH_USER_AGENT: 'Mozilla/5.0 TestAgent',
    })

    expect(overrides).toEqual({ pageDelayMs: 1500, maxPages: 50, userAgent: 'Mozilla/5.0 TestAgent' })
  })

  it('configFromEnv 空串视为未设置', () => {
    expect(configFromEnv({ WECHAT_MP_SEARCH_PAGE_DELAY_MS: '', WECHAT_MP_SEARCH_USER_AGENT: '' })).toEqual({})
  })

  it('configFromEnv 非数值字符串产出 NaN,由 resolveConfig 钳制回退默认', () => {
    expect(configFromEnv({ WECHAT_MP_SEARCH_MAX_PAGES: 'abc' })).toEqual({ maxPages: Number.NaN })
  })

  it('parseConfigArg 支持 --config path 与 --config=path', () => {
    expect(parseConfigArg(['--config', '/tmp/a.json'])).toBe('/tmp/a.json')
    expect(parseConfigArg(['--config=/tmp/b.json'])).toBe('/tmp/b.json')
    expect(parseConfigArg([])).toBeUndefined()
  })

  it('parseConfigArg 缺少路径值时抛错', () => {
    expect(() => parseConfigArg(['--config'])).toThrow('--config 需要一个 JSON 配置文件路径')
  })

  it('loadConfigFile 缺省字段经 Config 校验填默认值', () => {
    const path = writeTmpConfig(JSON.stringify({ requestTimeoutMs: 20000 }))

    expect(loadConfigFile(path)).toMatchObject({ requestTimeoutMs: 20000, maxPages: 30 })
  })

  it('loadConfigFile 文件不存在时报错带路径', () => {
    expect(() => loadConfigFile(join(cfgDir, 'missing.json'))).toThrow('无法读取配置文件')
  })

  it('loadConfigFile 非法 JSON 报语法错误', () => {
    const path = writeTmpConfig('{oops')

    expect(() => loadConfigFile(path)).toThrow('不是合法 JSON')
  })

  it('loadConfigFile schema 校验失败时报校验错误', () => {
    const path = writeTmpConfig(JSON.stringify({ requestTimeoutMs: 0 }))

    expect(() => loadConfigFile(path)).toThrow('校验失败')
  })
})
