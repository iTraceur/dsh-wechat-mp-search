import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, doArticle, doSearch, doSearchAll, jitterDelay, resolveConfig, resolveLinks, resolveRealUrlDetailed } from '../src/sogou.ts'
import type { ResolvedConfig } from '../src/types.ts'
import { FAST_DELAYS, fixture, mockResponse, REAL_URL } from './helpers/mock-response.ts'

/** 零延迟基线自 FAST_DELAYS 派生,新增延迟参数无需再逐 spec 同步;覆盖字段保持测试语义。 */
const FAST_CONFIG: ResolvedConfig = {
  ...DEFAULT_CONFIG,
  ...FAST_DELAYS,
  requestTimeoutMs: 5000,
  maxSearchAttempts: 2,
  userAgent: 'test-agent',
  articleCacheCapacity: 0,
}

/** 一个只含单条结果的最小搜索结果页,用于精简的 cookie 累积测试。 */
const ONE_ROW_SEARCH_HTML = `
<a href="/link?url=xyz" id="sogou_vr_11002601_title_0">单条标题</a>
<span class="s2">2024-05-01</span>
`

const LINK_REDIRECT_HTML = fixture('link-redirect.html')
const SEARCH_PAGE_HTML = fixture('search-page.html')
const ANTISPIDER_HTML = fixture('search-page-antispider.html')
const IWEIXIN_HTML = fixture('iweixin-search-page.html')
/** iweixin 新结构的搜索落点 URL(doSearch 的 302 跟随目标)。 */
const IWEIXIN_URL = 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=%E6%B5%8B%E8%AF%95%E5%85%B3%E9%94%AE%E8%AF%8D'
/** fixture 卡片一直链解码后的形态(`&amp;` 实体已被解析层还原为 `&`)。 */
const IWEIXIN_CARD1_LINK = 'http://mp.weixin.qq.com/s?src=11&timestamp=1797354359&ver=7150&signature=FAKE_SIG_CARD1&new=1'

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('doSearch', () => {
  it('正常响应:解析结果并逐一还原真实链接', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 会话预热(首页)
      .mockResolvedValueOnce(mockResponse({ body: SEARCH_PAGE_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.results).toHaveLength(3)
    expect(result.results[0]?.real_url).toBe(REAL_URL)
    expect(result.results.every(row => row.page === '1')).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('反爬命中重试后成功:重建全新会话再次搜索', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 重建会话后的预热
      .mockResolvedValueOnce(mockResponse({ body: SEARCH_PAGE_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.results).toHaveLength(3)
    expect(fetchMock).toHaveBeenCalledTimes(7)
  })

  it('反爬命中两次后判定为 blocked,且不再解析链接', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(true)
    expect(result.results).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('503 视为被拦截:重建会话重试一次后判定 blocked 并给出 error 与建议等待秒数', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 503, body: '' }))
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 503, body: '' }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result).toEqual({ results: [], blocked: true, retry_after_seconds: 30, error: '搜狗返回 HTTP 503' })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('跳转解析 302 直达微信文章:直接采信最终 URL,不再要求 body 含内嵌地址', async () => {
    const ARTICLE_URL = 'https://mp.weixin.qq.com/s/real-article-id'
    const DIRECT_ROW_HTML = `
<a href="/link?url=abc" id="sogou_vr_11002601_title_0">直达标题</a>
<span class="s2">2024-05-01</span>
`
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: DIRECT_ROW_HTML }))
      .mockResolvedValueOnce(mockResponse({ status: 302, location: ARTICLE_URL, body: '' })) // 302 → 文章页
      .mockResolvedValueOnce(mockResponse({ url: ARTICLE_URL, body: '<html><body>文章正文</body></html>' }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.results).toHaveLength(1)
    expect(result.results[0]?.real_url).toBe(ARTICLE_URL)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('跳转解析命中 403:判定被拦截并短路,不再解析剩余链接', async () => {
    const TWO_ROWS_HTML = `
<a href="/link?url=aaa" id="sogou_vr_11002601_title_0">标题一</a>
<span class="s2">2024-05-01</span>
<a href="/link?url=bbb" id="sogou_vr_11002601_title_1">标题二</a>
<span class="s2">2024-05-02</span>
`
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: TWO_ROWS_HTML }))
      .mockResolvedValueOnce(mockResponse({ status: 403, body: '' })) // 第 1 条链接解析被拦

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(true)
    expect(result.retry_after_seconds).toBe(30)
    expect(result.results).toHaveLength(1)
    // 1 次预热 + 1 次搜索 + 1 次链接解析即短路,第二条链接不再发请求。
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('会话预热即命中反爬:直接进入退避重试,不再发出搜索请求', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML })) // 第 1 次预热即被拦
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML })) // 第 2 次预热仍被拦

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(true)
    const searched = fetchMock.mock.calls.some(call => String(call[0]).includes('/iweixin?'))
    expect(searched).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('拒绝状态码属于可重试:重建会话后第二次拿到正常结果', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 403, body: '' }))
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.error).toBeUndefined()
    expect(result.results).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('非拦截类非 200 状态码:不重试,blocked 为 false 但带 error', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 500, body: '' }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result).toEqual({ results: [], blocked: false, error: '搜狗返回 HTTP 500' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('会话内 cookie 累积:搜索响应的 Set-Cookie 会带到后续链接解析请求', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML, setCookies: ['SUV=abc123; Path=/; Domain=.sogou.com'] }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.results).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 预热请求(第 1 次)时 jar 为空,不应发送空 Cookie 头。
    const warmUpInit = fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string> }
    expect(warmUpInit.headers?.Cookie).toBeUndefined()
    const resolveInit = fetchMock.mock.calls[2]?.[1] as { headers?: Record<string, string> }
    expect(resolveInit.headers?.Cookie).toContain('SUV=abc123')
  })

  it('传输层网络异常:视为可重试,重建会话后第二次拿到正常结果', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 1 次尝试预热成功
      .mockRejectedValueOnce(new Error('network down')) // 第 1 次搜索请求异常
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 2 次尝试预热(重建会话)
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.error).toBeUndefined()
    expect(result.results).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('网络异常重试后仍失败:blocked false 且带最后一次 error', async () => {
    // 预热请求的异常被吞掉;各次尝试的搜索请求失败时应把 error 带出而非伪装成空结果。
    fetchMock.mockRejectedValue(new Error('network down'))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result).toEqual({ results: [], blocked: false, error: 'network down' })
    // 默认 maxSearchAttempts=2,每次尝试预热 + 搜索各一次。
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('外部 signal 已取消时向上抛出 AbortError 而非返回空结果', async () => {
    const controller = new AbortController()
    controller.abort()
    fetchMock.mockRejectedValueOnce(controller.signal.reason)

    await expect(doSearch(FAST_CONFIG, '测试关键词', 1, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('非搜狗域的绝对链接行被整行丢弃,不对其发请求', async () => {
    const MIXED_LINKS_HTML = `
<a href="https://evil.example.com/link" id="sogou_vr_11002601_title_0">恶意结果</a>
<a href="/link?url=xyz" id="sogou_vr_11002601_title_1">正常结果</a>
<span class="s2">2024-05-01</span>
`
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: MIXED_LINKS_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.results).toHaveLength(1)
    expect(result.results[0]?.title).toBe('正常结果')
    // 1 次预热 + 1 次搜索 + 1 次合法链接解析;恶意链接未发请求。
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('2026-12 改版后搜索请求直指 www.sogou.com/iweixin 且携带 tab=weixin_vertical', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    await doSearch(FAST_CONFIG, '人工智能', 1)

    const searchUrl = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(`${searchUrl.origin}${searchUrl.pathname}`).toBe('https://www.sogou.com/iweixin')
    expect(searchUrl.searchParams.get('tab')).toBe('weixin_vertical')
    expect(searchUrl.searchParams.get('query')).toBe('人工智能')
  })

  it('每次重试尝试都先重新预热会话', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 1 次尝试预热
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 2 次尝试预热
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML }))
      .mockResolvedValue(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch({ ...FAST_CONFIG, maxSearchAttempts: 3 }, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    // 第 1/3/5 次调用分别是三次尝试的预热(首页)。
    const firstUrl = String(fetchMock.mock.calls[0]?.[0])
    const thirdUrl = String(fetchMock.mock.calls[2]?.[0])
    const fifthUrl = String(fetchMock.mock.calls[4]?.[0])
    expect(firstUrl).toBe('https://weixin.sogou.com/')
    expect(thirdUrl).toBe('https://weixin.sogou.com/')
    expect(fifthUrl).toBe('https://weixin.sogou.com/')
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/iweixin')
    expect(String(fetchMock.mock.calls[3]?.[0])).toContain('/iweixin')
  })

  it('iweixin 新结构:result-card 直链即真实链接,不再逐条解析跳转页', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 302, location: IWEIXIN_URL, body: '' }))
      .mockResolvedValueOnce(mockResponse({ url: IWEIXIN_URL, body: IWEIXIN_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.single_page).toBe(true)
    expect(result.results).toHaveLength(3)
    expect(result.results[0]?.link).toBe(IWEIXIN_CARD1_LINK)
    expect(result.results[0]?.real_url).toBe(IWEIXIN_CARD1_LINK)
    // 1 次预热 + 302 跟随落点一次;逐条解析不再发生。
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('iweixin 新结构:resolve_urls=false 同样返回完整直链(还原本身是 no-op)', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 302, location: IWEIXIN_URL, body: '' }))
      .mockResolvedValueOnce(mockResponse({ url: IWEIXIN_URL, body: IWEIXIN_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1, undefined, false)

    expect(result.results[0]?.real_url).toBe(IWEIXIN_CARD1_LINK)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('搜索页 200 空响应体(软拒绝)按拦截退避重试', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 空体软拒绝
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 重建会话预热
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.results).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('搜索请求被重定向到验证码页(finalUrl 含 antispider)按拦截退避重试', async () => {
    const CAPTCHA_URL = 'https://weixin.sogou.com/antispider/SogouWebAntispider'
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 302, location: CAPTCHA_URL, body: '' }))
      .mockResolvedValueOnce(mockResponse({ url: CAPTCHA_URL, body: '<html><body>hello</body></html>' }))
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 重建会话预热
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(result.blocked).toBe(false)
    expect(result.results).toHaveLength(1)
    // 第 1 次尝试 3 次(预热+302+落点)+ 第 2 次尝试 3 次。
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })
})

