/**
 * NAI Bridge — SillyTavern 服务端插件
 *
 * 作用:把 /api/plugins/nai-bridge/<上游完整 URL> 原样转发到上游,再把响应带回来。
 * 浏览器请求的是 ST 自己的地址(同源),于是没有 CORS 这回事 —— 第三方 NAI 站
 * (如 api.rinko.ai)只在普通响应上给 Access-Control-Allow-Origin,OPTIONS 预检却不给,
 * 浏览器直连必被拦;经这条同源通道就能通。
 *
 * 用法(柏宝绘的 NAI 接入点地址):
 *   http://localhost:8000/api/plugins/nai-bridge/https://api.rinko.ai/v1/nai/generate-image
 * 测连接、vibe 编码、订阅/模型探测都会自动沿用同一前缀(见扩展的 naiEndpoint)。
 *
 * 安全:转发目标受同目录 allowed-hosts.json 限制。ST 的 listen: true 会把端口暴露到
 * 局域网,不限制就等于开了一个开放代理。
 *
 * 注:入口用 .cjs 而不是 .js —— 本机 Windows 安装的 plugins/package.json 声明了 commonjs,
 * 但 Docker 镜像(如 SillyTavern 官方镜像)/home/node/app 根 package.json 是 "type": "module",
 * 同名的 index.js 会被当 ESM 解析,require 直接报 not defined。.cjs 两边都按 CommonJS 处理。
 */
const fs = require('node:fs');
const path = require('node:path');

const info = {
  id: 'nai-bridge',
  name: 'NAI Bridge',
  description: '同源转发到指定的 NAI 站,绕开第三方站的 CORS 限制',
};

const MOUNT = '/api/plugins/nai-bridge/';
const ALLOW_FILE = path.join(__dirname, 'allowed-hosts.json');

/** null = 没读到白名单,按「放行全部」处理(仅供调试,正式使用务必配好)。 */
let allowedHosts = null;

function loadAllowedHosts() {
  try {
    const raw = JSON.parse(fs.readFileSync(ALLOW_FILE, 'utf8'));
    const hosts = Array.isArray(raw && raw.hosts) ? raw.hosts.filter(h => typeof h === 'string' && h.trim()) : [];
    allowedHosts = new Set(hosts.map(h => h.trim().toLowerCase()));
    console.log(`[nai-bridge] 白名单:${[...allowedHosts].join(', ') || '(空,全部拒绝)'}`);
  } catch (error) {
    console.warn('[nai-bridge] 读不到 allowed-hosts.json,本次放行全部目标:', error.message);
    allowedHosts = null;
  }
}

/** 从原始 URL 里取挂载点之后的那段(就是上游地址,可能含 query)。 */
function targetOf(req) {
  const raw = req.originalUrl || req.url || '';
  const index = raw.indexOf(MOUNT);
  return index >= 0 ? raw.slice(index + MOUNT.length) : '';
}

/**
 * 解析目标,两种写法都认:
 *   https://api.rinko.ai/v1/nai/generate-image   (带双斜杠)
 *   https/api.rinko.ai/v1/nai/generate-image     (无双斜杠,给会合并斜杠的反向代理用)
 */
function resolveTarget(target) {
  if (/^https?:\/\//i.test(target)) {
    try {
      return new URL(target);
    } catch {
      return null;
    }
  }
  const slashed = target.match(/^(https?)\/([^/?#]+)(\/.*)?$/);
  if (!slashed) return null;
  try {
    return new URL(`${slashed[1]}://${slashed[2]}${slashed[3] || ''}`);
  } catch {
    return null;
  }
}

/**
 * 取请求体。
 *
 * ST 在加载插件之前就挂了 body-parser(server-main.js: `app.use(bodyParser.json())`),
 * JSON 请求到这里时流已被读空、内容留在 req.body 里。此时再 `for await (req)` 只会拿到
 * 空 body,转发出去上游就报 `invalid JSON request body`(实测症状:测试连接绿、一生图就 400)。
 * 所以先看已解析的 req.body,不是对象时才退回读原始流(表单/二进制等它不接管的类型)。
 */
async function readBody(req, parsed) {
  if (Buffer.isBuffer(parsed)) return parsed.length ? parsed : undefined;
  if (typeof parsed === 'string') return parsed ? Buffer.from(parsed) : undefined;
  if (parsed && typeof parsed === 'object') {
    const contentType = String(req.headers['content-type'] || '');
    if (contentType.includes('application/x-www-form-urlencoded')) {
      return Buffer.from(new URLSearchParams(parsed).toString());
    }
    return Buffer.from(JSON.stringify(parsed));
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

async function init(router) {
  loadAllowedHosts();

  // use 而不是 all('/*'):Express 4/5 通吃
  router.use(async (req, res) => {
    const target = targetOf(req);
    const url = resolveTarget(target);
    if (!url) {
      res.status(400).json({
        error: { message: '用法:/api/plugins/nai-bridge/https/api.目标站/路径 或 …/https://api.目标站/路径' },
      });
      return;
    }

    if (allowedHosts && !allowedHosts.has(url.host.toLowerCase())) {
      res.status(403).json({
        error: { message: `host 不在白名单:${url.host}(改 plugins/nai-bridge/allowed-hosts.json 后重启 ST)` },
      });
      return;
    }

    // 只带业务头:Host 要按目标站重写;cookie/referer 不该泄漏给第三方;
    // accept-encoding 交给 fetch 协商,否则拿到的可能是压缩体却仍带着 content-encoding
    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers['content-length'];
    delete headers['accept-encoding'];
    delete headers.cookie;
    delete headers.referer;
    // ST 开着 basicAuthMode 时,浏览器会在这个请求上带 Authorization: Basic(那是 ST 自己的凭据)。
    // 它绝不能转发给第三方站;NAI 的 Key 由扩展放在 X-NAI-Key 里,这里换回标准写法。
    delete headers.authorization;
    const naiKey = headers['x-nai-key'];
    delete headers['x-nai-key'];
    if (naiKey) headers.authorization = `Bearer ${naiKey}`;

    // GET/HEAD 不能带 body:body-parser 对它们也会塞一个空对象,照转 fetch 会直接抛错
    const canHaveBody = req.method !== 'GET' && req.method !== 'HEAD';
    const body = canHaveBody ? await readBody(req, req.body) : undefined;
    const controller = new AbortController();
    req.on('close', () => controller.abort());

    try {
      const upstream = await fetch(url, {
        method: req.method,
        headers,
        body,
        signal: controller.signal,
        redirect: 'follow',
      });
      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
        'content-length': buffer.length,
        'cache-control': 'no-store',
      });
      res.end(buffer);
    } catch (error) {
      if (controller.signal.aborted) return; // 客户端断开,别往已关闭的响应里写
      console.error('[nai-bridge] 转发失败:', error);
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `转发失败:${(error && error.message) || error}` } }));
    }
  });
}

async function exit() {}

module.exports = { info, init, exit };
