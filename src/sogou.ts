/**
 * 搜狗微信搜索业务逻辑:会话级 cookie jar、请求间限速抖动、
 * 反爬命中后按指数退避重建会话重试、真实链接还原与正文抓取。
 * @module dsh-wechat-mp-search/sogou
 */

import { fetchOnce, jarToHeader, updateJar } from './http.js'
import { absolutizeLink, extractArticleText, extractIweixinResults, extractRealUrl, extractSearchResults, IWEIXIN_CARD_RE, isAntiSpider, isExpiredSignaturePage, isWeixinVerifyPage, normalizeWeixinArticleUrl } from './parse.js'
import type { LinksResolveResult, LinkResolveRow, RawSearchRow, ResolvedConfig, SearchPageResult, SearchRow } from './types.js'

/**
 * 内置默认 UA 的浏览器大版本号:UA 与 sec-ch-ua 共用的单一版本来源,
 * 升级默认 UA 时只改此处,两处指纹自然同步(黑名单定期拉黑过期版本,
 * 默认值需随发版滚动更新)。
 */
const BROWSER_MAJOR_VERSION = 142

/**
 * 默认浏览器 User-Agent(可经 `Config.userAgent` 覆盖)。
 * 现代浏览器更新频繁,过期 UA 本身就是反爬特征,故保持可配置。
 */
