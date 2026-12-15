#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT_DIR, 'app');
const SRC_JS = path.join(APP_DIR, 'src', 'inbox.js');
const SRC_CSS = path.join(APP_DIR, 'src', 'inbox.css');
const OUT_HTML = path.join(APP_DIR, 'inbox.html');

const appRequire = createRequire(path.join(APP_DIR, 'package.json'));
const esbuild = appRequire('esbuild');

function escapeInlineScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

const MAX_RECOMMENDED_BYTES = 450 * 1024;

async function build() {
  let zodLocaleTrimHits = 0;

  const jsResult = await esbuild.build({
    entryPoints: [SRC_JS],
    absWorkingDir: APP_DIR,
    bundle: true,
    write: false,
    metafile: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    treeShaking: true,
    minify: true,
    legalComments: 'none',
    plugins: [
      {
        name: 'trim-unused-zod-locales',
        setup(buildApi) {
          buildApi.onLoad({ filter: /zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => {
            zodLocaleTrimHits += 1;
            return {
              contents: 'export { default as en } from "./en.js";',
              loader: 'js',
            };
          });
        },
      },
    ],
  });

  if (zodLocaleTrimHits === 0) {
    console.error(
      '[build-app] WARNING: trim-unused-zod-locales matched 0 files. zod internal locale path may have changed and bundle trimming may be ineffective.',
    );
  }

  if (!jsResult.outputFiles || jsResult.outputFiles.length === 0) {
    throw new Error('esbuild produced no JavaScript output');
  }
  const bundledJs = jsResult.outputFiles[0].text;
  const inputModuleCount = jsResult.metafile ? Object.keys(jsResult.metafile.inputs || {}).length : 0;

  const rawCss = fs.readFileSync(SRC_CSS, 'utf8');
  const cssResult = await esbuild.transform(rawCss, {
    loader: 'css',
    minify: true,
  });

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Lead 决策箱</title>
  <style>${escapeInlineStyle(cssResult.code.trim())}</style>
</head>
<body>
  <div id="app"></div>
  <script>${escapeInlineScript(bundledJs.trim())}</script>
</body>
</html>
`;

  fs.writeFileSync(OUT_HTML, html, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  const kb = (bytes / 1024).toFixed(1);
  const jsBytes = Buffer.byteLength(bundledJs.trim(), 'utf8');
  const cssBytes = Buffer.byteLength(cssResult.code.trim(), 'utf8');

  if (bytes > MAX_RECOMMENDED_BYTES) {
    console.error(
      `[build-app] WARNING: ${path.relative(ROOT_DIR, OUT_HTML)} size (${kb} KB / ${bytes} bytes) exceeds 450 KB (${MAX_RECOMMENDED_BYTES} bytes) threshold.`,
    );
  }

  console.log(
    `[build-app] Built ${path.relative(ROOT_DIR, OUT_HTML)} (${kb} KB / ${bytes} bytes | js: ${jsBytes} B, css: ${cssBytes} B, modules: ${inputModuleCount}, zod locale trims: ${zodLocaleTrimHits})`,
  );
}

build().catch((err) => {
  console.error('[build-app] Build failed:', err);
  process.exit(1);
});
