"""Bounded T23 deployment/transport slice, not a declaration of full T23 acceptance.

Requires Node 24 and (dual only) Paramiko. Credentials travel through process
memory/stdin only. No global installation, firewall mutation, cleanup by name,
shared database, or overwrite of evidence. Run from package/; see --help.
"""
import argparse
import hashlib
import json
import logging
import os
from pathlib import Path
import queue
import re
import select
import shlex
import shutil
import socket
import socketserver
import subprocess
import sys
import tarfile
import threading
import time
import uuid
import urllib.request

PROJECT = Path(__file__).resolve().parents[2]
FIXTURES = PROJECT / "harness/test/fixtures/t23"


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(262144), b""):
            digest.update(block)
    return digest.hexdigest()


def child_environment():
    return {key: value for key, value in os.environ.items() if key.lower() != "suanjiayunpassword"}


def sources():
    paths = [PROJECT / name for name in ["package.json", "package-lock.json", "tsconfig.build.json", "core/package.json"]] + [Path(__file__).resolve()]
    matrix = PROJECT / "harness/scripts/t23-matrix.py"
    if matrix.exists():
        paths.append(matrix)
    for directory in [PROJECT / "harness/src", PROJECT / "core/src", FIXTURES]:
        paths.extend(path for path in directory.rglob("*") if path.is_file())
    paths.append(PROJECT / "harness/test/fixtures/external-effects.ts")
    return {path.relative_to(PROJECT).as_posix(): sha(path) for path in sorted(paths)}