describe('resolveRealUrlDetailed', () => {
  it('累积响应的 Set-Cookie 到传入的 jar', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML, setCookies: ['ABTEST=xyz; Path=/'] }))
    const jar = new Map<string, string>()

    const { url: realUrl } = await resolveRealUrlDetailed(FAST_CONFIG, 'https://weixin.sogou.com/link?url=abc', jar)

    expect(realUrl).toBe(REAL_URL)
    expect(jar.get('ABTEST')).toBe('xyz')
  })

  it('请求异常时返回空串而不抛出', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'))
    const jar = new Map<string, string>()

    const { url } = await resolveRealUrlDetailed(FAST_CONFIG, 'https://weixin.sogou.com/link?url=abc', jar)

    expect(url).toBe('')
  })

  it('外部 signal 已取消时向上抛出 AbortError', async () => {
    const controller = new AbortController()
    controller.abort()
    fetchMock.mockRejectedValueOnce(controller.signal.reason)
    const jar = new Map<string, string>()

    await expect(resolveRealUrlDetailed(FAST_CONFIG, 'https://weixin.sogou.com/link?url=abc', jar, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('doSearchAll 翻页中途命中反爬', () => {
  it('立即停止翻页并保留已聚合结果', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 1 页预热
      .mockResolvedValueOnce(mockResponse({ body: SEARCH_PAGE_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML })) // 第 2 页共享会话直接搜索
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 2 页重试(重建会话)预热
      .mockResolvedValueOnce(mockResponse({ body: ANTISPIDER_HTML }))

    const result = await doSearchAll(FAST_CONFIG, '测试关键词', 5)

    expect(result.blocked).toBe(true)
    // fixture 三行共享同一跳转链接,跨页按 real_url 去重后仅保留 1 条。
    expect(result.results).toHaveLength(1)
    // 第 1 页 5 次 + 第 2 页(搜索 1 + 重试预热/搜索 2)共 3 次,合计 8 次。
    expect(fetchMock).toHaveBeenCalledTimes(8)
  })
})

describe('doSearchAll 失败传播', () => {
  it('后续页出错时保留已聚合结果,并把 error 带出而非静默当成空页', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 1 页预热
      .mockResolvedValueOnce(mockResponse({ body: SEARCH_PAGE_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ status: 500, body: '' })) // 第 2 页共享会话直接搜索

    const result = await doSearchAll(FAST_CONFIG, '测试关键词', 5)

    // fixture 三行共享同一跳转链接,按 real_url 去重后仅保留 1 条。
    expect(result.results).toHaveLength(1)
    expect(result.blocked).toBe(false)
    expect(result.error).toBe('搜狗返回 HTTP 500')
    // 第 1 页 5 次 + 第 2 页 1 次(500 不重试、不解析链接)。
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })
})

describe('doSearchAll iweixin 新结构', () => {
  it('单页即全部结果:首页返回直链结果后不再翻页', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 1 页预热
      .mockResolvedValueOnce(mockResponse({ status: 302, location: IWEIXIN_URL, body: '' }))
      .mockResolvedValueOnce(mockResponse({ url: IWEIXIN_URL, body: IWEIXIN_HTML }))

    const result = await doSearchAll(FAST_CONFIG, '测试关键词', 5)

    expect(result.blocked).toBe(false)
    expect(result.single_page).toBe(true)
    expect(result.results).toHaveLength(3)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

describe('doSearchAll 跨页去重', () => {
  it('链接相同的行只保留首次出现的一条(resolve_urls: false 时按跳转链接去重)', async () => {
    const LINK_A = '/link?url=aaa'
    const LINK_B = '/link?url=bbb'
    const PAGE_1 = `
<a href="${LINK_A}" id="sogou_vr_11002601_title_0">标题一</a>
<span class="s2">2024-01-01</span>
<a href="${LINK_A}" id="sogou_vr_11002601_title_1">标题一重复</a>
`
    const PAGE_2 = `
<a href="${LINK_B}" id="sogou_vr_11002601_title_0">标题二</a>
<span class="s2">2024-02-01</span>
<a href="${LINK_A}" id="sogou_vr_11002601_title_1">标题一跨页重复</a>
`
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 1 页预热
      .mockResolvedValueOnce(mockResponse({ body: PAGE_1 }))
      .mockResolvedValueOnce(mockResponse({ body: PAGE_2 })) // 第 2 页共享会话直接搜索

    const result = await doSearchAll(FAST_CONFIG, '测试关键词', 2, undefined, false)

    expect(result.blocked).toBe(false)
    // PAGE_1 内部重复 1 次 + PAGE_2 跨页重复 1 次,共 4 行去重为 2 行。
    expect(result.results.map(row => row.title)).toEqual(['标题一', '标题二'])
    expect(result.results.every(row => row.real_url === '')).toBe(true)
  })
})

describe('doSearchAll 会话复用', () => {
  it('翻页共享同一会话:后续页不再重复预热首页', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 第 1 页预热(唯一一次)
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))
      .mockResolvedValueOnce(mockResponse({ body: ONE_ROW_SEARCH_HTML })) // 第 2 页直接搜索
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML }))

    const result = await doSearchAll(FAST_CONFIG, '测试关键词', 2)

    expect(result.blocked).toBe(false)
    const homePageCalls = fetchMock.mock.calls.filter(call => String(call[0]) === 'https://weixin.sogou.com/')
    expect(homePageCalls).toHaveLength(1)
    // 1 次预热 + 2 页搜索 + 2 次链接解析;两页同链接跨页去重后仅 1 条。
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(result.results).toHaveLength(1)
  })
})

