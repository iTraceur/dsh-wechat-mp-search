import { describe, expect, it } from 'vitest'
import {
  absolutizeLink,
  decodeEntities,
  extractArticleText,
  extractIweixinResults,
  extractRealUrl,
  extractSearchResults,
  isAntiSpider,
  normalizeWeixinArticleUrl,
  stripTags,
} from '../src/parse.ts'
import { fixture, REAL_URL } from './helpers/mock-response.ts'

describe('decodeEntities', () => {
  it('解码常见命名实体', () => {
    expect(decodeEntities('&amp;&lt;&gt;&quot;&apos;&#39;&nbsp;')).toBe('&<>"\'\' ')
  })

  it('解码中文排版实体', () => {
    expect(decodeEntities('&ldquo;引号&rdquo;&lsquo;单引号&rsquo;&mdash;&middot;&hellip;&ndash;'))
      .toBe('“引号”‘单引号’—·…–')
  })

  it('解码十进制与十六进制数字实体', () => {
    expect(decodeEntities('&#65;&#x42;')).toBe('AB')
  })

  it('未识别的命名实体原样保留', () => {
    expect(decodeEntities('&unknownEntity;')).toBe('&unknownEntity;')
  })

  it('超出 Unicode 范围的数字实体替换为 U+FFFD 而非抛异常', () => {
    expect(() => decodeEntities('&#x110000;&#999999999999;')).not.toThrow()
    expect(decodeEntities('&#x110000;&#999999999999;')).toBe('��')
  })

  it('代理区数字实体按 HTML5 规范替换为 U+FFFD', () => {
    expect(decodeEntities('&#xD800;&#xDFFF;')).toBe('��')
  })
})

describe('stripTags', () => {
  it('移除所有标签只保留文本', () => {
    expect(stripTags('<p>你好<strong>世界</strong></p>')).toBe('你好世界')
  })
})

