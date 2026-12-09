"""Collect live Bluesky documents from the configured ZeroMQ publisher."""

import io
import json
import logging
import math
import pickle
import threading
import time
from collections import deque

import numpy as np
import zmq

LOGGER = logging.getLogger(__name__)
MAX_MESSAGE_SIZE = 8 * 1024 * 1024


class DocumentUnpickler(pickle.Unpickler):
    """Permit plain documents and NumPy values used in Bluesky streams."""

    def find_class(self, module, name):
        if module == "numpy" and name in {"dtype", "ndarray"}:
            return getattr(np, name)
        if module in {"numpy.core.multiarray", "numpy._core.multiarray"} and name in {"_reconstruct", "scalar"}:
            return getattr(np.core.multiarray, name)
        if module in {"numpy.core.numeric", "numpy._core.numeric"} and name == "_frombuffer":
            return np.core.numeric._frombuffer
        raise pickle.UnpicklingError(f"Unsupported document value: {module}.{name}")


def browser_value(value, depth=0, limit=1000):
    if depth > 24:
        return None
    if isinstance(value, np.ndarray):
        return browser_value(value.flatten()[:limit].tolist() if limit and value.size > limit else value.tolist(), depth + 1, limit)
    if isinstance(value, np.generic):
        return browser_value(value.item(), depth + 1, limit)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, dict):
        return {str(k): browser_value(v, depth + 1, limit) for k, v in list(value.items())[:limit]}
    if isinstance(value, (list, tuple)):
        return [browser_value(item, depth + 1, limit) for item in value[:limit]]
    return str(value)


def decode_message(message: list[bytes], encoding: str):
    if len(message) == 3:
        _, name, payload = message
    else:
        _, name, payload = message[0].split(b" ", 2)
    name = name.decode()
    if name not in {"start", "descriptor", "event", "event_page", "stop"}:
        return None
    if len(payload) > MAX_MESSAGE_SIZE:
        raise ValueError("Bluesky document exceeds the live monitor limit")
    if encoding == "json":
        document = json.loads(payload)
    elif encoding == "msgpack":
        import msgpack

        document = msgpack.unpackb(payload, raw=False)
    else:
        document = DocumentUnpickler(io.BytesIO(payload)).load()
    if not isinstance(document, dict):
        raise ValueError("Bluesky document must be an object")
    return name, document


class LiveDocuments:
    def __init__(self, address: str, encoding: str):
        self.address = address if "://" in address else f"tcp://{address}"
        self.encoding = encoding
        self.lock = threading.Lock()
        self.closed = threading.Event()
        self.rows = deque(maxlen=1000)
        self.runs: dict = {}
        self.descriptors: dict = {}
        self.version = 0
        self.received = None
        self.error = None
        self.thread = threading.Thread(target=self._listen, daemon=True, name="Bluesky ZMQ documents")
        self.thread.start()

    def _listen(self):
        try:
            with zmq.Context.instance().socket(zmq.SUB) as subscriber:
                subscriber.setsockopt(zmq.SUBSCRIBE, b"")
                subscriber.setsockopt(zmq.MAXMSGSIZE, MAX_MESSAGE_SIZE)
                subscriber.connect(self.address)
                while not self.closed.is_set():
                    if not subscriber.poll(250):
                        continue
                    try:
                        decoded = decode_message(subscriber.recv_multipart(), self.encoding)
                        if decoded:
                            self._record(*decoded)
                    except (ValueError, KeyError, IndexError, TypeError, pickle.UnpicklingError, EOFError, OverflowError, RecursionError):
                        with self.lock:
                            self.error = "A live document could not be decoded. Check the publisher format."
        except zmq.ZMQError:
            LOGGER.exception("Bluesky document subscriber failed")
            with self.lock:
                self.error = "Unable to subscribe to the Bluesky document publisher."

    def _record(self, name: str, doc: dict):
        with self.lock:
            if name == "start":
                uid = doc["uid"]
                self.runs[uid] = {"start": browser_value(doc), "stop": None, "primary_events": 0}
                if len(self.runs) > 20:
                    expired = next(iter(self.runs))
                    del self.runs[expired]
                    self.descriptors = {k: v for k, v in self.descriptors.items() if v[0] != expired}
            elif name == "descriptor" and doc["run_start"] in self.runs:
                self.descriptors[doc["uid"]] = (doc["run_start"], doc.get("name", "primary"))
            elif name == "stop" and doc["run_start"] in self.runs:
                self.runs[doc["run_start"]] = {**self.runs[doc["run_start"]], "stop": browser_value(doc)}
            elif name in {"event", "event_page"} and doc["descriptor"] in self.descriptors:
                run, stream = self.descriptors[doc["descriptor"]]
                seq = doc["seq_num"]
                if name == "event":
                    samples = [(seq, doc.get("time"), doc["data"])]
                else:
                    samples = (
                        (seq[i], doc["time"][i], {k: values[i] for k, values in doc["data"].items()})
                        for i in range(max(0, len(seq) - self.rows.maxlen), len(seq))
                    )
                for number, timestamp, values in samples:
                    number = int(number)
                    self.rows.append({"run": run, "stream": stream, "seq": number,
                                      "time": browser_value(timestamp), "data": browser_value(values)})
                    if stream == "primary":
                        current = self.runs[run]
                        current["primary_events"] = max(current["primary_events"], number)
            self.received = time.time()
            self.error = None
            self.version += 1

    def snapshot(self, after: int):
        with self.lock:
            return {"version": self.version, "received": self.received, "error": self.error,
                    **({"runs": [run.copy() for run in self.runs.values()], "rows": list(self.rows)} if after != self.version else {})}

    def close(self):
        self.closed.set()
        self.thread.join(timeout=1)
