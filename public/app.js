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
  banner.hidden = false;
}

function clearUiError() {
  const banner = document.getElementById('uiErrorBanner');
  if (banner) {
    banner.hidden = true;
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
  } else {
    document.getElementById('caseHeaderCard').innerHTML =
      '<h1>Новый разбор</h1><p class="hint">Создайте кейс, чтобы сравнить варианты запуска.</p>';
  }
}

const CASE_ORIGINS = {
  real_interview_case: 'Интервью CEO',
  chaos_injection: 'Стресс-тест',
  interactive_live: 'Рабочий кейс',
};
const RUN_LABELS = {
  waiting_h1: 'Ждёт подтверждения',
  waiting_h2: 'Ждёт решения',
  completed: 'Завершён',
  completed_with_fallback: 'Завершён с резервным режимом',
  blocked: 'Остановлен',
  failed: 'Ошибка',
};
const DECISION_LABELS = {
  select_alternative: 'Выбран формат',
  run_verification_plan: 'Согласован план проверки',
  narrow_scope: 'Сужен объём запуска',
  defer: 'Решение отложено',
};

function renderCasesList() {
  document.getElementById('casesCount').textContent = String(state.cases.length);
  const el = document.getElementById('casesList');
  const query = document.getElementById('caseSearch').value.trim().toLowerCase();
  const cases = state.cases.filter(c => !query || `${c.title} ${c.case_id}`.toLowerCase().includes(query));
  const scrollTop = el.scrollTop;
  el.innerHTML = cases.map(c => `
    <button type="button" class="case-item ${c.case_id === state.activeCaseId ? 'active' : ''}"
      data-case-id="${escapeHtml(c.case_id)}" aria-current="${c.case_id === state.activeCaseId ? 'true' : 'false'}">
      <span class="case-item-title">${escapeHtml(c.title.replace(' (реальный кейс из интервью CEO)', ''))}</span>
      <span class="case-item-meta">${escapeHtml(CASE_ORIGINS[c.dataset_origin] || 'Учебный кейс')}</span>
    </button>
  `).join('') || '<p class="hint">Кейсы не найдены.</p>';
  el.scrollTop = scrollTop;
}

let caseRequest = 0;
window.selectCase = async function selectCase(caseId) {
  await runUiAction(async () => {
    const request = ++caseRequest;
    const { data } = await api(`/api/cases/${encodeURIComponent(caseId)}`);
    if (request !== caseRequest) return;
    state.activeCaseId = caseId;
    state.detail = data;
    renderCasesList();
    renderWorkspace();
  });
};

