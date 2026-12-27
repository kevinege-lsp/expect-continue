#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { analyze } from './analyze.mjs';

const USAGE = `Usage: node client/probe.mjs [options] <url> [<url>...]

Give several URLs to see where behaviour changes, e.g. local Spin, the fwf.app
hostname, then an Akamai property in front of it.

  --http2         Also probe https targets over HTTP/2
  --hold <ms>     How long the app waits before reading the body (default 2000, max 8000)
  --grace <ms>    Extra time to wait for a 100 after the hold (default 6000)
  --size <bytes>  Body size (default 1024)
  --json          Print full results as JSON

Exit: 0 pass or warnings only, 1 Expect handling is broken, 2 inconclusive or bad usage`;

const usage = (msg) => { console.error(`${msg}\n\n${USAGE}`); process.exit(2); };
let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      http2: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      hold: { type: 'string', default: '2000' }, grace: { type: 'string', default: '6000' },
      size: { type: 'string', default: '1024' },
    },
  });
} catch (e) { usage(e.message); }
const { values: o, positionals: targets } = args;
if (o.help) { console.log(USAGE); process.exit(0); }
const int = (name, min, max) => {
  const n = Number(o[name]);
  if (!Number.isInteger(n) || n < min || n > max) usage(`--${name} must be ${min}-${max}`);
  return n;
};
const opts = { holdMs: int('hold', 500, 8000), graceMs: int('grace', 500, 30000), bodySize: int('size', 1, 10 * 1024 * 1024) };
if (!targets.length) usage('No target URL given');
for (const t of targets) if (!/^https?:$/.test(URL.parse(t)?.protocol ?? '')) usage(`Not an http(s) URL: ${t}`);

const MARK = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', unknown: '????' };
const results = [];
for (const target of targets) {
  const protocols = ['h1', ...(o.http2 && target.startsWith('https:') ? ['h2'] : [])];
  for (const protocol of protocols) {
    const r = await analyze(target, { ...opts, protocol });
    results.push(r);
    if (o.json) continue;
    console.log(`\n${target} (${protocol === 'h1' ? 'HTTP/1.1' : 'HTTP/2'}): ${r.verdict.toUpperCase()}`);
    for (const f of r.findings) console.log(`  ${MARK[f.level]}  ${f.check.padEnd(20)} ${f.message}`);
    const refs = Object.values(r.probes).filter((p) => p.headers?.['akamai-grn']);
    for (const p of refs) console.log(`        ${p.name.padEnd(20)} Akamai-GRN ${p.headers['akamai-grn']}`);
  }
}
if (o.json) console.log(JSON.stringify(results, null, 2));
const any = (v) => results.some((r) => r.verdict === v);
process.exitCode = any('fail') ? 1 : any('inconclusive') ? 2 : 0;
