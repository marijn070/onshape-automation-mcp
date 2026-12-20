#!/usr/bin/env node
// record-interactions.mjs — drain the in-page recorder (window.__domLog) to a JSONL file.
//
// Usage (from repo root):
//   bun run scripts/record-interactions.mjs <output.jsonl>
//   # or: node --import tsx/esm scripts/record-interactions.mjs <output.jsonl>
//
// While this runs (forever, or until Ctrl-C), Jesse performs the interaction in the UI
// (narrate every click so the trace can be reviewed). Each line is one event:
//   { t: ms since install, kind: 'click'|'keydown'|'input'|'change'|'node-added'|'node-removed'|'install', ... }
//
// The dumper writes fresh events to the log every 2s. Kill with Ctrl-C when the interaction
// is complete. Log path is the first CLI argument (required).
import { appendFileSync, writeFileSync } from 'fs';
import { evaluate } from '../src/shim';

const LOG = process.argv[2];
if (!LOG) {
  console.error('usage: record-interactions.mjs <output.jsonl>');
  process.exit(1);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
writeFileSync(LOG, '');
let cursor = 0;
let ticks = 0;

console.log('dumper started, log:', LOG);
while (true) {
  ticks++;
  const res = await evaluate(`(() => (window.__domLog || []).slice())()`).catch(e => ({ err: String(e) }));
  if (Array.isArray(res)) {
    const fresh = res.slice(cursor);
    for (const e of fresh) {
      appendFileSync(LOG, JSON.stringify({ t: e && e.t != null ? Math.round(e.t / 1000) : null, ...e }) + '\n');
    }
    cursor = res.length;
    if (fresh.length) console.log('tick', ticks, 'recorded', fresh.length);
  } else {
    console.log('tick', ticks, 'error/no entries:', JSON.stringify(res).slice(0, 200));
  }
  await sleep(2000);
}
