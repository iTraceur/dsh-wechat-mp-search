#!/usr/bin/env node
/**
 * MCP server 入口:把本包的核心搜索/抓取能力(会话预热与复用、请求限速抖动、
 * 命中反爬后指数退避重建会话重试、文章正文缓存)以标准 MCP
 * 工具形式暴露给任意 MCP 客户端(Claude Code / Cursor / Codex 等)。
 * 与 dsh 插件入口(`index.ts`)共享 `sogou.ts` 同一套核心逻辑与配置契约(`config.ts`),
 * 默认零配置运行;需要自定义时可用 `--config <文件>` 或 `WECHAT_MP_SEARCH_*` 环境变量。
 * 各工具的 handler 均把 MCP 请求的 `extra.signal` 透传给核心逻辑,
 * 使客户端取消请求时能真正中断在途 HTTP 请求与限速等待。
 * @module dsh-wechat-mp-search/mcp-server
 */

import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { DEFAULT_ALBUM_COUNT, doAlbumPage, MAX_ALBUM_COUNT } from './album.js'
import { Config } from './config.js'
import { DEFAULT_MAX_PAGES, DEFAULT_PAGE, doArticle, doSearch, doSearchAll, MAX_RESOLVE_LINKS, resolveConfig, resolveLinks } from './sogou.js'
import type { ResolvedConfig } from './types.js'

const { version: PACKAGE_VERSION } = createRequire(import.meta.url)('../package.json') as { version: string }

/** MCP 工具输出的 JSON 文本内容块。 */
function jsonText(value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text' as const, text: JSON.stringify(value) }]
}

/** 注册 `weixin_search` 与 `weixin_search_all` 两个搜索类工具。 */
function registerSearchTools(server: McpServer, cfg: ResolvedConfig): void {
  server.registerTool(
    'weixin_search',
    {
      description:
        '在搜狗微信搜索(weixin.sogou.com)中搜索微信公众号文章,返回单页结果。搜狗 2026-12 改版后单页约 50 条微信签名直链结果,即为全部结果。',
      inputSchema: {
        query: z.string().describe('搜索关键词'),
        page: z.number().int().min(1).optional().describe('搜索结果页码,从 1 开始,默认 1。改版后搜狗忽略该参数,仅保留向后兼容'),
        resolve_urls: z
          .boolean()
          .optional()
          .describe('是否逐条把搜狗跳转链接还原为真实链接,默认 true;传 false 可跳过每条 0.2-0.6s 的解析开销'),
      },
    },
    async ({ query, page, resolve_urls }, extra) => {
      const result = await doSearch(cfg, query, page ?? DEFAULT_PAGE, extra.signal, resolve_urls)
      return { content: jsonText(result) }
    },
  )

  server.registerTool(
    'weixin_search_all',
    {
      description:
        '聚合微信公众号文章搜索结果,直到空页、命中反爬拦截或达到页数上限为止。搜狗改版后首页即全部结果,本工具会在首页后自动停止。',
      inputSchema: {
        query: z.string().describe('搜索关键词'),
        max_pages: z.number().int().min(1).optional().describe('最多翻页数,默认 10;不可超过服务端硬上限'),
        resolve_urls: z
          .boolean()
          .optional()
          .describe('是否逐页解析每条结果的真实链接,默认 true;传 false 可大幅缩短多页聚合耗时,结果中 real_url 为空串'),
      },
    },
    async ({ query, max_pages, resolve_urls }, extra) => {
      const result = await doSearchAll(cfg, query, max_pages ?? DEFAULT_MAX_PAGES, extra.signal, resolve_urls)
      return { content: jsonText(result) }
    },
  )
}