def command(args, cwd, output, name):
    started = time.time()
    with (output / (name + ".log")).open("xb") as log:
        log.write((json.dumps({"command": list(map(str, args)), "cwd": str(cwd)}) + "\n").encode())
        result = subprocess.run(list(map(str, args)), cwd=cwd, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=90,
                                env=child_environment(),
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        log.write(result.stdout)
        log.write(("\n" + json.dumps({"exit": result.returncode, "elapsed": time.time() - started}) + "\n").encode())
    if result.returncode:
        raise RuntimeError(f"{name} exited {result.returncode}; inspect retained log")
    return result.stdout.decode("utf-8")


def prepare(output):
    node = Path(shutil.which("node")).resolve()
    npm = node.parent / "node_modules/npm/bin/npm-cli.js"
    if not npm.is_file():
        raise RuntimeError("Cannot locate npm-cli.js beside Node")
    if not command([node, "--version"], PROJECT, output, "node-version").startswith("v24."):
        raise RuntimeError("Node 24 required")
    command([node, "node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], PROJECT, output, "build")
    shutil.copyfile(PROJECT / "core/package.json", PROJECT / "dist/core/package.json")
    packed = json.loads(command([node, npm, "pack", "--json", "--ignore-scripts", "--workspaces=false",
                                 "--pack-destination", output], PROJECT, output, "pack"))
    if len(packed) != 1:
        raise RuntimeError("Expected exactly one SDK tarball")
    sdk = output / packed[0]["filename"]
    bundle = output / "bundle"
    bundle.mkdir()
    host = bundle / "host"
    host.mkdir()
    for file in ["host.mjs", "peer.mjs", "network-proxy.mjs"]:
        shutil.copyfile(FIXTURES / file, host / file)
    shutil.copytree(PROJECT / "dist", host / "runtime")
    # Reuse the existing independent SQLite effect provider; no new effect protocol.
    command([node, "node_modules/typescript/bin/tsc", "--ignoreConfig", "--module", "NodeNext", "--target", "ES2023",
             "--skipLibCheck", "--types", "node", "--outDir", host, "--noEmit", "false",
             "harness/test/fixtures/external-effects.ts"], PROJECT, output, "provider-build")
    save(host / "package.json", {"private": True, "type": "module"})
    for role in ["caller", "origin", "target"]:
        directory = bundle / role
        directory.mkdir()
        save(directory / "package.json", {"name": "t23-" + role, "private": True, "type": "module"})
        for file in [role + ".mjs", "peer.mjs"]:
            shutil.copyfile(FIXTURES / file, directory / file)
        command([node, npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--workspaces=false", sdk],
                directory, output, "install-" + role)
    inventory = {path.relative_to(bundle).as_posix(): sha(path) for path in sorted(bundle.rglob("*")) if path.is_file()}
    assert not (bundle / "caller/target.mjs").exists() and not (bundle / "origin/target.mjs").exists()
    save(output / "deployment.json", {"sdkSHA256": sha(sdk), "sources": sources(), "files": inventory,
                                      "assembly": {"caller": [], "origin": ["parent"], "target": ["child", "capacity", "policy"]}})
    with tarfile.open(output / "deployment.tar.gz", "w:gz") as archive:
        archive.add(bundle, arcname="bundle")
    return bundle


def verify_bundle(bundle):
    """Verify the actual upload, not just the unpacked local installation."""
    saved = json.loads((bundle.parent / "deployment.json").read_text(encoding="utf-8"))
    controllers = {"harness/scripts/verify-t23.py", "harness/scripts/t23-matrix.py"}
    runtime_sources = lambda values: {path: digest for path, digest in values.items() if path not in controllers}
    if runtime_sources(saved["sources"]) != runtime_sources(sources()):
        raise RuntimeError("Runtime/fixture source changed; prepare a new bundle")
    actual = {path.relative_to(bundle).as_posix(): sha(path) for path in bundle.rglob("*") if path.is_file()}
    if actual != saved["files"]:
        raise RuntimeError("Bundle changed")
    archived, seen = {}, set()
    with tarfile.open(bundle.parent / "deployment.tar.gz", "r:gz") as archive:
        for member in archive:
            name = member.name
            if (name in seen or not (member.isfile() or member.isdir())
                    or not (name == "bundle" or name.startswith("bundle/"))
                    or any(part in [".", "..", ""] for part in name.split("/")) or "\\" in name):
                raise RuntimeError("Invalid deployment archive entry")
            seen.add(name)
            if member.isfile():
                digest = hashlib.sha256()
                with archive.extractfile(member) as stream:
                    for block in iter(lambda: stream.read(262144), b""):
                        digest.update(block)
                archived[name.removeprefix("bundle/")] = digest.hexdigest()
    if archived != saved["files"]:
        raise RuntimeError("Deployment archive does not match verified bundle")
    return sha(bundle.parent / "deployment.tar.gz")


class PeerError(RuntimeError):
    def __init__(self, error):
        self.info = error
        super().__init__(json.dumps(error))


class Actor:
    def __init__(self, name, bundle, role, output, remote=None, node="node"):
        self.name, self.remote, self.info, self.number = name, remote, None, 0
        self.started = None
        self.ended = False
        self.messages, self.events = queue.Queue(), []
        directory = (bundle / role) if not remote else bundle + "/" + role
        script = "host.mjs" if role == "host" else role + ".mjs"
        self.script = str(directory) + "/" + script
        self.directory = str(directory)
        self.log = (output / (name + ".jsonl")).open("x", encoding="utf-8")
        self.errlog = (output / (name + ".stderr.log")).open("x", encoding="utf-8")
        if remote:
            host_role = "proxy" if name.startswith("proxy") else "coordinator" if name.startswith("coordinator") else name
            invocation = "cd " + shlex.quote(self.directory) + " && exec " + shlex.join([node, self.script] + ([host_role] if role == "host" else []))
            self.input, self.stdout, self.stderr = remote.exec_command(invocation, timeout=20)
            self.process = self.stdout.channel
        else:
            host_role = "proxy" if name.startswith("proxy") else "coordinator" if name.startswith("coordinator") else name
            self.process = subprocess.Popen([node, self.script] + ([host_role] if role == "host" else []), cwd=directory,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                env=child_environment(),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            self.input, self.stdout, self.stderr = self.process.stdin, self.process.stdout, self.process.stderr
        self.readers = [threading.Thread(target=self.read, args=(self.stdout, False), daemon=True),
                        threading.Thread(target=self.read, args=(self.stderr, True), daemon=True)]
        for reader in self.readers:
            reader.start()

    def read(self, stream, error):
        try:
            for line in stream:
                if isinstance(line, bytes):
                    line = line.decode("utf-8", errors="replace")
                log = self.errlog if error else self.log
                log.write(line); log.flush()
                if not error:
                    try:
                        item = json.loads(line)
                        if item.get("event") == "process-started":
                            self.started = item
                        if item.get("event") == "reply":
                            self.messages.put(item)
                        else:
                            self.events.append(item)
                    except ValueError:
                        pass
        except (OSError, ValueError):
            pass

    def call(self, op, args=None, timeout=20):
        self.number += 1
        self.input.write(json.dumps({"id": self.number, "op": op, "args": args}) + "\n")
        self.input.flush()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                reply = self.messages.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty:
                break
            if reply["id"] != self.number:
                raise RuntimeError("Unexpected control reply identity")
            self.last_reply = reply
            if not reply["ok"]:
                raise PeerError(reply["error"])
            if op == "init":
                self.info = reply["result"]
                if not self.remote and self.info["pid"] != self.process.pid:
                    raise RuntimeError("Owned PID mismatch")
            return reply["result"]
        raise TimeoutError(self.name + ": " + op)

    def close(self):
        if self.ended:
            return
        # Only the process represented by this Popen/channel, with its exact
        # script/cwd recorded at construction. Never discover processes by name.
        try:
            self.call("close", timeout=5)
        except (OSError, RuntimeError, TimeoutError):
            pass
        if self.remote:
            self.input.close()
            deadline = time.monotonic() + 4
            while not self.process.exit_status_ready() and time.monotonic() < deadline:
                time.sleep(0.05)
            owned = self.info or self.started
            if not self.process.exit_status_ready() and owned:
                code = ("import os,signal; p=" + str(owned["pid"]) + "; "
                        "assert os.readlink('/proc/%s/cwd'%p)==" + repr(self.directory) + "; "
                        "assert " + repr(self.script) + ".encode() in open('/proc/%s/cmdline'%p,'rb').read().split(b'\\0'); "
                        "os.kill(p,signal.SIGKILL)")
                _, stdout, stderr = self.remote.exec_command("python3 -c " + shlex.quote(code), timeout=5)
                if stdout.channel.recv_exit_status():
                    raise RuntimeError("Scoped remote termination failed: " + stderr.read().decode())
            deadline = time.monotonic() + 4
            while not self.process.exit_status_ready() and time.monotonic() < deadline:
                time.sleep(0.05)
            if not self.process.exit_status_ready():
                raise RuntimeError("Remote exit unconfirmed; preserve channel and inspect owned PID")
            exit_code = self.process.recv_exit_status()
            self.process.close()
        else:
            try:
                self.process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                self.process.kill(); self.process.wait(timeout=4)
            exit_code = self.process.returncode
        for reader in self.readers:
            reader.join(timeout=2)
        self.log.write(json.dumps({"event": "owned-process-closed", "identity": self.info,
                                  "exit": exit_code}) + "\n")
        self.log.close(); self.errlog.close()
        self.ended = True

    def kill(self):
        if self.ended:
            return
        owned = self.info or self.started
        assert owned and owned["pid"] > 0, "No verified owned process identity"
        self.log.write(json.dumps({"event": "force-kill", "pid": owned["pid"], "script": self.script, "cwd": self.directory}) + "\n")
        self.log.flush()
        if self.remote:
            code = ("import os,signal; p=" + str(owned["pid"]) + "; "
                    "assert os.readlink('/proc/%s/cwd'%p)==" + repr(self.directory) + "; "
                    "assert " + repr(self.script) + ".encode() in open('/proc/%s/cmdline'%p,'rb').read().split(b'\\0'); os.kill(p,signal.SIGKILL)")
            remote_command(self.remote, code)
            deadline = time.monotonic() + 5
            while not self.process.exit_status_ready() and time.monotonic() < deadline:
                time.sleep(0.02)
            assert self.process.exit_status_ready(), "Owned remote process exit unconfirmed"
            code = self.process.recv_exit_status()
            self.process.close()
        else:
            assert self.process.pid == owned["pid"]
            self.process.kill(); code = self.process.wait(timeout=5)
        for reader in self.readers:
            reader.join(timeout=2)
        self.log.write(json.dumps({"event": "confirmed-dead", "pid": owned["pid"], "exit": code}) + "\n")
        self.log.close(); self.errlog.close(); self.ended = True


class Forwarder:
    """Separate SSH business transport; fault injection is in the HTTP path."""
    def __init__(self, transport, port, record=lambda value: None):
        import paramiko
        self.active, self.lock = set(), threading.Lock()
        owner = self

        class Handler(socketserver.BaseRequestHandler):
            def handle(self):
                channel = None
                try:
                    channel = transport.open_channel("direct-tcpip", ("127.0.0.1", port), self.client_address, timeout=5)
                    record({"event": "business-channel-opened", "targetPort": port, "at": time.time()})
                    with owner.lock:
                        owner.active.add((self.request, channel))
                    while True:
                        ready, _, _ = select.select([self.request, channel], [], [], 1)
                        for source in ready:
                            data = source.recv(65536)
                            if not data:
                                return
                            (channel if source is self.request else self.request).sendall(data)
                except (OSError, EOFError, paramiko.SSHException) as error:
                    record({"event": "business-channel-failed", "targetPort": port, "at": time.time(),
                            "errorType": type(error).__name__, "message": str(error)})
                finally:
                    with owner.lock:
                        owner.active.discard((self.request, channel))
                    if channel:
                        channel.close()

        class Server(socketserver.ThreadingTCPServer):
            daemon_threads = True

        self.server = Server(("127.0.0.1", 0), Handler)
        self.endpoint = "http://127.0.0.1:" + str(self.server.server_address[1])
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        with self.lock:
            for connection, channel in list(self.active):
                connection.close(); channel.close()
        self.server.server_close(); self.thread.join(timeout=2)


def connect(args, output):
    import paramiko
    logging.getLogger("paramiko").setLevel(logging.CRITICAL)
    ssh = paramiko.SSHClient()
    ssh.load_host_keys(str(Path.home() / ".ssh/known_hosts"))
    started = time.time()
    try:
        password = os.environ.get("SuanJiaYunPassword")
        ssh.connect(args.ssh_host, port=args.ssh_port, username="root", password=password,
                    timeout=12, banner_timeout=12, auth_timeout=12, allow_agent=not bool(password), look_for_keys=not bool(password))
        save(output / "ssh.json", {"host": args.ssh_host, "port": args.ssh_port, "authenticated": True,
                                  "hostKeySHA256": hashlib.sha256(ssh.get_transport().get_remote_server_key().asbytes()).hexdigest()})
        return ssh
    except Exception as error:
        save(output / "ssh.json", {"host": args.ssh_host, "port": args.ssh_port, "authenticated": False,
                                  "errorType": type(error).__name__, "error": str(error), "elapsed": time.time() - started})
        ssh.close()
        raise


def remote_command(ssh, code):
    _, stdout, stderr = ssh.exec_command("python3 -c " + shlex.quote(code), timeout=30)
    result, error = stdout.read(), stderr.read()
    if stdout.channel.recv_exit_status():
        raise RuntimeError(error.decode()[-2000:])
    return result.decode()


def collect_databases(ssh, directory, output):
    """Offline audit backups, never another authority or a recovery input.

    The fresh test domain's cursor signing material is zeroed only in the audit
    copy. Original databases remain untouched in the dedicated remote directory.
    """
    assert re.fullmatch(r"/root/sj-tmp/t23-\d{8}-\d{6}-[0-9a-f]{8}(?:/[a-z-]+)?", directory)
    export_name = "audit-" + uuid.uuid4().hex
    code = f"""import os,sqlite3,json,hashlib,tarfile
p={directory!r}
e=p+'/'+{export_name!r}
os.mkdir(e)
records=[]
for name in ['coordinator.sqlite','provider.sqlite']:
 source=p+'/'+name
 target=e+'/'+name
 assert os.path.isfile(source)
 open(target,'xb').close()
 original=sqlite3.connect('file:'+source+'?mode=ro',uri=True)
 copied=sqlite3.connect(target)
 original.backup(copied)
 if name=='coordinator.sqlite': copied.execute('UPDATE domain SET cursor_secret=?',('0'*64,));copied.commit()
 original.close();copied.close()
 records.append({{'name':name,'originalSHA256':hashlib.sha256(open(source,'rb').read()).hexdigest(),'auditSHA256':hashlib.sha256(open(target,'rb').read()).hexdigest()}})
manifest={{'sourceDirectory':p,'purpose':'offline audit only; never start or restore this copy','redactions':['domain.cursor_secret'],'files':records}}
open(e+'/manifest.json','x').write(json.dumps(manifest))
with tarfile.open(e+'/databases.tar.gz','x:gz') as archive:
 for name in ['coordinator.sqlite','provider.sqlite','manifest.json']: archive.add(e+'/'+name,arcname=name)
print(json.dumps({{'archive':e+'/databases.tar.gz',**manifest}}))
"""
    result = json.loads(remote_command(ssh, code))
    _, stdout, stderr = ssh.exec_command("python3 -c " + shlex.quote("import sys; sys.stdout.buffer.write(open(" + repr(result["archive"]) + ",'rb').read())"), timeout=30)
    target = output / "databases.tar.gz"
    with target.open("xb") as stream:
        shutil.copyfileobj(stdout, stream)
    assert stdout.channel.recv_exit_status() == 0, stderr.read().decode()
    save(output / "database-export.json", {**result, "archiveSHA256": sha(target)})
    return result


def deploy(ssh, bundle, args, output):
    expected = verify_bundle(bundle)
    # mkdir without exist_ok: every deployment is a new child of ~/sj-tmp/.
    name = "t23-" + time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:8]
    code = "import os; p=os.path.expanduser('~/sj-tmp/" + name + "'); os.makedirs(p); print(p)"
    directory = remote_command(ssh, code).strip()
    save(output / "remote-deployment.json", {"directory": directory, "stage": "created"})
    archive = bundle.parent / "deployment.tar.gz"
    target = directory + "/deployment.tar.gz"
    stdin, stdout, stderr = ssh.exec_command("python3 -c " + shlex.quote("import sys,shutil; shutil.copyfileobj(sys.stdin.buffer,open(" + repr(target) + ",'xb'))"), timeout=30)
    with archive.open("rb") as stream:
        shutil.copyfileobj(stream, stdin)
    stdin.flush(); stdin.channel.shutdown_write()
    if stdout.channel.recv_exit_status():
        raise RuntimeError(stderr.read().decode())
    # Only our locally generated, checksum-verified archive, no external paths.
    code = ("import hashlib,tarfile,os,json,shutil,glob,subprocess; p=" + repr(directory) + "; "
            "a=p+'/deployment.tar.gz'; assert hashlib.sha256(open(a,'rb').read()).hexdigest()==" + repr(expected) + "; "
            "t=tarfile.open(a); assert all((m.isfile() or m.isdir()) and (m.name=='bundle' or m.name.startswith('bundle/')) and '..' not in m.name.split('/') for m in t.getmembers()); t.extractall(p); "
            "c=[shutil.which('node')]+glob.glob(os.path.expanduser('~/.nvm/versions/node/v24*/bin/node'))+glob.glob(os.path.expanduser('~/sj-tmp/*/node*/bin/node')); "
            "n=next((n for n in c if n and subprocess.check_output([n,'--version'],timeout=5).decode().startswith('v24.')),None); "
            "print(json.dumps({'directory':p,'node':n}))")
    result = json.loads(remote_command(ssh, code))
    if not result["node"]:
        version = "v24.17.0"
        filename = "node-" + version + "-linux-x64.tar.xz"
        base = "https://nodejs.org/dist/" + version + "/"
        with urllib.request.urlopen(base + "SHASUMS256.txt", timeout=20) as response:
            checksums = response.read().decode()
        expected_node = next(line.split()[0] for line in checksums.splitlines() if line.split()[-1] == filename)
        node_archive = output / filename
        with urllib.request.urlopen(base + filename, timeout=20) as response, node_archive.open("xb") as stream:
            deadline = time.monotonic() + 90
            while True:
                block = response.read(262144)
                if not block:
                    break
                assert time.monotonic() < deadline, "Node download deadline"
                stream.write(block)
        assert sha(node_archive) == expected_node, "Node archive checksum mismatch"
        runtime = {"version": version, "archiveSHA256": expected_node, "source": base + filename}
        save(output / "runtime.json", runtime)
        node_target = directory + "/" + filename
        stdin, stdout, stderr = ssh.exec_command("python3 -c " + shlex.quote("import sys,shutil; shutil.copyfileobj(sys.stdin.buffer,open(" + repr(node_target) + ",'xb'))"), timeout=30)
        with node_archive.open("rb") as stream:
            shutil.copyfileobj(stream, stdin)
        stdin.flush(); stdin.channel.shutdown_write()
        assert stdout.channel.recv_exit_status() == 0, stderr.read().decode()
        code = ("import tarfile,hashlib,os; p=" + repr(directory) + "; a=" + repr(node_target) + "; "
                "assert hashlib.sha256(open(a,'rb').read()).hexdigest()==" + repr(expected_node) + "; "
                "t=tarfile.open(a); assert all(not m.name.startswith('/') and '..' not in m.name.split('/') and not (m.issym() or m.islnk()) or ((m.issym() or m.islnk()) and not m.linkname.startswith('/') and '..' not in os.path.normpath(os.path.join(os.path.dirname(m.name),m.linkname)).split('/')) for m in t.getmembers()); t.extractall(p)")
        remote_command(ssh, code)
        result["node"] = directory + "/node-" + version + "-linux-x64/bin/node"
        result["runtime"] = runtime
    save(output / "remote-deployment.json", {**result, "archiveSHA256": expected})
    return result


def transport_slice(bundle, output, args, ssh=None, business=None, deployment=None):
    actors, tunnels, processes = [], [], {}
    tokens = {name: uuid.uuid4().hex for name in ["client", "origin", "target", "admin"]}
    remote_bundle = deployment["directory"] + "/bundle" if deployment else bundle
    remote_node = deployment["node"] if deployment else shutil.which("node")
    data = deployment.get("data", deployment["directory"]) if deployment else str(output)

    def start(name, role, config, remote=False):
        actor = Actor(name, remote_bundle if remote else bundle, role, output,
                      ssh if remote else None, remote_node if remote else shutil.which("node"))
        actors.append(actor)
        processes[name] = actor.call("init", config)
        save(output / "processes.json", processes)
        return actor

    def forwarded(endpoint):
        if not ssh:
            return endpoint
        from urllib.parse import urlparse
        def record(value):
            with (output / "tunnel.jsonl").open("a", encoding="utf-8") as log:
                log.write(json.dumps(value) + "\n")
        tunnel = Forwarder(business.get_transport(), urlparse(endpoint).port, record)
        tunnels.append(tunnel)
        return tunnel.endpoint

    try:
        provider = start("provider", "host", {"directory": data}, bool(ssh))
        coordinator = start("coordinator", "host", {"directory": data, **tokens}, bool(ssh))
        service = forwarded(processes["coordinator"]["endpoint"])
        caller_proxy = start("proxy", "host", {"target": service})
        # Target has a separate fault path; control traffic never uses these proxies.
        target_proxy = Actor("proxy-target", remote_bundle, "host", output, ssh, remote_node)
        # host.mjs selects a named role; proxy-target uses the same proxy role.
        actors.append(target_proxy)
        processes["proxy-target"] = target_proxy.call("init", {"target": processes["coordinator"]["endpoint"]})
        provider_endpoint = processes["provider"]["endpoint"]
        effect_proxy = None
        if args.scenario != "transport":
            effect_proxy = start("proxy-effect", "host", {"target": provider_endpoint}, bool(ssh))
            provider_endpoint = processes["proxy-effect"]["endpoint"]
        target = start("target", "target", {"endpoint": processes["proxy-target"]["endpoint"],
                       "provider": provider_endpoint, "token": tokens["target"]}, bool(ssh))
        origin_proxy = None
        origin_endpoint = service
        if args.scenario == "transport":
            origin_proxy = start("proxy-origin", "host", {"target": service})
            origin_endpoint = processes["proxy-origin"]["endpoint"]
        origin = start("origin", "origin", {"endpoint": origin_endpoint, "token": tokens["origin"]})
        caller = start("caller", "caller", {"endpoint": processes["proxy"]["endpoint"], "token": tokens["client"]})
        if args.scenario != "transport":
            import runpy
            admin = start("admin", "caller", {"endpoint": service, "token": tokens["admin"]})
            context = {"start": start, "actors": actors, "processes": processes, "tokens": tokens,
                       "target": target, "origin": origin, "caller": caller, "admin": admin,
                       "coordinator": coordinator, "provider": provider, "target_proxy": target_proxy,
                       "effect_proxy": effect_proxy, "provider_endpoint": provider_endpoint,
                       "output": output, "remote": bool(ssh), "data": data, "save": save}
            result = runpy.run_path(str(PROJECT / "harness/scripts/t23-matrix.py"))["run"](args.scenario, context)
            save(output / "processes.json", processes)
            return {"passed": True, "dualHost": bool(ssh), "fullT23Acceptance": False,
                    "covered": result, "scenario": args.scenario}
        caller_proxy.call("arm", {"method": "client.submit", "mode": "drop-response", "hits": 1})
        origin_proxy.call("arm", {"method": "report", "mode": "duplicate-drop-response", "hits": 1})
        target_proxy.call("arm", {"method": "reportAction", "mode": "duplicate-drop-response", "hits": 1})
        request = {"requestKey": "t23-transport-original", "agent": {"id": "t23.parent", "version": "1"},
                   "input": "cross-host", "config": {"fixed": "parent-1"},
                   "limits": {"maxActions": 2, "maxDepth": 1, "maxFrames": 2}}
        save(output / "request.json", request)
        try:
            caller.call("submit", request)
            raise AssertionError("The submitted response was not lost")
        except PeerError as error:
            assert error.info["code"] == "TRANSPORT_UNCERTAIN" and error.info["disposition"] == "uncertain", error.info
        command_view = caller.call("getCommand", {"requestKey": request["requestKey"]})
        assert command_view["status"] == "applied", command_view
        receipt = caller.call("submit", request)
        assert receipt == command_view["result"]
        deadline = time.monotonic() + 15
        run = None
        while time.monotonic() < deadline:
            run = caller.call("getRun", {"runID": receipt["runID"]})
            if run["outcome"] or run["blocked"]:
                break
            time.sleep(0.05)
        assert run["outcome"] == {"kind": "succeeded", "value": "cross-host"}, run
        root_actions = caller.call("listActions", {"runID": run["id"]})["items"]
        assert len(root_actions) == 1
        remote_action = root_actions[0]
        child = caller.call("getRun", {"runID": remote_action["remoteRunID"]})
        effect = caller.call("listActions", {"runID": child["id"]})["items"][0]
        assert child["parentActionID"] == remote_action["id"] and child["config"] == {"child": "fixed-1"}
        assert child["agent"] == {"id": "t23.child", "version": "1"}
        assert effect["request"]["target"] == {"id": "t23.effect", "version": "1"}
        assert effect["request"]["config"] == {"fixed": "capacity-1"}
        assert effect["request"]["policies"] == [{"ref": {"id": "t23.target-policy", "version": "1"}, "config": {"fixed": "policy-1"}}]
        records = provider.call("records")
        assert len(records["requests"]) == 1 and len(records["effects"]) == 1, records
        assert records["effects"][0]["key"] == effect["id"]
        state = coordinator.call("snapshot")
        assert len(state["runs"]) == 2 and len(state["remote_run_links"]) == 1
        assert len(state["business_attempts"]) == 1 and len(state["action_observations"]) == 2
        assert len(state["facts"]) == 2 and len(state["frame_facts"]) == 2 and len(state["frames"]) == 4
        traffic = caller_proxy.call("records")
        dropped = [item for item in traffic if item["event"] == "response.dropped"]
        assert len(dropped) == 1 and dropped[0]["returned"]["result"] == receipt
        target_traffic = target_proxy.call("records")
        duplicates = [item for item in target_traffic if item["event"] == "request.duplicated"]
        assert len(duplicates) == 1 and duplicates[0]["returned"] == duplicates[0]["repeated"]
        assert any(item["event"] == "response.dropped" and item.get("attemptID") == effect["latestAttempt"]["id"] for item in target_traffic)
        # A new HTTP retry must find the same source, not create another observation.
        retry_deadline = time.monotonic() + 6
        while not any(item["event"] == "response.forwarded" and item.get("attemptID") == effect["latestAttempt"]["id"] for item in target_traffic):
            assert time.monotonic() < retry_deadline, "Original report was not retransmitted"
            time.sleep(0.05)
            target_traffic = target_proxy.call("records")
        forged = coordinator.call("forge", {"binding": processes["caller"]["binding"], "source": duplicates[0]})
        assert [item["body"]["error"]["code"] for item in forged] == ["INVALID_ARGUMENT", "FORBIDDEN"], forged
        assert len(coordinator.call("snapshot")["action_observations"]) == 2
        origin_traffic = origin_proxy.call("records")
        origin_drop = next(item for item in origin_traffic if item["event"] == "response.dropped")
        assert origin_drop["nodeID"] == "t23-origin" and origin_drop["jobID"] and origin_drop["assignmentID"]
        origin_retries = [item for item in origin_traffic if item["event"] == "response.forwarded"
                          and item.get("assignmentID") == origin_drop["assignmentID"]]
        assert origin_retries and origin_drop["returned"]["ok"]
        original_job = next(row for row in state["validation_jobs"] if row["id"] == origin_drop["jobID"])
        original_round = next(row for row in state["prepare_rounds"] if row["id"] == origin_drop["roundID"])
        assert original_job["state"] == "accepted" and original_job["assignment_id"] == origin_drop["assignmentID"]
        assert original_job["node_incarnation"] == origin_drop["incarnation"]
        for item in origin_retries:
            returned = item["returned"]
            if returned["ok"]:
                assert returned["result"] == origin_drop["returned"]["result"]
            else:
                # A pure validation round already consumed by submit is closed.
                # Preserve its real rejection; do not treat it as an activation
                # error, revive the assignment, or manufacture a success reply.
                assert original_round["state"] != "pending"
                assert returned["error"]["code"] == "EXECUTION_FENCED"
                assert returned["error"]["message"] == "Preparation round is no longer applicable"
        save(output / "evidence.json", {"request": request, "receipt": receipt, "run": run,
             "remoteAction": remote_action, "child": child, "effectAction": effect,
             "provider": records, "state": state, "submitResponseLoss": dropped, "reportDuplicate": duplicates,
             "reportTraffic": target_traffic, "crossHostReportTraffic": origin_traffic, "forgedInternalResult": forged})
        if ssh:
            assert processes["target"]["platform"] == "linux" and processes["origin"]["platform"] == "win32"
            assert processes["target"]["hostname"] != processes["origin"]["hostname"]
        return {"passed": True, "dualHost": bool(ssh), "fullT23Acceptance": False,
                "covered": ["normal-isolation", "committed-submit-response-loss", "report-duplicate-response-loss-retry", "client-forgery-rejected"],
                "effectRequests": 1, "actualEffects": 1}
    finally:
        errors = []
        for actor in reversed(actors):
            try:
                actor.close()
            except Exception as error:
                errors.append({"actor": actor.name, "error": str(error)})
        for tunnel in tunnels:
            tunnel.close()
        save(output / "cleanup.json", {"errors": errors, "ownedProcesses": list(processes), "tunnelsClosed": len(tunnels)})
        if errors:
            raise RuntimeError("Scoped cleanup failed; inspect cleanup.json")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--group", required=True, choices=["prepare", "smoke", "dual", "types", "collect"])
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--bundle", type=Path, help="Reuse a checksum/source-verified prepare or smoke bundle")
    parser.add_argument("--from-run", type=Path, help="Collect offline audit databases from a completed T23 run")
    parser.add_argument("--scenario", choices=["transport", "policy", "partition-valid", "partition-expired", "restart", "cancel-before-claim", "cancel-late", "all", "restart-checks"], default="transport")
    parser.add_argument("--ssh-host", default="xn-a.suanjiayun.com")
    parser.add_argument("--ssh-port", type=int, default=50470)
    args = parser.parse_args()
    if not 1 <= args.ssh_port <= 65535 or not args.ssh_host or any(char.isspace() for char in args.ssh_host):
        parser.error("Invalid SSH endpoint")
    if args.bundle and args.group in ["prepare", "types"]:
        parser.error("--bundle only applies to smoke/dual")
    if args.group in ["prepare", "types"] and args.scenario != "transport":
        parser.error("--scenario requires smoke or dual")
    if args.scenario in ["all", "restart-checks"] and args.group != "dual":
        parser.error("The full matrix requires --group dual")
    if (args.group == "collect") != bool(args.from_run) or (args.group == "collect" and (args.bundle or args.scenario != "transport")):
        parser.error("collect requires only --from-run and a new --output")
    output = args.output.resolve()
    artifacts = (PROJECT / ".artifacts").resolve()
    if output == artifacts or artifacts not in output.parents:
        parser.error("--output must be a new child of package/.artifacts")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.mkdir()  # Atomic reservation, never overwrite previous evidence.
    ssh = business = None
    summary = {"passed": False, "fullT23Acceptance": False, "group": args.group}
    try:
        baseline = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=PROJECT, text=True).strip()
        save(output / "baseline.json", {"head": baseline, "sourceSHA256": sources(), "startedAt": time.time(),
             "command": [sys.executable, *sys.argv],
             "status": subprocess.check_output(["git", "status", "--short", "--", "."], cwd=PROJECT, text=True)})
        if args.group == "types":
            command([shutil.which("node"), "node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], PROJECT, output, "build")
            shutil.copyfile(PROJECT / "core/package.json", PROJECT / "dist/core/package.json")
            for name, config in [("source", "tsconfig.json"), ("consumer", "harness/test/consumer/tsconfig.json")]:
                command([shutil.which("node"), "node_modules/typescript/bin/tsc", "-p", config], PROJECT, output, "types-" + name)
            summary["passed"] = True
            return
        if args.group == "collect":
            source = args.from_run.resolve()
            assert artifacts in source.parents and source.is_dir(), "Expected a T23 .artifacts run"
            saved = json.loads((source / "remote-deployment.json").read_text())
            ssh = connect(args, output)
            names = [name for name in ["transport", "cancel-before-claim", "cancel-late", "partition-valid", "partition-expired", "restart", "policy"] if (source / name / "cleanup.json").is_file()]
            if (source / "cleanup.json").is_file():
                names = [""]
            assert names, "No completed scenarios to collect"
            for name in names:
                cleanup = json.loads((source / name / "cleanup.json").read_text())
                assert cleanup["errors"] == [], "Owned-process cleanup was not confirmed"
                destination = output / (name or "single")
                destination.mkdir()
                collect_databases(ssh, saved["directory"] + ("/" + name if name else ""), destination)
            summary.update({"passed": True, "collected": names, "sourceRun": str(source)})
            return
        if args.bundle:
            bundle = args.bundle.resolve()
            verify_bundle(bundle)
        else:
            bundle = prepare(output)
        if args.group == "prepare":
            summary["passed"] = True
            return
        if args.group == "dual":
            ssh = connect(args, output)
            deployment = deploy(ssh, bundle, args, output)
            # Separate SSH transport for business forwarding, separate from controls.
            (output / "business").mkdir()
            business = connect(args, output / "business")
            if args.scenario in ["all", "restart-checks"]:
                full = args.scenario == "all"
                outcomes = []
                selected = ["transport", "cancel-before-claim", "cancel-late", "partition-valid", "partition-expired", "restart", "policy"] if full else ["restart", "partition-expired"]
                for scenario in selected:
                    args.scenario = scenario
                    case = output / scenario
                    case.mkdir()
                    data = deployment["directory"] + "/" + scenario
                    remote_command(ssh, "import os; os.mkdir(" + repr(data) + ")")
                    print(json.dumps({"scenario": scenario, "event": "started"}), flush=True)
                    result = transport_slice(bundle, case, args, ssh, business, {**deployment, "data": data})
                    save(case / "summary.json", result)
                    outcomes.append(result)
                    print(json.dumps({"scenario": scenario, "event": "passed"}), flush=True)
                summary.update({"passed": True, "dualHost": True, "fullT23Acceptance": full, "scenarios": outcomes})
            else:
                summary.update(transport_slice(bundle, output, args, ssh, business, deployment))
        else:
            summary.update(transport_slice(bundle, output, args))
    except Exception as error:
        summary.update({"errorType": type(error).__name__, "error": str(error)})
        raise
    finally:
        if business:
            business.close()
        if ssh:
            ssh.close()
        save(output / "summary.json", summary)
        print(json.dumps({**summary, "evidence": str(output)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
