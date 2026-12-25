import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

interface MethodTableJson {
  clientMethods: Array<{
    method: string;
    class: string;
    opScope:
      | { kind: 'none' }
      | { kind: 'domain'; domain: string }
      | { kind: 'thread'; field: string }
      | { kind: 'threadOrDomain'; field: string; domain: string };
  }>;
  serverNotifications: Array<{
    method: string;
    delivery: string | { scoped: unknown };
    params: string;
  }>;
  serverRequests: Array<{
    method: string;
    requires: string | null;
  }>;
}

const METHOD_TABLE_TARGET_RE = /[\\/]packages[\\/]protocol-client[\\/]src[\\/]method-table\.ts$/;

/** Projects `@mixdog/protocol`'s methodTable to only the runtime fields read by
 *  `packages/protocol-client/src/method-table.ts`, stripping unused schema type
 *  names and metadata from renderer builds. */
export function compactProtocolMethodTable(repoRoot: string): Plugin {
  const schemaPath = resolve(repoRoot, 'native/core/crates/mixdog-app-protocol/schema/method_table.json');
  let generatedCode: string | null = null;

  const buildCode = (): string => {
    if (generatedCode !== null) return generatedCode;
    const raw = JSON.parse(readFileSync(schemaPath, 'utf8')) as MethodTableJson;
    const clientEntries = raw.clientMethods.map((m) => {
      const s = m.opScope;
      if (s.kind === 'none') return [m.method, m.class];
      if (s.kind === 'domain') return [m.method, m.class, s.domain];
      if (s.kind === 'thread') return [m.method, m.class, 1, s.field];
      return [m.method, m.class, 2, s.field, s.domain];
    });
    const sectionMethods = raw.serverNotifications
      .filter((n) => n.delivery === 'app' && n.params === 'SectionUpdate')
      .map((n) => n.method);
    const scopedMethods = raw.serverNotifications
      .filter(
        (n) =>
          n.delivery === 'anyScoped' ||
          (typeof n.delivery === 'object' && n.delivery !== null && 'scoped' in n.delivery)
      )
      .map((n) => n.method);
    const notificationMethods = raw.serverNotifications.map((n) => n.method);
    const offeredRequests = raw.serverRequests.filter((r) => r.requires === null).map((r) => r.method);

    generatedCode = `
import { isObj } from './obj.ts';

function fieldPath(params, field) {
  let v = params;
  for (const seg of field.split('.')) v = isObj(v) ? v[seg] : undefined;
  return v;
}

const noneScope = () => undefined;
function makeScope(entry) {
  if (entry.length === 2) return noneScope;
  if (typeof entry[2] === 'string') {
    const domain = entry[2];
    return () => domain;
  }
  const field = entry[3];
  if (entry[2] === 1) {
    return (p) => {
      const id = fieldPath(p, field);
      return typeof id === 'string' ? 'thread:' + id : undefined;
    };
  }
  const domain = entry[4];
  return (p) => {
    const id = fieldPath(p, field);
    return typeof id === 'string' ? 'thread:' + id : domain;
  };
}

const CLIENT_ENTRIES = ${JSON.stringify(clientEntries)};
const methods = new Map(
  CLIENT_ENTRIES.map((e) => [e[0], { class: e[1], mutation: e.length > 2, opScope: makeScope(e) }])
);
const sectionMethods = new Set(${JSON.stringify(sectionMethods)});
const scopedMethods = new Set(${JSON.stringify(scopedMethods)});
const notificationMethods = new Set(${JSON.stringify(notificationMethods)});
const offeredRequests = new Set(${JSON.stringify(offeredRequests)});

export const isScopedMethod = (method) => scopedMethods.has(method);
export const isKnownNotification = (method) => notificationMethods.has(method);
export const isOfferedRequest = (method) => offeredRequests.has(method);
export const methodInfo = (method) => methods.get(method);
export const isSectionMethod = (method) => sectionMethods.has(method);
`;
    return generatedCode;
  };

  return {
    name: 'mixdog-compact-protocol-method-table',
    enforce: 'pre',
    apply: 'build',
    buildStart() {
      generatedCode = null;
    },
    transform(_code, id) {
      if (!METHOD_TABLE_TARGET_RE.test(id)) return null;
      return { code: buildCode(), map: null };
    },
  };
}
