'use strict';
const assert = require('node:assert/strict');
const core = require('../web/core.js');
const agents = require('../web/agents.js');

let n = 0;
const id = () => (++n).toString(16).padStart(32, '0');
const NOW = Date.parse('2026-12-02T03:00:00Z'); // 12/2 12:00 KST, 근무일 2026-12-02
const iso = daysAgo => new Date(NOW - daysAgo * 86400000).toISOString();
const base = { content: '', author: '테스터', status: 'todo', pinned: false, deleted: false };
const ev = (noteId, daysAgo, note, parents = []) => ({ schema: 1, id: id(), noteId, parents, at: iso(daysAgo), note: { ...base, ...note } });

const eq = (title, cycle, extra = {}) => ({ noteId: id(), note: { title, category: '장비', group: '호흡보호장비', cycle, ...extra } });
const E1 = eq('공기호흡기 1호', 30, { code: 'A-1' }), E2 = eq('공기호흡기 2호', 30), E3 = eq('소화기 3호', 30), E4 = eq('절단기', 30), E5 = eq('구조로프', 30);
const events = [];
for (const e of [E1, E2, E3, E4, E5]) events.push(ev(e.noteId, 60, e.note));
const sheet = (daysAgo, date, results) => ev(id(), daysAgo, { title: '점검표 ' + date, category: '점검', date, results });
events.push(sheet(40, '2026-10-23', [{ e: E1.noteId, r: '정상' }])); // 기한 11/22 → 10일 지남 (warn)
events.push(sheet(2, '2026-11-30', [{ e: E2.noteId, r: '이상', m: '압력 저하' }])); // urgent
events.push(sheet(1, '2026-12-01', [{ e: E3.noteId, r: '수리' }])); // warn
events.push(sheet(20, '2026-11-12', [{ e: E4.noteId, r: '정상' }])); // 기한 12/12 정상
// E5 한 번도 점검 안 함 (1건 → info)

const H = id(), H2 = id();
events.push(ev(H, 8, { title: '펌프차 소모품 확인', category: '인수인계' })); // 9일째 → urgent
events.push(ev(H2, 0.2, { title: '오늘 새 항목', category: '인수인계' }));

const M = id(), M2 = id();
events.push(ev(M, 10, { title: '훈련 계획 회신', category: '업무 메모' })); // 10일 → info
events.push(ev(M2, 20, { title: '규정 개정 공지', category: '공지사항', status: 'done', pinned: true })); // pinned-done
const C = id(), c1 = ev(C, 3, { title: '충돌 메모', category: '업무 메모' }), c2 = ev(C, 2, { title: '충돌 메모 A', category: '업무 메모' }, [c1.id]), c3 = ev(C, 2, { title: '충돌 메모 B', category: '업무 메모' }, [c1.id]);
c3.at = new Date(NOW - 2 * 86400000 + 1000).toISOString();
events.push(c1, c2, c3);

for (const [d, kind, title] of [['2026-12-03', '휴가', '김소방'], ['2026-12-03', '휴가', '이구조'], ['2026-12-02', '훈련', '합동 화재진압']])
  events.push(ev(id(), 5, { title, category: '일정', kind, date: d }));

const notes = core.buildNotes(events);
const res = agents.runAll(core, { notes, rotating: true, now: NOW });
const keys = a => res[a].findings.map(f => f.severity + ' ' + f.title);

