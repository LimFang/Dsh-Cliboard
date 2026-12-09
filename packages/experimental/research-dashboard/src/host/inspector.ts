/** POSIX read-only collector, executed from memory using Python's standard library. */

export const INSPECTOR_SCRIPT = String.raw`
import concurrent.futures
import datetime
import getpass
import hashlib
import json
import os
import pathlib
import re
import socket
import sqlite3
import subprocess
import sys
import time

TOOLS = ('codex', 'opencode', 'agy', 'claude')
HOME = pathlib.Path(os.environ.get('DSH_HOST_CLI_HOME', str(pathlib.Path.home()))).resolve()
ROOTS = [HOME, pathlib.Path(os.environ.get('CODEX_HOME', str(HOME / '.codex'))).resolve(), pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR', str(HOME / '.claude'))).resolve(), pathlib.Path(os.environ.get('XDG_DATA_HOME', str(HOME / '.local/share'))).resolve() / 'opencode']
LIMIT = 30
FILE_LIMIT = 4000
PAGE_BYTES = 192 * 1024
LINE_BYTES = 48 * 1024
DIALOGUE_TURNS = 5
DIALOGUE_PAGES = 16


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def emit(value):
    print(json.dumps(value, ensure_ascii=True, separators=(',', ':')), flush=True)


def redact(text):
    text = re.sub(r'(?i)((?:api[_-]?key|password|secret|token)\s*[=:]\s*)[^\s,;]+', r'\1[redacted]', text)
    text = re.sub(r'(?i)(--(?:api-key|password|token|secret)\s+)\S+', r'\1[redacted]', text)
    text = re.sub(r'\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,})\b', '[redacted]', text)
    text = re.sub(r'(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+', r'\1[redacted]', text)
    return text


def inside(path):
    path = pathlib.Path(path).resolve()
    if not any(path == root or root in path.parents for root in ROOTS):
        raise ValueError('source_outside_account_home')
    return path


def json_value(text):
    try:
        value = json.loads(text)
        return value if isinstance(value, dict) else {}
    except (ValueError, TypeError):
        return {}


def text_of(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '\n'.join(text_of(item) for item in value)
    if isinstance(value, dict):
        return text_of(value.get('text', value.get('content', '')))
    return ''


def is_codex_environment(text):
    text = text.strip()
    return text.startswith('<environment_context>') and text.endswith('</environment_context>')


def entry(kind, text, timestamp=None):
    return {'kind': kind, 'text': redact(text[:12 * 1024]), 'time': timestamp if isinstance(timestamp, str) else None}


def file_page(path, before=None, window_bytes=PAGE_BYTES):
    path = inside(path)
    with path.open('rb') as stream:
        end = os.fstat(stream.fileno()).st_size
        if before is not None:
            end = min(end, int(before))
        start = max(0, end - window_bytes)
        boundary = True
        if start:
            stream.seek(start - 1)
            boundary = stream.read(1) == b'\n'
        stream.seek(start)
        data = stream.read(end - start)
    window = data
    if start and not boundary:
        newline = data.find(b'\n')
        if newline == -1:
            data = b''
        else:
            start += newline + 1
            data = data[newline + 1:]
    lines = data.splitlines(keepends=True)
    # An actively appended partial record is retried by the next detail request.
    if lines and not lines[-1].endswith(b'\n'):
        lines.pop()
    records = []
    for line in lines:
        records.append((start, json_value(line)))
        start += len(line)
    if not records and window:
        fragment = window[-12 * 1024:]
        position = end - len(fragment)
        records = [(position, {'_dsh_excerpt': fragment.decode('utf-8', 'replace')})]
        return records, str(position) if position else None, True
    return records, str(records[0][0]) if records and records[0][0] else None, end > window_bytes


def head_records(path):
    with inside(path).open('rb') as stream:
        data = stream.read(32 * 1024)
    return [json_value(line) for line in data.splitlines()[:20]]


def small_json(path):
    with inside(path).open('rb') as stream:
        return json_value(stream.read(LINE_BYTES))


def recent_files(root, suffix, depth, names=None, limit=LIMIT):
    root = inside(root)
    if not root.exists():
        return [], False
    found = []
    visited = 0
    pending = [(root, 0)]
    while pending and visited < FILE_LIMIT:
        directory, level = pending.pop()
        with os.scandir(directory) as entries:
            for item in entries:
                visited += 1
                if visited > FILE_LIMIT:
                    break
                if item.is_dir(follow_symlinks=False) and level < depth:
                    pending.append((pathlib.Path(item.path), level + 1))
                elif item.is_file(follow_symlinks=False) and item.name.endswith(suffix) and (names is None or item.name in names):
                    stat = item.stat(follow_symlinks=False)
                    found.append((stat.st_mtime, pathlib.Path(item.path)))
        # Codex date directories and Claude project directories are inspected newest first.
        pending.sort(key=lambda item: str(item[0]))
    found.sort(reverse=True)
    return found[:limit], bool(pending) or len(found) > limit or visited >= FILE_LIMIT


def tool_of(argv):
    for arg in argv[:2]:
        name = pathlib.Path(arg).name
        name = re.sub(r'\.(?:js|cjs|mjs)$', '', name)
        if name in TOOLS:
            return name
        if '/@anthropic-ai/claude-code/' in arg and name == 'cli':
            return 'claude'
    return None


def transcript_ids(path):
    name = path.name
    if name in ('transcript.jsonl', 'transcript_full.jsonl') and len(path.parts) >= 5:
        if path.parent.name == 'logs' and path.parent.parent.name == '.system_generated' and path.parents[3].name == 'brain':
            name = path.parents[2].name + '.jsonl'
    if name.endswith(('.jsonl', '.db')) and name != 'opencode.db':
        return re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', name)
    return []


def processes():
    rows = []
    warnings = []
    mac_directories = {}
    mac_session_ids = {}
    if sys.platform.startswith('linux'):
        for item in pathlib.Path('/proc').iterdir():
            if not item.name.isdigit():
                continue
            try:
                if item.stat().st_uid != os.geteuid():
                    continue
                fields = (item / 'stat').read_text().rsplit(')', 1)[1].split()
                if fields[0] in ('Z', 'X'):
                    continue
                argv = [arg.decode('utf-8', 'replace') for arg in (item / 'cmdline').read_bytes().split(b'\0') if arg]
                rows.append({'pid': int(item.name), 'parentPid': int(fields[1]), 'started': fields[19], 'argv': argv, 'proc': item})
            except (FileNotFoundError, ProcessLookupError):
                continue
            except PermissionError:
                warnings.append('process_permission_denied')
    elif sys.platform == 'darwin':
        output = subprocess.run(['/bin/ps', '-u', str(os.geteuid()), '-o', 'pid=,ppid=,lstart=,command='], capture_output=True, text=True, timeout=4, check=True).stdout
        for line in output.splitlines():
            fields = line.split(None, 7)
            if len(fields) == 8:
                rows.append({'pid': int(fields[0]), 'parentPid': int(fields[1]), 'started': ' '.join(fields[2:7]), 'argv': fields[7].split(), 'proc': None})
        tool_pids = [str(row['pid']) for row in rows if tool_of(row['argv'])]
        if tool_pids:
            try:
                output = subprocess.run(['/usr/sbin/lsof', '-a', '-p', ','.join(tool_pids[:400]), '-d', 'cwd,0-255', '-F', 'pfn'],
                                        capture_output=True, text=True, timeout=4).stdout
                pid = None
                descriptor = ''
                for line in output.splitlines():
                    if line.startswith('p'):
                        pid = int(line[1:])
                    elif line.startswith('f'):
                        descriptor = line[1:]
                    elif line.startswith('n') and pid is not None:
                        if descriptor == 'cwd':
                            mac_directories[pid] = line[1:]
                        elif descriptor.isdigit():
                            mac_session_ids.setdefault(pid, []).extend(transcript_ids(pathlib.Path(line[1:])))
            except (FileNotFoundError, subprocess.TimeoutExpired):
                warnings.append('process_details_unavailable')
    else:
        warnings.append('unsupported_process_platform')
    result = {tool: [] for tool in TOOLS}
    for row in rows:
        tool = tool_of(row['argv'])
        if not tool or len(result[tool]) >= 100:
            continue
        cwd = None
        ids = []
        try:
            if row['proc']:
                cwd = os.readlink(row['proc'] / 'cwd')
                for fd in (row['proc'] / 'fd').iterdir():
                    try:
                        ids.extend(transcript_ids(pathlib.Path(os.readlink(fd))))
                    except (FileNotFoundError, PermissionError):
                        continue
            else:
                cwd = mac_directories.get(row['pid'])
                ids.extend(mac_session_ids.get(row['pid'], []))
        except (FileNotFoundError, PermissionError, subprocess.TimeoutExpired):
            warnings.append('process_details_unavailable')
        for index, arg in enumerate(row['argv']):
            flag, equals, value = arg.partition('=')
            if equals and flag in ('--resume', '--session', '--session-id', '--conversation'):
                ids.append(value)
            elif arg in ('resume', '--resume', '--session', '--session-id', '--conversation', '-r') and index + 1 < len(row['argv']):
                ids.append(row['argv'][index + 1])
        children = [{'pid': child['pid'], 'command': redact(' '.join(child['argv']))[:4096]} for child in rows if child['parentPid'] == row['pid']][:20]
        result[tool].append({'pid': row['pid'], 'parentPid': row['parentPid'], 'started': row['started'], 'command': redact(' '.join(row['argv']))[:4096], 'cwd': cwd, 'sessionIds': sorted(set(ids)), 'children': children})
    return result, sorted(set(warnings))


def session(identifier, title, cwd, modified, source, format_name, identity=None, running=False):
    key = hashlib.sha256((str(identity or source) + ':' + str(identifier)).encode()).hexdigest()
    return {'key': key, 'id': str(identifier), 'title': redact(str(title))[:240], 'cwd': cwd, 'updatedAt': datetime.datetime.fromtimestamp(modified, datetime.timezone.utc).isoformat(), 'source': str(source), 'format': format_name, 'activity': 'running' if running else 'unknown'}


def open_database(path):
    path = inside(path)
    wal_path = pathlib.Path(str(path) + '-wal')
    if wal_path.exists() and not pathlib.Path(str(path) + '-shm').exists():
        raise ValueError('readonly_wal_requires_existing_shared_memory')
    database = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.2)
    database.row_factory = sqlite3.Row
    database.execute('PRAGMA query_only=ON')
    database.execute('PRAGMA trusted_schema=OFF')
    deadline = time.monotonic() + 3
    database.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
    return database


def named_sessions(path, id_field, title_field):
    if not path.is_file():
        return {}
    records, _, _ = file_page(path)
    return {
        record[id_field]: record
        for _, record in records
        if isinstance(record.get(id_field), str) and isinstance(record.get(title_field), str) and record[title_field].strip()
    }


def activity_visible(identifier, cwd, modified, processes, cutoff):
    return any(
        identifier in proc['sessionIds'] or (
            not proc['sessionIds'] and modified >= cutoff
            and (not cwd or not proc['cwd'] or cwd == proc['cwd'])
        )
        for proc in processes
    )


def transcript_running(tool, source):
    before = source.stat().st_size
    for _ in range(DIALOGUE_PAGES if tool == 'codex' else 1):
        records, cursor, _ = file_page(source, before)
        for _, record in reversed(records):
            if tool == 'agy':
                status = record.get('status')
                if status in ('RUNNING', 'DONE', 'ERROR', 'FAILED', 'CANCELLED'):
                    return status == 'RUNNING'
            elif record.get('type') == 'event_msg':
                event = record.get('payload', {}).get('type')
                if event in ('task_started', 'turn_started'):
                    return True
                if event in ('task_complete', 'turn_complete', 'turn_aborted'):
                    return False
        if before <= PAGE_BYTES:
            break
        # A page containing only a large record returns an excerpt, so step past it in full pages.
        before = int(cursor) if cursor and not (records and '_dsh_excerpt' in records[0][1]) else before - PAGE_BYTES
        if not before:
            break
    return False


def is_guardian_session(header):
    source = header.get('source')
    if header.get('thread_source') == 'guardian_review':
        return True
    if not isinstance(source, dict):
        return False
    return source.get('internal') == 'guardian' or source.get('subagent') == {'other': 'guardian'}


def guardian_parent(header):
    value = header.get('parent_thread_id') or header.get('forked_from_id')
    return value if isinstance(value, str) and len(value) <= 256 else None


def attribute_guardian_activity(sessions):
    parents = {
        item['reviewParentId'] for item in sessions
        if item.get('reviewParentId') and item['activity'] == 'running'
    }
    for item in sessions:
        if 'reviewParentId' not in item and item['id'] in parents:
            item['activity'] = 'reviewing'


def list_json_sessions(tool, processes, cutoff):
    names = {}
    if tool == 'codex':
        root = pathlib.Path(os.environ.get('CODEX_HOME', str(HOME / '.codex'))) / 'sessions'
        files, clipped = recent_files(root, '.jsonl', 3, limit=LIMIT * 2)
        names = named_sessions(root.parent / 'session_index.jsonl', 'id', 'thread_name')
    elif tool == 'claude':
        root = pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR', str(HOME / '.claude'))) / 'projects'
        files, clipped = recent_files(root, '.jsonl', 3)
    else:
        root = HOME / '.gemini/antigravity-cli'
        names = named_sessions(root / 'history.jsonl', 'conversationId', 'display')
        databases, db_clipped = recent_files(root / 'conversations', '.db', 0)
        transcripts, log_clipped = recent_files(root / 'brain', '.jsonl', 3, ('transcript.jsonl', 'transcript_full.jsonl'))
        sessions = {path.stem: (modified, path) for modified, path in databases}
        for modified, path in transcripts:
            if path.parent.parent.name == '.system_generated' and path.parent.name == 'logs':
                identifier = path.parents[2].name
                sessions.setdefault(identifier, (modified, path))
        files = sorted(sessions.values(), reverse=True)
        clipped = db_clipped or log_clipped
    result = []
    for modified, path in files:
        guardian = False
        parent = None
        if tool == 'agy':
            identifier = path.stem if path.suffix == '.db' else path.parents[2].name
            logs = root / 'brain' / identifier / '.system_generated/logs'
            transcripts = [logs / name for name in ('transcript_full.jsonl', 'transcript.jsonl') if (logs / name).is_file()]
            transcript = max(transcripts, key=lambda item: item.stat().st_mtime_ns) if transcripts else None
            source = transcript if transcript is not None else path
            records = head_records(source) if transcript is not None else []
            first = next((record for record in records if record.get('type') == 'USER_INPUT'), {})
            named = names.get(identifier, {})
            title = named.get('display') or text_of(first.get('content', '')) or identifier
            workspace = named.get('workspace')
            cwd = workspace if isinstance(workspace, str) else None
            format_name = 'agy-jsonl' if transcript is not None else 'agy-private-db'
            wal = pathlib.Path(str(path) + '-wal')
            modified = max(modified, wal.stat().st_mtime if wal.exists() else 0, source.stat().st_mtime)
        else:
            records = head_records(path)
            if tool == 'codex':
                header = next((record.get('payload', {}) for record in records if record.get('type') == 'session_meta'), {})
                filename_id = re.search(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', path.stem)
                identifier = header.get('id', filename_id.group(0) if filename_id else path.stem)
                cwd = header.get('cwd')
                guardian = is_guardian_session(header)
                parent = guardian_parent(header) if guardian else None
                prompts = (text_of(record.get('payload', {}).get('content', '')) for record in records
                           if record.get('type') == 'response_item' and record.get('payload', {}).get('role') == 'user')
                first = next((text for text in prompts if text and not is_codex_environment(text)), '')
                title = names.get(identifier, {}).get('thread_name') or first or identifier
            else:
                identifier = next((record.get('sessionId') for record in records if record.get('sessionId')), path.stem)
                cwd = next((record.get('cwd') for record in records if record.get('cwd')), None)
                first = next((record.get('message', {}) for record in records if record.get('type') == 'user' and not record.get('isMeta') and not record.get('isSidechain')), {})
                tail, _, _ = file_page(path, window_bytes=32 * 1024)
                title_records = records + [record for _, record in tail]
                title = next((
                    record[field] for field in ('customTitle', 'aiTitle')
                    for record in reversed(title_records)
                    if isinstance(record.get(field), str) and record[field].strip()
                ), None) or text_of(first.get('content', '')) or identifier
            source = path
            format_name = tool + '-jsonl'
        identity = root / 'conversations' / identifier if tool == 'agy' else None
        running = False
        if format_name in ('codex-jsonl', 'agy-jsonl'):
            updated = source.stat().st_mtime
            alive = activity_visible(identifier, cwd, updated, processes, cutoff)
            if not alive and parent and updated >= cutoff:
                alive = any(parent in proc['sessionIds'] for proc in processes)
            running = alive and transcript_running(tool, source)
        item = session(identifier, title, cwd, modified, source, format_name, identity, running)
        if guardian:
            item['reviewParentId'] = parent
        result.append(item)
    if tool == 'codex':
        attribute_guardian_activity(result)
        result.sort(key=lambda item: (item['activity'] != 'unknown', item['updatedAt']), reverse=True)
    else:
        result.sort(key=lambda item: item['updatedAt'], reverse=True)
    return result[:LIMIT], clipped or len(result) > LIMIT


def opencode_root():
    return inside(pathlib.Path(os.environ.get('XDG_DATA_HOME', str(HOME / '.local/share'))) / 'opencode')


def list_opencode(processes, cutoff):
    root = opencode_root()
    path = root / 'opencode.db'
    unsupported = False
    if path.exists():
        database = open_database(path)
        try:
            tables = {row[0] for row in database.execute("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('session', 'session_v2')")}
            result = {}
            clipped = False
            for table, format_name in (('session', 'opencode-sqlite'), ('session_v2', 'opencode-sqlite-v2')):
                if table not in tables:
                    continue
                columns = {row[1] for row in database.execute(f'PRAGMA table_info({table})')}
                activity = ', time_busy, time_idle' if {'time_busy', 'time_idle'} <= columns else ', NULL AS time_busy, NULL AS time_idle'
                rows = database.execute(f'SELECT id, title, directory, time_updated{activity} FROM {table} ORDER BY time_updated DESC LIMIT ?', (LIMIT + 1,)).fetchall()
                for row in rows[:LIMIT]:
                    modified = row['time_updated'] / 1000
                    busy = row['time_busy']
                    running = bool(busy and busy > (row['time_idle'] or 0)
                                   and activity_visible(row['id'], row['directory'], modified, processes, cutoff))
                    result[row['id']] = session(row['id'], row['title'] or row['id'], row['directory'], modified, path, format_name, running=running)
                clipped = clipped or len(rows) > LIMIT
            if tables:
                sessions = sorted(result.values(), key=lambda item: item['updatedAt'], reverse=True)
                return sessions[:LIMIT], clipped or len(sessions) > LIMIT, []
            unsupported = True
        finally:
            database.close()
    files, clipped = recent_files(root / 'storage/session', '.json', 1)
    result = []
    for modified, path in files:
        record = small_json(path)
        if record.get('id'):
            result.append(session(record['id'], record.get('title', record['id']), record.get('directory'), modified, path, 'opencode-json'))
    return result, clipped, ['unsupported_opencode_schema'] if unsupported else []


def collect(tool, processes, cutoff):
    try:
        if tool == 'opencode':
            sessions, clipped, warnings = list_opencode(processes, cutoff)
        else:
            sessions, clipped = list_json_sessions(tool, processes, cutoff)
            warnings = []
        return {'tool': tool, 'observedAt': now(), 'sessions': sessions, 'warnings': warnings, 'truncated': clipped, 'error': None}
    except (OSError, ValueError, TypeError, AttributeError, KeyError, sqlite3.Error) as error:
        message = type(error).__name__ + ': ' + str(error)[:200]
        return {'tool': tool, 'observedAt': now(), 'sessions': [], 'warnings': [message], 'truncated': False, 'error': message}


def codex_entries(record):
    payload = record.get('payload', {})
    timestamp = record.get('timestamp')
    if record.get('type') == 'session_meta':
        return [entry('context', json.dumps(payload, ensure_ascii=False), timestamp)]
    if record.get('type') == 'response_item':
        kind = payload.get('type')
        if kind == 'message' and payload.get('role') in ('user', 'assistant', 'developer', 'system'):
            text = text_of(payload.get('content', ''))
            role = payload['role'] if payload['role'] in ('user', 'assistant') else 'context'
            if role == 'user' and is_codex_environment(text):
                role = 'context'
            return [entry(role, text, timestamp)]
        if kind in ('function_call', 'custom_tool_call'):
            return [entry('tool-call', payload.get('name', '') + '\n' + text_of(payload.get('arguments', payload.get('input', ''))), timestamp)]
        if kind in ('function_call_output', 'custom_tool_call_output'):
            return [entry('tool-result', text_of(payload.get('output', '')), timestamp)]
    if record.get('type') in ('turn_context', 'compacted'):
        return [entry('context', json.dumps(payload, ensure_ascii=False), timestamp)]
    return []


def claude_entries(record):
    message = record.get('message', {})
    timestamp = record.get('timestamp')
    role = record.get('type')
    if role not in ('user', 'assistant'):
        if role in ('system', 'summary'):
            return [entry('context', json.dumps(record, ensure_ascii=False), timestamp)]
        return []
    content = message.get('content', '')
    if isinstance(content, str):
        return [entry('context' if record.get('isMeta') else role, content, timestamp)]
    result = []
    for block in content if isinstance(content, list) else []:
        if block.get('type') == 'tool_use':
            result.append(entry('tool-call', block.get('name', '') + '\n' + json.dumps(block.get('input', {}), ensure_ascii=False), timestamp))
        elif block.get('type') == 'tool_result':
            result.append(entry('tool-result', text_of(block.get('content', '')), timestamp))
        elif block.get('type') == 'text':
            result.append(entry('context' if record.get('isMeta') else role, block.get('text', ''), timestamp))
    return result


def agy_entries(record):
    kind = record.get('type')
    timestamp = record.get('created_at')
    content = text_of(record.get('content', ''))
    if kind in ('PLANNER_RESPONSE', 'MODEL_RESPONSE'):
        result = [entry('assistant', content, timestamp)] if content else []
        thinking = text_of(record.get('thinking', ''))
        if thinking:
            result.append(entry('context', thinking, timestamp))
        calls = record.get('tool_calls')
        if isinstance(calls, list) and calls:
            result.append(entry('tool-call', json.dumps(calls, ensure_ascii=False), timestamp))
        return result
    if kind == 'USER_INPUT':
        return [entry('user', content, timestamp)] if content else []
    role = {'TOOL_CALL': 'tool-call', 'TOOL_RESULT': 'tool-result'}.get(kind, 'event')
    return [entry(role, content or json.dumps(record, ensure_ascii=False), timestamp)]


def opencode_entries(part, timestamp=None):
    kind = part.get('type')
    if kind == 'text':
        return [entry(part.get('role', 'assistant'), text_of(part.get('text', '')), timestamp)]
    if kind == 'tool':
        state = part.get('state', {})
        result = [entry('tool-call', part.get('tool', '') + '\n' + json.dumps(state.get('input', {}), ensure_ascii=False), timestamp)]
        if 'output' in state or 'error' in state:
            result.append(entry('tool-result', text_of(state.get('output', state.get('error', ''))), timestamp))
        return result
    if kind in ('compaction', 'snapshot'):
        return [entry('context', json.dumps(part, ensure_ascii=False), timestamp)]
    return []


def opencode_v2_page(source, identifier, before):
    sequence, ordinal = map(int, before.split(':')) if before else (9223372036854775807, 9223372036854775807)
    database = open_database(source)
    try:
        split_parts = database.execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_part'").fetchone()
        if split_parts:
            assistant_parts = '''
                SELECT message.seq, part.ordinal, part.type, part.data
                FROM session_part AS part JOIN session_message AS message ON part.message_id = message.id
                WHERE part.session_id = :id AND message.seq <= :seq
            '''
        else:
            assistant_parts = '''
                SELECT message.seq, part.key, json_extract(part.value, '$.type'), part.value
                FROM session_message AS message, json_each(message.data, '$.content') AS part
                WHERE message.session_id = :id AND message.type = 'assistant' AND message.seq <= :seq
            '''
        rows = database.execute(f'''
            WITH records AS (
                SELECT seq, -1 AS ordinal, type, data FROM session_message
                WHERE session_id = :id AND type = 'user' AND seq <= :seq
                UNION ALL
                {assistant_parts}
            )
            SELECT seq, ordinal, type,
                substr(json_extract(data, '$.text'), 1, :size) AS text,
                json_extract(data, '$.name') AS name,
                substr(json_extract(data, '$.state.input'), 1, :size) AS input,
                substr(json_extract(data, '$.state.content'), 1, :size) AS output,
                substr(json_extract(data, '$.state.error'), 1, :size) AS error
            FROM records WHERE (seq, ordinal) < (:seq, :ordinal)
            ORDER BY seq DESC, ordinal DESC LIMIT 101
        ''', {'id': identifier, 'seq': sequence, 'ordinal': ordinal, 'size': LINE_BYTES}).fetchall()
    finally:
        database.close()
    items = []
    positions = []
    for row in reversed(rows[:100]):
        position = f"{row['seq']}:{row['ordinal']}"
        recorded = []
        if row['type'] in ('user', 'text', 'reasoning'):
            kind = {'user': 'user', 'text': 'assistant', 'reasoning': 'context'}[row['type']]
            recorded.append(entry(kind, row['text'] or ''))
        elif row['type'] == 'tool':
            recorded.append(entry('tool-call', (row['name'] or '') + '\n' + (row['input'] or '')))
            if row['output']:
                try:
                    output = text_of(json.loads(row['output']))
                except ValueError:
                    output = row['output']
                if output:
                    recorded.append(entry('tool-result', output))
            if row['error']:
                recorded.append(entry('tool-result', row['error']))
        items.extend(recorded)
        positions.extend([position] * len(recorded))
    more = len(rows) > 100
    cursor = f"{rows[99]['seq']}:{rows[99]['ordinal']}" if more else None
    return items, positions, cursor, more


def detail_page(request, dialogue=False):
    source = inside(request['source'])
    format_name = request['format']
    before = request.get('before')
    entries = []
    positions = []
    cursor = None
    truncated = False
    unavailable = None
    if format_name == 'agy-private-db':
        unavailable = 'private_transcript_format'
    elif format_name.endswith('-jsonl'):
        records, cursor, truncated = file_page(source, before)
        for position, record in records:
            previous_count = len(entries)
            if '_dsh_excerpt' in record:
                entries.append(entry('context', record['_dsh_excerpt']))
            elif format_name == 'codex-jsonl':
                entries.extend(codex_entries(record))
            elif format_name == 'claude-jsonl':
                entries.extend(claude_entries(record))
            else:
                entries.extend(agy_entries(record))
            positions.extend([position] * (len(entries) - previous_count))
    elif format_name == 'opencode-sqlite-v2':
        entries, positions, cursor, truncated = opencode_v2_page(source, request['id'], before)
    elif format_name == 'opencode-sqlite':
        database = open_database(source)
        try:
            rows = database.execute('''
                SELECT part.rowid AS position,
                    json_extract(part.data, '$.type') AS kind,
                    substr(json_extract(part.data, '$.text'), 1, ?) AS text,
                    json_extract(part.data, '$.tool') AS tool,
                    substr(json_extract(part.data, '$.state.input'), 1, ?) AS input,
                    substr(json_extract(part.data, '$.state.output'), 1, ?) AS output,
                    substr(json_extract(part.data, '$.state.error'), 1, ?) AS error,
                    json_extract(message.data, '$.role') AS role
                FROM part LEFT JOIN message ON part.message_id = message.id
                WHERE part.session_id = ? AND part.rowid < ?
                ORDER BY part.rowid DESC LIMIT 101
            ''', (LINE_BYTES, LINE_BYTES, LINE_BYTES, LINE_BYTES, request['id'], int(before) if before else 9223372036854775807)).fetchall()
            truncated = len(rows) > 100
            rows = rows[:100]
            cursor = str(rows[-1]['position']) if truncated else None
            for row in reversed(rows):
                previous_count = len(entries)
                state = {'input': json_value(row['input']) if row['input'] else {}}
                if row['output'] is not None:
                    state['output'] = row['output']
                if row['error'] is not None:
                    state['error'] = row['error']
                entries.extend(opencode_entries({'type': row['kind'], 'text': row['text'] or '', 'tool': row['tool'] or '', 'state': state, 'role': row['role'] or 'assistant'}))
                positions.extend([row['position']] * (len(entries) - previous_count))
        finally:
            database.close()
    elif format_name == 'opencode-json':
        paths, clipped = recent_files(opencode_root() / 'storage/part' / request['id'], '.json', 2)
        truncated = clipped
        for _, path in reversed(paths):
            recorded = opencode_entries(small_json(path))
            entries.extend(recorded)
            positions.extend([None] * len(recorded))
    else:
        unavailable = 'unsupported_transcript_format'
    if dialogue:
        pairs = [(item, position) for item, position in zip(entries, positions) if item['kind'] in ('user', 'assistant') and item['text'].strip()]
        entries = [item for item, _ in pairs]
        positions = [position for _, position in pairs]
    result = {'entries': entries, 'source': str(source), 'truncated': truncated, 'before': cursor, 'unavailable': unavailable}
    if any(len(item['text']) >= 12 * 1024 for item in entries):
        result['truncated'] = True
    # Apply the byte limit to the complete response, including JSON escaping and metadata.
    while len(json.dumps(result, ensure_ascii=True).encode()) > PAGE_BYTES and result['entries']:
        result['entries'].pop(0)
        result['truncated'] = True
        if positions:
            positions.pop(0)
            result['before'] = str(positions[0]) if positions and positions[0] else None
    return result, positions


def detail(request):
    if not request.get('dialogue'):
        return detail_page(request)[0]
    entries = []
    positions = []
    cursor = request.get('before')
    truncated = False
    for _ in range(DIALOGUE_PAGES):
        page, keys = detail_page({**request, 'before': cursor}, dialogue=True)
        entries[:0] = page['entries']
        positions[:0] = keys
        truncated = truncated or page['truncated']
        users = [index for index, item in enumerate(entries) if item['kind'] == 'user']
        next_cursor = page['before']
        if len(users) >= DIALOGUE_TURNS:
            start = users[-DIALOGUE_TURNS]
            if start:
                next_cursor = str(positions[start]) if positions[start] else next_cursor
                entries = entries[start:]
                positions = positions[start:]
            break
        if not next_cursor or next_cursor == cursor:
            break
        cursor = next_cursor
    page.update(entries=entries, before=next_cursor, truncated=truncated or bool(next_cursor))
    size = len(json.dumps(page, ensure_ascii=True).encode()) + 128
    while entries and size > PAGE_BYTES:
        # Keep the starts of turns readable when exceptionally long replies share the response.
        largest = max(entries, key=lambda item: len(item['text']))
        if len(largest['text']) <= 128:
            removed = entries.pop(0)
            size -= len(json.dumps(removed, ensure_ascii=True).encode()) + 2
            positions.pop(0)
            if positions and positions[0]:
                page['before'] = str(positions[0])
        else:
            previous_size = len(json.dumps(largest['text'], ensure_ascii=True).encode())
            largest['text'] = largest['text'][:len(largest['text']) // 2] + '…'
            size -= previous_size - len(json.dumps(largest['text'], ensure_ascii=True).encode())
        page['truncated'] = True
    return page


def main():
    request = json.load(sys.stdin)
    if request['operation'] == 'detail':
        emit({'kind': 'detail', 'detail': detail(request)})
        return
    observed, warnings = processes()
    scope = os.environ.get('DSH_HOST_CLI_SCOPE', 'container' if pathlib.Path('/.dockerenv').exists() else 'account')
    emit({'kind': 'host', 'host': {'version': 1, 'hostname': socket.gethostname(), 'username': getpass.getuser(), 'platform': sys.platform, 'scope': scope, 'observedAt': now(), 'processes': observed, 'warnings': warnings}})
    window = request.get('activityWindowMs', 0)
    cutoff = time.time() - window / 1000
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = {pool.submit(collect, tool, observed[tool], cutoff): tool for tool in TOOLS}
        for future in concurrent.futures.as_completed(futures):
            emit({'kind': 'tool', 'tool': futures[future], 'snapshot': future.result()})


try:
    main()
except Exception as error:
    emit({'kind': 'error', 'error': type(error).__name__ + ': ' + str(error)[:200]})
    sys.exit(1)
`
