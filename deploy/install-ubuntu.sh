#!/usr/bin/env bash
# 工作台 v2.2.0 · Ubuntu/Debian 云服务器一键安装脚本（Phase 1 基础部署）
#
# 用法（在云服务器上，root 或 sudo）：
#   sudo bash deploy/install-ubuntu.sh
# 可选环境变量：
#   REPO_URL=...        源码仓库地址（默认 GitHub 公开仓库）
#   APP_USER=wb         运行用户
#   SKIP_APT=1          跳过 apt-get update/install（已装好 git/curl 时）
#
# 做的事：安装 Node 24（NodeSource）→ 建用户与 /opt/collab-workbench → 拉源码 → npm ci + 构建前端 →
#         安装 systemd 服务 → 启用并启动 → 打印管理口令路径。
# 之后：安全组放行 18000~18020；本机 ssh -L 8080:127.0.0.1:8080 访问管理页；
#       云端管理页「设置 → 本机公网地址」填 http://公网IP。
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/sudolord-zephyr/collab-workbench.git}"
APP_USER="${APP_USER:-wb}"
BASE=/opt/collab-workbench
APP_DIR="$BASE/app"
DATA_DIR="$BASE/data"
ROOT_DIR="$BASE/workspaces"
ARCHIVE_DIR="$BASE/archive"

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 root 或 sudo 运行：sudo bash $0" >&2
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
  echo "本脚本只支持 Ubuntu/Debian（apt-get）；其他系统请按 docs/云服务器部署与同步.md 手动部署。" >&2
  exit 1
fi

if [ "${SKIP_APT:-0}" != "1" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y git curl ca-certificates tar
fi

need_node=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$major" -ge 24 ] 2>/dev/null; then need_node=0; fi
fi
if [ "$need_node" = "1" ]; then
  echo "==> 安装 Node.js 24（NodeSource）"
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
echo "==> Node $(node -v)，npm $(npm -v)"

if ! id -u "$APP_USER" >/dev/null 2>&1; then
  echo "==> 创建运行用户 $APP_USER"
  useradd -r -m -d "$BASE" -s /bin/bash "$APP_USER"
fi

mkdir -p "$APP_DIR" "$DATA_DIR" "$ROOT_DIR" "$ARCHIVE_DIR"
chown -R "$APP_USER:$APP_USER" "$BASE"

if [ -d "$APP_DIR/.git" ]; then
  echo "==> 更新源码"
  sudo -u "$APP_USER" git -C "$APP_DIR" pull --ff-only
else
  echo "==> 拉取源码 $REPO_URL"
  sudo -u "$APP_USER" git clone "$REPO_URL" "$APP_DIR"
fi

echo "==> 安装后端依赖"
cd "$APP_DIR"
sudo -u "$APP_USER" npm ci --omit=dev
echo "==> 构建前端"
cd "$APP_DIR/web"
sudo -u "$APP_USER" npm ci
sudo -u "$APP_USER" npm run build
cd "$APP_DIR"

echo "==> 安装 systemd 服务"
install -m 0644 "$APP_DIR/deploy/workbench.service" /etc/systemd/system/workbench.service
systemctl daemon-reload
systemctl enable workbench
systemctl restart workbench

# 若启用了 ufw，放行工作台端口段（云厂商安全组仍需在控制台放行）
if command -v ufw >/dev/null 2>&1; then
  ufw allow 18000:18020/tcp >/dev/null 2>&1 || true
fi

sleep 2
if systemctl is-active --quiet workbench; then
  echo "==> 工作台管家已启动 ✔"
else
  echo "!!! 服务未正常启动，请查看：journalctl -u workbench -n 80 --no-pager" >&2
  exit 1
fi
echo
echo "管理口令文件：$DATA_DIR/control/admin-code.txt"
echo "首次查看口令：sudo cat $DATA_DIR/control/admin-code.txt"
echo "本机建立管理页隧道：ssh -i \"$HOME/.ssh/id_ed25519_wb_cloud\" -p 22 -N -L 8080:127.0.0.1:8080 <user>@<云服务器IP>"
echo "然后打开 http://127.0.0.1:8080/ ，并在「设置 → 本机公网地址」填 http://<云服务器公网IP>"
echo "安全组请放行 TCP 18000~18020（不要放行 8080）。"
