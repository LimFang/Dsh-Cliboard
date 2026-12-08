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
import struct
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
DATABASE_BYTES = 64 * 1024 * 1024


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


def entry(kind, text, timestamp=None):
    return {'kind': kind, 'text': redact(text[:12 * 1024]), 'time': timestamp if isinstance(timestamp, str) else None}


def file_page(path, before=None):
    path = inside(path)
    with path.open('rb') as stream:
        end = os.fstat(stream.fileno()).st_size
        if before is not None:
            end = min(end, int(before))
        start = max(0, end - PAGE_BYTES)
        stream.seek(start)
        data = stream.read(end - start)
    if start:
        newline = data.find(b'\n')
        if newline == -1:
            return [], str(start), True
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
    return records, str(records[0][0]) if records and records[0][0] else None, end > PAGE_BYTES


def head_records(path):
    with inside(path).open('rb') as stream:
        data = stream.read(32 * 1024)
    return [json_value(line) for line in data.splitlines()[:20]]


def small_json(path):
    with inside(path).open('rb') as stream:
        return json_value(stream.read(LINE_BYTES))


def recent_files(root, suffix, depth):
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
                elif item.is_file(follow_symlinks=False) and item.name.endswith(suffix):
                    stat = item.stat(follow_symlinks=False)
                    found.append((stat.st_mtime, pathlib.Path(item.path)))
        # Codex date directories and Claude project directories are inspected newest first.
        pending.sort(key=lambda item: str(item[0]))
    found.sort(reverse=True)
    return found[:LIMIT], bool(pending) or len(found) > LIMIT or visited >= FILE_LIMIT


def tool_of(argv):
    for arg in argv[:2]:
        name = pathlib.Path(arg).name
        name = re.sub(r'\.(?:js|cjs|mjs)$', '', name)
        if name in TOOLS:
            return name
        if '/@anthropic-ai/claude-code/' in arg and name == 'cli':
            return 'claude'
    return None


def processes():
    rows = []
    warnings = []
    mac_directories = {}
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
        try:
            output = subprocess.run(['/usr/sbin/lsof', '-a', '-u', str(os.geteuid()), '-d', 'cwd', '-Fpn'], capture_output=True, text=True, timeout=4).stdout
            pid = None
            for line in output.splitlines():
                if line.startswith('p'):
                    pid = int(line[1:])
                elif line.startswith('n') and pid is not None:
                    mac_directories[pid] = line[1:]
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
                        name = pathlib.Path(os.readlink(fd)).name
                        if name.endswith(('.jsonl', '.db')) and name != 'opencode.db':
                            ids.extend(re.findall(r'[0-9a-f]{8}-[0-9a-f-]{27,}', name))
                    except (FileNotFoundError, PermissionError):
                        continue
            else:
                cwd = mac_directories.get(row['pid'])
        except (FileNotFoundError, PermissionError, subprocess.TimeoutExpired):
            warnings.append('process_details_unavailable')
        for index, arg in enumerate(row['argv'][:-1]):
            if arg in ('resume', '--resume', '--session', '--session-id', '--conversation', '-r'):
                ids.append(row['argv'][index + 1])
        children = [{'pid': child['pid'], 'command': redact(' '.join(child['argv']))[:4096]} for child in rows if child['parentPid'] == row['pid']][:20]
        result[tool].append({'pid': row['pid'], 'parentPid': row['parentPid'], 'started': row['started'], 'command': redact(' '.join(row['argv']))[:4096], 'cwd': cwd, 'sessionIds': sorted(set(ids)), 'children': children})
    return result, sorted(set(warnings))


def session(identifier, title, cwd, modified, source, format_name):
    key = hashlib.sha256((str(source) + ':' + str(identifier)).encode()).hexdigest()
    return {'key': key, 'id': str(identifier), 'title': redact(str(title))[:240], 'cwd': cwd, 'updatedAt': datetime.datetime.fromtimestamp(modified, datetime.timezone.utc).isoformat(), 'source': str(source), 'format': format_name, 'activity': 'unknown'}


def bounded_bytes(path):
    with inside(path).open('rb') as stream:
        if os.fstat(stream.fileno()).st_size > DATABASE_BYTES:
            raise ValueError('database_read_limit_64_mib')
        return stream.read(DATABASE_BYTES + 1)


