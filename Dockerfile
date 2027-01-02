# base: ビルドツールと Caravan のみ。
# .github/workflows/update-cpanfile-snapshot.yml が --target base を使う。
FROM perl:5.44-trixie AS base

ENV DEBIAN_FRONTEND=noninteractive

# apt のダウンロード済み .deb とインデックスを BuildKit の cache mount に残す
# (既定の docker-clean はキャッシュを消すため無効化する)。cache mount は
# 同一マシンでの再ビルドにのみ使われ、エクスポートされるビルドキャッシュ
# (type=gha) には含まれない
RUN rm -f /etc/apt/apt.conf.d/docker-clean && \
  echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,target=/var/lib/apt,sharing=locked \
  apt-get update && \
  apt-get install -y --no-install-recommends wget gcc g++ make sqlite3 git

# Caravan (CPAN モジュールのインストーラ)。deps ステージでの導入のほか、
# cpanfile.snapshot を書き換える workflow もこのステージを使う。
# 版は script/install-caravan.sh が固定している
COPY script/install-caravan.sh /tmp/
RUN /tmp/install-caravan.sh

# モジュールは必ずこのイメージの perl でビルドする
ENV CARAVAN_PERL=system

WORKDIR /usr/src/app

ENV PERL5LIB=/usr/src/app/local/lib/perl5
ENV PATH=/usr/src/app/local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin


# deps: CPAN 依存のインストール。cpanfile か cpanfile.snapshot が変わったときだけ
# 再ビルドされる。--frozen は cpanfile.snapshot の版だけを入れ、cpanfile を
# 満たせなければ失敗する。アーカイブは cpanfile.snapshot.sha256 と照合する。
# local/ には実体がコピーされるので、ビルドキャッシュを cache mount に置いても
# レイヤに必要なものは残る。test ステージが使うので test の依存も入れる
FROM base AS deps

COPY cpanfile cpanfile.snapshot cpanfile.snapshot.sha256 caravan.toml ./

RUN --mount=type=cache,target=/root/.caravan/builds \
  --mount=type=cache,target=/root/.caravan/cache \
  caravan install --frozen --local --with-test


# app: docker-compose での開発用 (従来構成そのまま)
FROM deps AS app

ENV PLACK_ENV=docker
# コンテナの時刻表示を databuild と揃える (詳細は databuild 側のコメントを参照)
ENV TZ=Asia/Tokyo

COPY . .

RUN sqlite3 perldocjp.master.db < sql/sqlite.sql
RUN cp perldocjp.master.db perldocjp.slave.db


# databuild: translation 取得 → SQLite 構築 → 生成物作成 → DB 仕上げ
FROM deps AS databuild

ENV PLACK_ENV=build

# コンテナの時刻表示を旧 VPS (JST) と揃える。翻訳イベントの日付は
# PJP::M::Repository が自分で JST に固定するため、この ENV は生成物の内容には
# 影響しない (ログや対話的な確認のためのもの)
ENV TZ=Asia/Tokyo

# translation の取得コミットを build-arg で指定する。
# CI が HEAD の SHA を渡すことで、translation が更新されたときだけ
# このレイヤのキャッシュが無効化される。
# アプリのソースより前に置いているので、ソースだけの変更では clone が
# 再実行されない。
ARG TRANSLATION_COMMIT=master

# create_data.pl が全履歴の git log を使うため、コミット履歴付き
# (blob は checkout 分のみ) で取得する
RUN git clone --filter=blob:none https://github.com/perldoc-jp/translation.git assets/translation && \
  git -C assets/translation checkout --quiet "${TRANSLATION_COMMIT}"

# 生成に要るものだけを持ち込む。COPY . . にすると、データ生成が一切読まない
# ファイル (tmpl/ の 1 行、CSS、t/ のテスト) を触っただけでこのレイヤが
# 無効化され、update.pl の pod2html (翻訳 2500 ファイル) から VACUUM までが
# まるごと再実行される。しかもそれが PR (test.yml) とマージ後 (deploy.yml) で
# 2 回起きる。
# 変更頻度の低い順に重ねる。data/ (= 年次統計の years.pl) は
# デプロイのたびに自動コミットされる最も揮発的な入力で、しかも update.pl は
# 読まないため、ここには置かず update.pl の後・create_data.pl の直前で重ねる
COPY sql ./sql
COPY config ./config
COPY lib ./lib
COPY script ./script

# 生成物の書き出し先。static/ の中身 (css 等) は生成に要らないので入れず、
# runtime と test が context から重ねる
RUN mkdir -p db static/rss && \
  sqlite3 db/perldocjp.master.db < sql/sqlite.sql && \
  cp db/perldocjp.master.db db/perldocjp.db

RUN SKIP_ASSETS_UPDATE=1 perl script/update.pl

# ページサイズ変更を VACUUM で反映しつつ断片化を解消し、
# ANALYZE でプランナ統計を焼き込む。
#
# COPY data より前に置く。data/years.pl はデプロイのたびに自動コミットされる
# 最も揮発的な入力なので、その下に置くと DB の中身が同じでも毎回 VACUUM が
# やり直しになる。update.pl より前へは動かせない — 空テーブルに ANALYZE が
# 走って planner statistics が作られない。create_data.pl は DB を読むだけで
# 更新しないため、この位置でも仕上がりの DB は変わらない
RUN sqlite3 db/perldocjp.db 'PRAGMA page_size = 8192; VACUUM; ANALYZE;'

