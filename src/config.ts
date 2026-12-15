/**
 * 插件配置契约:`Config` interface 与 schemastery 校验 schema 的唯一定义。
 * dsh 插件入口(`index.ts`)与 MCP 独立入口(`mcp-server.ts`)共用同一份,
 * 保证两个分发形态的字段、默认值与校验语义完全一致。
 * 注意:本模块会被 npx 独立运行的 MCP bin 引用,严禁 import
 * `@deepseek-ai/cordis` / `@deepseek-ai/dsh-tools` 等仅宿主提供的依赖(devDependencies)。
 * @module dsh-wechat-mp-search/config
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_CONFIG } from './sogou.js'

/** 插件配置(反爬增强、准确性与效率相关能力的可调参数)。 */
export interface Config {
  /** 单次 HTTP 请求超时(毫秒)。默认 15000。 */
  requestTimeoutMs?: number
  /** 响应体最大字节数,超出则截断(安全网)。默认 8_000_000。 */
  maxOutputBytes?: number
  /** 解析链接之间的最小延迟(毫秒)。默认 200。 */
  linkDelayMs?: number
  /** 解析链接之间在最小延迟基础上的随机抖动上限(毫秒)。默认 400。 */
  linkDelayJitterMs?: number
  /** 翻页之间的最小延迟(毫秒)。默认 1000。 */
  pageDelayMs?: number
  /** 翻页之间在最小延迟基础上的随机抖动上限(毫秒)。默认 1000。 */
  pageDelayJitterMs?: number
  /** 命中反爬后重建会话重试前的最小延迟(毫秒)。默认 2500。 */
  retryDelayMs?: number
  /** 单次搜索的最大尝试次数(含首次),命中拦截后按指数退避重建会话重试。默认 3。 */
  maxSearchAttempts?: number
  /** 搜狗请求使用的 User-Agent;空串回退内置默认值。搜狗会拉黑过期 UA,升级后仍整站 blocked 时优先更新此项。 */
  userAgent?: string
  /** 文章正文 LRU 缓存容量(条);0 表示禁用缓存。默认 32。 */
  articleCacheCapacity?: number
  /** `weixin_search_all` 的 `max_pages` 不可被参数突破的硬上限。默认 30。 */
  maxPages?: number
}

/** Schemastery 校验规则,亦是插件配置的运行时默认值来源;数值字段均带下界,fail fast。 */
export const Config: z<Config> = z.object({
  requestTimeoutMs: z.number().min(1).default(DEFAULT_CONFIG.requestTimeoutMs),
  maxOutputBytes: z.number().min(0).default(DEFAULT_CONFIG.maxOutputBytes),
  linkDelayMs: z.number().min(0).default(DEFAULT_CONFIG.linkDelayMs),
  linkDelayJitterMs: z.number().min(0).default(DEFAULT_CONFIG.linkDelayJitterMs),
  pageDelayMs: z.number().min(0).default(DEFAULT_CONFIG.pageDelayMs),
  pageDelayJitterMs: z.number().min(0).default(DEFAULT_CONFIG.pageDelayJitterMs),
  retryDelayMs: z.number().min(0).default(DEFAULT_CONFIG.retryDelayMs),
  maxSearchAttempts: z.number().min(1).default(DEFAULT_CONFIG.maxSearchAttempts),
  userAgent: z.string().default(DEFAULT_CONFIG.userAgent),
  articleCacheCapacity: z.number().min(0).default(DEFAULT_CONFIG.articleCacheCapacity),
  maxPages: z.number().min(0).default(DEFAULT_CONFIG.maxPages),
})
