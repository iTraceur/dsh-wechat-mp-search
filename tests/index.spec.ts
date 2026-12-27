import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../src/index.ts'
import { FAST_DELAYS, fixture, mockResponse, REAL_URL } from './helpers/mock-response.ts'

/**
 * 构造一个只满足 `apply()` 实际用到的接口子集的假 Context。
 * `defineTool` 本身不 mock,真实执行其 schema 编译与校验逻辑,
 * 借此确认各工具的 `parameters`/`output.schema` 均通过 dsh-tools 的编译期检查。
 */
function createFakeContext(): { ctx: Context; register: ReturnType<typeof vi.fn> } {
  const register = vi.fn((_definition: ToolDefinition) => () => {})
  const ctx = { tools: { register } } as unknown as Context
  return { ctx, register }
}

/**
 * 注册并取回指定工具的定义;延迟参数统一压平,额外配置经 `config` 覆盖。
 * @param name - 工具名。
 * @param config - 追加/覆盖的插件配置。
 * @returns 已注册的工具定义。
 */
function getTool(name: string, config: Config = {}): ToolDefinition {
  const { ctx, register } = createFakeContext()
  apply(ctx, { ...FAST_DELAYS, ...config })
  const definitions = register.mock.calls.map(call => call[0] as ToolDefinition)
  const definition = definitions.find(def => def.name === name)
  if (definition === undefined) throw new Error(`${name} 未注册`)
  return definition
}

describe('apply', () => {
  it('注册 5 个工具,名称与参数字段名和原 Python MCP 保持一致', () => {
    const { ctx, register } = createFakeContext()

    expect(() => { apply(ctx, {}) }).not.toThrow()

    expect(register).toHaveBeenCalledTimes(5)
    const definitions = register.mock.calls.map(call => call[0] as ToolDefinition)
    const byName = new Map(definitions.map(def => [def.name, def]))

    expect([...byName.keys()]).toEqual(['weixin_search', 'weixin_search_all', 'get_weixin_album_articles', 'get_weixin_article_content', 'resolve_weixin_links'])

    const search = byName.get('weixin_search')
    expect(search?.parameters).toMatchObject({
      type: 'object',
      properties: {
        query: expect.objectContaining({ type: 'string' }),
        page: expect.objectContaining({ type: 'integer' }),
      },
      required: ['query'],
    })

    const searchAll = byName.get('weixin_search_all')
    expect(searchAll?.parameters).toMatchObject({
      type: 'object',
      properties: {
        query: expect.objectContaining({ type: 'string' }),
        max_pages: expect.objectContaining({ type: 'integer' }),
      },
      required: ['query'],
    })

    const album = byName.get('get_weixin_album_articles')
    expect(album?.parameters).toMatchObject({
      type: 'object',
      properties: {
        album_url: expect.objectContaining({ type: 'string' }),
        count: expect.objectContaining({ type: 'integer' }),
        begin_msgid: expect.objectContaining({ type: 'string' }),
        begin_itemidx: expect.objectContaining({ type: 'string' }),
      },
      required: ['album_url'],
    })

    const article = byName.get('get_weixin_article_content')
    expect(article?.parameters).toMatchObject({
      type: 'object',
      properties: {
        real_url: expect.objectContaining({ type: 'string' }),
        referer: expect.objectContaining({ type: 'string' }),
      },
      required: ['real_url'],
    })

    const resolve = byName.get('resolve_weixin_links')
    expect(resolve?.parameters).toMatchObject({
      type: 'object',
      properties: {
        links: expect.objectContaining({ type: 'array' }),
      },
      required: ['links'],
    })
  })

  it('搜索类工具的输出 schema 中所有 object 节点均显式声明 additionalProperties: false', () => {
    const { ctx, register } = createFakeContext()
    apply(ctx, {})
    const definitions = register.mock.calls.map(call => call[0] as ToolDefinition)
    const byName = new Map(definitions.map(def => [def.name, def]))

    const outputSchema = byName.get('weixin_search')?.output.schema as Record<string, unknown>
    expect(outputSchema).toMatchObject({ type: 'object', additionalProperties: false })
    const properties = outputSchema.properties as Record<string, unknown>
    // 失败原因字段必须声明,否则 additionalProperties: false 会把它判为非法输出。
    expect(properties.error).toMatchObject({ type: 'string' })
    const resultsItems = (properties.results as { items: Record<string, unknown> }).items
    expect(resultsItems).toMatchObject({ type: 'object', additionalProperties: false })
  })

  it('未传配置时使用默认值,不抛异常', () => {
    const { ctx } = createFakeContext()
    expect(() => { apply(ctx, undefined) }).not.toThrow()
  })
})

