// Proves the client recognises each failure, using a fake server that misbehaves on demand.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { analyze } from './analyze.mjs';

const HOLD = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeServer(mode) {
  return new Promise((resolve) => {
    const server = net.createServer((s) => {
      let runAt = 0;
      let buf = '', wake = () => {}, started = false;
      s.on('error', () => {});
      const until = async (cond) => { while (!cond()) await new Promise((r) => { wake = r; }); };
      s.on('data', async (d) => {
        buf += d.toString('latin1'); wake();
        const end = buf.indexOf('\r\n\r\n');
        if (started || end < 0) return;
        started = true;
        const [line, ...rest] = buf.slice(0, end).split('\r\n');
        const h = Object.fromEntries(rest.map((l) => l.split(': ')));
        const size = Number(h['content-length']);
        const bodyIn = () => buf.length - end - 4 >= size;
        const reply = (status, extra) => {
          const b = JSON.stringify({
            app: 'expect-continue', probe_id: h['x-probe-id'],
            expect: h.expect && mode !== 'strip' ? [h.expect] : [],
            control: h['x-probe-expect'] ? [h['x-probe-expect']] : [], ...extra,
          });
          s.end(`HTTP/1.1 ${status} X\r\ncontent-length: ${b.length}\r\n\r\n${b}`);
        };
        const cont = () => s.write('HTTP/1.1 100 Continue\r\n\r\n');
        if (mode === 'broken' && h.expect) return s.end('HTTP/1.1 503 X\r\ncontent-length: 0\r\n\r\n');
        if (mode === 'edge100' && h.expect) cont();
        if (mode === 'buffer') await until(bodyIn);
        if (line.includes('/reject')) return reply(417, { body: { read: false } });
        if (mode === 'retry' && h.expect) await sleep(1600); // first attempt dies, second answers
        runAt = performance.now();
        await sleep(Number(/hold_ms=(\d+)/.exec(line)[1]));
        if (mode === 'ok' && h.expect) cont();
        await until(bodyIn);
        reply(200, { body: { bytes: size, read_finished_ms: Math.round(performance.now() - runAt) } });
      });
    }).listen(0, '127.0.0.1', () => resolve(server));
  });
}

const cases = {
  ok: ['pass', { header: 'pass', handshake: 'pass', reject: 'pass' }],
  strip: ['fail', { header: 'fail', handshake: 'fail' }, /STRIPPED/],
  edge100: ['warn', { header: 'pass', handshake: 'warn', reject: 'warn' }, /INTERMEDIARY/],
  swallow: ['fail', { header: 'pass', handshake: 'fail', reject: 'pass' }, /swallowed/],
  buffer: ['fail', { header: 'pass', handshake: 'fail', reject: 'fail' }, /buffered or retried/],
  retry: ['fail', { header: 'pass', handshake: 'fail', 'no-wait upload': 'fail', reject: 'pass' }, /probably RETRIED/],
  broken: ['fail', { control: 'pass', header: 'fail', reject: 'fail' }, /503/],
};
describe('fake server', { concurrency: true }, () => {
for (const [mode, [verdict, levels, text]] of Object.entries(cases)) {
  test(`detects: ${mode}`, async (t) => {
    const server = await fakeServer(mode);
    t.after(() => server.close());
    const r = await analyze(`http://127.0.0.1:${server.address().port}`, { holdMs: HOLD, graceMs: mode === 'retry' ? 1500 : 500 });
    const dump = JSON.stringify(r.findings, null, 1);
    assert.equal(r.verdict, verdict, dump);
    for (const [check, level] of Object.entries(levels))
      assert.equal(r.findings.find((f) => f.check === check)?.level, level, `${check}: ${dump}`);
    if (text) assert.match(dump, text);
  });
}
});

test('unreachable target is inconclusive, not a failure', async () => {
  const r = await analyze('http://127.0.0.1:1', { holdMs: HOLD, graceMs: 500 });
  assert.equal(r.verdict, 'inconclusive');
});
