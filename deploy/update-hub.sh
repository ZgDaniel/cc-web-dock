#!/usr/bin/env bash
set -euo pipefail

# CC-Web Dock 服务端一键更新脚本（兼容 Ubuntu 24.04 + 标准 Bash）
# 支持 Hub 二进制 + 内嵌 Web 全量原子更新，以及独立静态前端（--web-dir / --web-only）更新；
# 强制校验 SHA-256，更新前自动备份，重启后探测 /healthz，异常自动回滚至旧版。

REPO="${CLAUDEDOCK_REPO:-ZgDaniel/cc-web-dock}"
MIRROR="${CLAUDEDOCK_MIRROR:-}"
HUB_DIR="/opt/claude-dock"
WEB_DIR=""
WEB_ONLY=0
SERVICE="claude-dock-hub"
CHECK_ONLY=0
NO_RESTART=0
FORCE=0
HEALTH_URL=""

usage() {
  cat <<'EOF'
Usage: update-hub.sh [options]

Options:
  --repo <owner/repo>   GitHub Release 仓库（默认：ZgDaniel/cc-web-dock）
  --mirror <url>        可选 GitHub 加速镜像前缀（如 https://ghfast.top/）
  --hub-dir <dir>       Hub 安装目录（默认：/opt/claude-dock）
  --web-dir <dir>       可选额外静态前端目录（如 /opt/cc-web-dock/web）
  --web-only            仅更新静态前端，不替换 Hub 二进制且不重启 Hub 服务
  --service <name>      systemd 服务名（默认：claude-dock-hub）
  --check               仅检查并打印当前与最新版本，不写入任何文件
  --no-restart          完成文件备份与替换后不自动重启 systemd 服务
  --force               即使当前版本已等于或高于最新版本也强制覆盖更新
  --health-url <url>    覆盖健康检查地址（默认根据 hub.env 推导 http://127.0.0.1:3091/healthz）
  -h, --help            显示此帮助
EOF
}

log_info() {
  printf '[update-hub] %s\n' "$*"
}

log_err() {
  printf '[update-hub] ERROR: %s\n' "$*" >&2
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    log_err "缺少必需命令：$1"
    exit 1
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      [ "$#" -ge 2 ] || { log_err "--repo 需要参数"; exit 2; }
      REPO="$2"
      shift 2
      ;;
    --mirror)
      [ "$#" -ge 2 ] || { log_err "--mirror 需要参数"; exit 2; }
      MIRROR="$2"
      shift 2
      ;;
    --hub-dir)
      [ "$#" -ge 2 ] || { log_err "--hub-dir 需要参数"; exit 2; }
      HUB_DIR="$2"
      shift 2
      ;;
    --web-dir)
      [ "$#" -ge 2 ] || { log_err "--web-dir 需要参数"; exit 2; }
      WEB_DIR="$2"
      shift 2
      ;;
    --web-only)
      WEB_ONLY=1
      shift
      ;;
    --service)
      [ "$#" -ge 2 ] || { log_err "--service 需要参数"; exit 2; }
      SERVICE="$2"
      shift 2
      ;;
    --check)
      CHECK_ONLY=1
      shift
      ;;
    --no-restart)
      NO_RESTART=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --health-url)
      [ "$#" -ge 2 ] || { log_err "--health-url 需要参数"; exit 2; }
      HEALTH_URL="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_err "未知参数：$1"
      usage >&2
      exit 2
      ;;
  esac
done

require_cmd curl
require_cmd sha256sum
require_cmd python3

# 规范化 repo 与目录路径
REPO="${REPO#https://github.com/}"
REPO="${REPO#http://github.com/}"
REPO="${REPO#/}"
REPO="${REPO%/}"
HUB_DIR="${HUB_DIR%/}"
[ -n "$WEB_DIR" ] && WEB_DIR="${WEB_DIR%/}"

apply_mirror() {
  local url="$1"
  if [ -n "$MIRROR" ]; then
    local base="${MIRROR%/}/"
    printf '%s%s\n' "$base" "$url"
  else
    printf '%s\n' "$url"
  fi
}

