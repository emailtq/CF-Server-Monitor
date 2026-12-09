# Agent 显式迁移与失联恢复

先让 Worker 兼收，再逐节点选择 monitor。当前默认安装仍是 legacy，默认公共 `/api/ws` 仍返回旧 CF 合同。本页是 Task8 的本地准备记录和后续操作手册；2026-12-09 尚未发布 Agent、部署、操作真实节点或批准默认切换。

## 下载来源与实际可用版本

| 入口 | 当前提供的内容 | 使用条件 |
|---|---|---|
| CF 后台安装／自动登记 | `emailtq/cfsm-agent` 的 `terminal/install.sh` 或 `install.ps1`；默认 latest，也可选 tag；原 `-url=.../update`、节点 token 参数 | 保持 legacy；安装脚本 ref 与 binary tag 是两个不同来源身份 |
| CF `/install.sh`、`/install-*.sh` | 退役 shell 探针的清理／状态入口 | 新安装会拒绝，不能拿它安装 monitor；uninstall 会删状态，不能用于回滚 |
| CF `/agent/{arch}` | 无 Agent 分发实现；本地 x86_64/aarch64/amd64 均 404 | 不可把原 hub 一键安装命令直接指向 CF |
| 原 hub 1.5.2 `/agent/{arch}` | x86_64/aarch64 的 `monitor-probe/agent` Linux musl binary；hub 校验独立签名、架构、大小后转发 | 与 CF Go Agent 的 release/checksums 链不同，不替换成未签名 CF 包冒充 |
| Agent 自动更新 | `emailtq/cfsm-agent` releases API，稳定版 semver／Snapshot 分开选择；同 tag binary＋`checksums.txt` | 本地 AUTO_UPDATE 才能启用；monitor 另检查下载程序的协议帮助标记；版本号不选择协议 |
| Docker | 配置入口支持显式 monitor，但 CF 安装可用性仍关闭 | 尚无绑定镜像 digest 的 token/monitor 发布与消费证据；本阶段未拉取／运行镜像 |

