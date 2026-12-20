#!/usr/bin/env node
// Offline hygiene gate for the curated public source snapshot. Never prints matched values.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED = [
  'README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md',
  '.github/workflows/verify.yml', '.github/ISSUE_TEMPLATE/bug_report.yml', '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/ISSUE_TEMPLATE/config.yml', '.github/pull_request_template.md',
];
const FORBIDDEN_EXT = /\.(?:mp3|wav|flac|m4a|ogg|opus|aac|mp4|mov|mkv|webm|avi|jpg|jpeg|png|gif|webp|bmp|ico|tif|tiff|ttf|otf|woff2?|eot|psd|fig|aep|prproj|safetensors|ckpt|pt|pth|onnx|gguf|sqlite(?:3)?|db|pem|key|p12|pfx|dpapi|env|log|bin|pyc|exe|dll|so|dylib|zip|7z|rar|gz)$/i;
const ALLOWED_SVG = new Set(['apps/web/src/assets/chevron-down.svg', 'apps/web/src/assets/more-horizontal.svg', 'apps/web/src/assets/plus.svg']);
const SECRET_PATTERNS = [
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/i],
  ['aws_key', /\bAKIA[0-9A-Z]{16}\b/],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  ['openai_key', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['slack_token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\./],
];
const EMAIL = /[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PRIVATE_PATH = /\b(?:[A-Za-z]:[\\/]Users[\\/](?!example(?:[\\/]|\b)|user(?:[\\/]|\b)|test(?:[\\/]|\b))|[A-Za-z]:[\\/]AILab(?:[\\/]|\b)|\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/)/i;
// The literal host is assembled at runtime so this file does not match its own rule.
const PRIVATE_HOST = new RegExp(`\\b(?:10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3})\\b|149-28-130-${'21'}|sslip\\.io`, 'i');
const GOVERNANCE = new Set(['LICENSE', 'NOTICE', 'SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'THIRD_PARTY.md']);

export function inspectSnapshot(files, readFile = path => readFileSync(path)) {
  const hits = [];
  for (const file of files) {
    const base = file.split('/').at(-1);
    if (FORBIDDEN_EXT.test(file) || (/\.svg$/i.test(file) && !ALLOWED_SVG.has(file))) hits.push({ rule: 'forbidden_asset_extension', file, line: 0 });
    if (/^(?:runtime-data|evidence|node_modules|dist)\//i.test(file) || /^\.phase2-/i.test(base)) hits.push({ rule: 'private_or_temporary_path', file, line: 0 });
    let bytes;
    try { bytes = readFile(file); } catch { hits.push({ rule: 'unreadable_file', file, line: 0 }); continue; }
    if (bytes.length > 1024 * 1024) hits.push({ rule: 'oversized_file', file, line: 0 });
    if (bytes.includes(0)) { hits.push({ rule: 'binary_file', file, line: 0 }); continue; }
    // Strict decode catches encoding damage without flagging intentional U+FFFD test fixtures.
    try { new TextDecoder('utf8', { fatal: true }).decode(bytes); }
    catch { hits.push({ rule: 'invalid_utf8', file, line: 0 }); }
    const text = bytes.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      for (const [rule, pattern] of SECRET_PATTERNS) if (pattern.test(line)) hits.push({ rule, file, line: index + 1 });
      if (PRIVATE_PATH.test(line)) hits.push({ rule: 'personal_path', file, line: index + 1 });
      if (PRIVATE_HOST.test(line)) hits.push({ rule: 'private_host', file, line: index + 1 });
      if (!GOVERNANCE.has(file) && /\b5102a\b/i.test(line)) hits.push({ rule: 'maintainer_identifier_outside_governance', file, line: index + 1 });
      for (const email of line.matchAll(EMAIL)) if (!/\.(?:example|invalid|test)(?:\.|$)/i.test(email[0])) hits.push({ rule: 'email_address', file, line: index + 1 });
    }
  }
  return hits;
}

export function runHygiene(root = ROOT) {
  const failures = [];
  for (const file of REQUIRED) if (!existsSync(resolve(root, file))) failures.push({ rule: 'required_file_missing', file });
  const manifests = ['package.json', ...execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(file => /^(?:packages|apps)\/[^/]+\/package\.json$/.test(file))];
  for (const file of manifests) {
    try { if (JSON.parse(readFileSync(resolve(root, file), 'utf8')).license !== 'MIT') failures.push({ rule: 'package_license_metadata', file }); }
    catch { failures.push({ rule: 'invalid_package_manifest', file }); }
  }
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  failures.push(...inspectSnapshot(files, file => readFileSync(resolve(root, file))));
  // The holder is assembled at runtime so this file does not match its own maintainer-identifier rule.
  const holder = `5102${'a'}`;
  const license = readFileSync(resolve(root, 'LICENSE'), 'utf8');
  if (!license.includes('MIT License') || !license.includes(`Copyright (c) 2026 ${holder}`)) failures.push({ rule: 'license_text', file: 'LICENSE' });
  const result = { passed: failures.length === 0, tracked_files: files.length, required_files: REQUIRED.length, checked_manifests: manifests.length, failures };
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) runHygiene();
