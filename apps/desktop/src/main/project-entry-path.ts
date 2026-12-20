import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';

export const comparablePath = (path: string): string =>
  process.platform === 'win32' ? path.toLocaleLowerCase() : path;

/** A link that does not resolve is judged by where it points, not by where it sits. */
function canonicalPathThroughExistingAncestor(path: string, followed: Set<string> = new Set()): string {
  let existing = path;
  const missing: string[] = [];
  while (!existsSync(existing)) {
    if (isLink(existing)) {
      if (followed.has(existing)) throw new Error('Path has a link cycle.');
      followed.add(existing);
      const pointsTo = resolve(dirname(existing), readlinkSync(existing));
      return canonicalPathThroughExistingAncestor(resolve(pointsTo, ...missing), followed);
    }
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return resolve(realpathSync(existing), ...missing);
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `path` is `root` or under it. A drive or filesystem root already ends in a
 *  separator, so none is appended to it. */
function isWithinRoot(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** A project-relative path with `/` separators. Only Windows reads `\` as a separator: on POSIX it is a literal filename
 *  character, so rewriting it would address another entry. */
export const projectRelSeparators = (relPath: string, platform: NodeJS.Platform = process.platform): string =>
  platform === 'win32' ? relPath.replace(/\\/g, '/') : relPath;

/** Traversal- and symlink-guarded absolute path for a project-relative entry. */
export function projectEntryPathIn(root: string, relPath: string): string {
  const absoluteRoot = resolve(root);
  const rel = projectRelSeparators(String(relPath || ''));
  const target = resolve(absoluteRoot, rel);
  if (!isWithinRoot(absoluteRoot, target)) {
    throw new Error('Path is outside the project.');
  }
  const canonicalRoot = realpathSync(absoluteRoot);
  const canonicalTarget = canonicalPathThroughExistingAncestor(target);
  if (!isWithinRoot(comparablePath(canonicalRoot), comparablePath(canonicalTarget))) {
    throw new Error('Path resolves outside the project.');
  }
  return target;
}
