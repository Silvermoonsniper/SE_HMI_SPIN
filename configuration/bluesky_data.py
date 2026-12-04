"""Qt-compatible plan batches and experiment metadata."""

import ast
import csv
import io
import json
from datetime import date

from redis import ConnectionPool, Redis

METADATA_KEYS = ["bluesky_metadataproject_name", "bluesky_metadatasub_project_name", "bluesky_metadatascan_id"]


def parse_batch(source: str) -> list[dict]:
    reader = csv.reader(io.StringIO(source.lstrip("\ufeff")), strict=True)
    headers = next(reader, [])
    fields = [header.strip() for header in headers[2:]]
    if not headers or any(not field.isidentifier() for field in fields) or len(set(fields)) != len(fields):
        raise ValueError("The CSV requires a plan column, optional args column, and unique parameter names")
    result = []
    for row in reader:
        if not row or not row[0].strip():
            continue
        try:
            if len(row) > len(headers):
                raise ValueError("too many columns")
            name = row[0].strip()
            if name.startswith(("'", '"')):
                name = ast.literal_eval(name)
            if not isinstance(name, str) or not name.isidentifier():
                raise ValueError("invalid plan name")
            args = ast.literal_eval(f"[{row[1]}]") if len(row) > 1 and row[1].strip() else []
            kwargs = {key: ast.literal_eval(value) for key, value in zip(fields, row[2:]) if value.strip()}
            item = {"item_type": "plan", "name": name, "args": args, "kwargs": kwargs}
            json.dumps(item, allow_nan=False)
        except (ValueError, TypeError, SyntaxError, RecursionError) as exc:
            raise ValueError(f"CSV row {reader.line_num}: {exc}") from exc
        result.append(item)
    if not result:
        raise ValueError("No plans were found in the CSV")
    return result


def export_batch(items: list[dict]) -> str:
    output = io.StringIO(newline="")
    fields = sorted({key for item in items for key in item.get("kwargs", {})})
    writer = csv.writer(output)
    writer.writerow(["plan_name", "args", *fields])
    for item in items:
        kwargs = dict(item.get("kwargs", {}))
        if isinstance(kwargs.get("md"), dict):
            kwargs["md"] = {k: v for k, v in kwargs["md"].items() if k != "batch_id"}
        writer.writerow([
            repr(item["name"]), ", ".join(map(repr, item.get("args", []))),
            *(repr(kwargs[key]) if key in kwargs else "" for key in fields),
        ])
    return output.getvalue()


class ExperimentData:
    def __init__(self, url: str):
        # Redis.from_url gives the URL's path database precedence over db=.
        pool = ConnectionPool.from_url(url, socket_timeout=2, socket_connect_timeout=2, decode_responses=True)
        options = pool.connection_kwargs
        self.metadata = Redis.from_pool(ConnectionPool(connection_class=pool.connection_class, **{**options, "db": 0}))
        self.structure = Redis.from_pool(ConnectionPool(connection_class=pool.connection_class, **{**options, "db": 1}))

    def current(self):
        return [json.loads(value) if value is not None else None for value in self.metadata.mget(METADATA_KEYS)]

    def list(self):
        projects: dict[str, list[str]] = {}
        for key in self.structure.scan_iter("exp:*"):
            experiment, _, sample = key.removeprefix("exp:").partition(":sample:")
            samples = projects.setdefault(experiment, [])
            if sample:
                samples.append(sample)
        experiment, sample, scan_id = self.current()
        return {
            "projects": {name: sorted(samples) for name, samples in sorted(projects.items())},
            "experiment": experiment, "sample": sample, "scan_id": scan_id,
        }

    def select(self, experiment: str, sample: str, create: bool):
        experiment, sample = experiment.strip(), sample.strip()
        if not experiment or not sample or any(c in experiment + sample for c in ":/\\\r\n\0"):
            raise ValueError("Enter an experiment and sample name without path separators")
        if create:
            experiment, sample = map(self._dated, (experiment, sample))
        key = f"exp:{experiment}:sample:{sample}"
        previous_experiment, previous_sample, previous_scan_id = self.current()
        if previous_experiment == experiment and previous_sample == sample:
            return self.list()
        scan_id = self.structure.hget(key, "scan_id")
        if scan_id is None and not create:
            raise ValueError("The selected sample has no saved scan ID")
        if previous_experiment and previous_sample and previous_scan_id is not None:
            self.structure.hset(f"exp:{previous_experiment}:sample:{previous_sample}", "scan_id", previous_scan_id)
        if scan_id is None:
            with self.structure.pipeline() as pipe:
                pipe.hsetnx(f"exp:{experiment}", "name", experiment)
                pipe.hsetnx(key, "scan_id", 0)
                pipe.execute()
            scan_id = self.structure.hget(key, "scan_id")
        self.metadata.mset(dict(zip(METADATA_KEYS, map(json.dumps, (experiment, sample, int(scan_id))))))
        return self.list()

    @staticmethod
    def _dated(name: str) -> str:
        if name[10:11] == "_":
            try:
                date.fromisoformat(name[:10])
                return name
            except ValueError:
                pass
        return f"{date.today().isoformat()}_{name}"

    def close(self):
        self.metadata.close()
        self.structure.close()
