'use strict';

/**
 * Static Security & Architecture Guardrails (`npm run lint`)
 * Fails CI immediately if fixed anti-patterns or JS syntax errors are reintroduced.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TARGET_DIRS = ['src', 'crons', 'scripts', 'migrations', 'tests'];

function collectJsFiles(dir) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  const results = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(path.join(dir, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(p);
    }
  }
  return results;
}

const files = TARGET_DIRS.flatMap(collectJsFiles);
const errors = [];

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');

  // 1. Node syntax check across all backend JS files
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`[SYNTAX] ${rel}: ${err.stderr?.toString() || err.message}`);
  }

  // 2. Pattern checks scoped to production runtime code (src/, crons/, scripts/)
  if (rel.startsWith('src/') || rel.startsWith('crons/') || rel.startsWith('scripts/')) {
    if (rel === 'scripts/check_guardrails.js') continue;
    const content = fs.readFileSync(file, 'utf8');

    if (/res\.json\(\)\.catch\s*\(/.test(content)) {
      errors.push(`[GUARDRAIL BUG-07] ${rel}: Use safeParseJsonResponse(res) from utils/engineClient instead of res.json().catch(...)`);
    }
    if (/require\(['"]xlsx['"]\)/.test(content)) {
      errors.push(`[GUARDRAIL BUG-05] ${rel}: Forbidden vulnerable dependency 'xlsx'. Use 'read-excel-file/node' or RFC-4180 CSV parser.`);
    }
    if (/app\.use\(\s*cors\(\s*\)\s*\)/.test(content)) {
      errors.push(`[GUARDRAIL BUG-13] ${rel}: Unrestricted wildcard cors() is forbidden. Configure CORS_ORIGINS allowlist.`);
    }
    if (/token\.startsWith\(['"]mock_jwt_['"]\)/.test(content) && !content.includes('_allowDevMockAuth()')) {
      errors.push(`[GUARDRAIL BUG-01] ${rel}: mock_jwt_ acceptance must be gated by _allowDevMockAuth().`);
    }
  }
}

if (errors.length > 0) {
  console.error('❌ Guardrail checks failed:\n' + errors.join('\n'));
  process.exit(1);
}

console.log(`✅ All syntax & security guardrails passed across ${files.length} JavaScript files.`);
