"""Extended Spin backend with runtime SECoP management, history storage, and HTTP APIs."""

from spin.backend import Backend, Update, State, Reply, Request as SpinRequest, fixup_params
from spin.config import Device as ConfigDevice, Param
import asyncio
from bisect import bisect_left, bisect_right
from collections import deque
import csv
from datetime import datetime, timezone
import enum
from itertools import groupby, islice
from operator import itemgetter
import os, json
import psycopg
import socket
import shutil
import shutil
import sys
import threading
import time
import importlib
from urllib.parse import quote, urlparse
import mlzlog
from spin import secop as spin_secop
from spin.utils import extract_addr
from frappy.client import SecopClient
from frappy.lib.enum import EnumMember
from flask import Flask, jsonify, request, send_file
from flask_cors import CORS
from werkzeug.serving import make_server
from functools import wraps

from configuration.nexus_export import NexusRunExporter, inspect_export_object, list_export_files, resolve_export_file
from configuration.ws_hub import update_hub


DATA_EXPORT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'data_exports'))
DEFAULT_POSTGRES_STORAGE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'postgres_data'))
ASSETS_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), 'assets'))
LAYOUT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'layout'))
EXTRA_CSV_EXPORT_DIRS = set()
SECOP_STREAM_READER_LIMIT = 10 * 1024 * 1024


def _split_csv_env(name):
    """Split a comma-separated environment variable into trimmed entries."""
    raw_value = str(os.environ.get(name, '') or '').strip()
    if not raw_value:
        return []
    return [item.strip() for item in raw_value.split(',') if item.strip()]


def _cors_origins_config():
    """Return the allowed CORS origin configuration for the Flask API."""
    return '*'


def _api_auth_token():
    """Return the configured API authentication token, if any."""
    return str(os.environ.get('SPIN_API_AUTH_TOKEN', '') or '').strip()


def _is_loopback_host(host):
    """Return whether a host string targets the local loopback interface."""
    normalized = str(host or '').strip().lower()
    return normalized in {'127.0.0.1', 'localhost', '::1'}


def _is_private_ipv4(host):
    """Return whether a host string is a private IPv4 address."""
    parts = str(host or '').split('.')
    if len(parts) != 4:
        return False
    try:
        octets = [int(part) for part in parts]
    except ValueError:
        return False
    if any(octet < 0 or octet > 255 for octet in octets):
        return False

    first, second = octets[0], octets[1]
    if first == 10:
        return True
    if first == 172 and 16 <= second <= 31:
        return True
    if first == 192 and second == 168:
        return True
    return False

def _require_api_auth():
    """Wrap Flask handlers that are intended to require API authentication."""
    def decorator(view_func):
        """Decorate one Flask view function with authentication handling."""
        @wraps(view_func)
        def wrapped(*args, **kwargs):
            """Invoke the wrapped Flask view function."""
            return view_func(*args, **kwargs)

        return wrapped

    return decorator


def _read_json_body(required=False):
    """Parse the current Flask request body and validate it as a JSON object."""
    data = request.get_json(force=False, silent=True)
    if data is None:
        if required:
            return None, (jsonify({'status': 'error', 'error': 'invalid or missing JSON body'}), 400)
        return {}, None
    if not isinstance(data, dict):
        return None, (jsonify({'status': 'error', 'error': 'JSON body must be an object'}), 400)
    return data, None


def _parse_positive_float(value, default_value):
    """Parse a numeric input and enforce that it is greater than zero."""
    if value in (None, ''):
        return float(default_value)
    parsed = float(value)
    if parsed <= 0:
        raise ValueError('value must be greater than 0')
    return parsed


def _parse_addr_payload(data, backend=None):
    """Extract a host:port target from an API payload."""
    addr = str(data.get('addr') or '').strip()
    if addr:
        try:
            host, port_raw = addr.rsplit(':', 1)
        except ValueError:
            raise ValueError('addr must be in host:port format')
    else:
        host = str(data.get('host') or '').strip()
        port_raw = data.get('port')

    if not host or port_raw in (None, ''):
        raise ValueError('missing addr or command target')

    try:
        port = int(port_raw)
    except (TypeError, ValueError):
        raise ValueError('port must be an integer')

    if port < 1 or port > 65535:
        raise ValueError('port must be between 1 and 65535')

    return f'{host}:{port}'


def _list_saved_layout_names():
    """Return the sorted list of saved layout names without file extensions."""
    if not os.path.isdir(LAYOUT_DIR):
        return []

    names = []
    for fname in os.listdir(LAYOUT_DIR):
        if fname.endswith('.json'):
            names.append(fname[:-5])
    return sorted(names)


def _resolve_layout_file_path(name):
    """Resolve a layout name to a validated JSON file path."""
    raw_name = str(name or '').strip()
    if not raw_name:
        raise ValueError('missing layout name')

    safe_name = os.path.basename(raw_name)
    if safe_name != raw_name:
        raise ValueError('invalid layout name')

    return os.path.join(LAYOUT_DIR, safe_name + '.json')


def _load_saved_layout(name):
    """Load one saved layout JSON document by name."""
    file_path = _resolve_layout_file_path(name)
    if not os.path.exists(file_path):
        raise FileNotFoundError(file_path)

    with open(file_path, 'r') as handle:
        return json.load(handle)


def ensure_data_export_dir():
    """Ensure that the default CSV export directory exists."""
    try:
        os.makedirs(DATA_EXPORT_DIR, exist_ok=True)
    except Exception as exc:
        print(f'Failed to create data export dir {DATA_EXPORT_DIR}: {exc}')


def _all_csv_export_dirs():
    """Return every directory that may contain CSV exports."""
    ensure_data_export_dir()
    directories = {DATA_EXPORT_DIR}
    directories.update(path for path in EXTRA_CSV_EXPORT_DIRS if path)
    return sorted(directories)


def register_csv_export_dir(path):
    """Register an additional absolute directory for CSV export lookup."""
    if not path:
        return
    EXTRA_CSV_EXPORT_DIRS.add(os.path.abspath(path))


def _safe_csv_export_name(file_name):
    """Validate and normalize a CSV export file name."""
    safe_name = os.path.basename(str(file_name or '').strip())
    if not safe_name:
        raise ValueError('missing CSV file name')
    if not safe_name.lower().endswith('.csv'):
        raise ValueError('CSV file must end with .csv')
    return safe_name


def resolve_csv_export_file(file_name):
    """Resolve a CSV export file name against all registered export directories."""
    safe_name = _safe_csv_export_name(file_name)
    for directory in _all_csv_export_dirs():
        file_path = os.path.join(directory, safe_name)
        if os.path.isfile(file_path):
            return file_path
    raise FileNotFoundError(safe_name)


def _read_plot_history_limit():
    """Read the optional in-memory plot history cap from the environment."""
    raw_value = str(os.environ.get('PLOT_HISTORY_LIMIT', '')).strip()
    if not raw_value:
        return None
    try:
        parsed = int(raw_value)
    except Exception:
        return None
    return parsed if parsed > 0 else None


def _storage_alert_thresholds():
    """Return normalized warning and critical storage alert thresholds."""
    def _safe_percent(name, fallback):
        """Parse a bounded percentage value from the environment."""
        raw_value = os.environ.get(name, fallback)
        try:
            value = float(raw_value)
        except Exception:
            value = float(fallback)
        return max(1.0, min(value, 99.9))

    warn_percent = _safe_percent('STORAGE_ALERT_WARN_PERCENT', 85)
    critical_percent = _safe_percent('STORAGE_ALERT_CRITICAL_PERCENT', 95)
    if critical_percent <= warn_percent:
        critical_percent = min(99.9, warn_percent + 5.0)
    return warn_percent, critical_percent


def resolve_storage_monitor_path():
    """Resolve the filesystem path that should be monitored for storage usage."""
    configured_path = str(os.environ.get('STORAGE_MONITOR_PATH') or os.environ.get('POSTGRES_STORAGE_PATH') or '').strip()
    if configured_path:
        return os.path.abspath(configured_path)
    if is_running_in_docker():
        return '/app/postgres_data'
    return DEFAULT_POSTGRES_STORAGE_DIR


def get_storage_monitor_status(backend=None):
    """Collect filesystem and database size information for the storage monitor."""
    monitor_path = resolve_storage_monitor_path()
    if not os.path.exists(monitor_path):
        monitor_path = DATA_EXPORT_DIR if os.path.exists(DATA_EXPORT_DIR) else os.path.abspath(os.path.dirname(__file__))

    usage = shutil.disk_usage(monitor_path)
    used_percent = (float(usage.used) / float(usage.total) * 100.0) if usage.total else 0.0
    warn_percent, critical_percent = _storage_alert_thresholds()
    level = 'normal'
    if used_percent >= critical_percent:
        level = 'critical'
    elif used_percent >= warn_percent:
        level = 'warning'

    database_bytes = None
    if backend and hasattr(backend, '_open_history_db_connection'):
        try:
            with backend._open_history_db_connection() as connection:
                row = connection.execute(
                    'SELECT pg_database_size(current_database())'
                ).fetchone()
            database_bytes = int(row[0]) if row and row[0] is not None else None
        except Exception:
            database_bytes = None

    return {
        'monitor_path': monitor_path,
        'filesystem_total_bytes': int(usage.total),
        'filesystem_used_bytes': int(usage.used),
        'filesystem_free_bytes': int(usage.free),
        'filesystem_used_percent': round(used_percent, 2),
        'warning_percent': warn_percent,
        'critical_percent': critical_percent,
        'level': level,
        'database_bytes': database_bytes,
    }