resolve_health_url() {
  if [ -n "$HEALTH_URL" ]; then
    printf '%s\n' "$HEALTH_URL"
    return
  fi
  local host="127.0.0.1"
  local port="3091"
  local env_file="${HUB_DIR}/hub.env"
  if [ -r "$env_file" ]; then
    local line key val
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%%#*}"
      line="${line#"${line%%[![:space:]]*}"}"
      line="${line%"${line##*[![:space:]]}"}"
      [ -z "$line" ] && continue
      key="${line%%=*}"
      val="${line#*=}"
      val="${val%\"}"
      val="${val#\"}"
      val="${val%\'}"
      val="${val#\'}"
      case "$key" in
        HOST) [ -n "$val" ] && host="$val" ;;
        PORT) [ -n "$val" ] && port="$val" ;;
      esac
    done <"$env_file"
  fi
  if [ "$host" = "0.0.0.0" ] || [ "$host" = "::" ]; then
    host="127.0.0.1"
  fi
  printf 'http://%s:%s/healthz\n' "$host" "$port"
}

probe_healthz_version() {
  local url="$1"
  local body
  if ! body="$(curl -fsS --max-time 3 "$url" 2>/dev/null)"; then
    return 1
  fi
  python3 - "$body" <<'PY'
import json, sys
try:
    d = json.loads(sys.argv[1])
except Exception:
    sys.exit(1)
if not isinstance(d, dict) or d.get("ok") is not True:
    sys.exit(1)
print(str(d.get("version") or "").strip())
PY
}

read_local_web_version() {
  local dir="$1"
  local vf="${dir}/version.json"
  if [ ! -r "$vf" ]; then
    return 1
  fi
  python3 - "$vf" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    v = str(d.get("version") or "").strip()
    if v:
        print(v)
    else:
        sys.exit(1)
except Exception:
    sys.exit(1)
PY
}

EFFECTIVE_HEALTH_URL="$(resolve_health_url)"

CURRENT_HUB_VERSION=""
if CURRENT_HUB_VERSION="$(probe_healthz_version "$EFFECTIVE_HEALTH_URL" 2>/dev/null)"; then
  :
elif [ -r "${HUB_DIR}/.version" ]; then
  CURRENT_HUB_VERSION="$(tr -d '[:space:]' <"${HUB_DIR}/.version" || true)"
else
  CURRENT_HUB_VERSION=""
fi

TARGET_PRIMARY_WEB="${WEB_DIR:-${HUB_DIR}/web}"
CURRENT_WEB_VERSION=""
if CURRENT_WEB_VERSION="$(read_local_web_version "$TARGET_PRIMARY_WEB" 2>/dev/null)"; then
  :
elif [ -r "${HUB_DIR}/web/version.json" ]; then
  CURRENT_WEB_VERSION="$(read_local_web_version "${HUB_DIR}/web" 2>/dev/null || true)"
fi

if [ "$WEB_ONLY" -eq 1 ]; then
  CURRENT_VERSION="${CURRENT_WEB_VERSION:-$CURRENT_HUB_VERSION}"
else
  CURRENT_VERSION="${CURRENT_HUB_VERSION}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

MANIFEST_URL="$(apply_mirror "https://github.com/${REPO}/releases/latest/download/latest.json")"
log_info "正在拉取更新清单：${MANIFEST_URL}"
if ! curl -fsSL --max-time 20 "$MANIFEST_URL" -o "${TMP_DIR}/latest.json"; then
  log_err "拉取 latest.json 失败：${MANIFEST_URL}"
  exit 1
fi

PARSED_INFO="$(
  python3 - "${TMP_DIR}/latest.json" "$REPO" "$WEB_ONLY" "$CURRENT_VERSION" <<'PY'
import json, re, sys

manifest_path, repo, web_only_raw, current_ver = sys.argv[1:5]
web_only = web_only_raw == "1"

with open(manifest_path, "r", encoding="utf-8") as f:
    m = json.load(f)

if not isinstance(m, dict) or not m.get("version"):
    sys.exit("latest.json 缺少有效的 version 字段")

version = str(m["version"]).strip()
tag = str(m.get("tag") or f"v{version}").strip()
release_url = str(m.get("releaseUrl") or f"https://github.com/{repo}/releases/tag/{tag}").strip()
published_at = str(m.get("publishedAt") or "").strip()
notes = str(m.get("notes") or "").strip()
assets = m.get("assets") if isinstance(m.get("assets"), dict) else {}