describe('resolveLinks iweixin 直链', () => {
  it('微信直链输入原样透传为真实链接,不发解析请求', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: LINK_REDIRECT_HTML })) // 搜狗跳转链接照旧解析

    const result = await resolveLinks(FAST_CONFIG, [IWEIXIN_CARD1_LINK, '/link?url=abc'])

    expect(result.results[0]).toEqual({ link: IWEIXIN_CARD1_LINK, real_url: IWEIXIN_CARD1_LINK })
    expect(result.results[1]?.real_url).toBe(REAL_URL)
    // 1 次预热 + 仅搜狗跳转链接的一次解析;直链不产生请求。
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('大小写变体的微信直链同样透传(host 判定走 URL 解析,自动小写)', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: '' })) // 仅预热
    const upper = 'HTTP://MP.WEIXIN.QQ.COM/s?src=11&timestamp=1&signature=SIG'

    const result = await resolveLinks(FAST_CONFIG, [upper])

    expect(result.results[0]).toEqual({ link: upper, real_url: upper })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('doArticle http 直链协议升级', () => {
  it('iweixin 新结构的 http://mp.weixin.qq.com 直链升级为 https 后请求', async () => {
    fetchMock.mockResolvedValue(mockResponse({ body: '<div id="js_content"><p>直链正文</p></div>' }))

    const text = await doArticle(FAST_CONFIG, 'http://mp.weixin.qq.com/s?src=11&timestamp=1&signature=SIG', undefined)

    expect(text).toContain('直链正文')
    const calledUrl = String(fetchMock.mock.calls[0]?.[0])
    expect(calledUrl.startsWith('https://mp.weixin.qq.com/')).toBe(true)
  })

  it('大小写变体 http 直链同样识别并升级(host 判定走 URL 解析,自动小写)', async () => {
    fetchMock.mockResolvedValue(mockResponse({ body: '<div id="js_content"><p>大写直链正文</p></div>' }))

    const text = await doArticle(FAST_CONFIG, 'HTTP://MP.WEIXIN.QQ.COM/s?src=11&timestamp=1&signature=SIG', undefined)

    expect(text).toContain('大写直链正文')
    expect(String(fetchMock.mock.calls[0]?.[0]).startsWith('https://mp.weixin.qq.com/')).toBe(true)
  })
})

