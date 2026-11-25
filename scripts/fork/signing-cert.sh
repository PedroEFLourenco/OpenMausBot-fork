#!/bin/zsh
# Creates the self-signed code-signing certificate "OpenMausBot Fork" in your login keychain, once.
# Builds signed with it keep one identity, so macOS keeps Screen Recording, Accessibility and microphone grants
# between updates. The certificate never leaves this Mac.
set -euo pipefail

NAME="OpenMausBot Fork"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

if security find-identity -p codesigning "$KEYCHAIN" | grep -q "\"$NAME\""; then
  echo "The \"$NAME\" signing identity is already in your login keychain."
else
  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  cat > "$WORK/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$WORK/key.pem" -out "$WORK/cert.pem" -config "$WORK/cert.cnf" 2>/dev/null
  PASSWORD=$(openssl rand -hex 16)
  LEGACY=()
  if openssl version | grep -q "^OpenSSL 3"; then LEGACY=(-legacy); fi
  openssl pkcs12 -export "${LEGACY[@]}" -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -name "$NAME" -out "$WORK/identity.p12" -passout "pass:$PASSWORD"
  security import "$WORK/identity.p12" -k "$KEYCHAIN" -P "$PASSWORD" -T /usr/bin/codesign >/dev/null
  echo "Created the \"$NAME\" signing identity in your login keychain."
fi

PROBE=$(mktemp -d)
cp /usr/bin/true "$PROBE/probe"
if codesign --force --sign "$NAME" "$PROBE/probe" 2>"$PROBE/error"; then
  echo "Signing works."
else
  echo "macOS needs your login password once so codesign may use the key without asking. Run:" >&2
  echo "  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -D \"$NAME\" -t private \"$KEYCHAIN\"" >&2
  cat "$PROBE/error" >&2
  rm -rf "$PROBE"
  exit 1
fi
rm -rf "$PROBE"
