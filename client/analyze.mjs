import { randomUUID } from 'node:crypto';
import { send } from './wire.mjs';

const TOKEN = '100-continue';

/** Runs every probe against one target and returns raw results plus findings. */
export async function analyze(target, { protocol = 'h1', holdMs = 2000, graceMs = 6000, bodySize = 1024 } = {}) {
  const body = Buffer.alloc(bodySize, 'x');
  const waitMs = holdMs + graceMs;
  const run = async (name, path, expect, wait = waitMs) => {
    const id = randomUUID();
    try {
      const res = await send(target, {
        protocol, path, expect, body, waitMs: wait, timeoutMs: waitMs + holdMs + 10_000,
        headers: { 'x-probe-id': id },
      });
      let app = null;
      try { app = JSON.parse(res.body); } catch { /* not from our app */ }
      const ours = app?.app === 'expect-continue' && app.probe_id === id;
      return { name, id, sent: expect ?? null, ...res, app: ours ? app : null };
    } catch (e) {
      return { name, id, sent: expect ?? null, error: e.message || e.code || String(e) };
    }
  };
  const control = await run('control', '/probe?hold_ms=0'); // first, to absorb any cold start
  const [accept, mixedCase, immediate, reject] = await Promise.all([
    run('accept', `/probe?hold_ms=${holdMs}`, TOKEN),
    run('mixedCase', '/probe?hold_ms=0', '100-Continue', 0),
    run('immediate', '/probe?hold_ms=0', TOKEN, 0),
    run('reject', '/reject', TOKEN),
  ]);
  const probes = { control, accept, mixedCase, immediate, reject };
  const findings = judge(probes, holdMs, bodySize);
  const has = (l) => findings.some((f) => f.level === l);
  return { target, protocol, holdMs, verdict: has('fail') ? 'fail' : has('unknown') ? 'inconclusive' : has('warn') ? 'warn' : 'pass', findings, probes };
}

/** When the app run that produced this answer began, in ms after the client sent its headers. */
const runStart = (p) => p.finalMs - p.app.body.read_finished_ms;
const LATE_MS = 1500; // far beyond normal start-up, so an earlier attempt probably failed

export function judge({ control, accept, mixedCase, immediate, reject }, holdMs, bodySize) {
  const out = [];
  const add = (check, level, message) => out.push({ check, level, message });
  const got100 = (p) => p.interim.find((i) => i.status === 100);
  const why = (p) => p.error ?? `HTTP ${p.status} did not come from the probe app (${p.headers.server ?? 'no server header'})`;

  if (control.error || !control.app) {
    add('control', 'unknown', `Plain POST failed, so nothing below is meaningful: ${why(control)}`);
    return out;
  }
  if (control.app.expect.length) add('control', 'warn', `App saw Expect "${control.app.expect}" although none was sent`);
  else add('control', 'pass', 'Plain POST reached the app; no Expect header was injected');

  for (const [check, p] of [['header', accept], ['header (mixed case)', mixedCase]]) {
    if (p.error || !p.app) {
      add(check, 'fail', `Same POST fails once Expect is added: ${why(p)}`);
      continue;
    }
    const seen = p.app.expect;
    if (!seen.length) {
      add(check, 'fail', p.app.control.length
        ? 'Expect was STRIPPED before the app; the control header sent beside it arrived'
        : 'Expect and the control header are both missing, so more than Expect is being filtered');
    } else if (seen.length > 1 || seen[0].toLowerCase() !== TOKEN) {
      add(check, 'fail', `Expect was ALTERED: sent "${p.sent}", app received ${JSON.stringify(seen)}`);
    } else {
      add(check, 'pass', `Expect reached the app as "${seen[0]}"`);
    }
  }

  if (!accept.error && accept.app) {
    const c = got100(accept);
    if (!c) {
      add('handshake', 'fail', accept.bodySentMs === null
        ? 'Final response arrived with no 100 and without the body being requested'
        : `No 100 within ${accept.bodySentMs} ms; body was sent anyway. ` + (runStart(accept) >= accept.bodySentMs
          ? 'The app run that answered started after the body was sent, so the request was buffered or retried upstream'
          : runStart(accept) > LATE_MS
            ? `The app run that answered started only at ${runStart(accept)} ms, so an earlier attempt was probably RETRIED; look for probe id ${accept.id} in the app logs`
            : 'The app was already running, so the 100 was swallowed or never generated'));
    } else if (c.ms < holdMs) {
      add('handshake', 'warn', `100 arrived at ${c.ms} ms, before the app read the body (${holdMs} ms): an INTERMEDIARY generated it`);
    } else {
      add('handshake', 'pass', `100 arrived at ${c.ms} ms, after the app's ${holdMs} ms hold: consistent with an end-to-end handshake`);
    }
    if (accept.app.body.bytes !== bodySize) add('body', 'fail', `App read ${accept.app.body.bytes} of ${bodySize} bytes`);
  }

  if (immediate.error || !immediate.app) add('no-wait upload', 'fail', `Failed: ${why(immediate)}`);
  else {
    const slower = immediate.finalMs - control.finalMs;
    if (slower > LATE_MS) add('no-wait upload', 'fail', `Sending the body without waiting took ${immediate.finalMs} ms (${control.finalMs} ms without Expect)` +
      (runStart(immediate) > LATE_MS ? `; answering run started at ${runStart(immediate)} ms, so probably RETRIED (probe id ${immediate.id})` : ''));
    else add('no-wait upload', 'pass', `Sending the body without waiting took ${immediate.finalMs} ms`);
  }

  if (reject.error || !reject.app) add('reject', 'fail', `Early 417 did not get through: ${why(reject)}`);
  else if (reject.status !== 417) add('reject', 'fail', `App's 417 was rewritten to ${reject.status}`);
  else if (got100(reject)) add('reject', 'warn', '100 was sent although the app rejected the request unread; the client uploads for nothing');
  else if (reject.bodySentMs !== null) add('reject', 'fail', `417 was withheld until the body was sent at ${reject.bodySentMs} ms`);
  else add('reject', 'pass', `417 arrived at ${reject.finalMs} ms with no 100 and no body sent`);
  return out;
}
