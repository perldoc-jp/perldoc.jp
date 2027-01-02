// デプロイのたびに環境変数で受け取る値の検証。
//
//   ORIGIN                           Cloud Run のサービス URL
//   GCP_WORKLOAD_IDENTITY_PROVIDER   Worker が Cloud Run を呼ぶ binding の provider
//   GCP_INVOKER_SERVICE_ACCOUNT      同じ binding が名乗る呼び出し用 SA
//
// どれも project number / ID を含み、docs/cloud-run.md §7 の分類で secret として
// 扱うので、リポジトリには置かない。cloudflare.config.ts が評価のたびにここを
// 通して読み、scripts/deploy.sh も cf を呼ぶ前に同じ検証を通す (設定ミスの
// まま cf を起動しない)。
//
// 使い方 (値は環境変数で渡す。argv に載せると ps から見える):
//   ORIGIN=... GCP_WORKLOAD_IDENTITY_PROVIDER=... GCP_INVOKER_SERVICE_ACCOUNT=... \
//     node scripts/deploy-env.mjs
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { assertValidOrigin } from '../src/origin.js';

// 問題があればその説明を、無ければ null を返す。src/origin.js と同じく、
// メッセージに入力値は含めない (CI ログに残る)
export function validateWorkloadIdentityProvider(value) {
  if (typeof value !== 'string' || value === '') return 'not set';
  // project は ID ではなく number で書く。pool / provider の ID は 4〜32 文字の
  // [a-z0-9-] (Cloudflare 側の binding の制約)
  const pattern =
    /^projects\/[0-9]+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/;
  if (!pattern.test(value)) return 'not a workload identity pool provider resource name';
  return null;
}

export function validateServiceAccount(value) {
  if (typeof value !== 'string' || value === '') return 'not set';
  if (!/^[a-z0-9-]+@[a-z0-9.:-]+\.gserviceaccount\.com$/.test(value)) {
    return 'not a service account email';
  }
  return null;
}

// env (process.env の形) から 3 つの値を読んで返す。検証に失敗したら例外を投げ、
// 何も返さない
export function readDeployEnv(env) {
  const origin = assertValidOrigin(env.ORIGIN);
  // cf は deploy のログに binding の targetUrl を出す。CI のマスクは secret の
  // 完全一致にしか働かないので、ORIGIN と targetUrl が 1 文字でも違うと
  // (末尾スラッシュ) ログに URL が残る。違いが出る書き方は受け付けない
  if (new URL(origin).origin !== origin) {
    throw new Error('invalid ORIGIN: must be written as a bare origin (no trailing slash)');
  }
  const workloadIdentityProvider = env.GCP_WORKLOAD_IDENTITY_PROVIDER;
  const providerError = validateWorkloadIdentityProvider(workloadIdentityProvider);
  if (providerError) throw new Error(`invalid GCP_WORKLOAD_IDENTITY_PROVIDER: ${providerError}`);
  const serviceAccount = env.GCP_INVOKER_SERVICE_ACCOUNT;
  const accountError = validateServiceAccount(serviceAccount);
  if (accountError) throw new Error(`invalid GCP_INVOKER_SERVICE_ACCOUNT: ${accountError}`);
  return { origin, workloadIdentityProvider, serviceAccount };
}

// 直接実行されたときだけ検査する (cloudflare.config.ts とテストは関数を import
// する)。import.meta.url は symlink を解決した path になるので、argv 側も解決して
// から比べる。そのまま比べると、symlink 越しの path で起動されたときに何も
// 検査せず 0 で終わる
function isMain() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    readDeployEnv(process.env);
  } catch (error) {
    console.error(String(error.message ?? error));
    process.exit(1);
  }
}
