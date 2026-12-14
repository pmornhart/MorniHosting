#!/usr/bin/env bash
# GitHub-Token für das private Repo – von update.sh, install.sh und dem Wächter benutzt (läuft als root).
#
#   github-token.sh take <Datenordner> <.env>   Token, den jemand im Panel eingetragen hat (update/github-token
#                                               im Datenordner), in die .env übernehmen und die Datei löschen
#   github-token.sh save <.env>                 Token aus MH_GITHUB_TOKEN oder GH_TOKEN in die .env schreiben
#   github-token.sh git <.env> <git-Befehl…>    git mit dem Token aus der .env aufrufen
#
# Der Token steht als MH_GITHUB_TOKEN in der .env (wie alle Geheimnisse). Erlaubt sind nur Buchstaben, Ziffern
# und "_" (so sehen GitHub-Tokens aus) – so kann nichts Fremdes in die .env oder in einen Befehl rutschen.
# git bekommt ihn über Umgebungsvariablen, nie auf der Befehlszeile (die sähe jeder mit "ps").
set -euo pipefail

TOKEN_RE='^[A-Za-z0-9_]{20,255}$'
HANDOFF="update/github-token"
# Längster Token, den GitHub vergibt, und etwas Luft.
MAX_BYTES=300
# Ab dieser git-Fassung gibt es GIT_CONFIG_COUNT (Debian 12 hat 2.39).
GIT_ENV_CONFIG="2.31"

valid() { [[ "$1" =~ ${TOKEN_RE} ]]; }

# Token aus der .env (leer, wenn keiner oder kein gültiger drinsteht).
from_env_file() {
  local value
  value="$(grep -m1 '^MH_GITHUB_TOKEN=' "$1" 2>/dev/null | cut -d= -f2- | tr -d '"'"'"'\r' || true)"
  if valid "${value}"; then printf '%s' "${value}"; fi
}

# Schreibt den Token in die .env: vorhandene Zeile ersetzen, sonst anhängen. Rechte der Datei bleiben.
write_env() {
  local env_file="$1" token="$2"
  valid "${token}" || return 1
  [[ -f "${env_file}" ]] || { : >"${env_file}" && chmod 600 "${env_file}"; }
  if grep -q '^MH_GITHUB_TOKEN=' "${env_file}"; then
    sed -i "s|^MH_GITHUB_TOKEN=.*|MH_GITHUB_TOKEN=${token}|" "${env_file}"
  else
    [[ -s "${env_file}" && -n "$(tail -c1 "${env_file}")" ]] && printf '\n' >>"${env_file}"
    printf 'MH_GITHUB_TOKEN=%s\n' "${token}" >>"${env_file}"
  fi
}

take() {
  local volume="$1" env_file="$2" file token
  file="${volume}/${HANDOFF}"
  # Nur eine echte Datei, nie einem Link folgen (der Datenordner gehört dem Panel, das hier root ist).
  [[ -f "${file}" && ! -L "${file}" ]] || return 0
  token="$(head -c "${MAX_BYTES}" "${file}" | tr -d '\r\n')"
  rm -f "${file}"
  if write_env "${env_file}" "${token}"; then
    echo "GitHub-Token aus dem Panel übernommen"
  else
    echo "Im Panel eingetragener GitHub-Token ist ungültig – nicht übernommen" >&2
  fi
}

git_new_enough() {
  local version
  version="$(git --version | awk '{ print $3 }')"
  [[ "$(printf '%s\n%s\n' "${GIT_ENV_CONFIG}" "${version}" | sort -V | head -1)" == "${GIT_ENV_CONFIG}" ]]
}

run_git() {
  local env_file="$1" token header
  shift
  token="$(from_env_file "${env_file}")"
  [[ -n "${token}" ]] || token="${MH_GITHUB_TOKEN:-${GH_TOKEN:-}}"
  export GIT_TERMINAL_PROMPT=0
  if ! valid "${token}"; then
    exec git "$@"
  fi
  # GitHub nimmt den Token als Passwort (Benutzername egal) – wie actions/checkout.
  header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "${token}" | base64 -w0)"
  if git_new_enough; then
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" GIT_CONFIG_VALUE_0="${header}" \
      exec git "$@"
  fi
  exec git -c "http.https://github.com/.extraheader=${header}" "$@"
}

case "${1:-}" in
  take) take "${2:?Datenordner fehlt}" "${3:?.env fehlt}" ;;
  save) write_env "${2:?.env fehlt}" "${MH_GITHUB_TOKEN:-${GH_TOKEN:-}}" ;;
  git)
    env_file="${2:?.env fehlt}"
    shift 2
    run_git "${env_file}" "$@"
    ;;
  *)
    echo "Benutzung: github-token.sh take <Datenordner> <.env> | save <.env> | git <.env> <git-Befehl…>" >&2
    exit 2
    ;;
esac
