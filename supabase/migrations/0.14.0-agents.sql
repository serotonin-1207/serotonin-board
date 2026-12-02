-- =====================================================================================================
-- 에이전트 대시보드 1단계 서버 설정 (agent_setup.sql)
--
-- 하는 일: AI 에이전트 보고서를 부서 단위로 저장·공유하고, "숨김/승인" 상태를 부서원이 함께 보게 합니다.
-- 건드리지 않는 것: 기존 setup.sql, serotonin_test_events 등 기존 테이블·함수 (읽기만 함, 변경 없음)
-- 여러 번 실행해도 안전합니다(멱등). 되돌리려면 파일 맨 아래 "롤백"을 실행하세요.
--
-- 기존 서버 구조에 맞춰 확정한 버전입니다 (2026-12-02 확인):
--   부서 확인 = 기존 함수 public.serotonin_my_dept()  (구성원 표 serotonin_test_members 에서 auth.uid() 의 dept(text) 반환)
--   부서 id 타입 = text  (serotonin_depts.id, serotonin_test_events.dept 와 같음)
--
-- 실행 위치: Supabase 대시보드 → SQL Editor
-- =====================================================================================================

-- ---- 0. 부서 확인: 기존 serotonin_my_dept() 를 그대로 씁니다 (구성원이 아니면 null) ---------------------
create or replace function serotonin_agent_dept()
returns text
language sql stable security definer set search_path = public
as $$
  select public.serotonin_my_dept()
$$;

-- ---- 1. 테이블 ----------------------------------------------------------------------------------------
create table if not exists serotonin_agent_reports (
  id           uuid primary key default gen_random_uuid(),
  dept_id      text not null,
  agent_id     text not null check (agent_id ~ '^[a-z0-9가-힣_-]{1,40}$'),
  agent_name   text not null check (char_length(agent_name) between 1 and 40),
  model        text check (model is null or char_length(model) <= 40),
  created_at   timestamptz not null,
  received_at  timestamptz not null default now(),
  summary      text check (summary is null or char_length(summary) <= 600),
  brief        text check (brief is null or char_length(brief) <= 2000),
  findings     jsonb not null check (jsonb_typeof(findings) = 'array' and jsonb_array_length(findings) <= 50),
  submitted_by uuid,          -- 사람이 올렸을 때 (2단계: 토큰으로 올리면 token_id)
  token_id     uuid
);
create unique index if not exists serotonin_agent_reports_once on serotonin_agent_reports (dept_id, agent_id, created_at);
create index if not exists serotonin_agent_reports_recent on serotonin_agent_reports (dept_id, agent_id, created_at desc);

create table if not exists serotonin_agent_state (
  dept_id  text not null,
  key      text not null check (char_length(key) between 1 and 200),
  state    text not null check (state in ('dismissed', 'approved')),
  until_at timestamptz,       -- dismissed 만 24시간, approved 는 null
  by_user  uuid not null,
  at       timestamptz not null default now(),
  primary key (dept_id, key)
);

-- 올리기 횟수 제한용 기록 (보고서는 오래된 것을 지우므로 보고서 표로는 횟수를 셀 수 없음). 1시간이 지나면 지웁니다.
create table if not exists serotonin_agent_submits (
  by_user uuid not null,
  at      timestamptz not null default now()
);
create index if not exists serotonin_agent_submits_user on serotonin_agent_submits (by_user, at desc);

-- 표를 직접 읽고 쓰는 길은 닫고, 아래 함수로만 접근합니다.
alter table serotonin_agent_reports enable row level security;
alter table serotonin_agent_state   enable row level security;
alter table serotonin_agent_submits enable row level security;
revoke all on serotonin_agent_reports from anon, authenticated;
revoke all on serotonin_agent_state   from anon, authenticated;
revoke all on serotonin_agent_submits from anon, authenticated;

