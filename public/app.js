let state = {
  cases: [],
  activeCaseId: null,
  detail: null,
  config: null,
};

const STATUS_BADGES = {
  confirmed: '<span class="pill pill-ok">подтверждено</span>',
  estimate: '<span class="pill pill-info">оценка</span>',
  assumption: '<span class="pill pill-warn">допущение</span>',
  unknown: '<span class="pill pill-unk">неизвестно</span>',
  pass: '<span class="pill pill-ok">проходит</span>',
  fail: '<span class="pill pill-err">не проходит</span>',
  unverified: '<span class="pill pill-warn">не проверено</span>',
  feasible: '<span class="pill pill-ok">допустим</span>',
  infeasible: '<span class="pill pill-err">недопустим</span>',
  conditional: '<span class="pill pill-warn">условно</span>',
};

function badge(key) {
  return STATUS_BADGES[key] || `<span class="pill pill-unk">${escapeHtml(key)}</span>`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showUiError(message) {
  const banner = document.getElementById('uiErrorBanner');
  if (!banner) return;
  banner.innerHTML = `<b>Ошибка операции:</b> ${escapeHtml(message)}`;
  banner.style.display = 'block';
}

function clearUiError() {
  const banner = document.getElementById('uiErrorBanner');
  if (banner) {
    banner.style.display = 'none';
    banner.textContent = '';
  }
}

async function runUiAction(fn) {
  clearUiError();
  try {
    await fn();
  } catch (err) {
    showUiError(err?.message || 'Неизвестная ошибка');
  }
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok && res.status !== 409) {
    throw new Error(data.message || data.error || `HTTP ${res.status}`);
  }
  return { status: res.status, data };
}

async function loadInitial() {
  const [{ data: cfg }, { data: casesRes }] = await Promise.all([
    api('/api/config'),
    api('/api/cases'),
  ]);
  state.config = cfg;
  state.cases = casesRes.cases || [];

  const dashLink = document.getElementById('dashboardLink');
  if (cfg.dashboardUrl) dashLink.href = cfg.dashboardUrl;

  const llmBadge = document.getElementById('llmBadge');
  llmBadge.textContent = cfg.llm.mode === 'openai'
    ? `LLM: ${cfg.llm.model}`
    : 'Demo';
  llmBadge.className = cfg.llm.mode === 'openai' ? 'pill pill-ok' : 'pill pill-info';

  if (!state.activeCaseId && state.cases.length > 0) {
    state.activeCaseId = state.cases[0].case_id;
  }
  renderCasesList();
  if (state.activeCaseId) {
    await selectCase(state.activeCaseId);
  }
}

function renderCasesList() {
  document.getElementById('casesCount').textContent = String(state.cases.length);
  const el = document.getElementById('casesList');
  el.innerHTML = state.cases.map((c) => {
    const isActive = c.case_id === state.activeCaseId;
    const originLabel = c.dataset_origin === 'real_interview_case' ? 'Реальный кейс' : c.dataset_origin;
    const st = c.latest_run_status || c.status;
    return `
      <div class="case-item ${isActive ? 'active' : ''}" onclick="selectCase('${escapeHtml(c.case_id)}')">
        <div class="case-item-title">${escapeHtml(c.title)}</div>
        <div class="case-item-meta">
          <span><code>${escapeHtml(c.case_id)}</code> · v${c.current_version}</span>
          <span>${escapeHtml(originLabel)} · <b>${escapeHtml(st)}</b></span>
        </div>
      </div>
    `;
  }).join('');
}

window.selectCase = async function selectCase(caseId) {
  await runUiAction(async () => {
    state.activeCaseId = caseId;
    renderCasesList();
    const { data } = await api(`/api/cases/${encodeURIComponent(caseId)}`);
    state.detail = data;
    renderWorkspace();
  });
};

