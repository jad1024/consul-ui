# consul-ui

多 Consul 集群管理 Web UI：服务浏览与搜索、注册/注销服务、批量修改 Meta（按服务 ID 与 Service 名正则匹配，支持多规则）、健康检查保留、自动备份与操作日志。

## 功能

- **多集群管理**：左侧可添加/编辑/删除多个 Consul agent 地址，支持 ACL Token，切换即用
- **服务总览**：统计卡片（服务总数、健康检查通过、异常 critical、warning/无检查、check 总数）、按 ID/服务名/标签/Meta 搜索、按服务名分组筛选、勾选批量操作
- **注册新服务**：表单模式或 JSON 模式（可直接粘贴 curl 风格的注册 JSON），覆盖已有 ID 前自动备份
- **注销服务**：单个或批量删除，删除前自动备份并列出受影响 ID
- **批量修改 Meta**：支持「服务 ID 正则」+「服务名 Service 正则」交集匹配，以及按 Service 分组的多规则模式；提供 dry-run 预览
- **安全机制**：修改前读取完整服务定义后合并 Meta 再重注册，**不传 checks 以保留原有健康检查**；所有变更自动生成快照到 `backups/`，可查看/恢复，并记录到 `ops.log`

## 本地运行

Python 3.8+，无第三方依赖：

```bash
python server.py
# 默认 http://127.0.0.1:8765
```

环境变量：`CONSUL_UI_HOST`（默认 `127.0.0.1`）、`CONSUL_UI_PORT`（默认 `8765`）、`CONSUL_UI_DEFAULT_URL`（默认 `http://192.168.2.172:8500`）、`CONSUL_UI_DATA_DIR`（默认程序所在目录，数据文件存放位置）。

首次启动会自动生成 `consul_clusters.json`，可在界面中维护集群配置。

## Docker 部署

```bash
docker compose up -d --build
```

默认使用 `host` 网络监听 `0.0.0.0:8765`，容器内可直连 `127.0.0.1:8500` 的 Consul。只需挂载宿主 `./data` 目录到容器 `/app/data`，**无需提前创建任何文件**（Docker 自动创建单文件挂载时会生成目录，导致 `[Errno 21] Is a directory`）。持久化内容：

- `./data/consul_clusters.json`：集群配置
- `./data/backups/`：变更前后服务快照
- `./data/ops.log`：操作审计日志

常用命令：

```bash
docker compose logs -f       # 查看日志
docker compose restart       # 重启
docker compose up -d --build # 更新代码后重建
```

## 安全提示

容器带 Consul 服务注册/注销权限，且默认绑定 `0.0.0.0:8765`。生产环境请通过防火墙限制 8765 端口来源 IP，或放在带认证的反向代理之后；不要将集群 ACL Token、备份快照和日志提交到版本库（已在 `.gitignore` 中排除）。
