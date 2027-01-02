#!/bin/bash
# Cloudflare の API を呼ぶ cf のコマンド (デプロイの一覧、version の切り替え、
# Worker の削除、認証状態の確認) を、このリポジトリが固定した版の cf で実行する。
# 引数はそのまま cf へ渡す。
#
#   cf.sh workers deployments list --worker perldoc-jp
#   cf.sh auth whoami
#
# cf は cwd に cloudflare.config.ts があると、API を呼ぶだけのコマンドでも
# それを評価する。このリポジトリの設定は mode と 3 つの環境変数を必須にして
# いるので、worker/ の中から直接 cf を呼ぶと、設定の評価で止まる (cf 1.4.0 で
# 確認)。ここでは設定ファイルの無い一時ディレクトリへ移ってから呼ぶ。対象の
# Worker は --worker などで毎回明示する。
#
# ビルドやデプロイには使えない (設定ファイルが無いため)。デプロイは
# scripts/deploy.sh で行う。
set -Eeuo pipefail

worker_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

die() {
    printf '%s: %s\n' "${0##*/}" "$*" >&2
    exit 1
}

[ "$#" -ge 1 ] || die 'usage: cf.sh <cf command> [args...]'

# プロジェクト (cloudflare.config.ts) を扱うコマンドは、ここから呼んでも
# 設定が見つからない。cf の出す案内 (cf init など) に進ませず、ここで止める
case "$1" in
    build|deploy|dev|init|migrate|previews)
        die "'$1' needs the project config; use scripts/deploy.sh to deploy"
        ;;
esac

# deploy.sh と同じ検査。以前の版の cf が node_modules に残ったまま API を
# 呼ばない
node "$worker_dir/scripts/assert-tools.mjs" || die 'the installed tools did not match package.json'
cf=$worker_dir/node_modules/.bin/cf

# cf が cwd に何か書いても残さないよう、0700 の一時ディレクトリを使い捨てる
work_dir=$(mktemp -d "${TMPDIR:-/tmp}/perldoc-jp-worker-cf.XXXXXX")
chmod 700 "$work_dir"
trap 'rm -rf "$work_dir"' EXIT
cd "$work_dir"

# 使用状況の送信を止める。子プロセスへ渡すので export する
export CF_SEND_TELEMETRY=false
export DO_NOT_TRACK=1

# exec しないのは EXIT trap で一時ディレクトリを消すため
"$cf" "$@"
