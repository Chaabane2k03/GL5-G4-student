#!/usr//env node
// Chaos / resilience scenario runner for GL5-G4-student (no npm dependencies).
//   node chaos-tester/server.js      ->  http://localhost:7070
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = process.env.PORT || 7070;
const U = {
  course: 'http://localhost:8084/course/api/courses',
  dept: 'http://localhost:8082/department/api/departments',
  student: 'http://localhost:8085/student/students/getAllStudents',
  enroll: 'http://localhost:8083/enrollment/Enrollment',
  courseProm: 'http://localhost:8084/course/actuator/prometheus',
};
const HEALTH = {
  'config-server': 'http://localhost:8071/actuator/health',
  'eureka-server': 'http://localhost:8761/actuator/health',
  'department-service': 'http://localhost:8082/department/actuator/health',
  'enrollment-service': 'http://localhost:8083/enrollment/actuator/health',
  'course-service': 'http://localhost:8084/course/actuator/health',
  'student-service': 'http://localhost:8085/student/actuator/health',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => {
  try { return execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (e) { throw new Error('docker ' + a.join(' ') + ' -> ' + (e.stderr || e.message).toString().trim()); }
};
async function req(url, { method = 'GET', body, timeout = 30000 } = {}) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      method, signal: AbortSignal.timeout(timeout),
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, ms: Date.now() - t0, text, json };
  } catch (e) { return { status: 0, ms: Date.now() - t0, text: String(e.cause?.code || e.message), json: undefined }; }
}
async function waitUp(url, secs = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < secs * 1000) {
    const r = await req(url, { timeout: 3000 });
    if (r.status === 200 && (!r.json || r.json.status === 'UP')) return Date.now() - t0;
    await sleep(1500);
  }
  return -1;
}
async function cbMetric() {
  const r = await req(U.courseProm, { timeout: 5000 });
  if (r.status !== 200) return 'metrics indisponibles';
  const states = r.text.split('\n').filter((l) => l.startsWith('resilience4j_circuitbreaker_state{') && l.includes('departmentService') && / 1\.0$/.test(l));
  const m = states[0] && states[0].match(/state="([a-z_]+)"/);
  return m ? m[1].toUpperCase() : 'inconnu';
}
let seq = 0;
const code = () => 'CH' + Date.now().toString(36).slice(-5) + (seq++);
async function deptId() {
  const r = await req(U.dept);
  const first = Array.isArray(r.json) ? r.json[0] : r.json?.content?.[0];
  return first?.id ?? first?.departmentId ?? first?.idDepartment ?? null;
}
const courseBody = (d) => ({ code: code(), title: 'chaos test', description: 'chaos', credits: 3, departmentId: d });
const created = []; // course ids to clean up

async function settle(d) { // ramène le disjoncteur à CLOSED avant un test
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const r = await req(U.course, { method: 'POST', body: courseBody(d) });
    if (r.json?.id) created.push(r.json.id);
    if ([200, 201].includes(r.status) && (await cbMetric()) === 'CLOSED') return;
    await sleep(1500);
  }
}
// ---- scenarios -------------------------------------------------------------
const S = [];
const add = (id, title, expect, run) => S.push({ id, title, expect, run });

add('baseline', '0. Etat de reference', 'Tous les services répondent UP', async (c) => {
  let ok = true;
  for (const [n, u] of Object.entries(HEALTH)) {
    const r = await req(u, { timeout: 5000 });
    c.log(`${n}: HTTP ${r.status} ${r.json?.status ?? ''} (${r.ms} ms)`);
    ok = ok && (r.status === 200 || (n === 'config-server' && r.status === 401));
  }
  const d = await deptId();
  c.log('departement de test: ' + (d ?? 'AUCUN (crée un département avant les scénarios)'));
  c.log('disjoncteur course->department: ' + await cbMetric());
  return ok && d != null ? c.pass('Stack saine') : c.fail('Un service est KO ou aucun département n\'existe');
});

