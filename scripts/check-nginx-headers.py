#!/usr/bin/env python3
"""Check the shipped include with an isolated, temporary loopback Nginx."""

import argparse
import json
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler, Request


EXPECTED = {
    "Content-Security-Policy": "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
}


def check(nginx):
    include = Path(__file__).resolve().parents[1] / "deploy/nginx/security-headers.conf"
    subprocess.run([nginx, "-v"], check=True)
    with tempfile.TemporaryDirectory(prefix="alberto-nginx-check-") as directory:
        root = Path(directory)
        (root / "index.html").write_text("<!doctype html><title>Header check</title>")
        (root / "app.js").write_text("window.headerCheck = true;\n")
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        config = root / "nginx.conf"
        config.write_text(f"""
daemon off;
master_process off;
pid {json.dumps(str(root / 'nginx.pid'))};
error_log stderr warn;
events {{ worker_connections 32; }}
http {{
    access_log off;
    # Distribution defaults can be absolute paths outside the -p prefix.
    client_body_temp_path {json.dumps(str(root / 'client_body'))};
    proxy_temp_path {json.dumps(str(root / 'proxy'))};
    fastcgi_temp_path {json.dumps(str(root / 'fastcgi'))};
    uwsgi_temp_path {json.dumps(str(root / 'uwsgi'))};
    scgi_temp_path {json.dumps(str(root / 'scgi'))};
    types {{ text/html html; application/javascript js; }}
    server {{
        listen 127.0.0.1:{port};
        server_name localhost;
        root {json.dumps(str(root))};
        include {json.dumps(str(include))};
        location = /api {{
            # A child add_header resets inheritance on Nginx 1.18.
            include {json.dumps(str(include))};
            add_header Access-Control-Allow-Origin "https://example.test" always;
            if ($request_method = OPTIONS) {{ return 204; }}
            return 502;
        }}
    }}
}}
""")
        args = [nginx, "-p", str(root), "-c", str(config)]
        subprocess.run([*args, "-t"], check=True, capture_output=True, text=True)
        with (root / "stderr.log").open("w+") as log:
            process = subprocess.Popen(args, stdout=log, stderr=log)
            try:
                deadline = time.monotonic() + 5
                while True:
                    if process.poll() is not None:
                        log.seek(0)
                        raise RuntimeError(log.read())
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                            break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise TimeoutError("Temporary Nginx did not start")
                        time.sleep(0.05)
                opener = build_opener(ProxyHandler({}))
                cases = [("GET", "/", 200), ("GET", "/app.js", 200),
                         ("GET", "/missing", 404), ("GET", "/api", 502),
                         ("OPTIONS", "/api", 204)]
                for method, path, status in cases:
                    request = Request(f"http://127.0.0.1:{port}{path}", method=method)
                    try:
                        response = opener.open(request, timeout=5)
                    except HTTPError as error:
                        response = error
                    with response:
                        assert response.status == status, (path, response.status)
                        for name, value in EXPECTED.items():
                            assert response.headers.get_all(name) == [value], (path, name)
                        if path == "/api":
                            assert response.headers["Access-Control-Allow-Origin"] == "https://example.test"
                        if path == "/app.js":
                            assert response.headers.get_content_type() == "application/javascript"
                    print(f"PASS {method} {path}: {status}, security headers present")
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nginx", default=shutil.which("nginx"))
    options = parser.parse_args()
    if not options.nginx:
        parser.error("nginx is required; pass --nginx PATH or run in an isolated Nginx environment")
    check(options.nginx)