function renderStepper(latestRun) {
  const steps = document.querySelectorAll('#stepper .step');
  steps.forEach(s => s.classList.remove('done', 'current', 'blocked'));
  if (!latestRun) return;
  const st = latestRun.status;
  if (st === 'blocked') {
    steps[0].classList.add('blocked');
    return;
  }
  if (st === 'waiting_h1') {
    steps[0].classList.add('done');
    steps[1].classList.add('current');
    return;
  }
  if (st === 'failed') {
    steps[0].classList.add('done');
    steps[1].classList.add('done');
    steps[2].classList.add('blocked');
    return;
  }
  if (st === 'waiting_h2') {
    steps[0].classList.add('done');
    steps[1].classList.add('done');
    steps[2].classList.add('done');
    steps[3].classList.add('done');
    steps[4].classList.add('current');
    return;
  }
  steps.forEach(s => s.classList.add('done'));
}

function renderWorkspace() {
  const { case: kase, versions, runs, latestTrace, evidence, decisions, feedback = [] } = state.detail;
  const latestRun = runs[0] || null;
  const latestVersion = versions[0] || {};
  const payload = latestVersion.payload || {};
  const cp = latestRun?.checkpoint || {};

  renderStepper(latestRun);

  // Header Card
  const originTag = kase.dataset_origin === 'real_interview_case'
    ? '<span class="pill pill-ok">Реальный кейс CEO</span>'
    : `<span class="pill pill-info">${escapeHtml(kase.dataset_origin)}</span>`;

  document.getElementById('caseHeaderCard').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
      <div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px">
          <code>${escapeHtml(kase.case_id)}</code>
          <span class="badge">v${kase.current_version}</span>
          ${originTag}
          ${latestRun ? `<span class="pill ${latestRun.status === 'failed' || latestRun.status === 'blocked' ? 'pill-err' : 'pill-info'}">${escapeHtml(latestRun.run_id)} · ${escapeHtml(latestRun.status)}</span>` : ''}
        </div>
        <h2 style="margin:4px 0">${escapeHtml(kase.title)}</h2>
        <p class="hint"><b>Цель:</b> ${escapeHtml(payload.goal || '-')} · <b>Горизонт:</b> ${payload.horizon_months ?? 'неизвестно'} мес · <b>Валюта:</b> ${escapeHtml(payload.currency || 'USD')}</p>
        ${kase.historical_ceo_choice ? `<div class="banner banner-info">Исторический выбор HW1: <b>${escapeHtml(kase.historical_ceo_choice)}</b> (отдельно от оценки агента).</div>` : ''}
      </div>
      ${latestRun ? `<div style="text-align:right;font-size:12px;color:var(--muted)">
        <div>Агент: <b>${escapeHtml(latestRun.agent_version)}</b> (${escapeHtml(latestRun.llm_mode)})</div>
        <div>Latency: <b>${latestRun.total_latency_ms} мс</b> · Токены: <b>${latestRun.prompt_tokens + latestRun.completion_tokens}</b></div>
        <div>Стоимость: <b>$${Number(latestRun.estimated_cost_usd || 0).toFixed(5)}</b></div>
      </div>` : ''}
    </div>
  `;

  // Active Action Zone (H1, H2, Blocked, or Completed)
  const actionEl = document.getElementById('activeActionZone');
  if (!latestRun) {
    actionEl.innerHTML = '<p>Прогонов по кейсу ещё нет.</p>';
  } else if (latestRun.status === 'waiting_h1') {
    const gaps = cp.clarificationPacket || cp.validation?.materialGaps || [];
    actionEl.innerHTML = `
      <div class="banner banner-warn">
        <b>Ворота H1 (A8):</b> подтвердите рамки до запуска 3 веток и расчётов.
      </div>
      ${gaps.length ? `
        <h4>Пробелы данных (A6):</h4>
        <form id="clarifyForm">
          ${gaps.map(g => `
            <label>${escapeHtml(g.question)} <span class="hint">(${escapeHtml(g.impact)})</span>
              <input name="${escapeHtml(g.field)}" placeholder="Число или unknown" />
            </label>
          `).join('')}
          <button type="submit" class="btn btn-secondary">Применить (A7 → A5)</button>
        </form>
        <hr style="border:none;border-top:1px solid var(--border);margin:14px 0" />
      ` : '<p class="hint">Ошибок схемы A5 нет.</p>'}
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <button class="btn btn-primary" onclick="approveH1('${escapeHtml(latestRun.run_id)}', 'approve')">Подтвердить (H1) и запустить 3 ветки</button>
        <button class="btn btn-warn" onclick="approveH1('${escapeHtml(latestRun.run_id)}', 'reject')">План проверки (D2)</button>
      </div>
    `;
    const cForm = document.getElementById('clarifyForm');
    if (cForm) {
      cForm.onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(cForm);
        const answers = {};
        for (const [k, v] of fd.entries()) {
          if (String(v).trim()) answers[k] = String(v).trim();
        }
        await runUiAction(async () => {
          await api(`/api/runs/${encodeURIComponent(latestRun.run_id)}/clarify`, {
            method: 'POST',
            body: JSON.stringify({ answers }),
          });
          await selectCase(kase.case_id);
        });
      };
    }
  } else if (latestRun.status === 'waiting_h2') {
    const route = cp.artifacts?.route?.route;
    const alts = (payload.alternatives || []).map(a => (typeof a === 'string' ? a : a.name || a.id));
    actionEl.innerHTML = `
      <div class="banner ${route === 'D2_VERIFICATION_PLAN' ? 'banner-warn' : 'banner-info'}">
        <b>Ворота H2 (D3-D5):</b> маршрут <code>${escapeHtml(route)}</code>${cp.artifacts?.route?.reason ? `: ${escapeHtml(cp.artifacts.route.reason)}` : ''}
      </div>
      <form id="h2Form">
        <div class="grid-2">
          <label>Действие CEO
            <select name="actionType" id="h2ActionSelect">
              <option value="run_verification_plan" ${route === 'D2_VERIFICATION_PLAN' ? 'selected' : ''}>План проверки (D2)</option>
              <option value="select_alternative" ${route === 'D1_COMPARISON_CARD' ? 'selected' : ''}>Выбрать основной формат</option>
              <option value="narrow_scope">Сузить объём запуска (H3)</option>
              <option value="defer">Отложить</option>
            </select>
          </label>
          <label>Альтернатива
            <select name="selectedAlternative">
              ${alts.map(a => `<option value="${escapeHtml(a)}" ${a === 'Client Render' ? 'selected' : ''}>${escapeHtml(a)}</option>`).join('')}
            </select>
          </label>
        </div>
        <label>Обоснование и допущения CEO
          <textarea name="rationale" rows="2" required>${route === 'D2_VERIFICATION_PLAN' ? 'Количественные данные не подтверждены: нужен пилот проверки (D2).' : 'Выбрано по матрице допустимости, цене выбора и порогам.'}</textarea>
        </label>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button type="submit" class="btn btn-accent">Зафиксировать решение CEO</button>
          <button type="button" class="btn btn-warn" onclick="testVersionConflict('${escapeHtml(latestRun.run_id)}', ${latestRun.case_version})">Тест конфликта версий (v-1)</button>
        </div>
      </form>
    `;
    document.getElementById('h2Form').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await runUiAction(async () => {
        const res = await api(`/api/runs/${encodeURIComponent(latestRun.run_id)}/decide-h2`, {
          method: 'POST',
          body: JSON.stringify({
            expectedVersion: latestRun.case_version,
            actionType: fd.get('actionType'),
            selectedAlternative: fd.get('selectedAlternative'),
            rationale: fd.get('rationale'),
          }),
        });
        if (res.status === 409) {
          showUiError(res.data.message);
          return;
        }
        await loadInitial();
        await selectCase(kase.case_id);
      });
    };
  } else if (latestRun.status === 'blocked' || latestRun.status === 'failed') {
    actionEl.innerHTML = `
      <div class="banner banner-err">
        <b>Остановка / сбой (${escapeHtml(latestRun.status)}):</b>
        <code>${escapeHtml(latestRun.primary_error_code || 'ERR')}</code> на <code>${escapeHtml(latestRun.primary_failed_skill || '?')}</code>.
        Детали во вкладке «Трассировка».
      </div>
    `;
  } else {
    const dec = decisions[0];
    actionEl.innerHTML = `
      <div class="banner banner-ok">
        <b>Завершён (${escapeHtml(latestRun.status)}).</b>
        CEO: <code>${escapeHtml(dec?.action_type || latestRun.h2_outcome)}</code>
        ${dec?.selected_alternative ? `· Выбор: <b>${escapeHtml(dec.selected_alternative)}</b>` : ''}
        <div class="hint" style="color:var(--ok-fg)">${escapeHtml(dec?.rationale || '')}</div>
      </div>
    `;
  }

  // Tab 1: Comparison Matrix & Choice Price
  renderComparisonTab(latestRun, payload);
  // Tab 2: Execution Trace
  renderTraceTab(latestTrace, latestRun);
  // Tab 3: RAG & Revision
  renderRagTab(kase, evidence);
  // Tab 4: Decisions & Feedback
  renderFeedbackTab(kase, latestRun, decisions, feedback);
}

window.approveH1 = async function approveH1(runId, decision) {
  await runUiAction(async () => {
    await api(`/api/runs/${encodeURIComponent(runId)}/approve-h1`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    await loadInitial();
    if (state.activeCaseId) await selectCase(state.activeCaseId);
  });
};

window.testVersionConflict = async function testVersionConflict(runId, currentVersion) {
  await runUiAction(async () => {
    const res = await api(`/api/runs/${encodeURIComponent(runId)}/decide-h2`, {
      method: 'POST',
      body: JSON.stringify({
        expectedVersion: Math.max(0, currentVersion - 1),
        actionType: 'select_alternative',
        selectedAlternative: 'Client Render',
        rationale: 'Проверка оптимистичной блокировки версии',
      }),
    });
    showUiError(`HTTP ${res.status}: ${res.data.errorCode} (${res.data.message})`);
    await selectCase(state.activeCaseId);
  });
};

function renderComparisonTab(latestRun, payload) {
  const el = document.getElementById('tab-comparison');
  const artifacts = latestRun?.checkpoint?.artifacts;
  if (!artifacts) {
    el.innerHTML = '<p class="hint">Матрица появится после подтверждения ворот H1 и веток B1-C6.</p>';
    return;
  }
  const econ = artifacts.economics || {};
  const checks = artifacts.constraints?.byAlternative || {};
  const feas = artifacts.feasibility?.feasibility_by_alternative || [];
  const uj = artifacts.userJourney?.user_journey_by_alternative || [];
  const thresholds = artifacts.thresholds || {};
  const card = artifacts.deliverableCard || {};
  const contradictions = artifacts.contradictions?.contradictions || [];

  const altIds = Object.keys(econ.alternatives || {});
  const fmtVal = (v, unit, status) => {
    if (v === null || v === undefined) return `${badge('unknown')}`;
    return `<b>${v} ${escapeHtml(unit)}</b> ${status ? badge(status) : ''}`;
  };

  el.innerHTML = `
    <h3>Матрица альтернатив (v${latestRun.case_version})</h3>
    <table>
      <thead>
        <tr>
          <th>Критерий</th>
          ${altIds.map(a => `<th>${escapeHtml(a)}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Допустимость (C3)</td>
          ${altIds.map(a => `<td>${badge(checks[a]?.admissibility || 'unverified')}</td>`).join('')}
        </tr>
        <tr>
          <td>Запуск (деньги, C2)</td>
          ${altIds.map(a => {
            const d = econ.alternatives[a];
            return `<td>${fmtVal(d?.companyCash?.launch, econ.currency, d?.statuses?.launch_cash)}</td>`;
          }).join('')}
        </tr>
        <tr>
          <td>Эксплуатация ${econ.horizonMonths || '?'} мес (C2)</td>
          ${altIds.map(a => {
            const d = econ.alternatives[a];
            return `<td>${fmtVal(d?.companyCash?.operatingHorizon, econ.currency, d?.statuses?.operating_monthly_base)}</td>`;
          }).join('')}
        </tr>
        <tr>
          <td>Занятость CEO всего (C2)</td>
          ${altIds.map(a => {
            const d = econ.alternatives[a];
            return `<td>${fmtVal(d?.ceoTime?.totalHorizonHours, 'ч', d?.statuses?.ceo_launch_hours)}</td>`;
          }).join('')}
        </tr>
        <tr>
          <td>Настройка пользователем</td>
          ${altIds.map(a => {
            const d = econ.alternatives[a];
            return `<td>${fmtVal(d?.userEffort?.setupMinutes, 'мин', d?.statuses?.user_setup_minutes)}</td>`;
          }).join('')}
        </tr>
        <tr>
          <td>Реализуемость CEO (B3)</td>
          ${altIds.map(a => {
            const f = feas.find(x => x.alternative === a);
            return `<td>${escapeHtml(f?.key_technical_load || '-')}</td>`;
          }).join('')}
        </tr>
        <tr>
          <td>Путь пользователя (B4)</td>
          ${altIds.map(a => {
            const u = uj.find(x => x.alternative === a);
            return `<td>${escapeHtml(u?.audience_fit_hypothesis || '-')}</td>`;
          }).join('')}
        </tr>
      </tbody>
    </table>

    <div class="grid-2">
      <div class="panel">
        <h4>Цена выбора (C5) и пороги (C4)</h4>
        <p>${escapeHtml(artifacts.choicePrice?.choice_price_summary || '-')}</p>
        ${thresholds.status === 'ok' ? `
          <ul>${(thresholds.thresholds || []).map(t => `<li>${escapeHtml(t.description)}</li>`).join('')}</ul>
        ` : `<div class="banner banner-warn">${escapeHtml(thresholds.reason || 'Пороги не рассчитаны')}</div>`}
      </div>
      <div class="panel">
        <h4>Противоречия (B6) и маршрут (${escapeHtml(artifacts.route?.route || '')})</h4>
        ${contradictions.length ? `<ul>${contradictions.map(c => `<li><b>${escapeHtml(c.id)}:</b> ${escapeHtml(c.message)}</li>`).join('')}</ul>` : '<p class="hint">Критических противоречий нет.</p>'}
        ${card.verification_actions ? `
          <h5>План проверки (D2):</h5>
          <ol>${card.verification_actions.map(v => `<li><b>${escapeHtml(v.action)}</b> (закрывает: ${escapeHtml(v.closes_assumption)})</li>`).join('')}</ol>
        ` : ''}
      </div>
    </div>
  `;
}

function renderTraceTab(steps, latestRun) {
  const el = document.getElementById('tab-trace');
  if (!steps.length) {
    el.innerHTML = '<p class="hint">Шаги трассировки отсутствуют.</p>';
    return;
  }
  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center">
      <h3>Трассировка <code>${escapeHtml(latestRun?.run_id || '')}</code></h3>
      <span class="hint">Шагов: ${steps.length} · Ошибок: ${latestRun?.error_count || 0}</span>
    </div>
    <table>
      <thead>
        <tr>
          <th>#</th><th>Навык</th><th>Этап</th><th>Тип / Инструмент</th><th>Статус</th><th>Latency</th><th>Токены</th><th>Ошибка / Guardrail</th>
        </tr>
      </thead>
      <tbody>
        ${steps.map(s => {
          const cls = s.error_type !== 'none' ? 'trace-row-err' : (s.status === 'fallback' ? 'trace-row-fb' : '');
          return `
            <tr class="${cls}">
              <td>${s.seq}</td>
              <td><b>${escapeHtml(s.skill_id)}</b> ${escapeHtml(s.skill_name)}</td>
              <td>${escapeHtml(s.stage_group)}</td>
              <td>${escapeHtml(s.step_type)}${s.tool_name ? ` · <code>${escapeHtml(s.tool_name)}</code>` : ''}</td>
              <td>${escapeHtml(s.status)}</td>
              <td>${s.latency_ms} мс</td>
              <td>${s.prompt_tokens + s.completion_tokens}</td>
              <td>${s.error_code ? `<code>${escapeHtml(s.error_code)}</code>: ${escapeHtml(s.error_message || '')}` : '-'}</td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
}

function renderRagTab(kase, evidence) {
  const el = document.getElementById('tab-rag');
  el.innerHTML = `
    <div class="grid-2">
      <div>
        <h3>Поиск в RAG (BM25)</h3>
        <form id="ragSearchForm" style="display:flex;gap:8px;margin-bottom:12px">
          <input name="query" style="flex:1" value="токены фреймворки установка Client Render" />
          <button type="submit" class="btn btn-primary">Найти</button>
        </form>
        <div id="ragResultsBox"><p class="hint">Поиск изолирован по документам этого кейса.</p></div>
        <h4>Документы (${evidence.length})</h4>
        <ul>
          ${evidence.map(e => `<li><code>${escapeHtml(e.evidence_id)}</code> <b>${escapeHtml(e.title)}</b> ${badge(e.status)}: ${escapeHtml(e.content)}</li>`).join('')}
        </ul>
      </div>
      <div>
        <h3>Пересмотр по фактам (E1-E2)</h3>
        <form id="revisionForm">
          <label>Заголовок нового факта
            <input name="title" required value="Результаты пилота установки MCP и поддержки" />
          </label>
          <label>Содержание свидетельства
            <textarea name="content" rows="3" required>На 5 тестовых запусках время поддержки выросло до 28 часов в месяц из-за различий кодеков.</textarea>
          </label>
          <label>Часы поддержки Client Render (ч/мес, опционально)
            <input name="supportHours" type="number" value="28" />
          </label>
          <label style="flex-direction:row;align-items:center;gap:8px">
            <input type="checkbox" name="goalChanged" /> Изменилась цель или критерии (пересчёт A3-A8)
          </label>
          <button type="submit" class="btn btn-accent">Запустить пересмотр E1-E2</button>
        </form>
      </div>
    </div>
  `;

  document.getElementById('ragSearchForm').onsubmit = async (e) => {
    e.preventDefault();
    const query = new FormData(e.target).get('query');
    await runUiAction(async () => {
      const { data } = await api(`/api/cases/${encodeURIComponent(kase.case_id)}/rag-search`, {
        method: 'POST',
        body: JSON.stringify({ query, topK: 4 }),
      });
      document.getElementById('ragResultsBox').innerHTML = `
        <div class="banner banner-info">Режим: <code>${escapeHtml(data.mode)}</code> · Чанков в индексе: ${data.totalChunks} · Найдено: ${data.results.length}</div>
        ${data.results.map(r => `
          <div class="panel" style="margin-bottom:8px;padding:10px">
            <div><b>${escapeHtml(r.title)}</b> <code>${escapeHtml(r.chunk_id)}</code> · Score: <b>${r.score}</b> ${badge(r.status)}</div>
            <div class="hint">${escapeHtml(r.excerpt)}</div>
          </div>
        `).join('')}
      `;
    });
  };

  document.getElementById('revisionForm').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const supportHours = Number(fd.get('supportHours'));
    const costPatch = Number.isFinite(supportHours) && supportHours > 0
      ? { 'Client Render': { ceo_support_hours_monthly: { value: supportHours, unit: 'hours', period: 'month', status: 'confirmed', source: 'Новое свидетельство E1' } } }
      : {};
    await runUiAction(async () => {
      await api(`/api/cases/${encodeURIComponent(kase.case_id)}/evidence`, {
        method: 'POST',
        body: JSON.stringify({
          triggerRevision: true,
          title: fd.get('title'),
          content: fd.get('content'),
          goalChanged: fd.get('goalChanged') === 'on',
          costPatch,
        }),
      });
      await loadInitial();
      await selectCase(kase.case_id);
    });
  };
}

function renderFeedbackTab(kase, latestRun, decisions, feedback = []) {
  const el = document.getElementById('tab-feedback');
  el.innerHTML = `
    <div class="grid-2">
      <div>
        <h3>Решения CEO (D4)</h3>
        ${decisions.length ? decisions.map(d => `
          <div class="panel" style="margin-bottom:10px">
            <div><code>${escapeHtml(d.decision_id)}</code> · v${d.case_version} · <b>${escapeHtml(d.action_type)}</b> ${d.selected_alternative ? `→ ${escapeHtml(d.selected_alternative)}` : ''}</div>
            <p>${escapeHtml(d.rationale)}</p>
          </div>
        `).join('') : '<p class="hint">Решений пока нет.</p>'}
        <h3 style="margin-top:16px">Отзывы CEO (${feedback.length})</h3>
        ${feedback.length ? feedback.map(f => `
          <div class="panel" style="margin-bottom:8px;padding:10px">
            <div><span class="pill pill-info">Оценка: ${f.rating}/5</span> <code>${escapeHtml(f.run_id)}</code> · <span class="hint">${escapeHtml(String(f.created_at).slice(0, 10))}</span></div>
            <p style="margin:6px 0 0">${escapeHtml(f.comment)}</p>
          </div>
        `).join('') : '<p class="hint">Отзывов пока нет.</p>'}
      </div>
      <div>
        <h3>Оценка прогона (Feedback)</h3>
        ${latestRun ? `
          <form id="feedbackForm">
            <label>Оценка качества (1-5)
              <select name="rating">
                <option value="5" selected>5: Отлично</option>
                <option value="4">4: Хорошо</option>
                <option value="3">3: Удовлетворительно</option>
                <option value="2">2: Пропущены факторы</option>
                <option value="1">1: Ошибка</option>
              </select>
            </label>
            <label>Комментарий
              <textarea name="comment" rows="3" required placeholder="Что сработало или требует правки?"></textarea>
            </label>
            <button type="submit" class="btn btn-primary">Сохранить</button>
            <span id="fbStatus" class="hint"></span>
          </form>
        ` : '<p class="hint">Нет активного прогона.</p>'}
      </div>
    </div>
  `;
  const fbForm = document.getElementById('feedbackForm');
  if (fbForm) {
    fbForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(fbForm);
      await runUiAction(async () => {
        await api(`/api/runs/${encodeURIComponent(latestRun.run_id)}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ rating: Number(fd.get('rating')), comment: fd.get('comment') }),
        });
        await selectCase(kase.case_id);
        const stEl = document.getElementById('fbStatus');
        if (stEl) stEl.textContent = 'Отзыв сохранён в SQLite!';
      });
    };
  }
}

