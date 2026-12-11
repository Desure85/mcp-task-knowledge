#!/usr/bin/env node
/**
 * Find the fastest embedding channel layout for this machine within a CPU budget.
 *
 *   node scripts/embeddings-autotune.mjs [--percent 50] [--mem-percent 25] [--sample 300] [--texts file.txt]
 *
 * Uses the configured model (EMBEDDINGS_MODEL_PATH etc.), tries channels × threads layouts that
 * fit into `percent` of the physical cores, encodes the same sample with a fresh cache each time
 * and prints texts/s and memory per layout plus the env lines for the winner. Each channel is a
 * separate model copy, so memory grows with channels: layouts predicted to exceed `mem-percent` of
 * RAM are skipped, and the measured per-channel cost is printed as EMBEDDINGS_CHANNEL_MB. Texts default to a synthetic
 * mix of short and long strings; pass --texts (one text per line) for a realistic sample.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../dist/search');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

if (process.env.AUTOTUNE_CHILD) {
  // Child: one layout, one measurement, JSON on stdout.
  const { OnnxVectorAdapter } = await import(path.join(dist, 'vector.js'));
  const texts = JSON.parse(fs.readFileSync(process.env.AUTOTUNE_CHILD, 'utf8'));
  const adapter = new OnnxVectorAdapter(0);
  await adapter.init();
  const items = texts.map((text, i) => ({ id: `t${i}`, text }));
  const started = Date.now();
  const result = await adapter.warmup(items, { budgetMs: 0 });
  const seconds = (Date.now() - started) / 1000;
  process.stdout.write(JSON.stringify({ rate: result.encoded / seconds, rssGb: process.memoryUsage().rss / 1e9 }));
  process.exit(0);
}

const { physicalCores } = await import(path.join(dist, 'encode-pool.js'));
const percent = Math.min(100, Math.max(1, Number(arg('percent', 50))));
const sample = Math.max(16, Number(arg('sample', 300)));
const memPercent = Math.min(100, Math.max(1, Number(arg('mem-percent', 25))));
const memBudgetGb = (os.totalmem() / 1e9) * (memPercent / 100);
const cores = physicalCores();
const budget = Math.max(1, Math.round((cores * percent) / 100));

let texts;
const file = arg('texts');
if (file) {
  texts = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(0, sample);
} else {
  const words = 'function returns the value of a request queue shard user billing webhook retry token cache'.split(' ');
  texts = Array.from({ length: sample }, (_, i) =>
    Array.from({ length: 20 + ((i * 37) % 180) }, (_, j) => words[(i + j) % words.length]).join(' '));
}

const layouts = [];
for (let channels = 1; channels <= budget; channels++) {
  const threads = Math.floor(budget / channels);
  if (threads < 1) break;
  if (layouts.some((l) => l.threads === threads)) continue;
  layouts.push({ channels, threads });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'emb-autotune-'));
const textsFile = path.join(tmp, 'texts.json');
fs.writeFileSync(textsFile, JSON.stringify(texts));
console.log(`physical cores: ${cores}, budget: ${percent}% = ${budget} threads, memory: ${memPercent}% = ${memBudgetGb.toFixed(1)} GB, sample: ${texts.length} texts`);

/** Least-squares line rss = base + perChannel × channels over the layouts measured so far. */
function memoryModel(points) {
  if (points.length < 2) return undefined;
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.channels, 0) / n;
  const my = points.reduce((a, p) => a + p.rssGb, 0) / n;
  const sxx = points.reduce((a, p) => a + (p.channels - mx) ** 2, 0);
  if (sxx === 0) return undefined;
  const perChannel = points.reduce((a, p) => a + (p.channels - mx) * (p.rssGb - my), 0) / sxx;
  return { base: my - perChannel * mx, perChannel: Math.max(0, perChannel) };
}

const results = [];
for (const layout of layouts) {
  const model = memoryModel(results);
  if (model && model.base + model.perChannel * layout.channels > memBudgetGb) {
    console.log(`  ${layout.channels} × ${layout.threads}: skipped, ~${(model.base + model.perChannel * layout.channels).toFixed(1)} GB > ${memBudgetGb.toFixed(1)} GB`);
    continue;
  }
  const dataDir = fs.mkdtempSync(path.join(tmp, 'data-'));
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: {
      ...process.env,
      AUTOTUNE_CHILD: textsFile,
      DATA_DIR: dataDir,
      EMBEDDINGS_CHANNELS: String(layout.channels),
      EMBEDDINGS_THREADS: String(layout.threads),
      EMBEDDINGS_CPU_PERCENT: '',
      LOG_LEVEL: 'error',
    },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const line = (child.stdout || '').trim().split('\n').pop() || '';
  try {
    const { rate, rssGb } = JSON.parse(line);
    const fits = rssGb <= memBudgetGb;
    results.push({ ...layout, rate, rssGb, fits });
    console.log(`  ${layout.channels} × ${layout.threads}: ${rate.toFixed(1)} texts/s, ${rssGb.toFixed(1)} GB${fits ? '' : ' (over memory budget)'}`);
  } catch {
    console.log(`  ${layout.channels} × ${layout.threads}: failed (${(child.stderr || '').trim().split('\n').pop()})`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });

const model = memoryModel(results);
const best = results.filter((r) => r.fits).sort((a, b) => b.rate - a.rate)[0];
if (!best) process.exit(1);
console.log(`\nbest: ${best.channels} channels × ${best.threads} threads, ${best.rate.toFixed(1)} texts/s, ${best.rssGb.toFixed(1)} GB`);
console.log(`EMBEDDINGS_CHANNELS=${best.channels}\nEMBEDDINGS_THREADS=${best.threads}`);
if (model) console.log(`EMBEDDINGS_CHANNEL_MB=${Math.ceil(model.perChannel * 1000)}`);
