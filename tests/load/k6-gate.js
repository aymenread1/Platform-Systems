// T-27 (quality gate evidence; TEST-ONLY): two extra k6 scenarios on top of k6.js, run through
// `LOAD_SCRIPT=tests/load/k6-gate.js LOAD_SCENARIOS=soak|break npm run test:load`.
//   soak  — the realistic k6.js mix at the expected load (200 VUs) for SOAK_DURATION (60m), to
//           find leaks (Node RSS and PostgreSQL connections are sampled outside k6).
//   break — ramp-to-break: VUs step up every BREAK_STEP (80s) with no think time; every request is
//           tagged with its step, so the summary holds p95, error rate and requests per step.
//           Then a probe measures recovery. Quiz 201s are counted for the data-integrity check.
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Rate, Trend } from 'k6/metrics';
import { mix } from './k6.js';

export { mix };

const BASE = __ENV.BASE_URL || 'http://localhost:3102';
const SCENARIO = __ENV.SCENARIO || 'soak';
const SESSIONS = JSON.parse(open('./.data/sessions.json'));
const TRAINEES = SESSIONS.filter((s) => s.role === 'trainee');
const STAFF = SESSIONS.filter((s) => s.role !== 'trainee');

const STEPS = (__ENV.BREAK_STEPS || '50,100,200,300,400,600,800,1000').split(',').map(Number);
const STEP_S = Number(__ENV.BREAK_STEP_SECONDS || 80);
const errors = new Rate('errors'); // 5xx, 429 or no response
const recovery = new Trend('recovery_seconds');

const stages = [];
for (const target of STEPS)
  stages.push({ duration: '10s', target }, { duration: `${STEP_S - 10}s`, target });
stages.push({ duration: '1s', target: 0 });

const breakThresholds = {
  recovery_seconds: ['max<60'],
  'http_reqs{name:quiz,status:201}': ['count>=0'],
  'http_reqs{name:quiz,status:503}': ['count>=0'],
  'http_reqs{name:quiz,status:0}': ['count>=0'],
  'http_reqs{name:quiz}': ['count>=0'],
  'http_reqs{status:200}': ['count>=0'],
  'http_reqs{status:201}': ['count>=0'],
  'http_reqs{status:409}': ['count>=0'],
  'http_reqs{status:429}': ['count>=0'],
  'http_reqs{status:500}': ['count>=0'],
  'http_reqs{status:503}': ['count>=0'],
  'http_reqs{status:0}': ['count>=0'],
};
STEPS.forEach((_, i) => {
  breakThresholds[`http_req_duration{kind:api,stage:s${i + 1}}`] = ['p(95)<300'];
  breakThresholds[`errors{stage:s${i + 1}}`] = ['rate<0.01'];
  breakThresholds[`http_reqs{stage:s${i + 1}}`] = ['count>=0'];
});

const SCENARIOS = {
  soak: {
    mix: {
      executor: 'ramping-vus',
      stages: [
        { duration: '1m', target: 200 },
        { duration: __ENV.SOAK_DURATION || '60m', target: 200 },
        { duration: '30s', target: 0 },
      ],
      exec: 'mix',
    },
  },
  break: {
    ramp: { executor: 'ramping-vus', stages, gracefulRampDown: '5s', exec: 'ramp' },
    probe: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      startTime: `${STEPS.length * STEP_S + 6}s`,
      maxDuration: '3m',
      exec: 'probe',
    },
  },
};

const THRESHOLDS = {
  soak: {
    'http_req_duration{kind:api}': ['p(95)<300'],
    'http_req_duration{kind:export}': ['p(95)<5000'],
    server_errors: ['rate<0.01'],
    limited: ['rate<0.001'],
    checks: ['rate>0.99'],
  },
  break: breakThresholds,
};

export const options = {
  scenarios: SCENARIOS[SCENARIO],
  thresholds: THRESHOLDS[SCENARIO],
  summaryTrendStats: ['min', 'med', 'avg', 'p(90)', 'p(95)', 'p(99)', 'max'],
  setupTimeout: '2m',
};

const uuid = () =>
  'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );

function req(s, method, path, body, name) {
  const res = http.request(method, `${BASE}/api/v1${path}`, body ? JSON.stringify(body) : null, {
    headers: {
      cookie: `__Host-sid=${s.token}`,
      'content-type': 'application/json',
      'x-forwarded-for': `10.${(__VU >> 8) & 255}.${__VU & 255}.${1 + (s.bank % 200)}`,
    },
    tags: { kind: 'api', name },
    timeout: '15s',
  });
  errors.add(res.status >= 500 || res.status === 429 || res.status === 0);
  return res;
}
const json = (res) => (res.status === 200 || res.status === 201 ? res.json() : null);

/** One no-think-time visit; the step tag comes from the elapsed test time. */
export function ramp() {
  const step = Math.min(
    Math.floor(exec.instance.currentTestRunDuration / 1000 / STEP_S),
    STEPS.length - 1,
  );
  exec.vu.metrics.tags.stage = `s${step + 1}`;
  if (__VU % 10 === 0) {
    const s = STAFF[__VU % STAFF.length];
    req(s, 'GET', '/reports/summary', null, 'summary');
    req(s, 'GET', `/reports/trainees?sort=name&dir=asc&page=${1 + (__ITER % 3)}`, null, 'trainees');
    return;
  }
  const s = TRAINEES[__VU % TRAINEES.length];
  req(s, 'GET', '/learn/home', null, 'home');
  const list = json(req(s, 'GET', '/learn/units', null, 'units'));
  if (!list?.units.length) return;
  const unit = json(
    req(s, 'GET', `/learn/units/${list.units[__ITER % list.units.length].id}`, null, 'unit'),
  );
  if (!unit) return;
  const answers = unit.questions.map((q) => ({
    questionId: q.id,
    version: q.version,
    answerIndex: 0,
  }));
  const res = req(
    s,
    'POST',
    `/learn/units/${unit.id}/quiz-attempts`,
    { idemKey: uuid(), answers },
    'quiz',
  );
  check(res, { 'quiz 201 or 503': (r) => r.status === 201 || r.status === 503 });
  const vocab = json(req(s, 'GET', '/learn/vocab', null, 'vocab'));
  if (vocab?.next) req(s, 'PUT', `/learn/vocab/${vocab.next}`, { known: true }, 'vocab-rate');
}

/** From the moment the load stops: seconds until 10 requests in a row answer 200 again. */
export function probe() {
  exec.vu.metrics.tags.stage = 'probe';
  const start = Date.now();
  let ok = 0;
  while (ok < 10 && Date.now() - start < 120_000) {
    const res = req(TRAINEES[ok], 'GET', '/learn/home', null, 'probe');
    ok = res.status === 200 ? ok + 1 : 0;
    sleep(0.5);
  }
  recovery.add((Date.now() - start) / 1000);
}
