# dsh-wechat-mp-search

[![npm](https://img.shields.io/npm/v/dsh-wechat-mp-search)](https://www.npmjs.com/package/dsh-wechat-mp-search)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[deepseek-harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) 插件，同时提供同构的 **MCP server** 入口：零配置抓取搜狗微信搜索（weixin.sogou.com），用于检索微信公众号文章并抓取正文。

两种分发形态共享同一套核心逻辑（`src/sogou.ts` 搜狗搜索链路、`src/album.ts` 微信合集公开接口），工具名、参数与返回字段完全一致：

- **dsh 插件**（`src/index.ts`）：进程内 Cordis 插件，随宿主 dsh 运行时加载；
- **MCP server**（`src/mcp-server.ts`）：标准 Model Context Protocol stdio server，供 Claude Code、Cursor、Codex 等任意 MCP 客户端使用。

## 工具

| 工具名                       | 参数                                                     | 说明                                                         |
| ---------------------------- | -------------------------------------------------------- | ------------------------------------------------------------ |
| `weixin_search`              | `query: string`（必填）、`page?: number`（默认 1）、`resolve_urls?: boolean`（默认 true） | 搜索单页结果，返回 `{ results, blocked, retry_after_seconds?, error?, single_page? }`。搜狗改版后单页即全部结果（`single_page: true`）。 |
| `weixin_search_all`          | `query: string`（必填）、`max_pages?: number`（默认 10）、`resolve_urls?: boolean`（默认 true） | 聚合搜索结果，直到达到页数上限、空页、命中反爬拦截或某页出错；`max_pages` 会被插件配置的硬上限（`maxPages`）截断。搜狗改版后首页即全部结果，本工具在首页后自动停止。 |
| `get_weixin_album_articles`  | `album_url: string`（必填）、`count?: number`（默认 20，上限 100）、`begin_msgid?`/`begin_itemidx?`（翻页游标，成对提供） | 拉取微信合集（专辑）内的公众号文章列表：标题、规范永久链接、发布时间、付费标记与翻页游标。走微信公开接口，无需会话预热，链接不过期；失败时返回 `{ error: "..." }`。 |
| `get_weixin_article_content` | `real_url: string`（必填）、`referer?: string`           | 抓取文章正文纯文本；失败时返回 `获取文章内容失败: ...` 字符串而非抛异常。同链接重复抓取命中 LRU 缓存。 |
| `resolve_weixin_links`       | `links: string[]`（必填，最多 50 条）                    | 批量还原搜狗跳转链接为真实链接；微信直链（`mp.weixin.qq.com`）输入原样透传。返回 `{ results: [{ link, real_url }] }`；适合对 `resolve_urls: false` 的搜索结果按需补齐。 |

`weixin_search`/`weixin_search_all` 返回的每条结果字段：`title`、`link`（文章链接：搜狗改版后为微信签名直链，与 `real_url` 相同；旧结构为搜狗跳转链接）、`real_url`（微信公众号真实链接，新结构下与 `link` 相同；旧结构在 `resolve_urls` 为 false 或解析失败时为空串）、`account`（公众号名称，缺失为空串）、`snippet`（结果摘要，缺失为空串）、`publish_time`（取自该条结果所属的结果块，缺失为空串）、`page`。顶层另有 `single_page`（改版后新结构下为 `true`：首页即全部结果，无需翻页）。`blocked` 为 true 时附带 `retry_after_seconds`（按退避策略估算的建议等待秒数）。

`get_weixin_album_articles` 返回 `{ album_title, account, description, article_count, articles, has_more, next_cursor?, error? }`；`articles[]` 每条为 `{ title, url, create_time, msgid, itemidx, is_pay_subscribe }`，其中 `url` 为规范永久链接（`__biz&mid&idx&sn` 形态，不过期），可直接交给 `get_weixin_article_content` 抓取正文，不受搜狗签名直链短时效影响。`has_more` 为 true 时，把上一页 `next_cursor` 的 `begin_msgid`/`begin_itemidx` 成对传入下一页调用即可翻页（合集按时间从新到旧排列）。`album_url` 需为公众号合集页链接（浏览器合集页"复制链接"所得的 `mp.weixin.qq.com/mp/appmsgalbum?action=getalbum&__biz=...&album_id=...` 形态）；合集 id 无法通过搜索自动发现，只能由调用方提供。

`resolve_urls: false` 可跳过逐条解析（每条约 0.2-0.6s），大幅缩短多页聚合耗时；事后用 `resolve_weixin_links` 对需要的条目单独还原。搜狗改版后结果已是直链，该参数在新结构下无实际作用（no-op），仅为兼容保留。

## 搜狗 2026-12 整站改版适配

搜狗微信搜索已于 2026-12 整站改版（`weixin.sogou.com/weixin` 302 跳转至 `www.sogou.com/iweixin`，旧版 `news-list` 等结构锚点全部消失），本插件已适配新结构（`result-card` 结果卡），且搜索入口已直指 `www.sogou.com/iweixin` 端点（不再依赖旧端点的 302 跳转）：

- **直链结果**：结果卡直接携带 `mp.weixin.qq.com` 签名直链，`link` 与 `real_url` 相同，无需逐条解析跳转页；`single_page: true` 表示首页即全部结果（实测约 50 条，搜狗已忽略 `page` 参数，翻页返回相同内容）。检测到旧结构时自动回退旧解析路径，两套逻辑按页面结构分流。
- **直链短时效**：签名直链通常数分钟内过期，拿到结果后请尽快用 `get_weixin_article_content` 消费；过期（"参数错误"提示页，返回重新搜索指引）或微信要求环境验证（`appmsgcaptcha` / "当前环境异常" / `secitptpage/verify.html` 拦截页）时，工具返回说明文案而不重试——合规边界内不做任何绕过，请改在浏览器中打开该链接完成验证。普通形态的文章链接（`https://mp.weixin.qq.com/s?__biz=...`，如从微信客户端复制）不受影响。
- **已知限制（推荐流兜底）**：乱码词等"无结果"查询会返回搜狗的兜底推荐流（约 50 条与查询无关的热门文章），其页面结构与真实结果完全一致，本插件无法与真结果区分，将原样返回；调用方需自行核验结果与查询的相关性。

## 反爬 / 限流策略

本插件进行了以下反爬增强，均可通过插件配置调整：

1. **会话预热与跨页复用**：发起搜索前先请求一次搜狗首页建立会话；整个聚合过程（`weixin_search_all`）跨页共享同一会话，而非每页弃旧建新——频繁更换会话本身就是机器人特征，也省去每页一次首页请求。
2. **会话级 cookie jar**：同一次搜索会话内（一次 `weixin_search` 调用及其后续链接解析请求）共享并累积 `Set-Cookie`，使后续请求携带前序请求获得的 cookie。cookie 只发给搜狗自家域（`weixin.sogou.com` 与搜索入口所在的 `www.sogou.com`，二者同属 `.sogou.com` 会话体系），也只从这两个域采集。
3. **浏览器指纹头**：搜索、预热、链接解析与文章页请求携带与内置默认 UA（近期 Chrome/Edge 版本，随发版更新）配套的 `sec-ch-ua`、`Sec-Fetch-*`、`Upgrade-Insecure-Requests` 等现代浏览器必带头；翻页 `Referer` 与真实浏览器一致（第 1 页来自搜狗首页，后续页来自上一页搜索结果）。`userAgent` 被自定义时插件整体省略 `sec-ch-ua` 系列指纹头（版本无从对齐，不发矛盾指纹），`Sec-Fetch-*` 等仍保留。
4. **请求间限速抖动**：链接解析之间使用 `linkDelayMs` + `[0, linkDelayJitterMs)` 随机抖动延迟；`weixin_search_all` 翻页之间使用 `pageDelayMs` + `[0, pageDelayJitterMs)` 随机抖动延迟。
5. **指数退避反爬重试**：命中反爬验证（响应体或跳转后 URL 出现反爬特征，含 200 + 空响应体的软拒绝形态；2026-12 元宝验证码升级后的拦截形态——跳转落点 `sogou.com/captcha`、`so.qq.com/captcha`、URL `antip=` 风控参数与 `seccoderight` 结构指纹——同在此列），或返回 `403`/`429`/`503` 这类拒绝/限流状态码时，按 `retryDelayMs` 指数退避并重建全新会话（全新 cookie jar）重试，最多 `maxSearchAttempts` 次（默认 3）；仍失败才判定为 `blocked: true`，并按同一退避策略给出 `retry_after_seconds` 估算。`get_weixin_article_content` 命中 429 时优先按响应的 `Retry-After` 头等待后重试。
6. **`max_pages` 硬上限**：`weixin_search_all` 的 `max_pages` 参数无法突破插件配置项 `maxPages`（默认 30）。
7. **文章正文 LRU 缓存**：同链接重复抓取直接命中缓存（`articleCacheCapacity`，默认 32，0 禁用）。缓存没有过期时间——公众号文章发布后基本不变；如需强制刷新，重启进程或临时将容量设为 0。缓存按链接精确匹配，有效期边界：搜狗签名直链数分钟即过期且每次搜索重新生成，不会误命中失效链接；合集接口返回的规范永久链接（`__biz&mid&idx&sn`）跨调用稳定，缓存命中可靠。
8. **UA 可配置（应对 UA 黑名单）**：搜狗会拉黑过期版本或被广泛复制的 UA 串（0.1.x 内置 UA 即因此被整站 302 拦截，见 issue #1）。默认 UA 为发版时点的近期 Chrome/Edge 版本，随发版滚动更新；升级后仍遇整站 `blocked: true` 时，优先尝试将 `userAgent` 配置为本机真实浏览器 UA。

跳转由本插件手动跟随（上限 5 跳）而非交给 fetch 的 `redirect: 'follow'`：跨域跳转目标因此拿不到会话 cookie，其下发的 `Set-Cookie` 也不会被收进 jar。这两点是代码里的显式约束，而不是依赖运行时的隐式行为——`follow` 只暴露最终响应的 `Set-Cookie`，而中间跳转响应上的会被丢弃；jar 又是扁平的 name→value、不区分 domain，混入第三方域的 cookie 后会被随后的搜狗域请求一起发回。

### 失败语义：`blocked` 与 `error`

两个字段分工明确，避免把失败伪装成“搜索无结果”：

- `blocked: true`：搜狗在拦我们。命中反爬验证页（含 200 + 空响应体的软拒绝），或返回 `403`/`429`/`503` 这类明确的拒绝/限流状态码，且按指数退避重建会话重试至用尽（默认 3 次）后仍然失败；此时附带 `retry_after_seconds`。
- `error`（可选，存在即表示本次调用失败）：传输层异常（超时、DNS、连接失败）或非预期状态码（如 `500`）。此时 `results` 必为空数组。
- 两者都没有且 `results` 为空：搜索**确实**没有结果。

`weixin_search_all` 在任意一页出现 `blocked` 或 `error` 时停止翻页，并把该页的字段原样带出、保留已聚合的结果——中间页的失败不会被“聚合成功”掩盖。

### 配置项

| 配置项                              | 默认值          | 说明                                                         |
| ----------------------------------- | --------------- | ------------------------------------------------------------ |
| `requestTimeoutMs`                  | `15000`         | 单次 HTTP 请求超时（毫秒）。                                 |
| `maxOutputBytes`                    | `8000000`       | 响应体最大字节数；流式读取达到上限即停止下载并按字符边界截断。 |
| `linkDelayMs` / `linkDelayJitterMs` | `200` / `400`   | 链接解析之间的最小延迟与随机抖动上限。                       |
| `pageDelayMs` / `pageDelayJitterMs` | `3000` / `1000` | 翻页之间的最小延迟与随机抖动上限（2026-12 元宝验证码升级后对齐社区实测 3s 基线）。 |
| `retryDelayMs`                      | `2500`          | 指数退避的基准延迟（毫秒）：第 n 次重试前约等待 `retryDelayMs × 2^(n-1)`。 |
| `maxSearchAttempts`                 | `3`             | 单次搜索命中反爬后的最大尝试次数（含首次）。                 |
| `userAgent`                         | 内置默认 UA（近期 Chrome/Edge，随发版更新） | 搜狗请求使用的 User-Agent；空串回退内置默认值。              |
| `articleCacheCapacity`              | `32`            | 文章正文 LRU 缓存容量（条）；0 表示禁用。                    |
| `maxPages`                          | `30`            | `weixin_search_all` 的 `max_pages` 硬上限。                  |

各数值配置项均有下界（如 `requestTimeoutMs >= 1`，延迟类 `>= 0`）：dsh 形态下非法值会在插件加载时被校验拒绝；MCP 形态（不经过配置校验）会将非法值（负数、`NaN` 等）回退为默认值。

## 兼容性（dsh 版本）

`peerDependencies` 声明 `@deepseek-ai/dsh-tools: "^0.1.1-rc.2 || ^0.2.0-rc.1 || ^0.3.0-rc.1"`，即同时支持 0.1.x、0.2.x 与 0.3.x 三条 API 线，加载时不会被 dsh 的兼容性护栏拦下。

本插件只用到 `defineTool`、`InferValue`、`ValueSchemaSpec`、`ToolDefinition`、`ToolRunContext` 这几个 API。dsh-tools 0.2 的改动（`code-mode` 模块重命名为 `ptc`、`CallId` 改名 `ToolCallId`、`JsonValue` 的导入源由 `dsh-session` 迁到 `dsh-util-values`）都不在本插件的使用面上，因此各条线可共用同一份代码。

dsh 的兼容性护栏（`pluginCompatibilityWarning`）只校验 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 命名的 peer，比较对象是 **dsh 自身版本**，且判定用 `semver.satisfies(version, range, { includePrerelease: true })`。两个要点：

1. caret 的范围不会跨 minor：`^0.1.1-rc.2` 不含 0.2.x，所以 dsh 升级到 0.2.0 后必须显式补上 `^0.2.0-rc.x`，否则就会被拦下（这正是 0.1.0 遇到的问题）；
2. 0.2.x 的下界取 `rc.1` 而非 `rc.2`：`^0.2.0-rc.2` 会把仍在 `0.2.0-rc.1` 的运行时判成不兼容。

下界是**实测**出来的：0.1.1-rc.2、0.2.0-rc.1、0.2.0-rc.2 三个版本各自安装后，`tsc -p tsconfig.test.json` 与 `vitest run` 全部通过（用例数随版本演进增长；`devDependencies` 现固定在 0.2.0-rc.2）。升级 dsh 的 minor 线时，请同步更新 `devDependencies` 里的 `@deepseek-ai/dsh-tools`，让类型检查跟得上运行时。

## 安装

### dsh 插件

```bash
# 本地路径安装
dsh plugin --profile <profile-name> add ${workspace}/dsh-wechat-mp-search

# 发布到 npm 后
dsh plugin --profile <profile-name> add dsh-wechat-mp-search
```

### MCP server（任意 MCP 客户端）

本包的默认可执行入口即 MCP stdio server。

**本地路径使用（无需发布到 npm）**：先用 `npm install && npm run build` 生成 `lib/`，然后在支持 MCP 的客户端中添加：

```json
{
  "mcpServers": {
    "wechat-mp-search": {
      "command": "node",
      "args": ["${workspace}/dsh-wechat-mp-search/lib/mcp-server.js"]
    }
  }
}
```

Claude Code 也可以一行命令添加：

```bash
claude mcp add wechat-mp-search -- node ${workspace}/dsh-wechat-mp-search/lib/mcp-server.js
```

修改源码后重新 `npm run build` 即生效。频繁迭代可在项目目录执行 `npm link`，之后配置直接写 `"command": "dsh-wechat-mp-search"`。

**发布到 npm 后**：

```json
{
  "mcpServers": {
    "wechat-mp-search": {
      "command": "npx",
      "args": ["-y", "dsh-wechat-mp-search"]
    }
  }
}
```

或全局安装后直接使用命令：

```bash
npm install -g dsh-wechat-mp-search
# 客户端配置: { "command": "dsh-wechat-mp-search" }
```

MCP 入口默认零配置运行，各反爬参数使用上文默认值；需要自定义时有两种方式（优先级从低到高）：

**方式一：`--config` 指向 JSON 配置文件**——字段与 dsh 插件 `config` 完全同构，一份文件可被多个 MCP 客户端共享：

```jsonc
// 客户端配置(args 是各 MCP 客户端 server 配置的标准字段)
{
  "mcpServers": {
    "wechat-mp-search": {
      "command": "npx",
      "args": ["-y", "dsh-wechat-mp-search", "--config", "/path/to/wechat-mp.json"]
    }
  }
}
```

```jsonc
// /path/to/wechat-mp.json — 与 dsh 插件 config 同构,缺省字段取默认值
{
  "userAgent": "Mozilla/5.0 ...",
  "requestTimeoutMs": 20000
}
```

**方式二：`WECHAT_MP_SEARCH_*` 环境变量**——适合容器/CI 注入(客户端 server 配置的 `env` 字段)，优先级高于配置文件；字段名为驼峰转大写下划线：

| 环境变量 | 对应配置 | 默认值 |
|---|---|---|
| `WECHAT_MP_SEARCH_REQUEST_TIMEOUT_MS` | `requestTimeoutMs` | 15000 |
| `WECHAT_MP_SEARCH_MAX_OUTPUT_BYTES` | `maxOutputBytes` | 8000000 |
| `WECHAT_MP_SEARCH_LINK_DELAY_MS` | `linkDelayMs` | 200 |
| `WECHAT_MP_SEARCH_LINK_DELAY_JITTER_MS` | `linkDelayJitterMs` | 400 |
| `WECHAT_MP_SEARCH_PAGE_DELAY_MS` | `pageDelayMs` | 3000 |
| `WECHAT_MP_SEARCH_PAGE_DELAY_JITTER_MS` | `pageDelayJitterMs` | 1000 |
| `WECHAT_MP_SEARCH_RETRY_DELAY_MS` | `retryDelayMs` | 2500 |
| `WECHAT_MP_SEARCH_MAX_SEARCH_ATTEMPTS` | `maxSearchAttempts` | 3 |
| `WECHAT_MP_SEARCH_USER_AGENT` | `userAgent` | 内置默认 UA |
| `WECHAT_MP_SEARCH_ARTICLE_CACHE_CAPACITY` | `articleCacheCapacity` | 32 |
| `WECHAT_MP_SEARCH_MAX_PAGES` | `maxPages` | 30 |

非法数值回退对应默认值；配置文件不可读、JSON 语法错误或校验失败时进程以非零码退出，原因输出到 stderr（stdio MCP server 的 stdout 是协议通道，日志一律走 stderr）。

## 开发

```bash
npm install
npm run build       # tsc -p tsconfig.json(仅 src,产出 lib/)
npm run typecheck   # tsc -p tsconfig.test.json(src + tests,含测试)
npm test            # vitest run
```

> `typecheck` 特意覆盖 `tests/`。构建用的 `tsconfig.json` 只 `include: ["src"]`（测试以
> `../src/x.ts` 直接导入 TS 源码，需要 `allowImportingTsExtensions`，与 emit 冲突），
> 而 vitest 只做转译不做类型检查——若不给测试单独配一份 `tsconfig.test.json`，
> 测试文件里的类型错误无人把关，dsh-tools 之类的 peer API 变更就会静默溜进发布。

> `peerDependencies` 中的 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools` 由宿主 dsh 运行时提供。
> 本仓库的 `.npmrc` 已将 registry 指向官方 `https://registry.npmjs.org/`，因为这几个包
> （含其自身的 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-session` 等传递 peer 依赖）已在公网 npm
> 发布对应版本，可直接 `npm install`；若你的环境配置了指向其他镜像源的全局 registry，
> 请临时使用 `--registry=https://registry.npmjs.org/` 或本仓库自带的 `.npmrc`。

## 免责声明

仅学习研究使用，请控制请求频率，遵守搜狗 / 微信与相关法规。目标站点接口变更可能导致解析逻辑失效
