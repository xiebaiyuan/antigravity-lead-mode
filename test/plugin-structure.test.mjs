import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const OFFICIAL_PLUGIN_JSON_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (m) {
      fields[m[1]] = m[2].trim();
    }
  }
  return fields;
}

test('plugin-structure: plugin.json has only official allowed top-level fields, valid logo, and <= 3 suggestedPrompts', () => {
  const pluginJsonPath = path.join(PLUGIN_ROOT, 'plugin.json');
  assert.ok(fs.existsSync(pluginJsonPath), 'plugin.json must exist at plugin root');

  const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
  for (const key of Object.keys(manifest)) {
    assert.ok(OFFICIAL_PLUGIN_JSON_KEYS.has(key), `disallowed top-level field in plugin.json: ${key}`);
  }

  assert.equal(manifest.name, 'antigravity-lead-mode');
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length > 0);

  // logo must be a relative path whose file exists and has an allowed extension
  assert.equal(typeof manifest.logo, 'string');
  assert.equal(path.isAbsolute(manifest.logo), false, 'logo must be a relative path');
  assert.equal(/^https?:\/\//i.test(manifest.logo), false, 'logo must not be a URL');
  assert.match(manifest.logo, /\.(png|svg|jpg|jpeg|webp)$/i);
  const logoAbs = path.resolve(PLUGIN_ROOT, manifest.logo);
  assert.ok(fs.existsSync(logoAbs), `logo file does not exist: ${logoAbs}`);

  // suggestedPrompts <= 3
  assert.ok(Array.isArray(manifest.suggestedPrompts));
  assert.ok(manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);
  for (const prompt of manifest.suggestedPrompts) {
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.trim().length > 0);
  }
});

test('plugin-structure: hooks.json exists at plugin root and referenced scripts exist', () => {
  const hooksPath = path.join(PLUGIN_ROOT, 'hooks.json');
  assert.ok(fs.existsSync(hooksPath), 'hooks.json must be at plugin root');

  const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.ok(hooks['lead-write-guard']?.PreToolUse);
  assert.ok(hooks['lead-context-injector']?.PreInvocation);

  const preToolHandlers = hooks['lead-write-guard'].PreToolUse.flatMap((group) => group.hooks || []);
  const preInvHandlers = hooks['lead-context-injector'].PreInvocation;

  for (const handler of [...preToolHandlers, ...preInvHandlers]) {
    assert.equal(handler.type, 'command');
    assert.equal(typeof handler.command, 'string');
    const match = handler.command.match(/node\s+(\S+)/);
    assert.ok(match, `expected node script in hook command: ${handler.command}`);
    const scriptPath = path.resolve(PLUGIN_ROOT, match[1]);
    assert.ok(fs.existsSync(scriptPath), `hook script does not exist: ${scriptPath}`);
  }
});

test('plugin-structure: mcp_config.json is valid and referenced server script exists', () => {
  const mcpConfigPath = path.join(PLUGIN_ROOT, 'mcp_config.json');
  assert.ok(fs.existsSync(mcpConfigPath), 'mcp_config.json must exist at plugin root');

  const cfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
  assert.ok(cfg && typeof cfg.mcpServers === 'object');
  const server = cfg.mcpServers['lead-mode-control'];
  assert.ok(server, 'lead-mode-control MCP server must be declared');
  assert.equal(server.command, 'node');
  assert.ok(Array.isArray(server.args) && server.args.length >= 1);

  const scriptArg = server.args[0].replace('${PLUGIN_ROOT}', PLUGIN_ROOT);
  assert.ok(fs.existsSync(scriptArg), `MCP server script does not exist: ${scriptArg}`);
});

test('plugin-structure: rules/AGENTS.md exists, has no YAML frontmatter, and is < 24000 bytes', () => {
  const rulesPath = path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md');
  assert.ok(fs.existsSync(rulesPath), 'rules/AGENTS.md must exist');

  const content = fs.readFileSync(rulesPath, 'utf8');
  assert.equal(content.startsWith('---'), false, 'rules/AGENTS.md must not have YAML frontmatter');
  const byteSize = Buffer.byteLength(content, 'utf8');
  assert.ok(byteSize > 0 && byteSize < 24000, `rules/AGENTS.md byte size out of bounds: ${byteSize}`);
});

test('plugin-structure: skills/lead-mode/SKILL.md and skills/team-digest/SKILL.md have valid frontmatter', () => {
  const expectedSkills = [
    { dir: 'lead-mode', name: 'lead-mode' },
    { dir: 'team-digest', name: 'team-digest' },
  ];

  for (const s of expectedSkills) {
    const skillPath = path.join(PLUGIN_ROOT, 'skills', s.dir, 'SKILL.md');
    assert.ok(fs.existsSync(skillPath), `missing skill file: ${skillPath}`);
    const md = fs.readFileSync(skillPath, 'utf8');
    const fm = parseFrontmatter(md);
    assert.ok(fm, `missing YAML frontmatter in ${skillPath}`);
    assert.equal(fm.name, s.name);
    assert.equal(typeof fm.description, 'string');
    assert.ok(fm.description.length > 0, `empty description in ${skillPath}`);
  }
});

test('plugin-structure: app/inbox.html exists, < 10 MiB, no localStorage/sessionStorage/external scripts', () => {
  const htmlPath = path.join(PLUGIN_ROOT, 'app', 'inbox.html');
  assert.ok(fs.existsSync(htmlPath), 'app/inbox.html must exist');

  const html = fs.readFileSync(htmlPath, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  assert.ok(bytes > 0 && bytes < 10 * 1024 * 1024, `app/inbox.html size out of bounds: ${bytes}`);
  assert.equal(/\blocalStorage\b/.test(html), false, 'app/inbox.html must not use localStorage');
  assert.equal(/\bsessionStorage\b/.test(html), false, 'app/inbox.html must not use sessionStorage');
  assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(html), false, 'app/inbox.html must not load external scripts');
});
