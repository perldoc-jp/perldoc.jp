import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import {
  parseJsonc,
  renderConfig,
  validateServiceAccount,
  validateWorkloadIdentityProvider,
} from '../scripts/render-config.mjs';

// scripts/render-config.mjs (デプロイ用の設定の生成器) の単体テスト。
// 生成した設定を deploy.sh が wrangler へ渡すことは deploy.test.js が、
// 実 wrangler と実 workerd がそれを受け付けることは integration.test.js が見る。
const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(workerDir, 'scripts', 'render-config.mjs');

const ORIGIN = 'https://perldoc-jp-123456789012.asia-northeast1.run.app';
const WIF_PROVIDER =
  'projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare';
const INVOKER_SA = 'perldoc-jp-invoker@stub-project.iam.gserviceaccount.com';

const tmpRoots = [];
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});
function makeTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'pjp-render-'));
  tmpRoots.push(dir);
  return dir;
}

const render = (overrides = {}) => renderConfig({
  source: '{ "name": "w", "main": "src/index.js", "env": { "staging": { "name": "w-staging" } } }',
  origin: ORIGIN,
  workloadIdentityProvider: WIF_PROVIDER,
  serviceAccount: INVOKER_SA,
  ...overrides,
});

describe('parseJsonc', () => {
  it('行コメントとブロックコメントを落とす', () => {
    assert.deepEqual(parseJsonc('{\n  // c\n  "a": 1, /* b */ "b": [2] // d\n}'), { a: 1, b: [2] });
  });

  // wrangler.jsonc のコメントには URL が多い。文字列の中の // まで落とすと
  // routes や URL の値が壊れる
  it('文字列の中の // と /* と , は構文として扱わない', () => {
    assert.deepEqual(
      parseJsonc('{ "u": "https://example.com/*,}", "q": "a\\"//b" }'),
      { u: 'https://example.com/*,}', q: 'a"//b' },
    );
  });

  it('末尾カンマを落とす (後ろにコメントがあっても)', () => {
    assert.deepEqual(parseJsonc('{ "a": [1, 2,], "b": { "c": 1, }, // x\n }'), { a: [1, 2], b: { c: 1 } });
  });

  it('閉じていないブロックコメントは例外にする', () => {
    assert.throws(() => parseJsonc('{ /* '), /unterminated/);
  });

  it('リポジトリの wrangler.jsonc を読める', () => {
    const config = parseJsonc(readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8'));
    assert.equal(config.name, 'perldoc-jp');
    assert.equal(config.env.staging.routes[0].pattern, 'staging.perldoc.jp');
  });
});

describe('binding の値の検証', () => {
  it('正しい形式は通す', () => {
    assert.equal(validateWorkloadIdentityProvider(WIF_PROVIDER), null);
    assert.equal(validateServiceAccount(INVOKER_SA), null);
  });

  const badProviders = {
    '未設定': undefined,
    '空文字': '',
    // binding は project number を要求する。ID で書くと交換が必ず失敗する
    'project ID 形式': 'projects/stub-project/locations/global/workloadIdentityPools/workers/providers/cloudflare',
    '//iam.googleapis.com/ 付き': `//iam.googleapis.com/${WIF_PROVIDER}`,
    'provider が無い (pool まで)': 'projects/123456789012/locations/global/workloadIdentityPools/workers',
    '後ろに余分な要素': `${WIF_PROVIDER}/x`,
    '改行入り': `${WIF_PROVIDER}\n`,
  };
  for (const [label, value] of Object.entries(badProviders)) {
    it(`provider: ${label} は拒否する`, () => {
      assert.notEqual(validateWorkloadIdentityProvider(value), null);
    });
  }

  const badAccounts = {
    '未設定': undefined,
    '空文字': '',
    'email でない': 'perldoc-jp-invoker',
    'serviceAccount: 付き': `serviceAccount:${INVOKER_SA}`,
    'gserviceaccount.com 以外': 'someone@example.com',
    '空白入り': `${INVOKER_SA} `,
  };
  for (const [label, value] of Object.entries(badAccounts)) {
    it(`service account: ${label} は拒否する`, () => {
      assert.notEqual(validateServiceAccount(value), null);
    });
  }
});

describe('renderConfig', () => {
  it('top-level とすべての named environment に同じ binding を足す', () => {
    const config = render();
    const binding = [{
      binding: 'CLOUD_RUN',
      provider: 'gcp',
      workload_identity_provider: WIF_PROVIDER,
      service_account: INVOKER_SA,
      target_url: ORIGIN,
    }];
    assert.deepEqual(config.federated_credentials, binding);
    assert.deepEqual(config.env.staging.federated_credentials, binding);
    // 片方を書き換えても他方へ波及しない
    assert.notEqual(config.federated_credentials[0], config.env.staging.federated_credentials[0]);
  });

  it('named environment の無い設定でも動く', () => {
    const config = render({ source: '{ "name": "w", "main": "src/index.js" }' });
    assert.equal(config.federated_credentials.length, 1);
    assert.equal(config.env, undefined);
  });

  it('main を worker root からの絶対 path にする', () => {
    assert.equal(render().main, join(workerDir, 'src', 'index.js'));
  });

  // wrangler.jsonc 側に binding が書かれていたら、ここで足すものと二重になるか
  // 食い違う。黙って上書きも追記もしない
  for (const [label, source] of Object.entries({
    'top-level': '{ "main": "src/index.js", "federated_credentials": [] }',
    'named environment': '{ "main": "src/index.js", "env": { "staging": { "federated_credentials": [] } } }',
  })) {
    it(`${label} が federated_credentials を宣言済みなら止める`, () => {
      assert.throws(() => render({ source }), /already declares federated_credentials/);
    });
  }

  it('不正な ORIGIN は拒否する', () => {
    assert.throws(() => render({ origin: 'https://evil.example' }), /invalid ORIGIN/);
  });

  // wrangler は deploy のログに target_url を出す。CI のマスクは secret の
  // 完全一致にしか働かないので、ORIGIN と違う文字列を設定へ書かない
  it('末尾スラッシュ付きの ORIGIN は拒否する', () => {
    assert.throws(() => render({ origin: `${ORIGIN}/` }), /bare origin/);
  });

  it('エラーに入力値を含めない', () => {
    const provider = 'projects/stub-project/locations/global/workloadIdentityPools/workers/providers/cloudflare';
    for (const overrides of [{ workloadIdentityProvider: provider }, { serviceAccount: 'secret-account' }]) {
      assert.throws(() => render(overrides), (error) => {
        for (const value of Object.values(overrides)) assert.ok(!error.message.includes(value));
        return true;
      });
    }
  });
});

describe('render-config.mjs の CLI', () => {
  const env = {
    ...process.env,
    ORIGIN,
    GCP_WORKLOAD_IDENTITY_PROVIDER: WIF_PROVIDER,
    GCP_INVOKER_SERVICE_ACCOUNT: INVOKER_SA,
  };
  const cli = (args, options = {}) => {
    try {
      execFileSync(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], ...options });
      return 0;
    } catch (error) {
      return error.status ?? 1;
    }
  };

  it('0600 のファイルへ書き出す', () => {
    const out = join(makeTmp(), 'wrangler.json');
    assert.equal(cli([out]), 0);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const config = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(config.name, 'perldoc-jp');
    assert.equal(config.federated_credentials[0].target_url, ORIGIN);
    assert.equal(config.env.staging.federated_credentials[0].target_url, ORIGIN);
  });

  // import.meta.url は symlink を解決した path になる。argv の path をそのまま
  // 比べて「直接実行されたか」を判定すると、symlink 越しの起動では何も書かずに
  // 0 で終わる
  it('symlink 越しの path で起動しても書き出す', () => {
    const dir = makeTmp();
    symlinkSync(workerDir, join(dir, 'worker'));
    const out = join(dir, 'wrangler.json');
    execFileSync(process.execPath, [join(dir, 'worker', 'scripts', 'render-config.mjs'), out], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).name, 'perldoc-jp');
  });

  it('既存ファイルへは書かない', () => {
    const out = join(makeTmp(), 'wrangler.json');
    writeFileSync(out, 'keep');
    assert.notEqual(cli([out]), 0);
    assert.equal(readFileSync(out, 'utf8'), 'keep');
  });

  it('相対 path と引数の過不足は拒否する', () => {
    const dir = makeTmp();
    assert.notEqual(cli(['wrangler.json'], { cwd: dir }), 0);
    assert.notEqual(cli([], { cwd: dir }), 0);
    assert.notEqual(cli([join(dir, 'a.json'), join(dir, 'b.json')]), 0);
  });
});
