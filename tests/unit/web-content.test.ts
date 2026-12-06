// T-23 / FR-21 (editor UI): the content clients against a fake fetch (URL, method, body, 204,
// malformed answers, 409 types), list query strings, status badges, the form ↔ body conversion
// for every kind (round trip), option add/remove at 2 and 6 with the correct answer kept, and
// the Arabic field messages of checkBody at the FR-21 boundaries (text 500/501, options 1/2/6/7,
// option length 300/301, weight 0/1/5/6, step grade and feedback).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONTENT_CAP,
  CONTENT_HAS_CHILDREN,
  CONTENT_INVALID,
  CONTENT_KINDS,
  CONTENT_PARENT_UNPUBLISHED,
  CONTENT_POOL,
  CONTENT_STALE,
  CONTENT_STATE,
  SLUG_TAKEN,
} from '@beh/shared';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import * as cl from '../../apps/web/src/lib/content.ts';
import * as cf from '../../apps/web/src/lib/content-form.ts';
import { opts, question, s, stepOpts, VALID } from './content-fixtures.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const DETAIL = {
  id: ID,
  kind: 'quiz_q',
  parentId: ID,
  position: 1,
  versions: [{ version: 1, status: 'draft', createdAt: 'x', publishedAt: null }],
  version: 1,
  status: 'draft',
  body: VALID.quiz_q,
  preview: { text: 't', options: ['a', 'b'] },
};

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const type = status >= 400 ? 'application/problem+json' : 'application/json';
    const payload = status === 204 ? null : JSON.stringify(body);
    return new Response(payload, { status, headers: { 'content-type': type } });
  };
  return { calls, fetchImpl };
}

test('FR-21: clients — URL, method and body of every call; answers validated', async () => {
  const cases: Array<[string, string, unknown, (x: FetchLike) => Promise<unknown>]> = [
    [
      `/api/v1/platform/content/quiz_q/${ID}`,
      'GET',
      undefined,
      (x) => cl.getContent('quiz_q', ID, undefined, x),
    ],
    [
      `/api/v1/platform/content/quiz_q/${ID}?version=2`,
      'GET',
      undefined,
      (x) => cl.getContent('quiz_q', ID, 2, x),
    ],
    [
      '/api/v1/platform/content/quiz_q',
      'POST',
      { parentId: ID, body: { a: 1 } },
      (x) => cl.createContent('quiz_q', ID, { a: 1 }, x),
    ],
    [
      `/api/v1/platform/content/quiz_q/${ID}`,
      'PUT',
      { body: { a: 1 } },
      (x) => cl.saveContent('quiz_q', ID, { a: 1 }, x),
    ],
    [
      '/api/v1/platform/content/publish',
      'POST',
      { id: ID, version: 3 },
      (x) => cl.publishContent(ID, 3, x),
    ],
    [
      `/api/v1/platform/content/quiz_q/${ID}/archive`,
      'POST',
      undefined,
      (x) => cl.archiveContent('quiz_q', ID, x),
    ],
  ];
  for (const [url, method, body, run] of cases) {
    const f = fake(200, DETAIL);
    const out = (await run(f.fetchImpl)) as { ok: boolean };
    assert.equal(out.ok, true, url);
    assert.deepEqual([f.calls[0]?.url, f.calls[0]?.init.method], [url, method]);
    assert.deepEqual(
      body === undefined ? undefined : JSON.parse(String(f.calls[0]?.init.body)),
      body,
    );
  }
  const bad = fake(200, { ...DETAIL, kind: 'nope' });
  assert.deepEqual(await cl.getContent('quiz_q', ID, undefined, bad.fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });
  const list = fake(200, { items: [], total: 0 });
  await cl.listContent('step', { status: 'draft', parent: ID, offset: 40 }, list.fetchImpl);
  assert.equal(
    list.calls[0]?.url,
    `/api/v1/platform/content/step?status=draft&parent=${ID}&offset=40&limit=20`,
  );
});

test('FR-21: delete draft — 204 → ok; 409 passes the type on', async () => {
  const ok = fake(204, null);
  assert.deepEqual(await cl.deleteDraft('term', ID, ok.fetchImpl), { ok: true, value: null });
  assert.equal(ok.calls[0]?.init.method, 'DELETE');
  const no = fake(409, { type: CONTENT_STATE });
  assert.deepEqual(await cl.deleteDraft('term', ID, no.fetchImpl), {
    ok: false,
    error: { kind: 'conflict', type: CONTENT_STATE },
  });
});

test('FR-21: list query — empty filters left out, limit always set', () => {
  assert.equal(cl.listQuery({ status: '', parent: '', offset: 0 }), 'limit=20');
  assert.equal(
    cl.listQuery({ status: 'archived', parent: '', offset: 0 }, 5),
    'status=archived&limit=5',
  );
});

test('FR-21: badges — published, draft waiting, both, archived', () => {
  const b = (
    latestVersion: number,
    latestStatus: 'draft' | 'published' | 'archived',
    pub: number | null,
  ) =>
    cl
      .badges({ latestVersion, latestStatus, publishedVersion: pub })
      .map((x) => `${x.tone}:${x.text}`);
  assert.deepEqual(b(1, 'draft', null), ['warn:مسودة · نسخة 1']);
  assert.deepEqual(b(2, 'published', 2), ['ok:منشور · نسخة 2']);
  assert.deepEqual(b(3, 'draft', 2), ['ok:منشور · نسخة 2', 'warn:مسودة · نسخة 3']);
  assert.deepEqual(b(2, 'archived', null), ['off:مؤرشف']);
});