add('dept-down', '1. Service département arrêté (indisponibilité)',
  'Retry x3 (500 ms) puis fallback -> 503 propre ; le disjoncteur s\'ouvre ; reprise automatique après redémarrage', async (c) => {
  const d = await deptId(); if (d == null) return c.fail('Pas de département');
  c.cleanup(() => docker('start', 'gl5-department-service'));
  docker('stop', 'gl5-department-service'); c.log('gl5-department-service arrêté');
  const first = await req(U.course, { method: 'POST', body: courseBody(d) });
  c.log(`1er appel: HTTP ${first.status} en ${first.ms} ms (attendu ~1 s = 3 tentatives x 500 ms)`);
  const lat = [];
  for (let i = 0; i < 10; i++) lat.push((await req(U.course, { method: 'POST', body: courseBody(d) })).ms);
  c.log('latences des 10 appels suivants: ' + lat.join(', ') + ' ms');
  const st = await cbMetric(); c.log('état du disjoncteur: ' + st);
  docker('start', 'gl5-department-service'); const up = await waitUp(HEALTH['department-service']);
  c.log(up < 0 ? 'département n\'est pas revenu UP' : `département revenu UP après ${Math.round(up / 1000)} s`);
    c.log('attente de la reprise (Eureka + disjoncteur), jusqu\'à 90 s');
  const tr = Date.now(); let ok;
  while (Date.now() - tr < 90000) {
    ok = await req(U.course, { method: 'POST', body: courseBody(d) });
    if (ok.json?.id) created.push(ok.json.id);
    if ([200, 201].includes(ok.status)) break;
    await sleep(3000);
  }
  c.log(`reprise: HTTP ${ok.status} après ${Math.round((Date.now() - tr) / 1000)} s ; disjoncteur: ${await cbMetric()}`);
  await settle(d);
  const good = first.status === 503 && st === 'OPEN' && [200, 201].includes(ok.status);
  return good ? c.pass('Fallback 503, disjoncteur OPEN puis refermé, reprise automatique') : c.fail('Comportement différent de l\'attendu (voir détails)');
});

add('dept-slow', '2. Réponse trop lente (> 5 s)',
  'readTimeout 5 s -> retry -> fallback 503 (pas de blocage infini)', async (c) => {
  const d = await deptId(); if (d == null) return c.fail('Pas de département');
  c.cleanup(() => docker('unpause', 'gl5-department-service'));
  await settle(d); // laisse un éventuel disjoncteur se refermer
  docker('pause', 'gl5-department-service'); c.log('gl5-department-service gelé (docker pause) = il accepte la connexion mais ne répond jamais');
  const r = await req(U.course, { method: 'POST', body: courseBody(d), timeout: 60000 });
  c.log(`HTTP ${r.status} après ${r.ms} ms`);
  docker('unpause', 'gl5-department-service');
  return r.status === 503 && r.ms >= 5000 && r.ms < 40000 ? c.pass(`Timeout détecté, 503 en ${Math.round(r.ms / 1000)} s`) : c.fail('Pas de 503 borné par le timeout');
});

add('net-error', '3. Erreur réseau (service injoignable)',
  'Erreur de connexion -> retry -> fallback 503', async (c) => {
  const d = await deptId(); if (d == null) return c.fail('Pas de département');
  const nets = Object.keys(JSON.parse(docker('inspect', 'gl5-department-service', '--format', '{{json .NetworkSettings.Networks}}')));
  const net = nets.find((n) => n.includes('gl5-net')) || nets[0];
  c.cleanup(() => docker('network', 'connect', net, 'gl5-department-service'));
  await settle(d)
  docker('network', 'disconnect', net, 'gl5-department-service'); c.log(`département déconnecté du réseau ${net}`);
  const r = await req(U.course, { method: 'POST', body: courseBody(d), timeout: 60000 });
  c.log(`HTTP ${r.status} après ${r.ms} ms`);
  docker('network', 'connect', net, 'gl5-department-service'); c.log('réseau rétabli');
  return r.status === 503 ? c.pass('Erreur réseau transformée en 503 propre') : c.fail('Réponse inattendue');
});

add('rate-limit', '4. Limiteur de débit (5 req/s)',
  'Au-delà de 5 appels/s : refus immédiat (fallback 503) sans surcharger le département', async (c) => {
  const d = await deptId(); if (d == null) return c.fail('Pas de département');
  await settle(d);
  const rs = await Promise.all(Array.from({ length: 15 }, () => req(U.course, { method: 'POST', body: courseBody(d) })));
  rs.forEach((r) => r.json?.id && created.push(r.json.id));
  const ok = rs.filter((r) => [200, 201].includes(r.status)).length, ko = rs.filter((r) => r.status === 503).length;
  c.log(`15 appels simultanés: ${ok} acceptés, ${ko} refusés (503)`);
  return ko > 0 && ok > 0 ? c.pass(`${ok} passent, ${ko} limités`) : c.fail('Aucune limitation observée');
});

