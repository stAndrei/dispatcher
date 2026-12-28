# The selected WSL distribution runs this fixed script. All CLI arguments
# remain separate argv elements, including workspaces that contain spaces.
set -eu
export PATH="$HOME/.local/bin:$HOME/.o3-cli/bin:/usr/local/bin:/usr/bin:/bin"
export O3_NONINTERACTIVE=true BROWSER=false NO_COLOR=1 NODE_USE_SYSTEM_CA=1
if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
    export NVM_DIR="$HOME/.nvm"
    . "$NVM_DIR/nvm.sh" --no-use >/dev/null 2>&1
    nvm use --silent default >/dev/null 2>&1 || true
fi
tool="$1"
shift
case "$tool" in
    o3) launcher=(o3) ;;
    codex) launcher=(codex) ;;
    *) exit 2 ;;
esac

# Keep a read-only consultation away from local project configuration.
if [[ "$1" == exec || ( "$1" == agent && "${2-}" == codex && "${3-}" == exec ) ]]; then
    work=$(mktemp -d /tmp/dispatcher.XXXXXXXX)
    trap 'rmdir -- "$work" >/dev/null 2>&1 || true' EXIT
    cd -P -- "$work"
    for file in .codex/config.toml /tmp/.codex/config.toml /.codex/config.toml; do
        [[ ! -e "$file" && ! -L "$file" ]] || exit 1
    done
    "${launcher[@]}" "$@"
else
    exec "${launcher[@]}" "$@"
fi