describe('Config 校验', () => {
  it('低于下界的数值配置被拒绝(fail fast)', () => {
    expect(() => { Config({ requestTimeoutMs: 0 }) }).toThrow()
    expect(() => { Config({ linkDelayMs: -1 }) }).toThrow()
    expect(() => { Config({ maxPages: -1 }) }).toThrow()
    expect(() => { Config({ maxSearchAttempts: 0 }) }).toThrow()
    expect(() => { Config({ articleCacheCapacity: -1 }) }).toThrow()
  })

  it('合法空配置通过校验并填充默认值', () => {
    expect(Config({})).toMatchObject({ maxPages: 30, requestTimeoutMs: 15_000 })
  })
})

describe('weixin_search_all 的 max_pages 硬上限', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  /** 单行结果的搜索页:每页触发 1 次搜索请求 + 1 次链接解析请求。 */
  const ONE_ROW_SEARCH_HTML = `
<a href="/link?url=xyz" id="sogou_vr_11002601_title_0">单条标题</a>
<span class="s2">2024-05-01</span>
`
  const LINK_REDIRECT_HTML = fixture('link-redirect.html')

  beforeEach(() => {
    fetchMock = vi.fn(async (input: string | URL) =>
      String(input) === 'https://weixin.sogou.com/'
        ? mockResponse({ body: '' }) // 会话预热(首页)
        : String(input).includes('/link')
          ? mockResponse({ body: LINK_REDIRECT_HTML })
          : mockResponse({ body: ONE_ROW_SEARCH_HTML }),
    )
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const exec = { signal: new AbortController().signal } as unknown as ToolRunContext

  describe('resolve_weixin_links', () => {
    it('批量还原:预热一次共享会话,逐条解析返回真实链接', async () => {
      const resolve = getTool('resolve_weixin_links')

      const result = await resolve.execute(
        { links: ['https://weixin.sogou.com/link?url=a', '/link?url=b'] },
        exec,
      ) as { results: Array<{ link: string; real_url: string }> }

      expect(result.results).toEqual([
        { link: 'https://weixin.sogou.com/link?url=a', real_url: REAL_URL },
        { link: 'https://weixin.sogou.com/link?url=b', real_url: REAL_URL },
      ])
      // 1 次共享预热 + 2 次链接解析。
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('非搜狗域链接直接返回空串,不发起解析请求', async () => {
      const resolve = getTool('resolve_weixin_links')

      const result = await resolve.execute(
        { links: ['https://example.com/article', '/link?url=b'] },
        exec,
      ) as { results: Array<{ link: string; real_url: string }> }

      expect(result.results[0]).toEqual({ link: 'https://example.com/article', real_url: '' })
      expect(result.results[1]?.real_url).not.toBe('')
      // 1 次预热 + 仅 1 次合法链接的解析。
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('get_weixin_album_articles', () => {
    it('合集列表:公开接口无需预热,单次请求返回解析后的文章列表', async () => {
      fetchMock.mockImplementation(async () =>
        mockResponse({ url: 'https://mp.weixin.qq.com/mp/appmsgalbum', body: fixture('album-api.json') }),
      )
      const album = getTool('get_weixin_album_articles')

      const result = await album.execute(
        {
          album_url:
            'https://mp.weixin.qq.com/mp/appmsgalbum?action=getalbum&__biz=MzI0NTU3NTc5Ng==&album_id=4482506796406177793',
        },
        exec,
      ) as { album_title: string; has_more: boolean; articles: unknown[] }

      expect(result.album_title).toBe('智能体设计模式')
      expect(result.has_more).toBe(true)
      expect(result.articles).toHaveLength(3)
      // 合集接口匿名公开,无会话预热,仅 1 次请求。
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('翻页游标不成对返回错误说明,不发起请求', async () => {
      const album = getTool('get_weixin_album_articles')

      const result = await album.execute(
        { album_url: 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=x&album_id=y', begin_msgid: '1' },
        exec,
      ) as { error?: string }

      expect(result.error).toContain('成对')
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('count=0 钳制为下界 1(DSL 无 minimum,下界由工具层保证)', async () => {
      fetchMock.mockImplementation(async () =>
        mockResponse({ url: 'https://mp.weixin.qq.com/mp/appmsgalbum', body: fixture('album-api.json') }),
      )
      const album = getTool('get_weixin_album_articles')

      await album.execute(
        { album_url: 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=x&album_id=y', count: 0 },
        exec,
      )

      const u = new URL(String(fetchMock.mock.calls[0]?.[0]))
      expect(u.searchParams.get('count')).toBe('1')
    })

    it('count 超上限钳制为 100', async () => {
      fetchMock.mockImplementation(async () =>
        mockResponse({ url: 'https://mp.weixin.qq.com/mp/appmsgalbum', body: fixture('album-api.json') }),
      )
      const album = getTool('get_weixin_album_articles')

      await album.execute(
        { album_url: 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=x&album_id=y', count: 500 },
        exec,
      )

      const u = new URL(String(fetchMock.mock.calls[0]?.[0]))
      expect(u.searchParams.get('count')).toBe('100')
    })
  })

  it('args.max_pages 无法突破插件配置的 maxPages 硬上限', async () => {
    const searchAll = getTool('weixin_search_all', { maxPages: 2 })

    const result = await searchAll.execute({ query: '测试关键词', max_pages: 100 }, exec) as { blocked: boolean }

    expect(result.blocked).toBe(false)
    // maxPages 硬上限为 2:即便请求 100 页,也只执行 2 页,
    // 1 次共享预热 + 每页(1 次搜索 + 1 次链接解析)= 共 5 次底层请求。
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('args.max_pages 小于硬上限时按请求值执行', async () => {
    const searchAll = getTool('weixin_search_all')

    await searchAll.execute({ query: '测试关键词', max_pages: 3 }, exec)

    // 1 次共享预热 + 3 页 × (1 次搜索 + 1 次链接解析) = 7 次。
    expect(fetchMock).toHaveBeenCalledTimes(7)
  })

  it('空页(已无更多结果)提前终止翻页', async () => {
    fetchMock.mockImplementation(async () => mockResponse({ body: '<html><body>no results on this page</body></html>' }))
    const searchAll = getTool('weixin_search_all')

    const result = await searchAll.execute({ query: '测试关键词', max_pages: 5 }, exec) as { results: unknown[]; blocked: boolean }

    expect(result.blocked).toBe(false)
    expect(result.results).toEqual([])
    // 第 1 页即为空页:立即停止,不再请求第 2~5 页。
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('resolve_urls 为 false 时不发起链接解析请求', async () => {
    const searchAll = getTool('weixin_search_all')

    await searchAll.execute({ query: '测试关键词', max_pages: 2, resolve_urls: false }, exec)

    // 1 次共享预热 + 2 页搜索,无链接解析。
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const urls = fetchMock.mock.calls.map(call => String(call[0]))
    expect(urls.some(url => url.includes('/link'))).toBe(false)
  })
})