add('db-down', '5. Base de données du département arrêtée puis relancée',
  'Erreurs pendant la panne ; reprise AUTOMATIQUE (pool Hikari) sans redémarrer le service', async (c) => {
  c.cleanup(() => docker('start', 'gl5-department-db'));
  await sleep(12000);
  const before = await req(U.dept); c.log(`avant: GET départements HTTP ${before.status}`);
  docker('stop', 'gl5-department-db'); c.log('gl5-department-db arrêtée');
  const during = await req(U.dept, { timeout: 40000 });
  c.log(`pendant: GET départements HTTP ${during.status} en ${during.ms} ms`);
  const health = await req(HEALTH['department-service'], { timeout: 10000 });
  c.log(`health du service: HTTP ${health.status} ${health.json?.status ?? ''}`);
  docker('start', 'gl5-department-db'); c.log('gl5-department-db relancée, le SERVICE n\'est pas redémarré');
  const t0 = Date.now(); let after;
  while (Date.now() - t0 < 120000) { after = await req(U.dept, { timeout: 10000 }); if (after.status === 200) break; await sleep(2000); }
  const dt = Math.round((Date.now() - t0) / 1000);
  c.log(`après: HTTP ${after.status} (rétabli en ${dt} s sans redémarrage du service)`);
  return during.status >= 500 && after.status === 200 ? c.pass(`Panne visible (${during.status}) puis auto-récupération en ${dt} s`)
    : c.fail(after.status === 200 ? 'La panne n\'a pas été détectée' : 'Pas de reprise automatique');
});

add('enroll-student-down', '6. Enrollment: student-service arrêté',
  'Idéalement fallback 503 ; le code actuel n\'a pas de Resilience4j côté enrollment', async (c) => {
  const sl = await req(U.student); const st = Array.isArray(sl.json) ? sl.json[0] : null;
  const cl = await req(U.course); const co = (Array.isArray(cl.json) ? cl.json : cl.json?.content)?.[0];
  const sid = st?.id ?? st?.idStudent ?? st?.studentId, cid = co?.id;
  if (sid == null || cid == null) return c.fail('Il faut au moins 1 étudiant et 1 cours existants');
  c.cleanup(() => docker('start', 'gl5-student-service'));
  docker('stop', 'gl5-student-service'); c.log('gl5-student-service arrêté');
  const body = { enrollmentDate: '2026-12-02', grade: 12.5, status: 'ACTIVE', studentId: sid, courseId: cid };
  const r = await req(U.enroll + '/createEnrollment', { method: 'POST', body, timeout: 60000 });
  c.log(`HTTP ${r.status} en ${r.ms} ms ; corps: ${r.text.slice(0, 160)}`);
  docker('start', 'gl5-student-service'); await waitUp(HEALTH['student-service']);
  return r.status === 503 ? c.pass('Fallback propre') : c.fail(`HTTP ${r.status}: pas de fallback 503 côté enrollment (écart à corriger)`);
});

const axonBody = (sid, cid) => ({ enrollmentId: 'chaos-' + Date.now() + '-' + (seq++), enrollmentDate: '2026-12-02', grade: 10, status: 'ACTIVE', studentId: sid, courseId: cid });
async function firstIds() {
  const sl = await req(U.student); const st = Array.isArray(sl.json) ? sl.json[0] : null;
  const cl = await req(U.course); const co = (Array.isArray(cl.json) ? cl.json : cl.json?.content)?.[0];
  return { sid: st?.id ?? st?.idStudent ?? st?.studentId, cid: co?.id };
}

add('axon-down', '7. Axon Server arrêté (CQRS)',
  'Les commandes Axon échouent proprement ; reconnexion automatique au retour', async (c) => {
  const { sid, cid } = await firstIds();
  if (sid == null || cid == null) return c.fail('Il faut au moins 1 étudiant et 1 cours existants');
  c.cleanup(() => docker('start', 'gl5-axon-server'));
  const b1 = axonBody(sid, cid);
  const ok1 = await req(U.enroll + '/axon', { method: 'POST', body: b1 }); c.log(`avant: POST /axon HTTP ${ok1.status}`);
  docker('stop', 'gl5-axon-server'); c.log('gl5-axon-server arrêté');
  const bad = await req(U.enroll + '/axon', { method: 'POST', body: axonBody(sid, cid), timeout: 40000 }); c.log(`pendant: HTTP ${bad.status} en ${bad.ms} ms`);
  docker('start', 'gl5-axon-server'); c.log('gl5-axon-server relancé');
  const t0 = Date.now(); let ok2, b2;
  while (Date.now() - t0 < 120000) { b2 = axonBody(sid, cid); ok2 = await req(U.enroll + '/axon', { method: 'POST', body: b2, timeout: 15000 }); if (ok2.status < 300) break; await sleep(3000); }
  c.log(`après: HTTP ${ok2.status} (${Math.round((Date.now() - t0) / 1000)} s)`);
  for (const b of [b1, b2]) await req(U.enroll + '/axon/' + b.enrollmentId, { method: 'DELETE', timeout: 5000 });
  return ok1.status < 300 && bad.status >= 400 && ok2.status < 300 ? c.pass('Erreur nette puis reconnexion automatique') : c.fail('Voir détails');
});