test('FR-21: every content 409 has its own Arabic text; others fall back to the admin text', () => {
  const types = [
    CONTENT_STATE,
    CONTENT_STALE,
    CONTENT_CAP,
    CONTENT_POOL,
    CONTENT_PARENT_UNPUBLISHED,
    CONTENT_HAS_CHILDREN,
    CONTENT_INVALID,
  ];
  const texts = types.map((type) => cl.contentErrorText({ kind: 'conflict', type }));
  assert.equal(new Set(texts).size, types.length);
  for (const t of texts) assert.match(t, /[؀-ۿ]/);
  assert.match(cl.contentErrorText({ kind: 'conflict', type: SLUG_TAKEN }), /المعرّف/);
  assert.notEqual(cl.contentErrorText({ kind: 'network' }), '');
});

test('FR-21: form ↔ body round trip for every kind (valid bodies stay equal)', () => {
  for (const kind of CONTENT_KINDS) {
    const body = cf.toBody(kind, cf.toDraft(kind, VALID[kind]));
    assert.deepEqual(body, VALID[kind], kind);
    assert.deepEqual(cl.checkBody(kind, body), { ok: true, value: body }, kind);
  }
  const noListen = cf.toBody(
    'placement_q',
    cf.toDraft('placement_q', { ...VALID.placement_q, listen: '' }),
  );
  assert.equal('listen' in noListen, false, 'an empty listen text is left out');
  const odd = cf.toDraft('step', { prompt: 'x', options: [null, 'text'], correct: 'x' });
  assert.deepEqual([odd.options.length, odd.correct, odd.options[1]?.text], [2, 0, 'text']);
});

test('FR-21: empty drafts — 2 options (step: one excellent), defaults, ids only on steps', () => {
  for (const kind of CONTENT_KINDS) {
    const d = cf.emptyDraft(kind);
    const n = cf.isQuestion(kind) || kind === 'step' ? 2 : 0;
    assert.equal(d.options.length, n, kind);
    assert.ok(
      d.options.every((o) => (kind === 'step' ? /^[0-9a-f-]{36}$/.test(o.id) : o.id === '')),
    );
  }
  assert.equal(cf.emptyDraft('step').options[0]?.grade, '2');
  assert.deepEqual(
    [cf.emptyDraft('final_q').fields.level, cf.emptyDraft('quiz_q').fields.weight],
    ['B1', '1'],
  );
});

test('FR-21: options — add up to 6, remove down to 2, the correct answer follows its option', () => {
  let d = cf.toDraft('quiz_q', question({ options: opts(2), correct: 1 }));
  assert.equal(cf.removeOption(d, 0), d, 'never below 2');
  for (let i = 0; i < 6; i++) d = cf.addOption('quiz_q', d);
  assert.equal(d.options.length, 6, 'never above 6');
  assert.equal(cf.removeOption(d, 0).correct, 0, 'shifted down');
  assert.equal(cf.removeOption(d, 1).correct, 0, 'the correct one removed → first');
  assert.equal(cf.removeOption(d, 4).correct, 1, 'unchanged');
  assert.equal(cf.setOption(d, 2, { text: 'new' }).options[2]?.text, 'new');
});

test('FR-21: checkBody — Arabic message per failing field at the FR-21 boundaries', () => {
  const errs = (kind: Parameters<typeof cl.checkBody>[0], body: object) => {
    const out = cl.checkBody(kind, body);
    return out.ok ? {} : out.errors;
  };
  assert.deepEqual(Object.keys(errs('quiz_q', question({ text: s(500) }))), []);
  assert.match(errs('quiz_q', question({ text: s(501) })).text ?? '', /500/);
  assert.ok(errs('quiz_q', question({ options: opts(1), correct: 0 })).options);
  assert.ok(errs('quiz_q', question({ options: opts(7), correct: 0 })).options);
  assert.deepEqual(errs('quiz_q', question({ options: opts(6), correct: 5 })), {});
  assert.match(errs('quiz_q', question({ options: ['a', s(301)] }))['opt-1'] ?? '', /الخيار 2/);
  assert.deepEqual(errs('quiz_q', question({ options: ['a', s(300)], correct: 0 })), {});
  for (const [w, bad] of [
    [0, true],
    [1, false],
    [5, false],
    [6, true],
  ] as const) {
    assert.equal('weight' in errs('quiz_q', question({ weight: w })), bad, `weight ${w}`);
  }
  assert.ok(errs('quiz_q', question({ correct: 3 })).correct);
  const [o1, o2] = stepOpts(2) as unknown as [Record<string, unknown>, Record<string, unknown>];
  const step = (o: object[]) => ({ prompt: 'Hi', options: o });
  assert.match(errs('step', step([o1, { ...o2, grade: 5 }]))['grade-1'] ?? '', /الدرجة/);
  assert.match(errs('step', step([o1, { ...o2, feedback_ar: '' }]))['fb-1'] ?? '', /التعليق/);
  assert.ok(errs('step', step([{ ...o1, grade: 0 }, o2])).options, 'no excellent option');
  assert.equal(cl.messageOf('zzz'), 'تحقّق من هذا الحقل.');
  assert.equal(cl.fieldOf([]), '');
});