class CsvDataSaver:
    """Periodically snapshot live backend values into a CSV export file."""
    def __init__(self, backend):
        """Initialize saver state for one backend instance."""
        self._backend = backend
        self._lock = threading.Lock()
        self._thread = None
        self._stop_event = threading.Event()
        self._is_running = False
        self._file_path = None
        self._directory = None
        self._file_name = None
        self._interval_seconds = 10.0
        self._started_at_ms = None
        self._last_write_ms = None
        self._write_cycles = 0
        self._header_keys = []

    def _resolve_file_path(self, directory, file_name):
        """Resolve and create the target directory plus safe CSV file path."""
        ensure_data_export_dir()
        raw_directory = str(directory or '').strip()
        if not raw_directory:
            target_directory = DATA_EXPORT_DIR
        elif os.path.isabs(raw_directory):
            target_directory = raw_directory
        else:
            target_directory = os.path.abspath(os.path.join(DATA_EXPORT_DIR, raw_directory))

        os.makedirs(target_directory, exist_ok=True)
        register_csv_export_dir(target_directory)

        raw_file_name = str(file_name or '').strip() or f"data_export_{datetime.now().strftime('%Y%m%d_%H%M%S')}"
        if not raw_file_name.lower().endswith('.csv'):
            raw_file_name += '.csv'

        safe_file_name = os.path.basename(raw_file_name)
        if not safe_file_name:
            raise ValueError('invalid CSV file name')

        return target_directory, safe_file_name, os.path.join(target_directory, safe_file_name)

    def _format_csv_value(self, value):
        """Convert a backend value into a CSV-friendly scalar or JSON string."""
        if value is None:
            return ''
        safe_value = _json_safe_value(value)
        if isinstance(safe_value, (str, int, float)):
            return safe_value
        if isinstance(safe_value, bool):
            return 'true' if safe_value else 'false'
        return json.dumps(safe_value)

    def _snapshot_latest_values(self):
        """Snapshot the latest recorded backend values for one CSV row."""
        snapshot_timestamp_ms = int(time.time() * 1000)
        values_by_key = {}
        for key, payload in list(ExtendedBackend.latest_values.items()):
            if not isinstance(payload, dict):
                payload = {'value': payload}
            values_by_key[key] = self._format_csv_value(payload.get('value'))
        return snapshot_timestamp_ms, values_by_key

    def _rewrite_with_headers(self, header_keys):
        """Rewrite the CSV file when the observed column set changes."""
        fieldnames = ['timestamp_iso', 'timestamp_ms', *header_keys]
        existing_rows = []
        if self._file_path and os.path.exists(self._file_path) and os.path.getsize(self._file_path) > 0:
            with open(self._file_path, 'r', newline='') as handle:
                reader = csv.DictReader(handle)
                existing_rows = list(reader)

        with open(self._file_path, 'w', newline='') as handle:
            writer = csv.DictWriter(handle, fieldnames=fieldnames)
            writer.writeheader()
            for row in existing_rows:
                writer.writerow({field: row.get(field, '') for field in fieldnames})

    def _writer_loop(self):
        """Background thread loop that appends periodic CSV snapshots."""
        try:
            while not self._stop_event.is_set():
                snapshot_timestamp_ms, values_by_key = self._snapshot_latest_values()
                if values_by_key and self._file_path:
                    header_keys = sorted(values_by_key.keys())
                    if header_keys != self._header_keys:
                        self._rewrite_with_headers(header_keys)
                        self._header_keys = header_keys

                    row = {
                        'timestamp_iso': datetime.fromtimestamp(snapshot_timestamp_ms / 1000, tz=timezone.utc).isoformat(),
                        'timestamp_ms': snapshot_timestamp_ms,
                    }
                    for key in self._header_keys:
                        row[key] = values_by_key.get(key, '')

                    with open(self._file_path, 'a', newline='') as handle:
                        writer = csv.DictWriter(handle, fieldnames=['timestamp_iso', 'timestamp_ms', *self._header_keys])
                        writer.writerow(row)
                    with self._lock:
                        self._last_write_ms = snapshot_timestamp_ms
                        self._write_cycles += 1

                if self._stop_event.wait(self._interval_seconds):
                    break
        except Exception as exc:
            try:
                if getattr(self._backend, 'log', None):
                    self._backend.log.warning(f'CSV data saver stopped after error: {exc}')
            except Exception:
                pass
        finally:
            with self._lock:
                self._is_running = False
                self._thread = None

    def start(self, directory=None, file_name=None, interval_seconds=10, save_nexus=False):
        """Start CSV export, optional NeXus export, and PostgreSQL recording together."""
        with self._lock:
            if self._is_running:
                raise RuntimeError('CSV data saving is already running')

            safe_interval = float(interval_seconds or 10)
            if safe_interval <= 0:
                raise ValueError('interval_seconds must be greater than 0')

            target_directory, safe_file_name, file_path = self._resolve_file_path(directory, file_name)
            nexus_file_path = None
            if save_nexus:
                base_name = os.path.splitext(os.path.basename(str(file_name or '').strip() or 'data_export'))[0]
                nexus_file_path = self._backend._nexus_exporter.start(
                    run_name=base_name, directory=directory, file_name=f'{base_name}.nxs',
                )
            self._stop_event = threading.Event()
            self._directory = target_directory
            self._file_name = safe_file_name
            self._file_path = file_path
            self._interval_seconds = safe_interval
            self._started_at_ms = int(time.time() * 1000)
            self._last_write_ms = None
            self._write_cycles = 0
            self._header_keys = []
            self._is_running = True
            self._thread = threading.Thread(target=self._writer_loop, name='csv-data-saver', daemon=True)
            try:
                self._thread.start()
            except Exception:
                self._is_running = False
                self._thread = None
                if nexus_file_path:
                    self._backend._nexus_exporter.stop()
                raise
            # Record the current values at the start of each run, including static
            # parameters such as gas identifiers that may never change mid-run.
            self._backend._queue_history_samples(
                (key, payload, self._started_at_ms)
                for key, payload in list(self._backend.latest_values.items())
            )
            return self._file_path, nexus_file_path

    def record_history_sample(self, key, payload, timestamp_ms):
        """Queue device changes only while the data-saving run is accepting samples."""
        with self._lock:
            if self._is_running and not self._stop_event.is_set() and timestamp_ms >= self._started_at_ms:
                self._backend._queue_history_samples(((key, payload, timestamp_ms),))

    def stop(self):
        """Stop the background CSV writer and return the active file path."""
        with self._lock:
            if not self._is_running:
                return self._file_path
            self._stop_event.set()
            thread = self._thread

        if thread is not None:
            thread.join(timeout=2.0)

        with self._lock:
            self._is_running = False
            self._thread = None
            return self._file_path

    def status(self):
        """Return the current CSV export status for API responses."""
        with self._lock:
            return {
                'running': bool(self._is_running),
                'file_path': self._file_path,
                'directory': self._directory,
                'file_name': self._file_name,
                'interval_seconds': self._interval_seconds,
                'start_time_ms': self._started_at_ms,
                'last_write_ms': self._last_write_ms,
                'write_cycles': self._write_cycles,
                'default_directory': DATA_EXPORT_DIR,
            }


def _history_db_connection_settings():
    """Build PostgreSQL connection settings for persistent history storage."""
    database_url = os.environ.get('HISTORY_DATABASE_URL') or os.environ.get('POSTGRES_URL')
    if database_url:
        return {
            'dsn': database_url,
            'backend': 'postgresql',
            'host': os.environ.get('POSTGRES_HOST', ''),
            'port': os.environ.get('POSTGRES_PORT', ''),
            'database': os.environ.get('POSTGRES_DB', ''),
        }

    host = os.environ.get('POSTGRES_HOST', 'postgres')
    port = os.environ.get('POSTGRES_PORT', '5432')
    database = os.environ.get('POSTGRES_DB', 'spin_history')
    user = os.environ.get('POSTGRES_USER', 'spin')
    password = os.environ.get('POSTGRES_PASSWORD', 'spin')
    sslmode = os.environ.get('POSTGRES_SSLMODE', 'prefer')
    dsn = f'postgresql://{user}:{password}@{host}:{port}/{database}?sslmode={sslmode}'
    return {
        'dsn': dsn,
        'backend': 'postgresql',
        'host': host,
        'port': port,
        'database': database,
    }


def is_running_in_docker():
    """Return whether the backend is running inside a container."""
    return os.path.exists('/.dockerenv') or os.path.exists('/run/.containerenv')


def resolve_host(host):
    """Resolve localhost addresses so containerized code can reach host services."""
    if not is_running_in_docker():
        return host
    if host not in ('localhost', '127.0.0.1'):
        return host
    return 'host.docker.internal'


def _restart_process():
    """Re-exec the current backend process using its original launch arguments."""
    original_argv = list(getattr(sys, 'orig_argv', []) or [])
    if original_argv:
        executable = original_argv[0]
        if not os.path.isabs(executable):
            executable = shutil.which(executable) or executable
            original_argv[0] = executable
        os.execvpe(executable, original_argv, os.environ)

    launcher = sys.argv[0] if sys.argv else ''
    if launcher and not os.path.isabs(launcher):
        launcher = shutil.which(launcher) or os.path.abspath(launcher)

    restart_argv = [sys.executable]
    if launcher:
        restart_argv.append(launcher)
    restart_argv.extend(sys.argv[1:])
    os.execvpe(sys.executable, restart_argv, os.environ)


class RuntimeSECNode(spin_secop.SECNode):
    def __init__(self, addr, log):
        """Initialize a runtime SECoP connection with cached descriptive data."""
        super().__init__(addr, log)
        self._description = None

    async def _open_connection(self):
        """Open the TCP connection with an increased stream reader limit."""
        host, port = extract_addr(self.addr, self.default_port)
        reader, writer = await asyncio.open_connection(
            host,
            port,
            family=socket.AF_INET,
            limit=SECOP_STREAM_READER_LIMIT,
        )
        self.conn_read = reader
        self.conn_write = writer

    async def _synchronize(self):
        """Perform SECoP startup synchronization and cache the node description."""
        self.log.info('connected to node')
        await self._send(b'*IDN?')
        proto = await self._receive()
        if ',SECoP,' not in proto:
            raise RuntimeError('not a SECoP node, IDN = {proto!r}')
        await self._send(b'describe')
        description_msg = await self._receive()
        _, _, description = self._decode(description_msg)
        self._description = description
        await self._set_units(description)
        self.log.info('waiting for initial updates')
        await self._send(b'activate')
        unseen = set(self.devices)
        while True:
            msg = self._decode(await self._receive())
            if msg[0] == 'active':
                break
            await self._handle_message(msg)
            unseen.discard(msg[1])
        if unseen:
            self.log.warning('not all initial updates from SEC node received (missing %s)', unseen)

    async def _set_units_for_device(self, device):
        """Apply datainfo metadata from the cached node description to one device."""
        if not self._description:
            return
        modules = self._description.get('modules', {})
        module = modules.get(device.device, {})
        accessibles = module.get('accessibles', {})
        for param in ['value', *(device.extra_params or [])]:
            if param == 'status':
                continue
            datainfo = accessibles.get(param, {}).get('datainfo')
            if datainfo:
                device.set_datainfo(param, datainfo)

    async def _activate_device(self, device):
        """Activate one hot-added runtime device on the live SECoP connection."""
        try:
            await self._set_units_for_device(device)
            await self._send(f'activate {device.device}'.encode())
        except Exception as exc:
            device.log.exception('failed to activate hot-added device: %r', exc)
            await device.send(State.ERROR, f'Could not activate device: {exc}')

    def add_device(self, device):
        """Register a device and activate it immediately when already connected."""
        super().add_device(device)
        if self.is_initialized:
            device.run_task(self._activate_device(device))


