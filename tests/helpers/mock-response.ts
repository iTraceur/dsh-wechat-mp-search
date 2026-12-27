/**
 * 测试共享 helper:最小 Response stub、fixture 加载与常用期望常量。
 * 供 http/sogou/mcp-server/index/parse 各 spec 复用,避免 mockResponse
 * 等样板在多个 spec 中各写一份后失同步。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 读取 tests/fixtures 下的同名 fixture 文件。 */
export function fixture(name: string): string {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', name), 'utf8')
}

/** link-redirect.html 跳转页解析出的真实文章链接;各 spec 的「还原成功」断言共用。 */
export const REAL_URL = 'https://mp.weixin.qq.com/s?__biz=MjM5NDgwNTE1MQ==&mid=22441122&idx=1&sn=abc123def456'

/** album-api.json fixture 对应的合集页链接(真站全噪声形态:scene + #wechat_redirect);合集各 spec 共用。 */
export const ALBUM_URL =
  'https://mp.weixin.qq.com/mp/appmsgalbum?action=getalbum&__biz=MzI0NTU3NTc5Ng==&album_id=4482506796406177793&scene=21#wechat_redirect'

/** 压平各延迟参数为零,让走抖动限速路径的用例保持毫秒级耗时;各 spec 零延迟配置的单点来源。 */
export const FAST_DELAYS = {
  pageDelayMs: 0,
  pageDelayJitterMs: 0,
  linkDelayMs: 0,
  linkDelayJitterMs: 0,
  retryDelayMs: 0,
}

/** {@link mockResponse} 的可配置项。 */
export interface MockResponseInit {
  status?: number
  url?: string
  body?: string
  setCookies?: string[]
  /** 可选的 `Location` 响应头(3xx 跳转用)。 */
  location?: string
  /** 除 `Location` 外的附加响应头(键名须小写,如 `retry-after`)。 */
  extraHeaders?: Record<string, string>
  /** 可选的流式响应体;提供时走 `response.body` 流式读取路径。 */
  bodyStream?: ReadableStream<Uint8Array>
}

/**
 * 构造最小可用的 Response stub(仅实现被测代码读取的字段)。
 * @param opts - 响应字段;缺省 status=200、无 Set-Cookie、无附加头。
 * @returns 伪 Response 对象。
 */
export function mockResponse(opts: MockResponseInit = {}): Response {
  const base: Record<string, unknown> = {
    status: opts.status ?? 200,
    url: opts.url ?? 'https://weixin.sogou.com/weixin',
    text: () => Promise.resolve(opts.body ?? ''),
    headers: {
      getSetCookie: () => opts.setCookies ?? [],
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'location') return opts.location ?? null
        return opts.extraHeaders?.[lower] ?? null
      },
    },
  }
  if (opts.bodyStream !== undefined) base.body = opts.bodyStream
  return base as unknown as Response
}
