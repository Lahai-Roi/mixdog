#!/usr/bin/env node
// Freedog Android APK version: `X.Y.Z` or `X.Y.Z<a-z>`, the same rules as
// apps/mobile/android/.../AppUpdateVersion.java (shared vectors in
// apps/mobile/test-vectors/app-update-version.json).
//
//   fork-mobile-version.mjs --mode=resolve [--version=X.Y.Z[a-z]] [--base-file=apps/desktop/package.json]
//                           [--tags-file=FILE] [--releases-file=FILE]
//   fork-mobile-version.mjs --mode=verify-pre-publish --version=V [--tags-file=FILE] [--releases-file=FILE]
//
// --tags-file: `git ls-remote --tags origin 'refs/tags/mobile-v*'` output.
// --releases-file: one release tag name per line (all pages).
// Without the files the data is read with git / gh. resolve writes version,
// code and tag to $GITHUB_OUTPUT when set.

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TAG_PREFIX = 'mobile-v';
const CANONICAL = /^(0|[1-9][0-9]?)\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})([a-z]?)$/;

export function parseVersion(version) {
  if (typeof version !== 'string') return null;
  const m = CANONICAL.exec(version);
  if (!m) return null;
  const [major, minor, patch] = [m[1], m[2], m[3]].map(Number);
  if (major > 20 || (major === 0 && minor === 0 && patch === 0)) return null;
  return { major, minor, patch, suffix: m[4] };
}

export function isValidVersion(version) {
  return parseVersion(version) !== null;
}

/** Android versionCode, -1 when not canonical. */
export function versionCode(version) {
  const v = parseVersion(version);
  if (!v) return -1;
  const suffix = v.suffix ? v.suffix.charCodeAt(0) - 96 : 0;
  return v.major * 100_000_000 + v.minor * 100_000 + v.patch * 100 + suffix;
}

/** Compare two canonical versions (throws on anything else). */
export function compareVersions(left, right) {
  const a = versionCode(left);
  const b = versionCode(right);
  if (a < 0 || b < 0) throw new Error(`not a canonical version: ${a < 0 ? left : right}`);
  return Math.sign(a - b);
}

/** Versions named by `mobile-v*` refs in git ls-remote output or tag-name lines (raw, canonical or not). */
export function versionsFromText(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const token = line.trim().split(/\s+/).pop() ?? '';
    const name = token.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '');
    if (name.startsWith(TAG_PREFIX) && name.length > TAG_PREFIX.length) out.push(name.slice(TAG_PREFIX.length));
  }
  return [...new Set(out)];
}

/** Throws unless `version` is canonical, unused, and newer than every canonical existing version. */
export function checkNewVersion(version, existing) {
  if (!isValidVersion(version)) throw new Error(`invalid version '${version}' (expected X.Y.Z or X.Y.Z<a-z>)`);
  if (existing.includes(version)) throw new Error(`${TAG_PREFIX}${version} already exists as a tag or release`);
  const highest = existing.filter(isValidVersion).sort(compareVersions).pop();
  if (highest && compareVersions(version, highest) <= 0) {
    throw new Error(`${version} is not newer than the existing ${TAG_PREFIX}${highest}`);
  }
  return version;
}

/** `base` when unused, else the next letter after the highest `base<letter>` in use. */
export function resolveVersion(base, existing) {
  const v = parseVersion(base);
  if (!v || v.suffix) throw new Error(`invalid base version '${base}' (expected X.Y.Z)`);
  const family = existing.filter((e) => isValidVersion(e) && e.replace(/[a-z]$/, '') === base).sort(compareVersions);
  let next = base;
  if (family.length > 0) {
    const last = family[family.length - 1];
    const suffix = parseVersion(last).suffix;
    if (suffix === 'z') throw new Error(`suffixes for ${base} are exhausted (${TAG_PREFIX}${last} exists)`);
    next = base + (suffix ? String.fromCharCode(suffix.charCodeAt(0) + 1) : 'a');
  }
  return checkNewVersion(next, existing);
}

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    const m = /^--([a-z-]+)=(.*)$/s.exec(arg);
    if (!m) throw new Error(`unknown argument ${arg}`);
    args[m[1]] = m[2];
  }
  return args;
}

function readExisting(args) {
  const tags = args['tags-file']
    ? readFileSync(args['tags-file'], 'utf8')
    : execFileSync('git', ['ls-remote', '--tags', 'origin', `refs/tags/${TAG_PREFIX}*`], { encoding: 'utf8' });
  const releases = args['releases-file']
    ? readFileSync(args['releases-file'], 'utf8')
    : execFileSync(
        'gh',
        ['api', '--paginate', `repos/${process.env.GITHUB_REPOSITORY}/releases?per_page=100`, '--jq', '.[].tag_name'],
        { encoding: 'utf8' }
      );
  return [...new Set([...versionsFromText(tags), ...versionsFromText(releases)])];
}

export function main(argv) {
  const args = parseArgs(argv);
  const existing = readExisting(args);
  let version;
  if (args.mode === 'resolve') {
    if (args.version) version = checkNewVersion(args.version, existing);
    else {
      const base = JSON.parse(readFileSync(args['base-file'] || 'apps/desktop/package.json', 'utf8')).version;
      version = resolveVersion(base, existing);
    }
  } else if (args.mode === 'verify-pre-publish') {
    version = checkNewVersion(args.version, existing);
  } else {
    throw new Error('--mode must be resolve or verify-pre-publish');
  }
  const result = { version, code: versionCode(version), tag: TAG_PREFIX + version };
  if (args.mode === 'resolve' && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${result.version}\ncode=${result.code}\ntag=${result.tag}\n`);
  }
  console.log(`${args.mode}: ${result.tag} (versionCode ${result.code})`);
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
