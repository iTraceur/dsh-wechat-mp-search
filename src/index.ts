/**
 * deepseek-harness (dsh) 插件:零配置抓取搜狗微信搜索(weixin.sogou.com),
 * 提供 `weixin_search`/`weixin_search_all`/`get_weixin_article_content`/`resolve_weixin_links`
 * 四个工具，用于检索微信公众号文章、抓取正文并按需还原真实链接。
 * @module dsh-wechat-mp-search
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferValue, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_MAX_PAGES,
  DEFAULT_PAGE,
  doArticle,
  doSearch,
  doSearchAll,
  MAX_RESOLVE_LINKS,
  resolveConfig,
  resolveLinks,
} from './sogou.js'
import type { Config } from './config.js'

/** Cordis 插件名称。 */
export const name = 'wechat-mp-search'
/** 本插件仅依赖 `tools` 服务,不依赖 `shell`。 */
export const inject = ['tools']

// 配置契约(interface + schema)定义在 config.ts:该模块不得依赖 dsh 宿主专属包,
// 以便 MCP 独立入口(npx 运行,无 devDependencies)安全复用同一份 schema。
export { Config } from './config.js'

/** 单条搜索结果行的输出 JSON Schema。 */
const SEARCH_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', required: true, description: '文章标题。' },
    link: { type: 'string', required: true, description: '文章链接;iweixin 新结构下为微信签名直链(数分钟内过期,需及时消费),旧结构为搜狗跳转链接。' },
    real_url: { type: 'string', required: true, description: '微信公众号真实链接;iweixin 新结构下与 link 相同(直链),旧结构解析失败或 resolve_urls 为 false 时为空串。' },
    account: { type: 'string', required: true, description: '公众号名称;缺失为空串。' },
    snippet: { type: 'string', required: true, description: '结果摘要文本;缺失为空串。' },
    publish_time: { type: 'string', required: true, description: '发布时间文本;缺失为空串。' },
    page: { type: 'string', required: true, description: '结果所在页码。' },
  },
} as const

/** `weixin_search`/`weixin_search_all` 共用的输出 JSON Schema。 */
const SEARCH_PAGE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    results: { type: 'array', required: true, items: SEARCH_ROW_SCHEMA, description: '搜索结果列表;error 非空时必为空数组。' },
    blocked: { type: 'boolean', required: true, description: '是否命中反爬拦截(反爬页或 403/429/503,按指数退避重建会话重试后仍失败)。' },
    retry_after_seconds: { type: 'number', description: 'blocked 为 true 时建议等待的秒数,供调用方安排重试节奏;未拦截时省略。' },
    error: { type: 'string', description: '失败原因(传输层异常、非预期状态码等);调用正常完成时省略。' },
    single_page: { type: 'boolean', description: 'iweixin 新结构下为 true:首页即全部结果(约 50 条,翻页得到相同内容),无需继续翻页。' },
  },
} as const

/** `resolve_weixin_links` 的输出 JSON Schema。 */
const RESOLVE_LINKS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    results: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          link: { type: 'string', required: true, description: '绝对化后的搜狗跳转链接;非法输入原样回显。' },
          real_url: { type: 'string', required: true, description: '还原后的微信公众号真实链接;解析失败或非法输入为空串。' },
        },
      },
      description: '与输入顺序一致的还原结果列表。',
    },
  },
} as const

/**
 * 声明一个规范输出为紧凑 JSON 文本的工具输出定义。
 * @param schema - 工具输出的规范值 schema。
 * @returns `defineTool` 所需的 `output` 声明。
 */
function jsonOutput<const S extends ValueSchemaSpec>(schema: S): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

/**
 * 注册三个微信公众号搜索相关工具。
 * @param ctx - 插件上下文;工具注册的生命周期随 `ctx` 自动释放。
 * @param config - 插件配置,未提供字段使用默认值。
 */
export function apply(ctx: Context, config: Config = {}): void {
  const cfg = resolveConfig(config)

  ctx.tools.register(defineTool({
    name: 'weixin_search',
    description: '在搜狗微信搜索(weixin.sogou.com)中搜索微信公众号文章,返回单页结果。搜狗 2026-12 改版后单页约 50 条微信签名直链结果,即为全部结果。',
    parameters: {
      query: { type: 'string', required: true, description: '搜索关键词。' },
      // dsh-tools 参数 DSL 不支持 minimum 关键字,页码下界由下方 Math.max 钳制保证。
      page: { type: 'integer', description: '搜索结果页码,从 1 开始。默认 1。改版后搜狗忽略该参数,仅保留向后兼容。' },
      resolve_urls: {
        type: 'boolean',
        description: '是否逐条把搜狗跳转链接还原为真实链接(默认 true)。传 false 可跳过每条 0.2-0.6s 的解析开销,拿到结果后用 resolve_weixin_links 对需要的条目按需补齐。',
      },
    },
    output: jsonOutput(SEARCH_PAGE_OUTPUT_SCHEMA),
    async execute(args, exec) {
      const page = Math.max(DEFAULT_PAGE, args.page ?? DEFAULT_PAGE)
      return await doSearch(cfg, args.query, page, exec.signal, args.resolve_urls)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'weixin_search_all',
    description: '在搜狗微信搜索中聚合微信公众号文章搜索结果,直到空页、命中反爬拦截或达到页数上限为止。搜狗改版后首页即全部结果,本工具会在首页后自动停止。',
    parameters: {
      query: { type: 'string', required: true, description: '搜索关键词。' },
      max_pages: {
        type: 'integer',
        description: `最多翻页数。默认 ${DEFAULT_MAX_PAGES};不能突破插件配置的硬上限(当前为 ${cfg.maxPages})。`,
      },
      resolve_urls: {
        type: 'boolean',
        description: '是否逐页解析每条结果的真实链接(默认 true)。传 false 可大幅缩短多页聚合耗时,结果中 real_url 为空串。',
      },
    },
    output: jsonOutput(SEARCH_PAGE_OUTPUT_SCHEMA),
    async execute(args, exec) {
      return await doSearchAll(cfg, args.query, args.max_pages ?? DEFAULT_MAX_PAGES, exec.signal, args.resolve_urls)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'get_weixin_article_content',
    description: '抓取微信公众号文章正文纯文本。失败时返回以"获取文章内容失败:"开头的说明,而非抛出异常;直链签名过期或微信要求环境验证时同样返回说明文案,不做任何绕过。',
    parameters: {
      real_url: { type: 'string', required: true, description: '微信公众号文章真实链接(https://mp.weixin.qq.com/... )。' },
      referer: { type: 'string', description: '可选的 Referer 请求头,默认使用微信域名。' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
    },
    async execute(args, exec) {
      return await doArticle(cfg, args.real_url, args.referer, exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'resolve_weixin_links',
    description: '批量还原搜狗跳转链接为微信公众号文章真实链接;微信直链(mp.weixin.qq.com)输入原样透传。适合对 resolve_urls 为 false 的搜索结果按需补齐真实链接。',
    parameters: {
      links: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: `搜狗跳转链接或微信直链列表(相对或绝对),最多 ${MAX_RESOLVE_LINKS} 条。`,
      },
    },
    output: jsonOutput(RESOLVE_LINKS_OUTPUT_SCHEMA),
    async execute(args, exec) {
      return await resolveLinks(cfg, args.links, exec.signal)
    },
  }))
}
