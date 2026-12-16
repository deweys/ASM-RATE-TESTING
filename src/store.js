import fs from 'node:fs';
import path from 'node:path';
import { env } from './config.js';

let warned = false;

export function load(name, fallback) {
  if (!env.dataDir) return fallback;
  try {
    return JSON.parse(fs.readFileSync(path.join(env.dataDir, name), 'utf8'));
  } catch {
    return fallback;
  }
}

export function save(name, data) {
  if (!env.dataDir) return;
  try {
    fs.mkdirSync(env.dataDir, { recursive: true });
    const file = path.join(env.dataDir, name);
    fs.writeFileSync(file + '.tmp', JSON.stringify(data));
    fs.renameSync(file + '.tmp', file);
  } catch (err) {
    if (!warned) console.warn(`[store] cannot write to ${env.dataDir}: ${err.message} (state will not persist)`);
    warned = true;
  }
}
