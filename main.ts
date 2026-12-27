// Offline sandbox entrypoint for predicted-perps-week-01 (program/v1, Node 22, stdlib only).
// Copies PREDICTED.json from MAKEFUN_BOT_DIR (/bot) to MAKEFUN_OUTPUT_DIR (/output).
// Live trading runs externally via node/bot.mjs; this entrypoint uses zero network and zero secrets.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SRC = join(BOT_DIR, 'PREDICTED.json');
const DST = join(OUTPUT_DIR, 'PREDICTED.json');
const MAX_BIND_BYTES = 16_384;

mkdirSync(OUTPUT_DIR, { recursive: true });

try {
  const raw = readFileSync(SRC);
  if (raw.byteLength === 0) {
    throw new Error('PREDICTED.json is empty');
  }
  if (raw.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json exceeds ${MAX_BIND_BYTES} bytes (${raw.byteLength})`);
  }
  const parsed: unknown = JSON.parse(raw.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PREDICTED.json must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (!record.order || typeof record.order !== 'object' || !record.receipt || typeof record.receipt !== 'object') {
    throw new Error('PREDICTED.json must contain order and receipt objects');
  }
  writeFileSync(DST, raw);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
