#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local Consul multi-cluster management server.

Only binds to 127.0.0.1. Proxies requests to configured Consul agents so the
browser never talks to Consul directly (avoids CORS and keeps tokens local).
"""
import datetime
import json
import os
import re
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("CONSUL_UI_DATA_DIR", ROOT)
CONFIG_FILE = os.path.join(DATA_DIR, "consul_clusters.json")
BACKUP_DIR = os.path.join(DATA_DIR, "backups")
LOG_FILE = os.path.join(DATA_DIR, "ops.log")
PORT = int(os.environ.get("CONSUL_UI_PORT", "8765"))
HOST = os.environ.get("CONSUL_UI_HOST", "127.0.0.1")
DEFAULT_URL = os.environ.get("CONSUL_UI_DEFAULT_URL", "http://127.0.0.1:8500")
LOCK = threading.Lock()

DEFAULT_CLUSTERS = [
    {
        "id": "default",
        "name": "默认 Consul",
        "url": DEFAULT_URL,
        "token": "",
    }
]


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def stamp():
    return datetime.datetime.now().strftime("%Y%m%d_%H%M%S")


def ensure_data_layout():
    """Create data dirs and clean up an empty directory left by bad file mounts."""
    os.makedirs(DATA_DIR, exist_ok=True)
    os.makedirs(BACKUP_DIR, exist_ok=True)
    if os.path.isdir(CONFIG_FILE):
        if not os.listdir(CONFIG_FILE):
            os.rmdir(CONFIG_FILE)
        else:
            raise RuntimeError(
                "配置路径是目录且非空: %s。请改用目录挂载 ./data:/app/data 并清理该目录。" % CONFIG_FILE
            )


def load_clusters():
    ensure_data_layout()
    if not os.path.exists(CONFIG_FILE):
        save_clusters(DEFAULT_CLUSTERS)
        return list(DEFAULT_CLUSTERS)
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data.get("clusters", [])
    except Exception:
        return list(DEFAULT_CLUSTERS)


def save_clusters(clusters):
    ensure_data_layout()
    with open(CONFIG_FILE, "w", encoding="utf-8") as f:
        json.dump({"clusters": clusters}, f, ensure_ascii=False, indent=2)


def get_cluster(cid):
    for c in load_clusters():
        if c["id"] == cid:
            return c
    raise ApiError(404, "未找到该 Consul 集群: %s" % cid)


def log_op(action, cluster, detail, result="ok"):
    entry = {
        "time": now(),
        "action": action,
        "cluster": cluster,
        "detail": detail,
        "result": result,
    }
    with LOCK:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def read_logs(limit=80):
    if not os.path.exists(LOG_FILE):
        return []
    with open(LOG_FILE, "r", encoding="utf-8") as f:
        lines = [ln for ln in f if ln.strip()]
    out = []
    for ln in lines[-limit:]:
        try:
            out.append(json.loads(ln))
        except Exception:
            pass
    return list(reversed(out))


class ApiError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def consul_req(cluster, method, path, body=None, timeout=45):
    url = cluster["url"].rstrip("/") + path
    headers = {"Accept": "application/json"}
    if cluster.get("token"):
        headers["X-Consul-Token"] = cluster["token"]
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        msg = e.read().decode("utf-8", errors="replace")
        raise ApiError(502, "Consul HTTP %s: %s" % (e.code, msg[:400]))
    except urllib.error.URLError as e:
        raise ApiError(502, "无法连接 Consul (%s): %s" % (url, e.reason))
    except json.JSONDecodeError:
        raise ApiError(502, "Consul 返回非 JSON 内容: %s" % url)
    except Exception as e:
        raise ApiError(502, "Consul 请求失败: %s" % e)


def normalize_url(url):
    url = (url or "").strip().rstrip("/")
    if not re.match(r"^https?://[^/]+(:\d+)?$", url):
        raise ApiError(400, "Consul 地址格式应为 http://host:port 或 https://host:port")
    return url


def make_backup(cluster, services, checks, reason="auto"):
    os.makedirs(BACKUP_DIR, exist_ok=True)
    name = "%s_%s_%s.json" % (re.sub(r"[^\w.-]", "_", cluster["id"]), stamp(), reason)
    path = os.path.join(BACKUP_DIR, name)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "created_at": now(),
                "cluster": cluster,
                "reason": reason,
                "services": services,
                "checks": checks,
            },
            f,
            ensure_ascii=False,
            indent=2,
        )
    return name


def service_to_payload(s, meta=None):
    """Convert /v1/agent/services entry into /v1/agent/service/register payload.

    Deliberately omits checks: re-registering without checks keeps existing
    agent checks (verified on Consul 1.11.1), which is essential when old
    checks have empty Definition and cannot be reconstructed.
    """
    payload = {
        "ID": s["ID"],
        "Name": s["Service"],
        "Tags": s.get("Tags") or [],
        "Address": s.get("Address", ""),
        "Port": s.get("Port", 0),
        "Meta": meta if meta is not None else dict(s.get("Meta") or {}),
        "Weights": s.get("Weights"),
        "EnableTagOverride": s.get("EnableTagOverride", False),
    }
    if s.get("TaggedAddresses"):
        payload["TaggedAddresses"] = s["TaggedAddresses"]
    return {k: v for k, v in payload.items() if v is not None}


def handle_api(method, parsed, body):
    path = parsed.path

    # ---- cluster configuration ----
    if path == "/api/state" and method == "GET":
        return {"clusters": load_clusters(), "time": now()}

    if path == "/api/clusters" and method == "POST":
        cid = (body.get("id") or "").strip() or ("c_" + stamp())
        name = (body.get("name") or "").strip() or cid
        url = normalize_url(body.get("url"))
        clusters = load_clusters()
        item = {"id": cid, "name": name, "url": url, "token": (body.get("token") or "").strip()}
        replaced = False
        for i, c in enumerate(clusters):
            if c["id"] == cid:
                clusters[i] = item
                replaced = True
                break
        if not replaced:
            clusters.append(item)
        save_clusters(clusters)
        log_op("cluster_save", cid, "%s -> %s" % (name, url))
        return {"clusters": clusters, "saved": item}

    m = re.match(r"^/api/clusters/([^/]+)$", path)
    if m and method == "DELETE":
        cid = urllib.parse.unquote(m.group(1))
        clusters = [c for c in load_clusters() if c["id"] != cid]
        save_clusters(clusters)
        log_op("cluster_delete", cid, "removed cluster config")
        return {"clusters": clusters}

    # ---- read services / checks ----
    if path == "/api/services" and method == "GET":
        qs = urllib.parse.parse_qs(parsed.query)
        cluster = get_cluster(qs.get("cluster", [""])[0])
        services = consul_req(cluster, "GET", "/v1/agent/services")
        checks = consul_req(cluster, "GET", "/v1/agent/checks")
        by_sid = {}
        for c in checks.values():
            sid = c.get("ServiceID")
            if sid:
                by_sid.setdefault(sid, []).append(c)
        rows = []
        for sid, s in services.items():
            cs = by_sid.get(sid, [])
            statuses = [c.get("Status") for c in cs]
            if not statuses:
                status = "none"
            elif "critical" in statuses:
                status = "critical"
            elif "warning" in statuses:
                status = "warning"
            else:
                status = "passing"
            row = dict(s)
            row["check_status"] = status
            row["check_output"] = cs[0].get("Output", "") if cs else ""
            rows.append(row)
        rows.sort(key=lambda r: r["ID"])
        stats = {
            "total": len(rows),
            "passing": sum(1 for r in rows if r["check_status"] == "passing"),
            "critical": sum(1 for r in rows if r["check_status"] == "critical"),
            "warning": sum(1 for r in rows if r["check_status"] == "warning"),
            "none": sum(1 for r in rows if r["check_status"] == "none"),
            "checks": len(checks),
        }
        return {"cluster": cluster, "services": rows, "checks": checks, "stats": stats}

    if path == "/api/health" and method == "GET":
        qs = urllib.parse.parse_qs(parsed.query)
        cluster = get_cluster(qs.get("cluster", [""])[0])
        info = consul_req(cluster, "GET", "/v1/agent/self", timeout=6)
        return {
            "ok": True,
            "node": info.get("Config", {}).get("NodeName", ""),
            "version": info.get("Config", {}).get("Version", ""),
            "datacenter": info.get("Config", {}).get("Datacenter", ""),
        }

    # ---- register a new service ----
    if path == "/api/services/register" and method == "POST":
        cluster = get_cluster(body.get("cluster"))
        svc = body.get("service")
        if not isinstance(svc, dict):
            raise ApiError(400, "service 必须是 JSON 对象")
        # accept lowercase keys from curl-style payload
        alias = {
            "id": "ID", "name": "Name", "address": "Address", "port": "Port",
            "tags": "Tags", "meta": "Meta", "checks": "Checks", "check": "Check",
            "weights": "Weights", "enabletagoverride": "EnableTagOverride",
        }
        payload = {}
        for k, v in svc.items():
            key = alias.get(k.lower(), k)
            payload[key] = v
        if not payload.get("ID") or not payload.get("Name"):
            raise ApiError(400, "注册服务必须提供 ID 和 Name")
        # backup existing definition before overwriting
        existing = consul_req(cluster, "GET", "/v1/agent/services")
        checks = consul_req(cluster, "GET", "/v1/agent/checks")
        if payload["ID"] in existing:
            make_backup(cluster, {payload["ID"]: existing[payload["ID"]]}, checks, "before-update")
        consul_req(cluster, "PUT", "/v1/agent/service/register", payload)
        log_op("register", cluster["id"], "ID=%s Name=%s" % (payload["ID"], payload["Name"]))
        return {"ok": True, "id": payload["ID"]}

    # ---- deregister one or more services ----
    if path == "/api/services/deregister" and method == "POST":
        cluster = get_cluster(body.get("cluster"))
        ids = body.get("ids") or ([body["id"]] if body.get("id") else [])
        if not isinstance(ids, list) or not ids:
            raise ApiError(400, "请提供要删除的服务 ID")
        existing = consul_req(cluster, "GET", "/v1/agent/services")
        checks = consul_req(cluster, "GET", "/v1/agent/checks")
        backup_items = {i: existing[i] for i in ids if i in existing}
        backup_name = make_backup(cluster, backup_items, checks, "before-delete")
        done, failed = [], []
        for sid in ids:
            try:
                consul_req(cluster, "PUT", "/v1/agent/service/deregister/" + urllib.parse.quote(sid, safe=""))
                done.append(sid)
            except Exception as e:
                failed.append({"id": sid, "error": str(e)})
        log_op("deregister", cluster["id"], "deleted=%s backup=%s failed=%s" % (len(done), backup_name, len(failed)))
        return {"ok": not failed, "deleted": done, "failed": failed, "backup": backup_name}

    # ---- batch meta update (ID/Service rules OR Meta-filter based) ----
    if path == "/api/services/batch-meta" and method == "POST":
        cluster = get_cluster(body.get("cluster"))
        dry_run = bool(body.get("dry_run", False))
        services = consul_req(cluster, "GET", "/v1/agent/services")
        checks = consul_req(cluster, "GET", "/v1/agent/checks")
        meta_filters = body.get("meta_filters")
        meta_set = body.get("meta_set")
        trim_existing = bool(body.get("trim_existing", False))

        if meta_filters is not None or meta_set is not None or trim_existing:
            # ---- mode: filter services by Meta, then set Meta / trim spaces ----
            meta_filters = meta_filters or []
            meta_set = meta_set or []
            if not meta_filters and not trim_existing:
                raise ApiError(400, "请至少填写一个 Meta 筛选条件")
            if not meta_set and not trim_existing:
                raise ApiError(400, "请至少填写一项要修改的 Meta")
            compiled_filters = []
            for idx, f in enumerate(meta_filters, 1):
                if not isinstance(f, dict):
                    raise ApiError(400, "第 %d 个筛选条件格式无效" % idx)
                k = (f.get("key") or "").strip()
                v = f.get("value")
                mode = (f.get("mode") or "exact").strip()
                if not k:
                    raise ApiError(400, "第 %d 个筛选条件缺少 Meta Key" % idx)
                if mode not in ("exact", "regex", "exists"):
                    raise ApiError(400, "第 %d 个筛选条件的匹配方式无效" % idx)
                if mode != "exists" and v is None:
                    raise ApiError(400, "第 %d 个筛选条件缺少 Meta Value" % idx)
                rx = None
                if mode == "regex":
                    try:
                        rx = re.compile(str(v))
                    except re.error as e:
                        raise ApiError(400, "第 %d 个筛选条件正则无效: %s" % (idx, e))
                compiled_filters.append((k, v, mode, rx))
            sets = []
            for idx, s in enumerate(meta_set, 1):
                if not isinstance(s, dict):
                    raise ApiError(400, "第 %d 项修改格式无效" % idx)
                k = (s.get("key") or "").strip()
                v = s.get("value")
                if not k or v is None:
                    raise ApiError(400, "第 %d 项修改缺少 Meta Key 或 Value" % idx)
                # 去除粘贴/输入时带入的首尾空格，避免写入 " test" 这类值
                sets.append((k, str(v).strip()))
            id_pat = (body.get("id_pattern") or "").strip()
            svc_pat = (body.get("service_pattern") or "").strip()
            try:
                id_rx = re.compile(id_pat) if id_pat else None
                svc_rx = re.compile(svc_pat) if svc_pat else None
            except re.error as e:
                raise ApiError(400, "ID / Service 正则无效: %s" % e)

            matched_all, planned = set(), {}
            for sid, s in services.items():
                if id_rx and not id_rx.search(sid):
                    continue
                if svc_rx and not svc_rx.search(s.get("Service", "")):
                    continue
                meta = s.get("Meta") or {}
                ok_filter = True
                for k, v, mode, rx in compiled_filters:
                    if mode == "exists":
                        if k not in meta:
                            ok_filter = False
                            break
                    elif mode == "regex":
                        if rx is None or not rx.search(str(meta.get(k, ""))):
                            ok_filter = False
                            break
                    elif str(meta.get(k)) != str(v):
                        ok_filter = False
                        break
                if not ok_filter:
                    continue
                matched_all.add(sid)
                kv = {}
                for k, v in sets:
                    if meta.get(k) != v:
                        kv[k] = v
                if trim_existing:
                    for k, v in meta.items():
                        nk = str(k).strip()
                        nv = str(v).strip() if v is not None else v
                        if nk != k or nv != v:
                            if nk:
                                kv[nk] = nv
                            else:
                                kv.pop(k, None)
                if kv:
                    planned[sid] = kv

            def fmt_filter(f):
                k, v, mode, _ = f
                if mode == "exists":
                    return "%s 存在" % k
                if mode == "regex":
                    return "%s ~= %s" % (k, v)
                return "%s = %s" % (k, v)

            filter_desc = " 且 ".join(fmt_filter(f) for f in compiled_filters) or "全部"
            set_desc = "; ".join("%s=%s" % (k, v) for k, v in sets)
            if trim_existing:
                set_desc = (set_desc + "; " if set_desc else "") + "清理首尾空格"
            log_desc = "filters=[%s] set=[%s] matched=%d" % (filter_desc, set_desc, len(matched_all))
            extra = {
                "meta_mode": True,
                "filters": [{
                    "filters": [fmt_filter(f) for f in compiled_filters],
                    "sets": {k: v for k, v in sets},
                    "trim_existing": trim_existing,
                    "matched": len(matched_all),
                    "changes": len(planned),
                }],
            }
            log_action = "batch_meta_by_meta"
        else:
            # ---- mode: ID / Service regex rules ----
            rules = body.get("rules")
            if rules is None:
                rules = [{
                    "id_pattern": body.get("pattern", ""),
                    "service_pattern": body.get("service_pattern", ""),
                    "key": body.get("key", ""),
                    "value": body.get("value"),
                }]
            if not isinstance(rules, list) or not rules:
                raise ApiError(400, "请至少提供一条规则")

            compiled = []
            for idx, r in enumerate(rules, 1):
                if not isinstance(r, dict):
                    raise ApiError(400, "第 %d 条规则格式无效" % idx)
                id_pat = (r.get("id_pattern") or r.get("pattern") or "").strip()
                svc_pat = (r.get("service_pattern") or "").strip()
                key = (r.get("key") or "").strip()
                value = r.get("value")
                if not id_pat and not svc_pat:
                    raise ApiError(400, "第 %d 条规则：ID 与服务名匹配条件至少填一个（全部服务请填 .*）" % idx)
                if not key or value is None:
                    raise ApiError(400, "第 %d 条规则：请填写 Meta 的 key 和 value" % idx)
                value = str(value).strip()
                try:
                    id_rx = re.compile(id_pat) if id_pat else None
                    svc_rx = re.compile(svc_pat) if svc_pat else None
                except re.error as e:
                    raise ApiError(400, "第 %d 条规则正则表达式无效: %s" % (idx, e))
                compiled.append((id_rx, svc_rx, key, value, id_pat, svc_pat))

            planned = {}
            matched_all = set()
            rule_summary = []
            for id_rx, svc_rx, key, value, id_pat, svc_pat in compiled:
                matched_ids = []
                changes = 0
                for sid, s in services.items():
                    if id_rx and not id_rx.search(sid):
                        continue
                    if svc_rx and not svc_rx.search(s.get("Service", "")):
                        continue
                    matched_ids.append(sid)
                    matched_all.add(sid)
                    if (s.get("Meta") or {}).get(key) != value:
                        planned.setdefault(sid, {})[key] = value
                        changes += 1
                rule_summary.append({
                    "id_pattern": id_pat, "service_pattern": svc_pat, "key": key, "value": value,
                    "matched": len(matched_ids), "changes": changes,
                })
            log_desc = "; ".join(
                "id=%s svc=%s -> %s=%s (hit=%d)" % (r["id_pattern"] or "*", r["service_pattern"] or "*",
                                                    r["key"], r["value"], r["matched"])
                for r in rule_summary
            )
            extra = {"rules": rule_summary}
            log_action = "batch_meta"

        previews = [
            {"id": sid, "service": services[sid]["Service"], "changes": planned[sid]}
            for sid in sorted(planned)
        ]
        if dry_run:
            return dict({
                "dry_run": True, "matched": len(matched_all), "to_change": len(previews),
                "previews": previews[:200],
            }, **extra)
        backup_name = make_backup(cluster, services, checks, "before-batch-meta")
        ok, failed = 0, []
        for sid, kv in planned.items():
            s = services[sid]
            meta = dict(s.get("Meta") or {})
            meta.update(kv)
            payload = service_to_payload(s, meta)
            try:
                consul_req(cluster, "PUT", "/v1/agent/service/register", payload)
                ok += 1
            except Exception as e:
                failed.append({"id": sid, "error": str(e)})
        log_op(
            log_action, cluster["id"],
            "%s changed=%d/%d backup=%s" % (log_desc, ok, len(matched_all), backup_name),
            "ok" if not failed else "partial",
        )
        return dict({
            "dry_run": False, "matched": len(matched_all), "updated": ok,
            "failed": failed, "backup": backup_name,
        }, **extra)

    # ---- backups & restore ----
    if path == "/api/backups" and method == "GET":
        os.makedirs(BACKUP_DIR, exist_ok=True)
        files = sorted(os.listdir(BACKUP_DIR), reverse=True)
        return {"backups": [{"name": f, "size": os.path.getsize(os.path.join(BACKUP_DIR, f))} for f in files]}

    if path == "/api/backups" and method == "POST":
        cluster = get_cluster(body.get("cluster"))
        services = consul_req(cluster, "GET", "/v1/agent/services")
        checks = consul_req(cluster, "GET", "/v1/agent/checks")
        name = make_backup(cluster, services, checks, "manual")
        log_op("backup", cluster["id"], name)
        return {"ok": True, "name": name}

    if path == "/api/restore" and method == "POST":
        cluster = get_cluster(body.get("cluster"))
        name = os.path.basename(body.get("backup") or "")
        if not name.endswith(".json"):
            raise ApiError(400, "无效的备份文件名")
        fpath = os.path.join(BACKUP_DIR, name)
        if not os.path.exists(fpath):
            raise ApiError(404, "备份文件不存在")
        with open(fpath, "r", encoding="utf-8") as f:
            data = json.load(f)
        services = data.get("services", {})
        ids = body.get("ids") or list(services.keys())
        ok, failed = 0, []
        for sid in ids:
            if sid not in services:
                failed.append({"id": sid, "error": "备份中无此服务"})
                continue
            try:
                consul_req(cluster, "PUT", "/v1/agent/service/register", service_to_payload(services[sid]))
                ok += 1
            except Exception as e:
                failed.append({"id": sid, "error": str(e)})
        log_op("restore", cluster["id"], "backup=%s restored=%d/%d" % (name, ok, len(ids)))
        return {"ok": not failed, "restored": ok, "failed": failed, "note": "仅恢复服务定义；已删除的健康检查需重新注册时一并提交"}

    if path == "/api/logs" and method == "GET":
        return {"logs": read_logs()}

    raise ApiError(404, "未知接口: %s %s" % (method, path))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def send_json(self, code, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def send_static(self, filename, ctype):
        fpath = os.path.join(ROOT, filename)
        if not os.path.exists(fpath):
            self.send_error(404)
            return
        with open(fpath, "rb") as f:
            raw = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/"):
            try:
                self.send_json(200, handle_api("GET", parsed, None))
            except ApiError as e:
                self.send_json(e.code, {"error": e.message})
            except Exception as e:
                self.send_json(500, {"error": str(e)})
        elif parsed.path in ("/", "/index.html"):
            self.send_static("index.html", "text/html; charset=utf-8")
        elif parsed.path == "/app.css":
            self.send_static("app.css", "text/css; charset=utf-8")
        elif parsed.path == "/app.js":
            self.send_static("app.js", "application/javascript; charset=utf-8")
        else:
            self.send_error(404)

    def do_POST(self):
        self.handle_body("POST")

    def do_DELETE(self):
        self.handle_body("DELETE")

    def handle_body(self, method):
        parsed = urllib.parse.urlparse(self.path)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length else b"{}"
            body = json.loads(raw.decode("utf-8")) if raw.strip() else {}
            self.send_json(200, handle_api(method, parsed, body))
        except ApiError as e:
            self.send_json(e.code, {"error": e.message})
        except json.JSONDecodeError:
            self.send_json(400, {"error": "请求体不是合法 JSON"})
        except Exception as e:
            self.send_json(500, {"error": str(e)})


def main():
    ensure_data_layout()
    load_clusters()
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print("Consul UI running at http://%s:%d" % (HOST, PORT), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
