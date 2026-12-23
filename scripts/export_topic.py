"""Run unchanged upstream parser/writer; publish only progress metadata."""
import base64
import importlib.util
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlparse

import requests
from bs4 import BeautifulSoup

API = 'https://api.github.com'
REPO = os.environ.get('GITHUB_REPOSITORY', 'grimepro140-byte/4pda-topic-downloader')
BRANCH = 'progress'


def topic_id(value):
    value = value.strip()
    if value.isdigit():
        return value
    u = urlparse(value)
    if u.scheme != 'https' or u.netloc.lower() != '4pda.to' or u.path != '/forum/index.php':
        raise ValueError('Нужна HTTPS-ссылка на тему 4pda.to/forum/index.php?showtopic=…')
    result = parse_qs(u.query).get('showtopic', [''])[0]
    if not result.isdigit():
        raise ValueError('В ссылке нет номера темы showtopic')
    return result


class Progress:
    def __init__(self, request_id):
        if not re.fullmatch(r'[a-zA-Z0-9-]{8,64}', request_id):
            raise ValueError('Invalid request ID')
        self.request_id = request_id
        self.session = requests.Session()
        self.session.headers.update({'Authorization': 'Bearer ' + os.environ['GH_TOKEN'],
                                     'Accept': 'application/vnd.github+json',
                                     'X-GitHub-Api-Version': '2022-11-28'})
        self.endpoint = f'{API}/repos/{REPO}/contents/status/{request_id}.json'
        self.sha = None

    def ensure_branch(self):
        r = self.session.get(f'{API}/repos/{REPO}/git/ref/heads/{BRANCH}', timeout=30)
        if r.status_code == 404:
            ref = self.session.get(f'{API}/repos/{REPO}/git/ref/heads/main', timeout=30)
            ref.raise_for_status()
            r = self.session.post(f'{API}/repos/{REPO}/git/refs', json={
                'ref': 'refs/heads/' + BRANCH, 'sha': ref.json()['object']['sha']}, timeout=30)
            if r.status_code == 422:
                return
        r.raise_for_status()

    def publish(self, state):
        state['updated_at'] = datetime.now(timezone.utc).isoformat()
        payload = {'message': f'Progress {self.request_id}: {state["phase"]}',
                   'branch': BRANCH,
                   'content': base64.b64encode(json.dumps(state, ensure_ascii=False).encode()).decode()}
        if self.sha:
            payload['sha'] = self.sha
        for attempt in range(3):
            r = self.session.put(self.endpoint, json=payload, timeout=30)
            if r.status_code not in (409, 422):
                r.raise_for_status()
                self.sha = r.json()['content']['sha']
                return
            previous = self.session.get(self.endpoint, params={'ref': BRANCH}, timeout=30)
            if previous.status_code == 200:
                self.sha = previous.json()['sha']
                payload['sha'] = self.sha
            time.sleep(1)
        raise RuntimeError('Could not update progress')