-- ---- 2. 읽기 ------------------------------------------------------------------------------------------
-- 에이전트별 최신 보고서 1건 (최근 7일). 화면이 48시간이 지난 것은 "오래됨"으로 표시합니다.
create or replace function serotonin_agent_reports_list()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare d text := serotonin_agent_dept();
begin
  if d is null then raise exception 'Not a member of any department' using errcode = '28000'; end if;
  return coalesce((
    select jsonb_agg(to_jsonb(r) order by r.created_at desc)
    from (
      select distinct on (agent_id) id, agent_id, agent_name, model, created_at, summary, brief, findings
      from serotonin_agent_reports
      where dept_id = d and created_at > now() - interval '7 days'
      order by agent_id, created_at desc
    ) r
  ), '[]'::jsonb);
end $$;

create or replace function serotonin_agent_state_list()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare d text := serotonin_agent_dept();
begin
  if d is null then raise exception 'Not a member of any department' using errcode = '28000'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('key', key, 'state', state, 'until_at', until_at))
    from serotonin_agent_state
    where dept_id = d and (state = 'approved' or until_at > now())
  ), '[]'::jsonb);
end $$;

-- ---- 3. 숨김 / 승인 기록 ------------------------------------------------------------------------------
create or replace function serotonin_agent_state_set(p_key text, p_state text)
returns void
language plpgsql security definer set search_path = public
as $$
declare d text := serotonin_agent_dept();
begin
  if d is null then raise exception 'Not a member of any department' using errcode = '28000'; end if;
  if p_state not in ('dismissed', 'approved') then raise exception 'Invalid state'; end if;
  if p_key is null or char_length(p_key) not between 1 and 200 then raise exception 'Invalid key'; end if;
  insert into serotonin_agent_state (dept_id, key, state, until_at, by_user)
  values (d, p_key, p_state, case when p_state = 'dismissed' then now() + interval '24 hours' end, auth.uid())
  on conflict (dept_id, key) do update
    set state = excluded.state, until_at = excluded.until_at, by_user = excluded.by_user, at = now()
    where serotonin_agent_state.state <> 'approved' or excluded.state = 'approved';  -- 승인은 숨김으로 덮어쓰지 않음
end $$;

create or replace function serotonin_agent_state_clear()
returns integer
language plpgsql security definer set search_path = public
as $$
declare d text := serotonin_agent_dept(); n integer;
begin
  if d is null then raise exception 'Not a member of any department' using errcode = '28000'; end if;
  delete from serotonin_agent_state where dept_id = d and state = 'dismissed';
  get diagnostics n = row_count;
  return n;
end $$;

-- ---- 4. 보고서 올리기 (부서원이 직접) -------------------------------------------------------------------
-- 화면의 parseReport 와 같은 규칙을 서버에서 다시 검사하고, 저장 형태로 정리합니다.
-- 같은 에이전트가 같은 시각으로 다시 올리면 무시(중복 방지). 사용자당 시간당 30건, 에이전트당 최근 20건만 보관.
create or replace function serotonin_agent_report_submit(p_report jsonb)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  d text := serotonin_agent_dept();
  v_at timestamptz;
  v_id text;
  v_name text;
  v_norm jsonb;
  v_new uuid;
