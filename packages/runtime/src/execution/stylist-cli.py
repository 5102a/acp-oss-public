"""ACP historical receipt adapter. No legacy package imports or new submissions."""
import json
import os
from pathlib import Path
import sys
import time
import hashlib
import shutil


def main():
    operation, request_file = sys.argv[1:3]
    request = json.loads(Path(request_file).read_text(encoding="utf-8-sig"))
    from importlib.machinery import SourceFileLoader
    adapter = SourceFileLoader("acp_legacy_receipts", str(Path(__file__).with_name("legacy-stylist-receipts.py"))).load_module()
    adapter.bind_request(request)
    jobs = adapter.jobs
    task_id = request["task_id"]
    expected_root = Path(request["task_root"]).resolve()
    if jobs.root() != expected_root:
        raise ValueError("CLI task root differs from the platform receipt")
    directory = jobs.folder(task_id)
    if directory.parent != expected_root:
        raise ValueError("Task directory is outside its receipt-owned root")
    if directory.exists():
        actual = jobs.read_json(directory / "request.json")
        if actual["argv"] != request["argv"] or Path(actual["cwd"]).resolve() != Path(request["cli_root"]).resolve():
            raise ValueError("CLI request differs from the exact platform receipt")
    elif operation != "submit":
        raise ValueError("Owned CLI task has not been acknowledged; do not resubmit blindly")

    if operation == "submit":
        raise ValueError("Legacy submission is retired; use ACP native asset execution")
    if operation == "status":
        return jobs.status(task_id)
    if operation == "result":
        if "_acp_spec" in request:
            events = [json.loads(line) for line in (directory / "events.jsonl").read_text(encoding="utf-8-sig").splitlines() if line.strip()]
            submitted = adapter.verified_submissions(events)
            items = request["_acp_spec"]["items"]
            if len(submitted) != 4 or len(items) != 4:
                raise ValueError("Historical batch lacks four exact original acknowledgements")
            from stylist_legacy_rules import build_asset_prompt
            for item, event in zip(items, submitted):
                history = adapter.ComfyClient(event["host"]).get_history(event["prompt_id"]).get(event["prompt_id"])
                if not history or history.get("status", {}).get("completed") is not True or history.get("status", {}).get("status_str") != "success":
                    raise ValueError("Original historical backend success is unconfirmed")
                adapter.verify_prompt_tuple(event["prompt_id"], history, event["client_id"], event["original_prompt"])
                full_prompt = build_asset_prompt(item["type"], item["prompt"], item.get("camera_angle", ""))
                if full_prompt not in [node.get("inputs", {}).get("text") for node in event["original_prompt"].values() if node.get("class_type") == "CLIPTextEncode"]:
                    raise ValueError("Original historical graph does not match frozen specification")
        return jobs.result(task_id)
    if operation == "recover":
        current = jobs.status(task_id)
        if current["status"] == "cancelled":
            raise ValueError("A confirmed canceled CLI task cannot be restored as successful automatically")
        if current["status"] in ("queued", "running"):
            raise ValueError("Original CLI worker is still active; recovery does not submit or race it")
        if current.get("pid"):
            jobs._assert_worker_exited(task_id, current["pid"])
        events_path = directory / "events.jsonl"
        events = [json.loads(line) for line in events_path.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
        submitted = adapter.verified_submissions(events)
        items = (request.get("_acp_spec") or json.loads(Path(request["spec_path"]).read_text(encoding="utf-8-sig")))["items"]
        if len(items) != 4 or len(submitted) != 4 or len({event["prompt_id"] for event in submitted}) != 4:
            raise ValueError("Recovery requires exactly the four original acknowledged batch prompts")
        ComfyClient = adapter.ComfyClient
        retrieve_saved_images = adapter.retrieve_saved_images
        from stylist_legacy_rules import sanitize_name, build_asset_prompt, build_negative_prompt
        from PIL import Image
        output_dir = Path(request["output_dir"]).resolve()
        if not output_dir.is_relative_to(Path(request["project_root"]).resolve()):
            raise ValueError("Recovered output directory is outside the receipt's project")
        batch_path = output_dir / "asset-batch.json"
        originals = {"batch": batch_path.read_bytes(), "status": (directory / "status.json").read_bytes(), "result": (directory / "result.json").read_bytes()}
        previous_batch = json.loads(originals["batch"])
        results = []
        for index, (item, event) in enumerate(zip(items, submitted)):
            prompt_id, host = event["prompt_id"], event["host"]
            history = ComfyClient(host=host).get_history(prompt_id).get(prompt_id)
            if not history or history.get("status", {}).get("completed") is not True or history.get("status", {}).get("status_str") != "success":
                raise ValueError("Original backend prompt has not successfully completed")
            adapter.verify_prompt_tuple(prompt_id, history, event["client_id"], event["original_prompt"])
            graph = history["prompt"][2]
            full_prompt = build_asset_prompt(item["type"], item["prompt"], item.get("camera_angle", ""))
            texts = [node.get("inputs", {}).get("text") for node in graph.values() if node.get("class_type") == "CLIPTextEncode"]
            if full_prompt not in texts:
                raise ValueError("Original prompt graph does not match the exact stored asset specification")
            files = retrieve_saved_images(history, host, prompt_id)
            if len(files) != 1:
                raise ValueError("Original prompt has ambiguous saved image outputs")
            source = files[0]
            with Image.open(source) as image:
                image.load()
                if image.size != (768, 1344):
                    raise ValueError("Recovered asset size differs from the frozen 768x1344 request")
            item_dir = output_dir / ("item_%04d" % (index + 1))
            item_dir.mkdir(parents=True, exist_ok=True)
            image_path = item_dir / ((sanitize_name(item["name"]) or "asset") + ".png")
            if image_path.exists() and image_path.read_bytes() != source.read_bytes():
                raise ValueError("Recovered image would overwrite different existing bytes")
            if not image_path.exists():
                shutil.copy2(source, image_path)
            meta_path = image_path.with_suffix(image_path.suffix + ".meta.json")
            metadata = {"name": item["name"], "type": item["type"], "category": item["category"], "camera_angle": item.get("camera_angle", ""),
                        "prompt_description": item["prompt"], "prompt_tags": [tag.strip() for tag in item.get("tags", "").split(",") if tag.strip()],
                        "full_prompt": full_prompt, "negative_prompt": build_negative_prompt(item["type"], item.get("negative")), "model": item.get("model", "krea"),
                        "background": "pure_white", "aspect_ratio": "9:16", "resolution": "768x1344", "file_path": str(image_path), "favorite": False,
                        "recovered_from_prompt_id": prompt_id, "original_cli_task_id": task_id}
            if meta_path.exists():
                existing = json.loads(meta_path.read_text(encoding="utf-8-sig"))
                if existing.get("recovered_from_prompt_id") != prompt_id:
                    raise ValueError("Recovered metadata would overwrite unrelated asset evidence")
            else:
                with meta_path.open("x", encoding="utf-8") as stream:
                    json.dump(metadata, stream, ensure_ascii=False, indent=2)
            results.append({"status": "success", "name": item["name"], "type": item["type"], "category": item["category"], "item_index": index,
                            "image_path": str(image_path), "image_sha256": hashlib.sha256(image_path.read_bytes()).hexdigest(),
                            "meta_path": str(meta_path), "meta_sha256": hashlib.sha256(meta_path.read_bytes()).hexdigest(), "prompt_id": prompt_id})
        backup = directory / ("verified-output-recovery-" + str(time.time_ns()))
        backup.mkdir(exist_ok=False)
        for name, data in originals.items():
            with (backup / (name + ".json.original")).open("xb") as stream:
                stream.write(data)
        recovered = {"status": "success", "total": 4, "succeeded": 4, "failed": 0, "results": results, "receipt_path": str(batch_path),
                     "recovered_from_backend_history": True, "original_cli_task_id": task_id, "backup_directory": str(backup),
                     "original_failure_sha256": previous_batch.get("original_failure_sha256", hashlib.sha256(originals["batch"]).hexdigest()), "gpu_resubmitted": False}
        jobs.write(batch_path, recovered)
        jobs.write(directory / "result.json", {"ok": True, "value": recovered, "recovered_from_verified_backend_outputs": True})
        jobs.update(directory / "status.json", status="succeeded", phase="recovered_verified_backend_outputs", finished_at=jobs.now(), recovery_receipt=str(backup))
        return {"task_id": task_id, "status": "succeeded", "verified_prompt_ids": [event["prompt_id"] for event in submitted],
                "verified_output_hashes": [item["image_sha256"] for item in results], "gpu_resubmitted": False, "backup_directory": str(backup)}
    if operation != "cancel":
        raise ValueError("Unsupported platform CLI operation")

    current = jobs.status(task_id)
    # A queued/waiting worker cooperates through this request file. Freeze/stop
    # a running batch before canceling its prompt so it cannot submit the next item.
    jobs.cancel(task_id, interrupt_backend=False)
    stop_worker = adapter.stop_worker
    until = time.monotonic() + 5
    while current.get("pid") is None and current["status"] in ("queued", "running") and time.monotonic() < until:
        time.sleep(.1)
        current = jobs.status(task_id)
    stopped = None
    if current["status"] in ("queued", "running", "needs_reconciliation"):
        stopped = stop_worker(task_id, "Platform node canceled or preempted; stop only its receipt-bound batch worker")
    events_path = directory / "events.jsonl"
    events = [json.loads(line) for line in events_path.read_text(encoding="utf-8-sig").splitlines() if line.strip()] if events_path.exists() else []
    submitted = adapter.verified_submissions(events)
    if current["status"] == "succeeded" and len(submitted) != 4:
        raise ValueError("Successful historical batch lacks four owned terminal prompts")
    ComfyClient = adapter.ComfyClient
    confirmations = []
    for event in submitted:
        host, prompt_id = str(event["host"]), str(event["prompt_id"])
        # Existing CLI guard rejects global interrupt if a foreign prompt shares
        # the queue. A request/response alone is not treated as a terminal outcome.
        confirmation = ComfyClient(host=host).cancel_prompt(prompt_id, event["client_id"], event["original_prompt"], wait_timeout=40)
        if not confirmation.get("terminal_confirmed"):
            raise ValueError("Owned backend prompt cancellation has no terminal confirmation")
        confirmations.append(confirmation)
    return {"task_id": task_id, "status": "already_completed" if current["status"] == "succeeded" else "cancelled", "worker_stop": stopped,
            "prompt_confirmations": confirmations, "backend_terminal_confirmed": True}


if __name__ == "__main__":
    try:
        value = main()
        sys.stdout.write(json.dumps(value, ensure_ascii=False) + "\n")
    except Exception as exc:
        sys.stderr.write(json.dumps({"error_type": type(exc).__name__, "message": str(exc)}, ensure_ascii=False) + "\n")
        sys.exit(1)
