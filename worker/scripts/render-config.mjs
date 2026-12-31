// wrangler.jsonc に Cloud Run 呼び出し用の federated_credentials binding を足した
// デプロイ用の設定を書き出す。
//
// binding の値 (Cloud Run の URL・Workload Identity の provider・呼び出し用 SA) は
// どれも project number / ID を含み、docs/cloud-run.md §7 の分類で secret として
// 扱う。wrangler の設定ファイルは環境変数を展開しないので、リポジトリに置く
// wrangler.jsonc には binding を書かず、デプロイのたびにここで足す。
// scripts/deploy.sh と test/integration.test.js が同じ生成器を通る。
//
// 使い方 (値は環境変数で渡す。argv に載せると ps から見える):
//   ORIGIN=... GCP_WORKLOAD_IDENTITY_PROVIDER=... GCP_INVOKER_SERVICE_ACCOUNT=... \
//     node scripts/render-config.mjs <出力先の絶対 path>
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ORIGIN_BINDING, assertValidOrigin } from '../src/origin.js';

const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

// JSONC (コメントと末尾カンマ付きの JSON) を読む。wrangler.jsonc の説明は
// コメントに書いてあるので、JSON へ変えて読みやすさを捨てることはしない。
// 文字列の中の // や , は構文ではないので、文字列を追いながら落とす
export function parseJsonc(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i += 1;
      out += text.slice(start, i);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw new Error('unterminated block comment');
      i = end + 2;
    } else if (c === ',') {
      // 末尾カンマ (次の空白以外の文字が閉じ括弧) は落とす。コメントは
      // この時点でまだ残っているので、先読みでも飛ばす
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j])) j += 1;
        if (text[j] === '/' && text[j + 1] === '/') {
          while (j < text.length && text[j] !== '\n') j += 1;
        } else if (text[j] === '/' && text[j + 1] === '*') {
          const end = text.indexOf('*/', j + 2);
          if (end === -1) throw new Error('unterminated block comment');
          j = end + 2;
        } else {
          break;
        }
      }
      if (text[j] !== '}' && text[j] !== ']') out += c;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return JSON.parse(out);
}

// source (wrangler.jsonc の中身) に binding を足した設定オブジェクトを返す。
// 値の検証に失敗したら例外を投げ、何も返さない
export function renderConfig({ source, origin, workloadIdentityProvider, serviceAccount }) {
  assertValidOrigin(origin);
  // wrangler は deploy のログに target_url を出す。CI のマスクは secret の
  // 完全一致にしか働かないので、ORIGIN と target_url が 1 文字でも違うと
  // (末尾スラッシュ) ログに URL が残る。違いが出る書き方は受け付けない
  if (new URL(origin).origin !== origin) {
    throw new Error('invalid ORIGIN: must be written as a bare origin (no trailing slash)');
  }
  const providerError = validateWorkloadIdentityProvider(workloadIdentityProvider);
  if (providerError) throw new Error(`invalid GCP_WORKLOAD_IDENTITY_PROVIDER: ${providerError}`);
  const accountError = validateServiceAccount(serviceAccount);
  if (accountError) throw new Error(`invalid GCP_INVOKER_SERVICE_ACCOUNT: ${accountError}`);

  const config = parseJsonc(source);

  // target_url は path・末尾スラッシュ無しの origin で書く。Worker が fetch する
  // URL (env.ORIGIN から組む) と同じ値なので、両者は食い違わない
  const binding = {
    binding: ORIGIN_BINDING,
    provider: 'gcp',
    workload_identity_provider: workloadIdentityProvider,
    service_account: serviceAccount,
    target_url: origin,
  };

  // federated_credentials は環境間で継承されないので、top-level (production) と
  // すべての named environment に同じものを足す。wrangler.jsonc 側に書かれて
  // いたら、ここで足すものと二重になるか食い違うかのどちらかなので止める
  const targets = [['top-level', config], ...Object.entries(config.env ?? {}).map(([name, env]) => [`env.${name}`, env])];
  for (const [label, target] of targets) {
    if (target.federated_credentials !== undefined) {
      throw new Error(`${label} already declares federated_credentials`);
    }
    target.federated_credentials = [{ ...binding }];
  }

  // 出力先は wrangler.jsonc と別のディレクトリになるので、設定ファイルからの
  // 相対 path で書かれている main を絶対 path にする
  if (typeof config.main !== 'string' || config.main === '') throw new Error('main is not set');
  config.main = resolve(workerDir, config.main);

  return config;
}

function main() {
  const [outPath, ...rest] = process.argv.slice(2);
  if (!outPath || rest.length > 0 || !isAbsolute(outPath)) {
    throw new Error('usage: render-config.mjs <absolute output path>');
  }
  const config = renderConfig({
    source: readFileSync(resolve(workerDir, 'wrangler.jsonc'), 'utf8'),
    origin: process.env.ORIGIN,
    workloadIdentityProvider: process.env.GCP_WORKLOAD_IDENTITY_PROVIDER,
    serviceAccount: process.env.GCP_INVOKER_SERVICE_ACCOUNT,
  });
  // 既存ファイルへは書かない (wx)。値を含むので 0600 にする
  writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

// 直接実行されたときだけ書き出す (テストは関数を import する)。import.meta.url は
// symlink を解決した path になるので、argv 側も解決してから比べる。そのまま
// 比べると、symlink 越しの path で起動されたときに何も書かず 0 で終わる
function isMain() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main();
  } catch (error) {
    console.error(String(error.message ?? error));
    process.exit(1);
  }
}
