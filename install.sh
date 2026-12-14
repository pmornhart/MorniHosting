#!/usr/bin/env bash
# MorniHosting – Installation auf Debian/Ubuntu (auch im Proxmox-LXC oder in einer VM).
#
# Das Repo ist privat – mit GitHub-Token (fragt danach, ohne ihn anzuzeigen):
#   read -rsp 'GitHub-Token: ' GH_TOKEN && echo && export GH_TOKEN && f="$(mktemp)" && curl -fsSL -K <([ -z "$GH_TOKEN" ] || printf 'header = "Authorization: Bearer %s"\n' "$GH_TOKEN") -H 'Accept: application/vnd.github.raw+json' -o "$f" 'https://api.github.com/repos/pmornhart/MorniHosting/contents/install.sh?ref=main' && bash "$f"
#
# Der Token (GH_TOKEN oder MH_GITHUB_TOKEN) landet als MH_GITHUB_TOKEN in der .env; damit holen Updates den Code.
#
# Was passiert: Docker wird installiert (falls nötig), das Panel landet in /opt/mornihosting,
# eine .env mit zufälligem Geheimnis wird angelegt, das Panel startet, und der Host-Updater
# wird eingerichtet (Update-Knopf im Panel, Befehl `update` auf der Konsole).
#
# Verfasst mit Claude 🤖

set -Eeuo pipefail

# Versionsnummer: jedes Update auf dem Branch zählt eins hoch, eine Ziffer pro Stelle (Update 84 = v0.8.4,
# nach v0.0.9 kommt v0.1.0). Dahinter der Commit, damit das Panel Updates erkennt: v0.8.4-0-gb886c33.
mh_version() {
  local n sha
  n="$(git rev-list --count --first-parent HEAD 2>/dev/null)" || { echo dev; return; }
  sha="$(git rev-parse --short HEAD 2>/dev/null)" || { echo dev; return; }
  printf 'v%d.%d.%d-0-g%s\n' $((n / 100)) $((n / 10 % 10)) $((n % 10)) "${sha}"
}

INSTALL_DIR="${MH_INSTALL_DIR:-/opt/mornihosting}"
REPO_URL="${MH_REPO_URL:-https://github.com/pmornhart/MorniHosting.git}"
BRANCH="${MH_BRANCH:-main}"
GITHUB_TOKEN_VALUE="${MH_GITHUB_TOKEN:-${GH_TOKEN:-}}"
VOLUME_NAME="mornihosting-data"
PANEL_UID=1000

GN=$'\e[32m'
YW=$'\e[33m'
RD=$'\e[31m'
BL=$'\e[36m'
CL=$'\e[0m'

msg_info() { printf ' %s…%s %s\n' "${YW}" "${CL}" "$1"; }
# git mit dem GitHub-Token (privates Repo). Vor dem ersten Klonen gibt es scripts/github-token.sh noch nicht,
# darum hier dieselbe Regel: Token über Umgebungsvariablen, nie auf der Befehlszeile.
git_with_token() {
  export GIT_TERMINAL_PROMPT=0
  if [[ ! "${GITHUB_TOKEN_VALUE}" =~ ^[A-Za-z0-9_]{20,255}$ ]]; then
    git "$@"
    return
  fi
  local header version
  header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "${GITHUB_TOKEN_VALUE}" | base64 -w0)"
  version="$(git --version | awk '{ print $3 }')"
  # GIT_CONFIG_COUNT kennt git erst ab 2.31 (Debian 12: 2.39); ältere bekommen es als -c.
  if [[ "$(printf '2.31\n%s\n' "${version}" | sort -V | head -1)" == "2.31" ]]; then
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" GIT_CONFIG_VALUE_0="${header}" git "$@"
  else
    git -c "http.https://github.com/.extraheader=${header}" "$@"
  fi
}

msg_ok() { printf ' %s✔%s %s\n' "${GN}" "${CL}" "$1"; }
msg_error() { printf ' %s✖%s %s\n' "${RD}" "${CL}" "$1" >&2; }

trap 'msg_error "Abgebrochen in Zeile ${LINENO}. Details stehen oben."' ERR

if [[ "${EUID}" -ne 0 ]]; then
  msg_error "Bitte als root starten (z. B. mit sudo)."
  exit 1
fi
if ! command -v apt-get >/dev/null 2>&1; then
  msg_error "Dieses Skript ist für Debian und Ubuntu. Auf anderen Systemen: siehe README (Docker Compose)."
  exit 1
fi

printf '\n %sMorniHosting%s – Minecraft-Server einfach selbst hosten\n\n' "${BL}" "${CL}"

msg_info "Pakete werden installiert"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl git ca-certificates openssl >/dev/null
msg_ok "Pakete installiert"

if ! command -v docker >/dev/null 2>&1; then
  msg_info "Docker wird installiert (offizielles Skript von get.docker.com)"
  curl -fsSL https://get.docker.com | sh >/dev/null
  systemctl enable --now docker >/dev/null 2>&1 || true
  msg_ok "Docker installiert"
else
  msg_ok "Docker ist schon da"
fi
if ! docker compose version >/dev/null 2>&1; then
  msg_info "Docker-Compose-Plugin wird installiert"
  apt-get install -y -qq docker-compose-plugin >/dev/null
  msg_ok "Docker Compose installiert"
fi

if [[ -d "${INSTALL_DIR}/.git" ]]; then
  msg_info "Vorhandene Installation wird aktualisiert"
  [[ -n "${GITHUB_TOKEN_VALUE}" ]] ||
    GITHUB_TOKEN_VALUE="$(grep -m1 '^MH_GITHUB_TOKEN=' "${INSTALL_DIR}/.env" 2>/dev/null | cut -d= -f2- || true)"
  git_with_token -C "${INSTALL_DIR}" pull --ff-only --quiet