def parse_semver(raw: str):
    if not raw:
        return None
    s = raw.strip()
    if s[:1] in ("v", "V"):
        s = s[1:]
    if not s:
        return None
    if "+" in s:
        s, build = s.split("+", 1)
        if not build or not re.match(r"^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$", build):
            return None
    if "-" in s:
        core_raw, pre_raw = s.split("-", 1)
        if not pre_raw:
            return None
        pre = pre_raw.split(".")
        if any((not p or not re.match(r"^[0-9A-Za-z-]+$", p)) for p in pre):
            return None
    else:
        core_raw, pre = s, []
    if not re.match(r"^\d+(?:\.\d+)*$", core_raw):
        return None
    core = [int(x) for x in core_raw.split(".")]
    return core, pre

def compare_semver(a: str, b: str) -> int:
    pa, pb = parse_semver(a), parse_semver(b)
    if not pa or not pb:
        return 0
    ca, prea = pa
    cb, preb = pb
    n = max(len(ca), len(cb), 3)
    for i in range(n):
        da = ca[i] if i < len(ca) else 0
        db = cb[i] if i < len(cb) else 0
        if da != db:
            return 1 if da > db else -1
    if not prea and not preb:
        return 0
    if not prea:
        return 1
    if not preb:
        return -1
    for ia, ib in zip(prea, preb):
        if ia == ib:
            continue
        an, bn = ia.isdigit(), ib.isdigit()
        if an and bn:
            return 1 if int(ia) > int(ib) else -1
        if an:
            return -1
        if bn:
            return 1
        return 1 if ia > ib else -1
    if len(prea) != len(preb):
        return 1 if len(prea) > len(preb) else -1
    return 0

if not parse_semver(current_ver):
    has_update = "1"
else:
    has_update = "1" if compare_semver(version, current_ver) > 0 else "0"

asset = None
asset_kind = ""
if web_only:
    if isinstance(assets.get("web"), dict):
        asset = assets["web"]
        asset_kind = "web"
    elif isinstance(assets.get("hub"), dict):
        asset = assets["hub"]
        asset_kind = "hub"
else:
    if isinstance(assets.get("hub"), dict):
        asset = assets["hub"]
        asset_kind = "hub"

if not asset:
    sys.exit(f"latest.json 中缺少 {'web/hub' if web_only else 'hub'} 资源条目")

file_name = str(asset.get("file") or asset.get("name") or "").strip()
asset_url = str(asset.get("url") or (f"https://github.com/{repo}/releases/download/{tag}/{file_name}" if file_name else "")).strip()
asset_sha = str(asset.get("sha256") or "").strip()
if not asset_url or not asset_sha:
    sys.exit("资源条目缺少 url 或 sha256")

print("\t".join([version, tag, has_update, asset_kind, file_name, asset_url, asset_sha, release_url, published_at]))
PY
)"

IFS=$'\t' read -r LATEST_VERSION LATEST_TAG HAS_UPDATE ASSET_KIND ASSET_FILE ASSET_URL ASSET_SHA RELEASE_URL PUBLISHED_AT <<<"$PARSED_INFO"

log_info "仓库：${REPO}"
log_info "当前版本：${CURRENT_VERSION:-未知}（Hub: ${CURRENT_HUB_VERSION:-未知}${CURRENT_WEB_VERSION:+, Web: ${CURRENT_WEB_VERSION}}）"
log_info "最新版本：v${LATEST_VERSION}（${ASSET_KIND}: ${ASSET_FILE}）"
log_info "发布页面：${RELEASE_URL}"

if [ "$CHECK_ONLY" -eq 1 ]; then
  if [ "$HAS_UPDATE" = "1" ]; then
    log_info "状态：有可用更新（${CURRENT_VERSION:-未知} -> ${LATEST_VERSION}）"
  else
    log_info "状态：已是最新版本"
  fi
  exit 0
fi

if [ "$HAS_UPDATE" != "1" ] && [ "$FORCE" -ne 1 ]; then
  log_info "当前已是最新版本（v${CURRENT_VERSION} >= v${LATEST_VERSION}），无需更新（如需强制覆盖请传 --force）。"
  exit 0
fi

DL_URL="$(apply_mirror "$ASSET_URL")"
PKG_ZIP="${TMP_DIR}/package.zip"
log_info "正在下载更新包：${DL_URL}"
if ! curl -fSL --max-time 300 "$DL_URL" -o "$PKG_ZIP"; then
  log_err "下载失败：${DL_URL}"
  exit 1
fi

ACTUAL_SHA="$(sha256sum "$PKG_ZIP" | awk '{print $1}')"
if [ "${ACTUAL_SHA,,}" != "${ASSET_SHA,,}" ]; then
  log_err "SHA-256 校验失败！期望=${ASSET_SHA} 实际=${ACTUAL_SHA}"
  exit 1
