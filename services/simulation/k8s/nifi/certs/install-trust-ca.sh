#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Installs the FACIS local test CA into the operating system trust store so
# browsers trust https://localhost:8443 natively, with no per-browser setup.
# The CA is generated per machine by ./generate-local-certs.sh; its key is
# never committed, and the CA is name-constrained to localhost.
# Usage: ./generate-local-certs.sh && ./install-trust-ca.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CA_CRT="${SCRIPT_DIR}/generated/local-test-ca.crt"
CA_NAME="facis-local-test-ca"

if [[ ! -f "${CA_CRT}" ]]; then
  echo "ERROR: ${CA_CRT} not found. Run ./generate-local-certs.sh first." >&2
  exit 1
fi

OS="$(uname -s)"
case "${OS}" in
  Linux)
    if command -v update-ca-certificates >/dev/null 2>&1; then
      echo "Installing CA into the system trust store (Debian/Ubuntu)..."
      sudo cp "${CA_CRT}" "/usr/local/share/ca-certificates/${CA_NAME}.crt"
      sudo update-ca-certificates
    elif command -v update-ca-trust >/dev/null 2>&1; then
      echo "Installing CA into the system trust store (RHEL/Fedora)..."
      sudo cp "${CA_CRT}" "/etc/pki/ca-trust/source/anchors/${CA_NAME}.crt"
      sudo update-ca-trust extract
    else
      echo "ERROR: no supported system trust store tool found (update-ca-certificates / update-ca-trust)" >&2
      exit 1
    fi
    # Firefox and Chromium on Linux read their own NSS database, not the
    # system store: add the CA there too when certutil is available.
    if command -v certutil >/dev/null 2>&1; then
      NSSDB="sql:${HOME}/.pki/nssdb"
      mkdir -p "${HOME}/.pki/nssdb"
      if certutil -L -d "${NSSDB}" -n "${CA_NAME}" >/dev/null 2>&1; then
        echo "CA already present in the NSS database, refreshing it..."
        certutil -D -d "${NSSDB}" -n "${CA_NAME}" 2>/dev/null || true
      fi
      certutil -A -d "${NSSDB}" -t "C,," -n "${CA_NAME}" -i "${CA_CRT}"
      echo "CA installed into the NSS database (${NSSDB})."
    else
      echo "NOTE: certutil not found; Firefox/Chromium on Linux will still warn."
      echo "      Install libnss3-tools and re-run this script to cover them."
    fi
    ;;
  Darwin)
    echo "Installing CA into the macOS system keychain..."
    # remove a previous install of the same CA first, so re-running does not
    # stack duplicate certificates
    sudo security delete-certificate -c "FACIS local test CA" /Library/Keychains/System.keychain 2>/dev/null || true
    sudo security add-trusted-cert -d -r trustRoot \
      -k /Library/Keychains/System.keychain "${CA_CRT}"
    ;;
  MINGW*|MSYS*|CYGWIN*)
    echo "Installing CA into the Windows root store..."
    certutil -addstore -f Root "${CA_CRT}"
    ;;
  *)
    echo "ERROR: unsupported OS ${OS}" >&2
    exit 1
    ;;
esac

echo "Done. Restart your browser, then open https://localhost:8443/nifi/"
