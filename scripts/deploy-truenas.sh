#!/usr/bin/env bash
# One-command immutable build, layered OCI rsync + loopback registry transfer, truenas-apps sync, and TrueNAS custom-app deploy.
# Never prints tokens, secrets, or keys. Never modifies git config.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bash scripts/deploy-truenas.sh [options] [commit-sha]

Options:
  --dry-run         Validate git state, image status, and live TrueNAS YAML diff without modifying anything
  --skip-build      Require visual-explainer-webui:<SHA> to already exist locally (skip docker build)
  --legacy-stream   Fall back to full docker save | zstd stream instead of layered OCI rsync
  -h, --help        Show this help message

Environment overrides:
  TRUENAS_HOST                SSH target (default: truenas_admin@192.168.202.11)
  TRUENAS_APP                 TrueNAS custom app name (default: visual-explainer)
  TRUENAS_APP_DIR             TrueNAS appdata path (default: /mnt/ylangsPool/appdata/visual-explainer)
  TRUENAS_APPS_DIR            Local truenas-apps git checkout (default: ../truenas-apps)
  LOCAL_REGISTRY_DIR          Local OCI registry volume (default: $HOME/.local/state/ve-registry)
  LOCAL_REGISTRY_PORT         Local loopback registry port (default: 5000)
  LOCAL_REGISTRY_KEEP_TAGS    Number of recent tags retained in local registry (default: 5)
  TRUENAS_REGISTRY_CACHE_DIR  TrueNAS rsync cache path (default: $TRUENAS_APP_DIR/registry-cache)
  TRUENAS_DEPLOY_REG_PORT     Ephemeral TrueNAS loopback registry port (default: 0 = auto free port)
EOF
}

DRY_RUN=0
SKIP_BUILD=0
LEGACY_STREAM=0
TARGET_REF=""

while (( $# > 0 )); do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --legacy-stream) LEGACY_STREAM=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "Error: unknown option '$1'" >&2; usage >&2; exit 2 ;;
    *)
      if [[ -n "$TARGET_REF" ]]; then
        echo "Error: unexpected extra argument '$1'" >&2
        usage >&2
        exit 2
      fi
      TARGET_REF="$1"
      shift
      ;;
  esac
done

WEBUI_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TRUENAS_APPS_REPO="${TRUENAS_APPS_DIR:-$(cd "$WEBUI_REPO/.." && pwd)/truenas-apps}"
TRUENAS_HOST="${TRUENAS_HOST:-truenas_admin@192.168.202.11}"
TRUENAS_APP="${TRUENAS_APP:-visual-explainer}"
TRUENAS_APP_DIR="${TRUENAS_APP_DIR:-/mnt/ylangsPool/appdata/visual-explainer}"
LOCAL_REGISTRY_NAME="ve-local-registry"
LOCAL_REGISTRY_DIR="${LOCAL_REGISTRY_DIR:-${HOME}/.local/state/ve-registry}"
LOCAL_REGISTRY_PORT="${LOCAL_REGISTRY_PORT:-5000}"
LOCAL_REGISTRY_KEEP_TAGS="${LOCAL_REGISTRY_KEEP_TAGS:-5}"
TRUENAS_REGISTRY_CACHE_DIR="${TRUENAS_REGISTRY_CACHE_DIR:-${TRUENAS_APP_DIR}/registry-cache}"
TRUENAS_DEPLOY_REG_PORT="${TRUENAS_DEPLOY_REG_PORT:-0}"
GIT_AUTHOR_NAME="ylang-ylang"
GIT_AUTHOR_EMAIL="90782530+ylang-ylang@users.noreply.github.com"

now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }
fmt_sec() {
  local ms="$1"
  node -e "process.stdout.write((Number($ms)/1000).toFixed(1) + 's')"
}

T_START=$(now_ms)
WORK_DIR="$(mktemp -d /tmp/ve-deploy-truenas.XXXXXX)"
SSH_SOCK="$WORK_DIR/ssh.sock"
SSH_OPTS=(
  -o BatchMode=yes
  -o ConnectTimeout=10
  -o ControlMaster=auto
  -o ControlPersist=120
  -o "ControlPath=$SSH_SOCK"
)

cleanup() {
  local status=$?
  trap - EXIT
  ssh "${SSH_OPTS[@]}" -O exit "$TRUENAS_HOST" >/dev/null 2>&1 || true
  rm -rf -- "$WORK_DIR"
  exit "$status"
}
trap cleanup EXIT