export const DEFAULT_USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${BROWSER_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${BROWSER_MAJOR_VERSION}.0.0.0`

/** 搜狗微信垂搜入口。2026-12 整站改版后直指 iweixin 端点,不再依赖旧端点 302 跳转。 */
const SEARCH_URL = 'https://www.sogou.com/iweixin'
const HOME_URL = 'https://weixin.sogou.com/'
const ARTICLE_URL_PREFIX = 'https://mp.weixin.qq.com/'

/**
 * 视为“被反爬拦截”的 HTTP 状态码:拒绝访问(403)、限流(429)、服务不可用(503)。
 * 这三者是搜狗拦爬最常见的形态,与反爬页同等对待(重建会话重试)。
 */
const BLOCKING_STATUSES: ReadonlySet<number> = new Set([403, 429, 503])

/** {@link doArticle} 失败时返回文案的固定前缀,供入口层描述文案引用,避免多处硬编码漂移。 */
export const ARTICLE_FAILURE_PREFIX = '获取文章内容失败:'
/** `weixin_search` 的 `page` 参数默认值。 */
export const DEFAULT_PAGE = 1
/** `weixin_search_all` 的 `max_pages` 参数默认值(小于 `ResolvedConfig.maxPages` 硬上限)。 */
export const DEFAULT_MAX_PAGES = 10

/** 通用 HTML 请求头里稳定的 Accept / Accept-Language 组合(Accept 对齐 Chrome 实际值)。 */
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7'
const HTML_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en;q=0.8'

/**
 * Chrome 导航请求的 Fetch Metadata 头(Sec-Fetch-*)。
 * 这些头浏览器必带、缺失即非浏览器特征,是反爬最常用的指纹之一;
 * 搜索/预热/链接解析均为搜狗站内导航,`Sec-Fetch-Site` 恒为 same-origin。
 */
const NAVIGATE_FETCH_METADATA_HEADERS: Readonly<Record<string, string>> = {
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
}

/**
 * 内置默认 UA(Chrome/Edge,版本见 {@link BROWSER_MAJOR_VERSION})对应的
 * 客户端提示头(sec-ch-ua)。指纹与默认 UA 成套:仅在 UA 为内置默认值时
 * 随请求发送;用户覆盖 UA 后版本无从对齐,发送矛盾指纹反而暴露伪造特征。
 * (2026-12 实测搜狗不校验这些头,省略不影响通过。)
 */
const CLIENT_HINT_HEADERS: Readonly<Record<string, string>> = {
  'sec-ch-ua': `"Chromium";v="${BROWSER_MAJOR_VERSION}", "Microsoft Edge";v="${BROWSER_MAJOR_VERSION}", "Not?A_Brand";v="24"`,
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
}

/** 与 dsh 插件 `Config` 默认值一致的完整默认配置。 */
export const DEFAULT_CONFIG: ResolvedConfig = {
  requestTimeoutMs: 15_000,
  maxOutputBytes: 8_000_000,
  linkDelayMs: 200,
  linkDelayJitterMs: 400,
  // 2026-12 元宝验证码升级后社区实测 3s 是稳定基线,默认对齐以降低拦截概率。
  pageDelayMs: 3000,
  pageDelayJitterMs: 1000,
  retryDelayMs: 2500,
  maxSearchAttempts: 3,
  userAgent: DEFAULT_USER_AGENT,
  articleCacheCapacity: 32,
  maxPages: 30,
}

/**
 * 数值配置钳制:非有限数(NaN/Infinity)或低于下界时回退默认值。
 * 覆盖不经 schemastery 校验、直接以 `Partial<ResolvedConfig>` 传入的调用方
 * (如 MCP 入口),保证运行时配置永远落在有效区间。
 * @param value - 调用方提供的原始值。
 * @param floor - 允许的最小值(含)。
 * @param fallback - 值非法时的回退默认值。
 * @returns 钳制后的有效值。
 */
function withFloor(value: number | undefined, floor: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= floor ? value : fallback
}

/**
 * 合并用户配置与默认值,并对每个数值字段做下界钳制,得到全部字段
 * 均有确定有效值的配置。dsh 入口与 MCP 入口共用,保证两个分发形态行为一致。
 * @param overrides - 调用方提供的可选配置覆盖。
 * @returns 所有字段均有确定值的配置。
 */
export function resolveConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    requestTimeoutMs: withFloor(overrides.requestTimeoutMs, 1, DEFAULT_CONFIG.requestTimeoutMs),
    maxOutputBytes: withFloor(overrides.maxOutputBytes, 0, DEFAULT_CONFIG.maxOutputBytes),
    linkDelayMs: withFloor(overrides.linkDelayMs, 0, DEFAULT_CONFIG.linkDelayMs),
    linkDelayJitterMs: withFloor(overrides.linkDelayJitterMs, 0, DEFAULT_CONFIG.linkDelayJitterMs),
    pageDelayMs: withFloor(overrides.pageDelayMs, 0, DEFAULT_CONFIG.pageDelayMs),
    pageDelayJitterMs: withFloor(overrides.pageDelayJitterMs, 0, DEFAULT_CONFIG.pageDelayJitterMs),
    retryDelayMs: withFloor(overrides.retryDelayMs, 0, DEFAULT_CONFIG.retryDelayMs),
    maxSearchAttempts: withFloor(overrides.maxSearchAttempts, 1, DEFAULT_CONFIG.maxSearchAttempts),
    userAgent:
      typeof overrides.userAgent === 'string' && overrides.userAgent.trim() !== ''
        ? overrides.userAgent
        : DEFAULT_CONFIG.userAgent,
    articleCacheCapacity: withFloor(overrides.articleCacheCapacity, 0, DEFAULT_CONFIG.articleCacheCapacity),
    maxPages: withFloor(overrides.maxPages, 0, DEFAULT_CONFIG.maxPages),
  }
}

/**
 * 取出 signal 的 abort 原因;未自定义原因时构造标准 AbortError,
 * 供取消传播路径统一抛出。
 * @param signal - 已 abort 的信号。
 * @returns 取消原因(通常是 `DOMException` AbortError)。
 */
function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

/**
 * 把任意抛出物转成可读的失败原因文本,空消息回退为固定文案。
 * @param error - 捕获到的任意异常。
 * @returns 非空的失败原因文本。
 */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.trim() === '' ? '未知错误' : text
}

/**
 * 等待 `[minMs, maxMs)` 之间的一个随机时长,用于请求间限速抖动。
 * 等待期间收到取消信号则立即中断并抛出 AbortError。
 * @param minMs - 最小延迟(毫秒)。
 * @param maxMs - 最大延迟上限(毫秒),需不小于 `minMs`。
 * @param signal - 可选的取消信号。
 */
export async function jitterDelay(minMs: number, maxMs: number, signal?: AbortSignal): Promise<void> {
  const span = Math.max(0, maxMs - minMs)
  const delay = minMs + (span > 0 ? Math.random() * span : 0)
  if (delay <= 0) return
  if (signal?.aborted) throw abortReasonOf(signal)
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReasonOf(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 构造 iweixin 搜索页 URL:搜索请求目标与翻页 Referer 的单一出处,
 * 端点或参数调整只需改此处(与 {@link SEARCH_URL}),避免模板串手抄失同步。
 * @param query - 搜索关键词。
 * @param page - 页码,从 1 开始。
 * @returns 完整搜索页 URL。
 */
function iweixinPageUrl(query: string, page: number): string {
  const search = new URLSearchParams({
    tab: 'weixin_vertical',
    s_from: 'result_up',
    query,
    page: String(page),
  })
  return `${SEARCH_URL}?${search.toString()}`
}

/**
 * 搜狗搜索请求头:可配置 User-Agent + 客户端提示 + Fetch Metadata,
 * 补齐现代浏览器导航请求的完整指纹;Referer 模拟真实翻页来源
 * (第 1 页来自首页,后续页来自上一页搜索结果)。
 * @param cfg - 已解析默认值的插件配置。
 * @param query - 搜索关键词(用于构造翻页 Referer)。
 * @param page - 当前页码。
 * @returns 请求头表。
 */
function searchHeaders(cfg: ResolvedConfig, query: string, page: number): Record<string, string> {
  const referer = page <= 1 ? HOME_URL : iweixinPageUrl(query, page - 1)
  return browserHeaders(cfg, referer)
}

/**
 * 全套搜狗请求共用的浏览器指纹头:可配置 User-Agent + 客户端提示 +
 * Fetch Metadata + Accept 系,可选附加 Referer(首页预热不带)。
 * 各请求共用同一套指纹,避免不同请求间指纹漂移。
 * @param cfg - 已解析默认值的插件配置。
 * @param referer - Referer 请求头;缺省时不发送该头。
 * @returns 请求头表。
 */
function browserHeaders(cfg: ResolvedConfig, referer?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': cfg.userAgent,
    // Client Hints 指纹与内置默认 UA 成套:用户覆盖 UA 时整体省略,
    // 而非发送无法对齐的矛盾指纹(见 CLIENT_HINT_HEADERS 注释)。
    ...(cfg.userAgent === DEFAULT_CONFIG.userAgent ? CLIENT_HINT_HEADERS : {}),
    Accept: HTML_ACCEPT,
    'Accept-Language': HTML_ACCEPT_LANGUAGE,
    ...NAVIGATE_FETCH_METADATA_HEADERS,
  }
  if (referer !== undefined) headers.Referer = referer
  return headers
}

/**
 * 会话预热:搜索前先访问搜狗首页取得 SNUID/SUV 等会话 cookie。
 * 冷会话(无任何 cookie)直接打搜索接口,是风控把会话识别为机器人的
 * 常见诱因;预热自身的传输失败不阻断搜索(由搜索请求按错误路径处理)。
 * @param cfg - 已解析默认值的插件配置。
 * @param jar - 即将用于搜索的 cookie jar(会被更新)。
 * @param signal - 可选的取消信号。
 * @returns 预热页是否通过反爬检查;首页即被拦截时为 false,
 *   调用方应视为会话已被风控盯上,直接进入退避重试。
 */
async function warmUpSession(cfg: ResolvedConfig, jar: Map<string, string>, signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetchOnce(HOME_URL, {
      headers: browserHeaders(cfg),
      timeoutMs: cfg.requestTimeoutMs,
      maxBodyBytes: cfg.maxOutputBytes,
      signal,
      cookieHeader: jarToHeader(jar),
    })
    updateJar(jar, res.setCookies)
    // 预热 200 但空体不视为被拦:预热失败本就不阻断流程,是否真的被
    // 风控锁定交给后续搜索请求的拦截形态判定(空体软拒绝在搜索路径
    // 由 isAntiSpider 兜底重试)。
    return res.status === 200 && (res.body.trim() === '' || !isAntiSpider(res.body, res.finalUrl))
  } catch (error) {
    if (signal?.aborted) throw error
    return true
  }
}

/** 退避等待在指数基数之上追加的固定抖动余量(毫秒),与 doSearch 重试路径一致。 */
const BACKOFF_JITTER_MS = 1000

/**
 * 第 `attempt` 次尝试失败后的退避基数(毫秒):按 2^(attempt-1) 指数增长。
 * 退避策略的唯一定义点——重试前的实际等待与建议等待秒数的估算
 * 均由它派生,避免两套算法失同步。
 * @param cfg - 已解析默认值的插件配置。
 * @param attempt - 刚失败的尝试序号(1 起)。
 * @returns 退避基数毫秒数。
 */
function backoffBaseMs(cfg: ResolvedConfig, attempt: number): number {
  return cfg.retryDelayMs * 2 ** (attempt - 1)
}

/**
 * 第 `attempt` 次尝试失败且尚未用尽重试次数时的统一退避等待:
 * 指数基数抖动后重建会话再试。
 * @param cfg - 已解析默认值的插件配置。
 * @param attempt - 刚失败的尝试序号(1 起)。
 * @param signal - 可选的取消信号。
 * @returns 是否还会重试;false 表示次数已用尽,调用方应返回失败结果。
 */
async function backoffBeforeRetry(cfg: ResolvedConfig, attempt: number, signal?: AbortSignal): Promise<boolean> {
  if (attempt >= cfg.maxSearchAttempts) return false
  const backoffMs = backoffBaseMs(cfg, attempt)
  await jitterDelay(backoffMs, backoffMs + BACKOFF_JITTER_MS, signal)
  return true
}

/**
 * 估算"用尽全部重试次数"的总退避时长(秒):求和对象与 doSearch 重试路径
 * 实际执行的等待序列同源,估算不会与真实行为失同步。
 * @param cfg - 已解析默认值的插件配置。
 * @returns 建议等待秒数。
 */
function estimateRetryAfterSeconds(cfg: ResolvedConfig): number {
  let totalMs = 0
  for (let attempt = 1; attempt < cfg.maxSearchAttempts; attempt++) {
    totalMs += backoffBaseMs(cfg, attempt) + BACKOFF_JITTER_MS
  }
  return Math.ceil(totalMs / 1000)
}

/**
 * 构造 `blocked` 页结果,并按当前重试策略给出建议等待秒数,
 * 供调用方(尤其是 Agent)安排重试节奏。服务端明确给出 Retry-After 时
 * 优先采信,否则按完整退避序列估算;两者均保底 30 秒——
 * 风控锁定通常以分钟计,过短的建议只会招致反复撞墙。
 * @param cfg - 已解析默认值的插件配置。
 * @param results - 已成功解析的行(如有)。
 * @param serverRetryAfterSeconds - 服务端 Retry-After 头解析出的秒数(可能缺省)。
 * @returns 带建议等待秒数的 blocked 结果。
 */
function blockedPageResult(
  cfg: ResolvedConfig,
  results: SearchRow[] = [],
  serverRetryAfterSeconds?: number,
): SearchPageResult {
  const hintSeconds = serverRetryAfterSeconds ?? estimateRetryAfterSeconds(cfg)
  return {
    results,
    blocked: true,
    retry_after_seconds: Math.max(30, hintSeconds),
  }
}

/**
 * 解析跳转链接的完整结果:真实链接 + 是否命中反爬。
 */
interface ResolveOutcome {
  /** 还原后的真实链接,失败为空串。 */
  url: string
  /** 跳转请求是否命中反爬拦截页。 */
  blocked: boolean
}

/**
 * 还原一个搜狗跳转链接对应的微信公众号真实链接(完整形态)。
 * 复用调用方传入的会话 cookie jar;网络异常按“未还原 + 未拦截”返回,
 * 反爬命中或 403/429/503 时通过 `blocked` 显式带出;搜狗直接 302 到
 * 微信文章页时直接采信最终 URL。外部取消信号触发时向上抛出 AbortError
 * 交由框架按取消处理。
 * @param cfg - 已解析默认值的插件配置。
 * @param link - 已绝对化的搜狗跳转链接。
 * @param jar - 当前搜索会话的 cookie jar(会被更新)。
 * @param signal - 可选的取消信号。
 * @returns 还原结果(链接 + 拦截标记)。
 */
export async function resolveRealUrlDetailed(
  cfg: ResolvedConfig,
  link: string,
  jar: Map<string, string>,
  signal?: AbortSignal,
): Promise<ResolveOutcome> {
  try {
    const res = await fetchOnce(link, {
      headers: browserHeaders(cfg, 'https://weixin.sogou.com/'),
      timeoutMs: cfg.requestTimeoutMs,
      maxBodyBytes: cfg.maxOutputBytes,
      signal,
      cookieHeader: jarToHeader(jar),
    })
    updateJar(jar, res.setCookies)
    // 搜狗新版会把部分跳转链接直接 302 到微信文章页:最终 URL 已是真实
    // 链接,无需再从 body 提取,直接采信。
    if (res.finalUrl.startsWith(ARTICLE_URL_PREFIX)) return { url: res.finalUrl, blocked: false }
    if (res.status !== 200) {
      // 403/429/503 与反爬页同样说明会话已被风控盯上:剩余链接继续逐条
      // 请求只会浪费限速时间并加重风控记录,由调用方短路整页。
      return { url: '', blocked: BLOCKING_STATUSES.has(res.status) }
    }
    if (isAntiSpider(res.body, res.finalUrl)) return { url: '', blocked: true }
    // body 内嵌地址只信任微信文章域,异常片段不得把不可信 URL 带给调用方。
    const realUrl = extractRealUrl(res.body)
    return { url: realUrl.startsWith(ARTICLE_URL_PREFIX) ? realUrl : '', blocked: false }
  } catch (error) {
    if (signal?.aborted) throw error
    return { url: '', blocked: false }
  }
}

/**
 * 执行一次单页搜狗微信搜索,含全部反爬增强项:
 * 会话预热 + 会话 cookie jar(同一 attempt 内共享)、请求间限速抖动、
 * 命中反爬后按指数退避重建全新会话重试(`cfg.maxSearchAttempts` 次)、
 * 跳转解析命中反爬时短路整页并标记 blocked。
 * @param cfg - 已解析默认值的插件配置。
 * @param query - 搜索关键词。
 * @param page - 页码,从 1 开始。
 * @param signal - 可选的取消信号。
 * @param resolveUrls - 是否逐条解析真实链接;false 时 `real_url` 全为空串,
 *   由调用方按需补齐。默认 true。
 * @param sharedJar - 翻页聚合时可传入调用方持有的共享会话 jar:第 1 次尝试
 *   直接复用该会话(调用方已预热,不再重复请求首页),重试时仍重建全新会话。
 * @returns 本页结果、是否命中反爬拦截、建议等待秒数(`retry_after_seconds`,
 *   仅 blocked 时),以及失败原因(`error`,成功时省略)。
 */
export async function doSearch(
  cfg: ResolvedConfig,
  query: string,
  page: number,
  signal?: AbortSignal,
  resolveUrls: boolean = true,
  sharedJar?: Map<string, string>,
): Promise<SearchPageResult> {
  for (let attempt = 1; attempt <= cfg.maxSearchAttempts; attempt++) {
    // 共享会话只在第 1 次尝试沿用调用方传入的 jar 并跳过预热;
    // 其余情况(含每次重试)都重建全新会话,避免被标记的会话继续撞墙。
    const reuseShared = sharedJar !== undefined && attempt === 1
    const jar = reuseShared ? sharedJar : new Map<string, string>()
    // 会话预热:先取得 SNUID/SUV 等会话 cookie 再发搜索请求,
    // 降低冷启动会话被风控识别为机器人的概率;预热自身的传输失败不阻断。
    // 预热页本身命中反爬说明会话尚未建立就被拦截,直接按反爬路径退避重试。
    const warmedUp = reuseShared ? true : await warmUpSession(cfg, jar, signal)
    if (!warmedUp) {
      if (!(await backoffBeforeRetry(cfg, attempt, signal))) return blockedPageResult(cfg)
      continue
    }
    let res
    try {
      // 2026-12 改版后 iweixin 端点的标准参数(社区抓包验证)由
      // iweixinPageUrl 单源构造;page 保留以兼容聚合翻页语义,搜狗单页即
      // 全部结果时忽略该参数。
      res = await fetchOnce(iweixinPageUrl(query, page), {
        headers: searchHeaders(cfg, query, page),
        timeoutMs: cfg.requestTimeoutMs,
        maxBodyBytes: cfg.maxOutputBytes,
        signal,
        cookieHeader: jarToHeader(jar),
      })
    } catch (error) {
      // 外部取消:向上传播,由框架按"工具被取消"处理,而非伪装成空结果。
      if (signal?.aborted) throw error
      // 传输层异常(超时/DNS/连接失败)属瞬时失败:与反爬同样按指数退避
      // 重建会话重试;用尽后把最后一次 error 带出,而不是静默返回空结果,
      // 与"搜索确实没有结果"保持可区分。
      if (!(await backoffBeforeRetry(cfg, attempt, signal))) {
        return { results: [], blocked: false, error: errorText(error) }
      }
      continue
    }
    updateJar(jar, res.setCookies)

    if (res.status !== 200) {
      const blocking = BLOCKING_STATUSES.has(res.status)
      // 403/429/503 是搜狗拦爬的常见形态,与反爬页同样重建会话重试,
      // 用尽后按服务端 Retry-After(如有)给出建议等待秒数。
      if (blocking && !(await backoffBeforeRetry(cfg, attempt, signal))) {
        return { ...blockedPageResult(cfg, [], res.retryAfterSeconds), error: `搜狗返回 HTTP ${res.status}` }
      }
      if (!blocking) return { results: [], blocked: false, error: `搜狗返回 HTTP ${res.status}` }
      continue
    }

    if (isAntiSpider(res.body, res.finalUrl)) {
      if (!(await backoffBeforeRetry(cfg, attempt, signal))) {
        return blockedPageResult(cfg, [], res.retryAfterSeconds)
      }
      continue
    }

    // iweixin 新结构(2026-12 搜狗整站改版):结果卡直链即微信真实链接,
    // 无需逐条解析跳转页;旧结构仍走 news-list + 跳转页还原路径。
    if (IWEIXIN_CARD_RE.test(res.body)) {
      const rows = extractIweixinResults(res.body)
      // 结构自检:页面含结果卡但一行未解析出,大概率是搜狗微调了卡片内部
      // 结构(标题锚点等形态变化),调用方只会看到空结果——留一条 stderr
      // 线索供排查,不改变返回形状。
      if (rows.length === 0) {
        console.warn('[dsh-wechat-mp-search] 页面含 iweixin 结果卡但解析出 0 行:搜狗页面结构可能已调整,建议提 issue 反馈')
      }
      // 新结构下单页即全部结果:搜狗已忽略 page 参数,翻页只会得到相同
      // 结果,以 single_page 带出终止信号,供聚合方提前停止翻页。
      return { results: resolveIweixinRows(rows, page), blocked: false, single_page: true }
    }
    const { results, blocked } = await resolveRows(cfg, extractSearchResults(res.body), jar, page, resolveUrls, signal)
    if (blocked) return blockedPageResult(cfg, results)
    return { results, blocked: false }
  }
  return blockedPageResult(cfg)
}

/**
 * 把原始解析行组装为输出行形状;输出行对象的唯一定义点,
 * blocked 短路与正常路径共用。
 * @param row - 原始解析行。
 * @param page - 页码,写入 `page` 字段。
 * @param link - 相对链接绝对化后的跳转/直链。
 * @param realUrl - 还原出的真实链接(未还原时为空串)。
 * @returns 输出结果行。
 */
function toSearchRow(row: RawSearchRow, page: number, link: string, realUrl: string): SearchRow {
  return {
    title: row.title, link, real_url: realUrl, publish_time: row.publish_time,
    account: row.account, snippet: row.snippet, page: String(page),
  }
}

/**
 * 组装 iweixin 新结构的直链结果行:直链即真实链接,resolve_urls 在此为
 * no-op,省去逐条请求与限速等待;非可信域的行与旧结构路径一致地丢弃。
 * @param rows - {@link extractIweixinResults} 解析出的原始行。
 * @param page - 页码,写入每行的 `page` 字段。
 * @returns 组装完成的结果行。
 */
function resolveIweixinRows(rows: readonly RawSearchRow[], page: number): SearchRow[] {
  const results: SearchRow[] = []
  for (const row of rows) {
    const link = absolutizeLink(row.link)
    // 非可信域(搜狗/微信直链域)的绝对链接视为不可信(防会话 cookie
    // 外泄),整行丢弃。
    if (link === '') continue
    results.push(toSearchRow(row, page, link, link))
  }
  return results
}

/**
 * 解析旧结构单页搜索结果行并组装为输出形状:逐条还原跳转链接,
 * 条间按 `linkDelayMs` 抖动限速;行对象经 {@link toSearchRow} 单点组装,
 * blocked 短路与正常路径共用。
 * @param cfg - 已解析默认值的插件配置。
 * @param rows - 页面解析出的原始行。
 * @param jar - 当前会话 cookie jar(逐条解析时随解析更新)。
 * @param page - 页码,写入每行的 `page` 字段。
 * @param resolveUrls - 是否逐条还原真实链接;false 时 `real_url` 全为空串。
 * @param signal - 可选的取消信号。
 * @returns 组装完成的结果行;`blocked` 表示跳转阶段命中反爬(结果不完整)。
 */
async function resolveRows(
  cfg: ResolvedConfig,
  rows: readonly RawSearchRow[],
  jar: Map<string, string>,
  page: number,
  resolveUrls: boolean,
  signal: AbortSignal | undefined,
): Promise<{ results: SearchRow[]; blocked: boolean }> {
  const results: SearchRow[] = []
  for (const row of rows) {
    const link = absolutizeLink(row.link)
    // 非可信域(搜狗/微信直链域)的绝对链接视为不可信(防会话 cookie
    // 外泄),整行丢弃。
    if (link === '') continue
    if (!resolveUrls) {
      results.push(toSearchRow(row, page, link, ''))
      continue
    }
    await jitterDelay(cfg.linkDelayMs, cfg.linkDelayMs + cfg.linkDelayJitterMs, signal)
    const resolved = await resolveRealUrlDetailed(cfg, link, jar, signal)
    // 跳转阶段命中反爬说明会话已被污染:剩余链接不再逐条请求——
    // 只会浪费限速时间并加重风控记录。已解析的行保留,未解析的行
    // `real_url` 为空串,整体按 blocked 返回。
    if (resolved.blocked) {
      results.push(toSearchRow(row, page, link, ''))
      return { results, blocked: true }
    }
    results.push(toSearchRow(row, page, link, resolved.url))
  }
  return { results, blocked: false }
}

/**
 * 按 `weixin_search_all` 语义聚合多页搜索:请求页数被 `cfg.maxPages`
 * 硬钳制;页间执行限速抖动;空页(已无更多结果)、命中反爬或某页出错
 * 立即停止,并把该页的 `blocked`/`error` 原样带出,避免中间页的失败
 * 被"聚合成功"掩盖。
 * 跨页按 `real_url`(缺失时退化为 `link`)去重,搜狗多页之间偶发的
 * 重复条目不再重复呈现。
 * 与原 Python MCP 的翻页终止条件保持一致。
 * @param cfg - 已解析默认值的插件配置。
 * @param query - 搜索关键词。
 * @param maxPages - 请求的最大翻页数(默认入口层取 10)。
 * @param signal - 可选的取消信号。
 * @param resolveUrls - 是否逐条解析真实链接;透传给 {@link doSearch}。默认 true。
 * @returns 聚合结果、是否命中反爬拦截、建议等待秒数(`retry_after_seconds`,
 *   仅 blocked 时),以及中途失败原因(`error`,成功时省略)。
 */
export async function doSearchAll(
  cfg: ResolvedConfig,
  query: string,
  maxPages: number,
  signal?: AbortSignal,
  resolveUrls: boolean = true,
): Promise<SearchPageResult> {
  const limit = Math.min(Math.max(0, Math.floor(maxPages)), cfg.maxPages)
  const results: SearchRow[] = []
  // 整个聚合过程共享一个会话:仅预热一次,后续每页与链接解析复用,
  // 避免每页弃旧建新会话(多一次首页请求,且频繁换会话本身就是机器人特征);
  // 预热即被拦时退回每页自建会话,由 doSearch 的重试路径处理。
  const sharedJar = new Map<string, string>()
  const warmedUp = await warmUpSession(cfg, sharedJar, signal)
  const jar = warmedUp ? sharedJar : undefined
  // 同一文章可能在一页解析出 real_url、在另一页仅剩跳转 link:
  // 两个键各自记录、命中任一即视为重复。
  const seenReal = new Set<string>()
  const seenLink = new Set<string>()
  for (let page = 1; page <= limit; page++) {
    if (page > 1) await jitterDelay(cfg.pageDelayMs, cfg.pageDelayMs + cfg.pageDelayJitterMs, signal)
    const pageResult = await doSearch(cfg, query, page, signal, resolveUrls, jar)
    for (const row of pageResult.results) {
      const duplicated =
        (row.real_url !== '' && seenReal.has(row.real_url)) || (row.link !== '' && seenLink.has(row.link))
      if (duplicated) continue
      if (row.real_url !== '') seenReal.add(row.real_url)
      if (row.link !== '') seenLink.add(row.link)
      results.push(row)
    }
    if (
      pageResult.blocked || pageResult.error !== undefined
      || pageResult.results.length === 0 || pageResult.single_page
    ) {
      // 仅 results 用聚合行覆盖,blocked/error/retry_after_seconds/single_page
      // 原样透传。
      return { ...pageResult, results }
    }
  }
  return { results, blocked: false }
}

/** `resolve_weixin_links` 单次接受的链接数量上限,防止误传超长列表打爆搜狗。 */
export const MAX_RESOLVE_LINKS = 50

/**
 * 批量还原搜狗跳转链接为微信公众号真实链接(供 `resolve_urls=false` 的
 * 搜索结果事后按需解析)。整个过程共享一个会话:仅预热一次,逐条解析,
 * 条间按 `linkDelayMs` 抖动限速;重复出现的同一跳转链接只在首次解析时
 * 发请求,其余直接复用结果;非搜狗域的非法链接直接返回空串不发请求。
 * 预热失败不阻断流程(链接解析自带状态码处理);解析失败的链接返回空串;
 * 外部取消信号触发时向上抛出 AbortError 交由框架按取消处理。
 * @param cfg - 已解析默认值的插件配置。
 * @param links - 搜狗跳转链接列表(相对或绝对),最多 `MAX_RESOLVE_LINKS` 条。
 * @param signal - 可选的取消信号。
 * @returns 与输入顺序一致的还原结果;`link` 为绝对化后的链接(非法输入
 *   原样回显),`real_url` 解析失败为空串。
 */
export async function resolveLinks(
  cfg: ResolvedConfig,
  links: readonly string[],
  signal?: AbortSignal,
): Promise<LinksResolveResult> {
  const results: LinkResolveRow[] = []
  const jar = new Map<string, string>()
  // 调用内备忘:同一跳转链接(含解析失败的情形)只请求一次。
  const memo = new Map<string, string>()
  // 预热仅提升成功率,失败(含首页即被拦)不阻断流程。
  await warmUpSession(cfg, jar, signal)
  for (const raw of links.slice(0, MAX_RESOLVE_LINKS)) {
    if (signal?.aborted) throw abortReasonOf(signal)
    const link = absolutizeLink(raw)
    if (link === '') {
      results.push({ link: raw, real_url: '' })
      continue
    }
    // iweixin 新结构的微信直链本身即真实链接,原样透传,不发解析请求。
    if (normalizeWeixinArticleUrl(link) !== undefined) {
      results.push({ link, real_url: link })
      continue
    }
    const memoHit = memo.get(link)
    if (memoHit !== undefined) {
      results.push({ link, real_url: memoHit })
      continue
    }
    await jitterDelay(cfg.linkDelayMs, cfg.linkDelayMs + cfg.linkDelayJitterMs, signal)
    const realUrl = (await resolveRealUrlDetailed(cfg, link, jar, signal)).url
    memo.set(link, realUrl)
    results.push({ link, real_url: realUrl })
  }
  return { results }
}

/**
 * 文章正文 LRU 缓存:键为真实链接,值为成功提取的正文。
 * 容量由 `cfg.articleCacheCapacity` 控制(0 表示禁用)。
 */
const articleCache = new Map<string, string>()

/**
 * 读取正文缓存并以 LRU 方式提升该条目为最近使用。
 * @param cfg - 已解析默认值的插件配置。
 * @param realUrl - 文章真实链接(缓存键)。
 * @returns 命中的正文;未命中或缓存禁用为 undefined。
 */
function cachedArticle(cfg: ResolvedConfig, realUrl: string): string | undefined {
  if (cfg.articleCacheCapacity <= 0) return undefined
  const hit = articleCache.get(realUrl)
  if (hit === undefined) return undefined
  articleCache.delete(realUrl)
  articleCache.set(realUrl, hit)
  return hit
}

/**
 * 写入正文缓存并按容量裁剪最旧条目(缓存禁用时为空操作)。
 * @param cfg - 已解析默认值的插件配置。
 * @param realUrl - 文章真实链接(缓存键)。
 * @param text - 成功提取的正文。
 */
function storeArticle(cfg: ResolvedConfig, realUrl: string, text: string): void {
  if (cfg.articleCacheCapacity <= 0) return
  articleCache.set(realUrl, text)
  while (articleCache.size > cfg.articleCacheCapacity) {
    const oldest = articleCache.keys().next().value
    if (oldest === undefined) break
    articleCache.delete(oldest)
  }
}

/**
 * 抓取微信公众号文章正文。任何失败都不抛异常,而是返回
 * `"获取文章内容失败: <原因>"` 形式的字符串;仅外部取消信号触发时
 * 向上抛出 AbortError,交由框架按取消处理。
 * 增强项:成功正文按 LRU 缓存(`cfg.articleCacheCapacity`,0 禁用);
 * 429/5xx/网络异常这类瞬时失败自动退避后重试一次,退避优先遵循服务端
 * `Retry-After` 头,缺省时用本地固定抖动。
 * @param cfg - 已解析默认值的插件配置。
 * @param realUrl - 微信公众号文章真实链接。
 * @param referer - 可选 Referer 请求头。
 * @param signal - 可选的取消信号。
 * @returns 正文纯文本,或失败提示字符串。
 */
export async function doArticle(
  cfg: ResolvedConfig,
  realUrl: string,
  referer: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  // 直链形态在此统一收口:大小写变体放行、带端口/异域/非法输入拒绝,
  // http 协议升级为 https(iweixin 直链为 http 形态,微信侧本会 301,
  // 提前升级免去一跳,正文缓存键随之跨协议统一)。
  const normalized = normalizeWeixinArticleUrl(realUrl)
  if (normalized === undefined) {
    return `${ARTICLE_FAILURE_PREFIX} 未拿到有效的微信公众号文章链接`
  }
  realUrl = normalized
  const cached = cachedArticle(cfg, realUrl)
  if (cached !== undefined) return cached

  const headers = browserHeaders(cfg, referer ?? 'https://mp.weixin.qq.com/')
  const attemptOnce = async (): Promise<{
    ok: boolean
    text: string
    retryable: boolean
    retryAfterSeconds?: number
  }> => {
    try {
      const res = await fetchOnce(realUrl, {
        headers,
        timeoutMs: cfg.requestTimeoutMs,
        maxBodyBytes: cfg.maxOutputBytes,
        signal,
      })
      if (res.status !== 200) {
        // 429 与 5xx 是典型的瞬时失败,值得重试;其余状态码重试无益。
        const retryable = res.status === 429 || res.status >= 500
        return {
          ok: false,
          text: `HTTP 状态码 ${res.status}`,
          retryable,
          retryAfterSeconds: res.retryAfterSeconds,
        }
      }
      // 微信环境校验/安全拦截页:合规边界内不做任何绕过,明确提示用户
      // 在浏览器中完成验证;重试无益,确定性失败。
      if (isWeixinVerifyPage(res.body)) {
        return {
          ok: false,
          text: '微信要求环境验证:该链接需在浏览器中打开并通过验证后才能访问',
          retryable: false,
        }
      }
      // 签名直链失效:签名有时效,过期后需重新搜索获取新链接;重试同样无益。
      if (isExpiredSignaturePage(res.body)) {
        return {
          ok: false,
          text: '文章链接签名无效或已过期:请重新搜索获取新的文章链接后再抓取正文',
          retryable: false,
        }
      }
      const text = extractArticleText(res.body)
      if (!text) return { ok: false, text: '未能解析到正文内容', retryable: false }
      return { ok: true, text, retryable: false }
    } catch (error) {
      if (signal?.aborted) throw error
      return { ok: false, text: errorText(error), retryable: true }
    }
  }

  let outcome = await attemptOnce()
  if (!outcome.ok && outcome.retryable) {
    // 优先遵循服务端 Retry-After 头;缺省时按本地固定抖动退避后重试一次。
    const retryAfterMs = (outcome.retryAfterSeconds ?? 0) * 1000
    if (retryAfterMs > 0) {
      await jitterDelay(retryAfterMs, retryAfterMs, signal)
    } else {
      await jitterDelay(1500, 2500, signal)
    }
    outcome = await attemptOnce()
  }
  if (outcome.ok) {
    storeArticle(cfg, realUrl, outcome.text)
    return outcome.text
  }
  return `${ARTICLE_FAILURE_PREFIX} ${outcome.text}`
}