function renderStepper(latestRun) {
  const steps = document.querySelectorAll('#stepper .step');
  document.getElementById('stepper').hidden = !latestRun;
  steps.forEach(s => {
    s.classList.remove('done', 'current', 'blocked');
    s.removeAttribute('aria-current');
  });
  if (!latestRun) return;
  const st = latestRun.status;
  if (st === 'blocked') {
    steps[0].classList.add('blocked');
    return;
  }
  if (st === 'waiting_h1') {
    steps[0].classList.add('done');
    steps[1].classList.add('current');
    steps[1].setAttribute('aria-current', 'step');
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
    steps[4].setAttribute('aria-current', 'step');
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

  const title = kase.title.replace(' (реальный кейс из интервью CEO)', '');
  const goal = payload.goal && payload.goal !== kase.title ? payload.goal : '';
  const custom = payload.alternatives?.some(alt => alt?.custom === true);
  document.querySelector('.tabs').hidden = false;
  document.querySelector('.tab-content.active').hidden = false;
  document.getElementById('caseHeaderCard').innerHTML = `
    <p class="case-context">${escapeHtml(CASE_ORIGINS[kase.dataset_origin] || 'Учебный кейс')} <span>·</span> Версия ${kase.current_version}</p>
    <h1>${escapeHtml(title)}</h1>
    ${goal ? `<p class="case-goal">${escapeHtml(goal)}</p>` : ''}
    <p class="case-facts">
      ${payload.horizon_months ? `<span>Горизонт <strong>${escapeHtml(payload.horizon_months)} мес</strong></span>` : ''}
      <span>Валюта <strong>${escapeHtml(payload.currency || 'USD')}</strong></span>
      ${payload.volume?.monthly_units?.value ? `<span>Объём <strong>${escapeHtml(payload.volume.monthly_units.value)} ${custom ? 'ед./мес' : 'видео/мес'}</strong></span>` : ''}
      ${kase.historical_ceo_choice ? `<span>Из интервью <strong>${escapeHtml(kase.historical_ceo_choice)}</strong></span>` : ''}
    </p>
  `;

  // Active Action Zone (H1, H2, Blocked, or Completed)
  const actionEl = document.getElementById('activeActionZone');
  actionEl.classList.toggle('after-result', latestRun?.status === 'waiting_h2');
  actionEl.hidden = latestRun?.status === 'completed' && cp.artifacts?.route?.route === 'D2_VERIFICATION_PLAN';
  if (!latestRun) {
    actionEl.innerHTML = '<p>Прогонов по кейсу ещё нет.</p>';
  } else if (latestRun.status === 'waiting_h1') {
    const gaps = cp.clarificationPacket || cp.validation?.materialGaps || [];
    actionEl.innerHTML = `
      <h2>Подтвердите условия</h2>
      <p class="hint">После подтверждения агент запустит сравнение по трём направлениям.</p>
      ${gaps.length ? `
        <h3>Что нужно уточнить</h3>
        <form id="clarifyForm">
          ${gaps.map(g => `
            <label>${escapeHtml(g.question)} <span class="hint">(${escapeHtml(g.impact)})</span>
              <input name="${escapeHtml(g.field)}" placeholder="Число или unknown" />
            </label>
          `).join('')}
          <button type="submit" class="btn btn-secondary">Применить уточнения</button>
        </form>
      ` : ''}
      <div class="form-actions">
        <button class="btn btn-primary" onclick="approveH1('${escapeHtml(latestRun.run_id)}', 'approve')">Подтвердить условия (H1)</button>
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
    const feasible = Object.entries(cp.artifacts?.constraints?.byAlternative || {})
      .find(([, result]) => result.admissibility === 'feasible')?.[0];
    const alts = (payload.alternatives || []).map(a => (typeof a === 'string' ? a : a.name || a.id));
    actionEl.innerHTML = `
      <h2>Решение CEO (H2)</h2>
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
              ${alts.map(a => `<option value="${escapeHtml(a)}" ${a === (custom ? feasible : 'Client Render') ? 'selected' : ''}>${escapeHtml(a)}</option>`).join('')}
            </select>
          </label>
        </div>
        <label>Обоснование и допущения CEO
          <textarea name="rationale" rows="2" required>${route === 'D2_VERIFICATION_PLAN' ? 'Количественные данные не подтверждены: нужен пилот проверки (D2).' : 'Выбрано по матрице допустимости, цене выбора и порогам.'}</textarea>
        </label>
        <div class="form-actions">
          <button type="submit" class="btn btn-accent">Зафиксировать решение CEO</button>
          <button type="button" class="btn btn-ghost" onclick="testVersionConflict('${escapeHtml(latestRun.run_id)}', ${latestRun.case_version})">Проверить конфликт версий</button>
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
        <strong>${escapeHtml(RUN_LABELS[latestRun.status])}</strong>
        <p><code>${escapeHtml(latestRun.primary_error_code || 'ERR')}</code> · этап ${escapeHtml(latestRun.primary_failed_skill || '—')}</p>
        <button class="btn btn-secondary" type="button" onclick="activateTab('trace', true)">Открыть трассировку</button>
      </div>
    `;
  } else {
    const dec = decisions[0];
    actionEl.innerHTML = `
      <div class="banner banner-ok">
        <strong>${escapeHtml(DECISION_LABELS[dec?.action_type] || RUN_LABELS[latestRun.status] || 'Прогон завершён')}</strong>
        ${dec?.selected_alternative ? ` · ${escapeHtml(dec.selected_alternative)}` : ''}
        ${dec?.rationale ? `<p>${escapeHtml(dec.rationale)}</p>` : ''}
      </div>
    `;
  }

  // Tab 1: Comparison Matrix & Choice Price
  renderComparisonTab(latestRun);
  // Tab 2: Execution Trace
  renderTraceTab(latestTrace, latestRun);
  // Tab 3: RAG & Revision
  renderRagTab(kase, evidence, custom);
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

function renderComparisonTab(latestRun) {
  const el = document.getElementById('comparisonResult');
  const artifacts = latestRun?.checkpoint?.artifacts;
  if (!artifacts) {
    el.replaceChildren();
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

  const needsVerification = artifacts.route?.route === 'D2_VERIFICATION_PLAN';
  const actions = card.verification_actions || [];
  const matrix = `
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
  `;
  el.innerHTML = `
    ${needsVerification ? `
      <section class="verification">
        <div class="result-label">D2 · План проверки</div>
        <h2>Сначала подтвердить данные</h2>
        ${artifacts.route.reason ? `<p>${escapeHtml(artifacts.route.reason)}</p>` : ''}
        ${actions.length ? `<ol class="verification-list">${actions.map(item => `
          <li><strong>${escapeHtml(item.action)}</strong><span>${escapeHtml(item.closes_assumption)}</span></li>
        `).join('')}</ol>` : ''}
      </section>
      <details class="disclosure"><summary>Матрица альтернатив</summary><div class="table-scroll" tabindex="0" role="region" aria-label="Матрица альтернатив">${matrix}</div></details>
    ` : `
      <section>
        <div class="result-heading">
          <div>
            <div class="result-label">D1 · Сравнение</div>
            <h2>Матрица альтернатив</h2>
          </div>
          ${latestRun.status === 'waiting_h2' ? '<a class="btn btn-secondary" href="#activeActionZone">К решению CEO</a>' : ''}
        </div>
        ${artifacts.route?.reason ? `<p class="hint">${escapeHtml(artifacts.route.reason)}</p>` : ''}
        <div class="table-scroll" tabindex="0" role="region" aria-label="Матрица альтернатив">${matrix}</div>
      </section>
    `}
    <details class="disclosure">
      <summary>Цена выбора, пороги и противоречия</summary>
      <div class="detail-body">
        <p>${escapeHtml(artifacts.choicePrice?.choice_price_summary || 'Цена выбора ещё не рассчитана.')}</p>
        ${thresholds.status === 'ok' ? `
          <ul>${(thresholds.thresholds || []).map(t => `<li>${escapeHtml(t.description)}</li>`).join('')}</ul>
        ` : `<p class="hint">${escapeHtml(thresholds.reason || 'Пороги не рассчитаны')}</p>`}
        ${contradictions.length ? `<h3>Противоречия</h3><ul>${contradictions.map(c => `<li>${escapeHtml(c.message)}</li>`).join('')}</ul>` : ''}
      </div>
    </details>
  `;
}

function renderTraceTab(steps, latestRun) {
  const el = document.getElementById('tab-trace');
  if (!steps.length) {
    el.innerHTML = '<p class="hint">Шаги трассировки отсутствуют.</p>';
    return;
  }
  el.innerHTML = `
    <h2>Трассировка</h2>
    <p class="hint">Шагов: ${steps.length} · Ошибок: ${latestRun?.error_count || 0} · ${escapeHtml(latestRun?.total_latency_ms ?? '—')} мс</p>
    <details class="disclosure trace-meta">
      <summary>Данные прогона</summary>
      <p><code>${escapeHtml(latestRun?.run_id || '—')}</code> · v${escapeHtml(latestRun?.case_version || '—')} · Агент ${escapeHtml(latestRun?.agent_version || '—')} · ${escapeHtml(latestRun?.llm_mode || '—')}</p>
      <p>Токенов: ${(latestRun?.prompt_tokens || 0) + (latestRun?.completion_tokens || 0)} · Стоимость: $${Number(latestRun?.estimated_cost_usd || 0).toFixed(5)}</p>
    </details>
    <div class="table-scroll" tabindex="0" role="region" aria-label="Шаги прогона"><table>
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
    </table></div>
  `;
}

function renderRagTab(kase, evidence, custom) {
  const el = document.getElementById('tab-rag');
  el.innerHTML = `
    <div class="grid-2">
      <div>
        <h2>Поиск по основаниям</h2>
        <form id="ragSearchForm" class="inline-form">
          <input name="query" aria-label="Поиск по документам кейса" required value="${custom ? '' : 'токены фреймворки установка Client Render'}" />
          <button type="submit" class="btn btn-primary">Найти</button>
        </form>
        <div id="ragResultsBox"><p class="hint">Поиск по документам текущего кейса.</p></div>
        <details class="disclosure"><summary>Документы (${evidence.length})</summary>
        <ul>
          ${evidence.map(e => `<li><code>${escapeHtml(e.evidence_id)}</code> <b>${escapeHtml(e.title)}</b> ${badge(e.status)}: ${escapeHtml(e.content)}</li>`).join('')}
        </ul></details>
      </div>
      <div>
        <h2>Пересмотр по фактам</h2>
        <form id="revisionForm">
          <label>Заголовок нового факта
            <input name="title" required value="${custom ? '' : 'Результаты пилота установки MCP и поддержки'}" />
          </label>
          <label>Содержание свидетельства
            <textarea name="content" rows="3" required>${custom ? '' : 'На 5 тестовых запусках время поддержки выросло до 28 часов в месяц из-за различий кодеков.'}</textarea>
          </label>
          ${custom ? '' : `<label>Часы поддержки Client Render (ч/мес, опционально)
            <input name="supportHours" type="number" value="28" />
          </label>`}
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
        <h2>Решения CEO</h2>
        ${decisions.length ? decisions.map(d => `
          <div class="panel" style="margin-bottom:10px">
            <div><code>${escapeHtml(d.decision_id)}</code> · v${d.case_version} · <strong>${escapeHtml(DECISION_LABELS[d.action_type] || d.action_type)}</strong> ${d.selected_alternative ? `· ${escapeHtml(d.selected_alternative)}` : ''}</div>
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

const tabs = [...document.querySelectorAll('[role="tab"]')];
function activateTab(name, focus = false) {
  tabs.forEach(tab => {
    const selected = tab.dataset.tab === name;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', selected);
    tab.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    panel.classList.toggle('active', selected);
    panel.hidden = !selected;
    if (selected && focus) tab.focus();
  });
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => activateTab(tab.dataset.tab));
  tab.addEventListener('keydown', event => {
    const keys = { ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 };
    if (!(event.key in keys)) return;
    event.preventDefault();
    activateTab(tabs[keys[event.key]].dataset.tab, true);
  });
});

const caseNavigation = document.getElementById('caseNavigation');
const compactLayout = matchMedia('(max-width: 760px)');
caseNavigation.open = !compactLayout.matches;
compactLayout.addEventListener('change', event => { caseNavigation.open = !event.matches; });
document.getElementById('caseSearch').addEventListener('input', renderCasesList);
document.getElementById('casesList').addEventListener('click', async event => {
  const item = event.target.closest('[data-case-id]');
  if (!item) return;
  await selectCase(item.dataset.caseId);
  activateTab('comparison', true);
  if (compactLayout.matches) caseNavigation.open = false;
});

// Chaos Lab buttons
document.querySelectorAll('[data-chaos]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const scenario = btn.dataset.chaos;
    await runUiAction(async () => {
      const { data } = await api(`/api/chaos/${encodeURIComponent(scenario)}`, { method: 'POST', body: '{}' });
      await loadInitial();
      if (data.caseId) await selectCase(data.caseId);
      activateTab('comparison', true);
    });
  });
});

// New case inputs use the same cost schema as the calculator.
const newCaseForm = document.getElementById('newCaseForm');
const customCase = document.getElementById('customCase');
const alternativesBox = document.getElementById('caseAlternatives');
const newCaseError = document.getElementById('newCaseError');
const costFields = [
  ['launch_cash', 'Расходы на запуск', 'currency', 'one_time'],
  ['operating_monthly_base', 'Постоянные расходы в месяц', 'currency', 'month'],
  ['variable_cost_per_unit', 'Расходы на единицу', 'currency', 'unit'],
  ['ceo_launch_hours', 'Часы CEO на запуск', 'hours', 'one_time'],
  ['ceo_support_hours_monthly', 'Часы поддержки в месяц', 'hours', 'month'],
  ['user_setup_minutes', 'Настройка для пользователя, мин', 'minutes', 'one_time'],
];
const limitFields = [
  ['budget_launch_max', 'currency', 'one_time'],
  ['monthly_operating_max', 'currency', 'month'],
  ['ceo_dev_hours_max', 'hours', 'one_time'],
  ['ceo_support_hours_monthly_max', 'hours', 'month'],
];

function updateAlternativeControls() {
  const rows = [...alternativesBox.children];
  rows.forEach((row, index) => {
    row.querySelector('legend').textContent = `Вариант ${index + 1}`;
    row.querySelector('button').disabled = rows.length <= 2;
  });
}

function addAlternative(focus = false) {
  const row = document.createElement('fieldset');
  row.className = 'alternative-fields';
  row.innerHTML = `
    <legend></legend>
    <div class="alternative-heading">
      <label>Название<input name="alternativeName" required maxlength="80" /></label>
      <button type="button" class="btn btn-ghost">Удалить</button>
    </div>
    <label>Как работает вариант<input name="deliveryMode" maxlength="160" /></label>
    <label>Выдаёт готовый результат
      <select name="completeDeliverable">
        <option value="">Неизвестно</option>
        <option value="yes">Да</option>
        <option value="no">Нет</option>
      </select>
    </label>
    <div class="grid-2">
      ${costFields.map(([key, label]) => `<label>${label}<input name="${key}" type="number" min="0" step="any" /></label>`).join('')}
    </div>`;
  alternativesBox.append(row);
  row.querySelector('button').addEventListener('click', () => {
    row.remove();
    updateAlternativeControls();
    document.getElementById('btnAddAlternative').focus();
  });
  updateAlternativeControls();
  if (focus) row.querySelector('input').focus();
}

function syncCaseProfile() {
  const active = newCaseForm.elements.preset.value === 'custom';
  if (active !== !customCase.hidden) {
    for (const field of [newCaseForm.elements.title, newCaseForm.elements.prompt]) {
      if (active && field.value === field.defaultValue.trim()) field.value = '';
      if (!active && !field.value.trim()) field.value = field.defaultValue;
    }
  }
  customCase.hidden = !active;
  customCase.disabled = !active;
  newCaseError.hidden = true;
  if (active && !alternativesBox.children.length) {
    addAlternative();
    addAlternative();
  }
}

document.getElementById('btnAddAlternative').onclick = () => addAlternative(true);
newCaseForm.elements.preset.addEventListener('change', syncCaseProfile);
document.getElementById('btnNewCase').onclick = () => {
  syncCaseProfile();
  document.getElementById('newCaseDialog').showModal();
};

function readCustomCase(fd, currency) {
  const alternatives = [];
  const prices = [];
  const usedNames = new Set();
  const entry = (raw, unit, period, status = 'estimate') => ({
    value: raw === '' ? null : Number(raw),
    status: raw === '' ? 'unknown' : status,
    unit: unit === 'currency' ? currency : unit,
    period,
    source: 'Форма CEO',
  });
  for (const row of alternativesBox.children) {
    const input = name => row.querySelector(`[name="${name}"]`).value.trim();
    const name = input('alternativeName');
    const key = name.toLowerCase();
    if (!name || usedNames.has(key) || Object.hasOwn(Object.prototype, name)) {
      throw new Error('Введите разные названия для вариантов.');
    }
    usedNames.add(key);
    const complete = input('completeDeliverable');
    alternatives.push({ id: name, name, custom: true, delivery_mode: input('deliveryMode'),
      complete_deliverable: complete ? complete === 'yes' : null });
    prices.push([name, Object.fromEntries(costFields.map(([key, , unit, period]) =>
      [key, entry(input(key), unit, period)]))]);
  }
  const constraints = Object.fromEntries(limitFields.map(([key, unit, period]) =>
    [key, entry(fd.get(key), unit, period, 'confirmed')]));
  constraints.deliverable_complete_required = {
    value: fd.has('completeRequired'), unit: 'bool', status: 'confirmed', source: 'Форма CEO',
  };
  const userDeliverable = fd.get('userDeliverable').trim();
  if (userDeliverable.length < 3) throw new Error('Опишите ожидаемый результат для пользователя.');
  return {
    userDeliverable,
    alternatives,
    constraints,
    costModel: Object.fromEntries(prices),
  };
}

newCaseForm.onsubmit = async e => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const preset = fd.get('preset');
  const currency = fd.get('currency');
  const rawUnits = fd.get('monthlyUnits');
  const monthlyUnits = rawUnits ? Number(rawUnits) : null;
  newCaseError.hidden = true;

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

  const submit = newCaseForm.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    if (preset === 'custom') Object.assign(body, readCustomCase(fd, currency));
    const { data } = await api('/api/cases', { method: 'POST', body: JSON.stringify(body) });
    document.getElementById('newCaseDialog').close();
    await loadInitial();
    if (data.caseId) await selectCase(data.caseId);
    activateTab('comparison', true);
  } catch (error) {
    newCaseError.textContent = error.message;
    newCaseError.hidden = false;
    if (document.getElementById('newCaseDialog').open) {
      newCaseError.scrollIntoView({ block: 'nearest' });
    } else {
      showUiError(error.message);
    }
  } finally {
    submit.disabled = false;
  }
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
