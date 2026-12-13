/**
 * LX Music 音源脚本宿主环境
 * 在 vm 沙箱中运行用户添加的 .js 音源脚本，模拟 globalThis.lx 提供的接口：
 *   - EVENT_NAMES / on / send / request / env / utils.buffer
 * 脚本通过 on('request', handler) 注册请求处理器，返回 musicUrl / lyric / pic。
 */

const vm = require('vm');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const EVENT_NAMES = {
  inited: 'inited',
  request: 'request',
  updateAlert: 'updateAlert',
  updateAlert2: 'updateAlert2',
  openDevTools: 'openDevTools'
};

// Node http 请求 -> LX Music 的 request(url, options, callback) 风格
function nodeRequest(url, options = {}, callback) {
  try {
    const mod = String(url).startsWith('https') ? https : http;
    const method = (options.method || 'GET').toUpperCase();
    const headers = Object.assign({}, options.headers || {});
    let body = null;
    if (options.body != null) {
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
    }
    const req = mod.request(url, {
      method,
      headers,
      timeout: options.timeout || 10000,
      rejectUnauthorized: false
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => {
        let parsed = data;
        const type = String(res.headers['content-type'] || '');
        if (type.includes('application/json') || type.includes('text/json')) {
          try { parsed = JSON.parse(data); } catch (_) {}
        }
        callback(null, { statusCode: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', e => callback(e, null));
    req.setTimeout(options.timeout || 10000, () => { req.destroy(); callback(new Error('请求超时'), null); });
    if (body) req.write(body);
    req.end();
  } catch (e) {
    callback(e, null);
  }
}

/**
 * 加载脚本，返回一个可调用的宿主对象
 * @param {string} code 脚本文本
 * @returns {{ sources: object, request: function, meta: object }}
 */
function loadScript(code) {
  const handlers = {};
  const info = { sources: {}, meta: {} };

  const lx = {
    EVENT_NAMES,
    on(name, fn) { handlers[name] = fn; },
    send(name, data) {
      if (name === EVENT_NAMES.inited) {
        info.sources = (data && data.sources) || {};
        info.status = data && data.status;
      }
      // updateAlert 等忽略
    },
    request: nodeRequest,
    env: { os: 'windows', arch: 'x64', version: '1.0.0' },
    utils: {
      buffer: {
        from: (s, enc) => Buffer.from(s, enc),
        bufToString: (buf, enc) => Buffer.from(buf).toString(enc)
      },
      md5: s => crypto.createHash('md5').update(String(s)).digest('hex'),
      hex: s => crypto.createHash('sha1').update(String(s)).digest('hex')
    }
  };

  // 提取脚注元数据（@name/@version 等）
  const header = code.slice(0, 800);
  ['name', 'version', 'author', 'description'].forEach(k => {
    const m = header.match(new RegExp('@' + k + '\\s+(.+)'));
    if (m) info.meta[k] = m[1].trim();
  });

  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Buffer, URL, URLSearchParams, Date, Math, JSON, Promise,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    parseInt, parseFloat, isNaN, String, Number, Boolean, Array, Object,
    TextEncoder, TextDecoder, Int8Array, Uint8Array,
    fetch, AbortController,
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    escape, unescape,
    lx
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(code, sandbox, { timeout: 15000 });

  // 脚本是异步初始化（inited 在 setTimeout/async 里发送），等待一小段时间
  const handler = handlers[EVENT_NAMES.request];
  if (!handler) throw new Error('脚本未注册 request 处理器');

  return {
    sources: info.sources,
    meta: info.meta,
    async call(action, source, payload) {
      return handler({ action, source, info: payload });
    }
  };
}

module.exports = { loadScript };
