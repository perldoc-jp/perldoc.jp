// Worker の設定。Cloudflare CLI (cf) が build / deploy のたびに評価する。
//
// デプロイは必ず scripts/deploy.sh を通す (docs/cloud-run.md §10)。このファイルは
// 3 つの環境変数を必須にしてあり、欠けたまま cf build や cf deploy を直接呼ぶと、
// 何も作らずに止まる。
//
// デプロイ先 (mode) は cf の --mode で選ぶ。production と staging だけを受け付け、
// どちらでもなければ止める (綴り間違いの mode が、本番の設定として通らないように
// する)。mode の間で設定は継承されない。下の式が mode ごとの違いのすべてである。
// --mode を付けない cf build / cf deploy は、Vite の既定である production として
// 評価される (cf 1.4.0 で確認)。staging のつもりで --mode を落とすと本番が対象に
// なるので、手で cf deploy を打たない。Wrangler が読んでいた CLOUDFLARE_ENV は、
// cf の mode には効かない (同じく確認)
import { bindings, defineConfig } from "cf/config";

import { readDeployEnv } from "./scripts/deploy-env.mjs";
import { ORIGIN_BINDING } from "./src/origin.js";

export default defineConfig(({ mode }) => {
  if (mode !== "production" && mode !== "staging") {
    // API を呼ぶだけの cf のコマンド (cf workers deployments list など) も、cwd に
    // このファイルがあると mode 無し (undefined) で評価するので、ここで止まる。
    // それらは scripts/cf.sh から呼ぶ
    throw new Error(`mode must be 'production' or 'staging' (got: ${mode})`);
  }
  const staging = mode === "staging";

  // Cloud Run の URL と、Cloud Run 呼び出し用 binding の値。project number / ID を
  // 含み docs/cloud-run.md §7 の分類で secret に当たるので、ここには書かず
  // 環境変数で受け取る。形式の検証に失敗したら例外で止まる (メッセージに値は
  // 含めない)
  const { origin, workloadIdentityProvider, serviceAccount } = readDeployEnv(process.env);

  return {
    worker: {
      name: staging ? "perldoc-jp-staging" : "perldoc-jp",
      entrypoint: "src/index.js",
      compatibilityDate: "2026-07-25",

      // 公開入口は Custom Domain (perldoc.jp / staging.perldoc.jp) だけにする。
      // workersDev は既定で true のため、放置すると本番 Worker がゾーンの
      // Cache / Redirect / Rate Limiting を通らない workers.dev 上の入口を持って
      // しまう (previewUrls の既定は workersDev の値を継承)
      workersDev: false,
      previewUrls: false,

      // エラーの構造化ログを Workers Logs に残す。invocationLogs を切っているのは、
      // 正常なリクエストの 1 件ごとのログは保存件数を食うだけで、ここで見たいのは
      // proxy が失敗したときの console.error だけのため
      observability: {
        enabled: true,
        logs: {
          invocationLogs: false,
          headSamplingRate: 1,
        },
      },

      // Workers Cache (Worker の手前のキャッシュ層。docs/cloud-run.md §10 の
      // エッジキャッシュ節)。HIT ではこの Worker 自体が起動しない。保持の可否と
      // TTL は src/index.js が全レスポンスへ明示する Cloudflare-CDN-Cache-Control
      // で制御する。ここを有効にしたままヘッダー側を消すと、RFC 9111 の
      // ヒューリスティック (404 も 180 秒保持など) で意図しない保持が始まる。
      // crossVersionCache は既定 (false) のまま = Worker のデプロイごとに空の
      // キャッシュから始まる。デプロイは稀で、コールドスタートは内側の fetch
      // キャッシュが吸収する。裏返しとして、壊れた新 version が有効化された
      // 場合に旧 version の保存済み応答へはフォールバックできない (新コードの
      // 即時反映を優先する意図的な選択)。
      // staging は cutover 前の検証環境 (§10 の動作確認) なので、本番と同じ
      // 二層キャッシュで動かす
      cache: { enabled: true },

      // 本番の Custom Domain (perldoc.jp) はここに書かない。deploy が DNS の
      // 切り替えを伴うと事故になるため、cutover は Cloudflare 側の操作として
      // 分けている (docs/cloud-run.md §10)。domains が無い (または空の) とき、cf は
      // Custom Domain の API を呼ばず、ダッシュボードで登録済みのものに触れない
      // (cf 1.4.0 の実装を読んで確認)。書くと、その一覧で登録済みの状態を置き換える。
      // staging は壊れても影響がないので宣言的に作る
      ...(staging ? { domains: ["staging.perldoc.jp"] } : {}),

      env: {
        // staging でだけ与える (false の項目は設定から落ちる)。Worker が
        // X-Robots-Tag: noindex, nofollow を足す。手順書のコマンドで渡す形だと
        // 付け忘れが無症状で通ってしまい、staging が検索結果に出る
        NOINDEX: staging && bindings.text("1"),

        // ORIGIN (Cloud Run のサービス URL) は §7 の分類で機密 locator として扱う。
        // 平文の text ではなく secret として宣言し、値は scripts/deploy.sh が
        // --secrets-file で毎デプロイ注入する。宣言した secret が無いデプロイは
        // 失敗する想定である (fail-closed。Wrangler の secrets.required と同じ
        // 設定へ変換される。dry-run では検査されない)
        ORIGIN: bindings.secret(),

        // Cloud Run は IAM 認証付きで動かし、Worker はこの binding
        // (env.CLOUD_RUN) 越しにだけ origin を呼ぶ (docs/cloud-run.md §10 の
        // 「Cloud Run の IAM 認証」)。targetUrl は path・末尾スラッシュ無しの
        // origin で書く。Worker が fetch する URL (env.ORIGIN から組む) と同じ
        // 値なので、両者は食い違わない。
        // リポジトリに値を置かないための措置で、Cloudflare 側では binding の値は
        // secret にならない (上の ORIGIN と同じ URL が targetUrl として設定に残る)。
        // binding の無い Worker は素の fetch へフォールバックせず、全リクエストを
        // 502 にする。同じ理由で cf dev は origin に届かない (binding はローカルでは
        // 資格情報を得られない)。手元での確認は npm test で行う
        [ORIGIN_BINDING]: bindings.federatedCredential({
          provider: "gcp",
          workloadIdentityProvider,
          serviceAccount,
          targetUrl: origin,
        }),
      },
    },
  };
});