else
  msg_info "MorniHosting wird nach ${INSTALL_DIR} geladen"
  if ! git_with_token clone --quiet --branch "${BRANCH}" "${REPO_URL}" "${INSTALL_DIR}"; then
    msg_error "GitHub hat den Code nicht herausgegeben. Das Repo ist privat: mit GH_TOKEN=<GitHub-Token> starten (siehe oben im Skript)."
    exit 1
  fi
fi
msg_ok "Dateien liegen in ${INSTALL_DIR}"
cd "${INSTALL_DIR}"

LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
if [[ ! -f .env ]]; then
  msg_info "Einstellungen (.env) werden angelegt"
  TIMEZONE="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  cp .env.example .env
  sed -i "s|^MH_SECRET=.*|MH_SECRET=$(openssl rand -hex 32)|" .env
  sed -i "s|^MH_LAN_IP=.*|MH_LAN_IP=${LAN_IP}|" .env
  sed -i "s|^TZ=.*|TZ=${TIMEZONE:-Europe/Berlin}|" .env
  chmod 600 .env
  msg_ok ".env angelegt (mit zufälligem Geheimnis)"
else
  msg_ok ".env ist schon da und bleibt unverändert"
fi
if [[ -n "${GITHUB_TOKEN_VALUE}" ]] && MH_GITHUB_TOKEN="${GITHUB_TOKEN_VALUE}" bash scripts/github-token.sh save .env; then
  msg_ok "GitHub-Token in der .env gespeichert (für Updates)"
fi
if NB_API="$(bash scripts/netbird-env.sh)" && [[ -n "${NB_API}" ]]; then
  msg_ok "NetBird-Server dieses Rechners: ${NB_API}"
fi

msg_info "Panel wird gestartet (das erste Mal dauert es etwas)"
# Gebaut wird aus dem geladenen Code (main), damit Updates genau diesem Stand folgen. Ein fertiges Image
# (ghcr.io) nur, wenn in der .env ausdrücklich MH_IMAGE_TAG steht.
if grep -q '^MH_IMAGE_TAG=' .env; then
  docker compose pull --quiet panel
  docker compose up -d --quiet-pull >/dev/null
else
  MH_BUILD_VERSION="$(mh_version)" docker compose up -d --build >/dev/null
  # Hytale hat kein offizielles Image: das kleine Rezept aus images/hytale wird mitgebaut.
  docker build --quiet -t ghcr.io/pmornhart/mornihosting-hytale:latest images/hytale >/dev/null || true
fi
msg_ok "Panel läuft"

msg_info "Host-Updater wird eingerichtet"
VOLUME_DIR="$(docker volume inspect -f '{{ .Mountpoint }}' "${VOLUME_NAME}")"
mkdir -p "${VOLUME_DIR}/update"
printf '{"installedAt":"%s","installDir":"%s"}\n' "$(date -Iseconds)" "${INSTALL_DIR}" >"${VOLUME_DIR}/update/agent.json"
chown -R "${PANEL_UID}:${PANEL_UID}" "${VOLUME_DIR}/update"

cat >/etc/systemd/system/mornihosting-update.path <<UNIT
[Unit]
Description=MorniHosting: Update starten, wenn das Panel darum bittet

[Path]
PathExists=${VOLUME_DIR}/update/request.json
Unit=mornihosting-update.service

[Install]
WantedBy=multi-user.target
UNIT

cat >/etc/systemd/system/mornihosting-update.service <<UNIT
[Unit]
Description=MorniHosting aktualisieren
After=docker.service

[Service]
Type=oneshot
ExecStart=${INSTALL_DIR}/update.sh --from-panel
UNIT

systemctl daemon-reload
systemctl enable --now mornihosting-update.path >/dev/null 2>&1
chmod +x "${INSTALL_DIR}/update.sh"
if [[ ! -e /usr/bin/update || -L /usr/bin/update ]]; then
  ln -sf "${INSTALL_DIR}/update.sh" /usr/bin/update
fi
msg_ok "Updates per Knopf im Panel oder mit dem Befehl: update"

# DDoS-Schutz: Das Panel schreibt nur an/aus, die Firewall-Regeln setzt scripts/ddos-guard.sh als root.
msg_info "DDoS-Schutz wird eingerichtet (eingeschaltet wird er im Panel)"
chmod +x "${INSTALL_DIR}/scripts/ddos-guard.sh"
"${INSTALL_DIR}/scripts/ddos-guard.sh" install >/dev/null
msg_ok "DDoS-Schutz bereit: Admin-Bereich → DDoS-Schutz"

# MorniHosting-Wächter: prüft jede Minute NetBird, DNS, Docker, Panel und Platz und repariert selbst.
chmod +x "${INSTALL_DIR}/scripts/guard.sh"
"${INSTALL_DIR}/scripts/guard.sh" install >/dev/null && msg_ok "Wächter läuft (prüft jede Minute)"

PORT="$(grep -E '^MH_PANEL_PORT=' .env | cut -d= -f2)"
printf '\n %s🎉 Fertig!%s Öffne im Browser: %shttp://%s:%s%s\n' "${GN}" "${CL}" "${BL}" "${LAN_IP:-<IP>}" "${PORT:-8080}" "${CL}"
printf '    Der Einrichtungs-Assistent führt dich durch die ersten Schritte.\n\n'
