"""ACP-owned reader for existing legacy receipts. Never submits generation."""
import hashlib
import json
import os
from pathlib import Path
import time
from urllib.request import Request, urlopen
from urllib.parse import urlencode

REQUEST = None


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def write(path, value):
    path = Path(path)
    temp = path.with_name(path.name + ".acp-" + str(time.time_ns()))
    temp.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, path)


def now():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


class ReceiptFiles:
    def root(self):
        return Path(REQUEST["task_root"]).resolve()

    def folder(self, task_id):
        if task_id != REQUEST["task_id"] or not task_id or Path(task_id).name != task_id:
            raise ValueError("Legacy task identity/path mismatch")
        path = (self.root() / task_id).resolve()
        if path.parent != self.root():
            raise ValueError("Legacy task escaped owned root")
        return path

    read_json = staticmethod(read_json)
    write = staticmethod(write)
    now = staticmethod(now)

    def status(self, task_id):
        state = read_json(self.folder(task_id) / "status.json")
        if state.get("status") in ("queued", "running") and time.time() - state.get("heartbeat", 0) > 30:
            state = dict(state, recorded_status=state["status"], status="needs_reconciliation")
        return state

    def result(self, task_id):
        path = self.folder(task_id) / "result.json"
        return {"task_id": task_id, "status": self.status(task_id)["status"], "result": read_json(path) if path.exists() else None}

    def update(self, path, **fields):
        write(path, dict(read_json(path), **fields))

    def _assert_worker_exited(self, task_id, pid):
        import psutil
        state = read_json(self.folder(task_id) / "status.json")
        if psutil.pid_exists(pid):
            try:
                if state.get("process_created_at") is None or abs(psutil.Process(pid).create_time() - state["process_created_at"]) < .001:
                    raise ValueError("Original legacy worker is still alive; do not repair or race it")
            except psutil.NoSuchProcess:
                pass
        for process in psutil.process_iter(["pid", "cmdline"]):
            command = process.info.get("cmdline") or []
            if "comfy_cli.core.jobs" in command and task_id in command:
                raise ValueError("A live legacy worker still references this receipt")

    def cancel(self, task_id, interrupt_backend=False):
        if interrupt_backend:
            raise ValueError("Cancellation must use exact acknowledged prompt ownership")
        (self.folder(task_id) / "cancel.request").write_text(now(), encoding="utf-8")


jobs = ReceiptFiles()


def bind_request(request):
    global REQUEST
    REQUEST = request


def verified_submissions(events):
    """Every intent needs its own exact acknowledgement and frozen graph proof."""
    pending, verified = [], []
    for event in events:
        if event.get("phase") == "submitting_to_comfyui":
            if not event.get("host") or not event.get("client_id") or not isinstance(event.get("prompt"), dict):
                raise ValueError("Historical intent lacks frozen client/graph ownership; outcome remains unknown")
            pending.append(event)
        elif event.get("phase") == "submitted_to_comfyui":
            matching = [intent for intent in pending if intent["host"] == event.get("host") and
                        (not event.get("client_id") or intent["client_id"] == event["client_id"])]
            if len(matching) != 1 or not event.get("prompt_id"):
                raise ValueError("Submission acknowledgement does not identify one original intent")
            intent = matching[0]
            pending.remove(intent)
            verified.append(dict(event, client_id=intent["client_id"], original_prompt=intent["prompt"]))
    if pending:
        raise ValueError("Unacknowledged submission intent remains unknown; no batch terminal confirmation")
    if len({(event["host"], event["prompt_id"]) for event in verified}) != len(verified):
        raise ValueError("Historical prompt acknowledgement is duplicated")
    return verified


def verify_prompt_tuple(prompt_id, entry, client_id, original_prompt):
    row = entry if isinstance(entry, list) else entry.get("prompt")
    if not isinstance(row, list) or len(row) < 4 or row[1] != prompt_id or not isinstance(row[3], dict) or row[3].get("client_id") != client_id:
        raise ValueError("Historical backend prompt identity/client differs from frozen ownership")
    actual = json.loads(json.dumps(row[2]))
    for node_id, expected in original_prompt.items():
        observed = actual.get(node_id) if isinstance(actual, dict) else None
        if isinstance(expected, dict) and isinstance(observed, dict) and expected.get("class_type") == "SaveImage" and observed.get("class_type") == "SaveImageWithMetadata":
            observed["class_type"] = "SaveImage"
    if actual != original_prompt:
        raise ValueError("Historical backend graph differs from frozen original graph")


