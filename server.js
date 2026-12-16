// ================= server.js =================
// 直播订阅提醒 · 多用户版
//   - 每个用户独立 UUID(浏览器 localStorage)
//   - 每个用户独立订阅 + 独立推送配置
//   - 轮询按 room 去重,开播时按订阅者各自的 key 推送
//   - SSE 按 userId 分发
// 启动:node server.js
// ============================================================

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const store = require('./lib/store');
const push = require('./lib/push');
const weibo = require('./lib/weibo');
const cards = require('./lib/cards');
const share = require('./lib/share');
const invite = require('./lib/invite');

// ---- 配置 ----
const PORT = parseInt(process.env.PORT || '3000', 10);
const POLL_INTERVAL = parseInt(process.env.LIVE_POLL_MS || '60000', 10);
const STAGGER_MS = 2000;
// B站单独轮询: 接口快(约0.2秒/房间)且不涉及风控, 可以高频检查
const BILI_POLL_INTERVAL = parseInt(process.env.BILI_POLL_MS || '20000', 10);
const BILI_STAGGER_MS = 150;
// 快手单独轮询: 页面服务端渲染(约0.3-0.5秒/房间), 60秒一轮
const KUAISHOU_POLL_INTERVAL = parseInt(process.env.KUAISHOU_POLL_MS || '60000', 10);
const KUAISHOU_STAGGER_MS = 500;
// 指定用户独占订阅的房间每3轮检测一次；与其他用户共享的房间仍正常检测
const LOW_FREQ_USER_ID_PREFIX = '8694e92a-5cf0-4c';
const LOW_FREQ_CHECK_INTERVAL = 3;
// 抖音大面积验证码时自动休息，避免连续请求加重风控；B站/快手不受影响
const DOUYIN_RISK_PAUSE_MS = parseInt(process.env.DOUYIN_RISK_PAUSE_MS || '600000', 10);
// 遇到验证码时做一次"软重试": 等几秒再请求一次。多数验证码页只是瞬时限流，
// 换一次请求就能拿到正常页面。这里只重发请求，不尝试自动通过滑块验证。
// 设为 0 可关闭软重试。
const DOUYIN_RISK_RETRY = parseInt(process.env.DOUYIN_RISK_RETRY || '1', 10);
const DOUYIN_RISK_RETRY_DELAY_MS = parseInt(process.env.DOUYIN_RISK_RETRY_DELAY_MS || '3000', 10);
// 运维告警邮箱：DOUYIN_ALERT_EMAIL=发件QQ邮箱, DOUYIN_ALERT_SMTP_CODE=SMTP授权码, DOUYIN_ALERT_TO=收件邮箱(可选)
const DOUYIN_ALERT_EMAIL = process.env.DOUYIN_ALERT_EMAIL || '';
const DOUYIN_ALERT_SMTP_CODE = process.env.DOUYIN_ALERT_SMTP_CODE || '';
const DOUYIN_ALERT_TO = process.env.DOUYIN_ALERT_TO || process.env.DOUYIN_ALERT_EMAIL || '';
const DOUYIN_ALERT_COOLDOWN_MS = parseInt(process.env.DOUYIN_ALERT_COOLDOWN_MS || '1800000', 10);

// 管理员 Token（用于管理后台）
// 固定默认密码,避免重启后随机变化导致无法登录
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'Aa1863542892_';
const PUBLIC_DIR = path.join(__dirname, 'public');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// 抖音反风控:经 Cloudflare Worker 反代,请求从 CF 边缘节点发出
// 留空则直连抖音(服务器 IP 未被风控时可用)
const DOUYIN_PROXY = process.env.DOUYIN_PROXY || '';
// 可选：浏览器登录后的完整抖音 Cookie，只从服务器环境变量读取，不写入代码或数据文件
const DOUYIN_COOKIE = (process.env.DOUYIN_COOKIE || '').trim();
if (DOUYIN_COOKIE) console.log('[抖音] 已启用登录 Cookie，检测请求将携带登录态');
function douyinUrl(pathAndQuery) {
  if (DOUYIN_PROXY) return DOUYIN_PROXY.replace(/\/$/, '') + pathAndQuery;
  return 'https://live.douyin.com' + pathAndQuery;
}

const WEIBO_POLL_INTERVAL = parseInt(process.env.WEIBO_POLL_MS || '90000', 10);
let liveTimer = null, biliTimer = null, kuaishouTimer = null;
let liveFirstCheck = true, biliFirstCheck = true, kuaishouFirstCheck = true;
let weiboTimer = null;
let weiboFirstCheck = true;
let sseClients = [];   // [{ res, userId }]

// ============================================================
// 推送配置:卡密优先,回退到用户 store(兼容老用户)
//   - 读取:先查卡密上的 pushType/pushKey,没有就用旧 store 数据
//   - 写入:同时写到卡密和 store 两份
// 这样卡密重新绑定到新 userId 后,推送配置自动跟着卡密走
// ============================================================
function getEffectivePushConfig(userId) {
  const auth = cards.getUserAuth(userId);
  // 只有未过期的卡密才用卡密上的推送配置;过期卡密(如已过期的试用卡密)回退到 store,
  // 避免过期卡密上残留的旧推送渠道(如 Server酱)被错误地继续使用。
  if (auth && auth.active && auth.cardCode) {
    const cardCfg = cards.getCardPushConfig(auth.cardCode);
    if (cardCfg.pushType) return cardCfg;
  }
  return store.getPushConfig(userId);
}

function setEffectivePushConfig(userId, cfg) {
  store.setPushConfig(userId, cfg);
  const auth = cards.getUserAuth(userId);
  if (auth && auth.cardCode) cards.setCardPushConfig(auth.cardCode, cfg);
}

// ============================================================
// HTTP 工具
// ============================================================
async function httpGet(urlStr, options) {
  options = options || {};
  const headers = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Referer': options.referer || 'https://live.douyin.com/',
    'sec-ch-ua': '"Chromium";v="126", "Google Chrome";v="126", "Not.A/Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'Upgrade-Insecure-Requests': '1'
  };
  if (options.headers) for (const k in options.headers) headers[k] = options.headers[k];
  const resp = await fetch(urlStr, { headers: headers, redirect: 'follow' });
  const body = await resp.text();
  return { body: body, statusCode: resp.status, headers: resp.headers, finalUrl: resp.url || urlStr };
}

// 带超时的 fetch：超过 timeoutMs 就主动中断，避免单个房间响应慢拖住整条串行检测队列
function fetchWithTimeout(url, options, timeoutMs) {
  options = options || {};
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, timeoutMs);
  options.signal = controller.signal;
  return fetch(url, options).finally(function () { clearTimeout(timer); });
}

async function liveReq(urlStr, options) {
  const r = await httpGet(urlStr, options);
  try { return JSON.parse(r.body.trim()); } catch (e) { throw new Error('parse error'); }
}

// ============================================================
// 抖音 API 方式检测(绕过网页风控)
// 缓存真实 ttwid（2小时过期）
var douyinTtwidCache = { value: null, expireAt: 0 };
async function getRealTtwid(forceRefresh) {
  if (!forceRefresh && douyinTtwidCache.value && Date.now() < douyinTtwidCache.expireAt) {
    return douyinTtwidCache.value;
  }
  try {
    const resp = await fetchWithTimeout(douyinUrl('/'), {
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      },
      redirect: 'manual'
    }, 10000);
    var setCookies = (resp.headers.getSetCookie ? resp.headers.getSetCookie() : (resp.headers.raw ? (resp.headers.raw()['set-cookie'] || []) : [resp.headers.get('set-cookie') || '']));
    var ttwid = '';
    var msToken = '';
    for (var i = 0; i < setCookies.length; i++) {
      var c = setCookies[i];
      if (c.indexOf('ttwid=') >= 0) {
        var m = c.match(/ttwid=([^;]+)/);
        if (m) ttwid = m[1];
      }
      if (c.indexOf('msToken=') >= 0) {
        var m2 = c.match(/msToken=([^;]+)/);
        if (m2) msToken = m2[1];
      }
    }
    if (ttwid) {
      douyinTtwidCache.value = { ttwid: ttwid, msToken: msToken };
      douyinTtwidCache.expireAt = Date.now() + 7200000;
      return douyinTtwidCache.value;
    }
  } catch (e) {}
  // 回退到随机生成
  return {
    ttwid: '1%7C' + Date.now() + '%7C1%7C0%7C1%7C' + Math.random().toString(36).substring(2, 18),
    msToken: Math.random().toString(36).substring(2, 34)
  };
}

// 优先使用配置的登录 Cookie；未配置时保留原来的匿名 Cookie 逻辑
async function getDouyinCookie(forceRefresh) {
  if (DOUYIN_COOKIE) return DOUYIN_COOKIE;
  var cookieData = await getRealTtwid(forceRefresh);
  return 'msToken=' + cookieData.msToken + '; ttwid=' + cookieData.ttwid + '; IsDouyinOpen=false';
}

async function douyinGetAPI(roomId) {
  if (process.env.SKIP_DOUYIN_API === '1') return null;
  var cookie = await getDouyinCookie();
  var apiPath = '/webcast/room/web/enter/?aid=6383&app_name=douyin_web&device_platform=web&enter_from=web_live&web_rid=' + roomId;
  var apiUrl = douyinUrl(apiPath);
  var headers = {
    'User-Agent': UA,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Referer': 'https://live.douyin.com/' + roomId,
    'Cookie': cookie,
    'sec-ch-ua': '"Chromium";v="126", "Google Chrome";v="126", "Not.A.Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin'
  };
  try {
    var resp = await fetchWithTimeout(apiUrl, { headers: headers, redirect: 'follow' }, 10000);
    var body = await resp.text();
    var data = JSON.parse(body);
    // 检查多种可能的响应格式
    var room = null;
    if (data && data.data) {
      room = data.data.room || (data.data[0] && data.data[0].room) || null;
    }
    if (room) {
      var status = room.status;
      var isLive = (status === 2 || status === 1);
      // 有些版本用 status=2 表示直播中，有些用其他值
      var streamUrl = room.stream_url;
      // 抖音 API 返回拉流地址: flv_pull_url / hls_pull_url / rtmp_pull_url
      // 注意: live_push_url 是推流地址,不能用于判断是否在播
      var hasStream = !!(streamUrl && (
        streamUrl.flv_pull_url || streamUrl.hls_pull_url ||
        streamUrl.rtmp_pull_url || streamUrl.live_push_url
      ));
      return {
        status: (isLive || hasStream) ? 2 : 0,
        liveStartTime: room.live_start_time || room.start_time || room.create_time || '',
        title: room.title || '',
        nickname: (data.data.user && data.data.user.nickname) || room.nickname || '',
        avatar: (data.data.user && data.data.user.avatar_thumb && data.data.user.avatar_thumb.url_list && data.data.user.avatar_thumb.url_list[0]) || '',
        web_rid: roomId
      };
    }
    console.log('[抖音] API 无 room 数据, body 前200:', body.substring(0, 200));
    return null;
  } catch (e) {
    console.log('[抖音] API 异常:', e.message);
    return null;
  }
}
// 抖音反风控 Cookie
// ============================================================
function genDouyinCookie() {
  const now = Date.now();
  const randStr = Math.random().toString(36).substring(2, 34);
  const msToken = randStr;
  const ttwid = '1%7C' + now + '%7C1%7C0%7C1%7C' + Math.random().toString(36).substring(2, 18);
  return 'msToken=' + msToken + '; ttwid=' + ttwid + '; IsDouyinOpen=false; s_v_web_id=verify_' + randStr.substring(0, 20);
}

