// FIX-06: compares docs/api/openapi.json with the routes the server really registers.
//   node --env-file-if-exists=.env scripts/check-openapi.ts
// The document is JSON-compatible YAML (no YAML parser dependency). Exit code 0 when every
// registered route is documented and every documented operation is registered; 1 otherwise.
// No database is needed: the pool is lazy and the app is only built, never queried.
import { subscribe } from 'node:diagnostics_channel';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { buildApp } from '../apps/server/src/app.ts';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const FORBIDDEN_FIELDS = ['correct', 'correctIndex', 'answerKey'];

interface Operation {
  responses?: Record<string, unknown>;
  operationId?: string;
}
interface Doc {
  paths: Record<string, Record<string, Operation> & { 'x-registered-as'?: string }>;
  components?: { schemas?: Record<string, unknown> };
}

/** Every route (HEAD excluded: Fastify adds it to each GET) as "METHOD /fastify/:path". */
export async function registeredRoutes(): Promise<string[]> {
  const found = new Set<string>();
  subscribe('fastify.initialization', (message) => {
    const { fastify } = message as { fastify: FastifyInstance };
    fastify.addHook('onRoute', (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const m of methods) if (m !== 'HEAD') found.add(`${m} ${route.url}`);
    });
  });
  const sql = postgres('postgres://beh_app@127.0.0.1:1/none', { max: 1 });
  const app = await buildApp({
    sql,
    auth: {
      hmacKey: Buffer.alloc(32, 1),
      mailer: { sendOtp: async () => undefined },
      certKeys: { current: Buffer.alloc(32, 2) },
    },
  });
  await app.ready();
  await app.close();
  await sql.end({ timeout: 1 });
  return [...found].sort();
}

/** Documented operations in the registered form: {id} → :id, wildcard paths by x-registered-as. */
export function documentedRoutes(doc: Doc): string[] {
  const out: string[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    const url = (item['x-registered-as'] ?? path).replace(/\{([A-Za-z]+)\}/g, ':$1');
    for (const m of METHODS) if (item[m]) out.push(`${m.toUpperCase()} ${url}`);
  }
  return out.sort();
}

function hasKey(node: unknown, keys: readonly string[]): string | null {
  if (Array.isArray(node)) {
    for (const x of node) {
      const hit = hasKey(x, keys);
      if (hit) return hit;
    }
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (keys.includes(k)) return k;
      const hit = hasKey(v, keys);
      if (hit) return hit;
    }
  }
  return null;
}

/** Structural checks that need no schema validator: refs resolve, ids unique, no answer keys. */
export function lint(doc: Doc, raw: string): string[] {
  const problems: string[] = [];
  const schemas = doc.components?.schemas ?? {};
  for (const m of raw.matchAll(/"\$ref": "#\/components\/schemas\/([A-Za-z0-9]+)"/g)) {
    if (!((m[1] as string) in schemas)) problems.push(`unresolved $ref ${m[1]}`);
  }
  const ids = new Set<string>();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const m of METHODS) {
      const op = item[m];
      if (!op) continue;
      const where = `${m.toUpperCase()} ${path}`;
      if (!op.operationId || ids.has(op.operationId))
        problems.push(`${where}: missing or duplicate operationId`);
      ids.add(op.operationId ?? '');
      if (!op.responses || Object.keys(op.responses).length === 0)
        problems.push(`${where}: no responses`);
    }
  }
  const leak = hasKey(schemas, FORBIDDEN_FIELDS);
  if (leak) problems.push(`schemas expose the answer field "${leak}"`);
  return problems;
}

export async function check(
  file: string,
): Promise<{ missing: string[]; extra: string[]; problems: string[]; total: number }> {
  const raw = await readFile(file, 'utf8');
  const doc = JSON.parse(raw) as Doc;
  const registered = await registeredRoutes();
  const documented = documentedRoutes(doc);
  return {
    missing: registered.filter((r) => !documented.includes(r)),
    extra: documented.filter((r) => !registered.includes(r)),
    problems: lint(doc, raw),
    total: registered.length,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file =
    process.argv[2] ?? fileURLToPath(new URL('../docs/api/openapi.json', import.meta.url));
  const r = await check(file);
  for (const m of r.missing) console.error(`not documented: ${m}`);
  for (const x of r.extra) console.error(`documented but not registered: ${x}`);
  for (const p of r.problems) console.error(`invalid: ${p}`);
  const bad = r.missing.length + r.extra.length + r.problems.length;
  console.log(
    bad === 0 ? `openapi ok: ${r.total} routes documented` : `openapi check failed (${bad})`,
  );
  process.exitCode = bad === 0 ? 0 : 1;
}
