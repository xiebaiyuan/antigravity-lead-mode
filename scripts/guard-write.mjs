#!/usr/bin/env node
import { isMainModule, readStdin } from '../lib/cli-utils.mjs';
import { evaluateWriteGuard } from '../lib/guard.mjs';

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

if (isMainModule(import.meta.url)) {
  main();
}
