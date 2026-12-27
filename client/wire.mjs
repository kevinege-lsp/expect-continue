// Sends one request, withholding the body until the server says 100 Continue,
// answers with a final status, or `waitMs` passes (RFC 9110 lets clients stop waiting).
//
// HTTP/1.1 uses a raw socket so nothing is normalised or hidden on our side.
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';

const now = () => performance.now();

/** Incremental HTTP/1.1 response parser. Calls onInterim(status) and onFinal(status, headers). */
export class ResponseParser {
  constructor({ onInterim, onFinal }) {
    Object.assign(this, { onInterim, onFinal, buf: Buffer.alloc(0), final: null, ended: false });
  }
  push(data) {
    this.buf = Buffer.concat([this.buf, data]);
    while (!this.final) {
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const [statusLine, ...lines] = this.buf.subarray(0, end).toString('latin1').split('\r\n');
      this.buf = this.buf.subarray(end + 4);
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine);
      if (!m) throw new Error(`Not an HTTP/1.x response: ${statusLine.slice(0, 80)}`);
      const status = Number(m[1]);
      if (status < 200) { this.onInterim(status); continue; }
      const headers = {};
      for (const l of lines) {
        const i = l.indexOf(':');
        const k = l.slice(0, i).toLowerCase(), v = l.slice(i + 1).trim();
        headers[k] = k in headers ? `${headers[k]}, ${v}` : v;
      }
      this.final = { status, headers };
      this.onFinal(status, headers);
    }
  }
  /** Returns the complete body, or null if more data is needed. */
  body() {
    if (!this.final) return null;
    const { status, headers } = this.final;
    if (status === 204 || status === 304) return Buffer.alloc(0);
    if (/chunked/i.test(headers['transfer-encoding'] ?? '')) {
      const out = [];
      for (let at = 0; ;) {
        const eol = this.buf.indexOf('\r\n', at);
        if (eol < 0) return null;
        const size = parseInt(this.buf.subarray(at, eol).toString('latin1'), 16);
        if (Number.isNaN(size)) throw new Error('Malformed chunked response');
        if (size === 0) return Buffer.concat(out);
        if (this.buf.length < eol + 2 + size + 2) return null;
        out.push(this.buf.subarray(eol + 2, eol + 2 + size));
        at = eol + 2 + size + 2;
      }
    }
    if ('content-length' in headers) {
      const n = Number(headers['content-length']);
      return this.buf.length >= n ? this.buf.subarray(0, n) : null;
    }
    return this.ended ? this.buf : null;
  }
}

export function send(target, opts) {
  return opts.protocol === 'h2' ? sendH2(target, opts) : sendH1(target, opts);
}

/** Shared bookkeeping: when to release the body, timeouts, and the result shape. */
function exchange({ body, expect, waitMs, timeoutMs }, start) {
  const r = { interim: [], status: null, headers: {}, finalMs: null, bodySentMs: null, bodyTrigger: null, body: '' };
  let t0, waitTimer, transport;
  const { promise, resolve, reject } = Promise.withResolvers();
  const finish = (err) => {
    clearTimeout(waitTimer); clearTimeout(deadline);
    transport?.close();
    err ? reject(err) : resolve(r);
  };
  const deadline = setTimeout(() => finish(new Error(
    `No complete response within ${timeoutMs} ms`)), timeoutMs);
  const ms = () => Math.round(now() - t0);
  const release = (trigger) => {
    if (r.bodySentMs !== null || r.status !== null) return;
    clearTimeout(waitTimer);
    r.bodySentMs = ms(); r.bodyTrigger = trigger;
    transport.sendBody(body);
  };
  transport = start({
    headersSent() {
      t0 = now();
      if (expect) waitTimer = setTimeout(() => release('timeout'), waitMs);
      else release('no-expect');
    },
    interim(status) {
      r.interim.push({ status, ms: ms() });
      if (status === 100) release('100');
    },
    final(status, headers) {
      clearTimeout(waitTimer);
      Object.assign(r, { status, headers, finalMs: ms() });
    },
    done(buf) { r.body = buf.toString('utf8'); finish(); },
    fail: finish,
  });
  return promise;
}

function requestHeaders({ headers, expect, body }) {
  return {
    'user-agent': 'expect-continue-probe/1.0',
    accept: 'application/json',
    'content-type': 'application/octet-stream',
    'content-length': String(body.length),
    ...headers,
    // Never put "100-continue" in the control header: the Akamai edge answers 400 when
    // that value appears in any other header alongside Expect.
    ...(expect ? { expect, 'x-probe-expect': 'sent' } : {}),
  };
}

function sendH1(target, opts) {
  const url = new URL(opts.path, target);
  const secure = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (secure ? 443 : 80);
  return exchange(opts, (on) => {
    const parser = new ResponseParser({ onInterim: on.interim, onFinal: on.final });
    const socket = secure
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'] })
      : net.connect({ host, port });
    socket.setNoDelay(true);
    let complete = false;
    const check = () => {
      const b = complete ? null : parser.body();
      if (b) { complete = true; on.done(b); }
    };
    socket.on(secure ? 'secureConnect' : 'connect', () => {
      const h = { host: url.host, connection: 'close', ...requestHeaders(opts) };
      const head = Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      on.headersSent(socket.write(`POST ${url.pathname}${url.search} HTTP/1.1\r\n${head}\r\n`));
    });
    socket.on('data', (d) => {
      try { parser.push(d); check(); } catch (e) { on.fail(e); }
    });
    socket.on('end', () => {
      parser.ended = true;
      check();
      if (!complete) on.fail(new Error('Connection closed before a complete response'));
    });
    socket.on('error', (e) => { if (!complete) on.fail(e); });
    return { sendBody: (b) => socket.write(b), close: () => socket.destroy() };
  });
}

function sendH2(target, opts) {
  const url = new URL(opts.path, target);
  return exchange(opts, (on) => {
    const session = http2.connect(url.origin);
    let stream;
    session.on('error', on.fail);
    session.on('connect', () => {
      stream = session.request(
        { ':method': 'POST', ':path': url.pathname + url.search, ...requestHeaders(opts) },
        { endStream: false });
      on.headersSent();
      const chunks = [];
      // Node reports 100 only through 'continue' and other 1xx only through 'headers'.
      stream.on('continue', () => on.interim(100));
      stream.on('headers', (h) => on.interim(h[':status']));
      stream.on('response', (h) => on.final(h[':status'], { ...h }));
      stream.on('data', (d) => chunks.push(d));
      stream.on('end', () => on.done(Buffer.concat(chunks)));
      stream.on('error', on.fail);
    });
    return { sendBody: (b) => stream.end(b), close: () => session.destroy() };
  });
}