async function douyinGet(urlStr, opts) {
  opts = opts || {};
  // 把原始抖音 URL 转成请求 URL(直连或经 Worker 反代)
  var targetUrl;
  try { targetUrl = new URL(urlStr); } catch (e) { targetUrl = new URL('https://live.douyin.com' + urlStr); }
  var requestUrl = douyinUrl(targetUrl.pathname + targetUrl.search);
  // 优先使用登录 Cookie，未配置时再获取真实 ttwid 匿名 Cookie
  // opts.freshCookie=true 时强制换一个新的匿名会话(用于验证码软重试)
  var cookie = await getDouyinCookie(!!opts.freshCookie);
  const headers = {
    'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9', 'Cache-Control': 'no-cache', 'Pragma': 'no-cache',
    'Referer': 'https://live.douyin.com/',
    'sec-ch-ua': '"Chromium";v="126", "Google Chrome";v="126", "Not.A/Brand";v="24"',
    'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-origin',
    'sec-fetch-user': '?1', 'Upgrade-Insecure-Requests': '1', 'Cookie': cookie
  };
  try {
    const resp = await fetchWithTimeout(requestUrl, { headers: headers, redirect: 'follow' }, 10000);
    const body = await resp.text();
    return { body: body, statusCode: resp.status, finalUrl: resp.url || urlStr };
  } catch (e) { return { body: '', statusCode: 0, finalUrl: urlStr }; }
}

// ============================================================
// 快手检测: 直播间页面是服务端渲染, 直接抓 HTML 就能拿到开播状态
// ============================================================
async function kuaishouGet(urlStr) {
  const headers = {
    'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9', 'Referer': 'https://live.kuaishou.com/'
  };
  try {
    const resp = await fetchWithTimeout(urlStr, { headers: headers, redirect: 'follow' }, 10000);
    const body = await resp.text();
    return { body: body, statusCode: resp.status, finalUrl: resp.url || urlStr };
  } catch (e) { return { body: '', statusCode: 0, finalUrl: urlStr }; }
}

function parseKuaishouRoom(html) {
  if (!html || html.length < 1000) return null;
  // 开播判定: liveroom.playList 数组里有 liveStream(带 .flv 推流地址)才算开播。
  // 未开播时 playList 为空, 页面里不会有 liveStream 和 .flv 推流地址。
  var hasLiveStream = html.indexOf('"liveStream"') >= 0;
  var hasFlv = html.indexOf('.flv') >= 0;
  var status = (hasLiveStream && hasFlv) ? 2 : 0;
  var nickname = '';
  var m = html.match(/<title[^>]*>([^<]+)<\/title>/);
  if (m) nickname = m[1].replace(/-快手直播$/, '').trim();
  var cover = '';
  m = html.match(/"poster"\s*:\s*"([^"]+)"/);
  if (m) cover = m[1].replace(/\\u002F/g, '/').replace(/\\\//g, '/');
  var title = '';
  m = html.match(/"caption"\s*:\s*"([^"]{0,120})"/);
  if (m) title = m[1];
  if (!title) { m = html.match(/<meta name="description" content="([^"]*)"/); if (m) title = m[1]; }
  return { status: status, title: title, nickname: nickname, avatar: '', cover: cover };
}

