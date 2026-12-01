// T-25 (NFR-04, NFR-05, NFR-06; QUALITY exit criterion 4): the k6 scenarios. Run through
// `npm run test:load` (tests/load/run.ts), or directly:
//   k6 run -e SCENARIO=load|stress|spike -e BASE_URL=https://staging.example.sa tests/load/k6.js
// Sessions come from tests/load/.data/sessions.json (seed.ts, test-only). Each virtual user is
// one employee with its own client address (X-Forwarded-For, as the reverse proxy would send).
//   load   — 200 VUs for LOAD_DURATION (30m): the realistic mix, with think time.
//   stress — 400 VUs for STRESS_DURATION (8m): the same mix, twice the load.
//   spike  — far beyond capacity (SPIKE_VUS, no think time), then the load stops; a probe measures
//            how long until the service answers normally again (NFR-06: ≤ 60 s).
import { check, sleep } from 'k6';
import http from 'k6/http';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:3102';
const SCENARIO = __ENV.SCENARIO || 'load';
const SESSIONS = JSON.parse(open('./.data/sessions.json'));
const TRAINEES = SESSIONS.filter((s) => s.role === 'trainee');
const STAFF = SESSIONS.filter((s) => s.role !== 'trainee');

const serverErrors = new Rate('server_errors'); // any 5xx (503 from load shedding included)
const limited = new Rate('limited'); // 429
const shed = new Counter('shed_503');
const other5xx = new Counter('other_5xx'); // 5xx that is not load shedding (500, 502, 504…)
const noResponse = new Counter('no_response'); // client timeout or refused connection
const recovery = new Trend('recovery_seconds');

const SPIKE_HOLD = __ENV.SPIKE_HOLD || '90s';
const SCENARIOS = {
  load: {
    mix: {
      executor: 'ramping-vus',
      stages: [
        { duration: '1m', target: 200 },
        { duration: __ENV.LOAD_DURATION || '30m', target: 200 },
        { duration: '30s', target: 0 },
      ],
      exec: 'mix',
    },
  },
  stress: {
    mix: {
      executor: 'ramping-vus',
      stages: [
        { duration: '1m', target: 400 },
        { duration: __ENV.STRESS_DURATION || '8m', target: 400 },
        { duration: '30s', target: 0 },
      ],
      exec: 'mix',
    },
  },
  spike: {
    flood: {
      executor: 'ramping-vus',
      stages: [
        { duration: '20s', target: Number(__ENV.SPIKE_VUS || 1500) },
        { duration: SPIKE_HOLD, target: Number(__ENV.SPIKE_VUS || 1500) },
        { duration: '1s', target: 0 },
      ],
      gracefulRampDown: '5s',
      exec: 'flood',
    },
    probe: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      startTime: '115s', // 20 s ramp + 90 s hold + ramp-down: the moment the load stops
      maxDuration: '3m',
      exec: 'probe',
    },
  },
};

const API = { 'kind:api': ['p(95)<300'] };
const THRESHOLDS = {
  load: {
    'http_req_duration{kind:api}': API['kind:api'],
    'http_req_duration{kind:export}': ['p(95)<5000'],
    server_errors: ['rate<0.01'],
    limited: ['rate<0.001'],
    checks: ['rate>0.99'],
  },
  stress: {
    'http_req_duration{kind:export}': ['p(95)<5000'],
    server_errors: ['rate<0.01'],
    limited: ['rate<0.001'],
  },
  spike: { recovery_seconds: ['max<60'], other_5xx: ['count<1'] },
};

export const options = {
  scenarios: SCENARIOS[SCENARIO],
  thresholds: THRESHOLDS[SCENARIO],
  summaryTrendStats: ['min', 'med', 'avg', 'p(90)', 'p(95)', 'p(99)', 'max'],
  discardResponseBodies: false,
  setupTimeout: '2m',
};

const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
const think = (lo, hi) => sleep(lo + Math.random() * (hi - lo));
const uuid = () =>
  'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );

function params(s, kind, name) {
  return {
    headers: {
      cookie: `__Host-sid=${s.token}`,
      'content-type': 'application/json',
      'x-forwarded-for': `10.${(__VU >> 8) & 255}.${__VU & 255}.${1 + (s.bank % 200)}`,
    },
    tags: { kind, name },
    timeout: kind === 'export' ? '30s' : '15s',
  };
}

function record(res) {
  serverErrors.add(res.status >= 500 || res.status === 0);
  limited.add(res.status === 429);
  if (res.status === 503) shed.add(1);
  else if (res.status >= 500) other5xx.add(1);
  else if (res.status === 0) noResponse.add(1);
  return res;
}

const get = (s, path, name, kind = 'api') =>
  record(http.get(`${BASE}/api/v1${path}`, params(s, kind, name)));