fi
log_info "SHA-256 校验通过（${ACTUAL_SHA:0:12}…）"

UNPACKED="${TMP_DIR}/unpacked"
mkdir -p "$UNPACKED"
python3 - "$PKG_ZIP" "$UNPACKED" <<'PY'
import os, sys, zipfile

zip_path, dest_dir = sys.argv[1], os.path.realpath(sys.argv[2])
with zipfile.ZipFile(zip_path, "r") as zf:
    for info in zf.infolist():
        target = os.path.realpath(os.path.join(dest_dir, info.filename))
        if target != dest_dir and not target.startswith(dest_dir + os.sep):
            sys.exit(f"拒绝不安全的压缩包路径：{info.filename}")
    zf.extractall(dest_dir)
PY

TS="$(date +%Y%m%d%H%M%S)"
HUB_BIN_BAK=""
declare -a WEB_SWAPS=()

# 原子替换静态前端目录，记录备份以便失败回滚
swap_web_dir() {
  local src_dir="$1"
  local dest_dir="$2"
  local parent
  parent="$(dirname "$dest_dir")"
  mkdir -p "$parent"
  local staged="${dest_dir}.new.${TS}"
  local backup="${dest_dir}.bak.${TS}"

  rm -rf "$staged"
  cp -a "$src_dir" "$staged"
  chmod -R u=rwX,go=rX "$staged"

  if [ -e "$dest_dir" ]; then
    mv "$dest_dir" "$backup"
    if ! mv "$staged" "$dest_dir"; then
      log_err "切换前端目录失败，立即恢复备份：${dest_dir}"
      mv "$backup" "$dest_dir" || true
      rm -rf "$staged" || true
      exit 1
    fi
    WEB_SWAPS+=("${dest_dir}|${backup}")
  else
    mv "$staged" "$dest_dir"
    WEB_SWAPS+=("${dest_dir}|")
  fi
  log_info "已更新前端静态目录：${dest_dir}"
}

cleanup_old_backups() {
  local base_dir="$1"
  local prefix="$2"
  python3 - "$base_dir" "$prefix" <<'PY'
import os, shutil, sys, time

base_dir, prefix = sys.argv[1], sys.argv[2]
if not os.path.isdir(base_dir):
    sys.exit(0)
items = []
for name in os.listdir(base_dir):
    if not name.startswith(prefix):
        continue
    full = os.path.join(base_dir, name)
    try:
        st = os.lstat(full)
        items.append((st.st_mtime, full))
    except OSError:
        pass
if len(items) <= 1:
    sys.exit(0)
items.sort(key=lambda x: x[0], reverse=True)
cutoff = time.time() - 24 * 3600
for mtime, full in items[1:]:
    if mtime < cutoff:
        try:
            if os.path.isdir(full) and not os.path.islink(full):
                shutil.rmtree(full, ignore_errors=True)
            else:
                os.unlink(full)
        except OSError:
            pass
PY
}

rollback_all() {
  log_err "开始自动回滚至更新前备份…"
  if [ -n "$HUB_BIN_BAK" ] && [ -f "$HUB_BIN_BAK" ]; then
    mv -f "$HUB_BIN_BAK" "${HUB_DIR}/claudedock-hub" || log_err "回滚 Hub 二进制失败：${HUB_BIN_BAK}"
    chmod 0755 "${HUB_DIR}/claudedock-hub" || true
    log_info "已回滚 Hub 二进制：${HUB_DIR}/claudedock-hub"
  fi
  local entry dest bak failed_tmp
  for entry in "${WEB_SWAPS[@]}"; do
    dest="${entry%%|*}"
    bak="${entry#*|}"
    if [ -n "$bak" ] && [ -e "$bak" ]; then
      failed_tmp="${dest}.failed.${TS}"
      rm -rf "$failed_tmp" || true
      [ -e "$dest" ] && mv "$dest" "$failed_tmp" || true
      mv "$bak" "$dest" || log_err "回滚前端目录失败：${dest}"
      rm -rf "$failed_tmp" || true
      log_info "已回滚前端目录：${dest}"
    fi
  done
}

# 解析解压后的前端静态目录
SRC_WEB_DIR=""
if [ -f "${UNPACKED}/index.html" ]; then
  SRC_WEB_DIR="${UNPACKED}"
elif [ -f "${UNPACKED}/web/index.html" ]; then
  SRC_WEB_DIR="${UNPACKED}/web"
fi

