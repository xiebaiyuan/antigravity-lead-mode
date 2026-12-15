import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Determine whether the current ES module is being executed directly as the
 * CLI entry point, resilient to symlinked paths and Windows casing differences.
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!metaUrl || !argv1) return false;
  try {
    const moduleReal = fs.realpathSync(fileURLToPath(metaUrl));
    const entryReal = fs.realpathSync(argv1);
    return process.platform === 'win32'
      ? moduleReal.toLowerCase() === entryReal.toLowerCase()
      : moduleReal === entryReal;
  } catch {
    try {
      return metaUrl === pathToFileURL(argv1).href;
    } catch {
      return false;
    }
  }
}

/**
 * Read all UTF-8 data from stdin (or a provided readable stream) until EOF.
 */
export function readStdin(stream = process.stdin) {
  return new Promise((resolve) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      data += chunk;
    });
    stream.on('end', () => resolve(data));
    stream.on('error', () => resolve(data));
  });
}