class Device(spin_secop.Device):
    """Runtime SECoP device that mirrors live values into backend caches."""
    _connclass = RuntimeSECNode

    async def update(self, action, ident, data):
        """Process live SECoP updates and mirror them into latest-value storage."""
        await super().update(action, ident, data)

        if action != 'update':
            return

        _, _, param = ident.partition(':')
        if not param:
            return

        value = self.cache.get(param)
        unit = getattr(self, '_units', {}).get(param, '') if hasattr(self, '_units') else ''
        state, state_str = self.cache.get('status', (State.UNKNOWN, ''))
        if hasattr(self, '_backend') and hasattr(self._backend, '_ensure_runtime_storage'):
            self._backend._ensure_runtime_storage()
            self._backend._record_latest_value(f'{self._name}.{param}', unit, state, state_str, value)
        else:
            ExtendedBackend.latest_values[f'{self._name}.{param}'] = {
                'value': _json_safe_value(value),
                'unit': str(unit),
                'state': str(state),
                'state_str': str(state_str),
            }


def _json_safe_value(value):
    """Convert enums and nested containers into JSON-safe values."""
    if isinstance(value, enum.Enum):
        return value.value
    if isinstance(value, EnumMember):
        return value.value
    if isinstance(value, dict):
        return {str(_json_safe_value(key)): _json_safe_value(val) for key, val in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_json_safe_value(item) for item in value]
    return value


def _build_device_aliases(device_name):
    """Build fallback aliases that can identify a device across config sources."""
    aliases = set()
    if not device_name:
        return aliases

    aliases.add(device_name)

    parts = [part for part in str(device_name).split('_') if part]
    for index in range(len(parts)):
        aliases.add('_'.join(parts[index:]))

    try:
        json_path = os.path.join(os.path.dirname(__file__), 'device_params.json')
        with open(json_path, 'r') as handle:
            device_params = json.load(handle)
        info = device_params.get(device_name) or {}
        for field in ('module_name', 'original_name'):
            value = info.get(field)
            if value:
                aliases.add(value)
    except Exception:
        pass

    return {alias for alias in aliases if alias}


def _resolve_device_addr(backend, device_name):
    """Resolve the node address responsible for a given device name."""
    if not backend or not hasattr(backend, '_devices'):
        runtime_addrs = getattr(backend, '_runtime_device_addrs', {}) if backend else {}
        return runtime_addrs.get(device_name)

    runtime_addrs = getattr(backend, '_runtime_device_addrs', {})
    if device_name in runtime_addrs:
        return runtime_addrs[device_name]

    aliases = _build_device_aliases(device_name)
    devices = getattr(backend, '_devices', {})

    for alias in aliases:
        addr = runtime_addrs.get(alias)
        if addr:
            return addr

    for alias in aliases:
        dev_obj = devices.get(alias)
        if dev_obj and hasattr(dev_obj, '_conn') and getattr(dev_obj._conn, 'addr', None):
            return dev_obj._conn.addr

    for key, dev_obj in devices.items():
        try:
            module_name = getattr(dev_obj, 'device', None)
            names_to_check = {key, module_name}
            if any(name and (name in aliases or any(name.endswith(alias) for alias in aliases)) for name in names_to_check):
                if hasattr(dev_obj, '_conn') and getattr(dev_obj._conn, 'addr', None):
                    return dev_obj._conn.addr
        except Exception:
            continue

    return None

