#!/bin/sh
# Caravan (CPAN モジュールのインストーラ) を /usr/local/bin に入れる。
# Dockerfile の base ステージと deploy.yml の years ジョブが共用する。
#
# 版を上げるときは、リリースにある caravan-x86_64-unknown-linux-musl.tar.gz.sha256 の
# 値も一緒に書き換える。公開から 7 日以上経った版を使う
# (docs/dependency-updates.md の「Caravan の版を上げる」)
set -eu

version=1.1.1
sha256=25a2e34bf1c3bc6d976ea605fff6e0cd5b93ba414eb08ea85f08b49dab12f52e

name=caravan-x86_64-unknown-linux-musl
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

wget -q -O "$tmp/$name.tar.gz" \
  "https://github.com/miyagawa/caravan/releases/download/v$version/$name.tar.gz"
echo "$sha256  $tmp/$name.tar.gz" | sha256sum -c -
tar xzf "$tmp/$name.tar.gz" -C "$tmp"
install -m 755 "$tmp/$name/caravan" /usr/local/bin/caravan
