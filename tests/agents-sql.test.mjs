// agent_setup.sql 을 실제 Postgres(PGlite, WASM)에서 실행해 보는 테스트.
// 에이전트 대시보드 서버 기능(supabase/migrations/0.14.0-agents.sql)을 PGlite(실제 Postgres, WASM)에서 시험합니다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const dir = process.argv[2] || process.cwd();
const require = createRequire(path.join(path.resolve(dir), 'x.js'));
const { PGlite } = require('@electric-sql/pglite');
const sql = fs.readFileSync(new URL('../supabase/migrations/0.14.0-agents.sql', import.meta.url), 'utf8');

const db = new PGlite();
// 최소한의 Supabase 흉내: 역할, auth.uid(), 구성원 표와 serotonin_my_dept() (실제 서버의 정의를 그대로 옮김)
await db.exec(`
  create role anon nologin; create role authenticated nologin;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create table serotonin_test_members (user_id uuid primary key, joined_at timestamptz default now(), dept text, name text);
  create function serotonin_my_dept() returns text language sql stable security definer set search_path to '' as $$ select dept from public.serotonin_test_members where user_id = auth.uid(); $$;
  grant usage on schema public, auth to anon, authenticated;
  insert into serotonin_test_members (dept, user_id) values ('A', '00000000-0000-0000-0000-00000000000a'), ('A', '00000000-0000-0000-0000-0000000000a2'), ('B', '00000000-0000-0000-0000-00000000000b');
`);
await db.exec(sql);
await db.exec(sql); // 멱등