// 장비
const eqf = res.equipment.findings;
assert.equal(eqf[0].severity, 'urgent');
assert.match(eqf[0].title, /공기호흡기 2호.*이상/);
assert.ok(eqf.some(f => f.severity === 'warn' && /소화기 3호.*수리/.test(f.title)));
assert.ok(eqf.some(f => f.severity === 'warn' && /공기호흡기 1호.*10일 지남/.test(f.title)), keys('equipment').join('\n'));
assert.ok(eqf.some(f => /한 번도 점검하지 않은 장비 1건/.test(f.title)));
assert.ok(!eqf.some(f => /절단기/.test(f.title)), '정상·기한 여유 장비는 보고하지 않음');
assert.deepEqual(eqf[0].propose, { type: 'handover', title: '장비 이상 확인: 공기호흡기 2호' });
// 인수인계
assert.equal(res.handover.findings.length, 1, keys('handover').join('\n'));
assert.match(res.handover.findings[0].title, /펌프차 소모품 확인 — 9일째 이월/);
assert.equal(res.handover.findings[0].severity, 'urgent');
// 근무 브리핑
assert.match(res.duty.brief, /오늘\(12\/2\(수\)\) 근무: [123]팀/);
assert.match(res.duty.brief, /내일\[[123]팀\] 휴가 (김소방|이구조), 휴가 (김소방|이구조)/);
assert.ok(res.duty.findings.some(f => /12\/3\(목\) 휴가 2명 겹침/.test(f.title) && f.severity === 'warn'), keys('duty').join('\n'));
assert.ok(res.duty.findings.some(f => /오늘 훈련 합동 화재진압/.test(f.title)));
// 메모
const mf = res.memo.findings;
assert.equal(mf[0].severity, 'urgent');
assert.match(mf[0].title, /동시에 수정/);
assert.ok(mf.some(f => /훈련 계획 회신.*미처리 10일째/.test(f.title)));
assert.ok(mf.some(f => /규정 개정 공지.*상단 고정/.test(f.title)));
// 오류 격리 + 상한
assert.equal(agents.runAll(core, { notes: [], rotating: false, now: NOW }).equipment.findings.length, 0);
const many = [];
for (let i = 0; i < 30; i++) many.push(ev(id(), 30, { title: 'M' + i, category: '업무 메모' }));
const capped = agents.runAll(core, { notes: core.buildNotes(many), now: NOW }).memo.findings;
assert.equal(capped.length, 12);
assert.match(capped[11].title, /그 밖에 19건/);

// 보고서 가져오기
const good = agents.parseReport(JSON.stringify({ schema: 1, agent: { name: 'Claude 야간 점검', model: 'claude-sonnet-5-5' }, createdAt: '2026-12-02T01:00:00Z', summary: '요약', findings: [{ severity: 'warn', title: '<img src=x onerror=alert(1)>', propose: { type: 'handover', title: '확인' } }, { severity: '엉뚱', title: 'b' }] }));
assert.ok(good.report, good.error);
assert.equal(good.report.findings[1].severity, 'info');
assert.equal(good.report.findings[0].propose.title, '확인');
assert.ok(agents.parseReport('not json').error);
assert.ok(agents.parseReport('{"schema":2}').error);
assert.ok(agents.parseReport(JSON.stringify({ schema: 1, agent: { name: 'x' }, createdAt: 'zzz', findings: [] })).error);
assert.ok(agents.parseReport(JSON.stringify({ schema: 1, agent: { name: 'x' }, createdAt: '2026-12-02T01:00:00Z', findings: [{ severity: 'warn' }] })).error);

// 저장소: 중복 기록 방지·스누즈
const mem = new Map();
const store = { get: k => mem.get(k) || '', set: (k, v) => mem.set(k, v) };
const l1 = agents.appendLog(store, res, false, NOW);
const l2 = agents.appendLog(store, res, false, NOW + 15000);
assert.equal(l1.length, 4);
assert.equal(l2.length, 4, '결과가 같으면 기록을 늘리지 않음');
assert.equal(agents.appendLog(store, res, true, NOW + 20000).length, 8, '수동 실행은 항상 기록');
agents.dismiss(store, 'equipment:x', NOW);
assert.ok(agents.loadDismissed(store, NOW + 1000)['equipment:x']);
assert.equal(agents.loadDismissed(store, NOW + 25 * 3600000)['equipment:x'], undefined);
console.log('agents.test.js OK');