add('eureka-lb', '8. Découverte & répartition de charge (2 instances de course-service)',
  'Eureka voit 2 instances de course-service et les appels d\'enrollment sont répartis entre elles', async (c) => {
  const r = await req('http://localhost:8761/eureka/apps/COURSE-SERVICE', { timeout: 8000 });
  const n = ((r.text || '').match(/<instance>/g) || []).length;
  c.log(`COURSE-SERVICE: ${n} instance(s) dans Eureka`);
  if (n < 2) return c.fail('Une seule instance. Démarre la 2e (docker-compose.lb.yml, voir instructions) puis relance.');
  const hits = async (port) => {
    const m = await req(`http://localhost:${port}/course/actuator/prometheus`, { timeout: 5000 });
    if (m.status !== 200) return null;
    return m.text.split('\n').filter((l) => l.startsWith('http_server_requests_seconds_count') && l.includes('uri="/api/courses/{')).reduce((a, l) => a + Number(l.split(' ').pop()), 0);
  };
  const a0 = await hits(8084), b0 = await hits(8094);
  if (a0 == null || b0 == null) return c.fail('Métriques illisibles sur 8084 ou 8094 (2e instance publiée sur 8094 ?)');
  const { sid, cid } = await firstIds();
  if (sid == null || cid == null) return c.fail('Il faut au moins 1 étudiant et 1 cours existants');
  const ids = [];
  for (let i = 0; i < 12; i++) {
    const e = await req(U.enroll + '/createEnrollment', { method: 'POST', body: { enrollmentDate: '2026-12-02', grade: 11, status: 'ACTIVE', studentId: sid, courseId: cid } });
    if (typeof e.json === 'number') ids.push(e.json);
    await sleep(350); // reste sous la limite de 5 req/s
  }
  const a1 = await hits(8084), b1 = await hits(8094);
  for (const id of ids) await req(U.enroll + '/deleteEnrollment/' + id, { method: 'DELETE', timeout: 5000 });
  c.log(`${ids.length} inscriptions créées. Appels reçus par instance 1: +${a1 - a0}, instance 2: +${b1 - b0}`);
  return a1 > a0 && b1 > b0 ? c.pass('Charge répartie entre les 2 instances') : c.fail('Tout le trafic est allé sur une seule instance');
});

// ---- runner / HTTP ---------------------------------------------------------
let busy = false;
async function runScenario(s, send) {
  const cleanups = []; const c = {
    log: (m) => send({ type: 'log', id: s.id, msg: m }),
    cleanup: (f) => cleanups.push(f),
    pass: (m) => ({ ok: true, msg: m }), fail: (m) => ({ ok: false, msg: m }),
  };
  send({ type: 'start', id: s.id });
  let res; const t0 = Date.now();
  try { res = await s.run(c); } catch (e) { res = { ok: false, msg: 'Erreur: ' + e.message }; }
  for (const f of cleanups.reverse()) { try { f(); } catch { /* already restored */ } }
  send({ type: 'end', id: s.id, ok: res.ok, msg: res.msg, ms: Date.now() - t0 });
}
http.createServer(async (rq, rs) => {
  const url = new URL(rq.url, 'http://x');
  if (url.pathname === '/') { rs.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return rs.end(fs.readFileSync(path.join(__dirname, 'index.html'))); }
  if (url.pathname === '/api/scenarios') { rs.writeHead(200, { 'content-type': 'application/json' }); return rs.end(JSON.stringify(S.map(({ id, title, expect }) => ({ id, title, expect })))); }
  if (url.pathname === '/api/run') {
    if (busy) { rs.writeHead(409); return rs.end('Un test est déjà en cours'); }
    busy = true;
    rs.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (o) => rs.write('data: ' + JSON.stringify(o) + '\n\n');
    const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean);
    try {
      for (const s of S.filter((x) => !ids.length || ids.includes(x.id))) await runScenario(s, send);
      for (const id of created.splice(0)) await req(U.course + '/' + id, { method: 'DELETE', timeout: 5000 });
    } finally { busy = false; send({ type: 'done' }); rs.end(); }
    return;
  }
  rs.writeHead(404); rs.end();
}).listen(PORT, () => console.log('Chaos tester: http://localhost:' + PORT));