def run():
    request_id = os.environ.get('REQUEST_ID') or ('manual-' + os.environ['GITHUB_RUN_ID'])
    progress = Progress(request_id)
    progress.ensure_branch()
    now = datetime.now(timezone.utc)
    state = {'request_id': request_id, 'phase': 'running', 'pages_done': 0, 'pages_total': None,
             'posts': 0, 'run_id': os.environ['GITHUB_RUN_ID'],
             'run_url': f'https://github.com/{REPO}/actions/runs/{os.environ["GITHUB_RUN_ID"]}',
             'started_at': now.isoformat(), 'expires_at': (now + timedelta(days=7)).isoformat()}
    Path('result').mkdir(exist_ok=True)
    posts, seen, pages, total = [], set(), [], None
    module = None
    try:
        topic = topic_id(os.environ['TOPIC_URL'])
        fmt = os.environ.get('EXPORT_FORMAT', 'txt')
        start = int(os.environ.get('START_PAGE', '1') or '1')
        end = int(os.environ.get('END_PAGE', '0') or '0')
        max_posts = int(os.environ.get('MAX_POSTS', '0') or '0')
        delay = float(os.environ.get('REQUEST_DELAY', '1') or '1')
        if fmt not in ('txt', 'md', 'json') or start < 1 or end < 0 or (end and end < start) or max_posts < 0 or not 0.5 <= delay <= 30:
            raise ValueError('Проверьте формат, диапазон страниц, лимит сообщений и задержку (0.5–30 с)')
        state.update(topic_id=topic, export_format=fmt, start_page=start, delay=delay, max_posts=max_posts, recent_logs=[])
        progress.publish(state)
        spec = importlib.util.spec_from_file_location('upstream', 'upstream/4pda_downloader.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        downloader = module.FourPdadownloader(topic, delay=delay)
        limit = int(os.environ.get('PAGE_LIMIT', '0'))
        last_publish = time.monotonic()
        for page in range(start, 20001):
            if page > start:
                time.sleep(downloader.delay)
            html = downloader.fetch_page(st=(page - 1) * 20)
            parsed = downloader.parse_page(html)
            if not parsed:
                raise RuntimeError(f'На странице {page} нет сообщений: проверка доступа или неизвестная разметка')
            soup = BeautifulSoup(html, 'lxml')
            if total is None:
                candidates = [int(x) for x in re.findall(r'(\d+)\s+страниц', soup.get_text(' ', strip=True), re.I)]
                total = max([downloader.total_pages] + candidates)
                if start > total:
                    raise ValueError(f'В теме {total} страниц; начальная страница {start} не существует')
                target_end = min(total, end) if end else total
                if limit:
                    target_end = min(target_end, start + limit - 1)
                state.update(pages_total=target_end-start+1, topic_pages_total=total, end_page=target_end)
                state['topic_title'] = downloader.topic_title
            new = [p for p in parsed if p['post_id'] not in seen]
            if not new:
                raise RuntimeError(f'Страница {page} повторяет предыдущие сообщения')
            for post in new:
                if max_posts and len(posts) >= max_posts:
                    break
                seen.add(post['post_id'])
                posts.append(post)
            pages.append(page)
            reached_limit = bool(max_posts and len(posts) >= max_posts)
            state.update(pages_done=len(pages), current_page=page, posts=len(posts))
            state['recent_logs'].append(f'Page {page}/{total}; posts={len(posts)}')
            state['recent_logs'] = state['recent_logs'][-8:]
            if page == start or page % 10 == 0 or time.monotonic()-last_publish >= 10 or page == target_end or reached_limit:
                progress.publish(state)
                last_publish = time.monotonic()
            print(state['recent_logs'][-1], flush=True)
            if reached_limit:
                state.update(pages_total=len(pages), end_page=page, stop_reason='max_posts')
                break
            if page >= target_end:
                break
        if pages != list(range(start, state['end_page'] + 1)):
            raise RuntimeError('Найдены пропущенные страницы')
        name = os.environ.get('OUTPUT_NAME', '').strip()
        name = module.sanitize_filename(name) if name else f'4pda-{topic}'
        name = re.sub(r'\.(txt|md|json)$', '', name, flags=re.I).strip('. ') or f'4pda-{topic}'
        filename = name + '.' + fmt
        if fmt == 'json':
            data = {'topic_id': topic, 'title': downloader.topic_title, 'total_posts': len(posts), 'posts': posts}
            (Path('result') / filename).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
        else:
            writer = module.save_as_txt if fmt == 'txt' else module.save_as_markdown
            writer(posts, topic, downloader.topic_title, str(Path('result') / filename))
        state.update(phase='uploading', filename=filename, complete=True, missing_pages=[])
    except Exception as exc:
        state.update(phase='failed', complete=False, error=str(exc))
        if module and posts:
            filename = f'4pda-{state["topic_id"]}.partial.txt'
            module.save_as_txt(posts, state['topic_id'], downloader.topic_title, str(Path('result') / filename))
            state['filename'] = filename
    state['pages_checked'] = pages
    Path('result/report.json').write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
    progress.publish(state)
    return 0 if state['complete'] else 1


def finalize():
    path = Path('result/report.json')
    if not path.exists():
        return 1
    state = json.loads(path.read_text(encoding='utf-8'))
    progress = Progress(state['request_id'])
    artifact_id = os.environ.get('ARTIFACT_ID', '')
    if artifact_id:
        state['artifact_url'] = state['run_url'] + '/artifacts/' + artifact_id
        state['artifact_id'] = artifact_id
        state['phase'] = 'complete' if state['complete'] else 'failed'
        state['expires_at'] = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()
    else:
        state.update(phase='failed', complete=False, error=state.get('error', 'Не удалось сохранить артефакт'))
    progress.publish(state)
    return 0 if state['complete'] else 1


if __name__ == '__main__':
    sys.exit(finalize() if '--finalize' in sys.argv else run())
