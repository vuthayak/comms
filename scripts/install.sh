#!/bin/sh
# Install the latest comms CLI, or a specific release, on macOS or Linux.
#
#   curl -fsSL https://raw.githubusercontent.com/vuthayak/comms/main/scripts/install.sh | sh
#   sh install.sh --version v0.3.1
#
# Needs Node.js 24 or newer, npm, curl and shasum or sha256sum.
# COMMS_RELEASES_API and COMMS_RELEASES_DOWNLOAD override the GitHub URLs
# (used by tests and mirrors).
set -eu

repo="vuthayak/comms"
api="${COMMS_RELEASES_API:-https://api.github.com/repos/$repo/releases/latest}"
download="${COMMS_RELEASES_DOWNLOAD:-https://github.com/$repo/releases/download}"
version=""

usage() {
  cat <<'EOF'
Install the comms CLI from a GitHub release.

Usage:
  install.sh [--version <tag>]

  --version <tag>   Install a specific release, for example v0.3.1.
                    Without it, the latest published release is used.
  --help            Show this help.

Needs Node.js 24 or newer, npm and curl.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version|-v)
      if [ $# -lt 2 ] || [ -z "$2" ]; then
        echo "install.sh: --version needs a release tag, for example v0.3.1." >&2
        exit 2
      fi
      version="$2"
      shift 2
      ;;
    --version=*)
      version="${1#*=}"
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

for tool in node npm curl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "install.sh: $tool is required. Install Node.js 24 or newer (which includes npm) and curl." >&2
    exit 1
  fi
done

if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  echo "install.sh: comms needs Node.js 24 or newer; found $(node --version)." >&2
  exit 1
fi

if [ -z "$version" ]; then
  latest="$(curl -fsSL "$api")" || {
    echo "install.sh: could not look up the latest release. Check your network, or pass --version <tag> and see https://github.com/$repo/releases." >&2
    exit 1
  }
  version="$(printf '%s' "$latest" | node -e '
    let text = "";
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => {
      let tag;
      try { tag = JSON.parse(text).tag_name; } catch {}
      if (typeof tag !== "string" || !tag) process.exit(1);
      process.stdout.write(tag);
    });
  ')" || {
    echo "install.sh: the latest release response had no tag. Pass --version <tag> and see https://github.com/$repo/releases." >&2
    exit 1
  }
fi

version="${version#v}"
case "$version" in
  ""|*[!0-9A-Za-z.+-]*)
    echo "install.sh: invalid version: $version" >&2
    exit 2
    ;;
esac

tag="v$version"
file="comms-$version.tgz"
base="$download/$tag"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT INT TERM

echo "Downloading $file from $base ..."
curl -fsSL "$base/$file" -o "$work/$file" || {
  echo "install.sh: could not download $file. Check that release $tag exists at https://github.com/$repo/releases." >&2
  exit 1
}

if curl -fsSL "$base/SHA256SUMS" -o "$work/SHA256SUMS" 2>/dev/null; then
  expected="$(awk -v f="$file" '$2 == f { print $1 }' "$work/SHA256SUMS")"
  if [ -n "$expected" ]; then
    if command -v shasum >/dev/null 2>&1; then
      (cd "$work" && printf '%s  %s\n' "$expected" "$file" | shasum -a 256 -c - >/dev/null) || {
        echo "install.sh: checksum mismatch for $file. Not installing." >&2
        exit 1
      }
    elif command -v sha256sum >/dev/null 2>&1; then
      (cd "$work" && printf '%s  %s\n' "$expected" "$file" | sha256sum -c - >/dev/null) || {
        echo "install.sh: checksum mismatch for $file. Not installing." >&2
        exit 1
      }
    else
      echo "install.sh: no shasum or sha256sum found; skipping checksum check." >&2
    fi
  else
    echo "install.sh: $file is not listed in SHA256SUMS; skipping checksum check." >&2
  fi
else
  echo "install.sh: release $tag has no SHA256SUMS; skipping checksum check." >&2
fi

npm install --global --no-audit --no-fund "$work/$file"
comms --version
