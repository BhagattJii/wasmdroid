#!/usr/bin/env bash
# Builds the wasmdroid page from ./unkernel and assembles site/dist for Workers static assets:
# the android page as index.html, what it loads, the kernel at _android/unkernel.wasm, and _headers.
# KW_WISP, when set, is the page's Wisp server (the phone has the internet); the image is not copied (the Worker serves /files/distros/android.erofs).
# Inputs (env): WASMDROID_ANDROID_KERNEL, WASMDROID_IMAGE_DIR, KW_KERNEL, KW_DISTROS, KW_GL; see the README.
set -euo pipefail
R=$(cd "$(dirname "$0")/.." && pwd)
T=${WASMDROID_UNKERNEL:-$R/unkernel}
KERNEL=${WASMDROID_ANDROID_KERNEL:?the built android kernel bundle (android-wasmdroid.wasm)}
SERVE=${WASMDROID_IMAGE_DIR:?a folder with android.erofs and android.id}
: "${KW_KERNEL:?the default kernel bundle (default.wasm)}" "${KW_DISTROS:?the distros folder}" "${KW_GL:?the GL build folder}"
SITE=${SITE_DIR:-$R/site/dist} # env override: where the site is assembled
TEST_KEY=1x00000000000000000000AA
if [ "${SKIP_TURNSTILE:-0}" = 1 ]; then
	TURNSTILE_KEY=none
	TURNSTILE_TEST=
else
	TURNSTILE_KEY=${TURNSTILE_KEY:-$TEST_KEY} # env override: the real site key for a deploy build (public)
	TURNSTILE_TEST=; [ "$TURNSTILE_KEY" != "$TEST_KEY" ] || TURNSTILE_TEST=1
fi
DISTRO_URL=${DISTRO_URL:-/files/distros/android.erofs} # env override: the image's path on the site (a deploy names it by image id)
KERNEL_SHA=${WASMDROID_ANDROID_KERNEL_SHA256:-$(tr -d '[:space:]' <"$R/site/android-kernel.sha256")} # env override or the file
mkdir -p "$R/logs"
log=${BUILD_LOG:-$R/logs/build-site.log}
[ "$(shasum -a 256 "$KERNEL" | cut -d' ' -f1)" = "$KERNEL_SHA" ] || { echo "build-site.sh: the kernel is not $KERNEL_SHA" >&2; exit 1; }
{
	echo "== build-site: $T at $(git -C "$T" rev-parse --short HEAD), $(date '+%F %T'), image $SERVE ($DISTRO_URL), test key: ${TURNSTILE_TEST:-no}"
	cd "$T"
	if [ "${APPLY_CUSTOM_PATCHES:-1}" != 0 ]; then
		node "$R/site/patch-frontend.mjs" "$T/web"
	fi
	env npm_config_update_notifier=false \
		KW_TURNSTILE_SITE_KEY=$TURNSTILE_KEY ${TURNSTILE_TEST:+KW_TURNSTILE_TEST=1} ${KW_WISP:+KW_WISP=$KW_WISP} \
		KW_KERNEL=$KW_KERNEL KW_DISTROS=$KW_DISTROS KW_GL=$KW_GL KW_VK=0 \
		KW_ANDROID_KERNEL=$KERNEL KW_ANDROID_DISTRO=$SERVE/android.erofs \
		KW_ANDROID_KERNEL_URL=/_android/unkernel.wasm KW_ANDROID_DISTRO_URL=$DISTRO_URL \
		pnpm build:web
	echo "== build rc 0 $(date '+%F %T')"
} >"$log" 2>&1
echo "built; log $log"
node "$R/site/assemble-site.mjs" "$T/web/.output/public" "$SITE" "$KERNEL"
[ "$(shasum -a 256 "$SITE/_android/unkernel.wasm" | cut -d' ' -f1)" = "$KERNEL_SHA" ] || { echo "build-site.sh: the site's kernel differs" >&2; exit 1; }
[ -z "$(find "$SITE" -size +25M)" ] || { echo "build-site.sh: a file over 25 MiB in the site" >&2; exit 1; }
# The kernels (binary) hold the string "mirror.unkernel.dev" as compiled-in data; the page text must not name them.
if grep -rIqE "wisp\.unkernel\.dev|mirror\.unkernel\.dev" "$SITE"; then echo "build-site.sh: unkernel's public hosts in the site's text files" >&2; exit 1; fi
