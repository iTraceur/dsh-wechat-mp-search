import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMcpServer } from '../src/mcp-server.ts'
import type { ResolvedConfig } from '../src/types.ts'
import { fixture, mockResponse } from './helpers/mock-response.ts'

const LINK_REDIRECT_HTML = fixture('link-redirect.html')
const SEARCH_PAGE_HTML = fixture('search-page.html')

/** 压低各延迟参数,让走抖动限速路径的用例保持毫秒级耗时。 */
const FAST_CONFIG: Partial<ResolvedConfig> = {
  requestTimeoutMs: 5000,
  linkDelayMs: 0,
  linkDelayJitterMs: 0,
  pageDelayMs: 0,
  pageDelayJitterMs: 0,
  retryDelayMs: 0,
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
  it('listTools 暴露 4 个工具,名称与必填参数和 dsh 入口一致', async () => {
    const client = await connectPair()

    const { tools } = await client.listTools()
    const byName = new Map(tools.map(tool => [tool.name, tool]))

    expect([...byName.keys()]).toEqual(['weixin_search', 'weixin_search_all', 'get_weixin_article_content', 'resolve_weixin_links'])
    expect(byName.get('weixin_search')?.inputSchema).toMatchObject({ type: 'object', required: ['query'] })
    expect(byName.get('weixin_search_all')?.inputSchema).toMatchObject({ type: 'object', required: ['query'] })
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

  it('参数校验:缺少必填 query 时返回 isError 而非抛出异常', async () => {
    const client = await connectPair()

    const res = await client.callTool({ name: 'weixin_search', arguments: {} })

    expect(res.isError).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
