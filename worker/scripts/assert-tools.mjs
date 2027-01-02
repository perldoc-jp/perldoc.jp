// node_modules に入っているデプロイ用のツール (cf と、cf がビルドに使う
// @cloudflare/vite-plugin / vite) が、package.json で固定した版と同じである
// ことを確かめて、違えば非ゼロで終了する。
//
// scripts/deploy.sh と scripts/cf.sh は `npm exec --offline --no -- cf` で cf を
// 呼ぶ。これは node_modules に入っている版をそのまま使い、package.json と
// 照合しない。ブランチを切り替えた後など、node_modules に以前の版が残った
// ままデプロイすると、レビューしていない版のツールが本番の bundle と設定を
// 作る。Wrangler を使っていた頃には、古い版が知らない binding の設定を警告だけで
// 読み飛ばし、binding の無い (= 全リクエストが 502 になる) Worker を終了コード 0 で
// デプロイした実績がある (wrangler 4.157.0 で確認)。
// CI は直前に npm ci を通すので起きないが、手元からのデプロイ
// (docs/cloud-run.md §10) はこの検査が無いと気づけない。
//
// 使い方: node scripts/assert-tools.mjs
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// bundle と、デプロイされる設定を作るもの。テストだけが使う依存 (miniflare / msw)
// は含めない
export const TOOLS = ['cf', '@cloudflare/vite-plugin', 'vite'];

// 問題があればその説明の配列を、無ければ空の配列を返す
export function checkToolVersions(workerDir) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(workerDir, 'package.json'), 'utf8'));
  } catch {
    return ['package.json could not be read'];
  }

  const errors = [];
  for (const name of TOOLS) {
    const pinned = manifest.devDependencies?.[name];
    // exact な版で固定している前提 (docs/cloud-run.md §10)。range で書かれて
    // いたら「入っている版と同じか」を文字列の一致では判定できないので、通さない
    if (typeof pinned !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(pinned)) {
      errors.push(`package.json does not pin ${name} to an exact version`);
      continue;
    }

    let installed;
    try {
      installed = JSON.parse(
        readFileSync(join(workerDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'),
      ).version;
    } catch {
      errors.push(`${name} is not installed (expected ${pinned}); run npm ci`);
      continue;
    }
    if (installed !== pinned) {
      errors.push(`installed ${name} is ${installed} but package.json pins ${pinned}; run npm ci`);
    }
  }
  return errors;
}

// 直接実行されたときだけ検査する (テストは関数を import する)。import.meta.url は
// symlink を解決した path になるので、argv 側も解決してから比べる。そのまま
// 比べると、symlink 越しの path で起動されたときに何も検査せず 0 で終わる
function isMain() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  const errors = checkToolVersions(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exit(1);
  }
}