if [ "$WEB_ONLY" -eq 1 ]; then
  if [ -z "$SRC_WEB_DIR" ]; then
    log_err "更新包中未找到 index.html，无法执行 --web-only 更新"
    exit 1
  fi
  TARGET_WEB="${WEB_DIR:-${HUB_DIR}/web}"
  swap_web_dir "$SRC_WEB_DIR" "$TARGET_WEB"
  cleanup_old_backups "$(dirname "$TARGET_WEB")" "$(basename "$TARGET_WEB").bak."
  log_info "前端更新完成（v${LATEST_VERSION}），已按 --web-only 跳过 Hub 重启。"
  exit 0
fi

# 全量更新：Hub 二进制 + 内嵌 Web（+ 可选额外 --web-dir）
NEW_HUB_BIN="${UNPACKED}/claudedock-hub"
if [ ! -s "$NEW_HUB_BIN" ]; then
  log_err "更新包中缺少有效的 claudedock-hub 二进制文件"
  exit 1
fi

mkdir -p "$HUB_DIR"
STAGED_BIN="${HUB_DIR}/.claudedock-hub.new.${TS}"
cp "$NEW_HUB_BIN" "$STAGED_BIN"
chmod 0755 "$STAGED_BIN"

if [ -f "${HUB_DIR}/claudedock-hub" ]; then
  HUB_BIN_BAK="${HUB_DIR}/.claudedock-hub.bak.${TS}"
  cp -p "${HUB_DIR}/claudedock-hub" "$HUB_BIN_BAK"
fi

mv -f "$STAGED_BIN" "${HUB_DIR}/claudedock-hub"
log_info "已原子替换 Hub 二进制：${HUB_DIR}/claudedock-hub"

if [ -n "$SRC_WEB_DIR" ]; then
  swap_web_dir "$SRC_WEB_DIR" "${HUB_DIR}/web"
  if [ -n "$WEB_DIR" ] && [ "$WEB_DIR" != "${HUB_DIR}/web" ]; then
    swap_web_dir "$SRC_WEB_DIR" "$WEB_DIR"
  fi
fi

if [ "$NO_RESTART" -eq 1 ]; then
  printf '%s\n' "$LATEST_VERSION" >"${HUB_DIR}/.version"
  log_info "更新文件已落盘（v${LATEST_VERSION}），已按 --no-restart 跳过服务重启。"
  exit 0
fi

require_cmd systemctl
log_info "正在重启服务：${SERVICE}"
RESTART_OK=1
if ! systemctl restart "$SERVICE"; then
  log_err "systemctl restart ${SERVICE} 执行失败"
  RESTART_OK=0
fi

HEALTH_OK=0
VERIFIED_VERSION=""
if [ "$RESTART_OK" -eq 1 ]; then
  log_info "正在探测健康接口：${EFFECTIVE_HEALTH_URL}"
  for _ in $(seq 1 15); do
    if VERIFIED_VERSION="$(probe_healthz_version "$EFFECTIVE_HEALTH_URL" 2>/dev/null)"; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done
fi

if [ "$HEALTH_OK" -ne 1 ]; then
  log_err "新版 Hub 启动或健康探测失败（${EFFECTIVE_HEALTH_URL}），触发自动回滚！"
  rollback_all
  log_info "正在重启已回滚的旧版服务：${SERVICE}"
  systemctl restart "$SERVICE" || log_err "回滚后重启 ${SERVICE} 失败，请立即人工检查！"
  for _ in $(seq 1 10); do
    if OLD_OK_VER="$(probe_healthz_version "$EFFECTIVE_HEALTH_URL" 2>/dev/null)"; then
      log_info "旧版服务已恢复健康（v${OLD_OK_VER:-unknown}）"
      break
    fi
    sleep 1
  done
  exit 1
fi

printf '%s\n' "${VERIFIED_VERSION:-$LATEST_VERSION}" >"${HUB_DIR}/.version"
cleanup_old_backups "$HUB_DIR" ".claudedock-hub.bak."
cleanup_old_backups "$HUB_DIR" "web.bak."
if [ -n "$WEB_DIR" ] && [ "$WEB_DIR" != "${HUB_DIR}/web" ]; then
  cleanup_old_backups "$(dirname "$WEB_DIR")" "$(basename "$WEB_DIR").bak."
fi

log_info "Hub 更新成功并健康运行：v${VERIFIED_VERSION:-$LATEST_VERSION}（${EFFECTIVE_HEALTH_URL}）"