def stop_worker(task_id, reason):
    import psutil
    state = jobs.status(task_id)
    pid = state.get("pid")
    if not pid:
        raise ValueError("Legacy worker identity is unacknowledged; cancellation remains unknown")
    try:
        process = psutil.Process(pid)
    except psutil.NoSuchProcess:
        jobs._assert_worker_exited(task_id, pid)
        return {"pid": pid, "worker_exited": True}
    command = process.cmdline()
    expected_time = state.get("process_created_at")
    if pid <= 4 or pid == os.getpid() or expected_time is None or abs(process.create_time() - expected_time) >= .001:
        raise ValueError("PID/creation time differs from the original worker")
    if command.count("-m") != 1 or command[command.index("-m") + 1:] != ["comfy_cli.core.jobs", task_id]:
        raise ValueError("Refusing to stop a foreign process")
    original = read_json(jobs.folder(task_id) / "request.json")
    if Path(process.cwd()).resolve() != Path(original["cwd"]).resolve() or Path(process.exe()).resolve() != Path(command[0]).resolve():
        raise ValueError("Legacy process ownership differs from receipt")
    process.terminate()
    try:
        process.wait(timeout=5)
    except psutil.TimeoutExpired:
        raise ValueError("Owned worker termination not confirmed; do not resubmit")
    jobs._assert_worker_exited(task_id, pid)
    return {"pid": pid, "worker_exited": True, "reason": reason}


class ComfyClient:
    def __init__(self, host):
        self.host = host.rstrip("/") if "://" in host else "http://" + host.rstrip("/")

    def request(self, path, body=None):
        req = Request(self.host + path, data=None if body is None else json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        with urlopen(req, timeout=20) as response:
            data = response.read(32 * 1024 * 1024 + 1)
        if len(data) > 32 * 1024 * 1024:
            raise ValueError("Historical backend response exceeds bounded size")
        return data

    def get_queue(self):
        return json.loads(self.request("/queue"))

    def get_history(self, prompt_id):
        from urllib.parse import quote
        return json.loads(self.request("/history/" + quote(prompt_id, safe="")))

    def cancel_prompt(self, prompt_id, client_id, original_prompt, wait_timeout=40):
        queue = self.get_queue()
        matching = [row for row in queue.get("queue_running", []) + queue.get("queue_pending", []) if len(row) > 1 and str(row[1]) == prompt_id]
        if len(matching) > 1:
            raise ValueError("Historical prompt queue identity is ambiguous")
        if matching:
            verify_prompt_tuple(prompt_id, matching[0], client_id, original_prompt)
        else:
            history = self.get_history(prompt_id).get(prompt_id)
            if not history:
                raise ValueError("Historical prompt has neither owned queue nor history evidence")
            verify_prompt_tuple(prompt_id, history, client_id, original_prompt)
        running = [str(row[1]) for row in queue.get("queue_running", [])]
        pending = [str(row[1]) for row in queue.get("queue_pending", [])]
        if prompt_id in pending:
            self.request("/queue", {"delete": [prompt_id]})
        elif prompt_id in running:
            if running != [prompt_id] or pending:
                raise ValueError("Foreign tasks share backend; refusing global interruption")
            self.request("/interrupt", {})
        until = time.monotonic() + wait_timeout
        while time.monotonic() < until:
            current = self.get_queue()
            present = [str(row[1]) for row in current.get("queue_running", []) + current.get("queue_pending", [])]
            history = self.get_history(prompt_id).get(prompt_id, {})
            if history:
                verify_prompt_tuple(prompt_id, history, client_id, original_prompt)
            if prompt_id not in present and (prompt_id in pending or history.get("status", {}).get("completed") is True):
                return {"prompt_id": prompt_id, "terminal_confirmed": True}
            time.sleep(.25)
        return {"prompt_id": prompt_id, "terminal_confirmed": False}


def retrieve_saved_images(history, host, prompt_id):
    destination = jobs.folder(REQUEST["task_id"]) / "acp-recovered-originals"
    destination.mkdir(exist_ok=True)
    client = ComfyClient(host)
    files = []
    for output in history.get("outputs", {}).values():
        for image in output.get("images", []):
            if image.get("type") != "output":
                continue
            payload = client.request("/view?" + urlencode({key: image[key] for key in ("filename", "subfolder", "type")}))
            path = destination / (hashlib.sha256(payload).hexdigest() + ".png")
            if path.exists() and path.read_bytes() != payload:
                raise ValueError("Historical download hash collision or replaced file")
            if not path.exists():
                path.write_bytes(payload)
            files.append(path)
    return files