describe('doArticle 取消传播', () => {
  it('外部 signal 已取消时向上抛出 AbortError 而非返回失败文案', async () => {
    const controller = new AbortController()
    controller.abort()
    fetchMock.mockRejectedValueOnce(controller.signal.reason)

    await expect(doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?x=1', undefined, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('doArticle 正文缓存', () => {
  it('容量 > 0 时同一链接第二次命中缓存,不再发请求;容量为 0 时禁用', async () => {
    const CACHED_CFG: ResolvedConfig = { ...FAST_CONFIG, articleCacheCapacity: 2 }
    fetchMock.mockResolvedValue(mockResponse({ body: '<div id="js_content"><p>正文内容</p></div>' }))

    const first = await doArticle(CACHED_CFG, 'https://mp.weixin.qq.com/s?x=1', undefined)
    const second = await doArticle(CACHED_CFG, 'https://mp.weixin.qq.com/s?x=1', undefined)
    expect(first).toContain('正文内容')
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 容量为 0(FAST_CONFIG)时同一链接每次都真实请求。
    await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?x=2', undefined)
    await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?x=2', undefined)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('瞬时失败(网络异常)自动退避重试一次', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(mockResponse({ body: '<div id="js_content"><p>重试后的正文</p></div>' }))

    const text = await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?x=3', undefined)

    expect(text).toContain('重试后的正文')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('429 带 Retry-After 头时按服务端建议的秒数退避后重试', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ status: 429, body: '', extraHeaders: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(mockResponse({ body: '<div id="js_content"><p>退避后的正文</p></div>' }))

    const startedAt = Date.now()
    const text = await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?x=5', undefined)
    const elapsedMs = Date.now() - startedAt

    expect(text).toContain('退避后的正文')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 按服务端 Retry-After(1 秒)退避,而非本地 1.5-2.5 秒的默认抖动。
    expect(elapsedMs).toBeGreaterThanOrEqual(1000)
    expect(elapsedMs).toBeLessThan(1500)
  })

  it('确定性失败(HTTP 404)不重试', async () => {
    fetchMock.mockResolvedValue(mockResponse({ status: 404, body: '' }))

    const text = await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?x=4', undefined)

    expect(text).toBe('获取文章内容失败: HTTP 状态码 404')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('微信环境校验页(wappoc)返回明确提示且不重试', async () => {
    const WAPPOC_HTML = '<html><body><p>当前环境异常,完成验证后即可继续访问。</p><script>window.wappoc_appmsgcaptcha=1</script></body></html>'
    fetchMock.mockResolvedValueOnce(mockResponse({ body: WAPPOC_HTML }))

    const text = await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?src=11&timestamp=1', undefined)

    expect(text).toContain('环境验证')
    // 环境校验重试无益:确定性失败只发一次请求。
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('安全拦截页(secitptpage/verify.html 脚本形态,无旧文案)同样返回环境验证提示', async () => {
    const VERIFY_HTML = '<html><head></head><body><div class="weui-msg"></div><script>var PAGE_MID=\'mmbizwap:secitptpage/verify.html\';</script><script src="https://captcha.gtimg.com/TCaptcha.js"></script></body></html>'
    fetchMock.mockResolvedValueOnce(mockResponse({ body: VERIFY_HTML }))

    const text = await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?src=11&timestamp=2', undefined)

    expect(text).toContain('环境验证')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('签名失效的"参数错误"提示页返回重新搜索指引且不重试', async () => {
    const PARAM_ERROR_HTML = '<html><body><div class="weui-msg__text-area"><div class="weui-msg__title warn">参数错误</div></div></body></html>'
    fetchMock.mockResolvedValueOnce(mockResponse({ body: PARAM_ERROR_HTML }))

    const text = await doArticle(FAST_CONFIG, 'https://mp.weixin.qq.com/s?src=11&timestamp=3', undefined)

    expect(text).toContain('签名无效或已过期')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('jitterDelay', () => {
  it('min=max=0 时立即返回', async () => {
    await expect(jitterDelay(0, 0)).resolves.toBeUndefined()
  })

  it('进入等待前 signal 已取消时立即拒绝', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(jitterDelay(10, 10, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('等待期间取消:提前拒绝而非睡满', async () => {
    const controller = new AbortController()
    const pending = jitterDelay(5000, 5000, controller.signal)
    setTimeout(() => controller.abort(), 10)

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('正常等待至完成', async () => {
    await expect(jitterDelay(1, 1)).resolves.toBeUndefined()
  })
})

describe('resolveConfig 下界钳制', () => {
  it('负数与 NaN 回退默认值,有效值保留', () => {
    const cfg = resolveConfig({ requestTimeoutMs: -1, linkDelayMs: Number.NaN, maxPages: 5, maxSearchAttempts: 0 })

    expect(cfg.requestTimeoutMs).toBe(DEFAULT_CONFIG.requestTimeoutMs)
    expect(cfg.linkDelayMs).toBe(DEFAULT_CONFIG.linkDelayMs)
    expect(cfg.maxPages).toBe(5)
    expect(cfg.maxSearchAttempts).toBe(DEFAULT_CONFIG.maxSearchAttempts)
  })

  it('空覆盖得到完整默认配置', () => {
    expect(resolveConfig()).toEqual(DEFAULT_CONFIG)
  })
})

describe('doSearch iweixin 结构自检', () => {
  it('页面含结果卡但解析出 0 行时 console.warn 留线索,返回空结果不视为拦截', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 卡片存在(命中 iweixin 卡片判定)但无标题锚,解析全部丢弃;必须保留 </article> 闭合。
    const ORPHAN_CARD_HTML = '<article class="result-card"><div>无标题锚的孤立卡片</div></article>'
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ status: 302, location: IWEIXIN_URL, body: '' }))
      .mockResolvedValueOnce(mockResponse({ url: IWEIXIN_URL, body: ORPHAN_CARD_HTML }))

    const result = await doSearch(FAST_CONFIG, '测试关键词', 1)

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(result.results).toEqual([])
    expect(result.blocked).toBe(false)
    expect(result.single_page).toBe(true)
    warnSpy.mockRestore()
  })
})

describe('指纹头与自定义 UA', () => {
  /** 从预热请求(首个 fetch 调用)提取请求头。 */
  function warmupHeaders(): Record<string, string> {
    return fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
  }

  it('内置默认 UA:请求携带成套的 sec-ch-ua 客户端提示头', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: SEARCH_PAGE_HTML }))
      .mockResolvedValue(mockResponse({ body: LINK_REDIRECT_HTML }))

    await doSearch({ ...FAST_CONFIG, userAgent: DEFAULT_CONFIG.userAgent }, '测试关键词', 1)

    const headers = warmupHeaders()
    expect(headers['User-Agent']).toBe(DEFAULT_CONFIG.userAgent)
    expect(headers['sec-ch-ua']).toContain(String(142))
    expect(headers['sec-ch-ua-mobile']).toBeDefined()
    expect(headers['sec-ch-ua-platform']).toBeDefined()
  })

  it('自定义 UA:整体省略 sec-ch-ua 指纹头,不发送无法对齐的矛盾指纹', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ body: '' })) // 预热
      .mockResolvedValueOnce(mockResponse({ body: SEARCH_PAGE_HTML }))
      .mockResolvedValue(mockResponse({ body: LINK_REDIRECT_HTML }))

    await doSearch({ ...FAST_CONFIG, userAgent: 'test-agent' }, '测试关键词', 1)

    const headers = warmupHeaders()
    expect(headers['User-Agent']).toBe('test-agent')
    expect(headers['sec-ch-ua']).toBeUndefined()
    expect(headers['sec-ch-ua-mobile']).toBeUndefined()
    expect(headers['sec-ch-ua-platform']).toBeUndefined()
  })
})