const A = '00000000-0000-0000-0000-00000000000a', A2 = '00000000-0000-0000-0000-0000000000a2', B = '00000000-0000-0000-0000-00000000000b';
async function as(uid, fn) {
  await db.exec(`set role authenticated; select set_config('test.uid', '${uid || ''}', false)`);
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const q = (text, params) => db.query(text, params);
const rpc = async (name, ...args) => (await q(`select ${name}(${args.map((_, i) => '$' + (i + 1)).join(',')}) as r`, args)).rows[0].r;
const fails = async (fn, re) => { try { await fn(); } catch (e) { assert.match(e.message, re); return e; } assert.fail('오류가 나야 함: ' + re); };

const now = Date.now();
const report = (extra = {}) => ({ schema: 1, agent: { id: 'Claude Night', name: 'Claude 야간 점검', model: 'claude-sonnet-5-5' }, createdAt: new Date(now - 60000).toISOString(), summary: '요약', findings: [{ severity: 'warn', title: '확인할 일', detail: '상세', key: 'k1', propose: { type: 'handover', title: '인수인계 제안' } }], ...extra });

// 구성원이 아니면 모두 거부
await as('', () => fails(() => rpc('serotonin_agent_reports_list'), /Not a member/));
await as('00000000-0000-0000-0000-0000000000ff', () => fails(() => rpc('serotonin_agent_report_submit', report()), /Not a member/));
// anon 은 함수 실행 불가, 표 직접 접근 불가
await db.exec('set role anon');
await fails(() => rpc('serotonin_agent_reports_list'), /permission denied/);
await db.exec('reset role');
await as(A, () => fails(() => q('select * from serotonin_agent_reports'), /permission denied/));
await as(A, () => fails(() => q('insert into serotonin_agent_state values ($1,$2,$3,null,$4)', ['A', 'x', 'approved', A]), /permission denied/));

// 올리기 → 정리된 형태로 저장, 목록에서 보임
const stored = await as(A, () => rpc('serotonin_agent_report_submit', report()));
assert.deepEqual(stored, { stored: true, agent_id: 'claude-night', findings: 1 });
const list = await as(A2, () => rpc('serotonin_agent_reports_list')); // 같은 부서 다른 사람도 봄
assert.equal(list.length, 1);
assert.equal(list[0].agent_name, 'Claude 야간 점검');
assert.equal(list[0].findings[0].propose.title, '인수인계 제안');
assert.equal(list[0].dept_id, undefined, '부서 id·올린 사람은 노출하지 않음');
assert.equal(list[0].submitted_by, undefined);
// 다른 부서에는 안 보임
assert.deepEqual(await as(B, () => rpc('serotonin_agent_reports_list')), []);
// 같은 보고서를 다시 올려도 중복 저장 없음
assert.equal((await as(A, () => rpc('serotonin_agent_report_submit', report()))).stored, false);
assert.equal((await q('select count(*)::int n from serotonin_agent_reports')).rows[0].n, 1);

// 정리(sanitize): 잘못된 severity→info, 제목 없는 항목 버림, 길이 제한, propose 는 handover 만
const dirty = report({
  createdAt: new Date(now - 30000).toISOString(),
  agent: { name: '  다른 에이전트  ' },
  findings: [
    { severity: '엉뚱', title: 'b'.repeat(300), detail: 'd'.repeat(900), propose: { type: 'delete-everything', title: 'x' } },
    { severity: 'urgent', title: '   ' },
    'not an object',
    { title: '<img src=x onerror=alert(1)>' },
  ],
});
const res = await as(A, () => rpc('serotonin_agent_report_submit', dirty));
assert.equal(res.findings, 2);
const row = (await q(`select * from serotonin_agent_reports where agent_id = $1`, [res.agent_id])).rows[0];
assert.equal(row.agent_name, '다른 에이전트');
assert.equal(row.findings[0].severity, 'info');
assert.equal(row.findings[0].title.length, 120);
assert.equal(row.findings[0].detail.length, 400);
assert.equal(row.findings[0].propose, undefined);
assert.equal(row.findings[1].title, '<img src=x onerror=alert(1)>'); // 저장은 글자 그대로, 화면이 textContent 로만 그림

// 거부 규칙
await as(A, async () => {
  await fails(() => rpc('serotonin_agent_report_submit', report({ schema: 2 })), /Unsupported schema/);
  await fails(() => rpc('serotonin_agent_report_submit', report({ createdAt: 'zzz' })), /createdAt invalid/);
  await fails(() => rpc('serotonin_agent_report_submit', report({ createdAt: new Date(now + 3600000).toISOString() })), /createdAt invalid/);
  await fails(() => rpc('serotonin_agent_report_submit', report({ agent: { name: '' } })), /agent.name required/);
  await fails(() => rpc('serotonin_agent_report_submit', report({ findings: 'x' })), /findings must be/);
  await fails(() => rpc('serotonin_agent_report_submit', report({ findings: Array.from({ length: 51 }, () => ({ title: 't' })) })), /findings must be/);
  await fails(() => rpc('serotonin_agent_report_submit', report({ summary: 'x'.repeat(70000) })), /too large/);
  await fails(() => rpc('serotonin_agent_report_submit', JSON.stringify('text')), /Invalid report/);
});

// 에이전트당 최근 20건만 보관 + 시간당 30건 제한
await db.exec('delete from serotonin_agent_reports');
await as(A2, async () => {
  for (let i = 0; i < 25; i++) await rpc('serotonin_agent_report_submit', report({ createdAt: new Date(now - 600000 + i * 1000).toISOString() }));
});
assert.equal((await q('select count(*)::int n from serotonin_agent_reports')).rows[0].n, 20);
assert.equal((await as(A2, () => rpc('serotonin_agent_reports_list'))).length, 1, '에이전트별 최신 1건만');
await as(A2, async () => {
  for (let i = 25; i < 30; i++) await rpc('serotonin_agent_report_submit', report({ createdAt: new Date(now - 500000 + i * 1000).toISOString() }));
  await fails(() => rpc('serotonin_agent_report_submit', report({ createdAt: new Date(now - 1000).toISOString() })), /Too many reports/);
});

// 7일 넘은 보고서는 목록에서 빠짐
await db.exec(`delete from serotonin_agent_reports; insert into serotonin_agent_reports (dept_id, agent_id, agent_name, created_at, findings) values ('A','old','옛 보고서', now() - interval '8 days', '[]')`);
assert.deepEqual(await as(A, () => rpc('serotonin_agent_reports_list')), []);

// 숨김/승인 상태: 부서 공유, 승인은 숨김으로 덮어쓰지 않음, 24시간 만료, 다시 보기
await as(A, async () => {
  await rpc('serotonin_agent_state_set', 'equipment:late:1', 'dismissed');
  await rpc('serotonin_agent_state_set', 'equipment:bad:2', 'approved');
  await rpc('serotonin_agent_state_set', 'equipment:bad:2', 'dismissed');
  await fails(() => rpc('serotonin_agent_state_set', 'k', 'weird'), /Invalid state/);
  await fails(() => rpc('serotonin_agent_state_set', '', 'dismissed'), /Invalid key/);
});
const states = await as(A2, () => rpc('serotonin_agent_state_list'));
assert.deepEqual(states.map(s => s.key + ':' + s.state).sort(), ['equipment:bad:2:approved', 'equipment:late:1:dismissed']);
assert.deepEqual(await as(B, () => rpc('serotonin_agent_state_list')), []);
await db.exec(`update serotonin_agent_state set until_at = now() - interval '1 minute' where key = 'equipment:late:1'`);
assert.deepEqual((await as(A, () => rpc('serotonin_agent_state_list'))).map(s => s.key), ['equipment:bad:2']);
await as(A, () => rpc('serotonin_agent_state_set', 'again', 'dismissed'));
assert.equal(await as(A2, () => rpc('serotonin_agent_state_clear')), 2); // 숨김 2건 삭제 (만료된 것 포함), 승인은 남음
assert.deepEqual((await as(A, () => rpc('serotonin_agent_state_list'))).map(s => s.key), ['equipment:bad:2']);

console.log('agent_setup.sql OK');
