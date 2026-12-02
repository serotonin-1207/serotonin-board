(function (root) {
  'use strict';
  // 에이전트 = 보드 기록(메모·인수인계·장비·일정)을 읽기만 하고 "확인할 일"을 찾아 주는 분석기.
  // 이 파일은 화면(DOM)을 전혀 모릅니다. 기록을 쓰는 일은 사람이 [승인]을 눌렀을 때 app.js가 기존 저장 경로로만 합니다.

  const SEVERITY = { urgent: 0, warn: 1, info: 2 };
  const SEVERITY_LABEL = { urgent: '긴급', warn: '확인', info: '참고' };
  const MAX_PER_AGENT = 12;
  const MAX_LOG = 60;
  const MAX_REPORTS = 20;
  const SNOOZE_MS = 24 * 3600 * 1000;

  // kind 'rule' = 이 기기 안에서 규칙으로 계산 · 'ai' = 외부 AI(Claude 등)가 만든 보고서를 가져와 표시
  const AGENTS = [
    {
      id: 'equipment',
      name: '장비 점검 에이전트',
      kind: 'rule',
      icon: 'tool',
      scope: '장비 · 점검표',
      job: '점검 기한이 지났거나 이상·수리 결과가 남아 있는 장비를 찾습니다.',
      view: 'equipment',
    },
    {
      id: 'handover',
      name: '인수인계 에이전트',
      kind: 'rule',
      icon: 'check',
      scope: '인수인계',
      job: '여러 근무일째 끝나지 않고 이월되는 항목을 찾습니다.',
      view: 'handover',
    },
    {
      id: 'duty',
      name: '근무 브리핑 에이전트',
      kind: 'rule',
      icon: 'calendar',
      scope: '근무 달력',
      job: '오늘 근무조와 앞으로 7일의 휴가·교육·훈련을 한 장으로 요약합니다.',
      view: 'calendar',
    },
    {
      id: 'memo',
      name: '메모 정리 에이전트',
      kind: 'rule',
      icon: 'note',
      scope: '공지사항 · 업무 메모',
      job: '오래 방치된 미처리 메모와 서로 충돌한 수정 기록을 찾습니다.',
      view: 'all',
    },
  ];

  const clip = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
  const plural = n => (n > 99 ? '99+' : String(n));

  function finding(agent, severity, key, title, detail, extra = {}) {
    return { agent, severity, key: agent + ':' + key, title: clip(title, 120), detail: clip(detail, 400), ...extra };
  }
  // 승인하면 인수인계 항목으로 올라갈 제안. 제목은 인수인계 항목 한도(120자) 안에 둡니다.
  const handoverProposal = title => ({ type: 'handover', title: clip(title, 120) });

  function capped(agent, list, view) {
    list.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
    if (list.length <= MAX_PER_AGENT) return list;
    const kept = list.slice(0, MAX_PER_AGENT - 1);
    const rest = list.length - kept.length;
    kept.push(finding(agent, 'info', 'more', '그 밖에 ' + rest + '건이 더 있습니다', '목록 화면에서 전체를 확인하세요.', { go: { view } }));
    return kept;
  }

  // ---- 규칙 에이전트 ----------------------------------------------------------------------------------------

  function equipmentAgent(core, ctx) {
    const out = [];
    const rows = core.equipmentStatus(ctx.notes, ctx.today);
    const never = [];
    for (const r of rows) {
      const name = r.note.title + (r.note.code ? ' (' + r.note.code + ')' : '');
      const where = r.note.location ? ' · ' + r.note.location : '';
      const go = { view: 'equipment', id: r.note.id };
      if (!r.last) {
        never.push(r);
        continue;
      }
      if (r.last.result === '이상') {
        out.push(
          finding('equipment', 'urgent', 'bad:' + r.note.id + ':' + r.last.date, name + ' — 마지막 점검 결과 "이상"', r.last.date + ' 점검' + where + (r.last.memo ? ' · ' + r.last.memo : ''), {
            go,
            propose: handoverProposal('장비 이상 확인: ' + name),
          }),
        );
      } else if (r.last.result === '수리' || r.last.result === '교체') {
        out.push(
          finding('equipment', 'warn', 'fix:' + r.note.id + ':' + r.last.date, name + ' — "' + r.last.result + '" 처리 후 재점검 필요', r.last.date + ' 기록' + where + ' · 정상 확인 기록이 아직 없습니다.', {
            go,
            propose: handoverProposal('재점검 필요(' + r.last.result + '): ' + name),
          }),
        );
      } else if (r.overdue) {
        const late = -r.daysLeft;
        out.push(
          finding('equipment', late >= 14 ? 'urgent' : 'warn', 'late:' + r.note.id + ':' + r.due, name + ' — 점검 ' + late + '일 지남', '마지막 ' + r.last.date + ' · 주기 ' + r.note.cycle + '일 · 기한 ' + r.due + where, {
            go,
            propose: handoverProposal('점검 기한 지남(' + late + '일): ' + name),
          }),
        );
      } else if (r.daysLeft !== null && r.daysLeft <= 3) {
        out.push(finding('equipment', 'info', 'soon:' + r.note.id + ':' + r.due, name + ' — ' + (r.daysLeft === 0 ? '오늘' : r.daysLeft + '일 뒤') + ' 점검 기한', '기한 ' + r.due + where, { go }));
      }
    }
    if (never.length) {
      const sample = never
        .slice(0, 3)
        .map(r => r.note.title)
        .join(', ');
      out.push(
        finding('equipment', never.length >= 5 ? 'warn' : 'info', 'never:' + never.length, '한 번도 점검하지 않은 장비 ' + never.length + '건', sample + (never.length > 3 ? ' 외' : ''), {
          go: { view: 'equipment' },
        }),
      );
    }
    return { findings: capped('equipment', out, 'equipment'), stats: { items: rows.length } };
  }

  function handoverAgent(core, ctx) {
    const out = [];
    const items = core.handoverOn(ctx.notes, ctx.dutyToday, ctx.rotating).filter(i => !i.done);
    for (const item of items) {
      const days = item.carriedDays + 1; // "이월 N일째"와 같은 셈법
      if (days < 3) continue;
      const who = item.note.assignee ? ' · 담당 ' + item.note.assignee : ' · 담당자 미지정';
      out.push(
        finding('handover', days >= 7 ? 'urgent' : 'warn', 'stale:' + item.note.id + ':' + (days >= 7 ? '7' : '3'), item.note.title + ' — ' + days + '일째 이월', '작성 ' + item.createdDay + who, {
          go: { view: 'handover' },
        }),
      );
    }
    const unassigned = items.filter(i => !i.note.assignee).length;
    if (unassigned >= 5) out.push(finding('handover', 'info', 'unassigned:' + unassigned, '담당자 없는 인수인계 ' + unassigned + '건', '"@이름 내용" 형식으로 담당자를 정해 두면 "내 담당만" 보기를 쓸 수 있습니다.', { go: { view: 'handover' } }));
    return { findings: capped('handover', out, 'handover'), stats: { open: items.length } };
  }

  function dayText(core, day) {
    const [, m, d] = day.split('-');
    return Number(m) + '/' + Number(d) + '(' + '일월화수목금토'[new Date(day + 'T00:00:00Z').getUTCDay()] + ')';
  }

  function dutyAgent(core, ctx) {
    const out = [];
    const day = ctx.dutyToday;
    const schedules = ctx.notes.filter(n => n.category === core.SCHEDULE_CATEGORY && !n.deleted);
    const covers = (n, d) => n.date <= d && (n.endDate || n.date) >= d;
    const lines = [];
    const team = core.teamOn(day);
    lines.push('오늘(' + dayText(core, day) + ') 근무: ' + team + '팀 · 교대 ' + String(core.SHIFT_START_HOUR).padStart(2, '0') + ':00');
    for (let i = 0; i < 7; i++) {
      const d = core.addDays(day, i);
      const todays = schedules.filter(n => covers(n, d));
      if (!todays.length) continue;
      const label = (i === 0 ? '오늘' : i === 1 ? '내일' : dayText(core, d)) + '[' + core.teamOn(d) + '팀]';
      lines.push(label + ' ' + todays.map(n => n.kind + ' ' + n.title).join(', '));
      const off = todays.filter(n => n.kind === '휴가').length;
      if (off >= 2)
        out.push(finding('duty', i <= 1 ? 'warn' : 'info', 'off:' + d + ':' + off, dayText(core, d) + ' 휴가 ' + off + '명 겹침', todays.filter(n => n.kind === '휴가').map(n => n.title).join(', '), { go: { view: 'calendar' } }));
      if (i <= 1 && todays.some(n => n.kind === '훈련' || n.kind === '교육'))
        out.push(finding('duty', 'info', 'train:' + d, (i === 0 ? '오늘' : '내일') + ' ' + todays.filter(n => n.kind === '훈련' || n.kind === '교육').map(n => n.kind + ' ' + n.title).join(', '), '근무조 [' + core.teamOn(d) + '팀]', { go: { view: 'calendar' } }));
    }
    if (lines.length === 1) lines.push('앞으로 7일 등록된 일정이 없습니다.');
    return { findings: capped('duty', out, 'calendar'), stats: { schedules: schedules.length }, brief: lines.join('\n') };
  }

  function memoAgent(core, ctx) {
    const out = [];
    const memos = ctx.notes.filter(n => core.MEMO_CATEGORIES.includes(n.category) && !n.deleted);
    for (const n of ctx.notes) if (n.conflict && !n.deleted) out.push(finding('memo', 'urgent', 'conflict:' + n.id, '"' + n.title + '" — 동시에 수정되어 내용이 갈라졌습니다', '수정 이력에서 어느 쪽을 남길지 정해야 합니다.', { go: { view: 'all', id: n.id } }));
    for (const n of memos) {
      const age = Math.floor((ctx.now - Date.parse(n.at)) / 86400000);
      if (n.status !== 'done' && age >= 7)
        out.push(
          finding('memo', age >= 14 ? 'warn' : 'info', 'stale:' + n.id + ':' + (age >= 14 ? '14' : '7'), '"' + n.title + '" — ' + (n.status === 'doing' ? '진행 중' : '미처리') + ' ' + age + '일째 변동 없음', n.category + ' · 작성 ' + n.author, { go: { view: 'all', id: n.id } }),
        );
      else if (n.pinned && n.status === 'done')
        out.push(finding('memo', 'info', 'pinned-done:' + n.id, '"' + n.title + '" — 완료됐지만 아직 상단 고정', '고정을 풀면 중요 메모 목록이 깔끔해집니다.', { go: { view: 'all', id: n.id } }));
    }
    return { findings: capped('memo', out, 'all'), stats: { memos: memos.length } };
  }

  const RUNNERS = { equipment: equipmentAgent, handover: handoverAgent, duty: dutyAgent, memo: memoAgent };

  function fingerprint(findings) {
    return findings
      .map(f => f.key)
      .sort()
      .join('|');
  }

  // 모든 규칙 에이전트를 실행해 { agentId: { findings, stats, brief?, ranAt, ms } }를 돌려줍니다.
  function runAll(core, input) {
    const ctx = {
      notes: input.notes,
      rotating: input.rotating !== false,
      now: input.now || Date.now(),
      today: core.koreanDay(input.now || Date.now()),
      dutyToday: input.rotating === false ? core.koreanDay(input.now || Date.now()) : core.dutyDay(input.now || Date.now()),
    };
    const results = {};
    for (const agent of AGENTS) {
      const started = Date.now();
      let r;
      try {
        r = RUNNERS[agent.id](core, ctx);
      } catch (error) {
        r = { findings: [], stats: {}, error: clip(error && error.message, 160) || '실행 중 오류' };
      }
      results[agent.id] = { ...r, ranAt: new Date(ctx.now).toISOString(), ms: Date.now() - started };
    }
    return results;
  }

  // ---- 외부 AI 보고서(가져오기) -----------------------------------------------------------------------------
  // 형식은 에이전트_연동_안내.md 참고. 화면에는 textContent로만 넣으므로 HTML이 섞여도 실행되지 않습니다.
  function parseReport(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { error: 'JSON 형식이 아닙니다. 에이전트가 만든 보고서 파일을 그대로 붙여 넣어 주세요.' };
    }
    if (!data || typeof data !== 'object' || data.schema !== 1) return { error: '지원하지 않는 보고서입니다 (schema 1 필요).' };
    const agent = data.agent;
    if (!agent || typeof agent.name !== 'string' || !agent.name.trim()) return { error: '에이전트 이름(agent.name)이 없습니다.' };
    const at = Date.parse(data.createdAt);
    if (!Number.isFinite(at)) return { error: '작성 시각(createdAt)이 올바르지 않습니다.' };
    if (!Array.isArray(data.findings) || data.findings.length > 50) return { error: '발견 사항(findings)은 50건 이하의 목록이어야 합니다.' };
    const id = clip(agent.id || agent.name, 40).toLowerCase().replace(/[^a-z0-9가-힣_-]+/g, '-') || 'ai';
    const findings = [];
    for (const f of data.findings) {
      if (!f || typeof f.title !== 'string' || !f.title.trim()) return { error: '제목이 없는 발견 사항이 있습니다.' };
      const severity = SEVERITY[f.severity] === undefined ? 'info' : f.severity;
      const item = finding('ai-' + id, severity, clip(f.key || f.title, 80), f.title, f.detail, {});
      if (f.propose && f.propose.type === 'handover' && typeof f.propose.title === 'string' && f.propose.title.trim()) item.propose = handoverProposal(f.propose.title);
      findings.push(item);
    }
    return {
      report: {
        agentId: 'ai-' + id,
        agentName: clip(agent.name, 40),
        model: clip(agent.model, 40),
        createdAt: new Date(at).toISOString(),
        summary: clip(data.summary, 600),
        brief: String(data.brief || '').slice(0, 2000),
        findings,
      },
    };
  }

  // ---- 서버(Supabase) 연동 보조 ----------------------------------------------------------------------------
  // 서버 기능(agent_setup.sql)이 아직 설치되지 않았을 때 RPC가 돌려주는 오류인지 판별합니다.
  function isMissingFunction(error) {
    const text = String((error && (error.message || error.code)) || '') + ' ' + String((error && error.code) || '');
    return /does not exist|Could not find the function|PGRST202|42883|schema cache/i.test(text);
  }
  // 서버가 돌려준 보고서 행 → 화면용 보고서. 서버 값도 믿지 않고 parseReport로 한 번 더 정리합니다.
  function fromServerRow(row) {
    if (!row || typeof row !== 'object') return null;
    const parsed = parseReport(
      JSON.stringify({ schema: 1, agent: { id: row.agent_id, name: row.agent_name, model: row.model }, createdAt: row.created_at, summary: row.summary, brief: row.brief, findings: row.findings }),
    );
    return parsed.report ? { ...parsed.report, source: 'server' } : null;
  }

  // ---- 저장소(기기 안 localStorage) 보조 -------------------------------------------------------------------
  function readJson(store, name, fallback) {
    try {
      const value = JSON.parse(store.get(name) || 'null');
      return value == null ? fallback : value;
    } catch {
      return fallback;
    }
  }
  function writeJson(store, name, value) {
    store.set(name, JSON.stringify(value));
  }
  function loadDismissed(store, now) {
    const raw = readJson(store, 'agentDismissed', {});
    const kept = {};
    for (const [key, until] of Object.entries(raw)) if (typeof until === 'number' && until > now) kept[key] = until;
    return kept;
  }
  function dismiss(store, key, now) {
    const map = loadDismissed(store, now);
    map[key] = now + SNOOZE_MS;
    writeJson(store, 'agentDismissed', map);
    return map;
  }
  function loadLog(store) {
    const log = readJson(store, 'agentLog', []);
    return Array.isArray(log) ? log : [];
  }
  // 결과가 바뀌었을 때만 실행 기록에 남깁니다 (15초마다 갱신돼도 기록이 도배되지 않게).
  function appendLog(store, results, force, now) {
    const log = loadLog(store);
    let changed = false;
    for (const agent of AGENTS) {
      const r = results[agent.id];
      if (!r) continue;
      const fp = fingerprint(r.findings);
      const last = log.find(e => e.agent === agent.id);
      if (!force && last && last.fp === fp) continue;
      const count = s => r.findings.filter(f => f.severity === s).length;
      log.unshift({ at: new Date(now).toISOString(), agent: agent.id, fp, urgent: count('urgent'), warn: count('warn'), info: count('info'), ms: r.ms, manual: !!force, error: r.error || '' });
      changed = true;
    }
    const trimmed = log.slice(0, MAX_LOG);
    if (changed) writeJson(store, 'agentLog', trimmed);
    return trimmed;
  }
  function loadReports(store) {
    const list = readJson(store, 'agentReports', []);
    return Array.isArray(list) ? list : [];
  }
  function saveReport(store, report) {
    const list = loadReports(store).filter(r => !(r.agentId === report.agentId && r.createdAt === report.createdAt));
    list.unshift(report);
    const kept = list.slice(0, MAX_REPORTS);
    writeJson(store, 'agentReports', kept);
    return kept;
  }
  function removeReport(store, agentId, createdAt) {
    const kept = loadReports(store).filter(r => !(r.agentId === agentId && r.createdAt === createdAt));
    writeJson(store, 'agentReports', kept);
    return kept;
  }

  const api = { isMissingFunction, fromServerRow, SNOOZE_MS, AGENTS, SEVERITY, SEVERITY_LABEL, runAll, fingerprint, parseReport, loadDismissed, dismiss, loadLog, appendLog, loadReports, saveReport, removeReport, plural };
  root.BoardAgents = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