def wal_checksum(data, endian, state=(0, 0)):
    first, second = state
    values = struct.unpack(endian + str(len(data) // 4) + 'I', data)
    for index in range(0, len(values), 2):
        first = (first + values[index] + second) & 0xffffffff
        second = (second + values[index + 1] + first) & 0xffffffff
    return first, second


def committed_database(path, wal_path):
    # Reconstruct the last committed WAL snapshot in bounded memory. Source DB,
    # WAL and SHM are never opened by SQLite, avoiding shared-memory read marks.
    # Frame checksums and commit markers follow sqlite.org/fileformat2.html#walformat.
    main = bounded_bytes(path)
    wal = bounded_bytes(wal_path)
    if len(wal) < 32:
        raise ValueError('database_wal_incomplete_retry')
    magic, version, page_size = struct.unpack('>III', wal[:12])
    if magic not in (0x377f0682, 0x377f0683) or version != 3007000 or page_size < 512 or page_size > 65536 or page_size & (page_size - 1):
        raise ValueError('unsupported_wal_header')
    endian = '<' if magic == 0x377f0682 else '>'
    checksum = wal_checksum(wal[:24], endian)
    if checksum != struct.unpack('>II', wal[24:32]):
        raise ValueError('database_wal_checksum_retry')
    frames = []
    committed = 0
    database_pages = 0
    for offset in range(32, len(wal) - page_size - 23, page_size + 24):
        header = wal[offset:offset + 24]
        page, size = struct.unpack('>II', header[:8])
        data = wal[offset + 24:offset + 24 + page_size]
        if header[8:16] != wal[16:24] or page == 0:
            break
        checksum = wal_checksum(data, endian, wal_checksum(header[:8], endian, checksum))
        if checksum != struct.unpack('>II', header[16:24]):
            break
        frames.append((page, data))
        if size:
            committed = len(frames)
            database_pages = size
    with wal_path.open('rb') as stream:
        current_header = stream.read(32)
    if current_header != wal[:32] or bounded_bytes(path) != main:
        raise ValueError('database_changed_during_read_retry')
    if not committed:
        raise ValueError('database_wal_no_committed_snapshot')
    size = database_pages * page_size
    if size > DATABASE_BYTES:
        raise ValueError('database_read_limit_64_mib')
    image = bytearray(main[:size])
    image.extend(b'\0' * (size - len(image)))
    for page, data in frames[:committed]:
        if page <= database_pages:
            image[(page - 1) * page_size:page * page_size] = data
    image[18:20] = b'\x01\x01'
    return bytes(image)


def open_database(path):
    path = inside(path)
    wal_path = pathlib.Path(str(path) + '-wal')
    if wal_path.exists() and wal_path.stat().st_size:
        database = sqlite3.connect(':memory:')
        try:
            database.deserialize(committed_database(path, wal_path))
        except Exception:
            database.close()
            raise
    else:
        if pathlib.Path(str(path) + '-journal').exists():
            raise ValueError('database_transaction_in_progress_retry')
        database = sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True, timeout=0.2)
    database.row_factory = sqlite3.Row
    database.execute('PRAGMA query_only=ON')
    database.execute('PRAGMA trusted_schema=OFF')
    deadline = time.monotonic() + 3
    database.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
    return database


def list_json_sessions(tool):
    if tool == 'codex':
        root = pathlib.Path(os.environ.get('CODEX_HOME', str(HOME / '.codex'))) / 'sessions'
        files, clipped = recent_files(root, '.jsonl', 3)
    elif tool == 'claude':
        root = pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR', str(HOME / '.claude'))) / 'projects'
        files, clipped = recent_files(root, '.jsonl', 3)
    else:
        root = HOME / '.gemini/antigravity-cli'
        files, clipped = recent_files(root / 'conversations', '.db', 0)
    result = []
    for modified, path in files:
        if tool == 'agy':
            identifier = path.stem
            transcript = root / 'brain' / identifier / '.system_generated/logs/transcript.jsonl'
            source = transcript if transcript.is_file() else path
            records = head_records(transcript) if transcript.is_file() else []
            first = next((record for record in records if record.get('type') == 'USER_INPUT'), {})
            title = text_of(first.get('content', '')) or identifier
            cwd = None
            format_name = 'agy-jsonl' if transcript.is_file() else 'agy-private-db'
            wal = pathlib.Path(str(path) + '-wal')
            modified = max(modified, wal.stat().st_mtime if wal.exists() else 0, source.stat().st_mtime)
        else:
            records = head_records(path)
            if tool == 'codex':
                header = next((record.get('payload', {}) for record in records if record.get('type') == 'session_meta'), {})
                identifier = header.get('id', path.stem)
                cwd = header.get('cwd')
                first = next((record.get('payload', {}) for record in records if record.get('type') == 'response_item' and record.get('payload', {}).get('role') == 'user'), {})
                title = text_of(first.get('content', '')) or identifier
            else:
                identifier = next((record.get('sessionId') for record in records if record.get('sessionId')), path.stem)
                cwd = next((record.get('cwd') for record in records if record.get('cwd')), None)
                first = next((record.get('message', {}) for record in records if record.get('type') == 'user' and not record.get('isMeta') and not record.get('isSidechain')), {})
                title = text_of(first.get('content', '')) or identifier
            source = path
            format_name = tool + '-jsonl'
        result.append(session(identifier, title, cwd, modified, source, format_name))
    return result, clipped


def opencode_root():
    return inside(pathlib.Path(os.environ.get('XDG_DATA_HOME', str(HOME / '.local/share'))) / 'opencode')


def list_opencode():
    root = opencode_root()
    path = root / 'opencode.db'
    if path.exists():
        database = open_database(path)
        try:
            rows = database.execute('SELECT id, title, directory, time_updated FROM session ORDER BY time_updated DESC LIMIT ?', (LIMIT + 1,)).fetchall()
            return [session(row['id'], row['title'], row['directory'], row['time_updated'] / 1000, path, 'opencode-sqlite') for row in rows[:LIMIT]], len(rows) > LIMIT
        finally:
            database.close()
    files, clipped = recent_files(root / 'storage/session', '.json', 1)
    result = []
    for modified, path in files:
        record = small_json(path)
        if record.get('id'):
            result.append(session(record['id'], record.get('title', record['id']), record.get('directory'), modified, path, 'opencode-json'))
    return result, clipped


def collect(tool):
    try:
        sessions, clipped = list_opencode() if tool == 'opencode' else list_json_sessions(tool)
        warnings = ['private_transcript_format'] if any(item['format'] == 'agy-private-db' for item in sessions) else []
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
            role = payload['role'] if payload['role'] in ('user', 'assistant') else 'context'
            return [entry(role, text_of(payload.get('content', '')), timestamp)]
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


def detail(request):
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
            if format_name == 'codex-jsonl':
                entries.extend(codex_entries(record))
            elif format_name == 'claude-jsonl':
                entries.extend(claude_entries(record))
            else:
                kind = {'USER_INPUT': 'user', 'MODEL_RESPONSE': 'assistant', 'PLANNER_RESPONSE': 'assistant', 'TOOL_CALL': 'tool-call', 'TOOL_RESULT': 'tool-result'}.get(record.get('type'), 'event')
                entries.append(entry(kind, text_of(record.get('content', '')) or json.dumps(record, ensure_ascii=False), record.get('created_at')))
            positions.extend([position] * (len(entries) - previous_count))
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
            entries.extend(opencode_entries(small_json(path)))
    else:
        unavailable = 'unsupported_transcript_format'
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
    return result


def main():
    request = json.load(sys.stdin)
    if request['operation'] == 'detail':
        emit({'kind': 'detail', 'detail': detail(request)})
        return
    observed, warnings = processes()
    scope = os.environ.get('DSH_HOST_CLI_SCOPE', 'container' if pathlib.Path('/.dockerenv').exists() else 'account')
    emit({'kind': 'host', 'host': {'version': 1, 'hostname': socket.gethostname(), 'username': getpass.getuser(), 'platform': sys.platform, 'scope': scope, 'observedAt': now(), 'processes': observed, 'warnings': warnings}})
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = {pool.submit(collect, tool): tool for tool in TOOLS}
        for future in concurrent.futures.as_completed(futures):
            emit({'kind': 'tool', 'tool': futures[future], 'snapshot': future.result()})


try:
    main()
except Exception as error:
    emit({'kind': 'error', 'error': type(error).__name__ + ': ' + str(error)[:200]})
    sys.exit(1)
`
