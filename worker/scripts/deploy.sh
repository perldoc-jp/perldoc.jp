#!/bin/bash
# Worker のデプロイ。デプロイ先モードだけを受け取り、Cloudflare CLI (cf) の argv は
# このスクリプトが組み立てる。
#
#   deploy.sh production            本番
#   deploy.sh staging               staging
#   deploy.sh production --dry-run  受け入れ検査 (ビルドと検査だけで、アップロードしない)
#   deploy.sh staging    --dry-run  同上
#
# 手順が workflow と手元 (docs/cloud-run.md) に分かれていると、ORIGIN の
# 渡し忘れのような差が無症状で通る。--dry-run を残すのは、受け入れ検査が
# 使う argv と本番が使う argv を同じ 1 本の生成器から出すため。
set -Eeuo pipefail

# 呼び出し元の cwd に cf / package.json / cloudflare.config.ts の探索を
# 左右させない
worker_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$worker_dir"

die() {
    printf '%s: %s\n' "${0##*/}" "$*" >&2
    exit 1
}

[ "$#" -ge 1 ] || die 'usage: deploy.sh production|staging [--dry-run]'

mode=$1
shift

# mode は cloudflare.config.ts がデプロイ先を選ぶ名前で、cf の --mode にそのまま
# 渡す。必ず明示する (--mode の無い cf deploy を、このスクリプトは作らない)。
# cloudflare.config.ts も同じ 2 つ以外を拒否するので、mode を足すときは両方を
# 同時に触ること。Wrangler が読んでいた CLOUDFLARE_ENV は cf の mode には
# 効かない (cf 1.4.0 で確認)
case "$mode" in
    production|staging) ;;
    *) die "mode must be 'production' or 'staging' (got: $mode)" ;;
esac

dry_run_args=()
if [ "$#" -gt 0 ]; then
    [ "$1" = '--dry-run' ] || die "unexpected argument: $1"
    [ "$#" -eq 1 ] || die '--dry-run takes no argument'
    dry_run_args=(--dry-run)
fi

# node_modules の cf / @cloudflare/vite-plugin / vite が package.json で固定した
# 版であることを確かめる。下の呼び出しは入っている版をそのまま使うので、
# 古い版が残っていると、レビューしていない版が本番の bundle と設定を作る
node "$worker_dir/scripts/assert-tools.mjs" || die 'the installed tools did not match package.json'
cf=$worker_dir/node_modules/.bin/cf

# 設定ミスの ORIGIN でデプロイすると、その後の全リクエストが 502 になるまで
# 気づけない。Worker 本体と同じ検証をここでも通し、失敗したら cf を絶対に
# 呼ばない。
#
# GCP_WORKLOAD_IDENTITY_PROVIDER と GCP_INVOKER_SERVICE_ACCOUNT は、Worker が
# origin を呼ぶ federated credential binding の値 (docs/cloud-run.md §10 の
# 「Cloud Run の IAM 認証」)。どちらも project number / ID を含むため §7 の分類で
# secret として受け取る。3 つとも cloudflare.config.ts が環境変数から読むので、
# ここでは形式を確かめるだけで、ファイルへは書かない (同じ検証を
# cloudflare.config.ts も通す)
: "${ORIGIN:?ORIGIN is required}"
: "${GCP_WORKLOAD_IDENTITY_PROVIDER:?GCP_WORKLOAD_IDENTITY_PROVIDER is required}"
: "${GCP_INVOKER_SERVICE_ACCOUNT:?GCP_INVOKER_SERVICE_ACCOUNT is required}"
node "$worker_dir/scripts/deploy-env.mjs" || die 'the deploy environment did not pass validation'

# ここから先で作るファイルは、どれも上の値を含む。他ユーザーから読めない
# モードで作らせる (cf が書く Build Output にも効く)
umask 077

# cf はビルドの結果 (Build Output。bundle と、上の値を含む設定) を必ず
# <cwd>/.cloudflare に書く。出力先は変えられない (cf 1.4.0)。前回の残りを
# 混ぜないように始めに消し、値をディスクに残さないように終わりにも消す。
# .cloudflare は .gitignore 済みの生成物で、手で置くファイルは無い。
# secrets file は 0700 の一時ディレクトリに置き、同じ EXIT trap でディレクトリ
# ごと消す (SIGKILL など trap が走らない終了では残り得るため、$TMPDIR 直下の
# 一時名にとどめる)
rm -rf "$worker_dir/.cloudflare"
work_dir=$(mktemp -d "${TMPDIR:-/tmp}/perldoc-jp-worker-deploy.XXXXXX")
chmod 700 "$work_dir"
trap 'rm -rf "$work_dir" "$worker_dir/.cloudflare"' EXIT

# ORIGIN は平文の text binding ではなく Worker の secret として渡す
# (docs/cloud-run.md §7 の分類。dashboard の平文 Variable に値を出さない)。
# ただし同じ URL は binding の targetUrl にも入る。そちらは secret にならない
# 設定値で、Cloudflare 側での秘匿は ORIGIN という変数にしか及ばない。
# secrets file は JSON で書く。dotenv 形式だと cf が値の中の $VAR を環境変数で
# 展開するので、値をそのまま渡せる JSON にする。--secrets-file は dry-run とも
# 併用できる
secrets_file=$work_dir/secrets.json
node -e 'process.stdout.write(JSON.stringify({ ORIGIN: process.env.ORIGIN }))' > "$secrets_file"

# 使用状況の送信を止める。子プロセスへ渡すので export する
export CF_SEND_TELEMETRY=false
export DO_NOT_TRACK=1

# ビルド (cf が起動する vite build) は Miniflare を立ち上げ、Miniflare は既定で
# https://workers.cloudflare.com/cf.json を取得しに行く。開発サーバーで request.cf に
# 入れる見本 (取得元の IP アドレスから引いた地域や AS 番号) で、ビルドの出力には
# 使われない。デプロイの経路からは止める (取得しない場合は Miniflare が同梱の
# 固定値を使う)
export CLOUDFLARE_CF_FETCH_ENABLED=false

# cf は node_modules/.bin の実体を絶対 path で呼ぶ。npm exec / npx を挟まない
# ので、この step がレジストリに触れる (= 追加のインストールが走る) ことは無い。
# exec しないのは EXIT trap で一時ファイルを消すため (exec するとこのシェルが
# 消えて trap が走らない)。
#
# --secrets-file を落とした本番デプロイは、cloudflare.config.ts が ORIGIN を
# secret として宣言しているので失敗する想定である (dry-run では検査されない)。
#
# 対話できない環境 (CI) の cf deploy は、Worker がダッシュボードや API から
# 直接書き換えられていて手元の設定と食い違うとき、上書きせずに止まる
# (cf 1.4.0 の実装を読んで確認。--force は渡さない)。そのときは食い違いを
# 確かめたうえで、手元の端末からこのスクリプトを実行して質問に答える。
#
# dry_run_args の展開は ${arr[@]+...} の形にする。macOS の /bin/bash (3.2) は
# set -u で空配列の "${arr[@]}" を unbound variable と誤検知し、非 dry-run の
# デプロイがここで止まる (bash 4.4 で修正された挙動)
"$cf" deploy \
    --mode "$mode" \
    --secrets-file "$secrets_file" \
    ${dry_run_args[@]+"${dry_run_args[@]}"}
