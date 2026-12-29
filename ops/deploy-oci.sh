#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="${1:?source directory required}"
APP_SHA="${2:?application commit required}"
ENV_JSON="${3:?temporary JSON environment file required}"
NODE_BIN="${4:?Node executable required}"

APP=mocktest-node-author
APP_USER=mocktest
ROOT="/opt/mocktest/${APP}"
RELEASES="${ROOT}/releases"
RELEASE="${RELEASES}/${APP_SHA}"
ENV_FILE="/etc/mocktest/${APP}.env"
UNIT="/etc/systemd/system/${APP}.service"

if [[ "$(id -u)" -ne 0 ]]; then echo 'Must run through sudo as root.' >&2; exit 1; fi
if [[ ! -f "${SOURCE_DIR}/package.json" || ! -d "${SOURCE_DIR}/node_modules" ]]; then
  echo 'Source must contain package.json and installed production dependencies.' >&2
  exit 1
fi
if [[ ! -x "${NODE_BIN}" || ! -f "${ENV_JSON}" ]]; then echo 'Node executable or environment input is missing.' >&2; exit 1; fi
if ! getent passwd "${APP_USER}" >/dev/null; then
  useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin "${APP_USER}"
fi

install -d -o root -g "${APP_USER}" -m 0750 "${ROOT}" "${RELEASES}" /etc/mocktest
if [[ ! -d "${RELEASE}" ]]; then
  install -d -o root -g "${APP_USER}" -m 0750 "${RELEASE}"
  cp -a "${SOURCE_DIR}/." "${RELEASE}/"
  chown -R root:"${APP_USER}" "${RELEASE}"
  find "${RELEASE}" -type d -exec chmod 0750 {} +
  find "${RELEASE}" -type f -exec chmod 0640 {} +
fi

ENV_TMP="$(mktemp /etc/mocktest/${APP}.env.XXXXXX)"
trap 'rm -f "${ENV_TMP}"' EXIT
"${NODE_BIN}" --input-type=module - "${ENV_JSON}" >"${ENV_TMP}" <<'NODE'
import fs from 'node:fs'
const values = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
for (const [key, value] of Object.entries(values)) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid systemd environment value: ${key}`)
  }
  // systemd EnvironmentFile uses double-quoted values and backslash escapes.
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')
  process.stdout.write(`${key}="${escaped}"\n`)
}
NODE
chown root:"${APP_USER}" "${ENV_TMP}"
chmod 0640 "${ENV_TMP}"
mv -f "${ENV_TMP}" "${ENV_FILE}"

cat >"${UNIT}" <<UNIT
[Unit]
Description=MockTest Node author API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${ROOT}/current
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} src/index.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/mocktest/${APP}
UMask=0027

[Install]
WantedBy=multi-user.target
UNIT
install -d -o "${APP_USER}" -g "${APP_USER}" -m 0750 "/var/lib/mocktest/${APP}"
chmod 0644 "${UNIT}"
systemctl daemon-reload
systemctl enable "${APP}.service"

OLD_TARGET="$(readlink -f "${ROOT}/current" 2>/dev/null || true)"
ln -sfn "${RELEASE}" "${ROOT}/current.next"
mv -Tf "${ROOT}/current.next" "${ROOT}/current"
if ! systemctl restart "${APP}.service"; then
  if [[ -n "${OLD_TARGET}" ]]; then ln -sfn "${OLD_TARGET}" "${ROOT}/current"; fi
  systemctl restart "${APP}.service" || true
  echo 'Service restart failed; restored the previous release when available.' >&2
  exit 1
fi
systemctl is-active --quiet "${APP}.service"