# 1. Verify git tree and resolve full 40-char commit SHA.
if [[ -z "$TARGET_REF" ]]; then
  if [[ -n "$(git -C "$WEBUI_REPO" status --porcelain)" ]]; then
    echo "Error: visual-explainer-webui working tree is not clean. Commit changes or pass an explicit commit SHA." >&2
    git -C "$WEBUI_REPO" status --short >&2
    exit 1
  fi
  TARGET_REF="HEAD"
fi

SHA="$(git -C "$WEBUI_REPO" rev-parse --verify "${TARGET_REF}^{commit}")"
if [[ ! "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Error: resolved revision '$SHA' is not a 40-character hex commit SHA" >&2
  exit 1
fi
SHORT_SHA="${SHA:0:7}"
COMMIT_SUBJECT="$(git -C "$WEBUI_REPO" log -1 --format=%s "$SHA")"
IMAGE="visual-explainer-webui:${SHA}"

if [[ ! -d "$TRUENAS_APPS_REPO/.git" ]]; then
  echo "Error: truenas-apps git repository not found at $TRUENAS_APPS_REPO" >&2
  exit 1
fi
if [[ -n "$(git -C "$TRUENAS_APPS_REPO" status --porcelain)" ]]; then
  echo "Error: truenas-apps working tree is not clean ($TRUENAS_APPS_REPO). Refusing to mix changes." >&2
  git -C "$TRUENAS_APPS_REPO" status --short >&2
  exit 1
fi

EXPECTED_INDEX_SHA="$(git -C "$WEBUI_REPO" show "${SHA}:remote-app/index.html" | sha256sum | awk '{print $1}')"
echo "==> Deploy target: ${SHORT_SHA} (${SHA})"
echo "    Subject:       ${COMMIT_SUBJECT}"
echo "    Image:         ${IMAGE}"
echo "    Transfer mode: $( (( LEGACY_STREAM == 1 )) && echo "legacy zstd stream" || echo "layered OCI rsync + loopback registry:2" )"
echo "    TrueNAS host:  ${TRUENAS_HOST} (app: ${TRUENAS_APP})"

# 2. Build immutable local image if not already present.
T_BUILD_0=$(now_ms)
BUILD_ACTION="reused"
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "==> [1/6] Local image already exists: ${IMAGE} (skipping build)"
elif (( SKIP_BUILD == 1 )); then
  echo "Error: --skip-build specified, but local image ${IMAGE} does not exist." >&2
  exit 1
elif (( DRY_RUN == 1 )); then
  BUILD_ACTION="would-build"
  echo "==> [1/6] [dry-run] Would build ${IMAGE} from git archive ${SHA}"
else
  BUILD_ACTION="built"
  echo "==> [1/6] Building immutable image ${IMAGE} via git archive + BuildKit..."
  git -C "$WEBUI_REPO" archive "$SHA" | \
    DOCKER_BUILDKIT=1 docker build --build-arg "SOURCE_REVISION=${SHA}" -t "$IMAGE" -
fi
T_BUILD_MS=$(( $(now_ms) - T_BUILD_0 ))

# 3. Read live TrueNAS compose.yaml + app.get_instance + app.config, and build verified updated YAML.
T_PREP_0=$(now_ms)
echo "==> [2/6] Inspecting live TrueNAS app and verifying compose invariants..."
LIVE_COMPOSE_FILE="$WORK_DIR/live.compose.yaml"
NEW_COMPOSE_FILE="$WORK_DIR/new.compose.yaml"
META_JSON="$WORK_DIR/meta.json"

ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" \
  "sudo -n python3 - $(printf '%q' "$TRUENAS_APP") $(printf '%q' "$TRUENAS_APP_DIR") $(printf '%q' "$SHA") $(printf '%q' "$COMMIT_SUBJECT")" \
  > "$WORK_DIR/inspect.json" <<'PY'
import copy, json, re, sys
from urllib.parse import urlparse
import yaml
from truenas_api_client import Client

app_name, app_dir, target_sha, commit_subject = sys.argv[1:5]
compose_path = f"{app_dir}/compose.yaml"

with open(compose_path, "r", encoding="utf-8") as fh:
    live_text = fh.read()

live_doc = yaml.safe_load(live_text)
if not isinstance(live_doc, dict) or "services" not in live_doc or app_name not in live_doc["services"]:
    raise SystemExit(f"Live compose {compose_path} missing services.{app_name}")

with Client() as c:
    inst = c.call("app.get_instance", app_name)
    cfg = c.call("app.config", app_name)

if not inst or not inst.get("custom_app"):
    raise SystemExit(f"TrueNAS app '{app_name}' is not an existing custom app")

live_svc = live_doc["services"][app_name]
cfg_svc = (cfg.get("services") or {}).get(app_name) if isinstance(cfg, dict) else None
if not isinstance(cfg_svc, dict):
    raise SystemExit("Live app.config missing service definition")

# Verify live compose file matches running TrueNAS app.config on critical runtime fields.
for key in ("environment", "ports", "volumes", "user", "read_only"):
    if live_svc.get(key) != cfg_svc.get(key):
        raise SystemExit(f"Drift detected between {compose_path} and live app.config on services.{app_name}.{key}")
if live_doc.get("x-portals") != cfg.get("x-portals"):
    raise SystemExit(f"Drift detected between {compose_path} and live app.config on x-portals")

prev_image = live_svc.get("image", "")
m_img = re.fullmatch(r"visual-explainer-webui:([0-9a-f]{7,40})", str(prev_image))
if not m_img:
    raise SystemExit(f"Unexpected live image format: {prev_image!r}")
prev_sha = m_img.group(1)

env = live_svc.get("environment") or {}
public_url = env.get("PUBLIC_URL") if isinstance(env, dict) else None
if not public_url:
    raise SystemExit("Live compose missing PUBLIC_URL")
parsed_pub = urlparse(public_url)
if not parsed_pub.scheme or not parsed_pub.netloc:
    raise SystemExit(f"Invalid live PUBLIC_URL: {public_url!r}")

ports = live_svc.get("ports") or []
if not ports or not isinstance(ports[0], dict):
    raise SystemExit("Live compose missing published port config")
listen_ip = str(ports[0].get("host_ip") or "127.0.0.1")
listen_port = str(ports[0].get("published") or "")
if not listen_port.isdigit():
    raise SystemExit(f"Unexpected published port: {ports[0]!r}")

# Rewrite ONLY image tag and revision comments/x-notes SHA verbatim, preserving all other lines untouched.
safe_subject = re.sub(r"[\r\n]+", " ", commit_subject).strip()
new_lines = []
image_replaced = 0
for line in live_text.splitlines(keepends=True):
    nl = "\n" if line.endswith("\n") else ""
    body = line[:-1] if nl else line
    if re.match(r"^(\s*image:\s*)visual-explainer-webui:[0-9a-f]{7,40}\s*$", body):
        prefix = re.match(r"^(\s*image:\s*)", body).group(1)
        new_lines.append(f"{prefix}visual-explainer-webui:{target_sha}{nl}")
        image_replaced += 1
    elif body.startswith("# Revision:"):
        new_lines.append(f"# Revision: {target_sha} (deployed; {safe_subject}).{nl}")
    elif body.startswith("# git archive "):
        new_lines.append(
            f"# git archive {target_sha} | DOCKER_BUILDKIT=1 docker build "
            f"--build-arg SOURCE_REVISION={target_sha} -t visual-explainer-webui:{target_sha} -{nl}"
        )
    elif "Source: https://github.com/ylang-ylang/visual-explainer-webui at " in body:
        updated = re.sub(
            r"(Source: https://github\.com/ylang-ylang/visual-explainer-webui at )[0-9a-f]{7,40}",
            rf"\g<1>{target_sha}",
            body,
        )
        new_lines.append(updated + nl)
    else:
        new_lines.append(line)

if image_replaced != 1:
    raise SystemExit(f"Expected exactly 1 image line replacement, got {image_replaced}")

new_text = "".join(new_lines)
new_doc = yaml.safe_load(new_text)

# Strict structural invariant: ONLY services.<app>.image and x-notes may differ.
old_check = copy.deepcopy(live_doc)
new_check = copy.deepcopy(new_doc)
old_check["services"][app_name].pop("image", None)
new_check["services"][app_name].pop("image", None)
old_check.pop("x-notes", None)
new_check.pop("x-notes", None)
if old_check != new_check:
    raise SystemExit("Safety abort: updated YAML changed fields other than image and x-notes!")
if new_doc["services"][app_name]["image"] != f"visual-explainer-webui:{target_sha}":
    raise SystemExit("Safety abort: updated YAML image mismatch")

print(json.dumps({
    "live_state": inst.get("state"),
    "prev_image": prev_image,
    "prev_sha": prev_sha,
    "public_url": public_url,
    "public_host": parsed_pub.netloc,
    "listen_ip": listen_ip,
    "listen_port": listen_port,
    "live_text": live_text,
    "new_text": new_text,
}))
PY

node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
fs.writeFileSync(process.argv[2], data.live_text, "utf8");
fs.writeFileSync(process.argv[3], data.new_text, "utf8");
const { live_text, new_text, ...meta } = data;
fs.writeFileSync(process.argv[4], JSON.stringify(meta, null, 2), "utf8");
' "$WORK_DIR/inspect.json" "$LIVE_COMPOSE_FILE" "$NEW_COMPOSE_FILE" "$META_JSON"

PREV_IMAGE="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).prev_image)' "$META_JSON")"
PUBLIC_URL="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).public_url)' "$META_JSON")"
PUBLIC_HOST="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).public_host)' "$META_JSON")"
LISTEN_IP="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).listen_ip)' "$META_JSON")"
LISTEN_PORT="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).listen_port)' "$META_JSON")"
T_PREP_MS=$(( $(now_ms) - T_PREP_0 ))

echo "    Live image:    ${PREV_IMAGE}"
echo "    Live PUBLIC_URL preserved: ${PUBLIC_URL} (${LISTEN_IP}:${LISTEN_PORT})"
echo "    Planned compose diff:"
diff -u --label "live:${TRUENAS_APP_DIR}/compose.yaml" --label "target:${SHORT_SHA}" "$LIVE_COMPOSE_FILE" "$NEW_COMPOSE_FILE" || true

if (( DRY_RUN == 1 )); then
  echo ""
  echo "==> [dry-run] All safety invariants passed. No remote or repository changes were made."
  exit 0
fi

# 4. Transfer immutable image to TrueNAS (layered OCI rsync + loopback pull by default, or --legacy-stream).
TRANSFER_ACTION="reused"
T_PUSH_MS=0
T_RSYNC_MS=0
T_TNPULL_MS=0
T_STREAM_MS=0
RSYNC_TRANSFERRED=""

if ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" "sudo -n docker image inspect $(printf '%q' "$IMAGE") >/dev/null 2>&1"; then
  echo "==> [3/6] Image ${IMAGE} already loaded on TrueNAS (skipping transfer)"
elif (( LEGACY_STREAM == 1 )); then
  TRANSFER_ACTION="legacy-stream"
  T_STREAM_0=$(now_ms)
  echo "==> [3/6] Streaming ${IMAGE} to TrueNAS via legacy zstd -1 -T0..."
  docker save "$IMAGE" | zstd -1 -T0 | ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" 'zstd -dc | sudo -n docker load'
  T_STREAM_MS=$(( $(now_ms) - T_STREAM_0 ))
else
  TRANSFER_ACTION="layered"
  echo "==> [3/6] Transferring ${IMAGE} to TrueNAS via layered OCI rsync + loopback registry:2..."

  # 4a. Ensure persistent local loopback registry:2 is running and push new layer blobs.
  T_PUSH_0=$(now_ms)
  mkdir -p "$LOCAL_REGISTRY_DIR"
  if ! docker image inspect registry:2 >/dev/null 2>&1; then
    echo "    Bootstrapping local registry:2 image (one-time)..."
    if ! docker pull registry:2; then
      echo "    Docker Hub pull failed; loading registry:2 from TrueNAS cache..."
      ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" 'sudo -n docker save registry:2 | zstd -1 -T0' | zstd -dc | docker load
    fi
  fi
  if ! docker container inspect "$LOCAL_REGISTRY_NAME" >/dev/null 2>&1; then
    echo "    Starting persistent local loopback registry ${LOCAL_REGISTRY_NAME} on 127.0.0.1:${LOCAL_REGISTRY_PORT}..."
    docker run -d \
      --name "$LOCAL_REGISTRY_NAME" \
      --restart unless-stopped \
      --user "$(id -u):$(id -g)" \
      -p "127.0.0.1:${LOCAL_REGISTRY_PORT}:5000" \
      -v "${LOCAL_REGISTRY_DIR}:/var/lib/registry" \
      -e REGISTRY_STORAGE_DELETE_ENABLED=true \
      registry:2 >/dev/null
  elif [[ "$(docker container inspect -f '{{.State.Running}}' "$LOCAL_REGISTRY_NAME")" != "true" ]]; then
    echo "    Starting existing local loopback registry ${LOCAL_REGISTRY_NAME}..."
    docker start "$LOCAL_REGISTRY_NAME" >/dev/null
  fi
  LOCAL_REG_READY=0
  for _ in $(seq 1 100); do
    if curl -fsS "http://127.0.0.1:${LOCAL_REGISTRY_PORT}/v2/" >/dev/null 2>&1; then
      LOCAL_REG_READY=1
      break
    fi
    sleep 0.1
  done
  if (( LOCAL_REG_READY != 1 )); then
    echo "Error: local loopback registry ${LOCAL_REGISTRY_NAME} on 127.0.0.1:${LOCAL_REGISTRY_PORT} did not become ready" >&2
    docker logs "$LOCAL_REGISTRY_NAME" 2>&1 | tail -n 30 >&2 || true
    exit 1
  fi

  LOCAL_REG_REF="127.0.0.1:${LOCAL_REGISTRY_PORT}/visual-explainer-webui:${SHA}"
  echo "    [3a] Pushing ${IMAGE} -> ${LOCAL_REG_REF}..."
  docker tag "$IMAGE" "$LOCAL_REG_REF"
  if ! docker push "$LOCAL_REG_REF"; then
    docker rmi "$LOCAL_REG_REF" >/dev/null 2>&1 || true
    exit 1
  fi
  docker rmi "$LOCAL_REG_REF" >/dev/null 2>&1 || true

  # Keep local registry bounded without disturbing shared base layers of retained tags.
  TAGS_DIR="${LOCAL_REGISTRY_DIR}/docker/registry/v2/repositories/visual-explainer-webui/_manifests/tags"
  if [[ -d "$TAGS_DIR" && "$LOCAL_REGISTRY_KEEP_TAGS" =~ ^[0-9]+$ && "$LOCAL_REGISTRY_KEEP_TAGS" -gt 0 ]]; then
    PRUNED_TAGS=0
    while IFS= read -r old_tag; do
      [[ -n "$old_tag" && "$old_tag" != "$SHA" ]] || continue
      rm -rf -- "${TAGS_DIR}/${old_tag}"
      PRUNED_TAGS=$(( PRUNED_TAGS + 1 ))
    done < <(ls -1t "$TAGS_DIR" | tail -n +"$(( LOCAL_REGISTRY_KEEP_TAGS + 1 ))")
    if (( PRUNED_TAGS > 0 )); then
      echo "    Pruned ${PRUNED_TAGS} older local registry tag(s); running garbage-collect..."
      docker exec "$LOCAL_REGISTRY_NAME" registry garbage-collect --delete-untagged /etc/docker/registry/config.yml >/dev/null 2>&1 || true
    fi
  fi
  T_PUSH_MS=$(( $(now_ms) - T_PUSH_0 ))

  # 4b. Incremental OCI blob sync via rsync over multiplexed SSH.
  T_RSYNC_0=$(now_ms)
  echo "    [3b] Syncing OCI blobs via rsync -> ${TRUENAS_HOST}:${TRUENAS_REGISTRY_CACHE_DIR}/..."
  ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" \
    "sudo -n bash -c 'set -euo pipefail; mkdir -p \"\$1\"; chmod 0700 \"\$1\"' _ $(printf '%q' "$TRUENAS_REGISTRY_CACHE_DIR")"
  RSYNC_RSH="ssh -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=auto -o ControlPersist=120 -o ControlPath=${SSH_SOCK}"
  RSYNC_STATS_FILE="$WORK_DIR/rsync.stats"
  rsync -a -h --no-owner --no-group --delete --stats \
    --rsync-path="sudo -n rsync" \
    -e "$RSYNC_RSH" \
    "${LOCAL_REGISTRY_DIR}/" \
    "${TRUENAS_HOST}:${TRUENAS_REGISTRY_CACHE_DIR}/" > "$RSYNC_STATS_FILE"
  RSYNC_TRANSFERRED="$(awk -F': ' '/^Total transferred file size:/ {print $2; exit}' "$RSYNC_STATS_FILE" || true)"
  T_RSYNC_MS=$(( $(now_ms) - T_RSYNC_0 ))
  if [[ -n "$RSYNC_TRANSFERRED" ]]; then
    echo "    rsync transferred: ${RSYNC_TRANSFERRED} in $(fmt_sec "$T_RSYNC_MS")"
  fi

  # 4c. Ephemeral loopback registry:2 pull on TrueNAS (zero permanent ports, EXIT trap always removes container).
  T_TNPULL_0=$(now_ms)
  echo "    [3c] Pulling ${IMAGE} from ephemeral TrueNAS loopback registry:2..."
  ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" \
    "sudo -n bash -s" -- "$TRUENAS_REGISTRY_CACHE_DIR" "$SHA" "$TRUENAS_DEPLOY_REG_PORT" <<'SH'
set -euo pipefail
cache_dir="$1"
sha="$2"
req_port="$3"
reg_name="ve-deploy-reg"

cleanup_reg() {
  docker rm -f "$reg_name" >/dev/null 2>&1 || true
}
trap cleanup_reg EXIT

docker rm -f "$reg_name" >/dev/null 2>&1 || true
docker run --rm -d \
  --name "$reg_name" \
  -p "127.0.0.1:${req_port}:5000" \
  -v "${cache_dir}:/var/lib/registry:ro" \
  registry:2 >/dev/null

port="$(docker port "$reg_name" 5000/tcp | head -n1 | awk -F: '{print $NF}')"
if [[ ! "$port" =~ ^[0-9]+$ ]]; then
  echo "Error: failed to determine loopback port for ${reg_name}" >&2
  exit 1
fi

ready=0
for _ in $(seq 1 50); do
  if curl -fsS "http://127.0.0.1:${port}/v2/" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done
if (( ready != 1 )); then
  echo "Error: ephemeral registry ${reg_name} on 127.0.0.1:${port} did not become ready" >&2
  docker logs "$reg_name" 2>&1 | tail -n 30 >&2 || true
  exit 1
fi

ref="127.0.0.1:${port}/visual-explainer-webui:${sha}"
docker pull "$ref"
docker tag "$ref" "visual-explainer-webui:${sha}"
docker rmi "$ref" >/dev/null
cleanup_reg
trap - EXIT
SH
  T_TNPULL_MS=$(( $(now_ms) - T_TNPULL_0 ))
fi

# 5. Backup previous TrueNAS compose.yaml before updating anything.
BACKUP_PATH="${TRUENAS_APP_DIR}/backups/compose.yaml.pre-${SHA}"
echo "==> [4/6] Backing up previous TrueNAS compose.yaml -> ${BACKUP_PATH}"
BACKUP_ACTUAL="$(ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" "sudo -n bash -s" -- "$TRUENAS_APP_DIR" "$BACKUP_PATH" <<'SH'
set -euo pipefail
app_dir="$1"
backup="$2"
mkdir -p "${app_dir}/backups"
chmod 0700 "${app_dir}/backups"
if [[ -e "$backup" ]]; then
  backup="${backup}.$(date -u +%Y%m%dT%H%M%SZ)"
fi
cp -p "${app_dir}/compose.yaml" "$backup"
chmod 0640 "$backup"
printf '%s\n' "$backup"
SH
)"

# 6. Sync YAML-only to truenas-apps repo, commit with per-command author flags, and push.
T_SYNC_0=$(now_ms)
echo "==> [5/6] Syncing visual-explainer.compose.yaml into truenas-apps and pushing..."
cp "$NEW_COMPOSE_FILE" "${TRUENAS_APPS_REPO}/visual-explainer.compose.yaml"
CHANGED_FILES="$(git -C "$TRUENAS_APPS_REPO" status --porcelain)"
if [[ -n "$CHANGED_FILES" ]]; then
  ONLY_YAML="$(git -C "$TRUENAS_APPS_REPO" diff --name-only)"
  if [[ "$ONLY_YAML" != "visual-explainer.compose.yaml" ]]; then
    echo "Error: unexpected diff in truenas-apps: ${ONLY_YAML}" >&2
    exit 1
  fi
  git -C "$TRUENAS_APPS_REPO" add visual-explainer.compose.yaml
  git -C "$TRUENAS_APPS_REPO" \
    -c "user.name=${GIT_AUTHOR_NAME}" \
    -c "user.email=${GIT_AUTHOR_EMAIL}" \
    commit -m "chore(visual-explainer): pin image to ${SHORT_SHA} (${COMMIT_SUBJECT})"
  git -C "$TRUENAS_APPS_REPO" \
    -c "url.git@github.com:.insteadOf=https://github.com/" \
    push
else
  echo "    truenas-apps/visual-explainer.compose.yaml already up to date"
fi
TRUENAS_APPS_SHA="$(git -C "$TRUENAS_APPS_REPO" rev-parse HEAD)"
T_SYNC_MS=$(( $(now_ms) - T_SYNC_0 ))

# 7. Stage updated compose.yaml, apply via truenas_api_client app.update, persist atomically, and verify live health.
T_APPLY_0=$(now_ms)
echo "==> [6/6] Applying compose via truenas_api_client app.update and verifying live service..."
VERIFY_JSON="$WORK_DIR/verify.json"
STAGING_PATH="${TRUENAS_APP_DIR}/backups/.staging-compose-${SHA}.yaml"

ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" \
  "sudo -n bash -c 'set -euo pipefail; cat > \"\$1\"; chmod 0640 \"\$1\"' _ $(printf '%q' "$STAGING_PATH")" \
  < "$NEW_COMPOSE_FILE"

ssh "${SSH_OPTS[@]}" "$TRUENAS_HOST" \
  "sudo -n python3 - $(printf '%q' "$TRUENAS_APP") $(printf '%q' "$TRUENAS_APP_DIR") $(printf '%q' "$STAGING_PATH") $(printf '%q' "$IMAGE") $(printf '%q' "$LISTEN_IP") $(printf '%q' "$LISTEN_PORT") $(printf '%q' "$PUBLIC_HOST") $(printf '%q' "$EXPECTED_INDEX_SHA")" \
  > "$VERIFY_JSON" <<'PY'
import hashlib, json, os, subprocess, sys, time, urllib.request
from truenas_api_client import Client

app_name, app_dir, staging_path, expected_image, listen_ip, listen_port, public_host, expected_index_sha = sys.argv[1:9]
compose_path = os.path.join(app_dir, "compose.yaml")
try:
    with open(staging_path, "r", encoding="utf-8") as fh:
        compose_text = fh.read()
    if not compose_text.strip():
        raise SystemExit("Empty compose payload")

    t_update_0 = time.monotonic()
    with Client() as c:
        c.call("app.update", app_name, {"custom_compose_config_string": compose_text}, job=True)
    t_update_ms = round((time.monotonic() - t_update_0) * 1000)

    os.chmod(staging_path, 0o640)
    os.replace(staging_path, compose_path)
finally:
    if os.path.exists(staging_path):
        try:
            os.remove(staging_path)
        except OSError:
            pass

# Poll until RUNNING, exact new image, and Docker (healthy).
t_wait_0 = time.monotonic()
deadline = time.monotonic() + 90.0
app_state = None
container_image = None
container_health = None
container_status = None

with Client() as c:
    while time.monotonic() < deadline:
        inst = c.call("app.get_instance", app_name)
        app_state = inst.get("state")
        cid = subprocess.check_output(
            ["docker", "ps", "-q", "--filter", f"label=com.docker.compose.project=ix-{app_name}"],
            text=True,
        ).strip().splitlines()
        if app_state == "RUNNING" and len(cid) == 1:
            info = json.loads(subprocess.check_output(["docker", "inspect", cid[0]], text=True))[0]
            container_image = info.get("Config", {}).get("Image")
            container_status = info.get("State", {}).get("Status")
            container_health = (info.get("State", {}).get("Health") or {}).get("Status")
            if container_image == expected_image and container_status == "running" and container_health == "healthy":
                break
        time.sleep(1.0)

t_wait_ms = round((time.monotonic() - t_wait_0) * 1000)

if app_state != "RUNNING" or container_image != expected_image or container_health != "healthy":
    raise SystemExit(
        f"Deployment did not converge healthy: state={app_state} image={container_image} "
        f"status={container_status} health={container_health}"
    )

base = f"http://{listen_ip}:{listen_port}"

# Check 1: GET /health -> 200 ok
with urllib.request.urlopen(urllib.request.Request(f"{base}/health"), timeout=10) as r:
    health_status = r.status
    health_body = r.read().decode("utf-8", errors="replace").strip()
if health_status != 200 or health_body != "ok":
    raise SystemExit(f"GET /health failed: status={health_status} body={health_body!r}")

# Check 2: GET / with live PUBLIC_URL Host header -> exact SHA-256 match against <SHA>:remote-app/index.html
req_root = urllib.request.Request(f"{base}/", headers={"Host": public_host})
with urllib.request.urlopen(req_root, timeout=10) as r:
    root_status = r.status
    root_bytes = r.read()
actual_index_sha = hashlib.sha256(root_bytes).hexdigest()
if root_status != 200 or actual_index_sha != expected_index_sha:
    raise SystemExit(
        f"GET / SHA-256 mismatch: status={root_status} actual={actual_index_sha} expected={expected_index_sha}"
    )

# Check 3: GET /api/tree using admin token read in-memory (NEVER printed).
with open(os.path.join(app_dir, "api.token"), "r", encoding="utf-8") as fh:
    admin_token = fh.read().strip()

tree_latencies_ms = []
tree_data = None
for _ in range(3):
    t0 = time.monotonic()
    req_tree = urllib.request.Request(
        f"{base}/api/tree",
        headers={"Host": public_host, "Authorization": f"Bearer {admin_token}"},
    )
    with urllib.request.urlopen(req_tree, timeout=15) as r:
        if r.status != 200:
            raise SystemExit(f"GET /api/tree failed with status {r.status}")
        tree_data = json.loads(r.read().decode("utf-8"))
    tree_latencies_ms.append(round((time.monotonic() - t0) * 1000, 1))

print(json.dumps({
    "appState": app_state,
    "containerImage": container_image,
    "containerStatus": container_status,
    "containerHealth": container_health,
    "healthCheck": f"{health_status} {health_body}",
    "indexSha256Match": True,
    "indexSha256": actual_index_sha,
    "entitiesCount": len(tree_data.get("entities") or []),
    "totalPages": tree_data.get("totalCount"),
    "unassignedPages": tree_data.get("unassignedCount"),
    "treeLatenciesMs": tree_latencies_ms,
    "updateJobMs": t_update_ms,
    "healthWaitMs": t_wait_ms,
}))
PY

T_APPLY_MS=$(( $(now_ms) - T_APPLY_0 ))
T_TOTAL_MS=$(( $(now_ms) - T_START ))

echo ""
echo "================ TrueNAS Deployment Summary ================"
echo "  webui commit:     ${SHORT_SHA} (${SHA})"
echo "  previous image:   ${PREV_IMAGE}"
echo "  deployed image:   ${IMAGE}"
echo "  truenas-apps SHA: ${TRUENAS_APPS_SHA:0:7} (${TRUENAS_APPS_SHA})"
echo "  compose backup:   ${BACKUP_ACTUAL}"
echo "  PUBLIC_URL:       ${PUBLIC_URL} (preserved verbatim)"
node -e '
const v = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
console.log(`  app state:        ${v.appState} (${v.containerStatus}, ${v.containerHealth})`);
console.log(`  GET /health:      ${v.healthCheck}`);
console.log(`  GET / SHA-256:    MATCH (${v.indexSha256.slice(0, 16)}…)`);
console.log(`  GET /api/tree:    200 OK (entities=${v.entitiesCount}, pages=${v.totalPages}, unassigned=${v.unassignedPages}, latency=${v.treeLatenciesMs.join(" / ")} ms)`);
console.log(`  app.update job:   ${(v.updateJobMs / 1000).toFixed(1)}s (healthy wait: ${(v.healthWaitMs / 1000).toFixed(1)}s)`);
' "$VERIFY_JSON"
if [[ "$TRANSFER_ACTION" == "legacy-stream" ]]; then
  echo "  transfer mode:    legacy-stream (zstd)"
  echo "  stage timings:    build(${BUILD_ACTION})=$(fmt_sec "$T_BUILD_MS") | inspect=$(fmt_sec "$T_PREP_MS") | legacy-stream=$(fmt_sec "$T_STREAM_MS") | git-sync=$(fmt_sec "$T_SYNC_MS") | apply+verify=$(fmt_sec "$T_APPLY_MS")"
else
  echo "  transfer mode:    ${TRANSFER_ACTION}${RSYNC_TRANSFERRED:+ (rsync transferred ${RSYNC_TRANSFERRED})}"
  echo "  stage timings:    build(${BUILD_ACTION})=$(fmt_sec "$T_BUILD_MS") | local-push=$(fmt_sec "$T_PUSH_MS") | rsync=$(fmt_sec "$T_RSYNC_MS") | tn-pull=$(fmt_sec "$T_TNPULL_MS") | git-sync=$(fmt_sec "$T_SYNC_MS") | apply+verify=$(fmt_sec "$T_APPLY_MS") | total=$(fmt_sec "$T_TOTAL_MS")"
fi
echo "  total elapsed:    $(fmt_sec "$T_TOTAL_MS")"
echo "============================================================"