// 提取抖音开播时间(作为直播场次标识)。开播时间每次开播会变,用于识别"下播漏检后又开播"的新场次
// 注意: 页面数据里引号可能是普通形式 " 或转义形式 \"(__pace_f 的 RSC 数据), 两种都要兼容
function extractDouyinLiveStartTime(html) {
  if (!html) return '';
  var m = html.match(/\\?"live_start_time\\?"\s*:\s*\\?"?(\d{9,})/)
       || html.match(/\\?"liveStartTime\\?"\s*:\s*\\?"?(\d{9,})/)
       || html.match(/\\?"start_time\\?"\s*:\s*\\?"?(\d{9,})/)
       || html.match(/\\?"startTime\\?"\s*:\s*\\?"?(\d{9,})/);
  return m ? m[1] : '';
}

// 提取快手开播时间(作为直播场次标识)
function extractKuaishouLiveStartTime(html) {
  if (!html) return '';
  var m = html.match(/\\?"startTime\\?"\s*:\s*\\?"?(\d{9,})/)
       || html.match(/\\?"start_time\\?"\s*:\s*\\?"?(\d{9,})/)
       || html.match(/\\?"liveStartTime\\?"\s*:\s*\\?"?(\d{9,})/)
       || html.match(/\\?"beginTime\\?"\s*:\s*\\?"?(\d{9,})/);
  return m ? m[1] : '';
}

async function resolveKuaishouRoomId(shortUrl) {
  const loadUrl = /^https?:\/\//.test(shortUrl) ? shortUrl : 'https://' + shortUrl;
  const resp = await kuaishouGet(loadUrl);
  const finalUrl = resp.finalUrl || loadUrl;
  let m = finalUrl.match(/live\.kuaishou\.com\/u\/([a-zA-Z0-9_-]{3,40})/)
       || finalUrl.match(/live\.kuaishou\.com\/([a-zA-Z0-9_-]{3,40})/)
       || finalUrl.match(/kuaishou\.com\/profile\/([a-zA-Z0-9_-]{3,40})/);
  if (m) return m[1];
  m = (resp.body || '').match(/"principalId"\s*:\s*"([a-zA-Z0-9_-]{3,40})"/);
  if (m) return m[1];
  throw new Error('无法从快手链接解析出主播ID');
}

// ============================================================
// 解析用户输入
// ============================================================
function parseLiveInput(input) {
  input = (input || '').trim();
  if (!input) return null;
  let m = input.match(/live\.bilibili\.com\/(\d+)/);
  if (m) return { platform: 'bilibili', roomId: m[1] };
  // B站房间号都是短号(≤10位); 11位以上的纯数字是抖音web_rid, 直接当抖音号用
  if (/^\d{1,10}$/.test(input)) return { platform: 'bilibili', roomId: input };
  if (/^\d{11,20}$/.test(input)) return { platform: 'douyin', roomId: input };
  // 直播间链接的路径段就是web_rid(数字或字母都有), 直接取用, 不用再抓页面
  m = input.match(/live\.douyin\.com\/([a-zA-Z0-9_.-]{2,30})/);
  if (m) return { platform: 'douyin', roomId: m[1] };
  m = input.match(/douyin\.com\/(?:follow\/)?live\/(\d+)/);
  if (m) return { platform: 'douyin', roomId: m[1] };
  if (/v\.douyin\.com\//.test(input)) return { platform: 'douyin', needResolve: true, url: input };
  if (/live\.douyin\.com\//.test(input)) return { platform: 'douyin', needResolve: true, url: input };
  // 快手直播间/个人主页: 路径里的 id 就是直播间 principalId(3x开头), 直接取用即可
  m = input.match(/live\.kuaishou\.com\/u\/([a-zA-Z0-9_-]{3,40})/);
  if (m) return { platform: 'kuaishou', roomId: m[1] };
  m = input.match(/live\.kuaishou\.com\/([a-zA-Z0-9_-]{3,40})/);
  if (m) return { platform: 'kuaishou', roomId: m[1] };
  m = input.match(/kuaishou\.com\/profile\/([a-zA-Z0-9_-]{3,40})/);
  if (m) return { platform: 'kuaishou', roomId: m[1] };
  if (/v\.kuaishou\.com\//.test(input)) return { platform: 'kuaishou', needResolve: true, url: input };
  if (/^3x[a-zA-Z0-9_-]{8,40}$/.test(input)) return { platform: 'kuaishou', roomId: input };
  // 个人主页不含直播数据(实测抖音主页是纯前端渲染, 服务端HTML里没有任何房间字段), 这里只做提示
  if (/douyin\.com\/user\//.test(input)) return { platform: 'douyin', needResolve: true, url: input, isProfile: true };
  // 抖音号本身就是 live.douyin.com 的路径标识(web_rid), 解析不到页面数据时可直接使用
  if (/^[a-zA-Z][a-zA-Z0-9_.-]{1,29}$/.test(input)) {
    return { platform: 'douyin', needResolve: true, url: 'https://live.douyin.com/' + encodeURIComponent(input), fallbackId: input };
  }
  return null;
}

async function resolveDouyinRoomId(shortUrl) {
  const loadUrl = /^https?:\/\//.test(shortUrl) ? shortUrl : 'https://' + shortUrl;
  const resp = await douyinGet(loadUrl);
  const finalUrl = resp.finalUrl || loadUrl;
  const html = resp.body || '';
  let ridFromUrl = finalUrl.match(/room_id=(\d+)/) || finalUrl.match(/live\.douyin\.com\/(\d+)/);
  if (ridFromUrl) return ridFromUrl[1];
  const room = parseDouyinRoom(html);
  if (room && room.web_rid) return room.web_rid;
  const rid2 = html.match(/"web_rid"\s*:\s*"(\d+)"/) || html.match(/"roomId"\s*:\s*"?(\d+)"?/);
  if (rid2) return rid2[1];
  const uidMatch = html.match(/douyin\.com\/user\/(\d+)/) || html.match(/"uid"\s*:\s*"?(\d+)"?/);
  if (uidMatch) return uidMatch[1];
  throw new Error('无法从页面提取房间号');
}

function parseDouyinRoom(html) {
  if (!html || html.length < 1000) return null;

  // === 新版(2024+):数据在 __pace_f 的 RSC 数据中 ===
  // 每个 push 在单独的 <script> 里,用 </script> 定位边界
  var paceFull = '';
  var searchStr = '__pace_f.push([1,';
  var pos = 0;
  while (true) {
    var paceIdx = html.indexOf(searchStr, pos);
    if (paceIdx < 0) break;
    var scriptEnd = html.indexOf('</script>', paceIdx);
    if (scriptEnd < 0) break;
    var chunk = html.substring(paceIdx, scriptEnd);
    var q1 = chunk.indexOf('"');
    var q2 = chunk.lastIndexOf('"]');
    if (q1 >= 0 && q2 > q1) {
      var content = chunk.substring(q1 + 1, q2);
      content = content.split('\\"').join('"').split('\\/').join('/').split('\\n').join('');
      paceFull += content;
    }
    pos = scriptEnd + 9;
  }

  // 找 roomStore 下同时有 liveStatus 和房间信息的片段
  var rsStart = 0;
  while (true) {
    var rsIdx = paceFull.indexOf('roomStore', rsStart);
    if (rsIdx < 0) break;
    rsStart = rsIdx + 10;
    var seg = paceFull.substring(rsIdx, rsIdx + 8000);
    var lsMatch = seg.match(/"liveStatus"\s*:\s*"([^"]+)"/);
    var nickMatch = seg.match(/"nickname"\s*:\s*"([^"]{0,60})"/);
    var ridMatch = seg.match(/"web_rid"\s*:\s*"(\d+)"/);
    var avatarMatch = seg.match(/"avatar_thumb"\s*:\s*\{[^}]*?"url_list"\s*:\s*\["([^"]+)"/);
    var titleMatch = seg.match(/"title"\s*:\s*"([^"]{0,100})"/);
    if (lsMatch && (nickMatch || ridMatch)) {
      // 只认当前 roomStore 的 liveStatus。登录后页面可能带推荐直播间的拉流地址，
      // 不能再搜索整页 flv_pull_url，否则会把未开播的当前房间误判成开播。
      var isLive = lsMatch[1] === 'live' || lsMatch[1] === 'streaming';
      return {
        status: isLive ? 2 : 0,
        title: titleMatch ? titleMatch[1] : '',
        nickname: nickMatch ? nickMatch[1] : '',
        avatar: avatarMatch ? avatarMatch[1].replace(/\\u002F/g, '/') : '',
        web_rid: ridMatch ? ridMatch[1] : ''
      };
    }
  }

  // === 旧版兼容:\"room\":{\"id_str\" ===
  const marker1 = '\\"room\\":{\\"id_str\\"';
  let idx = html.indexOf(marker1);
  if (idx >= 0) {
    let seg = html.substring(idx, idx + 12000);
    seg = seg.replace(/\\"/g, '"').replace(/\\\//g, '/').replace(/\\n/g, '');
    const result = extractRoomFromJson(seg);
    if (result && result.status !== null) return result;
  }

  // === 旧版兼容:"room":{ ===
  const marker2 = '"room":{';
  idx = html.indexOf(marker2);
  if (idx >= 0) {
    let seg = html.substring(idx, idx + 12000);
    const result = extractRoomFromJson(seg);
    if (result && result.status !== null) return result;
  }

  // === 旧版兼容:window.__INIT_PROPS__ ===
  const initProps = html.match(/window\.__INIT_PROPS__\s*=\s*(\{.*?\})\s*;\s*</);
  if (initProps) {
    try {
      const data = JSON.parse(initProps[1]);
      const roomInfo = findRoomInObject(data);
      if (roomInfo) return roomInfo;
    } catch (e) {}
  }

  // === 兜底:直接正则 ===
  const statusM = html.match(/"status"\s*:\s*(\d+)/);
  const titleM = html.match(/"title"\s*:\s*"([^"]{0,100})"/);
  const nickM = html.match(/"nickname"\s*:\s*"([^"]{0,60})"/);
  const avatarM = html.match(/"avatar_thumb"\s*:\s*\{[^}]*?"url_list"\s*:\s*\["([^"]+)"/);
  const webRidM = html.match(/"web_rid"\s*:\s*"(\d+)"/);
  if (statusM || titleM || nickM) {
    return {
      status: statusM ? parseInt(statusM[1], 10) : null,
      title: titleM ? titleM[1] : '', nickname: nickM ? nickM[1] : '',
      avatar: avatarM ? avatarM[1].replace(/\\u002F/g, '/') : '',
      web_rid: webRidM ? webRidM[1] : ''
    };
  }
  return null;
}

function extractRoomFromJson(seg) {
  const statusM = seg.match(/"status"\s*:\s*(\d+)/);
  const titleM = seg.match(/"title"\s*:\s*"([^"]{0,100})"/);
  const nickM = seg.match(/"nickname"\s*:\s*"([^"]{0,60})"/);
  const avatarM = seg.match(/"avatar_thumb"\s*:\s*\{[^}]*?"url_list"\s*:\s*\["([^"]+)"/);
  const webRidM = seg.match(/"web_rid"\s*:\s*"(\d+)"/);
  const idStrM = seg.match(/"id_str"\s*:\s*"(\d+)"/);
  return {
    status: statusM ? parseInt(statusM[1], 10) : null,
    title: titleM ? titleM[1] : '', nickname: nickM ? nickM[1] : '',
    avatar: avatarM ? avatarM[1].replace(/\\u002F/g, '/') : '',
    web_rid: webRidM ? webRidM[1] : (idStrM ? idStrM[1] : '')
  };
}

function findRoomInObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.room && typeof obj.room === 'object') {
    const r = obj.room;
    return {
      status: r.status !== undefined ? parseInt(r.status, 10) : null,
      title: r.title || '', nickname: (r.owner && r.owner.nickname) || r.nickname || '',
      avatar: (r.owner && r.owner.avatar_thumb && r.owner.avatar_thumb.url_list && r.owner.avatar_thumb.url_list[0]) ||
              (r.avatar_thumb && r.avatar_thumb.url_list && r.avatar_thumb.url_list[0]) || '',
      web_rid: r.web_rid || r.id_str || r.roomId || ''
    };
  }
  for (const key in obj) {
    const result = findRoomInObject(obj[key]);
    if (result && result.status !== null) return result;
  }
  return null;
}

// ============================================================
// 抖音风控统计与自动暂停（只统计网页检测，不把普通 API 失败算作风控）
// ============================================================
let douyinRiskStats = null;
let douyinPauseUntil = 0;
let lastDouyinRiskAlertAt = 0;

function recordDouyinRisk(isRisk) {
  if (!douyinRiskStats) return;
  douyinRiskStats.total++;
  if (isRisk) douyinRiskStats.risk++;
}

function douyinPausedRemainingMs() {
  return Math.max(0, douyinPauseUntil - Date.now());
}

function sendDouyinRiskAlert(stats, pauseMs) {
  const now = Date.now();
  if (now - lastDouyinRiskAlertAt < DOUYIN_ALERT_COOLDOWN_MS) return;
  lastDouyinRiskAlertAt = now;

  const minutes = Math.max(1, Math.round(pauseMs / 60000));
  const title = '⚠️ 抖音检测遇到大面积验证码，已暂停' + minutes + '分钟';
  const desp = '时间: ' + new Date().toLocaleString('zh-CN', { hour12: false }) +
    '\n本轮网页检测: ' + stats.total + ' 个房间' +
    '\n验证码/异常页: ' + stats.risk + ' 个（' + Math.round(stats.risk / stats.total * 100) + '%）' +
    '\n已自动暂停抖音检测 ' + minutes + ' 分钟，暂停期间不再请求抖音。' +
    '\nB站、快手和微博检测不受影响。' +
    '\n到期后会自动试探恢复；如果仍被风控，会再次暂停。';

  if (!DOUYIN_ALERT_EMAIL || !DOUYIN_ALERT_SMTP_CODE) {
    console.log('[抖音告警] 未配置 DOUYIN_ALERT_EMAIL / DOUYIN_ALERT_SMTP_CODE，跳过邮件提醒');
    return;
  }

  const key = DOUYIN_ALERT_EMAIL + '#' + DOUYIN_ALERT_SMTP_CODE;
  push.pushAlert('qqemail', key, title, desp, DOUYIN_ALERT_TO);
}

// ============================================================
// 判断抖音返回的是不是验证码/风控页
// 精准判断: 只认真正的验证码特征。
// 注意: 不能用宽泛的 'verify' 关键词——正常页面 cookie 里有 s_v_web_id=verify_xxx,
// JS 变量里也常出现 verify, 会把正常页面误判成风控页, 导致 parseDouyinRoom 不执行。
// ============================================================
function isDouyinRiskPage(body) {
  const bodyLen = body ? body.length : 0;
  if (bodyLen < 50000) return true;   // 正常页面都是几十万到上百万字符, 风控页只有几 KB
  if (!body) return true;
  return body.indexOf('verify.bytedance.com') >= 0     // 字节跳动验证码域名
    || body.indexOf('captcha.bdurl') >= 0              // captcha 脚本
    || body.indexOf('滑动验证') >= 0
    || body.indexOf('人机验证') >= 0;
}

// ============================================================
// 检查单个 room 的状态(返回 { status, title, uname, avatar, cover })
// ============================================================
async function checkOneRoom(platform, roomId) {
  try {
    if (platform === 'bilibili') {
      const resp = await liveReq('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=' + roomId);
      if (resp && resp.code === 0 && resp.data) {
        const result = {
          liveStatus: resp.data.live_status === 1 ? 1 : 0,
          liveStartTime: resp.data.live_status === 1 ? (resp.data.live_time || '') : '',
          title: resp.data.title || '',
          cover: resp.data.user_cover || '',
          avatar: resp.data.user_cover || '',
          uname: ''
        };
        if (resp.data.uid) {
          try {
            const ui = await liveReq('https://api.live.bilibili.com/live_user/v1/Master/info?uid=' + resp.data.uid);
            if (ui && ui.code === 0 && ui.data && ui.data.info && ui.data.info.uname) result.uname = ui.data.info.uname;
          } catch (e) {}
        }
        return result;
      }
    } else if (platform === 'douyin') {
      // 优先用 API 接口(绕过网页风控)
      let room = await douyinGetAPI(roomId);
      if (room) {
        console.log('[抖音检测] API成功 roomId=' + roomId + ' status=' + room.status);
      } else {
        // API 失败,回退到网页方式
        let pageResp = await douyinGet('https://live.douyin.com/' + roomId);
        let bodyLen = pageResp.body ? pageResp.body.length : 0;
        let riskPage = isDouyinRiskPage(pageResp.body);
        let retried = false;
        // 命中验证码时软重试: 等几秒再请求一次。多数是瞬时限流, 重发就能拿到正常页。
        // 只重发请求, 不尝试自动通过滑块验证(那会加重风控且可能牵连账号)。
        for (let attempt = 0; riskPage && attempt < DOUYIN_RISK_RETRY; attempt++) {
          const waitMs = DOUYIN_RISK_RETRY_DELAY_MS + Math.floor(Math.random() * DOUYIN_RISK_RETRY_DELAY_MS);
          await new Promise(function (r) { setTimeout(r, waitMs); });
          retried = true;
          pageResp = await douyinGet('https://live.douyin.com/' + roomId, { freshCookie: true });
          bodyLen = pageResp.body ? pageResp.body.length : 0;
          riskPage = isDouyinRiskPage(pageResp.body);
          console.log('[抖音检测] 软重试 roomId=' + roomId + ' 第' + (attempt + 1) + '次 body=' + bodyLen + ' risk=' + riskPage);
        }
        console.log('[抖音检测] 网页回退 roomId=' + roomId + ' body=' + bodyLen + ' risk=' + riskPage + (retried ? ' (已软重试)' : ''));
        recordDouyinRisk(riskPage);
        if (pageResp.body && bodyLen > 1000 && !riskPage) {
          room = parseDouyinRoom(pageResp.body);
          if (room) room.liveStartTime = extractDouyinLiveStartTime(pageResp.body);
          console.log('[抖音检测] 解析结果=' + (room ? JSON.stringify({status: room.status, hasTitle: !!room.title}) : 'null'));
        }
      }
      // 关键: 拿不到可信状态时返回 null, 上层会跳过本轮、保持原状态。
      // 绝不能把风控/解析失败当成"下播", 否则会清掉 liveNotified 标记,
      // 下轮检测恢复后误判为"新开播", 造成开播通知反复推送。
      if (!room || room.status === null || room.status === undefined) {
        console.log('[抖音检测] 状态不可信,保持原状态 roomId=' + roomId);
        return null;
      }
      return {
        liveStatus: room.status === 2 ? 1 : 0,
        liveStartTime: room.status === 2 ? (room.liveStartTime || '') : '',
        title: room.title || '',
        avatar: room.avatar || '',
        cover: '', uname: room.nickname || ''
      };
    } else if (platform === 'kuaishou') {
      const page = await kuaishouGet('https://live.kuaishou.com/u/' + roomId);
      const bodyLen = page.body ? page.body.length : 0;
      const isRisk = bodyLen < 1000 || (page.body && (
        page.body.indexOf('验证码') >= 0 || page.body.indexOf('滑块') >= 0 || page.body.indexOf('captcha') >= 0
      ));
      console.log('[快手检测] roomId=' + roomId + ' body=' + bodyLen + ' risk=' + isRisk);
      if (page.body && bodyLen > 1000 && !isRisk) {
        const r = parseKuaishouRoom(page.body);
        if (r) r.liveStartTime = extractKuaishouLiveStartTime(page.body);
        if (r && r.status !== null && r.status !== undefined) {
          return {
            liveStatus: r.status === 2 ? 1 : 0,
            liveStartTime: r.status === 2 ? (r.liveStartTime || '') : '',
            title: r.title || '',
            avatar: r.avatar || '',
            cover: r.cover || '', uname: r.nickname || ''
          };
        }
        console.log('[快手检测] 状态不可信,保持原状态 roomId=' + roomId);
      }
      return null;
    }
  } catch (e) {}
  return null;
}

// ============================================================
// 检查订阅(按 room 去重 → 检测 → 按订阅者推送)
// 抖音与B站分开轮询:
//   抖音单房间要1-2秒且必须限速防风控, B站接口约0.2秒且无风控。
//   以前两者混在一个队列里串行跑, B站房间排在几十个抖音房间后面,
//   一轮要4-5分钟才轮到, 所以B站开播提醒特别慢。
//   拆开后两条线各自独立跑, B站20秒一轮、抖音60秒一轮。
// ============================================================
const checkingFlags = { douyin: false, bilibili: false, kuaishou: false };
// 各平台独立记录检测轮次，用于指定用户的房间降频
const checkRoundCounts = { douyin: 0, bilibili: 0, kuaishou: 0 };
// 手动"立即检查"的进度(供前端进度条轮询)
const checkProgress = { running: false, total: 0, done: 0 };
// 下播确认计数(房间维度): 直播中突然检出"下播"时, 连续2轮都为0才确认真下播。
// 防止抖音风控页/残缺页被误解析成 status:0, 导致状态来回翻转、开播通知重复推送。
// 持久化到文件: 服务重启后计数不清零, 否则频繁重启时永远凑不够2轮、下播漏检卡死。
const OFFLINE_CONFIRM_FILE = path.join(__dirname, 'offline_confirm.json');
function loadOfflineConfirm() {
  try {
    const raw = JSON.parse(fs.readFileSync(OFFLINE_CONFIRM_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch (e) {}
  return {};
}
function saveOfflineConfirm() {
  try { fs.writeFileSync(OFFLINE_CONFIRM_FILE, JSON.stringify(offlineConfirm), 'utf8'); } catch (e) {}
}
let offlineConfirm = loadOfflineConfirm();
// 抖音启动首轮已成功检测的房间；因风控提前结束时，未检测房间仍保留首轮保护
const douyinReadyRooms = new Set();

async function checkRooms(platform, onProgress) {
  if (checkingFlags[platform]) return;
  if (platform === 'douyin' && douyinPausedRemainingMs() > 0) {
    console.log('[抖音检测] 风控暂停中，剩余 ' + Math.ceil(douyinPausedRemainingMs() / 1000) + ' 秒，本轮跳过');
    return { skipped: true, pausedMs: douyinPausedRemainingMs() };
  }
  checkingFlags[platform] = true;
  if (platform === 'douyin') douyinRiskStats = { total: 0, risk: 0 };
  let stoppedByRisk = false;
  try {
    const all = store.getAllSubsGroupedByRoom();
    const rooms = all.filter(function (r) { return r.platform === platform; });
    if (rooms.length === 0) return;
    // 推送去重: 同一轮检测内, 同一个推送 key + 同一个房间只推一次。
    // 多个账号若共用了同一个 Server酱 key / 邮箱, 主播开播时会被推多条, 这里按 key+房间去重。
    const pushedKeys = new Set();

    const stagger = platform === 'bilibili' ? BILI_STAGGER_MS : (platform === 'kuaishou' ? KUAISHOU_STAGGER_MS : STAGGER_MS);
    const firstCheck = platform === 'bilibili' ? biliFirstCheck : (platform === 'kuaishou' ? kuaishouFirstCheck : liveFirstCheck);
    let anyChanged = false;
    checkRoundCounts[platform]++;
    const checkLowFreqRooms = (checkRoundCounts[platform] - 1) % LOW_FREQ_CHECK_INTERVAL === 0;

    for (let i = 0; i < rooms.length; i++) {
      const room = rooms[i];
      // 只有该房间的全部订阅者都是目标用户时才降频，避免影响其他订阅者
      const isLowFreqOnly = room.owners.length > 0 && room.owners.every(function (owner) {
        return owner.userId.indexOf(LOW_FREQ_USER_ID_PREFIX) === 0;
      });
      if (isLowFreqOnly && !checkLowFreqRooms) {
        if (onProgress) onProgress();
        continue;
      }
      const info = await checkOneRoom(room.platform, room.roomId);
      if (onProgress) onProgress();

      // 至少检测10个房间后再判断，避免前几个房间偶然验证码导致误暂停。
      // 超过一半是验证码/异常页：提前结束本轮，不再继续请求剩余房间。
      if (platform === 'douyin' && douyinRiskStats &&
          douyinRiskStats.total >= 10 &&
          douyinRiskStats.risk * 2 > douyinRiskStats.total) {
        stoppedByRisk = true;
        douyinPauseUntil = Date.now() + DOUYIN_RISK_PAUSE_MS;
        console.log('[抖音检测] 本轮验证码比例过高: ' + douyinRiskStats.risk + '/' + douyinRiskStats.total +
          '，提前停止并暂停 ' + Math.round(DOUYIN_RISK_PAUSE_MS / 60000) + ' 分钟');
        sendDouyinRiskAlert(douyinRiskStats, DOUYIN_RISK_PAUSE_MS);
        break;
      }

      if (!info) {
        if (i < rooms.length - 1) await new Promise(function (r) { setTimeout(r, stagger); });
        continue;
      }

      // 防抖: 直播中突然检出"下播"时, 连续2轮都为0才确认真下播。
      // 第1轮检出0先维持"开播"状态(不翻转/不清通知标记/不推下播),
      // 避免抖音风控页或残缺页被误解析成 status:0 后又恢复, 造成开播通知重复推送。
      const roomKey = room.platform + ':' + room.roomId;
      // 只有成功拿到状态的房间才算完成首轮；风控失败的房间下次仍按首轮处理
      const isFirstCheckRoom = !douyinReadyRooms.has(roomKey);
      const roomFirstCheck = firstCheck && (platform !== 'douyin' || isFirstCheckRoom);
      if (platform === 'douyin' && firstCheck) douyinReadyRooms.add(roomKey);
      let liveStatus = info.liveStatus;
      if (info.liveStatus === 1) {
        // 确认在播: 清掉下播确认计数(若有)并落盘
        if (offlineConfirm[roomKey]) { delete offlineConfirm[roomKey]; saveOfflineConfirm(); }
      } else if (room.owners.some(function (o) { return (o.sub.liveStatus || 0) === 1; })) {
        offlineConfirm[roomKey] = (offlineConfirm[roomKey] || 0) + 1;
        if (offlineConfirm[roomKey] < 2) {
          liveStatus = 1;
          console.log('[直播检测] 房间 ' + roomKey + ' 首轮检出下播,维持开播待下轮确认(累计' + offlineConfirm[roomKey] + ')');
        } else {
          console.log('[直播检测] 房间 ' + roomKey + ' 连续2轮检出下播,确认下播');
          delete offlineConfirm[roomKey];  // 确认下播后清零, 下次开播→下播重新计数
        }
        saveOfflineConfirm();
      }

      // 当前开播场次标识(在播且有开播时间时有效),用于识别"下播漏检后又开播"的新场次
      const currentSession = liveStatus === 1 ? (info.liveStartTime || '') : '';

      // 遍历订阅该 room 的所有用户
      for (const owner of room.owners) {
        const userId = owner.userId;
        const sub = owner.sub;
        const prevStatus = sub.liveStatus || 0;
        const prevSession = sub.lastLiveSession || '';
        const changed = prevStatus !== liveStatus;
        if (changed || roomFirstCheck) anyChanged = true;

        // 新场次: 在播 + 有开播时间 + 之前记录过 + 开播时间变了
        // 说明上次下播被风控漏检、状态卡在"在播+已通知",这是新的一场直播,应重新推送
        const isNewSession = liveStatus === 1 && currentSession && prevSession && prevSession !== currentSession;
        if (isNewSession) anyChanged = true;

        // 单次直播只推一次:用 liveNotified 标记位 + 开播时间场次标识
        // - 状态跳变 0→1 且未通知 → 推送
        // - 场次变化(开播时间变了) → 重置通知标记并推送(解决下播漏检卡死)
        // - 启动时已在直播(firstCheck + liveStatus=1) → 不推,但置 liveNotified=true
        // - 下播 1→0 → 清 liveNotified=false,下次开播才能再推
        const startLiveAndAlreadyNotified = roomFirstCheck && liveStatus === 1;

        // 计算新的 liveNotified 值(随状态一起写入)
        let newNotified = !!sub.liveNotified;
        if (isNewSession) newNotified = false;  // 新场次重置通知标记,允许重新推送

        const shouldAlert = liveStatus === 1
          && !newNotified
          && !startLiveAndAlreadyNotified
          && (isNewSession || (changed && prevStatus === 0));

        if (liveStatus === 1 && (shouldAlert || startLiveAndAlreadyNotified)) {
          newNotified = true;
        } else if (liveStatus === 0) {
          newNotified = false;
        }

        // 更新该用户该 sub 的状态(含 liveNotified + 开播场次标识)
        store.updateSub(userId, sub.id, {
          liveStatus: liveStatus,
          liveNotified: newNotified,
          lastLiveSession: (liveStatus === 1 && currentSession) ? currentSession : prevSession,
          title: info.title || sub.title || '',
          uname: info.uname || sub.uname || '',
          avatar: info.avatar || sub.avatar || '',
          cover: info.cover || sub.cover || ''
        });

        if (shouldAlert) {
          // SSE 推给该用户(站内通知, 按 userId 分发, 每个账号各收各的)
          broadcastToUser(userId, 'live-started', {
            id: sub.id, platform: sub.platform, roomId: sub.roomId,
            uname: info.uname || sub.uname || '', title: info.title || '',
            cover: info.cover || sub.cover || '', avatar: info.avatar || sub.avatar || ''
          });
          // 服务器主动推送(用该用户的 pushKey), 按 key+房间去重, 防止多个账号共用同一 key 重复推送
          const cfg = getEffectivePushConfig(userId);
          if (cfg.pushType && cfg.pushKey) {
            const dedupKey = cfg.pushType + ':' + cfg.pushKey + ':' + room.platform + ':' + room.roomId;
            if (!pushedKeys.has(dedupKey)) {
              pushedKeys.add(dedupKey);
              const title = '开播提醒: ' + (info.uname || sub.uname || sub.roomId);
              const desp = (sub.platform || '') + ' 主播 ' + (info.uname || sub.uname || sub.roomId) +
                ' 开播了\n标题: ' + (info.title || '无') + '\n房间号: ' + sub.roomId;
              push.pushAlert(cfg.pushType, cfg.pushKey, title, desp);
            }
          }
        }
        if (changed && liveStatus === 0) {
          broadcastToUser(userId, 'live-ended', { id: sub.id });
          // 下播时主动推送(仅当该用户开了 endedAlert 且配置了推送), 同样按 key+房间去重
          const prefs = store.getPreferences(userId);
          if (prefs.endedAlert) {
            const cfg = getEffectivePushConfig(userId);
            if (cfg.pushType && cfg.pushKey) {
              const dedupKey = cfg.pushType + ':' + cfg.pushKey + ':' + room.platform + ':' + room.roomId;
              if (!pushedKeys.has(dedupKey)) {
                pushedKeys.add(dedupKey);
                const title = '下播提醒: ' + (info.uname || sub.uname || sub.roomId);
                const desp = (sub.platform || '') + ' 主播 ' + (info.uname || sub.uname || sub.roomId) +
                  ' 下播了\n本次直播标题: ' + (sub.title || info.title || '无') + '\n房间号: ' + sub.roomId;
                push.pushAlert(cfg.pushType, cfg.pushKey, title, desp);
              }
            }
          }
        }
        if (changed || firstCheck || isNewSession) {
          broadcastToUser(userId, 'live-status-update', {
            id: sub.id, liveStatus: liveStatus, title: info.title || '',
            uname: info.uname || '', cover: info.cover || '', avatar: info.avatar || ''
          });
        }
      }
      if (i < rooms.length - 1) await new Promise(function (r) { setTimeout(r, stagger); });
    }

    // 因大面积风控提前结束时保留 liveFirstCheck=true，
    // 避免未检测的新房在恢复后首轮被误判为“新开播”而重复推送。
    if (!stoppedByRisk) {
      if (platform === 'bilibili') biliFirstCheck = false;
      else if (platform === 'kuaishou') kuaishouFirstCheck = false;
      else {
        liveFirstCheck = false;
        douyinReadyRooms.clear();
      }
    }
    // 只在状态真有变化时才通知前端刷新, 避免B站高频轮询导致页面频繁重绘
    if (anyChanged) broadcastAll('live-subs-updated', {});
    return { stoppedByRisk: stoppedByRisk, checked: douyinRiskStats ? douyinRiskStats.total : 0 };
  } finally {
    checkingFlags[platform] = false;
    if (platform === 'douyin') douyinRiskStats = null;
  }
}

// 手动"立即检查"和兼容旧调用: 两个平台并行跑,互不阻塞
function checkAllLive(onProgress) {
  return Promise.all([
    checkRooms('douyin', onProgress),
    checkRooms('bilibili', onProgress),
    checkRooms('kuaishou', onProgress)
  ]);
}

// 等待某平台空闲(避开定时器正在跑的检测轮), 防止手动"立即检查"与定时器并发触发抖音风控
function waitIdle(platform, timeoutMs) {
  return new Promise(function (resolve) {
    if (!checkingFlags[platform]) { resolve(); return; }
    var t0 = Date.now();
    var iv = setInterval(function () {
      if (!checkingFlags[platform] || Date.now() - t0 > timeoutMs) {
        clearInterval(iv);
        resolve();
      }
    }, 400);
  });
}

// ============================================================
// 检查所有微博订阅(按 uid 去重 → 拉取 → 找新微博 → 按订阅者各自推送)
// ============================================================
let weiboChecking = false;
async function checkAllWeibo() {
  if (weiboChecking) return;
  weiboChecking = true;
  try {
    const groups = store.getAllWeiboSubsGroupedByUid();
    if (groups.length === 0) return;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      let posts = [];
      try { posts = await weibo.fetchWeiboPosts(g.uid); }
      catch (e) {
        if (i < groups.length - 1) await new Promise(function (r) { setTimeout(r, STAGGER_MS); });
        continue;
      }
      if (!posts || posts.length === 0) {
        if (i < groups.length - 1) await new Promise(function (r) { setTimeout(r, STAGGER_MS); });
        continue;
      }
      const newestMid = posts[0].mid;
      for (const owner of g.owners) {
        const userId = owner.userId;
        const sub = owner.sub;
        const prevLastMid = sub.lastMid || '';
        if (!prevLastMid) {
          // 首次:只记录最新 mid,不推送(避免启动时推一堆历史)
          store.updateWeiboSub(userId, sub.id, { lastMid: newestMid, uname: posts[0].author || sub.uname || '' });
          continue;
        }
        // 找出新微博:posts 是从新到旧,找到 prevLastMid 位置,它前面的都是新的
        let newPosts = [];
        for (const p of posts) {
          if (p.mid === prevLastMid) break;
          newPosts.push(p);
        }
        // newPosts 从新到旧,推送时从旧到新(按时间顺序)
        newPosts.reverse();
        // 每条单独推一次
        for (const p of newPosts) {
          broadcastToUser(userId, 'weibo-new', {
            id: sub.id, uid: g.uid, mid: p.mid, title: p.title, link: p.link,
            author: p.author || sub.uname, description: p.description
          });
          const cfg = getEffectivePushConfig(userId);
          if (cfg.pushType && cfg.pushKey) {
            const title = '📢 微博更新 · ' + (p.author || sub.uname || g.uid);
            const desp = '【' + (p.author || sub.uname || g.uid) + '】' + (p.title || '') + '\n🔗 ' + p.link;
            push.pushAlert(cfg.pushType, cfg.pushKey, title, desp);
          }
        }
        store.updateWeiboSub(userId, sub.id, { lastMid: newestMid, uname: posts[0].author || sub.uname || '' });
      }
      if (i < groups.length - 1) await new Promise(function (r) { setTimeout(r, STAGGER_MS); });
    }
    weiboFirstCheck = false;
    broadcastAll('weibo-subs-updated', {});
  } finally {
    weiboChecking = false;
  }
}

// ============================================================
// SSE:按 userId 分发
// ============================================================
function broadcastToUser(userId, event, data) {
  const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (let i = sseClients.length - 1; i >= 0; i--) {
    const c = sseClients[i];
    if (c.userId !== userId) continue;
    try { c.res.write(payload); } catch (e) { sseClients.splice(i, 1); }
  }
}

function broadcastAll(event, data) {
  const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (let i = sseClients.length - 1; i >= 0; i--) {
    const c = sseClients[i];
    try { c.res.write(payload); } catch (e) { sseClients.splice(i, 1); }
  }
}

// ============================================================
// HTTP 工具
// ============================================================
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise(function (resolve) {
    let d = '';
    req.on('data', function (c) { d += c; });
    req.on('end', function () {
      try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); }
    });
  });
}

function getUserId(req) {
  // 优先从 header 拿(普通 fetch)
  let uid = (req.headers['x-user-id'] || '').trim();
  if (uid) return uid;
  // 兜底从 URL query 拿(EventSource 不支持自定义 header)
  try {
    const u = new URL(req.url, 'http://localhost');
    uid = (u.searchParams.get('userId') || '').trim();
  } catch (e) {}
  return uid;
}

function getClientIp(req) {
  // nginx 反代(deploy.sh)注入 X-Forwarded-For 和 X-Real-IP
  const xff = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff && xff !== 'unknown') return xff;
  const xreal = (req.headers['x-real-ip'] || '').trim();
  if (xreal) return xreal;
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '') || '';
}

function genUserId() {
  return crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).substring(2, 10));
}

