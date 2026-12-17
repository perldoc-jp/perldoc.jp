// node_modules に入っている wrangler が、package.json で固定した版と同じで
// あることを確かめて、違えば非ゼロで終了する。
//
// scripts/deploy.sh は `npm exec --offline --no -- wrangler` で wrangler を呼ぶ。
// これは node_modules に入っている版をそのまま使い、package.json と照合しない。
// ブランチを切り替えた後など、node_modules に以前の版が残ったままデプロイすると、
// federated_credentials を知らない wrangler (4.157.0 で確認) は binding を
// 「Unexpected fields」の警告だけで設定から落とし、終了コード 0 で binding の無い
// Worker をデプロイする。その Worker は全リクエストを 502 にする。
// CI は直前に npm ci を通すので起きないが、手元からのデプロイ
// (docs/cloud-run.md §10) はこの検査が無いと気づけない。
//
// 使い方: node scripts/assert-wrangler.mjs
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 問題があればその説明を、無ければ null を返す
export function checkWranglerVersion(workerDir) {
  let pinned;
  try {
    pinned = JSON.parse(readFileSync(join(workerDir, 'package.json'), 'utf8'))
      .devDependencies?.wrangler;
  } catch {
    return 'package.json could not be read';
  }
  // exact な版で固定している前提 (docs/cloud-run.md §10)。range で書かれていたら
  // 「入っている版と同じか」を文字列の一致では判定できないので、通さない
  if (typeof pinned !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(pinned)) {
    return 'package.json does not pin wrangler to an exact version';
  }

  let installed;
  try {
    installed = JSON.parse(
      readFileSync(join(workerDir, 'node_modules', 'wrangler', 'package.json'), 'utf8'),
    ).version;
  } catch {
    return `wrangler is not installed (expected ${pinned}); run npm ci`;
  }
  if (installed !== pinned) {
    return `installed wrangler is ${installed} but package.json pins ${pinned}; run npm ci`;
  }
  return null;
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
  const error = checkWranglerVersion(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  if (error) {
    console.error(error);
    process.exit(1);
  }
}