// Tabs switching
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

// Chaos Lab buttons
document.querySelectorAll('[data-chaos]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const scenario = btn.dataset.chaos;
    await runUiAction(async () => {
      const { data } = await api(`/api/chaos/${encodeURIComponent(scenario)}`, { method: 'POST', body: '{}' });
      await loadInitial();
      if (data.caseId) await selectCase(data.caseId);
    });
  });
});

// New Case Dialog
document.getElementById('btnNewCase').onclick = () => document.getElementById('newCaseDialog').showModal();
document.getElementById('newCaseForm').onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const preset = fd.get('preset');
  const currency = fd.get('currency');
  const rawUnits = fd.get('monthlyUnits');
  const monthlyUnits = rawUnits ? Number(rawUnits) : null;

  const isQuant = preset === 'quantitative';
  const body = {
    title: fd.get('title'),
    prompt: fd.get('prompt'),
    goal: fd.get('title'),
    horizonMonths: Number(fd.get('horizonMonths') || 6),
    currency,
    volume: {
      monthly_units: monthlyUnits
        ? { value: monthlyUnits, unit: 'units', period: 'month', status: 'estimate', source: 'Форма CEO' }
        : { value: null, unit: 'units', period: 'month', status: 'unknown', source: 'Не задано' },
    },
    constraints: isQuant ? {
      budget_launch_max: { value: 2500, unit: currency, period: 'one_time', status: 'confirmed', source: 'Форма CEO' },
      monthly_operating_max: { value: 500, unit: currency, period: 'month', status: 'confirmed', source: 'Форма CEO' },
      ceo_dev_hours_max: { value: 120, unit: 'hours', period: 'one_time', status: 'confirmed', source: 'Форма CEO' },
      ceo_support_hours_monthly_max: { value: 25, unit: 'hours', period: 'month', status: 'confirmed', source: 'Форма CEO' },
      deliverable_complete_required: { value: true, unit: 'bool', period: 'per_video', status: 'confirmed', source: 'Форма CEO' },
    } : {
      budget_launch_max: { value: null, unit: currency, period: 'one_time', status: 'unknown', source: 'Не задано' },
      deliverable_complete_required: { value: true, unit: 'bool', period: 'per_video', status: 'confirmed', source: 'Форма CEO' },
    },
    costModel: isQuant ? {
      'Cloud Computing': {
        launch_cash: { value: 2800, unit: currency, period: 'one_time', status: 'estimate', source: 'Форма' },
        operating_monthly_base: { value: 180, unit: currency, period: 'month', status: 'confirmed', source: 'Форма' },
        variable_cost_per_unit: { value: 1.4, unit: currency, period: 'unit', status: 'estimate', source: 'Форма' },
        ceo_launch_hours: { value: 90, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Форма' },
        ceo_support_hours_monthly: { value: 10, unit: 'hours', period: 'month', status: 'estimate', source: 'Форма' },
        user_setup_minutes: { value: 5, unit: 'minutes', period: 'one_time', status: 'confirmed', source: 'Форма' },
      },
      'Client Render': {
        launch_cash: { value: 1400, unit: currency, period: 'one_time', status: 'estimate', source: 'Форма' },
        operating_monthly_base: { value: 45, unit: currency, period: 'month', status: 'confirmed', source: 'Форма' },
        variable_cost_per_unit: { value: 0.15, unit: currency, period: 'unit', status: 'estimate', source: 'Форма' },
        ceo_launch_hours: { value: 70, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Форма' },
        ceo_support_hours_monthly: { value: 16, unit: 'hours', period: 'month', status: 'estimate', source: 'Форма' },
        user_setup_minutes: { value: 25, unit: 'minutes', period: 'one_time', status: 'estimate', source: 'Форма' },
      },
      'Edit Library': {
        launch_cash: { value: 900, unit: currency, period: 'one_time', status: 'estimate', source: 'Форма' },
        operating_monthly_base: { value: 20, unit: currency, period: 'month', status: 'confirmed', source: 'Форма' },
        variable_cost_per_unit: { value: 0, unit: currency, period: 'unit', status: 'confirmed', source: 'Форма' },
        ceo_launch_hours: { value: 45, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Форма' },
        ceo_support_hours_monthly: { value: 8, unit: 'hours', period: 'month', status: 'estimate', source: 'Форма' },
        user_setup_minutes: { value: 45, unit: 'minutes', period: 'one_time', status: 'estimate', source: 'Форма' },
      },
    } : {},
  };

  await runUiAction(async () => {
    const { data } = await api('/api/cases', { method: 'POST', body: JSON.stringify(body) });
    document.getElementById('newCaseDialog').close();
    await loadInitial();
    if (data.caseId) await selectCase(data.caseId);
  });
};

// LLM Settings Dialog
document.getElementById('btnSettings').onclick = () => {
  if (state.config?.llm) {
    document.getElementById('cfgMode').value = state.config.llm.mode;
    document.getElementById('cfgBaseUrl').value = state.config.llm.baseUrl;
    document.getElementById('cfgModel').value = state.config.llm.model;
  }
  document.getElementById('llmDialog').showModal();
};
document.getElementById('llmForm').onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  await runUiAction(async () => {
    await api('/api/config/llm', {
      method: 'POST',
      body: JSON.stringify({
        mode: fd.get('mode'),
        baseUrl: fd.get('baseUrl'),
        model: fd.get('model'),
        apiKey: fd.get('apiKey'),
      }),
    });
    document.getElementById('llmDialog').close();
    await loadInitial();
  });
};

loadInitial().catch(err => {
  document.getElementById('caseHeaderCard').innerHTML = `<div class="banner banner-err">Ошибка загрузки: ${escapeHtml(err.message)}</div>`;
});