公开 [v1.4.1](https://github.com/emailtq/cfsm-agent/releases/tag/v1.4.1) 发布于 2026-11-16 05:39:51 UTC。本次匿名 HTTPS **实际下载**下面四个资产及 `checksums.txt`，文件大小、发行清单 SHA-256 与 GitHub asset digest 全部相符。其 tag 源码支持 `-token-file`、`-register-key`，没有 monitor selector。没有运行这些外来 binary，不把源码／metadata 检查称作运行验收。

| 实际下载资产 | 字节 |
|---|---:|
| `cf-probe-linux-amd64` | 8,356,000 |
| `cf-probe-windows-amd64.exe` | 8,515,072 |
| `cf-probe-darwin-arm64` | 7,670,466 |
| `cf-probe-freebsd-amd64` | 8,130,730 |

其余 16 个 binary 仅有 release metadata，未下载。准确 URL、digest、时间和命令在阶段目录 `evidence/S2-public-release.json`、`S2-download-results.json`、`S2-download.ps1`。**公开 latest 不能作为本分支 monitor 能力的发行证明。** 后台 `checkAgentInstallRelease` 检查的是 token 能力和 Linux terminal 源码；它没有声称 monitor binary 已运行。

本阶段修正本地 Agent 的两套 bootstrap：下载同目录 `checksums.txt`，在任何 binary 执行（含 help）之前核验唯一的对应条目，缺失／重复／错配／空包均停止。Unix 复用 sha256sum、shasum 或 sha256，Windows 用 Get-FileHash。自动更新原有 checksum 和 monitor 能力门保持。远端 terminal 脚本尚未包含本次修正；校验清单与包来自同一信任来源，不是独立签名，使用代理时也信任该代理。

Agent release workflow 在 tag `v*` push 或 release published 时运行，以三平台 test workflow 为 build 前置，产出 20 个 binary 和 checksums，可发布 latest。Worker deploy workflow 在 main push／手动触发时有部署路径，先 test:all、Worker/Pages build。此阶段没有触发它们；本地改动并不会自动成为可下载版本。

## 显式选择，升级保持

使用已验证支持 monitor 的本地候选或未来固定发行包；以下为后续获准节点上的命令模板，本站和私有 token 文件路径须替换为该节点实际值。

```sh
# 已有 legacy 节点：新 binary 复用已保存 ID/token，只显式改协议与对应参数。
./cf-probe install --server=https://monitor.example.com \
  --batch-interval=60 --active-interval=2 -collect_interval=2 -auto_update=0

# 首次安装需额外提供已存在节点的私有 token 文件；不要重新登记已有节点。
./cf-probe install --server=https://monitor.example.com \
  -id=EXISTING_NODE_UUID -token-file=/absolute/private/node-token \
  --batch-interval=60 --active-interval=2 -collect_interval=2 -auto_update=0
```

持久配置在原 config.conf，身份和其他原配置保留：

```ini
REPORT_PROTOCOL="monitor"
MONITOR_SERVER_URL="https://monitor.example.com"
MONITOR_COLLECT_INTERVAL="2"
MONITOR_BATCH_INTERVAL="60"
MONITOR_ACTIVE_INTERVAL="2"
AUTO_UPDATE="0"
```

`--server` 必须是无凭据 HTTPS 根地址，不能含 `/update`、query 或 fragment。不传新 selector 的旧配置与安装仍是 legacy；兼容 binary 的无参数重装仅合并显式键。monitor 的 `COLLECT_INTERVAL` 与 `MONITOR_COLLECT_INTERVAL` 分开；显式 0 保留关闭历史的选择。`-interval` 仍属于 legacy，monitor 安装改用两个发送参数。终端本地同意、节点 token、AUTO_UPDATE、UPDATE_PROXY 不由远程 configure 开启或替换。

monitor 使用 `/api/agent/ws`；CF batch 只有协商后才能 fallback 到 `/api/agent/cf-report`，网络失败不自动降到 `/update`。HTTP mode 在 monitor 中仍需要 WSS 协商，不能套用 legacy 的纯 POST 含义。

手动 bootstrap 升级 monitor 节点必须选择支持 monitor 的固定包并显式 `--server`，让能力检查在安装前拒绝旧包。**不要无参数运行公开 latest 安装器去覆盖 monitor 节点**：公开 v1.4.1 不理解新配置。自动更新已有“先 checksum、再 monitor help、再调度替换”的保护，但新发行仍须验证实际 config 兼容与本地授权保持；help 标记不是全部功能验收。

## 先备好无需新 Agent 或网络的恢复包

每节点迁移前在节点本机或可独立访问的受保护介质保存：

- 曾在该节点工作、支持当前节点 token 的旧 binary、实际版本／平台／发行校验材料；以及支持新入口的 Worker 回滚版本身份。
- 旧 `config.conf`（同一 SERVER_ID、NODE_TOKEN、HTTPS `/update`、原采集／账期／本地终端同意），另备 `AUTO_UPDATE=0` 的恢复配置，避免恢复后立即升级。
- 原配置目录完整私有快照、服务管理器定义与运行用户／权限。包含 traffic.dat、monitor-queue.json、monitor-queue.lock、ssh-events.json、monitor-ssh-*.json 等实际存在状态，不能输出到共享日志。

标准路径：Linux root `/usr/local/bin/cf-probe`＋`/etc/config/cf-probe`（OpenWrt binary 在 `/usr/bin`）；Unix 用户 `~/.cf-probe/bin/cf-probe`＋`~/.cf-probe`；macOS root 配置 `/usr/local/etc/cf-probe`；Windows `%ProgramFiles%\cf-probe\cf-probe.exe`＋`%ProgramData%\cf-probe`。以实际安装记录为准，不能把某一系统命令套给全部节点。

Linux systemd/root 的准备示例（未来获准时执行；此阶段没有执行）：

```sh
backup=/root/cfsm-rollback-before-monitor
sudo test ! -e "$backup" || exit 1
sudo install -d -m 700 "$backup"
sudo systemctl stop cf-probe
sudo cp -p /usr/local/bin/cf-probe "$backup/cf-probe"
sudo cp -a /etc/config/cf-probe "$backup/state"
sudo cp -p "$backup/state/config.conf" "$backup/legacy-config.conf"
sudo sed -i 's/^AUTO_UPDATE=.*/AUTO_UPDATE="0"/' "$backup/legacy-config.conf"
sudo chmod 600 "$backup/legacy-config.conf"
sudo test -s "$backup/cf-probe"
sudo grep -q '^AUTO_UPDATE="0"$' "$backup/legacy-config.conf"
```

确认备份后可继续原计划安装新 binary；若取消迁移，恢复原服务。保存的是迁移前已工作 binary/config，不能用临时假包或仅记录 tag 来代替。

## 失联时的恢复顺序

1. 使用独立 SSH／控制台进入节点，停止新 Agent 的服务、前台实例及该节点待执行更新任务，确认只有一个 owner。不要依赖已失联的新协议终端；不要删除活跃锁文件来强行双开。
2. 新 binary 仍可用时，可先执行 `cf-probe install -report-protocol=legacy -url=https://monitor.example.com/update -auto_update=0`。新 binary 不可用时，直接恢复预存旧 binary/config；**旧 binary 不认识 `-report-protocol`**，不运行新安装器、不联网下载、不 uninstall。
3. 保留现有 traffic.dat 和所有 native／SSH 队列状态，仅替换 binary/config。升级前的全目录快照用于灾难分析，不覆盖当前账本／队列；不重新注册、重置 token 或更换 UUID。
4. 先在仍兼收的 Worker 上验证 `/update` 旧入口实际恢复：同一 UUID/public ID、旧 WS hello/ACK 或认证 POST 成功、last_seen 推进、账期／月流量与回切前基准一致、未重复计账、权限与终端同意保持。认证失败时检查原 token 是否被撤销，不能用重新登记规避。
5. 只有所有受影响节点已恢复旧入口，才按另行批准的部署流程回滚 Worker。保留 D1 原数据、新表、receipt、numeric-ID 映射、owner/generation 和 DO namespace／迁移历史；wrangler.toml 与 deploy workflow 绑定须同步。不能用旧整库覆盖新库或 DROP 表。

Linux systemd/root 的离线替换示例（接步骤 1）：

```sh
backup=/root/cfsm-rollback-before-monitor
sudo install -m 755 "$backup/cf-probe" /usr/local/bin/cf-probe
sudo install -m 600 "$backup/legacy-config.conf" /etc/config/cf-probe/config.conf
sudo systemctl start cf-probe
sudo systemctl status cf-probe --no-pager
sudo journalctl -u cf-probe -n 50 --no-pager
```

用户 systemd 使用原用户和 `systemctl --user`；macOS 用原 launchd domain/plist；OpenRC/procd/Windows 用原管理器。Windows 应先停 `cf-probe` 计划任务并等待该实例退出，再将离线旧 exe 复制回原 binary 路径、旧配置复制回 ProgramData 并保留私有 ACL，最后启动原任务。不要把回滚副本本身直接当成安装器运行。服务停止／启动失败时保留当前文件与日志，从独立控制台修复；不继续 Worker 回滚。

本地已证明的是**兼收候选 Worker 内的协议回切**，没有证明任意历史 Worker binary 都能读取新账本。若唯一旧 backend 候选早于新核心，必须另外验证其 schema／账本消费与恢复，否则停在已恢复 legacy Agent、仍运行兼收 Worker 的状态。节点或账本检查失败同样阻断 Worker 回滚。

## caller 清单与默认切换前的消费条件

| caller／源码 | 当前入口与合同 | 切换前动作 |
|---|---|---|
| `Dashboard.vue`、`ServerDetail.vue` → `utils/api.js:createLiveSocket`；分离 Pages 复用该构建 | `/api/ws?subscribe=all或UUID`，旧 CF snapshot/update，serverIds／跨站 token 策略保留；REST `/api/servers`、`/api/server`、`/api/history/all` | 尚未迁往专用 legacy WS URL。未来先实现并实测兼容入口，再迁这些 consumer；本阶段不能默认改帧 |
| admin/index、Terminal.vue、useTerminal、CopyCommandModal、TerminalAccessModal、DatabasePanel、LatencyTasks、ThemeStorePanel、useNotificationConfig | `POST /admin/api` action；登录／配置／节点／通知／备份／延迟／校正／凭据／终端管理 | 保留 CF 管理 action 与同源权限；管理页没有通用 metrics WS consumer |
| `useTerminal.js` → `getTerminalSocketUrl` | `/admin/api/terminal/{serverId}/{sessionId}/ws`；Agent `/api/agent/terminal/control` 及私有 data 路径 | 独立私有边界，不并入公共 metrics WS；本地同意、ticket、lease、节点授权继续有效 |
| `MonitorThemeManager` → `monitorThemeApi`／分片上传 | `/api/themes`、`/api/theme-install`、select/config/settings/update/delete 等原生 REST；上下文仍用 `/admin/api` | 验证当前 CF session/CSRF 与每项实际 consumer；旧上传 helper `/admin/api/monitor-themes/upload` 继续保留 |
| 原版主题 default/serverstatus/kanso/jikasei/naive/glassmorphism 的 `/api/ws` 调用 | CF `monitorThemeHtml` 注入 `monitor_protocol=1`；preview 附 `monitor_preview` 和 revision；兼容 host/legacy preview 走其上下文 | 同 viewport/theme 的已批准 UI 不改；验证正式、preview、revision、私有站点、匿名／登录及重连，不依赖裸路径含义 |
| Go legacy Agent／兼容外部上报 | `/update` GET/POST/WSS，原 envelope/schema/version | 保留至实际节点库存逐项完成；不得按 version 文本猜协议 |
| Go monitor／原版 monitor Agent | `/api/agent/ws`，CF peer 协商后 `/api/agent/cf-report`；登记 `/api/agent/register` | CF JSON 与显式 monitor-text 登记格式分开；既有节点复用身份 |
| 本地脚本 `preview-monitor-themes.mjs`、`probe-monitor-stage7-budget.mjs`，test fixtures | 独立预览／本地验证，native budget viewer 显式 marker | 是开发 caller，不是生产节点消费库存 |
| 自建外部页面、缓存旧 Pages、用户脚本、第三方 clients | 仓库无法穷尽；可能仍消费默认 `/api/ws` 和旧 `/admin/api` | 待运营者提供真实 caller/版本/owner/最后消费证据；不能把未知填成“0 个” |

默认切换须先有专用旧入口及可用迁移路径、内部所有 caller 的实际消费记录、外部旧 caller 的通知／迁移确认、各节点 binary/config 恢复包实演和用户批准。之后才安排默认安装模板切 monitor 与公共 WS 改含义；不是本阶段的动作。

## 本地复验与仍开放的条件

从 Worker 根目录，Node 多套测试串行：

```powershell
& '.planning/2026-11-05-agent-terminal-proposal/tools/node-v22.23.4-win-x64/node.exe' --test --test-concurrency=1 test/monitor-agent-migration.test.js test/agent-install-release.test.js test/agent-download-source.test.js test/node-token-flow.test.js
& '.planning/2026-11-20-monitor-theme-api/protocol-migration-stage8-20261207/evidence/S2-offline-restore.ps1'
```

第一条 51/51；第二条用现有 Go/cache，GOPROXY/GOSUMDB=off，构建旧 commit `374c8c28a67094c9afaa217fd2e5d235e5f20e01` 与当前候选，实际复制／执行本地 binary 的 version/help，并用真实旧源码解析恢复配置和无参数重装。它不安装系统服务、不运行真实节点、不执行下载发行包。独立 Go 回归 `TestMonitorOfflineConfigRollback` 验证旧→monitor→旧配置持久化、身份、本地授权及状态文件保留；安装器测试的 marker payload 仅是测试 fixture。

完整选择式、退出码、用例数见同阶段 `s2-result.md` 和 `evidence/S2-*`。Linux/macOS/FreeBSD 服务安装、Windows 服务三段切换、真实发行包运行、固定 hub、多平台 SSH/PTY、云 24h、Task7 免费预算／receipt 增长／100节点积压仍是发布依赖。待这些证据与相应授权齐备后，由项目父推进发布／真实节点灰度；S2 不声明发布就绪。