/** 注册 `get_weixin_album_articles` 合集文章列表工具。 */
function registerAlbumTool(server: McpServer, cfg: ResolvedConfig): void {
  server.registerTool(
    'get_weixin_album_articles',
    {
      description:
        '解析微信合集(专辑)页链接,拉取合集内公众号文章列表:标题、规范永久链接(不过期,可直接用于 get_weixin_article_content)、发布时间、付费标记与翻页游标。接口为微信公开页面数据,无需会话预热。',
      inputSchema: {
        album_url: z.string().describe('微信合集页链接(mp.weixin.qq.com/mp/appmsgalbum 形态,公众号合集页"复制链接"可得)'),
        count: z.number().int().min(1).max(MAX_ALBUM_COUNT).optional().describe(`单页返回条数,默认 ${DEFAULT_ALBUM_COUNT}`),
        begin_msgid: z.string().optional().describe('翻页游标:上一页结果 next_cursor.begin_msgid,与 begin_itemidx 成对提供'),
        begin_itemidx: z.string().optional().describe('翻页游标:上一页结果 next_cursor.begin_itemidx,与 begin_msgid 成对提供'),
      },
    },
    async ({ album_url, count, begin_msgid, begin_itemidx }, extra) => {
      const msgid = begin_msgid || undefined
      const itemidx = begin_itemidx || undefined
      if ((msgid === undefined) !== (itemidx === undefined)) {
        return {
          content: jsonText({
            album_title: '',
            account: '',
            description: '',
            article_count: 0,
            articles: [],
            has_more: false,
            error: '翻页游标 begin_msgid 与 begin_itemidx 必须成对提供(即上一页结果中的 next_cursor)',
          }),
        }
      }
      const cursor = msgid !== undefined && itemidx !== undefined ? { begin_msgid: msgid, begin_itemidx: itemidx } : undefined
      const result = await doAlbumPage(cfg, album_url, cursor, count ?? DEFAULT_ALBUM_COUNT, extra.signal)
      return { content: jsonText(result) }
    },
  )
}

/** 注册 `resolve_weixin_links` 批量链接还原工具。 */
function registerResolveTool(server: McpServer, cfg: ResolvedConfig): void {
  server.registerTool(
    'resolve_weixin_links',
    {
      description:
        '批量还原搜狗跳转链接为微信公众号文章真实链接;微信直链(mp.weixin.qq.com)输入原样透传。适合对 resolve_urls 为 false 的搜索结果按需补齐真实链接。',
      inputSchema: {
        links: z.array(z.string()).describe(`搜狗跳转链接或微信直链列表(相对或绝对),最多 ${MAX_RESOLVE_LINKS} 条`),
      },
    },
    async ({ links }, extra) => {
      const result = await resolveLinks(cfg, links, extra.signal)
      return { content: jsonText(result) }
    },
  )
}

/** 注册 `get_weixin_article_content` 正文抓取工具。 */
function registerArticleTool(server: McpServer, cfg: ResolvedConfig): void {
  server.registerTool(
    'get_weixin_article_content',
    {
      description:
        '抓取微信公众号文章正文纯文本。失败时返回以"获取文章内容失败:"开头的说明,而非报错;直链签名过期或微信要求环境验证时同样返回说明文案,不做任何绕过。',
      inputSchema: {
        real_url: z.string().describe('微信公众号文章真实链接(https://mp.weixin.qq.com/...)'),
        referer: z.string().optional().describe('可选的 Referer 请求头'),
      },
    },
    async ({ real_url, referer }, extra) => {
      const content = await doArticle(cfg, real_url, referer, extra.signal)
      return { content: [{ type: 'text' as const, text: content }] }
    },
  )
}

/**
 * 创建已注册五个微信公众号搜索工具的 MCP server。
 * 供 stdio 启动与测试(InMemoryTransport)复用。
 * @param config - 可选配置覆盖,字段与 dsh 插件的 `Config` 一致,缺省取默认值。
 * @returns 已完成工具注册、尚未连接 transport 的 `McpServer`。
 */
export function createMcpServer(config: Partial<ResolvedConfig> = {}): McpServer {
  const cfg = resolveConfig(config)
  const server = new McpServer(
    { name: 'dsh-wechat-mp-search', version: PACKAGE_VERSION },
    {
      instructions:
        '微信公众号搜狗搜索工具:会话预热与跨页复用、请求限速抖动、命中反爬后按指数退避重建会话重试、文章正文缓存。搜狗 2026-12 改版后搜索结果为微信签名直链(数分钟内过期,请及时消费),单页即全部结果。合集工具走微信公开接口,返回规范永久链接,不过期。请控制调用频率,仅用于学习研究。',
    },
  )
  registerSearchTools(server, cfg)
  registerAlbumTool(server, cfg)
  registerArticleTool(server, cfg)
  registerResolveTool(server, cfg)
  return server
}

/** MCP 入口环境变量前缀;字段名驼峰转大写下划线,如 WECHAT_MP_SEARCH_PAGE_DELAY_MS。 */
const ENV_PREFIX = 'WECHAT_MP_SEARCH_'