# 年次統計 (data/years.pl) はここで再生成せず、コミットされている現物をそのまま
# イメージへ入れる。再導出はビルドより前に deploy.yml の years ジョブが行い、
# その結果のコミットがこのビルドのソースになる (create_data.pl の冒頭を参照)。
# デプロイのたびに自動コミットされる最も揮発的な入力なので、update.pl より下に
# 置いて pod2html のレイヤキャッシュを無効化しないようにする
COPY data ./data

RUN perl script/create_data.pl

RUN rm -rf assets/translation/.git db/perldocjp.master.db


# test: 本番同等データでの全テスト実行 (デプロイゲート)。
# databuild の完成状態、つまり VACUUM/ANALYZE 済みで配信するものとバイト同一の
# DB・生成物に対して prove を実行する。テストが slave DB に書き込んでも
# このステージのレイヤに隔離され、配信物には影響しない
# (t/ に dbh_master 依存は無いので master DB 削除後の状態で通る)。
# runtime が /tests-passed を COPY して依存するため、このステージを通らずに
# runtime イメージが完成することは構造的にない。
FROM databuild AS test

# アプリを起動して叩くために要るものを足す。data/ は context から重ねない。
# 配信されるのは databuild が持つ data/ (コミット済みの years.pl と、
# create_data.pl が生成した recent.pl / index-*.pl) なので、context から
# 重ね直すとテストが配信物とは別のものを見ることになる
COPY t ./t
COPY tmpl ./tmpl
COPY static ./static
COPY app.psgi toc.txt toc-var.txt ./

RUN prove -lr t/ && touch /tests-passed


# runtime: Cloud Run 用。レイヤは変更頻度の低い順に重ね、DB を最後に置く。
FROM perl:5.44-slim-trixie AS runtime

# XML::Parser (XS) が libexpat を動的リンクしているため slim には追加が必要。
# diffutils は slim にも標準で入っているが、PJP::HTMLDiff が外部コマンドの
# diff に依存していることを明示するため宣言しておく (入っていれば no-op)
RUN apt-get update && \
  apt-get install -y --no-install-recommends libexpat1 diffutils && \
  rm -rf /var/lib/apt/lists/*

# Cloud Run はコンテナを任意 UID で強制しないため、既定では root で起動して
# しまう。アプリの実行時書き込みは /tmp だけ (smoke-test が --read-only で
# 検証) なので、専用の非 root ユーザーで動かし、イメージ内のファイル
# (root 所有) を書き換えられないようにする
RUN groupadd --system --gid 10001 app && \
  useradd --system --uid 10001 --gid app --no-create-home \
    --home-dir /nonexistent --shell /usr/sbin/nologin app

WORKDIR /usr/src/app

ENV PLACK_ENV=deployment
# 現状 runtime に localtime 依存のコードはないが、ビルド時 (databuild) と揃えておく
ENV TZ=Asia/Tokyo
ENV PERL5LIB=/usr/src/app/local/lib/perl5
ENV PATH=/usr/src/app/local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

COPY --from=deps /usr/src/app/local ./local

# 配信イメージは COPY . . (denylist) にしない。CI のワークスペースに落ちた
# ファイル (google-github-actions/auth の gha-creds-*.json 等) を .dockerignore の
# 列挙漏れひとつで拾ってしまうため、実行時に読むものだけを列挙する。
# 列挙漏れは smoke test が検出する (toc.txt → /index/core など)。
# 本番は deploy.yml、PR は test.yml がこれを回す
COPY app.psgi toc.txt toc-var.txt ./
COPY config ./config
COPY lib ./lib
COPY static ./static
COPY tmpl ./tmpl

COPY --from=databuild /usr/src/app/functions.txt ./functions.txt
COPY --from=databuild /usr/src/app/data ./data
COPY --from=databuild /usr/src/app/static/rss ./static/rss
COPY --from=databuild /usr/src/app/static/docs.json ./static/docs.json
COPY --from=databuild /usr/src/app/assets ./assets
COPY --from=databuild /usr/src/app/db/perldocjp.db ./db/perldocjp.db

# test ステージへの依存アンカー。BuildKit はターゲットに不要なステージを
# ビルドしないため、この COPY が「prove 成功なしに runtime を完成させない」
# デプロイゲートそのもの。無意味なファイルコピーに見えても消さないこと
# (実行時は /tmp に tmpfs がマウントされるため配信物への影響もない)。
COPY --from=test /tests-passed /tmp/

# COPY はすべて root で行った後に切り替える (app からは読み取り専用になる)
USER app

# exec 形式 + exec で plackup を PID 1 にし、Cloud Run が送る SIGTERM を
# 直接受けてグレースフルにシャットダウンできるようにする。
# sh -c は ${PORT} 等の環境変数展開のために挟んでいる。
#
# STARLET_MAX_WORKERS の既定 4 は、smoke-test / docker run / compose の経路で
# 使われる値。Cloud Run では deploy.yml が container concurrency と同じ値を
# --set-env-vars で渡すので、そちらが優先される
CMD ["sh", "-c", "exec ./local/bin/plackup -s Starlet --port ${PORT:-8080} --max-workers ${STARLET_MAX_WORKERS:-4} -Ilib app.psgi"]
