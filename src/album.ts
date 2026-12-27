/**
 * 微信公众号合集(专辑)公开接口:单页拉取合集内文章列表。
 * 接口 `mp.weixin.qq.com/mp/appmsgalbum?action=getalbum&__biz=...&album_id=...&f=json`
 * 匿名可用、无需登录态或签名(2026-12-27 实测),属于微信官方页面的公开数据,
 * 与搜狗链路完全独立:不使用会话 cookie、不需要预热、不涉及搜狗反爬。
 * 返回的文章链接为规范永久链(__biz&mid&idx&sn),不过期,可直接交给正文抓取。
 * 失败语义与搜索一致:一切失败(非法链接、非 200、非 JSON、接口错误码)都落在
 * `error` 字段,不伪装成空合集。
 * @module dsh-wechat-mp-search/album
 */

import { fetchOnce } from './http.js'
import { errorText } from './sogou.js'
import type { AlbumArticle, AlbumCursor, AlbumPageResult, ResolvedConfig } from './types.js'

/** 单页文章条数默认值。 */
export const DEFAULT_ALBUM_COUNT = 20

/** 单页文章条数硬上限;与下界 1 及默认值一起由 {@link doAlbumPage} 统一钳制,dsh/MCP 两形态共用。 */
export const MAX_ALBUM_COUNT = 100

/** 合集接口路径;仅接受挂在该路径下的页面链接作为入口。 */
const ALBUM_PATH = '/mp/appmsgalbum'

/**
 * 构造失败结果(空骨架 + 失败原因):`AlbumPageResult` 失败形状的唯一定义点,
 * 本模块全部错误路径共用;新增结果字段时需与本函数及成功路径字面量同步。
 * @param error - 失败原因。
 * @returns `error` 非空、文章列表为空的完整结果。
 */
function albumError(error: string): AlbumPageResult {
  return { album_title: '', account: '', description: '', article_count: 0, articles: [], has_more: false, error }
}

/** 运行时对象判定:排除 null 与原始值,`JSON.parse` 结果的结构收窄共用。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 从微信合集页链接中解析出 `__biz` 与 `album_id`。
 * 只接受 `mp.weixin.qq.com/mp/appmsgalbum` 路径下的链接(浏览器"复制链接"
 * 得到的形态,容忍 scene 等噪声参数与 `#wechat_redirect` 锚点)。
 * @param input - 合集页链接。
 * @returns 公众号 biz 与合集 id。
 * @throws 链接非法、域/路径不符或缺关键参数时。
 */
export function parseAlbumUrl(input: string): { biz: string; albumId: string } {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('无法解析合集链接:不是合法 URL')
  }
  if (url.hostname.toLowerCase() !== 'mp.weixin.qq.com' || url.pathname !== ALBUM_PATH) {
    throw new Error('无法解析合集链接:不是微信合集页链接(mp.weixin.qq.com/mp/appmsgalbum)')
  }
  const biz = url.searchParams.get('__biz')?.trim() ?? ''
  const albumId = url.searchParams.get('album_id')?.trim() ?? ''
  if (biz === '' || albumId === '') {
    throw new Error('无法解析合集链接:缺少 __biz 或 album_id 参数')
  }
  return { biz, albumId }
}

/**
 * 合集接口响应中单条文章的原始形状(全部字段按字符串提供,防御性读取)。
 */
interface RawAlbumArticle {
  title?: unknown
  url?: unknown
  create_time?: unknown
  msgid?: unknown
  itemidx?: unknown
  is_pay_subscribe?: unknown
}

/** 把接口返回的字符串布尔("1"/其他)映射为 JS 布尔。 */
function toBool(value: unknown): boolean {
  return value === '1' || value === 1
}

/** 把接口的 Unix 秒字符串转为 ISO 8601;非法值回退空串。 */
function toIsoTime(value: unknown): string {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  return new Date(seconds * 1000).toISOString()
}

/**
 * 清洗文章链接:微信返回 http 协议(纯 http 访问会被 mp.weixin.qq.com 直接
 * 断开连接,必须升级 https),并去掉无语义的 `#rd` 跳转锚点。
 */
