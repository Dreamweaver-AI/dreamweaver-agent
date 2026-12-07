"""Real Windows/Linux acceptance runner. Requires the locally installed Paramiko.

SSH password is read only from HARNESS_TASK_SSH_PASSWORD; it is never saved or
included in a subprocess argument. The server key must already be in known_hosts.
Only a newly created child of --remote-parent is used on the remote machine.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import secrets
import select
import shlex
import socket
import socketserver
import subprocess
import tarfile
import threading
import time
import uuid
import urllib.request
from types import SimpleNamespace
from datetime import datetime, timezone

import paramiko


def announce(stage, **details):
    print(json.dumps({"stage": stage, **details}), flush=True)


def ensure_node_archive(local, version):
    if not re.fullmatch(r"v24\.\d+\.\d+", version):
        raise ValueError("Expected a pinned Node 24 version")
    manifest_path = local / "node-runtime.json"
    if manifest_path.exists():
        cached = json.loads(manifest_path.read_text(encoding="utf-8"))
        archive = local / cached["filename"]
        if cached["version"] == version and archive.exists():
            assert hashlib.sha256(archive.read_bytes()).hexdigest() == cached["sha256"], "NODE_CHECKSUM_MISMATCH"
            return cached, archive
    filename = "node-" + version + "-linux-x64.tar.xz"
    base = "https://nodejs.org/dist/" + version + "/"
    with urllib.request.urlopen(base + "SHASUMS256.txt", timeout=30) as response:
        checksums = response.read().decode()
    expected = next(line.split()[0] for line in checksums.splitlines() if line.split()[-1] == filename)
    archive = local / filename
    if not archive.exists():
        announce("download-node", version=version)
        partial = local / (filename + ".partial-" + uuid.uuid4().hex)
        with urllib.request.urlopen(base + filename, timeout=30) as response, partial.open("xb") as stream:
            while True:
                chunk = response.read(262144)
                if not chunk:
                    break
                stream.write(chunk)
        assert hashlib.sha256(partial.read_bytes()).hexdigest() == expected, "NODE_CHECKSUM_MISMATCH"
        partial.rename(archive)
    assert hashlib.sha256(archive.read_bytes()).hexdigest() == expected, "NODE_CHECKSUM_MISMATCH"
    manifest = {"version": version, "filename": filename, "sha256": expected, "source": base + filename}
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    return manifest, archive


class RemoteFiles:
    """SSH byte streams for compute containers without an SFTP subsystem."""
    def __init__(self, ssh):
        self.ssh, self.root = ssh, None

    def check(self, path):
        if not self.root or posixpath.commonpath([self.root, path]) != self.root or path == self.root:
            raise ValueError("REMOTE_FILE_SCOPE_MISMATCH")

    def command(self, code):
        _, stdout, stderr = self.ssh.exec_command("python3 -c " + shlex.quote(code), timeout=30)
        value, error = stdout.read(), stderr.read()
        if stdout.channel.recv_exit_status() != 0:
            raise OSError(error.decode()[-2000:])
        return value

    def open(self, path, mode="r"):
        self.check(path)
        if mode != "w":
            return io.BytesIO(self.command("import sys; sys.stdout.buffer.write(open(" + repr(path) + ",'rb').read())"))
        files = self
        class Writer(io.StringIO):
            def __exit__(self, error_type, error, tb):
                if error_type is None:
                    files.upload(io.BytesIO(self.getvalue().encode()), path)
                self.close()
        return Writer()

    def upload(self, source, target):
        self.check(target)
        code = "import sys,shutil; " + f"f=open({target!r},'wb'); shutil.copyfileobj(sys.stdin.buffer,f); f.close()"
        stdin, stdout, stderr = self.ssh.exec_command("python3 -c " + shlex.quote(code), timeout=120)
        while True:
            chunk = source.read(262144)
            if not chunk:
                break
            stdin.write(chunk)
        stdin.flush()
        stdin.channel.shutdown_write()
        stdout.read()
        error = stderr.read()
        if stdout.channel.recv_exit_status() != 0:
            raise OSError(error.decode()[-2000:])

    def put(self, source, target):
        with open(source, "rb") as stream:
            self.upload(stream, target)

    def get(self, source, target):
        with self.open(source) as stream:
            Path(target).write_bytes(stream.read())

    def stat(self, path):
        self.check(path)
        return SimpleNamespace(st_size=int(self.command("import os; print(os.stat(" + repr(path) + ").st_size)")))

    def remove(self, path):
        self.check(path)
        self.command("import os; os.unlink(" + repr(path) + ")")

    def close(self):
        pass


class Forwarder:
    """Close/reopen only the caller's network path, leaving SSH control alive."""
    def __init__(self, transport, target_port, listen_port=0):
        active = set()
        lock = threading.Lock()
        closed = threading.Event()

        class Handler(socketserver.BaseRequestHandler):
            def handle(self):
                channel = None
                try:
                    if closed.is_set():
                        return
                    channel = transport.open_channel("direct-tcpip", ("127.0.0.1", target_port), self.client_address)
                    if channel is None:
                        return
                    with lock:
                        if closed.is_set():
                            channel.close()
                            return
                        active.add((self.request, channel))
                    while True:
                        ready, _, _ = select.select([self.request, channel], [], [], 1)
                        if self.request in ready:
                            data = self.request.recv(65536)
                            if not data:
                                break
                            channel.sendall(data)
                        if channel in ready:
                            data = channel.recv(65536)
                            if not data:
                                break
                            self.request.sendall(data)
                except (OSError, EOFError, paramiko.SSHException):
                    pass
                finally:
                    if channel:
                        with lock:
                            active.discard((self.request, channel))
                        channel.close()

        class Server(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self.server = Server(("127.0.0.1", listen_port), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        self.active, self.lock, self.closed = active, lock, closed

    def close(self):
        self.closed.set()
        self.server.shutdown()
        with self.lock:
            for connection, channel in list(self.active):
                channel.close()
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                connection.close()
        self.server.server_close()
        self.thread.join(timeout=2)


class Caller:
    def __init__(self, command, environment, cwd, log_path, report_path):
        self.events = []
        self.report_path = report_path
        self.log = open(log_path, "w", encoding="utf-8")
        self.process = subprocess.Popen(command, cwd=cwd, env=environment, stdin=subprocess.DEVNULL,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        for line in self.process.stdout:
            self.log.write(line)
            self.log.flush()
            try:
                self.events.append(json.loads(line))
            except ValueError:
                pass

    def finish(self, timeout=60):
        code = self.process.wait(timeout=timeout)
        self.reader.join(timeout=2)
        self.log.close()
        result = json.loads(self.report_path.read_text(encoding="utf-8"))
        if code != 0 or result.get("passed") is not True:
            raise RuntimeError("Caller validation failed: " + json.dumps(result))
        return result

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=5)
        self.reader.join(timeout=2)
        if not self.log.closed:
            self.log.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--user", default="root")
    parser.add_argument("--remote-parent", default="~/sj-tmp")
    parser.add_argument("--known-hosts", required=True)
    parser.add_argument("--runtime-dir", default="package/test/v1/.runtime/dual-host")
    parser.add_argument("--node-version", default="v24.22.1")
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[4]
    local = (repo / args.runtime_dir).resolve()
    local.relative_to(repo / "package/test/v1")
    local.mkdir(parents=True, exist_ok=True)
    node_manifest, node_archive = ensure_node_archive(local, args.node_version)
    password = os.environ.get("HARNESS_TASK_SSH_PASSWORD")
    if not password:
        raise RuntimeError("Set HARNESS_TASK_SSH_PASSWORD in this process only")
    environment = dict(os.environ)
    environment.pop("HARNESS_TASK_SSH_PASSWORD", None)
    test_token = secrets.token_urlsafe(32)
    environment["HARNESS_TOKEN"] = test_token
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex[:6]
    result_dir = local / stamp
    result_dir.mkdir()
    summary = {"passed": False, "startedAt": datetime.now(timezone.utc).isoformat(), "sshHost": args.host,
               "sshPort": args.port, "nodeRuntime": node_manifest, "scenarios": {}, "faults": []}
    ssh = paramiko.SSHClient()
    ssh.load_host_keys(str((repo / args.known_hosts).resolve()))
    ssh.connect(args.host, port=args.port, username=args.user, password=password,
                allow_agent=False, look_for_keys=False, timeout=15, auth_timeout=15, banner_timeout=15)
    password = None
    sftp = RemoteFiles(ssh)
    pids, callers, log_offsets = {}, [], {}
    forward = None
    root = None

    def remote(command, timeout=30):
        _, stdout, stderr = ssh.exec_command(command, timeout=timeout)
        output, error = stdout.read().decode(), stderr.read().decode()
        status = stdout.channel.recv_exit_status()
        if status != 0:
            raise RuntimeError(f"Remote command failed ({status}): {error[-3000:]}")
        return output.strip()

    def py(code):
        return remote("python3 -c " + shlex.quote(code))

    def write_remote(file, content):
        with sftp.open(file, "w") as stream:
            stream.write(content)

    def wait(predicate, timeout=30):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            value = predicate()
            if value:
                return value
            time.sleep(0.05)
        raise TimeoutError("Acceptance barrier not reached")

    def read_remote_json(file):
        try:
            with sftp.open(file) as stream:
                return json.loads(stream.read().decode())
        except (OSError, ValueError):
            return None

    def launch(label, arguments):
        # The only remotely saved credentials are throwaway test service tokens;
        # the SSH account password never leaves this process's environment.
        try:
            log_offsets[label] = sftp.stat(root + "/" + label + ".log").st_size
        except OSError:
            log_offsets[label] = 0
        code = "import os,subprocess; " + f"env=dict(os.environ); env['HARNESS_TOKEN']={test_token!r}; "
        code += f"log=open({posixpath.join(root, label + '.log')!r},'ab',buffering=0); "
        code += f"p=subprocess.Popen({arguments!r},cwd={root!r},env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,start_new_session=True); print(p.pid)"
        pid = int(py(code))
        pids[label] = pid
        summary.setdefault("processes", []).append({"label": label, "pid": pid})
        return pid

    def stop(label, fault=False):
        pid = pids.get(label)
        if pid is None:
            return
        # Verify both PID and executable path before signaling; no broad pkill.
        code = f"import os,signal; p='/proc/{pid}/cmdline'; raw=open(p,'rb').read() if os.path.exists(p) else b''; "
        code += f"assert not raw or {root.encode()!r} in raw, 'PID_SCOPE_MISMATCH'; "
        code += f"os.kill({pid},signal.SIGKILL) if raw else None"
        py(code)
        pids.pop(label, None)
        if fault:
            summary["faults"].append({"type": "SIGKILL", "label": label, "pid": pid})

    def start_caller(name, scenario):
        report_path = result_dir / (name + ".json")
        caller = Caller(["node", str(build / "test/v1/scripts/two-host-caller.js"), "--url", api_url,
                         "--request-key", stamp + ":" + name, "--scenario", scenario,
                         "--expected-host", remote_host, "--report", str(report_path), "--timeout-ms", "120000"],
                        environment, str(repo), result_dir / (name + ".log"), report_path)
        callers.append(caller)
        wait(lambda: any(event.get("event") == "submitted" for event in caller.events))
        return caller

    try:
        announce("build")
        build = local / "build"
        subprocess.run(["node", "node_modules/typescript/bin/tsc", "--project", "package/test/v1/tsconfig.json", "--noEmit", "false", "--rootDir", "package", "--outDir", str(build)], cwd=repo, env=environment, check=True)
        archive = local / "harness-runtime.tgz"
        entries = ["core/src", "test/v1/src", "test/v1/scripts", "test/v1/fixtures/agents.js", "test/v1/fixtures/capacities.js"]
        with tarfile.open(archive, "w:gz") as bundle:
            for entry in entries:
                bundle.add(build / entry, arcname=entry)
        root = py("import os; " + f"parent=os.path.realpath(os.path.expanduser({args.remote_parent!r})); os.makedirs(parent,exist_ok=True); "
                  + f"child=os.path.join(parent,{'harness-v1-validation-' + stamp!r}); assert os.path.commonpath([parent,child])==parent and child!=parent; os.mkdir(child,0o700); print(child)")
        summary["remoteDirectory"] = root
        sftp.root = root
        remote_host = py("import socket; print(socket.gethostname())")
        summary["remoteHostname"] = remote_host
        announce("upload", remoteDirectory=root, remoteHostname=remote_host)
        sftp.put(str(archive), root + "/harness-runtime.tgz")
        sftp.put(str(node_archive), root + "/" + node_archive.name)
        remote_hash = py("import hashlib; print(hashlib.sha256(open(" + repr(root + "/" + node_archive.name) + ",'rb').read()).hexdigest())")
        assert remote_hash == node_manifest["sha256"], "REMOTE_NODE_CHECKSUM_MISMATCH"
        py("import os; " + f"[os.mkdir(os.path.join({root!r},name),0o700) for name in ['runtime','node','probe-data']]")
        remote(f"tar -xzf {shlex.quote(root + '/harness-runtime.tgz')} -C {shlex.quote(root + '/runtime')}")
        remote(f"tar -xJf {shlex.quote(root + '/' + node_archive.name)} --strip-components=1 -C {shlex.quote(root + '/node')}")
        node = root + "/node/bin/node"
        summary["remoteNodeVersion"] = remote(shlex.quote(node) + " --version")
        summary["localNodeVersion"] = subprocess.check_output(["node", "--version"], text=True, env=environment).strip()
        base = root + "/runtime/test/v1/scripts/"
        data_dir, gate = root + "/probe-data", root + "/probe-data/hold"
        # Port 0 avoids interfering with any existing service on this shared host.
        coordinator_args = [node, base + "coordinator.js", "--host", "127.0.0.1", "--port", "0", "--db", root + "/authority.sqlite", "--lease-ms", "3000"]
        launch("coordinator", coordinator_args)

        def coordinator_ready():
            try:
                with sftp.open(root + "/coordinator.log") as stream:
                    stream.seek(log_offsets["coordinator"])
                    for line in reversed(stream.read().decode().splitlines()):
                        try:
                            event = json.loads(line)
                            if event.get("event") == "coordinator-ready":
                                return event
                        except ValueError:
                            pass
            except OSError:
                pass
            return None

        ready = wait(coordinator_ready)
        remote_port = int(ready["url"].rsplit(":", 1)[1])
        forward = Forwarder(ssh.get_transport(), remote_port)
        local_port = forward.port
        api_url = f"http://127.0.0.1:{local_port}"
        worker_args = [node, base + "two-host-worker.js", "--node", "remote-linux", "--url", f"http://127.0.0.1:{remote_port}",
                       "--data-dir", data_dir, "--gate-file", gate, "--heartbeat-ms", "500"]
        launch("worker", worker_args)

        announce("normal-cross-host")
        normal = start_caller("normal", "normal")
        summary["scenarios"]["normal"] = normal.finish()

        announce("network-disconnect")
        write_remote(gate, "hold")
        partition = start_caller("network-disconnect", "effect")
        marker = wait(lambda: read_remote_json(gate + ".waiting"))
        assert marker["effectCommitted"] is True
        forward.close()
        forward = None
        wait(lambda: any(event.get("code") == "TRANSPORT_UNCERTAIN" for event in partition.events), timeout=15)
        sftp.remove(gate)
        # While the caller is unreachable, the Linux side can still store its result.
        time.sleep(0.5)
        forward = Forwarder(ssh.get_transport(), remote_port, local_port)
        summary["faults"].append({"type": "caller-path-disconnected", "actionID": marker["actionID"]})
        summary["scenarios"]["networkDisconnect"] = partition.finish()
        assert summary["scenarios"]["networkDisconnect"]["reconnectErrors"] > 0

        announce("coordinator-crash")
        stop("worker")
        restart_case = start_caller("coordinator-crash", "normal")
        # Ensure the request exists durably before terminating the authority.
        time.sleep(0.2)
        stop("coordinator", fault=True)
        wait(lambda: any(event.get("code") == "TRANSPORT_UNCERTAIN" for event in restart_case.events), timeout=15)
        coordinator_args[coordinator_args.index("--port") + 1] = str(remote_port)
        launch("coordinator", coordinator_args)
        fresh_ready = wait(coordinator_ready)
        assert int(fresh_ready["url"].rsplit(":", 1)[1]) == remote_port
        launch("worker", worker_args)
        summary["scenarios"]["coordinatorCrash"] = restart_case.finish()
        assert summary["scenarios"]["coordinatorCrash"]["reconnectErrors"] > 0

        announce("worker-crash-after-effect")
        write_remote(gate, "hold")
        worker_case = start_caller("worker-crash", "effect")
        marker = wait(lambda: read_remote_json(gate + ".waiting"))
        old_pid = pids["worker"]
        stop("worker", fault=True)
        sftp.remove(gate)
        launch("worker", worker_args)
        summary["scenarios"]["workerCrash"] = worker_case.finish()
        action = summary["scenarios"]["workerCrash"]["remoteActions"][0]
        assert action["epoch"] >= 2 and action["attempt"]["recovering"] is True
        assert summary["scenarios"]["workerCrash"]["remoteReceipt"]["pid"] == old_pid
        assert summary["scenarios"]["workerCrash"]["remote"]["pid"] != old_pid
        provider = json.loads(py("import sqlite3,json; " + f"db=sqlite3.connect('file:{data_dir}/effects.sqlite?mode=ro',uri=True); "
                                 + "print(json.dumps([{'actionID':r[0],'count':r[1]} for r in db.execute('SELECT action_id,count(*) FROM effects GROUP BY action_id')]))"))
        assert len(provider) == 2 and all(row["count"] == 1 for row in provider)
        summary["independentEffects"] = provider
        authority = json.loads(py("import sqlite3,json,collections; " + f"db=sqlite3.connect('file:{root}/authority.sqlite?mode=ro',uri=True); "
                                   + "runs=[json.loads(r[0]) for r in db.execute(\"SELECT data FROM records WHERE kind='run'\")]; "
                                   + "actions=[json.loads(r[0]) for r in db.execute(\"SELECT data FROM records WHERE kind='action'\")]; "
                                   + "parents=collections.Counter(r['parentActionID'] for r in runs if r['parentActionID']); "
                                   + "print(json.dumps({'runs':len(runs),'actions':len(actions),'remoteRunsPerAction':dict(parents),'allRunsSucceeded':all(r['result'] and r['result']['kind']=='succeeded' for r in runs),'allActionsSucceeded':all(a['outcome'] and a['outcome']['kind']=='succeeded' for a in actions)}))"))
        assert authority["runs"] == 8 and authority["actions"] == 6
        assert len(authority["remoteRunsPerAction"]) == 4 and all(count == 1 for count in authority["remoteRunsPerAction"].values())
        assert authority["allRunsSucceeded"] and authority["allActionsSucceeded"]
        summary["authorityAudit"] = authority
        summary["passed"] = True
        announce("passed", remoteDirectory=root, scenarios=list(summary["scenarios"]))
    except Exception as error:
        summary["error"] = str(error)
        announce("failed", error=str(error), remoteDirectory=root)
        raise
    finally:
        def cleanup(label, operation):
            try:
                operation()
            except Exception as error:
                summary.setdefault("cleanupErrors", []).append(label + ": " + str(error))

        for caller in callers:
            cleanup("caller", caller.close)
        if forward:
            cleanup("forwarder", forward.close)
        for label in list(pids):
            cleanup(label, lambda label=label: stop(label))
        if root:
            for name in ["coordinator.log", "worker.log", "probe-data/effects.jsonl"]:
                try:
                    sftp.get(root + "/" + name, str(result_dir / name.replace("/", "-")))
                except Exception:
                    pass
        cleanup("remote-files", sftp.close)
        cleanup("ssh", ssh.close)
        if summary.get("cleanupErrors"):
            summary["passed"] = False
        summary["completedAt"] = datetime.now(timezone.utc).isoformat()
        report = result_dir / "summary.json"
        report.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        announce("report", path=str(report))
        if summary.get("cleanupErrors") and "error" not in summary:
            raise RuntimeError("Acceptance cleanup failed; inspect cleanupErrors in " + str(report))


if __name__ == "__main__":
    main()
