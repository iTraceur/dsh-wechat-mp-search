/**
 * 共享类型定义:解析后的搜索结果行与已解析默认值的配置。
 * 插件配置接口 `Config`(带 schemastery 校验)定义在 `index.ts`,
 * 与 dsh 官方插件惯例保持一致(接口与运行时 schema 同名同文件)。
 * @module dsh-wechat-mp-search/types
 */

/** 单条搜狗微信搜索结果。 */
export interface SearchRow {
  /** 文章标题(已去标签、HTML 实体解码)。 */
  title: string
  /** 搜狗跳转链接(已绝对化)。 */
  link: string
  /** 还原后的微信公众号真实链接;解析失败为空串。 */
  real_url: string
  /** 公众号名称(取自其所属结果块);缺失为空串。 */
  account: string
  /** 结果摘要文本(取自其所属结果块);缺失为空串。 */
  snippet: string
  /** 本条结果的发布时间文本(取自其所属结果块);该条缺失为空串。 */
  publish_time: string
  /** 结果所在的搜索页码(字符串形式,与原 Python MCP 保持一致)。 */
  page: string
}

/** `resolve_weixin_links` 的单条还原结果。 */
export interface LinkResolveRow {
  /** 绝对化后的搜狗跳转链接;无法绝对化的输入原样回显。 */
  link: string
  /** 还原后的微信公众号真实链接;解析失败或非法输入为空串。 */
  real_url: string
}

/** `resolve_weixin_links` 的完整结果。 */
export interface LinksResolveResult {
  /** 与输入顺序一致的还原结果列表。 */
  results: LinkResolveRow[]
}

/** 一次单页搜索的完整结果。 */
export interface SearchPageResult {
  /** 本页解析出的搜索结果行;`error` 非空时必为空数组。 */
  results: SearchRow[]
  /**
   * 是否命中反爬拦截:命中反爬页,或 403/429/503 这类明确的拒绝/限流状态码,
   * 且按指数退避重建会话重试至用尽后仍然失败。仅表示"搜狗在拦我们"。
   */
  blocked: boolean
  /**
   * `blocked` 为 true 时建议调用方等待的秒数(按退避策略估算),
   * 帮助 Agent 决定重试节奏;未拦截时省略。
   */
  retry_after_seconds?: number
  /**
   * 失败原因;调用正常完成(含确实没有结果)时省略该字段。
   *
   * 与 `blocked` 分工:`blocked` 只表达被拦截,而传输层异常(超时、DNS、
   * 连接失败)与非预期状态码(如 500)既不属于"没有结果"也不属于"被拦截",
   * 必须靠该字段与"搜索确实无结果"区分,避免静默伪装成空结果。
   */
  error?: string
  /**
   * iweixin 新结构(2026-12 搜狗整站改版)下首页即全部结果(约 50 条,
   * 搜狗已忽略 `page` 参数):true 表示调用方无需翻页,翻页只会得到
   * 完全相同的结果。旧结构与失败路径省略该字段。
   */
  single_page?: boolean
}

/** 四项反爬增强能力的可调参数,全部字段均已解析出默认值。 */
export interface ResolvedConfig {
  /** 单次 HTTP 请求超时(毫秒)。默认 15000。 */
  requestTimeoutMs: number
  /** 响应体最大字节数,超出则截断(安全网)。默认 8_000_000。 */
  maxOutputBytes: number
  /** 解析链接之间的最小延迟(毫秒)。默认 200。 */
  linkDelayMs: number
  /** 解析链接之间在最小延迟基础上的随机抖动上限(毫秒)。默认 400。 */
  linkDelayJitterMs: number
  /** 翻页之间的最小延迟(毫秒)。默认 1000。 */
  pageDelayMs: number
  /** 翻页之间在最小延迟基础上的随机抖动上限(毫秒)。默认 1000。 */
  pageDelayJitterMs: number
  /** 命中反爬后重建会话重试前的最小延迟(毫秒)。默认 2500。 */
  retryDelayMs: number
  /** 单次搜索的最大尝试次数(含首次),命中拦截后按指数退避重建会话重试。默认 3。 */
  maxSearchAttempts: number
  /** 搜狗请求使用的 User-Agent;空串回退默认值。 */
  userAgent: string
  /** 文章正文 LRU 缓存容量(条);0 表示禁用缓存。默认 32。 */
  articleCacheCapacity: number
  /** `weixin_search_all` 的 `max_pages` 不可被参数突破的硬上限。默认 30。 */
  maxPages: number
}

/** 解析出的标题/时间配对(内部使用,尚未绝对化链接)。 */
export interface RawSearchRow {
  title: string
  link: string
  publish_time: string
  account: string
  snippet: string
}
