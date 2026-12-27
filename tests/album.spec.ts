/**
 * 合集接口(src/album.ts)单元测试。
 * fixture 为 2026-12-27 真站实测响应裁剪(字段形态:字符串时间戳/字符串计数/http+#rd 链接)。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_ALBUM_COUNT, doAlbumPage, parseAlbumUrl } from '../src/album.ts'
import type { LooseAlbumCursor } from '../src/album.ts'
import { resolveConfig } from '../src/sogou.ts'
import { ALBUM_URL, FAST_DELAYS, fixture, mockResponse } from './helpers/mock-response.ts'

const FIXTURE = fixture('album-api.json')

const cfg = resolveConfig({ ...FAST_DELAYS })

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('parseAlbumUrl', () => {
  it('解析标准 appmsgalbum 链接(容忍 scene 等噪声参数与 #anchor)', () => {
    expect(parseAlbumUrl(ALBUM_URL)).toEqual({ biz: 'MzI0NTU3NTc5Ng==', albumId: '4482506796406177793' })
  })

  it('非 mp.weixin.qq.com 域、非 appmsgalbum 路径、非法 URL 抛出', () => {
    expect(() => parseAlbumUrl('https://example.com/mp/appmsgalbum?__biz=x&album_id=y')).toThrow()
    expect(() => parseAlbumUrl('https://mp.weixin.qq.com/s/abc')).toThrow()
    expect(() => parseAlbumUrl('不是链接')).toThrow()
  })

  it('缺 __biz 或 album_id 抛出', () => {
    expect(() => parseAlbumUrl('https://mp.weixin.qq.com/mp/appmsgalbum?action=getalbum&album_id=1')).toThrow()
    expect(() => parseAlbumUrl('https://mp.weixin.qq.com/mp/appmsgalbum?action=getalbum&__biz=x')).toThrow()
  })
})

describe('doAlbumPage', () => {
  it('请求直指 mp.weixin.qq.com 合集接口,带 action/__biz/album_id/f=json/count,不携带会话 cookie', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: FIXTURE }))

    await doAlbumPage(cfg, ALBUM_URL)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }]
    const u = new URL(url)
    expect(`${u.origin}${u.pathname}`).toBe('https://mp.weixin.qq.com/mp/appmsgalbum')
    expect(u.searchParams.get('action')).toBe('getalbum')
    expect(u.searchParams.get('__biz')).toBe('MzI0NTU3NTc5Ng==')
    expect(u.searchParams.get('album_id')).toBe('4482506796406177793')
    expect(u.searchParams.get('f')).toBe('json')
    expect(u.searchParams.get('count')).toBe(String(DEFAULT_ALBUM_COUNT))
    expect(init.headers.Cookie).toBeUndefined()
    expect(init.headers['User-Agent']).toBe(cfg.userAgent)
  })

  it('解析文章列表与合集信息:https 化、去 #rd、ISO 时间、布尔映射、游标', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: FIXTURE }))

    const res = await doAlbumPage(cfg, ALBUM_URL)

    expect(res.error).toBeUndefined()
    expect(res.album_title).toBe('智能体设计模式')
    expect(res.account).toBe('SlowGrowth.慢速生长')
    expect(res.description).toContain('实战指南')
    expect(res.article_count).toBe(22)
    expect(res.has_more).toBe(true)
    expect(res.next_cursor).toEqual({ begin_msgid: '2247484511', begin_itemidx: '1' })

    expect(res.articles).toHaveLength(3)
    const first = res.articles[0]!
    expect(first.title).toContain('AI工作流')
    expect(first.url).toMatch(/^https:\/\/mp\.weixin\.qq\.com\/s\?/)
    expect(first.url.endsWith('#rd')).toBe(false)
    expect(first.create_time).toBe(new Date(1778801400 * 1000).toISOString())
    expect(first.msgid).toBe('2247484583')
    expect(first.itemidx).toBe('1')
    expect(first.is_pay_subscribe).toBe(false)
    expect(res.articles[2]?.is_pay_subscribe).toBe(true)
  })

  it('count 参数透传', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: FIXTURE }))

    await doAlbumPage(cfg, ALBUM_URL, undefined, 5)

    const u = new URL(fetchMock.mock.calls[0]![0] as string)
    expect(u.searchParams.get('count')).toBe('5')
  })

  it('翻页游标透传 begin_msgid/begin_itemidx', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: FIXTURE }))

    await doAlbumPage(cfg, ALBUM_URL, { begin_msgid: '2247484511', begin_itemidx: '1' })

    const u = new URL(fetchMock.mock.calls[0]![0] as string)
    expect(u.searchParams.get('begin_msgid')).toBe('2247484511')
    expect(u.searchParams.get('begin_itemidx')).toBe('1')
  })

  it('continue_flag=0 时 has_more=false 且不给 next_cursor', async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ body: FIXTURE.replace('"continue_flag": "1"', '"continue_flag": "0"') }),
    )

    const res = await doAlbumPage(cfg, ALBUM_URL)

    expect(res.has_more).toBe(false)
    expect(res.next_cursor).toBeUndefined()
    expect(res.articles).toHaveLength(3)
  })

  it('非法合集链接返回 error 而非抛出,且不发起请求', async () => {
    const res = await doAlbumPage(cfg, 'https://mp.weixin.qq.com/s/abc')

    expect(res.error).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('非 200 状态返回 error,不伪装成空合集', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ status: 503, body: '' }))

    const res = await doAlbumPage(cfg, ALBUM_URL)

    expect(res.error).toContain('503')
    expect(res.articles).toEqual([])
    expect(res.has_more).toBe(false)
  })

  it('响应非 JSON(如被验证页拦截)返回 error', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: '<html>环境异常</html>' }))

    const res = await doAlbumPage(cfg, ALBUM_URL)

    expect(res.error).toBeTruthy()
  })

  it('base_resp.ret 非 0 返回 error(合集链接无效等)', async () => {
    const bad = JSON.stringify({ base_resp: { ret: -1 } })
    fetchMock.mockResolvedValueOnce(mockResponse({ body: bad }))

    const res = await doAlbumPage(cfg, ALBUM_URL)

    expect(res.error).toContain('-1')
  })

  it('合法 JSON 但顶层为 null/原始值时返回 error 而非抛出(结构守卫)', async () => {
    for (const body of ['null', '3', '"str"']) {
      fetchMock.mockResolvedValueOnce(mockResponse({ body }))
      const res = await doAlbumPage(cfg, ALBUM_URL)
      expect(res.error).toContain('无法解析')
    }
  })

  it('getalbum_resp 为 null 时返回 error 而非抛出', async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ body: JSON.stringify({ base_resp: { ret: 0 }, getalbum_resp: null }) }),
    )

    const res = await doAlbumPage(cfg, ALBUM_URL)

    expect(res.error).toContain('缺少数据')
    expect(res.articles).toEqual([])
  })

  it('article_list 混入 null/非对象元素时跳过脏行,正常行保留', async () => {
    const parsed = JSON.parse(FIXTURE) as { getalbum_resp: { article_list: unknown[] } }
    parsed.getalbum_resp.article_list = [null, 42, ...parsed.getalbum_resp.article_list]
    fetchMock.mockResolvedValueOnce(mockResponse({ body: JSON.stringify(parsed) }))

    const res = await doAlbumPage(cfg, ALBUM_URL)

    expect(res.error).toBeUndefined()
    expect(res.articles).toHaveLength(3)
    expect(res.articles[0]?.msgid).toBe('2247484583')
  })

  it('游标对象残留额外属性不会污染请求参数(显式取两键)', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ body: FIXTURE }))

    const dirty = { begin_msgid: 'm1', begin_itemidx: '2', count: 999, f: 'html', action: 'hack' } as unknown as LooseAlbumCursor
    await doAlbumPage(cfg, ALBUM_URL, dirty)

    const u = new URL(fetchMock.mock.calls[0]![0] as string)
    expect(u.searchParams.get('count')).toBe(String(DEFAULT_ALBUM_COUNT))
    expect(u.searchParams.get('f')).toBe('json')
    expect(u.searchParams.get('action')).toBe('getalbum')
    expect(u.searchParams.get('begin_msgid')).toBe('m1')
    expect(u.searchParams.get('begin_itemidx')).toBe('2')
    const knownKeys = ['action', '__biz', 'album_id', 'count', 'f', 'begin_msgid', 'begin_itemidx']
    expect([...u.searchParams.keys()].filter(key => !knownKeys.includes(key))).toEqual([])
  })

  it('游标不成对返回错误说明,不发起请求(成对校验收口于 doAlbumPage)', async () => {
    const res = await doAlbumPage(cfg, ALBUM_URL, { begin_msgid: '2247484511' })

    expect(res.error).toContain('成对')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