function normalizeArticleUrl(value: unknown): string {
  if (typeof value !== 'string' || value === '') return ''
  return value.replace(/^http:\/\//, 'https://').replace(/#rd$/, '')
}

/** 把接口的单条文章映射为对外条目;缺字段落空值,不臆造。 */
function toAlbumArticle(raw: RawAlbumArticle): AlbumArticle {
  return {
    title: typeof raw.title === 'string' ? raw.title : '',
    url: normalizeArticleUrl(raw.url),
    create_time: toIsoTime(raw.create_time),
    msgid: typeof raw.msgid === 'string' ? raw.msgid : '',
    itemidx: typeof raw.itemidx === 'string' ? raw.itemidx : '',
    is_pay_subscribe: toBool(raw.is_pay_subscribe),
  }
}

/** 入口层传入的松散翻页游标:两键皆可缺省,归一与成对校验由 {@link doAlbumPage} 完成。 */
export interface LooseAlbumCursor {
  begin_msgid?: string
  begin_itemidx?: string
}

/** 游标不成对的失败文案。 */
const CURSOR_PAIR_ERROR = '翻页游标 begin_msgid 与 begin_itemidx 必须成对提供(即上一页结果中的 next_cursor)'

/**
 * 拉取一页合集文章列表。
 * 请求直指 mp.weixin.qq.com 公开接口:不携带、也不收集会话 cookie(该域不在
 * cookie 白名单),无需会话预热;失败语义见模块注释。
 * 入参不变量在本函数统一收口(dsh/MCP 两入口零规整,与 doSearchAll 在核心层
 * 钳 maxPages 同一先例):游标空串归一与成对校验、count 默认值与
 * `[1, {@link MAX_ALBUM_COUNT}]` 范围钳制。
 * @param cfg - 已解析默认值的插件配置(仅取 UA、超时与响应体上限)。
 * @param albumUrl - 微信合集页链接(自动解析 `__biz`/`album_id`)。
 * @param cursor - 上一页结果 `next_cursor`(或含两键的松散对象);缺省取第一页。
 * @param count - 单页条数;缺省 {@link DEFAULT_ALBUM_COUNT},钳制到 [1, 100]。
 * @param signal - 可选取消信号。
 * @returns 单页结果;失败时 `error` 非空且文章列表为空。
 */
export async function doAlbumPage(
  cfg: ResolvedConfig,
  albumUrl: string,
  cursor?: LooseAlbumCursor,
  count?: number,
  signal?: AbortSignal,
): Promise<AlbumPageResult> {
  // 游标归一:空串与缺省等价,两键必须成对才生效,不成对即失败且不发起请求。
  const msgid = cursor?.begin_msgid || undefined
  const itemidx = cursor?.begin_itemidx || undefined
  if ((msgid === undefined) !== (itemidx === undefined)) {
    return albumError(CURSOR_PAIR_ERROR)
  }
  const pageCursor: AlbumCursor | undefined =
    msgid !== undefined && itemidx !== undefined ? { begin_msgid: msgid, begin_itemidx: itemidx } : undefined
  const pageCount = Math.min(MAX_ALBUM_COUNT, Math.max(1, count ?? DEFAULT_ALBUM_COUNT))

  let biz: string
  let albumId: string
  try {
    const parsed = parseAlbumUrl(albumUrl)
    biz = parsed.biz
    albumId = parsed.albumId
  } catch (err) {
    return albumError(errorText(err))
  }

  let status: number
  let body: string
  try {
    const res = await fetchOnce('https://mp.weixin.qq.com/mp/appmsgalbum', {
      headers: {
        'User-Agent': cfg.userAgent,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      params: {
        action: 'getalbum',
        __biz: biz,
        album_id: albumId,
        count: pageCount,
        f: 'json',
        // 显式取两键而非整对象展开:直接调用场景下游标可能残留额外属性,
        // 展开会覆盖 count/f 等固定参数或向请求注入未知参数。
        ...(pageCursor === undefined
          ? {}
          : { begin_msgid: pageCursor.begin_msgid, begin_itemidx: pageCursor.begin_itemidx }),
      },
      timeoutMs: cfg.requestTimeoutMs,
      maxBodyBytes: cfg.maxOutputBytes,
      signal,
    })
    status = res.status
    body = res.body
  } catch (err) {
    return albumError(`合集接口请求失败: ${errorText(err)}`)
  }

  if (status !== 200) {
    return albumError(`合集接口返回 HTTP ${status}`)
  }

  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return albumError('合集接口返回了无法解析的内容(可能被验证页拦截)')
  }
  // 语法合法不等于结构可信:顶层为 null/原始值、getalbum_resp 为 null、列表混入
  // 非对象元素,都不得让属性访问的 TypeError 击穿"一切失败落 error 字段"的契约。
  if (!isRecord(data)) {
    return albumError('合集接口返回了无法解析的内容(可能被验证页拦截)')
  }
  const envelope = data as {
    base_resp?: { ret?: unknown }
    getalbum_resp?: unknown
  }

  const ret = envelope.base_resp?.ret
  if (ret !== 0 && ret !== undefined) {
    return albumError(`合集接口返回错误码 ret=${String(ret)}(请检查合集链接是否有效)`)
  }
  const resp = envelope.getalbum_resp
  if (!isRecord(resp)) {
    return albumError('合集接口响应缺少数据')
  }
  const album = resp as {
    article_list?: unknown
    continue_flag?: unknown
    base_info?: unknown
  }

  const rawList = Array.isArray(album.article_list) ? (album.article_list as unknown[]) : []
  // 单条脏元素只丢弃该条(与字段级宽容映射同一哲学),不因脏数据整页失败。
  const articles = rawList.filter(isRecord).map(toAlbumArticle)
  const info = isRecord(album.base_info) ? album.base_info : {}
  const hasMore = album.continue_flag === '1'
  const last = articles.at(-1)

  const result: AlbumPageResult = {
    album_title: typeof info.title === 'string' ? info.title : '',
    account: typeof info.nickname === 'string' ? info.nickname : '',
    description: typeof info.description === 'string' ? info.description : '',
    article_count: Number(info.article_count) || 0,
    articles,
    has_more: hasMore,
  }
  if (hasMore && last !== undefined && last.msgid !== '' && last.itemidx !== '') {
    result.next_cursor = { begin_msgid: last.msgid, begin_itemidx: last.itemidx }
  }
  return result
}