/** 支持环境变量覆盖的数值字段,与插件 Config 的数值字段一致。 */
const ENV_NUMERIC_FIELDS = [
  'requestTimeoutMs',
  'maxOutputBytes',
  'linkDelayMs',
  'linkDelayJitterMs',
  'pageDelayMs',
  'pageDelayJitterMs',
  'retryDelayMs',
  'maxSearchAttempts',
  'articleCacheCapacity',
  'maxPages',
] as const

/** 驼峰字段名转环境变量尾部大写下划线,如 pageDelayMs → PAGE_DELAY_MS。 */
function toEnvSuffix(field: string): string {
  return field.replace(/[A-Z]/g, c => `_${c}`).toUpperCase()
}

/**
 * 从 `WECHAT_MP_SEARCH_*` 环境变量收集配置覆盖。
 * 未设置或空串视为未设置;数值非法时由 `resolveConfig` 钳制回退默认值。
 * @param env - 环境变量对象,默认 `process.env`;测试可注入。
 * @returns 已设置字段的配置覆盖。
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<ResolvedConfig> {
  const overrides: Partial<ResolvedConfig> = {}
  for (const field of ENV_NUMERIC_FIELDS) {
    const raw = env[ENV_PREFIX + toEnvSuffix(field)]
    if (raw) overrides[field] = Number(raw)
  }
  const userAgent = env[`${ENV_PREFIX}USER_AGENT`]
  if (userAgent) overrides.userAgent = userAgent
  return overrides
}

/**
 * 解析 `--config <path>` 或 `--config=<path>` 命令行参数。
 * @param argv - 命令行实参(不含 node 与脚本路径),测试可注入。
 * @returns 配置文件路径;未提供时 undefined。
 * @throws `--config` 后缺少路径值时。
 */
export function parseConfigArg(argv: string[]): string | undefined {
  const inline = argv.find(arg => arg.startsWith('--config='))
  if (inline !== undefined) return inline.slice('--config='.length)
  const index = argv.indexOf('--config')
  if (index === -1) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error('--config 需要一个 JSON 配置文件路径,如:dsh-wechat-mp-search --config ./wechat-mp.json')
  }
  return value
}

/**
 * 读取并校验 JSON 配置文件:经插件 `Config` schema 校验,缺省字段填入默认值。
 * @param filePath - JSON 配置文件路径。
 * @returns 校验后的完整配置(字段与插件 `Config` 一致)。
 * @throws 文件不可读、JSON 语法错误或 schema 校验失败时,错误信息带文件路径与原因。
 */
export function loadConfigFile(filePath: string): Partial<ResolvedConfig> {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    throw new Error(`无法读取配置文件 ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (err) {
    throw new Error(`配置文件 ${filePath} 不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    // JSON 数据的真实形状由运行时 schema 校验把关,断言仅为通过编译;非法结构会被下方 catch 包装。
    return Config(data as Config)
  } catch (err) {
    throw new Error(`配置文件 ${filePath} 校验失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 以 stdio transport 启动 MCP server(作为独立进程被 MCP 客户端拉起)。
 * 配置优先级(从低到高):内置默认值 → `--config` JSON 文件 → `WECHAT_MP_SEARCH_*` 环境变量。
 * @param argv - 命令行实参(不含 node 与脚本路径),默认 `process.argv.slice(2)`;测试可注入。
 */
async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    // stderr 而非 stdout:stdio MCP server 的 stdout 是协议通道,日志类输出一律走 stderr。
    console.error(
      '用法: dsh-wechat-mp-search [--config <配置文件.json>]\n' +
        '配置方式见 README:--config 指向与 dsh 插件 config 同构的 JSON 文件,或设 WECHAT_MP_SEARCH_* 环境变量(优先级高于文件)。',
    )
    return
  }
  const configPath = parseConfigArg(argv)
  const fileConfig = configPath === undefined ? {} : loadConfigFile(configPath)
  const overrides = { ...fileConfig, ...configFromEnv() }
  const server = createMcpServer(overrides)
  await server.connect(new StdioServerTransport())
}

// 仅在作为 CLI 直接执行时启动 stdio 服务;被 import(如测试)时不自动连接。
// .bin 与 npx 经 symlink 启动,Node >= 20 不再 realpath argv[1],
// 必须把入口 realpath 后再与 import.meta.url 比较,否则入口会静默不启动。
function isDirectRun(): boolean {
  if (process.argv[1] === undefined) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (isDirectRun()) {
  main().catch((err: unknown) => {
    console.error('[dsh-wechat-mp-search]', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
