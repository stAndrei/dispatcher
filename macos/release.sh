#!/bin/bash
# Package and sign locally. Never upload a build or change the public feed.
set -euo pipefail
cd "$(dirname "$0")/.."
key=$(realpath "${SPARKLE_PRIVATE_KEY_FILE:?Укажите путь к файлу ключа Sparkle вне проекта}")
unset SPARKLE_PRIVATE_KEY_FILE
[[ -f "$key" && $key != "$PWD/"* ]] || { echo "Храните ключ вне проекта." >&2; exit 1; }
python3 -I scripts/product.py verify >&2
macos/bundle.sh >&2
app="$PWD/target/macos/Dispatcher.app"
sign="$PWD/target/macos/bin/sign_update"
plist="$app/Contents/Info.plist"
version=$(plutil -extract CFBundleVersion raw "$plist")
minimum=$(plutil -extract LSMinimumSystemVersion raw "$plist")
identifier=$(plutil -extract CFBundleIdentifier raw "$plist")
public=$(plutil -extract SUPublicEDKey raw "$plist")
out="$PWD/target/releases/v$version"
asset="Dispatcher-$version.zip"
url="https://github.com/stAndrei/dispatcher/releases/download/v$version/$asset"
mkdir -p target/releases
stage=$(mktemp -d "$PWD/target/releases/stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/assets"
zip="$stage/assets/$asset"
feed="$stage/assets/appcast.xml"
ditto -c -k --keepParent --norsrc "$app" "$zip"
signature=$("$sign" --ed-key-file "$key" -p "$zip")
# Check against the actual installed public key as well as Sparkle's verifier.
swift -module-cache-path "$PWD/target/swift-cache" - "$zip" "$public" "$signature" <<'SWIFT'
import CryptoKit
import Foundation
let args = CommandLine.arguments
let bytes = try Data(contentsOf: URL(fileURLWithPath: args[1]))
guard let raw = Data(base64Encoded: args[2]), let signature = Data(base64Encoded: args[3]),
      let key = try? Curve25519.Signing.PublicKey(rawRepresentation: raw),
      key.isValidSignature(signature, for: bytes) else {
    FileHandle.standardError.write(Data("Ключ подписи не соответствует ключу приложения.\n".utf8))
    exit(1)
}
SWIFT
"$sign" --ed-key-file "$key" --verify "$zip" "$signature"

# One full archive per release. No delta files or per-machine archive cache.
hardware=""
if [[ $(uname -m) == arm64 ]]; then
    hardware='<sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>'
fi
cat > "$feed" <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Dispatcher</title>
    <sparkle:bundleIdentifier>$identifier</sparkle:bundleIdentifier>
    <item>
      <title>Dispatcher $version</title>
      <pubDate>$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')</pubDate>
      <sparkle:version>$version</sparkle:version>
      <sparkle:shortVersionString>$version</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>$minimum</sparkle:minimumSystemVersion>
      $hardware
      <enclosure url="$url" length="$(stat -f %z "$zip")" type="application/octet-stream" sparkle:edSignature="$signature"/>
    </item>
  </channel>
</rss>
XML
"$sign" --ed-key-file "$key" "$feed"
"$sign" --ed-key-file "$key" --verify "$feed"
xmllint --noout "$feed"
(cd "$stage/assets" && shasum -a 256 "$asset" > "$asset.sha256")
# Check the actual release, not only the source tree.
deny=$(git config --local --get dispatcher.denyFile || true)
args=(--worktree --archive "$zip")
if [[ -n "$deny" ]]; then args+=(--deny-file "$deny"); fi
python3 -I scripts/privacy.py "${args[@]}" >&2
python3 -I scripts/product.py verify >&2
if [[ -d "$out" ]]; then mv "$out" "$stage/previous"; fi
mv "$stage/assets" "$out"
echo "$out"
