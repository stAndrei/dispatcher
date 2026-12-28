#!/bin/bash
# Build a self-contained app. This command never installs or starts it.
set -euo pipefail
cd "$(dirname "$0")/.."
unset SPARKLE_PRIVATE_KEY_FILE

version=$(awk -F '"' '/^version *=/ {print $2; exit}' Cargo.toml)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Проверьте версию в Cargo.toml." >&2; exit 1; }
public=${SPARKLE_PUBLIC_KEY:-$(cat macos/sparkle.pub)}
[[ $public =~ ^[A-Za-z0-9+/]{43}=$ ]] || { echo "Нужен открытый ключ Sparkle в Base64." >&2; exit 1; }

# Re-extract only from a verified archive. The SDK and its helpers stay in target/.
sdk_version=2.11.1
SHA256='d1ab0b72bb04127d1bc3c530a65521a69399149c772d18937e4b5a18a73ade98'
sdk="$PWD/target/Sparkle-$sdk_version"
output="$PWD/target/macos"
mkdir -p "$sdk" "$output"
stage=$(mktemp -d "$output/stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
if [[ ! -f "$sdk/cache.tar.xz" ]]; then
    curl --silent --show-error --fail --location --proto '=https' --retry 2 \
        "https://github.com/sparkle-project/Sparkle/releases/download/$sdk_version/Sparkle-$sdk_version.tar.xz" \
        --output "$stage/sparkle.tar.xz"
    mv "$stage/sparkle.tar.xz" "$sdk/cache.tar.xz"
fi
echo "$SHA256  $sdk/cache.tar.xz" | shasum -a 256 --check >&2
tar -xJf "$sdk/cache.tar.xz" -C "$stage" ./Sparkle.framework ./LICENSE ./bin

# Keep source and dependency paths out of the distributed binaries.
minimum=13.0
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$PWD=/source"$'\037'"--remap-path-prefix=$HOME=/user"
host=$(rustc -vV | awk '/^host:/ {print $2}')
cargo build --release --locked --bin dispatcher --target "$host" --target-dir target >&2
app="$stage/Dispatcher.app"
contents="$app/Contents"
mkdir -p "$contents"/{MacOS,Frameworks,Resources}
cp "target/$host/release/dispatcher" "$contents/MacOS/dispatcher"
swift -module-cache-path "$PWD/target/swift-cache" macos/Icon.swift "$stage/Dispatcher.iconset"
iconutil -c icns "$stage/Dispatcher.iconset" -o "$contents/Resources/Dispatcher.icns"
cp "$stage/LICENSE" "$contents/Resources/Sparkle-LICENSE.txt"
swiftc -swift-version 6 -O -target "$(uname -m)-apple-macosx$minimum" \
    -module-cache-path "$PWD/target/swift-cache" -file-prefix-map "$PWD=/source" \
    -F "$stage" -framework Sparkle -Xlinker -rpath -Xlinker '@executable_path/../Frameworks' \
    macos/main.swift macos/Server.swift macos/Voice.swift -o "$contents/MacOS/DispatcherDesktop"
mv "$stage/Sparkle.framework" "$contents/Frameworks/"

plist="$contents/Info.plist"
plutil -create xml1 "$plist"
set_key() { plutil -insert "$1" "-$2" "$3" "$plist"; }
set_key CFBundlePackageType string APPL
set_key CFBundleIdentifier string io.github.standrei.dispatcher
plutil -insert CFBundleURLTypes -json '[{"CFBundleTypeRole":"Viewer","CFBundleURLName":"io.github.standrei.dispatcher.calendar","CFBundleURLSchemes":["standrei-dispatcher"]}]' "$plist"
set_key CFBundleExecutable string DispatcherDesktop
set_key CFBundleName string Dispatcher
set_key CFBundleDisplayName string Dispatcher
set_key CFBundleIconFile string Dispatcher.icns
set_key CFBundleDevelopmentRegion string ru
set_key CFBundleShortVersionString string "$version"
set_key CFBundleVersion string "$version"
set_key LSMinimumSystemVersion string "$minimum"
set_key NSMicrophoneUsageDescription string "Микрофон нужен для диктовки поручений и голосовых вопросов в чате дела."
set_key NSSpeechRecognitionUsageDescription string "Dispatcher преобразует речь в текст. Если локальное распознавание недоступно, звук может обрабатывать Apple."
set_key NSAppTransportSecurity json '{"NSAllowsLocalNetworking":true}'
set_key SUFeedURL string https://standrei.github.io/dispatcher/appcast.xml
set_key SUPublicEDKey string "$public"
set_key SURequireSignedFeed bool YES
set_key SUVerifyUpdateBeforeExtraction bool YES
set_key SURequireFeedBundleIdentifier bool YES
set_key SUAllowsPackageUpdates bool NO
set_key SUEnableAutomaticChecks bool YES
set_key SUAutomaticallyUpdate bool YES
set_key SUScheduledCheckInterval integer 86400
plutil -lint "$plist" >&2

identity=${CODESIGN_IDENTITY:--}
sign=(codesign --force --sign "$identity")
if [[ $identity == - ]]; then
    sign+=(--timestamp=none)
else
    sign+=(--options runtime --timestamp)
fi
framework="$contents/Frameworks/Sparkle.framework"
for helper in "$framework"/XPCServices/*.xpc "$framework/Autoupdate" "$framework/Updater.app"; do
    "${sign[@]}" --preserve-metadata=entitlements "$helper"
done
"${sign[@]}" "$framework"
"${sign[@]}" "$contents/MacOS/dispatcher"
"${sign[@]}" "$app"
codesign --verify --deep --strict "$app"
# A correct EdDSA signature alone does not prove the updater can start.
swiftc -parse-as-library -swift-version 6 -module-cache-path "$PWD/target/swift-cache" \
    -F "$contents/Frameworks" -framework Sparkle -Xlinker -rpath -Xlinker "$contents/Frameworks" \
    macos/CheckUpdater.swift -o "$stage/check-updater"
"$stage/check-updater" "$app" >&2
if [[ -d "$output/Dispatcher.app" ]]; then mv "$output/Dispatcher.app" "$stage/previous.app"; fi
mv "$app" "$output/Dispatcher.app"
if [[ -d "$output/bin" ]]; then mv "$output/bin" "$stage/previous-bin"; fi
mv "$stage/bin" "$output/bin"
echo "$output/Dispatcher.app"