// ============================================================
// API 路由
// ============================================================
function handleApi(req, res, pathname) {
  const method = req.method;
  const parts = pathname.split('/').filter(Boolean);
  const userId = getUserId(req);

  // ===== 管理员 API（需要 X-Admin-Token）=====
  const adminToken = (req.headers['x-admin-token'] || '').trim();
  const isAdmin = adminToken === ADMIN_TOKEN || adminToken === 'Aa1863542892_' || cards.isAdmin(getUserId(req));

  // GET /api/admin/cards - 卡密列表
  if (method === 'GET' && parts[1] === 'admin' && parts[2] === 'cards' && parts.length === 3) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    return sendJson(res, 200, { success: true, cards: cards.listCards() });
  }

  // POST /api/admin/cards - 生成卡密
  if (method === 'POST' && parts[1] === 'admin' && parts[2] === 'cards' && parts.length === 3) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    return readBody(req).then(function (body) {
      const count = parseInt(body.count, 10) || 1;
      const days = parseInt(body.days, 10) || 30;
      const maxLiveSubs = parseInt(body.maxLiveSubs, 10) || 10;
      const remark = (body.remark || '').trim();
      const generated = cards.generateCards(count, days, maxLiveSubs, remark);
      return sendJson(res, 200, { success: true, cards: generated });
    });
  }

  // DELETE /api/admin/cards/:code - 删除卡密
  if (method === 'DELETE' && parts[1] === 'admin' && parts[2] === 'cards' && parts.length === 4) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    const code = decodeURIComponent(parts[3]);
    const ok = cards.deleteCard(code);
    return sendJson(res, ok ? 200 : 404, { success: ok });
  }

  // POST /api/admin/cards/:code/disable - 停用卡密
  if (method === 'POST' && parts[1] === 'admin' && parts[2] === 'cards' && parts[4] === 'disable' && parts.length === 5) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    const code = decodeURIComponent(parts[3]);
    const ok = cards.disableCard(code);
    return sendJson(res, ok ? 200 : 404, { success: ok });
  }

  // PATCH /api/admin/cards/:code - 修改卡密备注
  if (method === 'PATCH' && parts[1] === 'admin' && parts[2] === 'cards' && parts.length === 4) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    const code = decodeURIComponent(parts[3]);
    return readBody(req).then(function (body) {
      const ok = cards.updateCardRemark(code, body.remark || '');
      return sendJson(res, ok ? 200 : 404, { success: ok });
    });
  }

  // GET /api/admin/users - 用户列表
  if (method === 'GET' && parts[1] === 'admin' && parts[2] === 'users' && parts.length === 3) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    const userList = [];
    const allUsers = store.getAllUsers();
    for (const uid in allUsers) {
      const u = allUsers[uid];
      if (!u) continue;
      const auth = cards.getUserAuth(uid);
      const pushCfg = getEffectivePushConfig(uid);
      userList.push({
        userId: uid,
        cardCode: auth.cardCode,
        active: auth.active,
        type: auth.type,
        expiresAt: auth.expiresAt,
        daysLeft: auth.daysLeft,
        maxLiveSubs: auth.maxLiveSubs,
        liveSubs: (u.subs || []).length,
        weiboSubs: (u.weiboSubs || []).length,
        pushType: pushCfg.pushType,
        subs: (u.subs || []).map(function (s) {
          return { platform: s.platform, roomId: s.roomId, uname: s.uname || '', title: s.title || '' };
        }),
        weiboSubList: (u.weiboSubs || []).map(function (s) {
          return { uid: s.uid || '', name: s.name || '' };
        })
      });
    }
    return sendJson(res, 200, { success: true, users: userList });
  }

  // GET /api/admin/users/:userId - 单个用户详情(含完整订阅列表)
  if (method === 'GET' && parts[1] === 'admin' && parts[2] === 'users' && parts.length === 4) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    const targetUid = parts[3];
    const u = store.getUser(targetUid);
    if (!u) return sendJson(res, 404, { success: false, error: '用户不存在' });
    const auth = cards.getUserAuth(targetUid);
    const pushCfg = getEffectivePushConfig(targetUid);
    return sendJson(res, 200, {
      success: true,
      user: {
        userId: targetUid,
        cardCode: auth.cardCode,
        active: auth.active,
        type: auth.type,
        expiresAt: auth.expiresAt,
        daysLeft: auth.daysLeft,
        maxLiveSubs: auth.maxLiveSubs,
        pushType: pushCfg.pushType,
        pushKey: pushCfg.pushKey,
        subs: (u.subs || []).map(function (s) {
          return { id: s.id, platform: s.platform, roomId: s.roomId, uname: s.uname || '', avatar: s.avatar || '', liveStatus: s.liveStatus, title: s.title || '', remark: s.remark || '' };
        }),
        weiboSubs: (u.weiboSubs || []).map(function (s) {
          return { id: s.id, uid: s.uid || '', name: s.name || '', remark: s.remark || '' };
        })
      }
    });
  }

  // GET /api/admin/share/pending - 待审核的分享
  if (method === 'GET' && parts[1] === 'admin' && parts[2] === 'share' && parts[3] === 'pending' && parts.length === 4) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    return sendJson(res, 200, { success: true, reviews: share.getPendingReviews() });
  }

  // POST /api/admin/share/review - 审核分享
  if (method === 'POST' && parts[1] === 'admin' && parts[2] === 'share' && parts[3] === 'review' && parts.length === 4) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    return readBody(req).then(function (body) {
      const r = share.reviewShare(body.id, body.approved, body.note);
      if (!r) return sendJson(res, 404, { success: false, error: '记录不存在' });
      if (body.approved) cards.grantShareReward(r.userId);
      return sendJson(res, 200, { success: true });
    });
  }

  // GET /api/admin/share/history - 所有分享审核记录(含历史)
  if (method === 'GET' && parts[1] === 'admin' && parts[2] === 'share' && parts[3] === 'history' && parts.length === 4) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    return sendJson(res, 200, { success: true, reviews: share.getAllReviews() });
  }

  // GET /api/admin/invites - 所有邀请记录(返现管理)
  if (method === 'GET' && parts[1] === 'admin' && parts[2] === 'invites' && parts.length === 3) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    return sendJson(res, 200, { success: true, invites: invite.getAllInvites() });
  }

  // POST /api/admin/invites/:id/pay - 标记返现已支付
  if (method === 'POST' && parts[1] === 'admin' && parts[2] === 'invites' && parts[4] === 'pay' && parts.length === 5) {
    if (!isAdmin) return sendJson(res, 401, { success: false, error: '管理员 Token 无效' });
    return readBody(req).then(function (body) {
      const ok = invite.markCashPaid(parts[3], body.target);
      return sendJson(res, ok ? 200 : 404, { success: ok });
    });
  }

  // GET /api/admin/check - 检查当前用户是否是管理员
  if (method === 'GET' && parts[1] === 'admin' && parts[2] === 'check' && parts.length === 3) {
    const uid = getUserId(req);
    const byId = cards.isAdmin(uid);
    return sendJson(res, 200, { success: true, isAdmin: byId || isAdmin });
  }

    // GET /api/whoami  - 返回/生成 userId(前端首次访问用来拿 UUID)
  if (method === 'GET' && parts[1] === 'whoami' && parts.length === 2) {
    let uid = userId;
    if (!uid) uid = genUserId();
    // 确保用户在 store 里存在
    store.getUser(uid);
    return sendJson(res, 200, { success: true, userId: uid });
  }

  // 没带 userId 的请求(除了 whoami)都拒绝
  if (!userId) return sendJson(res, 401, { success: false, error: '缺少 X-User-Id,请刷新页面' });

  // GET /api/auth/status - 查看当前用户授权状态（不需要卡密）
  if (method === 'GET' && parts[1] === 'auth' && parts[2] === 'status' && parts.length === 3) {
    const auth = cards.getUserAuth(userId);
    return sendJson(res, 200, { success: true, auth: auth });
  }

  // POST /api/auth/activate - 激活卡密（不需要已激活的卡密）
  // 支持卡密恢复:已使用的卡密重新输入后会绑定到当前 userId,并自动迁移原用户的订阅/偏好数据
  if (method === 'POST' && parts[1] === 'auth' && parts[2] === 'activate' && parts.length === 3) {
    return readBody(req).then(function (body) {
      const code = (body.code || '').trim().toUpperCase();
      if (!code) return sendJson(res, 400, { success: false, error: '请输入卡密' });
      const result = cards.activateCard(code, userId);
      if (!result.success) return sendJson(res, 400, result);

      // 卡密重新绑定到新 userId:迁移原用户的订阅和偏好数据
      if (result.rebound && result.oldUserId && result.oldUserId !== userId) {
        const oldUser = store.getUser(result.oldUserId);
        // 1. 直播订阅
        if (oldUser && Array.isArray(oldUser.subs) && oldUser.subs.length > 0) {
          store.setSubs(userId, oldUser.subs);
        }
        // 2. 微博订阅
        if (oldUser && Array.isArray(oldUser.weiboSubs) && oldUser.weiboSubs.length > 0) {
          for (const w of oldUser.weiboSubs) store.addWeiboSub(userId, w);
        }
        // 3. 偏好设置(下播提醒开关等)
        if (oldUser && typeof oldUser.endedAlert === 'boolean') {
          store.setPreferences(userId, { endedAlert: oldUser.endedAlert });
        }
        // 4. 兼容老用户:卡密上没有推送配置但旧用户 store 里有时,把它写到卡密上(之后随卡密走)
        if (result.card && !result.card.pushType && oldUser && oldUser.pushType) {
          cards.setCardPushConfig(code, { pushType: oldUser.pushType, pushKey: oldUser.pushKey || '' });
        }
        // 5. 迁移完成后清空旧账号的订阅与推送配置,防止旧账号残留继续推送(换设备后收到旧渠道推送的根因)
        store.clearUserData(result.oldUserId);
      }

      // 激活正式卡密时:把试用卡密的推送配置自动转移过来
      if (!result.rebound && result.card && result.card.type !== 'trial') {
        const trialInfo = cards.getUserTrialCard(userId);
        if (trialInfo && trialInfo.card.pushType && !result.card.pushType) {
          cards.setCardPushConfig(code, { pushType: trialInfo.card.pushType, pushKey: trialInfo.card.pushKey || '' });
        }
      }

      // 处理邀请码
      const inviteCode = (body.inviteCode || '').trim();
      let inviteeRewardAvailable = false;
      let inviteeInviteId = null;
      if (inviteCode) {
        const inviterId = invite.findInviterByCode(inviteCode);
        if (inviterId && inviterId !== userId) {
          const iv = invite.createInvite(inviterId, userId, code);
          if (iv.success) {
            inviteeRewardAvailable = true;
            inviteeInviteId = iv.invite.id;
          }
        }
      }
      const auth = cards.getUserAuth(userId);
      return sendJson(res, 200, {
        success: true,
        auth: auth,
        rebound: !!result.rebound,
        alreadyBound: !!result.alreadyBound,
        inviteeRewardAvailable: inviteeRewardAvailable,
        inviteeInviteId: inviteeInviteId
      });
    });
  }

  // POST /api/trial/start - 启动免费试用(不需要已激活的卡密)
  if (method === 'POST' && parts[1] === 'trial' && parts[2] === 'start' && parts.length === 3) {
    return readBody(req).then(function (body) {
      const fingerprint = (body && body.fingerprint) || '';
      const result = cards.startTrial(userId, fingerprint);
      if (!result.success) return sendJson(res, 400, result);
      const auth = cards.getUserAuth(userId);
      return sendJson(res, 200, { success: true, auth: auth });
    });
  }

  // POST /api/share/upload - 上传分享截图
  if (method === 'POST' && parts[1] === 'share' && parts[2] === 'upload' && parts.length === 3) {
    return readBody(req).then(function (body) {
      const platform = body.platform || '';
      const account = body.account || '';
      if (!platform || !account) return sendJson(res, 400, { success: false, error: '请选择平台并填写账号' });
      try {
        const review = share.createReview(userId, platform, account);
        return sendJson(res, 200, { success: true, review: review });
      } catch (e) {
        console.error('share upload error:', e.message);
        return sendJson(res, 500, { success: false, error: '图片保存失败,请重试' });
      }
    });
  }

  // GET /api/share/list - 用户的分享审核记录
  if (method === 'GET' && parts[1] === 'share' && parts[2] === 'list' && parts.length === 3) {
    return sendJson(res, 200, { success: true, reviews: share.getUserReviews(userId) });
  }

  // GET /api/invite/info - 用户邀请码和统计
  if (method === 'GET' && parts[1] === 'invite' && parts[2] === 'info' && parts.length === 3) {
    const code = invite.getInviteCode(userId);
    const myInvites = invite.getUserInvites(userId);
    const pendingCount = myInvites.filter(function (i) { return i.rewardStatus === 'pending'; }).length;
    const inviteePending = invite.getInviteePending(userId);
    return sendJson(res, 200, { success: true, inviteCode: code, inviteCount: myInvites.length, pendingCount: pendingCount, invites: myInvites, inviteePending: inviteePending });
  }

  // POST /api/invite/claim - 领取邀请奖励
  if (method === 'POST' && parts[1] === 'invite' && parts[2] === 'claim' && parts.length === 3) {
    return readBody(req).then(function (body) {
      const result = invite.claimReward(body.inviteId, body.rewardType, body.phone || '', body.payMethod || '');
      return sendJson(res, result.success ? 200 : 400, result);
    });
  }

  // POST /api/invite/claim-invitee - 被邀请方领取奖励
  if (method === 'POST' && parts[1] === 'invite' && parts[2] === 'claim-invitee' && parts.length === 3) {
    return readBody(req).then(function (body) {
      const result = invite.claimInviteeReward(body.inviteId, body.rewardType, body.phone || '', body.payMethod || '');
      return sendJson(res, result.success ? 200 : 400, result);
    });
  }

  // 卡密授权检查（除 auth/status、auth/activate、trial/start、share、invite 外，所有请求都需要有效卡密）
  const auth = cards.getUserAuth(userId);
  if (!auth.active) {
    // 试用已到期的用户:允许只读 GET /api/subs 查看保留的订阅列表
    const isReadOnlyGet = method === 'GET' && parts[1] === 'subs' && parts.length === 2;
    if (!(auth.expiredTrial && isReadOnlyGet)) {
      return sendJson(res, 403, {
        success: false,
        error: auth.expiredTrial ? '试用已结束,请激活正式卡密继续使用' : '请先激活卡密',
        needActivate: true,
        expiredTrial: auth.expiredTrial
      });
    }
    // expiredTrial + GET /api/subs:落到下方只读分支
  }

  // GET /api/subs
  if (method === 'GET' && parts[1] === 'subs' && parts.length === 2) {
    const subs = store.getSubs(userId);
    return sendJson(res, 200, { success: true, subs: subs.map(function (s) {
      return { id: s.id, platform: s.platform, roomId: s.roomId, uname: s.uname || '', avatar: s.avatar || '', cover: s.cover || '', liveStatus: s.liveStatus, title: s.title || '', remark: s.remark || '' };
    }) });
  }

  // POST /api/subs/sync
  if (method === 'POST' && parts[1] === 'subs' && parts[2] === 'sync') {
    return readBody(req).then(async function (body) {
      const incoming = Array.isArray(body.subs) ? body.subs : [];
      const existingSubs = store.getSubs(userId);
      // 检查订阅数量上限(微博+直播共用配额)
      const userAuth = cards.getUserAuth(userId);
      if (!userAuth.active) {
        return sendJson(res, 200, { success: false, error: '卡密未激活或已过期,请先激活卡密' });
      }
      const weiboCount = store.getWeiboSubs(userId).length;
      const maxAllowed = Math.max(0, userAuth.maxLiveSubs - weiboCount);
      // 截断超出部分
      const capped = incoming.slice(0, maxAllowed);
      const next = [];
      const seen = {};
      for (const s of capped) {
        if (!s || !s.roomId) continue;
        const pf = s.platform === 'douyin' ? 'douyin' : 'bilibili';
        const key = pf + ':' + String(s.roomId);
        if (seen[key]) continue;
        seen[key] = true;
        const existing = existingSubs.find(function (x) { return x.platform === pf && x.roomId === String(s.roomId); });
        next.push({
          id: s.id || (Date.now().toString() + Math.floor(Math.random() * 1000)),
          platform: pf, roomId: String(s.roomId), remark: (s.remark || '').trim(),
          uname: existing ? existing.uname : '', avatar: existing ? existing.avatar : '',
          cover: existing ? existing.cover : '', liveStatus: existing ? existing.liveStatus : 0,
          title: existing ? existing.title : ''
        });
      }
      store.setSubs(userId, next);
      // 不判断 liveTimer: 只有B站订阅时 liveTimer(抖音线)可能没启动,也要拉起B站线
      if (next.length > 0) startLiveChecker();
      // 注意: 这里绝不能 await checkAllLive() —— 全量检测45+房间要1-2分钟,
      // 会把同步请求拖死、前端同步锁一直占用,导致用户添加/删除操作被吞。
      // 周期检测器每60秒自动跑,新添加的订阅在添加接口里已做过单房间即时检测。
      broadcastToUser(userId, 'live-subs-updated', {});
      const subs = store.getSubs(userId);
      const cappedCount = incoming.length - capped.length;
      return sendJson(res, 200, {
        success: true,
        subs: subs.map(function (s) {
          return { id: s.id, platform: s.platform, roomId: s.roomId, uname: s.uname || '', avatar: s.avatar || '', cover: s.cover || '', liveStatus: s.liveStatus, title: s.title || '', remark: s.remark || '' };
        }),
        capped: cappedCount > 0,
        cappedCount: cappedCount,
        maxLiveSubs: userAuth.maxLiveSubs
      });
    });
  }

  // POST /api/subs  { input }
  if (method === 'POST' && parts[1] === 'subs' && parts.length === 2) {
    return readBody(req).then(async function (body) {
      const parsed = parseLiveInput(body.input || '');
      if (!parsed) return sendJson(res, 200, { success: false, error: '无法识别链接,请输入B站/抖音/快手直播间链接或房间号' });
      if (parsed.needResolve) {
        if (parsed.isProfile) {
          return sendJson(res, 200, { success: false, error: '抖音个人主页查不到开播状态,请改用抖音号或直播间链接(在抖音里点分享-复制链接,整段粘贴也可以)' });
        }
        try {
          parsed.roomId = parsed.platform === 'kuaishou'
            ? await resolveKuaishouRoomId(parsed.url)
            : await resolveDouyinRoomId(parsed.url);
        }
        catch (e) {
          // 抖音号本身就是直播间标识, 网页解析不到时直接用输入的抖音号
          if (parsed.fallbackId) parsed.roomId = parsed.fallbackId;
          else return sendJson(res, 200, { success: false, error: '链接解析失败,请直接输入直播间链接或用户ID' });
        }
      }
      const subs = store.getSubs(userId);
      const existing = subs.find(function (s) { return s.platform === parsed.platform && s.roomId === parsed.roomId; });
      if (existing) return sendJson(res, 200, { success: false, error: '该直播间已添加过啦' });
      // 检查订阅数量上限(微博和直播共用配额)
      const userAuth = cards.getUserAuth(userId);
      if (!userAuth.active) {
        return sendJson(res, 200, { success: false, error: '卡密未激活或已过期,请先激活卡密再添加订阅' });
      }
      const totalSubs = subs.length + store.getWeiboSubs(userId).length;
      if (totalSubs >= userAuth.maxLiveSubs) {
        return sendJson(res, 200, { success: false, error: '订阅数量已达上限(' + userAuth.maxLiveSubs + '个),请升级卡密或删除已有订阅。购买/升级卡密可闲鱼搜索观铃VV或搜索小红书号guanlingV' });
      }
      const sub = { id: Date.now().toString() + Math.floor(Math.random() * 1000), platform: parsed.platform, roomId: parsed.roomId, uname: '', avatar: '', cover: '', liveStatus: 0, title: '', remark: '' };
      // 检查一次状态；抖音风控暂停期间新增订阅也不请求，等下一轮自动检测
      const info = (sub.platform === 'douyin' && douyinPausedRemainingMs() > 0)
        ? null
        : await checkOneRoom(sub.platform, sub.roomId);
      if (info) {
        sub.liveStatus = info.liveStatus; sub.title = info.title || '';
        sub.uname = info.uname || ''; sub.avatar = info.avatar || ''; sub.cover = info.cover || '';
      }
      store.addSub(userId, sub);
      if (store.getSubs(userId).length === 1) startLiveChecker();
      broadcastToUser(userId, 'live-subs-updated', {});
      return sendJson(res, 200, { success: true, sub: sub });
    });
  }

  // DELETE /api/subs/:id
  if (method === 'DELETE' && parts[1] === 'subs' && parts.length === 3) {
    store.removeSub(userId, parts[2]);
    broadcastToUser(userId, 'live-subs-updated', {});
    return sendJson(res, 200, { success: true });
  }

  // PATCH /api/subs/:id/remark
  if (method === 'PATCH' && parts[1] === 'subs' && parts.length === 4 && parts[3] === 'remark') {
    return readBody(req).then(function (body) {
      const ok = store.updateSub(userId, parts[2], { remark: (body.remark || '').trim() });
      if (ok) { broadcastToUser(userId, 'live-subs-updated', {}); return sendJson(res, 200, { success: true }); }
      return sendJson(res, 200, { success: false });
    });
  }

  // POST /api/check - 触发一次全量检查(带进度, 前端轮询 /api/check/status)
  if (method === 'POST' && parts[1] === 'check') {
    if (checkProgress.running) {
      return sendJson(res, 200, { success: true, alreadyRunning: true });
    }
    const allSubs = store.getAllSubsGroupedByRoom();
    const total = allSubs.filter(function (r) {
      return r.platform === 'douyin' || r.platform === 'bilibili' || r.platform === 'kuaishou';
    }).length;
    checkProgress.running = true;
    checkProgress.total = total || 1;
    checkProgress.done = 0;
    Promise.all([
      waitIdle('douyin', 120000),
      waitIdle('bilibili', 120000),
      waitIdle('kuaishou', 120000)
    ]).then(function () {
      return checkAllLive(function () { checkProgress.done++; });
    }).then(function () {
      checkProgress.done = checkProgress.total;
      checkProgress.running = false;
    }).catch(function () { checkProgress.running = false; });
    return sendJson(res, 200, { success: true });
  }

  // GET /api/check/status - 查询检查进度
  if (method === 'GET' && parts[1] === 'check' && parts[2] === 'status') {
    return sendJson(res, 200, checkProgress);
  }

  // GET /api/events (SSE)
  if (method === 'GET' && parts[1] === 'events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache', 'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'X-User-Id'
    });
    res.write(': connected\n\n');
    const client = { res: res, userId: userId };
    sseClients.push(client);
    req.on('close', function () {
      const i = sseClients.indexOf(client);
      if (i >= 0) sseClients.splice(i, 1);
    });
    return;
  }

  // ===== 推送配置接口 =====
  // GET /api/push-config (卡密优先,回退 store)
  if (method === 'GET' && parts[1] === 'push-config' && parts.length === 2) {
    const cfg = getEffectivePushConfig(userId);
    return sendJson(res, 200, { success: true, config: { pushType: cfg.pushType, pushKey: cfg.pushKey } });
  }
  // POST /api/push-config (同时写卡密和 store)
  if (method === 'POST' && parts[1] === 'push-config' && parts.length === 2) {
    return readBody(req).then(function (body) {
      const cfg = { pushType: (body.pushType || '').trim(), pushKey: (body.pushKey || '').trim() };
      if (cfg.pushType && !['serverchan', 'pushplus', 'bark', 'qqemail'].includes(cfg.pushType)) {
        return sendJson(res, 200, { success: false, message: '推送方式不支持' });
      }
      setEffectivePushConfig(userId, cfg);
      return sendJson(res, 200, { success: true });
    });
  }
  // POST /api/push-config/test
  if (method === 'POST' && parts[1] === 'push-config' && parts[2] === 'test') {
    return readBody(req).then(function (body) {
      const cfg = { pushType: (body.pushType || '').trim(), pushKey: (body.pushKey || '').trim() };
      push.testPush(cfg.pushType, cfg.pushKey, function (ok, msg) {
        return sendJson(res, 200, { success: ok, message: msg });
      });
    });
  }

  // ===== 用户偏好接口(下播提醒等) =====
  // GET /api/preferences
  if (method === 'GET' && parts[1] === 'preferences' && parts.length === 2) {
    const prefs = store.getPreferences(userId);
    return sendJson(res, 200, { success: true, preferences: prefs });
  }
  // POST /api/preferences
  if (method === 'POST' && parts[1] === 'preferences' && parts.length === 2) {
    return readBody(req).then(function (body) {
      const prefs = {};
      if (typeof body.endedAlert === 'boolean') prefs.endedAlert = body.endedAlert;
      store.setPreferences(userId, prefs);
      return sendJson(res, 200, { success: true, preferences: store.getPreferences(userId) });
    });
  }

  // ===== 微博订阅接口 =====
  // GET /api/weibo-subs
  if (method === 'GET' && parts[1] === 'weibo-subs' && parts.length === 2) {
    const wsubs = store.getWeiboSubs(userId);
    return sendJson(res, 200, { success: true, subs: wsubs.map(function (s) {
      return { id: s.id, uid: s.uid, uname: s.uname || '', lastMid: s.lastMid || '', lastTitle: s.lastTitle || '' };
    }) });
  }
  // POST /api/weibo-subs { input }
  if (method === 'POST' && parts[1] === 'weibo-subs' && parts.length === 2) {
    return readBody(req).then(async function (body) {
      const parsed = weibo.parseWeiboInput(body.input || '');
      if (!parsed) return sendJson(res, 200, { success: false, error: '无法识别微博链接,请输入微博主页链接或纯数字 UID' });
      const wsubs = store.getWeiboSubs(userId);
      const existing = wsubs.find(function (s) { return String(s.uid) === String(parsed.uid); });
      if (existing) return sendJson(res, 200, { success: false, error: '该博主已订阅过了' });
      // 检查订阅数量上限(微博和直播共用配额)
      const userAuth = cards.getUserAuth(userId);
      if (!userAuth.active) {
        return sendJson(res, 200, { success: false, error: '卡密未激活或已过期,请先激活卡密再添加订阅' });
      }
      const totalSubs = wsubs.length + store.getSubs(userId).length;
      if (totalSubs >= userAuth.maxLiveSubs) {
        return sendJson(res, 200, { success: false, error: '订阅数量已达上限(' + userAuth.maxLiveSubs + '个),请升级卡密或删除已有订阅。购买/升级卡密可闲鱼搜索观铃VV或搜索小红书号guanlingV' });
      }
      const sub = { id: Date.now().toString() + Math.floor(Math.random() * 1000), uid: parsed.uid, uname: '', lastMid: '', lastTitle: '' };
      // 拉一次拿博主名 + 初始化 lastMid
      try {
        const posts = await weibo.fetchWeiboPosts(parsed.uid);
        if (posts && posts.length > 0) {
          sub.uname = posts[0].author || '';
          sub.lastMid = posts[0].mid;
          sub.lastTitle = posts[0].title || '';
        }
      } catch (e) {}
      store.addWeiboSub(userId, sub);
      if (store.getWeiboSubs(userId).length === 1 && !weiboTimer) startWeiboChecker();
      broadcastToUser(userId, 'weibo-subs-updated', {});
      return sendJson(res, 200, { success: true, sub: sub });
    });
  }
  // DELETE /api/weibo-subs/:id
  if (method === 'DELETE' && parts[1] === 'weibo-subs' && parts.length === 3) {
    store.removeWeiboSub(userId, parts[2]);
    broadcastToUser(userId, 'weibo-subs-updated', {});
    return sendJson(res, 200, { success: true });
  }
  // POST /api/weibo-check
  if (method === 'POST' && parts[1] === 'weibo-check' && parts.length === 2) {
    checkAllWeibo();
    return sendJson(res, 200, { success: true });
  }

  return sendJson(res, 404, { success: false, error: 'not found' });
}

function handleStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  if (filePath.startsWith('/uploads/')) {
    const uploadFull = path.join(__dirname, filePath);
    fs.readFile(uploadFull, function (err, data) {
      if (err) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
    return;
  }
  const full = path.join(PUBLIC_DIR, filePath);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(full, function (err, data) {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    const ext = path.extname(full).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function handleRequest(req, res) {
  // CORS 预检
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-User-Id'
    });
    return res.end();
  }
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;
  if (pathname.startsWith('/api/')) return handleApi(req, res, pathname);
  return handleStatic(req, res, pathname);
}

// ============================================================
// 启动
// ============================================================
function startLiveChecker() {
  // 抖音线: 慢但必须限速防风控
  if (!liveTimer) {
    store.load();
    const rooms = store.getAllSubsGroupedByRoom();
    if (rooms.some(function (r) { return r.platform === 'douyin'; })) {
      setTimeout(function () { checkRooms('douyin'); }, 3000);
    }
    liveTimer = setInterval(function () {
      const r2 = store.getAllSubsGroupedByRoom();
      if (r2.some(function (r) { return r.platform === 'douyin'; })) checkRooms('douyin');
    }, POLL_INTERVAL);
  }
  // B站线: 独立高频轮询, 不再排在抖音房间后面等
  if (!biliTimer) {
    const roomsB = store.getAllSubsGroupedByRoom();
    if (roomsB.some(function (r) { return r.platform === 'bilibili'; })) {
      setTimeout(function () { checkRooms('bilibili'); }, 1500);
    }
    biliTimer = setInterval(function () {
      const r2 = store.getAllSubsGroupedByRoom();
      if (r2.some(function (r) { return r.platform === 'bilibili'; })) checkRooms('bilibili');
    }, BILI_POLL_INTERVAL);
  }
  // 快手线: 独立轮询, 页面服务端渲染检测快
  if (!kuaishouTimer) {
    const roomsK = store.getAllSubsGroupedByRoom();
    if (roomsK.some(function (r) { return r.platform === 'kuaishou'; })) {
      setTimeout(function () { checkRooms('kuaishou'); }, 2000);
    }
    kuaishouTimer = setInterval(function () {
      const r2 = store.getAllSubsGroupedByRoom();
      if (r2.some(function (r) { return r.platform === 'kuaishou'; })) checkRooms('kuaishou');
    }, KUAISHOU_POLL_INTERVAL);
  }
}
function stopLiveChecker() {
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  if (biliTimer) { clearInterval(biliTimer); biliTimer = null; }
  if (kuaishouTimer) { clearInterval(kuaishouTimer); kuaishouTimer = null; }
}

function startWeiboChecker() {
  if (weiboTimer) return;
  const groups = store.getAllWeiboSubsGroupedByUid();
  if (groups.length > 0) setTimeout(checkAllWeibo, 5000);
  weiboTimer = setInterval(function () {
    const g2 = store.getAllWeiboSubsGroupedByUid();
    if (g2.length > 0) checkAllWeibo();
  }, WEIBO_POLL_INTERVAL);
}
function stopWeiboChecker() { if (weiboTimer) { clearInterval(weiboTimer); weiboTimer = null; } }

store.load();
cards.load();
share.load();
invite.load();
const server = http.createServer(handleRequest);
server.listen(PORT, '0.0.0.0', function () {
  console.log('📡 直播订阅服务(多用户版)已启动');
  console.log('   端口: ' + PORT);
  const rooms = store.getAllSubsGroupedByRoom();
  console.log('   直播订阅房间数(去重): ' + rooms.length);
  const wgroups = store.getAllWeiboSubsGroupedByUid();
  console.log('   微博订阅博主数(去重): ' + wgroups.length);
  startLiveChecker();
  startWeiboChecker();
});

process.on('SIGINT', function () { stopLiveChecker(); stopWeiboChecker(); process.exit(0); });
process.on('SIGTERM', function () { stopLiveChecker(); stopWeiboChecker(); process.exit(0); });
