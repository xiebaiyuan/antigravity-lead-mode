#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluateWriteGuard } from '../lib/guard.mjs';

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{"decision":"allow"}\n');
      return;
    }
    const payload = JSON.parse(raw);
    const result = evaluateWriteGuard(payload, process.env);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    // Fail open on malformed stdin so hook errors never break non-Lead sessions
    process.stdout.write('{"decision":"allow"}\n');
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  main();
}
