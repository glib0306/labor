"""ILWMS AI engine: a local HTTP service on 127.0.0.1 (no internet use).

Run:  python server.py [--port 5051]
Only the backend calls this service; it listens on the loopback interface by default.
"""
import argparse
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from ilwms_ai import models

MAX_BODY = 5 * 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    server_version = "ILWMS-AI/1.0"

    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        sys.stderr.write("[ai-engine] %s %s\n" % (self.log_date_time_string(), fmt % args))

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"ok": True, "numpy": models.np is not None, "time": time.time()})
        if self.path == "/models":
            return self._send(200, {"models": [dict(code=k, **v) for k, v in models.MODELS.items()]})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            return self._send(413, {"error": "request too large"})
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._send(400, {"error": "invalid JSON"})
        try:
            if self.path == "/forecast/staffing":
                out = models.forecast_series("staffing_forecast", data["series"], int(data.get("horizon", 14)), clip=(0, float("inf")))
            elif self.path == "/forecast/absenteeism":
                out = models.forecast_series("absenteeism_forecast", data["series"], int(data.get("horizon", 14)), clip=(0.0, 1.0))
            elif self.path == "/anomaly/attendance":
                out = models.attendance_anomalies(data["rows"], float(data.get("threshold", 3.5)))
            elif self.path == "/optimize/schedule":
                out = models.optimize_schedule(data)
            else:
                return self._send(404, {"error": "not found"})
        except (KeyError, ValueError, TypeError) as exc:
            return self._send(422, {"error": str(exc)})
        except Exception as exc:  # keep the service alive; report the failure
            self.log_message("error: %r", exc)
            return self._send(500, {"error": "model failure"})
        self._send(200, out)


class Server(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets a second process bind a port that is already in use,
    # so requests could silently go to another program. Fail loudly instead.
    allow_reuse_address = False
    daemon_threads = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=5051)
    args = ap.parse_args()
    try:
        httpd = Server((args.host, args.port), Handler)
    except OSError as exc:
        sys.exit("Cannot listen on %s:%d (%s). Is another program using the port? Use --port." % (args.host, args.port, exc))
    print("ILWMS AI engine listening on http://%s:%d" % (args.host, args.port), flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