describe('isAntiSpider', () => {
  it('finalUrl 含 antispider 判定为拦截', () => {
    expect(isAntiSpider('正常内容', 'https://weixin.sogou.com/antispider/?from=x')).toBe(true)
  })

  it('响应体含 seccode 结构(div id="seccodeRight")判定为拦截', () => {
    expect(isAntiSpider('<div id="seccodeRight">验证</div>', 'https://weixin.sogou.com/weixin')).toBe(true)
  })

  it('响应体含中文拦截文案判定为拦截', () => {
    expect(isAntiSpider('<div>请输入验证码</div>', 'https://weixin.sogou.com/weixin')).toBe(true)
    expect(isAntiSpider('<div>您的访问出错了</div>', 'https://weixin.sogou.com/weixin')).toBe(true)
    expect(isAntiSpider('<div>当前访问过于频繁,请稍后再试</div>', 'https://weixin.sogou.com/weixin')).toBe(true)
  })

  it('响应体含 anti.min.css 判定为拦截', () => {
    expect(isAntiSpider('<link href="/anti.min.css">', 'https://weixin.sogou.com/weixin')).toBe(true)
  })

  it('正常响应不判定为拦截', () => {
    expect(isAntiSpider('<div>正常搜索结果</div>', 'https://weixin.sogou.com/weixin?query=test')).toBe(false)
  })

  it('含结果页标题锚点的页面即使正文出现验证码类文案也只是业务内容,不判定为拦截(误报回归)', () => {
    const anchor = '<a href="/link?url=a" id="sogou_vr_11002601_title_0">短信验证码收不到怎么办</a>'
    expect(isAntiSpider(`${anchor}<p>请输入验证码获取全文</p>`, 'https://weixin.sogou.com/weixin?query=验证码')).toBe(false)
    expect(isAntiSpider(`${anchor}<script>var seccodeInput;</script>`, 'https://weixin.sogou.com/weixin?query=验证码')).toBe(false)
  })

  it('标题锚点不能豁免结构指纹与 antispider 跳转', () => {
    const anchor = '<a href="/link?url=a" id="sogou_vr_11002601_title_0">标题</a>'
    expect(isAntiSpider(`${anchor}<link href="/antispider/static/css/anti.min.css">`, 'https://weixin.sogou.com/weixin')).toBe(true)
    expect(isAntiSpider(anchor, 'https://weixin.sogou.com/antispider/?from=x')).toBe(true)
  })

  it('真实反爬 fixture 在非 antispider 跳转下仍判定为拦截(无锚点时文本兜底生效)', () => {
    const html = fixture('search-page-antispider.html')
    expect(isAntiSpider(html, 'https://weixin.sogou.com/weixin?query=test')).toBe(true)
  })

  it('使用真实反爬 fixture 判定为拦截', () => {
    const html = fixture('search-page-antispider.html')
    expect(isAntiSpider(html, 'https://weixin.sogou.com/antispider/?from=weixin')).toBe(true)
  })

  it('2026-12 元宝验证码形态:拦截链落在搜狗 /captcha 或 so.qq.com/captcha 判定为拦截', () => {
    expect(isAntiSpider('ok', 'https://www.sogou.com/captcha/?m=1&antip=new_hd')).toBe(true)
    expect(isAntiSpider('ok', 'https://so.qq.com/captcha/news?aid=xx')).toBe(true)
  })

  it('URL 携带 antip= 风控参数判定为拦截', () => {
    expect(isAntiSpider('ok', 'https://www.sogou.com/iweixin?tab=weixin_vertical&antip=new_hd')).toBe(true)
  })

  it('响应体含 seccoderight 结构指纹判定为拦截', () => {
    expect(isAntiSpider('<div class="seccoderight">安全验证</div>', 'https://www.sogou.com/iweixin?query=x')).toBe(true)
  })

  it('query 含 captcha 字样的正常 iweixin 页不误判(负例回归)', () => {
    const html = '<article class="result-card">如何处理验证码页面</article>'
    expect(isAntiSpider(html, 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=captcha处理')).toBe(false)
  })

  it('空响应体(软拒绝)判定为拦截,触发退避重试', () => {
    expect(isAntiSpider('', 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=x')).toBe(true)
    expect(isAntiSpider('   \n  ', 'https://weixin.sogou.com/weixin')).toBe(true)
  })

  it('含 result-card 的 iweixin 新结构正常页豁免拦截判定,正文验证码文案只是业务内容', () => {
    const html = '<article class="result-card">短信验证码收不到怎么办</article><div>请输入验证码获取全文</div>'
    expect(isAntiSpider(html, 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=验证码')).toBe(false)
  })
})

describe('extractSearchResults', () => {
  it('按结果块配对标题与发布时间,标题文本去标签并解码实体', () => {
    const html = fixture('search-page.html')
    const rows = extractSearchResults(html)
    expect(rows).toHaveLength(3)

    expect(rows[0]).toEqual({
      title: '公众号测试文章标题一 & 特辑',
      link: '/link?url=abc123',
      publish_time: '2024-01-01',
      account: '',
      snippet: '',
    })
    expect(rows[1]).toEqual({
      title: '测试文章标题二<完整版>',
      link: 'https://weixin.sogou.com/link?url=def456',
      publish_time: '2024-02-15',
      account: '',
      snippet: '',
    })
    expect(rows[2]).toEqual({
      title: '测试文章标题三 完',
      link: '/link?url=ghi789',
      publish_time: '2024-03-20',
      account: '',
      snippet: '',
    })
  })

  it('公众号名称匹配按 class 分词,连字符类名中段不误配', () => {
    const html =
      '<a href="/link?url=a" id="sogou_vr_11002601_title_0">第一条</a>' +
      '<a href="/author?x=1" class="foo-account-bar">不应命中</a>' +
      '<a href="/author?y=2" class="account info-link">科技早报</a>' +
      '<a href="/link?url=b" id="sogou_vr_11002601_title_1">第二条</a>'

    const rows = extractSearchResults(html)

    expect(rows[0]?.account).toBe('科技早报')
    expect(rows[1]?.account).toBe('')
  })

  it('按结果块配对公众号名称与摘要,并解码实体', () => {
    const html =
      '<a href="/link?url=a" id="sogou_vr_11002601_title_0">第一条</a>' +
      '<a href="/author?x=1" class="account">科技早报</a>' +
      '<p class="txt-info">第一段摘要 &amp; 说明</p>' +
      '<a href="/link?url=b" id="sogou_vr_11002601_title_1">第二条</a>'

    const rows = extractSearchResults(html)

    expect(rows).toHaveLength(2)
    expect(rows[0]?.account).toBe('科技早报')
    expect(rows[0]?.snippet).toBe('第一段摘要 & 说明')
    // 第二条之后没有 account/txt-info 节点,应为空串而非错位沿用。
    expect(rows[1]?.account).toBe('')
    expect(rows[1]?.snippet).toBe('')
  })

  it('未匹配到标题节点时返回空数组', () => {
    expect(extractSearchResults('<div>没有结果</div>')).toEqual([])
  })

  it('某条结果缺少时间节点时,后续结果的时间不会被前移(回归)', () => {
    const html = '<a href="/link?url=a" id="sogou_vr_11002601_title_0">第一条</a>'
      + '<a href="/link?url=b" id="sogou_vr_11002601_title_1">第二条</a>'
      + '<span class="s2">2024-02-15</span>'

    const rows = extractSearchResults(html)

    // 按下标 times[index] 配对会把 "2024-02-15" 错误地挂到第一条上,第二条反而为空。
    expect(rows.map(row => row.publish_time)).toEqual(['', '2024-02-15'])
  })

  it('结果块内多出一个 s2 时间节点时只影响该条,不牵连后续结果', () => {
    const html = '<a href="/link?url=a" id="sogou_vr_11002601_title_0">第一条</a>'
      + '<span class="s2">2024-01-01</span>'
      + '<span class="s2">2024-01-02</span>'
      + '<a href="/link?url=b" id="sogou_vr_11002601_title_1">第二条</a>'
      + '<span class="s2">2024-02-15</span>'

    const rows = extractSearchResults(html)

    // 按下标配对会让第二条拿到属于第一条的第二个时间节点 "2024-01-02"。
    expect(rows.map(row => row.publish_time)).toEqual(['2024-01-01', '2024-02-15'])
  })
})

describe('extractIweixinResults', () => {
  it('解析 iweixin 新结构 result-card 的全部字段', () => {
    const rows = extractIweixinResults(fixture('iweixin-search-page.html'))

    expect(rows).toHaveLength(3)
    // 直链 href 的 &amp; 实体解码为 &,标题去 <em> 标签。
    const link1 = 'http://mp.weixin.qq.com/s?src=11&timestamp=1797354359&ver=7150&signature=FAKE_SIG_CARD1&new=1'
    expect(rows[0]).toEqual({
      title: '测试公众号搜索改版适配指南',
      link: link1,
      publish_time: '2026-05-06',
      account: '测试账号甲',
      snippet: '搜狗微信搜索已整站改版为 RSC 页面,本文讲解公众号解析层的适配方案与迁移要点。 一起来了解吧!',
    })
    expect(rows[1]).toEqual({
      title: '第二篇"引用"标题样例',
      link: 'http://mp.weixin.qq.com/s?src=11&timestamp=1797354360&ver=7150&signature=FAKE_SIG_CARD2&new=1',
      publish_time: '2026-05-05',
      account: '测试账号乙',
      snippet: '这是第二篇卡片的摘要文本,用于验证多卡片解析与字段归属区间。',
    })
  })

  it('无摘要 linkid 的卡片 snippet 为空串(字段缺失容错)', () => {
    const rows = extractIweixinResults(fixture('iweixin-search-page.html'))
    expect(rows[2]).toEqual({
      title: '第三篇无摘要卡片',
      link: 'http://mp.weixin.qq.com/s?src=11&timestamp=1797354361&ver=7150&signature=FAKE_SIG_CARD3&new=1',
      publish_time: '2026-05-04',
      account: '测试账号丙',
      snippet: '',
    })
  })

  it('无 result-card 时返回空数组', () => {
    expect(extractIweixinResults('<div>旧结构页面</div>')).toEqual([])
    expect(extractIweixinResults('')).toEqual([])
  })
})

describe('absolutizeLink', () => {
  it('http(s) 开头的链接原样返回', () => {
    expect(absolutizeLink('https://weixin.sogou.com/link?url=x')).toBe('https://weixin.sogou.com/link?url=x')
    expect(absolutizeLink('http://weixin.sogou.com/link?url=x')).toBe('http://weixin.sogou.com/link?url=x')
  })

  it('非 http 开头的链接拼接 weixin.sogou.com 前缀', () => {
    expect(absolutizeLink('/link?url=abc123')).toBe('https://weixin.sogou.com/link?url=abc123')
  })

  it('非搜狗域的绝对链接返回空串(防会话 cookie 外泄)', () => {
    expect(absolutizeLink('https://evil.example.com/link?url=x')).toBe('')
    expect(absolutizeLink('https://weixin.sogou.com.evil.com/link')).toBe('')
    expect(absolutizeLink('https://weixin.sogou.com:8080/link?url=x')).toBe('')
    expect(absolutizeLink('https://[invalid')).toBe('')
  })

  it('相对路径拼接后 host 落在第三方域时返回空串(防会话 cookie 外泄)', () => {
    // 仅做字符串拼接会得到 https://weixin.sogou.com.evil.com/x,host 归攻击者所有。
    expect(absolutizeLink('.evil.com/link?url=x')).toBe('')
    expect(absolutizeLink('weixin.sogou.com.evil.com/link?url=x')).toBe('')
    // 缺少前导斜杠的相对路径会拼出 host「weixin.sogou.comlink」。
    expect(absolutizeLink('link?url=abc')).toBe('')
  })

  it('空 href 返回空串,不产生对站点根路径的无效请求', () => {
    expect(absolutizeLink('')).toBe('')
  })

  it('无 http(s) 协议头且拼接后端口非法的链接返回空串', () => {
    expect(absolutizeLink('javascript:alert(1)')).toBe('')
  })

  it('iweixin 新结构的微信直链(mp.weixin.qq.com)原样放行', () => {
    expect(absolutizeLink('http://mp.weixin.qq.com/s?src=11&timestamp=1&signature=abc&new=1'))
      .toBe('http://mp.weixin.qq.com/s?src=11&timestamp=1&signature=abc&new=1')
    expect(absolutizeLink('https://mp.weixin.qq.com/s?biz=MzA1')).toBe('https://mp.weixin.qq.com/s?biz=MzA1')
  })

  it('伪微信域与带端口的微信域返回空串(host 精确匹配,防会话外泄)', () => {
    expect(absolutizeLink('https://mp.weixin.qq.com.evil.com/s?x=1')).toBe('')
    expect(absolutizeLink('https://evil.com?host=mp.weixin.qq.com')).toBe('')
    expect(absolutizeLink('https://mp.weixin.qq.com:8080/s')).toBe('')
  })
})

describe('extractRealUrl', () => {
  it('拼接多段 url += 片段并剔除 @ 干扰符', () => {
    const html = fixture('link-redirect.html')
    expect(extractRealUrl(html)).toBe(REAL_URL)
  })

  it('没有 url += 片段时返回空串', () => {
    expect(extractRealUrl('<script>var x = 1;</script>')).toBe('')
  })

  it('拼接结果去除 @ 后为空时返回空串', () => {
    expect(extractRealUrl('url += \'@@@\';')).toBe('')
  })

  it('新版跳转页拼出完整 URL 时不再叠加 https://mp. 前缀', () => {
    const html = fixture('link-redirect-full.html')
    expect(extractRealUrl(html)).toBe(
      'https://mp.weixin.qq.com/s?src=11&timestamp=1787792205&ver=6929&signature=abc123def456',
    )
  })
})

describe('extractSearchResults 的 timeConvert 时间戳', () => {
  it('将 document.write(timeConvert(...)) 归一化为 YYYY-MM-DD', () => {
    const html =
      '<a id="sogou_vr_11002601_title_0" href="/link?url=x">标题</a>' +
      '<span class="s2">document.write(timeConvert(\'1787785265\'))</span>'
    const rows = extractSearchResults(html)
    expect(rows[0]?.publish_time).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('非 timeConvert 形式的时间文本原样保留', () => {
    const html =
      '<a id="sogou_vr_11002601_title_0" href="/link?url=x">标题</a>' +
      '<span class="s2">2024-01-01</span>'
    expect(extractSearchResults(html)[0]?.publish_time).toBe('2024-01-01')
  })
})

describe('extractArticleText', () => {
  it('按块级标签换行、去标签、解码实体并过滤空行', () => {
    const html = fixture('article.html')
    const text = extractArticleText(html)
    const lines = text.split('\n')

    expect(lines).toEqual([
      '第一段 加粗内容 结束。',
      '第二段包含 “引号” 与 — 破折号。',
      '嵌套小节内容 测试。',
      '换行',
      '之后的内容',
      '列表项一',
      '列表项二',
    ])
  })

  it('未找到 js_content 容器时返回空串', () => {
    expect(extractArticleText('<div>没有正文</div>')).toBe('')
  })

  it('在多个哨兵中选取最早出现的位置截断', () => {
    const html = '<div id="js_content"><p>正文内容</p></div>'
      + '<div class="rich_media_tool">工具栏</div>'
      + '<div id="js_tags">标签</div>'
    expect(extractArticleText(html)).toBe('正文内容')
  })
})

describe('normalizeWeixinArticleUrl', () => {
  it('http 直链升级为 https,query 原样保留', () => {
    expect(normalizeWeixinArticleUrl('http://mp.weixin.qq.com/s?src=11&timestamp=1&signature=SIG'))
      .toBe('https://mp.weixin.qq.com/s?src=11&timestamp=1&signature=SIG')
  })

  it('大小写变体 host 放行并统一为小写 https(host 判定走 URL 解析,自动小写)', () => {
    expect(normalizeWeixinArticleUrl('HTTP://MP.WEIXIN.QQ.COM/s?x=1'))
      .toBe('https://mp.weixin.qq.com/s?x=1')
    expect(normalizeWeixinArticleUrl('https://MP.WEIXIN.QQ.COM/s?x=1'))
      .toBe('https://mp.weixin.qq.com/s?x=1')
  })

  it('异域/伪装域/带端口/非 http(s) 协议/非法输入均拒绝', () => {
    expect(normalizeWeixinArticleUrl('https://weixin.sogou.com/link?url=1')).toBeUndefined()
    expect(normalizeWeixinArticleUrl('https://mp.weixin.qq.com.evil.com/s?x=1')).toBeUndefined()
    expect(normalizeWeixinArticleUrl('https://mp.weixin.qq.com:8080/s?x=1')).toBeUndefined()
    expect(normalizeWeixinArticleUrl('ftp://mp.weixin.qq.com/s?x=1')).toBeUndefined()
    expect(normalizeWeixinArticleUrl('')).toBeUndefined()
    expect(normalizeWeixinArticleUrl('不是 URL')).toBeUndefined()
  })
})
