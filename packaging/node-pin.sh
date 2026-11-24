# The Node that Switchboard's packages and the backend bundle carry, pinned by
# hash. Sourced by packaging/build.sh and provider/deploy/bundle.sh, which set
# CACHE first. Change the version and both hashes together.

NODE_VERSION=22.23.5
# From https://nodejs.org/dist/v22.23.5/SHASUMS256.txt.
NODE_SHA_x64=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
NODE_SHA_arm64=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09

node_tarball() { # $1 = x64 | arm64; prints the path of a checked download
  file="$CACHE/node-v$NODE_VERSION-linux-$1.tar.xz"
  if [ ! -f "$file" ]; then
    curl -fsSL --proto '=https' -o "$file.part" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$1.tar.xz"
    mv "$file.part" "$file"
  fi
  eval want=\$NODE_SHA_$1
  got=$(sha256sum "$file" | cut -d' ' -f1)
  if [ "$got" != "$want" ]; then
    rm -f "$file"
    echo "Node download for $1 does not match its pinned hash; removed it. Try again, or check the pin." >&2
    exit 1
  fi
  echo "$file"
}