class ExtendedBackend(Backend):
    """Backend extension that adds runtime polling, history storage, and REST APIs."""
    # Store latest values for API
    latest_values = {}

    def stop_api_server(self):
        """Stop the background API server (uvicorn or legacy Flask) if running."""
        server = getattr(self, '_api_server', None)
        thread = getattr(self, '_api_server_thread', None)

        if server is not None:
            try:
                if hasattr(server, 'should_exit'):
                    # uvicorn.Server: request a graceful shutdown.
                    server.should_exit = True
                else:
                    server.shutdown()
            except Exception:
                pass
            try:
                if hasattr(server, 'server_close'):
                    server.server_close()
            except Exception:
                pass

        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            try:
                thread.join(timeout=2.0)
            except Exception:
                pass

        self._api_server = None
        self._api_server_thread = None

    async def send_update(self, update: Update):
        """Extend Spin's websocket broadcast with a fan-out to API WebSocket clients."""
        try:
            data = update.serialize()
        except Exception:
            data = None
        changed = data is None or self._last_updates.get(update.key) != data
        await super().send_update(update)
        if not changed:
            return
        try:
            payload = {
                'value': _json_safe_value(update.value), 'unit': str(update.unit),
                'state': str(update.state), 'state_str': str(update.state_str),
            }
            update_hub.publish({
                'key': update.key,
                'unit': update.unit,
                'state': getattr(update.state, 'value', str(update.state)),
                'state_str': update.state_str,
                'value': payload['value'],
                'timestamp_ms': self._plot_sample_timestamp(update.key, payload, source='live'),
                'plot_managed': self._is_framed_plot_key(update.key),
            })
        except Exception:
            pass

    def _ensure_runtime_storage(self):
        """Lazily initialize runtime caches, exporters, and history writer state."""
        if not hasattr(self, '_runtime_node_configs'):
            self._runtime_node_configs = {}
        if not hasattr(self, '_runtime_node_tasks'):
            self._runtime_node_tasks = {}
        if not hasattr(self, '_runtime_device_addrs'):
            self._runtime_device_addrs = {}
        if not hasattr(self, '_plot_history'):
            self._plot_history = {}
        if not hasattr(self, '_plot_history_lock'):
            self._plot_history_lock = threading.Lock()
        if not hasattr(self, '_plot_history_started_at_ms'):
            self._plot_history_started_at_ms = int(time.time() * 1000)
        if not hasattr(self, '_plot_history_limit'):
            self._plot_history_limit = _read_plot_history_limit()
        if not hasattr(self, '_last_recorded_payloads'):
            self._last_recorded_payloads = {}
        if not hasattr(self, '_history_db_info'):
            self._history_db_info = _history_db_connection_settings()
        if not hasattr(self, '_history_db_lock'):
            self._history_db_lock = threading.Lock()
        if not hasattr(self, '_history_write_queue'):
            self._history_write_queue = deque()
        if not hasattr(self, '_history_writer_event'):
            self._history_writer_event = threading.Event()
        if not hasattr(self, '_history_writer_stop'):
            self._history_writer_stop = threading.Event()
        if not hasattr(self, '_history_db_initialized'):
            self._init_history_db()
            self._history_db_initialized = True
        if not hasattr(self, '_history_writer_thread'):
            self._history_writer_thread = self._start_history_writer()
        if not hasattr(self, '_nexus_exporter'):
            self._nexus_exporter = NexusRunExporter()
        if not hasattr(self, '_csv_data_saver'):
            self._csv_data_saver = CsvDataSaver(self)

    def _open_history_db_connection(self):
        """Open a new PostgreSQL connection for history persistence operations."""
        db_info = getattr(self, '_history_db_info', None) or _history_db_connection_settings()
        return psycopg.connect(db_info['dsn'], autocommit=True)

    def _init_history_db(self):
        """Create the PostgreSQL history table and required indexes."""
        with self._open_history_db_connection() as connection:
            connection.execute(
                '''
                CREATE TABLE IF NOT EXISTS device_history (
                    id BIGSERIAL PRIMARY KEY,
                    key TEXT NOT NULL,
                    timestamp_ms BIGINT NOT NULL,
                    value_json JSONB,
                    unit TEXT,
                    state TEXT,
                    state_str TEXT
                )
                '''
            )
            connection.execute(
                'CREATE INDEX IF NOT EXISTS idx_device_history_key_time ON device_history(key, timestamp_ms)'
            )
            connection.execute(
                'CREATE INDEX IF NOT EXISTS idx_device_history_time ON device_history(timestamp_ms)'
            )

    def _start_history_writer(self):
        """Start the background thread that flushes queued history samples."""
        writer = threading.Thread(target=self._history_writer_loop, name='device-history-writer', daemon=True)
        writer.start()
        return writer

    def _dequeue_history_samples(self, max_items=1000):
        """Remove up to max_items pending history records from the write queue."""
        batch = []
        with self._history_db_lock:
            while self._history_write_queue and len(batch) < max_items:
                batch.append(self._history_write_queue.popleft())
        return batch

    def _requeue_history_samples(self, samples):
        """Push failed history samples back onto the front of the queue."""
        if not samples:
            return
        with self._history_db_lock:
            for sample in reversed(samples):
                self._history_write_queue.appendleft(sample)

    def _history_writer_loop(self):
        """Continuously flush queued history samples to PostgreSQL."""
        connection = None
        while not self._history_writer_stop.is_set():
            self._history_writer_event.wait(timeout=1.0)
            self._history_writer_event.clear()

            batch = self._dequeue_history_samples()
            if not batch:
                continue

            try:
                if connection is None or connection.closed:
                    connection = self._open_history_db_connection()

                with connection.cursor() as cursor:
                    cursor.executemany(
                        '''
                        INSERT INTO device_history (key, timestamp_ms, value_json, unit, state, state_str)
                        VALUES (%s, %s, %s::jsonb, %s, %s, %s)
                        ''',
                        batch,
                    )
            except Exception as exc:
                self._requeue_history_samples(batch)
                try:
                    if getattr(self, 'log', None):
                        self.log.warning(f'Failed to flush device history batch to PostgreSQL: {exc}')
                except Exception:
                    pass
                try:
                    if connection is not None:
                        connection.close()
                except Exception:
                    pass
                connection = None
                time.sleep(2.0)

        try:
            if connection is not None:
                connection.close()
        except Exception:
            pass

    def _queue_history_samples(self, samples):
        """Queue samples collected during a data-saving run for PostgreSQL."""
        records = [
            (key, int(timestamp_ms), json.dumps(payload.get('value')),
             payload.get('unit', ''), payload.get('state', ''), payload.get('state_str', ''))
            for key, payload, timestamp_ms in samples
        ]
        if not records:
            return
        with self._history_db_lock:
            self._history_write_queue.extend(records)
        self._history_writer_event.set()

    def _append_plot_history_sample(self, key, payload, timestamp_ms):
        """Append one changed sample to the in-memory plot history buffer."""
        self._ensure_runtime_storage()

        sample = {
            'timestamp_ms': int(timestamp_ms),
            'value': payload.get('value'),
            'unit': payload.get('unit', ''),
            'state': payload.get('state', ''),
            'state_str': payload.get('state_str', ''),
        }

        with self._plot_history_lock:
            history = self._plot_history.get(key)
            if history is None:
                history = deque(maxlen=self._plot_history_limit)
                self._plot_history[key] = history
            history.append(sample)

    def _plot_sample_timestamp(self, key, payload, source='history'):
        """Give live delivery and history replay the same timestamp for one sample."""
        lock = self.__dict__.setdefault('_plot_sample_clock_lock', threading.Lock())
        with lock:
            clocks = self.__dict__.setdefault('_plot_sample_clocks', {})
            previous = clocks.get(key)
            if previous:
                previous_payload, previous_ms, previous_source = previous
                # Spin's send_param reports parameter health, while the recorder
                # attaches the module status. Both still represent one reading.
                same_reading = (previous_payload['value'] == payload['value']
                                and previous_payload['unit'] == payload['unit'])
                if previous_payload == payload or (previous_source != source and same_reading):
                    # Keep recorded status authoritative, so a later status-only
                    # history change still receives its own timestamp.
                    if source == 'history':
                        clocks[key] = (payload.copy(), previous_ms, source)
                    return previous_ms
            timestamp_ms = int(time.time() * 1000)
            if previous:
                timestamp_ms = max(timestamp_ms, previous[1] + 1)
            clocks[key] = (payload.copy(), timestamp_ms, source)
            return timestamp_ms

    def _is_framed_plot_key(self, key):
        """Runtime main readings are plotted together after a completed node poll."""
        device, _, param = key.rpartition('.')
        return param == 'value' and device in getattr(self, '_runtime_device_addrs', {})

    def _record_latest_value(self, key, unit, state, state_str, value):
        """Update latest-value caches and fan changed samples out to storage sinks."""
        safe_value = _json_safe_value(value)
        payload = {
            'value': safe_value,
            'unit': str(unit),
            'state': str(state),
            'state_str': str(state_str),
        }
        timestamp_ms = self._plot_sample_timestamp(key, payload)
        previous_payload = self._last_recorded_payloads.get(key)
        is_changed = previous_payload != payload
        self._last_recorded_payloads[key] = payload.copy()
        framed = self._is_framed_plot_key(key)
        ExtendedBackend.latest_values[key] = {**payload, 'timestamp_ms': timestamp_ms, 'plot_managed': framed}
        if is_changed:
            if not framed:
                self._append_plot_history_sample(key, payload, timestamp_ms)
            self._csv_data_saver.record_history_sample(key, payload, timestamp_ms)
        if is_changed and hasattr(self, '_nexus_exporter') and self._nexus_exporter.is_running:
            try:
                self._nexus_exporter.append_update(key, payload)
            except Exception as exc:
                self.log.warning(f'Failed to append NeXus export for {key}: {exc}')
        return safe_value, payload, is_changed

    def _read_live_history(self, keys, start_ms, end_ms, bucket_ms, limit):
        """Take a snapshot of the requested readings from this process's plot buffer."""
        timestamps = {}
        snapshots = {}
        timestamp = itemgetter('timestamp_ms')
        with self._plot_history_lock:
            for key in keys:
                buffer = self._plot_history.get(key)
                if not buffer:
                    continue
                timestamps[key] = timestamp(buffer[0])
                start = bisect_left(buffer, start_ms, key=timestamp) if start_ms is not None else 0
                end = bisect_right(buffer, end_ms, lo=start, key=timestamp) if end_ms is not None else len(buffer)
                start = max(0, start - 1) if bucket_ms else start
                if not bucket_ms:
                    end = min(end, start + limit)
                if start > len(buffer) - end:
                    samples = list(islice(reversed(buffer), len(buffer) - end, len(buffer) - start))
                    samples.reverse()
                    snapshots[key] = samples
                else:
                    snapshots[key] = list(islice(buffer, start, end))

        rows = []
        for key, samples in snapshots.items():
            if bucket_ms:
                samples = self._sample_live_history_buckets(samples, start_ms, bucket_ms)
            rows.extend((index, key, timestamp(sample), sample['value'], sample['unit'], sample['state'], sample['state_str'])
                        for index, sample in enumerate(samples, start=1))
        return rows, timestamps

    @staticmethod
    def _sample_live_history_buckets(samples, start_ms, bucket_ms):
        """Preserve the preceding value, endpoints, and extrema for each time bucket."""
        points = []
        if samples and start_ms is not None and samples[0]['timestamp_ms'] < start_ms:
            points.append(samples[0])
            samples = samples[1:]
        for _, group in groupby(samples, key=lambda sample: sample['timestamp_ms'] // bucket_ms):
            bucket = list(group)
            indexes = {0, len(bucket) - 1}
            numeric = [(sample['value'], index) for index, sample in enumerate(bucket)
                       if type(sample['value']) in (int, float)]
            if numeric:
                indexes.update((min(numeric)[1], max(numeric)[1]))
            points.extend(bucket[index] for index in sorted(indexes))
        return points

    def get_device_history(self, keys=None, start_ms=None, end_ms=None, limit=10000, offset=0,
                           cursor_timestamp_ms=None, cursor_id=None, bucket_ms=None, include_live=False):
        """Fetch paged history or a bounded set of representative points for a graph."""
        self._ensure_runtime_storage()
        clauses = []
        params = []
        normalized_keys = list(dict.fromkeys(str(key).strip() for key in (keys or []) if str(key).strip()))
        cursor_active = cursor_timestamp_ms is not None
        safe_limit = max(1, min(int(limit or 10000), 50000))
        safe_offset = max(0, int(offset or 0))
        live_rows, live_starts = [], {}

        valid_window = start_ms is None or end_ms is None or start_ms <= end_ms
        if include_live and normalized_keys and not cursor_active and not safe_offset and valid_window:
            live_rows, live_starts = self._read_live_history(
                normalized_keys, start_ms, end_ms, max(1, int(bucket_ms)) if bucket_ms else None, safe_limit + 1)
            # Use PostgreSQL only for dates before the buffer starts. The per-key
            # boundary below removes overlap when keys started at different times.
            archive_end = max((self._plot_history_started_at_ms, *live_starts.values())) - 1
            end_ms = archive_end if end_ms is None else min(end_ms, archive_end)

        if normalized_keys:
            clauses.append('key = ANY(%s)')
            params.append(normalized_keys)

        if start_ms is not None:
            clauses.append('timestamp_ms >= %s')
            params.append(int(start_ms))

        if end_ms is not None:
            clauses.append('timestamp_ms <= %s')
            params.append(int(end_ms))

        if cursor_active:
            safe_cursor_timestamp_ms = int(cursor_timestamp_ms)
            safe_cursor_id = max(0, int(cursor_id or 0))
            clauses.append('(timestamp_ms > %s OR (timestamp_ms = %s AND id > %s))')
            params.extend([safe_cursor_timestamp_ms, safe_cursor_timestamp_ms, safe_cursor_id])

        where_clause = f"WHERE {' AND '.join(clauses)}" if clauses else ''
        query = f'''
            SELECT id, key, timestamp_ms, value_json, unit, state, state_str
            FROM device_history
            {where_clause}
            ORDER BY timestamp_ms ASC, id ASC
            LIMIT %s
        '''
        query_params = list(params)
        query_params.append(safe_limit + 1)
        if include_live and normalized_keys and safe_limit == 1 and not bucket_ms and not cursor_active and not safe_offset:
            # Use the per-key time index for the plot's oldest bound, including
            # when a sensor has no archived rows in a large database.
            query = f'''
                SELECT earliest.*
                FROM unnest(%s::text[]) AS sensor(key)
                CROSS JOIN LATERAL (
                    SELECT id, key, timestamp_ms, value_json, unit, state, state_str
                    FROM device_history
                    {where_clause} AND key = sensor.key
                    ORDER BY timestamp_ms, id
                    LIMIT 2
                ) AS earliest
                ORDER BY timestamp_ms, id
                LIMIT 2
            '''
            query_params = [normalized_keys, *params]
        elif bucket_ms and normalized_keys and start_ms is not None and end_ms is not None and not cursor_active and not safe_offset:
            # Keep endpoints and numeric extrema in each time bucket for every sensor.
            # The preceding row restores each sensor's state at the start of the window.
            bucket_ms = max(1, int(bucket_ms))
            query = f'''
                WITH points AS (
                    SELECT *, timestamp_ms / %s AS bucket,
                        CASE WHEN jsonb_typeof(value_json) = 'number' THEN value_json::numeric END AS numeric_value
                    FROM device_history
                    {where_clause}
                ), ranked AS (
                    SELECT *,
                        row_number() OVER (by_time ORDER BY timestamp_ms, id) AS first_point,
                        row_number() OVER (by_time ORDER BY timestamp_ms DESC, id DESC) AS last_point,
                        row_number() OVER (by_time ORDER BY numeric_value ASC NULLS LAST, timestamp_ms, id) AS min_point,
                        row_number() OVER (by_time ORDER BY numeric_value DESC NULLS LAST, timestamp_ms, id) AS max_point
                    FROM points
                    WINDOW by_time AS (PARTITION BY key, bucket)
                )
                SELECT id, key, timestamp_ms, value_json, unit, state, state_str
                FROM ranked
                WHERE first_point = 1 OR last_point = 1 OR min_point = 1 OR max_point = 1
                UNION ALL
                SELECT preceding.id, preceding.key, preceding.timestamp_ms, preceding.value_json,
                       preceding.unit, preceding.state, preceding.state_str
                FROM unnest(%s::text[]) AS sensor(key)
                CROSS JOIN LATERAL (
                    SELECT * FROM device_history
                    WHERE key = sensor.key AND timestamp_ms < %s
                    ORDER BY timestamp_ms DESC, id DESC
                    LIMIT 1
                ) AS preceding
                ORDER BY timestamp_ms, id
                LIMIT %s
            '''
            query_params = [bucket_ms, *params, normalized_keys, int(start_ms), safe_limit + 1]
        elif not cursor_active and safe_offset:
            query += '\n            OFFSET %s\n        '
            query_params.append(safe_offset)

        rows = []
        if start_ms is None or end_ms is None or start_ms <= end_ms:
            try:
                with self._open_history_db_connection() as connection:
                    rows = connection.execute(query, query_params).fetchall()
            except psycopg.Error:
                if not live_rows:
                    raise
                self.log.warning('PostgreSQL history unavailable. Returning readings from the live plot buffer.')
        if live_starts:
            rows = sorted(
                [*(row for row in rows if row[2] < live_starts.get(row[1], float('inf'))), *live_rows],
                key=lambda row: (row[2], row[0]),
            )

        has_more = len(rows) > safe_limit
        page_rows = rows[:safe_limit]

        samples = {}
        next_cursor = None
        if has_more and page_rows:
            last_row = page_rows[-1]
            next_cursor = {
                'timestamp_ms': int(last_row[2]),
                'id': int(last_row[0]),
            }

        for row_id, key, timestamp_ms, value_json, unit, state, state_str in page_rows:
            samples.setdefault(key, []).append({
                'id': int(row_id),
                'timestamp_ms': int(timestamp_ms),
                'value': value_json,
                'unit': unit or '',
                'state': state or '',
                'state_str': state_str or '',
            })

        return {
            'backend': self._history_db_info['backend'],
            'host': self._history_db_info['host'],
            'port': self._history_db_info['port'],
            'database': self._history_db_info['database'],
            'samples': samples,
            'returned_rows': len(page_rows),
            'limit': safe_limit,
            'offset': safe_offset,
            'has_more': has_more,
            'next_cursor': next_cursor,
            'paging_mode': 'cursor' if cursor_active else 'offset',
        }

    def get_device_history_stats(self):
        """Return aggregate row-count and time-range information for device history."""
        self._ensure_runtime_storage()
        with self._open_history_db_connection() as connection:
            row = connection.execute(
                '''
                SELECT COUNT(*), MIN(timestamp_ms), MAX(timestamp_ms)
                FROM device_history
                '''
            ).fetchone()

        total_rows, min_ts, max_ts = row or (0, None, None)
        return {
            'backend': self._history_db_info['backend'],
            'host': self._history_db_info['host'],
            'port': self._history_db_info['port'],
            'database': self._history_db_info['database'],
            'total_rows': int(total_rows or 0),
            'oldest_timestamp_ms': int(min_ts) if min_ts is not None else None,
            'newest_timestamp_ms': int(max_ts) if max_ts is not None else None,
        }

    def get_device_history_keys(self, limit=2000):
        """Return the distinct history keys stored in PostgreSQL."""
        self._ensure_runtime_storage()
        safe_limit = max(1, min(int(limit or 2000), 10000))
        with self._open_history_db_connection() as connection:
            rows = connection.execute(
                '''
                SELECT key, MAX(timestamp_ms) AS newest_timestamp_ms
                FROM device_history
                GROUP BY key
                ORDER BY key ASC
                LIMIT %s
                ''',
                (safe_limit,),
            ).fetchall()

        keys = []
        for key, newest_timestamp_ms in rows:
            keys.append({
                'key': key,
                'newest_timestamp_ms': int(newest_timestamp_ms) if newest_timestamp_ms is not None else None,
            })

        return {
            'backend': self._history_db_info['backend'],
            'host': self._history_db_info['host'],
            'port': self._history_db_info['port'],
            'database': self._history_db_info['database'],
            'keys': keys,
            'returned_keys': len(keys),
            'limit': safe_limit,
        }

    def get_plot_updates(self, since_ms=None):
        """Return either a latest-value snapshot or incremental plot samples."""
        self._ensure_runtime_storage()
        server_time_ms = int(time.time() * 1000)

        if not since_ms or since_ms <= 0:
            snapshot = {}
            for key, payload in ExtendedBackend.latest_values.items():
                if self._is_framed_plot_key(key):
                    # Individual value-change times are not a synchronized frame.
                    payload = getattr(self, '_latest_plot_samples', {}).get(key)
                    if payload is None:
                        continue
                snapshot[key] = {
                    'timestamp_ms': payload.get('timestamp_ms', server_time_ms),
                    'value': payload.get('value'),
                    'unit': payload.get('unit', ''),
                    'state': payload.get('state', ''),
                    'state_str': payload.get('state_str', ''),
                }
            return {
                'mode': 'snapshot',
                'server_time_ms': server_time_ms,
                'values': snapshot,
            }

        with self._plot_history_lock:
            samples = {}
            for key, history in self._plot_history.items():
                pending = [sample.copy() for sample in history if sample.get('timestamp_ms', 0) > since_ms]
                if pending:
                    samples[key] = pending

        return {
            'mode': 'history',
            'server_time_ms': server_time_ms,
            'samples': samples,
        }

    def _recover_runtime_nodes_from_files(self):
        """Reconstruct runtime node polling state from saved node metadata files."""
        self._ensure_runtime_storage()

        device_params_path = os.path.join(os.path.dirname(__file__), 'device_params.json')
        nodes_path = os.path.join(os.path.dirname(__file__), 'nodes.json')

        try:
            with open(device_params_path, 'r') as handle:
                device_params = json.load(handle)
        except Exception:
            return

        candidate_devices = {
            name for name in device_params.keys()
            if name not in getattr(self, '_devices', {}) and name not in self._runtime_device_addrs
        }
        if not candidate_devices:
            return

        try:
            with open(nodes_path, 'r') as handle:
                nodes = json.load(handle)
        except Exception:
            return

        try:
            from configuration.node_manager import connect_and_fetch_params
        except Exception as exc:
            self.log.warning(f'Failed to import runtime node recovery helper: {exc}')
            return

        for node in nodes or []:
            if not candidate_devices:
                break

            host = node.get('host')
            port = node.get('port')
            if not host or not port:
                continue

            try:
                mod_list, para_map, dev_data = connect_and_fetch_params(host, port)
            except Exception:
                continue

            filtered_mod_list = [(original_name, unique_name) for original_name, unique_name in mod_list or [] if unique_name in candidate_devices]
            if not filtered_mod_list:
                continue

            filtered_para_map = {name: (para_map or {}).get(name, []) for _, name in filtered_mod_list}
            filtered_dev_data = {name: (dev_data or {}).get(name, {}) for _, name in filtered_mod_list}
            self.add_runtime_secop_node(host, port, filtered_mod_list, filtered_para_map, filtered_dev_data)

            for _, unique_name in filtered_mod_list:
                candidate_devices.discard(unique_name)

    def _create_runtime_device(self, name, device_conf):
        """Instantiate and initialize one runtime-added Spin device."""
        parsed = urlparse(device_conf.device)
        if parsed.scheme not in self.protos:
            raise ValueError(f'{device_conf.device}: unknown protocol')

        fixup_params(device_conf)
        devcls = self.protos[parsed.scheme]
        if isinstance(devcls, str):
            devcls = importlib.import_module(devcls).Device

        log = mlzlog.getLogger(parsed.scheme).getChild(name)
        dev = devcls(name, device_conf, parsed, self, log)
        self._devices[name] = dev
        dev.init()
        # spin-hmi's Backend has no is_initialized attribute (only SECNode
        # does); treat a missing attribute as initialized so runtime hot-add
        # works instead of raising AttributeError.
        if getattr(self, 'is_initialized', True):
            dev.run_task(self._activate_device(dev))
        return dev

    def add_runtime_secop_node(self, host, port, mod_list, para_map, device_data=None):
        """Register a live runtime node and create any missing device instances."""
        if device_data:
            self.register_runtime_secop_node(host, port, mod_list, device_data)

            resolved_host = resolve_host(host)
            addr = f"{resolved_host}:{port}"

            async def _prime_once():
                """Fetch and publish one immediate snapshot for a newly added node."""
                try:
                    snapshot_updates = await asyncio.to_thread(self._collect_runtime_snapshot, addr)
                    if snapshot_updates:
                        await self._publish_runtime_snapshot(snapshot_updates)
                except Exception as exc:
                    self.log.warning(f'Failed to publish runtime snapshot for {addr}: {exc}')

            self.run_task(_prime_once())

        resolved_host = resolve_host(host)
        url = f"{resolved_host}:{port}"
        added = []

        for original_name, unique_name in mod_list or []:
            if unique_name in self._devices:
                continue

            params = [Param(para_name) for para_name in para_map.get(unique_name, [])]
            device_conf = ConfigDevice(
                f"secop://{url}/{original_name}",
                pollinterval=1.0,
                params=params,
            )
            dev = self._create_runtime_device(unique_name, device_conf)
            dev.all_params = para_map.get(unique_name, [])
            added.append(unique_name)

        return added

    def register_runtime_secop_node(self, host, port, mod_list, device_data, poll_interval=2.0):
        """Register runtime polling metadata for a node and start its poll task."""
        self._ensure_runtime_storage()

        resolved_host = resolve_host(host)
        addr = f"{resolved_host}:{port}"
        node_cfg = self._runtime_node_configs.setdefault(addr, {'devices': {}, 'poll_interval': poll_interval})
        node_cfg['poll_interval'] = poll_interval

        for original_name, unique_name in mod_list or []:
            info = (device_data or {}).get(unique_name) or {}
            node_cfg['devices'][unique_name] = {
                'module': original_name,
                'info': info,
            }
            self._runtime_device_addrs[unique_name] = addr

        if addr not in self._runtime_node_tasks:
            task = self._loop.create_task(self._poll_runtime_node(addr))
            self._runtime_node_tasks[addr] = task
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

    def _register_configured_sampling_nodes(self, conf, device_data):
        """Use the same sampling path for startup and hot-added SECoP nodes."""
        groups = {}
        for name, device_conf in conf.devices.items():
            uri = urlparse(device_conf.device)
            if uri.scheme != 'secop' or not uri.hostname:
                continue
            group = groups.setdefault((uri.hostname, uri.port or 10767), [])
            group.append((uri.path.lstrip('/'), name))
        for (host, port), modules in groups.items():
            metadata = {}
            for _, name in modules:
                info = dict(device_data.get(name) or {})
                if not info.get('all_params'):
                    params = conf.devices[name].params
                    info['all_params'] = list(dict.fromkeys(['value', 'status', *(
                        param.name if hasattr(param, 'name') else str(param) for param in params)]))
                metadata[name] = info
            self.register_runtime_secop_node(host, port, modules, metadata)

    async def _publish_runtime_snapshot(self, snapshot_updates):
        """Publish one batch of runtime snapshot values to Spin subscribers."""
        frame_values = {}
        for key, unit, state, state_str, value, is_main in snapshot_updates:
            safe_value, payload, changed = self._record_latest_value(key, unit, state, state_str, value)
            if is_main:
                frame_values[key] = payload
            if not changed:
                continue
            await self.send_update(Update(key, unit, state, state_str, safe_value))
            if is_main:
                device_name = key.split('.', 1)[0]
                await self.send_update(Update(device_name, unit, state, state_str, safe_value))

        if frame_values:
            # This is the time of the completed sampling round, shared by all
            # channels. Reconfirmed constant values belong in every plot frame.
            timestamp_ms = max(int(time.time() * 1000), getattr(self, '_last_plot_frame_ms', 0) + 1)
            self._last_plot_frame_ms = timestamp_ms
            latest = self.__dict__.setdefault('_latest_plot_samples', {})
            for key, payload in frame_values.items():
                sample = {**payload, 'timestamp_ms': timestamp_ms}
                latest[key] = sample
                self._append_plot_history_sample(key, payload, timestamp_ms)
            update_hub.publish({'type': 'plot_frame', 'timestamp_ms': timestamp_ms, 'values': frame_values})

    def refresh_runtime_latest_values(self):
        """Synchronously refresh latest-value caches from all registered runtime nodes."""
        self._recover_runtime_nodes_from_files()
        runtime_nodes = list(getattr(self, '_runtime_node_configs', {}).keys())
        for addr in runtime_nodes:
            try:
                snapshot_updates = self._collect_runtime_snapshot(addr)
            except Exception as exc:
                self.log.warning(f'Failed to refresh runtime node {addr}: {exc}')
                continue

            for key, unit, state, state_str, value, _ in snapshot_updates:
                self._record_latest_value(key, unit, state, state_str, value)

    def _collect_runtime_snapshot(self, addr):
        """Collect a full parameter snapshot from one runtime SECoP node."""
        node_cfg = getattr(self, '_runtime_node_configs', {}).get(addr)
        if not node_cfg:
            return []

        client = SecopClient(addr)
        try:
            client.connect()
            updates = []

            def read(module, param):
                # Metadata uses wire names (_technique_config), while Frappy's
                # read API uses internal names (technique_config). Its mapper
                # also preserves reserved names such as _value correctly.
                item = client.readParameter(module, client.internalize_name(param))
                # Frappy reports read errors on the returned cache item instead
                # of necessarily raising; an old cached value is not a new read.
                error = getattr(item, 'readerror', None)
                if error:
                    raise error
                if item is None:
                    raise RuntimeError(f'No reading for {module}:{param}')
                return getattr(item, 'value', item)

            for unique_name, cfg in node_cfg['devices'].items():
                module = cfg['module']
                info = cfg['info'] or {}
                accessibles = dict(info.get('accessibles') or {})
                param_info = info.get('param_info') or []
                for entry in ([param_info] if isinstance(param_info, dict) else param_info):
                    for param, metadata in entry.items():
                        accessibles.setdefault(param, metadata)
                commands = set(info.get('commands') or [])

                status_value = None
                status_state = State.OK
                status_state_str = ''
                if 'status' in (info.get('all_params') or []):
                    try:
                        status_value = read(module, 'status')
                        status_state, status_state_str = spin_secop.to_state(status_value)
                    except Exception as exc:
                        status_state = State.ERROR
                        status_state_str = str(exc)
                    updates.append((f'{unique_name}.status', '', status_state, status_state_str, status_value, False))

                for param_name in info.get('all_params') or []:
                    if param_name in commands or param_name == 'status':
                        continue

                    unit = str(accessibles.get(param_name, {}).get('datainfo', {}).get('unit', ''))
                    try:
                        value = read(module, param_name)
                        state, state_str = status_state, status_state_str
                    except Exception as exc:
                        value = None
                        state = State.ERROR
                        state_str = str(exc)
                    updates.append((f'{unique_name}.{param_name}', unit, state, state_str, value, param_name == 'value'))
            return updates
        finally:
            client.disconnect()

    async def _poll_runtime_node(self, addr):
        """Continuously poll one runtime node and publish changed values."""
        while True:
            try:
                snapshot_updates = await asyncio.to_thread(self._collect_runtime_snapshot, addr)
                if snapshot_updates:
                    await self._publish_runtime_snapshot(snapshot_updates)
            except Exception as exc:
                self.log.warning(f'Failed to poll runtime node {addr}: {exc}')

            node_cfg = getattr(self, '_runtime_node_configs', {}).get(addr) or {}
            await asyncio.sleep(node_cfg.get('poll_interval', 2.0))

    def prime_runtime_secop_node(self, host, port, mod_list, device_data):
        """Register a runtime node and schedule an initial snapshot publish."""
        self.register_runtime_secop_node(host, port, mod_list, device_data)

        resolved_host = resolve_host(host)
        addr = f"{resolved_host}:{port}"

        async def _prime_once():
            """Fetch and publish a one-off snapshot for the primed runtime node."""
            try:
                snapshot_updates = await asyncio.to_thread(self._collect_runtime_snapshot, addr)
                if snapshot_updates:
                    await self._publish_runtime_snapshot(snapshot_updates)
            except Exception as exc:
                self.log.warning(f'Failed to prime runtime node {addr}: {exc}')

        self.run_task(_prime_once())
    
    async def poll_all_parameters(self, poll_interval=2):
        """Poll every configured device parameter and broadcast changed values."""
       
        while True:
            for devname, dev in list(self._devices.items()):
                # These nodes already have confirmed full snapshots and live
                # updates. The cache fallback loses units/status and duplicates
                # their readings on a different clock.
                if devname in getattr(self, '_runtime_device_addrs', {}):
                    continue
               

                all_params = getattr(dev, 'all_params', None)
                
                if all_params is None and hasattr(dev, 'params'):
          
                    all_params = [p.name if hasattr(p, 'name') else p for p in dev.params]
          
                if not all_params:
          
                    continue
                
                for param in all_params:
          
                    try:
                       
                        value = dev.cache.get(param)
          
                        unit = getattr(value, 'unit', '')
                        
                        state = getattr(value, 'state', State.OK)
                        
                        state_str = getattr(value, 'state_str', '')
                        
                        val = getattr(value, 'value', value)
                        
                        key = f"{devname}.{param}"

                        update = Update(key, unit, state, state_str, val)
                        try:
                            short = repr(val)
                            if len(short) > 160:
                                short = short[:160] + '...'
                           
                        except Exception:
                            pass
                        
                        safe_val, _, changed = self._record_latest_value(key, unit, state, state_str, val)
                        if not changed:
                            continue

                        await self.send_update(Update(key, unit, state, state_str, safe_val))
                       
                    except Exception as e:
                        self.log.warning(f"Failed to poll {devname}.{param}: {e}")
                 
            await asyncio.sleep(poll_interval)


    def start(self, conf, asset_list):
        """Start the backend, initialize runtime state, and launch polling plus APIs."""
        # Add nodemanager protocol if missing, use correct module name
        self.protos['secop'] = 'configuration.extended_backend'
        if 'nodemanager' not in self.protos:
            self.protos['nodemanager'] = 'configuration.node_manager'
        super().start(conf, asset_list)
        self._ensure_runtime_storage()

    # Set all_params for each device from device_params.json
       
        json_path = os.path.join(os.path.dirname(__file__), 'device_params.json')
        device_data = {}
        try:
            
            with open(json_path, 'r') as f:
   
                device_data = json.load(f)
   
            for devname, dev in self._devices.items():
   
                all_params = device_data.get(devname, {}).get('all_params', None)
   
                if all_params:
   
                    dev.all_params = all_params
                   
        except Exception as e:
   
            print(f"[ExtendedBackend] Could not set all_params from device_params.json: {e}")

        try:
            self.refresh_runtime_latest_values()
        except Exception as exc:
            self.log.warning(f'Failed to recover runtime nodes during startup: {exc}')

        self._register_configured_sampling_nodes(conf, device_data)

        self.run_task(self.poll_all_parameters())
        # Start the FastAPI API server for latest values in a thread, pass self
        # so the API can inspect device->connection mappings.
        start_api_server(self)




def start_api_server(backend=None):
    """Start the FastAPI API server that exposes backend state to the frontend."""
    from configuration.fastapi_app import run_api_server

    server, thread = run_api_server(backend)
    if backend is not None:
        backend._api_server = server
        backend._api_server_thread = thread
    return server, thread


def _start_flask_api_server_legacy(backend=None):
    """Legacy Flask API server kept for reference; superseded by FastAPI."""
   
    app = Flask(__name__)
   
    CORS(app, resources={r'/api/*': {'origins': _cors_origins_config()}})

    @app.route('/api/runtime_node_ready')
    def get_runtime_node_ready():
        """Return whether a runtime node has produced latest values yet."""
        addr = (request.args.get('addr') or '').strip()
        if not addr:
            return jsonify({'status': 'error', 'error': 'missing addr'}), 400

        if backend and hasattr(backend, 'refresh_runtime_latest_values'):
            backend.refresh_runtime_latest_values()

        candidate_addrs = {addr}
        try:
            host, port = addr.rsplit(':', 1)
            candidate_addrs.add(f'{resolve_host(host)}:{port}')
        except ValueError:
            pass

        runtime_addrs = getattr(backend, '_runtime_device_addrs', {}) if backend else {}
        matched_devices = sorted(
            device_name for device_name, device_addr in runtime_addrs.items()
            if device_addr in candidate_addrs
        )

        latest_keys = []
        for device_name in matched_devices:
            prefix = f'{device_name}.'
            if any(key.startswith(prefix) for key in ExtendedBackend.latest_values.keys()):
                latest_keys.append(device_name)

        return jsonify({
            'status': 'ok',
            'ready': bool(matched_devices and latest_keys),
            'matched_devices': matched_devices,
            'devices_with_latest_values': latest_keys,
        })
   
    @app.route('/api/latest_values')
   
    def get_latest_values():
        """Return the latest cached device values as JSON."""
        return jsonify(_json_safe_value(ExtendedBackend.latest_values))

    @app.route('/api/layouts', methods=['GET'])
    def api_layouts():
        """List the names of saved frontend layout presets."""
        try:
            return jsonify({'status': 'ok', 'names': _list_saved_layout_names()})
        except Exception as exc:
            app.logger.exception('api_layouts failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/layouts/<path:name>', methods=['GET'])
    def api_layout_by_name(name):
        """Load one saved frontend layout by name."""
        try:
            layout = _load_saved_layout(name)
            return jsonify({'status': 'ok', 'layout': _json_safe_value(layout)})
        except ValueError as exc:
            return jsonify({'status': 'error', 'error': str(exc)}), 400
        except FileNotFoundError:
            return jsonify({'status': 'not_found'}), 404
        except Exception as exc:
            app.logger.exception('api_layout_by_name failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/plot_updates')
    def get_plot_updates():
        """Return plot snapshots or incremental samples for frontend charts."""
        since_raw = request.args.get('since')
        try:
            since_ms = int(since_raw) if since_raw not in (None, '') else None
        except (TypeError, ValueError):
            since_ms = None

        if backend and hasattr(backend, 'get_plot_updates'):
            payload = backend.get_plot_updates(since_ms)
        else:
            server_time_ms = int(time.time() * 1000)
            payload = {
                'mode': 'snapshot',
                'server_time_ms': server_time_ms,
                'values': {
                    key: {
                        'timestamp_ms': server_time_ms,
                        'value': value.get('value') if isinstance(value, dict) else value,
                        'unit': value.get('unit', '') if isinstance(value, dict) else '',
                        'state': value.get('state', '') if isinstance(value, dict) else '',
                        'state_str': value.get('state_str', '') if isinstance(value, dict) else '',
                    }
                    for key, value in ExtendedBackend.latest_values.items()
                },
            }

        payload['status'] = 'ok'
        return jsonify(_json_safe_value(payload))

    @app.route('/api/device_history')
    def get_device_history():
        """Return paged device history samples using query-string filters."""
        keys_raw = request.args.get('keys', '')
        keys = [item for item in keys_raw.split(',') if item.strip()]

        start_raw = request.args.get('start_ms')
        end_raw = request.args.get('end_ms')
        limit_raw = request.args.get('limit')
        offset_raw = request.args.get('offset')
        cursor_timestamp_raw = request.args.get('cursor_timestamp_ms')
        cursor_id_raw = request.args.get('cursor_id')

        try:
            start_ms = int(start_raw) if start_raw not in (None, '') else None
        except (TypeError, ValueError):
            start_ms = None

        try:
            end_ms = int(end_raw) if end_raw not in (None, '') else None
        except (TypeError, ValueError):
            end_ms = None

        try:
            limit = int(limit_raw) if limit_raw not in (None, '') else 10000
        except (TypeError, ValueError):
            limit = 10000

        try:
            offset = int(offset_raw) if offset_raw not in (None, '') else 0
        except (TypeError, ValueError):
            offset = 0

        try:
            cursor_timestamp_ms = int(cursor_timestamp_raw) if cursor_timestamp_raw not in (None, '') else None
        except (TypeError, ValueError):
            cursor_timestamp_ms = None

        try:
            cursor_id = int(cursor_id_raw) if cursor_id_raw not in (None, '') else None
        except (TypeError, ValueError):
            cursor_id = None

        if backend and hasattr(backend, 'get_device_history'):
            payload = backend.get_device_history(
                keys=keys,
                start_ms=start_ms,
                end_ms=end_ms,
                limit=limit,
                offset=offset,
                cursor_timestamp_ms=cursor_timestamp_ms,
                cursor_id=cursor_id,
                **({'bucket_ms': bucket_ms} if (bucket_ms := request.args.get('bucket_ms', type=int)) is not None else {}),
                **({'include_live': True} if request.args.get('include_live') == 'true' else {}),
            )
        else:
            info = _history_db_connection_settings()
            payload = {
                'backend': info['backend'],
                'host': info['host'],
                'port': info['port'],
                'database': info['database'],
                'samples': {},
                'returned_rows': 0,
                'limit': limit,
                'offset': offset,
                'has_more': False,
                'next_cursor': None,
                'paging_mode': 'cursor' if cursor_timestamp_ms is not None else 'offset',
            }

        payload['status'] = 'ok'
        return jsonify(_json_safe_value(payload))

    @app.route('/api/device_history/stats')
    def get_device_history_stats():
        """Return aggregate device history statistics for the frontend."""
        if backend and hasattr(backend, 'get_device_history_stats'):
            payload = backend.get_device_history_stats()
        else:
            info = _history_db_connection_settings()
            payload = {
                'backend': info['backend'],
                'host': info['host'],
                'port': info['port'],
                'database': info['database'],
                'total_rows': 0,
                'oldest_timestamp_ms': None,
                'newest_timestamp_ms': None,
            }

        payload['status'] = 'ok'
        return jsonify(_json_safe_value(payload))

    @app.route('/api/device_history/keys')
    def get_device_history_keys():
        """Return the distinct history keys available in persistent storage."""
        limit_raw = request.args.get('limit')

        try:
            limit = int(limit_raw) if limit_raw not in (None, '') else 2000
        except (TypeError, ValueError):
            limit = 2000

        if backend and hasattr(backend, 'get_device_history_keys'):
            payload = backend.get_device_history_keys(limit=limit)
        else:
            info = _history_db_connection_settings()
            payload = {
                'backend': info['backend'],
                'host': info['host'],
                'port': info['port'],
                'database': info['database'],
                'keys': [],
                'returned_keys': 0,
                'limit': limit,
            }

        payload['status'] = 'ok'
        return jsonify(_json_safe_value(payload))

    @app.route('/api/nexus_export/status', methods=['GET'])
    def api_nexus_export_status():
        """Return the current NeXus exporter status payload."""
        try:
            if backend and hasattr(backend, '_ensure_runtime_storage'):
                backend._ensure_runtime_storage()
            status = backend._nexus_exporter.status() if backend and hasattr(backend, '_nexus_exporter') else {
                'running': False,
                'file_path': None,
                'run_name': None,
                'start_time': None,
            }
            return jsonify({'status': 'ok', 'export': status})
        except Exception as exc:
            app.logger.exception('api_nexus_export_status failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/nexus_export/files', methods=['GET'])
    def api_nexus_export_files():
        """List saved NeXus export files for the in-app browser."""
        try:
            return jsonify({'status': 'ok', 'files': list_export_files()})
        except Exception as exc:
            app.logger.exception('api_nexus_export_files failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/nexus_export/download', methods=['GET'])
    def api_nexus_export_download():
        """Download one saved NeXus export file by name."""
        file_name = request.args.get('file')
        if not file_name:
            return jsonify({'status': 'error', 'error': 'missing file'}), 400

        try:
            file_path = resolve_export_file(file_name)
            return send_file(
                file_path,
                as_attachment=True,
                download_name=os.path.basename(file_path),
                mimetype='application/octet-stream',
            )
        except ValueError as exc:
            return jsonify({'status': 'error', 'error': str(exc)}), 400
        except FileNotFoundError:
            return jsonify({'status': 'not_found'}), 404
        except Exception as exc:
            app.logger.exception('api_nexus_export_download failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/nexus_export/inspect', methods=['GET'])
    def api_nexus_export_inspect():
        """Inspect one object path within a saved NeXus export file."""
        file_name = request.args.get('file')
        object_path = request.args.get('path') or '/'
        if not file_name:
            return jsonify({'status': 'error', 'error': 'missing file'}), 400

        try:
            payload = inspect_export_object(file_name, object_path)
            return jsonify({'status': 'ok', 'node': payload})
        except FileNotFoundError:
            return jsonify({'status': 'not_found'}), 404
        except KeyError:
            return jsonify({'status': 'not_found'}), 404
        except Exception as exc:
            app.logger.exception('api_nexus_export_inspect failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/nexus_export/start', methods=['POST'])
    @_require_api_auth()
    def api_nexus_export_start():
        """Start a manual NeXus export run on the backend."""
        try:
            if not backend:
                return jsonify({'status': 'error', 'error': 'backend unavailable'}), 500
            backend._ensure_runtime_storage()
            data, error_response = _read_json_body()
            if error_response:
                return error_response
            run_name = data.get('run_name')
            file_path = backend._nexus_exporter.start(run_name)
            return jsonify({'status': 'ok', 'file_path': file_path, 'export': backend._nexus_exporter.status()})
        except Exception as exc:
            app.logger.exception('api_nexus_export_start failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/nexus_export/stop', methods=['POST'])
    @_require_api_auth()
    def api_nexus_export_stop():
        """Stop the currently active NeXus export run."""
        try:
            if not backend:
                return jsonify({'status': 'error', 'error': 'backend unavailable'}), 500
            backend._ensure_runtime_storage()
            file_path = backend._nexus_exporter.stop()
            return jsonify({'status': 'ok', 'file_path': file_path, 'export': backend._nexus_exporter.status()})
        except Exception as exc:
            app.logger.exception('api_nexus_export_stop failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/data_saving/status', methods=['GET'])
    def api_data_saving_status():
        """Return the current CSV data-saving status and linked NeXus status."""
        try:
            if backend and hasattr(backend, '_ensure_runtime_storage'):
                backend._ensure_runtime_storage()
            status = backend._csv_data_saver.status() if backend and hasattr(backend, '_csv_data_saver') else {
                'running': False,
                'file_path': None,
                'directory': DATA_EXPORT_DIR,
                'file_name': None,
                'interval_seconds': 10.0,
                'start_time_ms': None,
                'last_write_ms': None,
                'write_cycles': 0,
                'default_directory': DATA_EXPORT_DIR,
            }
            nexus_status = backend._nexus_exporter.status() if backend and hasattr(backend, '_nexus_exporter') else {
                'running': False,
                'file_path': None,
                'run_name': None,
                'start_time': None,
            }
            status['nexus'] = nexus_status
            return jsonify({'status': 'ok', 'export': status})
        except Exception as exc:
            app.logger.exception('api_data_saving_status failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/data_saving/download', methods=['GET'])
    def api_data_saving_download():
        """Download one generated CSV export file by name."""
        file_name = request.args.get('file')
        if not file_name:
            return jsonify({'status': 'error', 'error': 'missing file'}), 400

        try:
            file_path = resolve_csv_export_file(file_name)
            return send_file(
                file_path,
                as_attachment=True,
                download_name=os.path.basename(file_path),
                mimetype='text/csv',
            )
        except ValueError as exc:
            return jsonify({'status': 'error', 'error': str(exc)}), 400
        except FileNotFoundError:
            return jsonify({'status': 'not_found'}), 404
        except Exception as exc:
            app.logger.exception('api_data_saving_download failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/data_saving/start', methods=['POST'])
    @_require_api_auth()
    def api_data_saving_start():
        """Start periodic CSV data saving and optional paired NeXus export."""
        try:
            if not backend:
                return jsonify({'status': 'error', 'error': 'backend unavailable'}), 500
            backend._ensure_runtime_storage()
            data, error_response = _read_json_body()
            if error_response:
                return error_response
            directory = data.get('directory')
            file_name = data.get('file_name')
            interval_seconds = _parse_positive_float(data.get('interval_seconds', 10), 10)
            save_nexus = bool(data.get('save_nexus', True))
            file_path, nexus_file_path = backend._csv_data_saver.start(
                directory=directory, file_name=file_name, interval_seconds=interval_seconds, save_nexus=save_nexus,
            )
            status = backend._csv_data_saver.status()
            status['nexus'] = backend._nexus_exporter.status()
            return jsonify({'status': 'ok', 'file_path': file_path, 'nexus_file_path': nexus_file_path, 'export': status})
        except ValueError as exc:
            return jsonify({'status': 'error', 'error': str(exc)}), 400
        
        except Exception as exc:
            app.logger.exception('api_data_saving_start failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/data_saving/stop', methods=['POST'])
    @_require_api_auth()
    def api_data_saving_stop():
        """Stop periodic CSV saving and finalize any active paired NeXus run."""
        try:
            if not backend:
                return jsonify({'status': 'error', 'error': 'backend unavailable'}), 500
            backend._ensure_runtime_storage()
            file_path = backend._csv_data_saver.stop()
            nexus_file_path = backend._nexus_exporter.stop() if backend._nexus_exporter.is_running else None
            status = backend._csv_data_saver.status()
            status['nexus'] = backend._nexus_exporter.status()
            return jsonify({'status': 'ok', 'file_path': file_path, 'nexus_file_path': nexus_file_path, 'export': status})
        except Exception as exc:
            app.logger.exception('api_data_saving_stop failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/storage/status', methods=['GET'])
    def api_storage_status():
        """Return storage usage information for the backend host."""
        try:
            payload = get_storage_monitor_status(backend=backend)
            return jsonify({'status': 'ok', 'storage': payload})
        except Exception as exc:
            app.logger.exception('api_storage_status failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/node_for_device', methods=['GET', 'POST'])
    def api_node_for_device():
        """Return the node addr (host:port) responsible for the given device.

        Accepts JSON { device: '<device_name>' } or query param ?device=...
        """
        # read device from JSON body or query string
        data, error_response = _read_json_body() if request.method == 'POST' else ({}, None)
        if error_response:
            return error_response
        device = data.get('device') or request.args.get('device')
        if not device:
            return jsonify({'status': 'error', 'error': 'missing device'}), 400

        try:
            if backend and hasattr(backend, '_recover_runtime_nodes_from_files'):
                backend._recover_runtime_nodes_from_files()
            addr = _resolve_device_addr(backend, device)
            if addr:
                return jsonify({'status': 'ok', 'addr': addr})
        except Exception:
            app.logger.exception('api_node_for_device lookup failed')

        return jsonify({'status': 'not_found'}), 404

    @app.route('/api/plot_configs', methods=['GET'])
    def api_plot_configs():
        """List the saved plot configuration names."""
        plot_config_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'plot_config'))
        try:
            names = []
            if os.path.isdir(plot_config_dir):
                for fname in os.listdir(plot_config_dir):
                    if fname.endswith('.json'):
                        names.append(fname[:-5])
            return jsonify({'status': 'ok', 'names': sorted(names)})
        except Exception as exc:
            app.logger.exception('api_plot_configs failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/plot_configs/<path:name>', methods=['GET'])
    def api_plot_config(name):
        """Load one saved plot configuration by name."""
        plot_config_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'plot_config'))
        safe_name = os.path.basename(name)
        file_path = os.path.join(plot_config_dir, safe_name + '.json')
        try:
            if not os.path.exists(file_path):
                return jsonify({'status': 'not_found'}), 404
            with open(file_path, 'r') as handle:
                config = json.load(handle)
            if isinstance(config, dict) and 'name' not in config:
                config['name'] = safe_name
            return jsonify({'status': 'ok', 'config': config})
        except Exception as exc:
            app.logger.exception('api_plot_config failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/assets/svg', methods=['GET'])
    def api_assets_svg():
        """List SVG assets available to the frontend asset browser."""
        try:
            files = []
            if os.path.isdir(ASSETS_DIR):
                for fname in sorted(os.listdir(ASSETS_DIR)):
                    if fname.lower().endswith('.svg'):
                        files.append({
                            'name': fname,
                            'url': f'/c/assets/{quote(fname)}',
                        })
            return jsonify({'status': 'ok', 'files': files})
        except Exception as exc:
            app.logger.exception('api_assets_svg failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    # POST endpoint to send a raw SECoP line (or any line-based TCP command)
    @app.route('/api/send_request', methods=['POST'])
    @_require_api_auth()
    def api_send_request():
        """Accept JSON { host, port, command } and send the raw line to the node.

        Uses spin.utils.StreamConnection to open a socket and send the line.
        Returns JSON with the (optional) response line.
        """
        data, error_response = _read_json_body(required=True)
        if error_response:
            return error_response
        cmd = data.get('command') or data.get('cmd') or data.get('line')

        if not cmd:
            return jsonify({'status': 'error', 'error': 'missing addr or command'}), 400
        if not isinstance(cmd, str):
            return jsonify({'status': 'error', 'error': 'command must be a string'}), 400
        if len(cmd) > 4096:
            return jsonify({'status': 'error', 'error': 'command too long'}), 400

        try:
            addr = _parse_addr_payload(data, backend=backend)
        except ValueError as exc:
            return jsonify({'status': 'error', 'error': str(exc)}), 400

        # Import here to avoid circular imports at module import time
        try:
            from spin.utils import StreamConnection
        except Exception as e:
            app.logger.exception('Failed to import StreamConnection')
            return jsonify({'status': 'error', 'error': str(e)}), 500

        async def _send_and_recv(a, line):
            """Send one raw line to a TCP node and read a single reply line."""
            conn = StreamConnection(a, app.logger)
            # open connection and send line (StreamConnection expects bytes)
            await conn._open_connection()
            await conn._send(line.encode() if isinstance(line, str) else line)
            # attempt to read one line response with timeout
            try:
                resp = await asyncio.wait_for(conn._receive(), timeout=3.0)
            except asyncio.TimeoutError:
                resp = ''
            try:
                # close writer if possible
                if conn.conn_write:
                    conn.conn_write.close()
                    await conn.conn_write.wait_closed()
            except Exception:
                pass
            return resp

        try:
            response = asyncio.run(_send_and_recv(addr, cmd))
            return jsonify({'status': 'sent', 'response': response})
        except Exception as e:
            app.logger.exception('api_send_request failed')
            return jsonify({'status': 'error', 'error': str(e)}), 500

    @app.route('/api/device_parameter', methods=['POST'])
    def api_device_parameter():
        """Write one device parameter through the backend without requiring a websocket."""
        data, error_response = _read_json_body(required=True)
        if error_response:
            return error_response

        device = str(data.get('device') or '').strip()
        param = str(data.get('param') or '').strip()
        value = data.get('value')

        if not device or not param:
            return jsonify({'status': 'error', 'error': 'missing device or param'}), 400
        if not backend or not hasattr(backend, '_devices'):
            return jsonify({'status': 'error', 'error': 'backend unavailable'}), 503

        dev = backend._devices.get(device)
        if dev is None:
            return jsonify({'status': 'error', 'error': f'unknown device {device}'}), 404

        request_obj = SpinRequest(None, f'{device}.{param}', '', 'input', '', value)

        async def _perform_write():
            await dev.handle_request(request_obj)

        try:
            future = asyncio.run_coroutine_threadsafe(_perform_write(), backend._loop)
            future.result(timeout=10.0)
            return jsonify({'status': 'ok'})
        except Exception as exc:
            app.logger.exception('api_device_parameter failed')
            return jsonify({'status': 'error', 'error': str(exc)}), 500

    @app.route('/api/restart', methods=['POST'])
    @_require_api_auth()
    def api_restart():
        """Request the backend to restart. If a nodemanager device is present it
        will schedule its _delayed_restart coroutine. Otherwise the process will
        exit after a short delay to allow container restart policies to bring it up.
        """
        try:
            # Prefer nodemanager-controlled restart if available
            if backend and hasattr(backend, '_devices') and 'nodemanager' in backend._devices:
                nm = backend._devices.get('nodemanager')
                try:
                    # Schedule the node manager's delayed restart task
                    nm.run_task(nm._delayed_restart())
                    return jsonify({'status': 'ok', 'method': 'nodemanager'}), 202
                except Exception:
                    app.logger.exception('Failed to schedule nodemanager restart')
            # Fallback: restart the current process directly.
            def _delayed_restart_process():
                """Restart the current backend process after a short delay."""
                try:
                    import time
                    time.sleep(1.0)
                except Exception:
                    pass
                try:
                    if backend and hasattr(backend, 'stop_api_server'):
                        backend.stop_api_server()
                    _restart_process()
                except Exception:
                    os._exit(0)

            threading.Thread(target=_delayed_restart_process, daemon=True).start()
            
            return jsonify({'status': 'ok', 'method': 'process_restart'}), 202
        
        except Exception as e:
        
            app.logger.exception('api_restart failed')
            
            return jsonify({'status': 'error', 'error': str(e)}), 500

    api_server = make_server('0.0.0.0', 8001, app, threaded=True)
    api_thread = threading.Thread(target=api_server.serve_forever, name='spin-api-server', daemon=True)
    api_thread.start()

    if backend is not None:
        backend._api_server = api_server
        backend._api_server_thread = api_thread