begin
  if d is null then raise exception 'Not a member of any department' using errcode = '28000'; end if;
  if p_report is null or jsonb_typeof(p_report) <> 'object' then raise exception 'Invalid report'; end if;
  if octet_length(p_report::text) > 65536 then raise exception 'Report too large'; end if;
  if p_report->>'schema' is distinct from '1' then raise exception 'Unsupported schema'; end if;

  v_name := left(btrim(coalesce(p_report#>>'{agent,name}', '')), 40);
  if v_name = '' then raise exception 'agent.name required'; end if;
  v_id := regexp_replace(lower(left(btrim(coalesce(nullif(p_report#>>'{agent,id}', ''), v_name)), 40)), '[^a-z0-9가-힣_-]+', '-', 'g');
  if v_id = '' then v_id := 'ai'; end if;

  begin
    v_at := (p_report->>'createdAt')::timestamptz;
  exception when others then
    raise exception 'createdAt invalid';
  end;
  if v_at is null or v_at > now() + interval '5 minutes' then raise exception 'createdAt invalid'; end if;

  if jsonb_typeof(p_report->'findings') is distinct from 'array' or jsonb_array_length(p_report->'findings') > 50 then
    raise exception 'findings must be an array of at most 50';
  end if;

  delete from serotonin_agent_submits where by_user = auth.uid() and at < now() - interval '1 hour';
  if (select count(*) from serotonin_agent_submits where by_user = auth.uid()) >= 30 then
    raise exception 'Too many reports. Try again later.';
  end if;
  insert into serotonin_agent_submits (by_user) values (auth.uid());

  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'severity', case when f->>'severity' in ('urgent', 'warn', 'info') then f->>'severity' else 'info' end,
      'title',    left(btrim(f->>'title'), 120),
      'detail',   left(f->>'detail', 400),
      'key',      left(coalesce(nullif(btrim(f->>'key'), ''), btrim(f->>'title')), 80),
      'propose',  case when f#>>'{propose,type}' = 'handover' and btrim(coalesce(f#>>'{propose,title}', '')) <> ''
                       then jsonb_build_object('type', 'handover', 'title', left(btrim(f#>>'{propose,title}'), 120)) end
  ))), '[]'::jsonb)
  into v_norm
  from jsonb_array_elements(p_report->'findings') f
  where jsonb_typeof(f) = 'object' and btrim(coalesce(f->>'title', '')) <> '';

  insert into serotonin_agent_reports (dept_id, agent_id, agent_name, model, created_at, summary, brief, findings, submitted_by)
  values (d, v_id, v_name,
          nullif(left(btrim(coalesce(p_report#>>'{agent,model}', '')), 40), ''),
          v_at,
          left(p_report->>'summary', 600),
          left(p_report->>'brief', 2000),
          v_norm, auth.uid())
  on conflict (dept_id, agent_id, created_at) do nothing
  returning id into v_new;

  -- 에이전트당 최근 20건만 보관
  delete from serotonin_agent_reports r
  where r.dept_id = d and r.agent_id = v_id
    and r.id in (select id from serotonin_agent_reports
                 where dept_id = d and agent_id = v_id
                 order by created_at desc offset 20);

  return jsonb_build_object('stored', v_new is not null, 'agent_id', v_id, 'findings', jsonb_array_length(v_norm));
end $$;

-- ---- 5. 실행 권한: 로그인한 사용자만 (anon 불가) ------------------------------------------------------
revoke all on function serotonin_agent_dept()                    from public, anon;
revoke all on function serotonin_agent_reports_list()            from public, anon;
revoke all on function serotonin_agent_state_list()              from public, anon;
revoke all on function serotonin_agent_state_set(text, text)     from public, anon;
revoke all on function serotonin_agent_state_clear()             from public, anon;
revoke all on function serotonin_agent_report_submit(jsonb)      from public, anon;
grant execute on function serotonin_agent_reports_list()         to authenticated;
grant execute on function serotonin_agent_state_list()           to authenticated;
grant execute on function serotonin_agent_state_set(text, text)  to authenticated;
grant execute on function serotonin_agent_state_clear()          to authenticated;
grant execute on function serotonin_agent_report_submit(jsonb)   to authenticated;
-- serotonin_agent_dept() 는 위 함수들이 내부에서만 부릅니다 (security definer 라 호출자 권한이 필요 없음).

-- ---- 롤백 (필요할 때만 실행) ---------------------------------------------------------------------------
-- drop function if exists serotonin_agent_report_submit(jsonb);
-- drop function if exists serotonin_agent_state_clear();
-- drop function if exists serotonin_agent_state_set(text, text);
-- drop function if exists serotonin_agent_state_list();
-- drop function if exists serotonin_agent_reports_list();
-- drop function if exists serotonin_agent_dept();
-- drop table if exists serotonin_agent_submits;
-- drop table if exists serotonin_agent_state;
-- drop table if exists serotonin_agent_reports;
