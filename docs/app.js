(() => {
  'use strict';
  const REPO = 'grimepro140-byte/4pda-topic-downloader';
  const API = 'https://api.github.com/repos/' + REPO;
  const RAW = 'https://raw.githubusercontent.com/' + REPO + '/progress/status/';
  const KEY = '4pda-jobs-v1';
  const $ = id => document.getElementById(id);
  const terminal = phase => ['complete', 'failed', 'cancelled', 'expired'].includes(phase);
  let active = null, state = null, busy = false, timer = null, lastRunCheck = 0;
  const progressCache = new Map(), anonymousReadAt = new Map();

  function jobs() {
    try { return JSON.parse(localStorage.getItem(KEY) || '[]').filter(j => Date.now() - j.created < 7 * 86400000).slice(0, 20); }
    catch { return []; }
  }
  function save(job) {
    const list = jobs().filter(j => j.id !== job.id);
    list.unshift(job);
    try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, 20))); } catch {}
    renderHistory();
  }
  function renderHistory() {
    $('history').replaceChildren();
    const list = jobs();
    $('emptyHistory').hidden = !!list.length;
    for (const job of list) {
      const row = document.createElement('div'); row.className = 'job';
      const text = document.createElement('div');
      const title = document.createElement('strong'); title.textContent = job.title || ('Тема ' + job.topic);
      const sub = document.createElement('small');
      sub.textContent = new Date(job.created).toLocaleString('ru-RU') + (job.format ? ' · ' + job.format.toUpperCase() : '') + (job.phase === 'complete' ? ' · Готово' : '');
      text.append(title, sub);
      const button = document.createElement('button'); button.className = 'secondary'; button.textContent = 'Открыть'; button.onclick = () => watch(job);
      row.append(text, button); $('history').append(row);
    }
  }
  async function api(path, options = {}) {
    const token = $('token').value.trim();
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...options.headers };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(API + path, { ...options, headers, cache: 'no-store' });
    if (!response.ok) {
      const messages = {401: 'GitHub отклонил токен. Проверьте срок действия.', 403: 'GitHub запретил запрос. Проверьте разрешения Actions и лимит API.', 404: 'Workflow недоступен. Проверьте, что токен выдан для 4pda-topic-downloader.'};
      throw Error(messages[response.status] || ('Ошибка GitHub: ' + response.status));
    }
    return response.status === 204 ? null : response.json();
  }
  function parseTopic(value) {
    if (/^\d+$/.test(value)) return value;
    let url; try { url = new URL(value); } catch { throw Error('Вставьте ссылку на тему 4PDA или её номер.'); }
    if (url.protocol !== 'https:' || url.host !== '4pda.to' || url.pathname !== '/forum/index.php' || !/^\d+$/.test(url.searchParams.get('showtopic') || ''))
      throw Error('Нужна ссылка https://4pda.to/forum/index.php?showtopic=номер');
    return url.searchParams.get('showtopic');
  }
  function formOptions() {
    const start = Number($('startPage').value || 1), end = Number($('endPage').value || 0);
    const max = Number($('maxPosts').value || 0), delay = Number($('delay').value || 1);
    if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < 0 || (end && end < start)) throw Error('Проверьте диапазон страниц.');
    if (!Number.isInteger(max) || max < 0 || !Number.isFinite(delay) || delay < .5 || delay > 30) throw Error('Лимит сообщений должен быть целым; задержка — от 0,5 до 30 секунд.');
    return {export_format: $('format').value, start_page: String(start), end_page: end ? String(end) : '', max_posts: max ? String(max) : '', delay: String(delay), output_name: $('outputName').value.trim()};
  }
  function safeLink(url) {
    try { const u = new URL(url); return u.origin === 'https://github.com' && u.pathname.startsWith('/' + REPO + '/actions/runs/') ? u.href : null; }
    catch { return null; }
  }
  function duration(seconds) {
    seconds = Math.max(0, Math.round(seconds));
    if (seconds < 60) return seconds + ' с';
    if (seconds < 3600) return Math.floor(seconds / 60) + ' мин ' + seconds % 60 + ' с';
    return Math.floor(seconds / 3600) + ' ч ' + Math.floor(seconds % 3600 / 60) + ' мин';
  }
  function clock() {
    if (!state || !active) return;
    const now = terminal(state.phase) ? Date.parse(state.updated_at) || Date.now() : Date.now();
    const elapsed = Math.max(0, (now - (Date.parse(state.started_at) || active.created)) / 1000);
    $('elapsed').textContent = duration(elapsed);
    const count = state.pages_done || 0, total = state.pages_total || 0;
    $('eta').textContent = state.phase === 'complete' ? 'Готово' : count > 1 && total > count ? '≈ ' + duration(elapsed / count * (total - count)) : 'Считаем…';
    $('speed').textContent = count > 1 && elapsed > 0 ? (count / elapsed * 60).toFixed(1) + ' стр/мин' : '—';
  }
  function render(update) {
    state = { ...(state || {}), ...update };
    const phase = state.phase;
    const names = {queued: 'В очереди', preparing: 'Подготовка', running: 'Скачиваем', uploading: 'Сохраняем файл', complete: 'Готово', failed: 'Ошибка', cancelled: 'Отменено', expired: 'Срок хранения истёк'};
    $('status').hidden = false;
    $('phase').textContent = names[phase] || 'Ожидание';
    $('phase').dataset.phase = phase;
    $('title').textContent = state.topic_title || ('Тема ' + (active?.topic || '4PDA'));
    const total = state.pages_total || 0, done = state.pages_done || 0;
    const percent = phase === 'complete' ? 100 : total ? Math.min(99, done / total * 100) : 0;
    $('percent').textContent = Math.floor(percent) + '%';
    $('progress').value = percent;
    $('progressFill').style.width = percent + '%';
    $('progressTrack').classList.toggle('waiting', !total && !terminal(phase));
    $('pageCount').textContent = total ? done.toLocaleString('ru-RU') + ' / ' + total.toLocaleString('ru-RU') : '—';
    $('posts').textContent = (state.posts || 0).toLocaleString('ru-RU');
    $('scope').textContent = state.start_page ? 'Страницы ' + state.start_page + '–' + (state.end_page || '…') + (state.export_format ? ' · ' + state.export_format.toUpperCase() : '') : 'Все страницы темы';
    $('detail').textContent = phase === 'queued' ? 'GitHub ожидает свободный сервер…' : phase === 'preparing' ? 'Устанавливаем парсер и подключаемся к теме…' : phase === 'uploading' ? 'Страницы прочитаны. Сохраняем результат на 7 дней…' : phase === 'complete' ? 'Файл готов. Срок хранения — 7 дней.' : state.current_page ? 'Читаем страницу ' + state.current_page + ' из ' + state.topic_pages_total : 'Загружаем страницы темы…';
    $('statusError').textContent = state.error || '';
    const stage = ({queued: 0, preparing: 1, running: 2, uploading: 3, complete: 4})[phase] ?? 2;
    document.querySelectorAll('.stage').forEach((el, index) => {
      el.classList.toggle('done', index < stage); el.classList.toggle('current', index === stage && !terminal(phase));
    });
    const logs = Array.isArray(state.recent_logs) && state.recent_logs.length ? state.recent_logs : total && done ? ['Page ' + (state.current_page || done) + '/' + (state.topic_pages_total || total) + '; posts=' + (state.posts || 0)] : ['Ожидаем первые данные от парсера…'];
    $('logs').textContent = logs.join('\n');
    $('updated').textContent = state.updated_at ? 'Обновлено в ' + new Date(state.updated_at).toLocaleTimeString('ru-RU') : 'Ожидание обновления';
    const runUrl = safeLink(state.run_url);
    if (runUrl) { $('runLink').href = runUrl; $('runLink').hidden = false; active.run = String(state.run_id); }
    $('cancel').hidden = !active?.run || terminal(phase);
    $('cancel').disabled = !$('token').value.trim();
    $('cancel').title = $('token').value.trim() ? '' : 'Для остановки подключите GitHub';
    const artifact = safeLink(state.artifact_url);
    const expired = state.expires_at && Date.parse(state.expires_at) < Date.now();
    $('download').hidden = !artifact || !terminal(phase) || expired;
    if (artifact) { $('download').href = artifact; $('download').textContent = state.complete ? 'Скачать ' + (state.export_format || 'txt').toUpperCase() + ' в ZIP ↓' : 'Скачать незавершённую часть ↓'; }
    if (expired) $('statusError').textContent = 'Прошло 7 дней. Запустите новую выгрузку, чтобы получить файл снова.';
    $('start').disabled = false;
    if (active && state.topic_id) {
      Object.assign(active, {topic: state.topic_id, title: state.topic_title, format: state.export_format || active.format, phase});
      save(active);
    }
    clock();
    if (terminal(phase)) clearInterval(timer);
  }
  async function readProgress(id) {
    const token = $('token').value.trim();
    if (token || Date.now() - (anonymousReadAt.get(id) || 0) >= 90000) {
      anonymousReadAt.set(id, Date.now());
      const headers = {Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'};
      if (token) headers.Authorization = 'Bearer ' + token;
      const response = await fetch(API + '/contents/status/' + encodeURIComponent(id) + '.json?ref=progress&t=' + Date.now(), {headers, cache: 'no-store'});
      if (response.status === 404) return null;
      if (response.ok) {
        const file = await response.json();
        const bytes = Uint8Array.from(atob(file.content.replace(/\s/g, '')), c => c.charCodeAt(0));
        const data = JSON.parse(new TextDecoder().decode(bytes));
        if (data.request_id !== id) throw Error('Не совпадает идентификатор выгрузки');
        progressCache.set(id, data);
        return data;
      }
      if (token && response.status === 401) throw Error('Токен недействителен. Подключите GitHub заново.');
    }
    const response = await fetch(RAW + encodeURIComponent(id) + '.json?t=' + Math.floor(Date.now() / 5000), {cache: 'no-store', credentials: 'omit'});
    if (response.status === 404) return null;
    if (!response.ok) throw Error('Не удалось обновить прогресс (' + response.status + '). Повторим автоматически.');
    const data = await response.json();
    if (data.request_id !== id) throw Error('Не совпадает идентификатор выгрузки');
    const cached = progressCache.get(id);
    if (cached && Date.parse(cached.updated_at) > Date.parse(data.updated_at)) return cached;
    progressCache.set(id, data);
    return data;
  }
  async function poll() {
    if (!active || busy) return;
    busy = true;
    const id = active.id;
    try {
      const progress = await readProgress(id);
      if (active.id !== id) return;
      if (progress) {
        render(progress); $('connection').textContent = 'Прогресс обновляется автоматически';
        if (terminal(progress.phase)) return;
        if (Date.now() - Date.parse(progress.updated_at) < 90000) return;
      }
      if (Date.now() - lastRunCheck < ($('token').value.trim() ? 20000 : 90000)) return;
      lastRunCheck = Date.now();
      let run;
      if (active.run) run = await api('/actions/runs/' + active.run);
      else {
        const data = await api('/actions/workflows/export-topic.yml/runs?event=workflow_dispatch&per_page=50');
        run = data.workflow_runs.find(r => r.display_title === '4PDA ' + id);
      }
      if (run) {
        active.run = String(run.id);
        if (run.status === 'completed') {
          if (run.conclusion !== 'success') render({phase: run.conclusion === 'cancelled' ? 'cancelled' : 'failed', error: run.conclusion === 'cancelled' ? 'Задача остановлена.' : 'Задача завершилась с ошибкой. Откройте журнал GitHub.', run_url: run.html_url, run_id: String(run.id)});
        } else if (!progress) render({phase: run.status === 'in_progress' ? 'preparing' : 'queued', run_url: run.html_url, run_id: String(run.id)});
      }
    } catch (error) { $('connection').textContent = error.message; }
    finally { busy = false; }
  }
  function watch(job) {
    active = {...job}; state = null; lastRunCheck = 0;
    const params = new URLSearchParams({job: job.id});
    if (/^\d+$/.test(job.topic)) params.set('topic', job.topic);
    window.history.replaceState(null, '', '?' + params);
    clearInterval(timer); $('download').hidden = true; $('runLink').hidden = true; $('cancel').disabled = false;
    render({phase: 'queued'}); poll(); timer = setInterval(poll, 5000);
  }
  async function discover() {
    try {
      const data = await api('/actions/workflows/export-topic.yml/runs?event=workflow_dispatch&per_page=20');
      const run = data.workflow_runs.find(r => r.status !== 'completed');
      if (!run) return;
      const id = run.display_title === '4PDA ' + run.id ? 'manual-' + run.id : run.display_title.replace(/^4PDA /, '');
      if (/^[a-zA-Z0-9-]{8,64}$/.test(id) && active?.id !== id) watch({id, run: String(run.id), topic: '…', created: Date.parse(run.created_at)});
    } catch {}
  }
  $('start').onclick = async () => {
    $('error').textContent = '';
    try {
      const topic = parseTopic($('topic').value.trim()), options = formOptions();
      if (!$('token').value.trim()) { $('authbox').open = true; $('token').focus(); throw Error('Подключите GitHub, чтобы запустить скачивание.'); }
      const job = {id: crypto.randomUUID(), topic, format: options.export_format, created: Date.now()};
      $('start').disabled = true;
      await api('/actions/workflows/export-topic.yml/dispatches', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ref: 'main', inputs: {topic_url: 'https://4pda.to/forum/index.php?showtopic=' + topic, request_id: job.id, page_limit: '0', ...options}})});
      save(job); watch(job); $('status').scrollIntoView({behavior: 'smooth', block: 'start'});
    } catch (error) { $('error').textContent = error.message; $('start').disabled = false; }
  };
  $('refresh').onclick = poll;
  $('cancel').onclick = async () => {
    if (!active?.run) return;
    try { await api('/actions/runs/' + active.run + '/cancel', {method: 'POST'}); $('cancel').disabled = true; $('connection').textContent = 'Запрошена остановка…'; }
    catch (error) { $('error').textContent = error.message; }
  };
  $('token').addEventListener('change', () => { $('authLabel').textContent = $('token').value.trim() ? 'GitHub подключён · настройки доступа' : 'Подключить GitHub для запуска'; if (active) { if (state) render(state); poll(); } });
  $('format').addEventListener('change', () => { $('formatHint').textContent = ({txt: 'Обычный текст для чтения и поиска.', md: 'Markdown с цитатами, кодом и текстом спойлеров.', json: 'Структурированные сообщения для обработки.'})[$('format').value]; });
  renderHistory();
  const initial = new URLSearchParams(location.search);
  if (/^[a-zA-Z0-9-]{8,64}$/.test(initial.get('job') || '')) watch({id: initial.get('job'), topic: initial.get('topic') || '…', created: Date.now()});
  else { const previous = jobs()[0]; if (previous) watch(previous); discover(); }
  setInterval(clock, 1000);
})();