const send = (s, method, path, body, name) =>
  record(
    http.request(method, `${BASE}/api/v1${path}`, JSON.stringify(body), params(s, 'api', name)),
  );
const json = (res) => (res.status === 200 || res.status === 201 ? res.json() : null);

function quiz(s) {
  const list = json(get(s, '/learn/units', 'units'));
  if (!list?.units.length) return;
  think(1, 3);
  const unit = json(get(s, `/learn/units/${pick(list.units).id}`, 'unit'));
  if (!unit || Math.random() > 0.35) return;
  think(3, 8);
  const answers = unit.questions.map((q) => ({
    questionId: q.id,
    version: q.version,
    answerIndex: Math.floor(Math.random() * q.options.length),
  }));
  const res = send(
    s,
    'POST',
    `/learn/units/${unit.id}/quiz-attempts`,
    { idemKey: uuid(), answers },
    'quiz',
  );
  check(res, { 'quiz stored': (r) => r.status === 201 });
}

function vocab(s) {
  const view = json(get(s, '/learn/vocab', 'vocab'));
  for (let i = 0; i < 2 && view?.next; i++) {
    think(1, 3);
    const r = send(
      s,
      'PUT',
      `/learn/vocab/${view.next}`,
      { known: Math.random() < 0.6 },
      'vocab-rate',
    );
    check(r, { 'card rated': (x) => x.status === 200 });
    view.next = json(r)?.next ?? null;
  }
}

function simulator(s) {
  const list = json(get(s, '/learn/scenarios', 'scenarios'));
  if (!list?.scenarios.length || Math.random() > 0.3) return;
  const id = pick(list.scenarios).id;
  const run = json(send(s, 'POST', `/learn/scenarios/${id}/runs`, {}, 'sim-run'));
  if (!run) return;
  for (const step of run.steps) {
    think(1, 3);
    const path = `/learn/scenarios/${id}/runs/${run.runId}/steps/${step.id}/check`;
    send(s, 'POST', path, { optionId: pick(step.options).id }, 'sim-check');
  }
  const res = send(
    s,
    'POST',
    `/learn/scenarios/${id}/attempts`,
    { idemKey: uuid(), runId: run.runId },
    'sim-attempt',
  );
  check(res, { 'run graded': (r) => r.status === 201 });
}

const WORDS = ['account', 'transfer', 'card', 'loan', 'help', 'balance', 'حساب', 'تحويل'];

function trainee(s) {
  check(get(s, '/learn/home', 'home'), { 'home 200': (r) => r.status === 200 });
  think(1, 4);
  const r = Math.random();
  if (r < 0.45) quiz(s);
  else if (r < 0.75) vocab(s);
  else simulator(s);
  think(1, 4);
  get(s, `/learn/phrases?q=${encodeURIComponent(pick(WORDS))}`, 'phrases');
}

const SORTS = ['name', 'branch', 'completion', 'average', 'before', 'after'];

function staff(s) {
  check(get(s, '/reports/summary', 'summary'), { 'summary 200': (r) => r.status === 200 });
  think(2, 6);
  const q = `sort=${pick(SORTS)}&dir=${pick(['asc', 'desc'])}&page=${1 + Math.floor(Math.random() * 3)}`;
  get(s, `/reports/trainees?${q}`, 'trainees');
  const r = Math.random();
  if (r < 0.06) {
    const res = get(s, '/reports/export?format=xlsx', 'export-xlsx', 'export');
    check(res, { 'xlsx 200': (x) => x.status === 200 });
  } else if (r < 0.09) {
    const res = get(s, '/reports/export?format=pdf&sort=completion', 'export-pdf', 'export');
    check(res, { 'pdf 200 or 422 (over 2,000 rows)': (x) => x.status === 200 || x.status === 422 });
  }
}

/** One employee's visit: 9 in 10 are trainees, 1 in 10 managers or bank admins. */
export function mix() {
  if (__VU % 10 === 0) staff(STAFF[(__VU / 10 + __ITER) % STAFF.length]);
  else trainee(TRAINEES[(__VU * 7 + __ITER * 13) % TRAINEES.length]);
  think(2, 6);
}

/** Beyond capacity: reads and writes back to back, no think time. */
export function flood() {
  const s = TRAINEES[(__VU * 7 + __ITER) % TRAINEES.length];
  get(s, '/learn/home', 'home');
  get(s, '/learn/units', 'units');
  send(s, 'PUT', `/learn/vocab/${uuid()}`, { known: true }, 'vocab-rate');
}

/** From the moment the flood stops: seconds until 10 requests in a row answer 200 again. */
export function probe() {
  const start = Date.now();
  let ok = 0;
  while (ok < 10 && Date.now() - start < 120_000) {
    const res = get(TRAINEES[ok], '/learn/home', 'probe');
    ok = res.status === 200 ? ok + 1 : 0;
    sleep(0.5);
  }
  recovery.add((Date.now() - start) / 1000);
}
