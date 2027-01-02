// Cloudflare CLI (cf) がビルドした出力を、実際の workerd で動かす統合テスト。
//
// proxy.test.js は fetch を差し替えてハンドラを直接呼ぶので速い代わりに、
// 設定ファイルの評価、bundle、ランタイムの起動は通らない。compatibility date が
// 同梱の workerd で扱えない値になっていても Node のテストは通ってしまった
// 実績があるので、実ランタイムでの起動も常時回す。
//
// ここでは本物の cf に cloudflare.config.ts を評価させてビルドし、その出力
// (Build Output。デプロイで Cloudflare へ送られるのと同じ bundle と設定) を読む。
// 設定の検査は出力された worker.config.json に対して行い、bundle は Miniflare
// (workerd) で起動する。
//
// 検証はランタイムと設定の配線に絞る。外向きの fetch は Miniflare が Node 側へ
// 中継したうえで MSW が横取りする。ヘッダの組み立てと origin 障害時の 502 は
// proxy.test.js が Workers の意味論のまま検証している。
//
// このファイルだけが worker root の .cloudflare (cf の出力先。変えられない) を
// 使う。deploy.test.js が写しの worker root で走るのは、ここと衝突しないため。
//
// ビルド、dry-run、Miniflare の起動が外部へ接続しに行かないことも、ここで見る
// (末尾の「外部への接続」)。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import dns from 'node:dns';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';

import { ORIGIN_BINDING } from '../src/origin.js';

const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = join(workerDir, '.cloudflare');

// 厳格な ORIGIN の検証 (src/origin.js) を通す必要があるので、stub も
// run.app のホスト名にする
const ORIGIN = 'https://perldoc-jp-stub.asia-northeast1.run.app';
const WIF_PROVIDER =
  'projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare';
const INVOKER_SA = 'perldoc-jp-invoker@stub-project.iam.gserviceaccount.com';

const workDir = mkdtempSync(join(tmpdir(), 'pjp-integration-'));

// Node のプロセスが名前解決を試みたホスト名を、1 行ずつファイルへ記録する。
// このテスト自身と、ここから起動する子プロセス (cf、cf が起動する vite build、
// deploy.sh の中の node) に読み込ませる。試みた時点で記録するので、ネットワークの
// 無い環境でも、接続が成功する環境でも同じ結果になる。MSW が横取りした fetch は
// 名前解決まで進まないので記録されない。workerd (Node ではない) が自分で開く
// 接続は、ここでは見えない
const lookupLog = join(workDir, 'lookups.jsonl');
const lookupRecorder = join(workDir, 'record-lookups.cjs');
writeFileSync(lookupRecorder, `
const { appendFileSync } = require('node:fs');
const dns = require('node:dns');
const by = process.argv.slice(1, 4).join(' ');
for (const target of [dns, dns.promises]) {
  const lookup = target.lookup;
  target.lookup = function (host, ...rest) {
    appendFileSync(process.env.PJP_LOOKUP_LOG, JSON.stringify({ host, by }) + '\\n');
    return lookup.call(this, host, ...rest);
  };
}
`);
process.env.PJP_LOOKUP_LOG = lookupLog;
createRequire(import.meta.url)(lookupRecorder);

// cloudflare.config.ts は 3 つの値を環境変数から読む。手元の shell に本物の値が
// あっても、テストは stub で上書きする
const buildEnv = (overrides = {}) => ({
  ...process.env,
  CF_SEND_TELEMETRY: 'false',
  DO_NOT_TRACK: '1',
  // ビルドで起動する Miniflare に cf.json を取りに行かせない (scripts/deploy.sh と
  // 同じ設定)
  CLOUDFLARE_CF_FETCH_ENABLED: 'false',
  // 子プロセスにも名前解決を記録させる
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${JSON.stringify(lookupRecorder)}`]
    .filter(Boolean)
    .join(' '),
  ORIGIN,
  GCP_WORKLOAD_IDENTITY_PROVIDER: WIF_PROVIDER,
  GCP_INVOKER_SERVICE_ACCOUNT: INVOKER_SA,
  ...overrides,
});

const network = setupServer(
  http.get(`${ORIGIN}/*`, () => HttpResponse.text('origin body')),
);

// 本物の cf を worker root で実行する。出力は cf の stdout / stderr をまとめて返す
function cf(args, env = buildEnv()) {
  try {
    const stdout = execFileSync(join(workerDir, 'node_modules', '.bin', 'cf'), args, {
      cwd: workerDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output: String(stdout) };
  } catch (error) {
    return { status: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

// mode ごとにビルドして、出力を一時ディレクトリへ退避する (cf の出力先は
// worker root の .cloudflare に固定で、次のビルドが上書きする)
function build(mode) {
  const { status, output } = cf(['build', '--mode', mode]);
  assert.equal(status, 0, output);
  const context = JSON.parse(readFileSync(join(outputDir, 'output', 'v1', 'config.json'), 'utf8'));
  const dir = join(workDir, mode);
  cpSync(join(outputDir, 'output', 'v1', 'workers', 'default'), dir, { recursive: true });
  return {
    dir,
    context,
    config: JSON.parse(readFileSync(join(dir, 'worker.config.json'), 'utf8')),
  };
}

// ビルドの出力を Miniflare で起動する。binding は出力された設定 (worker.config.json)
// から組む。テストの側で NOINDEX などを渡さないので、設定の配線が抜ければ落ちる
function start({ dir, config }, { origin = ORIGIN, withBinding = true } = {}) {
  const bindings = {};
  const serviceBindings = {};
  for (const [name, binding] of Object.entries(config.env)) {
    if (binding.type === 'text') {
      bindings[name] = binding.value;
    } else if (binding.type === 'secret') {
      // secret の値は出力に含まれない (デプロイでは --secrets-file が与える)。
      // 宣言されている secret は ORIGIN だけ
      assert.equal(name, 'ORIGIN');
      bindings[name] = origin;
    } else if (binding.type === 'federated-credential') {
      // この binding は Cloudflare 上でしか資格情報を得られず、ローカルの workerd
      // では fetch が失敗する。テストでは、受けたリクエストを Node 側の fetch へ
      // 流す関数に差し替える (その fetch を MSW が横取りする)。本物の binding が
      // 担う ID トークンの付与と targetUrl 以外への送信拒否は、ここでは再現されない
      if (withBinding) {
        serviceBindings[name] = (request) => fetch(request.url, { method: request.method });
      }
    } else {
      // 知らない種類の binding が増えたら、ここで扱いを決めるまで落とす
      throw new Error(`unexpected binding type: ${binding.type}`);
    }
  }
  // Miniflare 5 の素のオプションは Build Output とは別の形なので、従来の形
  // (v4) で書いて、Miniflare が用意している変換を通す。cf: false は、request.cf の
  // 見本を https://workers.cloudflare.com/cf.json へ取りに行かせない指定 (Worker は
  // request.cf を読まない。指定しないと、起動のたびに取得を試みる)
  return new Miniflare(convertV4MiniflareOptions({
    cf: false,
    modules: true,
    modulesRoot: join(dir, 'bundle'),
    scriptPath: join(dir, 'bundle', config.manifest.mainModule),
    compatibilityDate: config.compatibilityDate,
    bindings,
    serviceBindings,
  }));
}

// 上流へ届いた URL を記録する
function captureOrigin(respond = () => HttpResponse.text('origin body')) {
  const captured = [];
  network.use(
    http.get(`${ORIGIN}/*`, ({ request }) => {
      captured.push(request.url);
      return respond();
    }),
  );
  return captured;
}

let productionBuild;
let stagingBuild;
let production;
let staging;

before(async () => {
  network.listen({ onUnhandledRequest: 'error' });
  productionBuild = build('production');
  stagingBuild = build('staging');
  production = start(productionBuild);
  staging = start(stagingBuild);
  await production.ready;
  await staging.ready;
});
// テストごとに、差し替えたハンドラを戻す
afterEach(() => network.resetHandlers());
after(async () => {
  network.close();
  await production?.dispose();
  await staging?.dispose();
  rmSync(workDir, { recursive: true, force: true });
  rmSync(outputDir, { recursive: true, force: true });
});

// cloudflare.config.ts を cf が評価した結果。デプロイで Cloudflare へ送られる設定は
// ここから作られる
describe('デプロイされる設定 (Build Output)', () => {
  it('本番の設定', () => {
    const { config, context } = productionBuild;
    assert.deepEqual(context.buildContext, { isPreview: false, mode: 'production' });
    assert.equal(config.name, 'perldoc-jp');
    assert.equal(config.compatibilityDate, '2026-07-25');
    // 公開入口は Custom Domain だけ (workers.dev と Preview URL を持たない)
    assert.equal(config.workersDev, false);
    assert.equal(config.previewUrls, false);
    // 本番の Custom Domain はダッシュボードで登録してあり、デプロイに触らせない。
    // domains が出力に無ければ、cf は Custom Domain の API を呼ばない
    assert.equal(config.domains, undefined);
    assert.deepEqual(config.cache, { enabled: true });
    assert.deepEqual(config.observability, {
      enabled: true,
      logs: { headSamplingRate: 1, invocationLogs: false },
    });
    // binding は ORIGIN (secret) と Cloud Run 呼び出し用の 2 つだけ。NOINDEX は無い
    assert.deepEqual(config.env, {
      ORIGIN: { type: 'secret' },
      [ORIGIN_BINDING]: {
        type: 'federated-credential',
        provider: 'gcp',
        workloadIdentityProvider: WIF_PROVIDER,
        serviceAccount: INVOKER_SA,
        // Worker が fetch する ORIGIN と同じ値
        targetUrl: ORIGIN,
      },
    });
  });

  it('staging は別名の Worker で、NOINDEX と Custom Domain を持つ', () => {
    const { config, context } = stagingBuild;
    assert.deepEqual(context.buildContext, { isPreview: false, mode: 'staging' });
    assert.equal(config.name, 'perldoc-jp-staging');
    assert.deepEqual(config.domains, ['staging.perldoc.jp']);
    assert.deepEqual(config.env.NOINDEX, { type: 'text', value: '1' });
  });

  // mode の間で設定は継承されない。staging に書き忘れた項目が、本番より緩い
  // 既定値 (workers.dev の公開など) で動かないこと
  it('staging と本番の違いは、名前・Custom Domain・NOINDEX だけ', () => {
    const strip = ({ name: _name, domains: _domains, env: { NOINDEX: _noindex, ...env }, ...rest }) =>
      ({ ...rest, env });
    assert.deepEqual(strip(stagingBuild.config), strip(productionBuild.config));
  });
});

// 値の誤りは、デプロイした後の 502 ではなくビルドの時点で止める。scripts/deploy.sh を
// 通さずに cf を直接呼んだ場合も同じ
describe('cloudflare.config.ts が拒否する入力', () => {
  const rejected = {
    '未知の mode': { args: ['build', '--mode', 'stagin'], message: /mode must be 'production' or 'staging'/ },
    'ORIGIN が無い': { env: { ORIGIN: '' }, message: /invalid ORIGIN/ },
    'ORIGIN が run.app でない': { env: { ORIGIN: 'https://secret-host.example' }, message: /invalid ORIGIN/ },
    '末尾スラッシュ付きの ORIGIN': { env: { ORIGIN: `${ORIGIN}/` }, message: /bare origin/ },
    'provider が project ID 形式': {
      env: {
        GCP_WORKLOAD_IDENTITY_PROVIDER:
          'projects/secret-project/locations/global/workloadIdentityPools/workers/providers/cloudflare',
      },
      message: /invalid GCP_WORKLOAD_IDENTITY_PROVIDER/,
    },
    'SA が email でない': {
      env: { GCP_INVOKER_SERVICE_ACCOUNT: 'secret-account' },
      message: /invalid GCP_INVOKER_SERVICE_ACCOUNT/,
    },
  };
  for (const [label, { args = ['build', '--mode', 'production'], env = {}, message }] of Object.entries(rejected)) {
    it(`${label} なら何も出力せずに失敗し、値をエラーに出さない`, () => {
      rmSync(outputDir, { recursive: true, force: true });
      const { status, output } = cf(args, buildEnv(env));
      assert.notEqual(status, 0);
      assert.match(output, message);
      assert.ok(!existsSync(join(outputDir, 'output')), 'ビルドの出力がある');
      for (const value of Object.values(env)) {
        if (value !== '' && value !== `${ORIGIN}/`) assert.ok(!output.includes(value));
      }
    });
  }

  // cf は cwd に設定があると、API を呼ぶだけのコマンドでもそれを評価する。
  // このリポジトリの設定では mode が無いので止まる (scripts/cf.sh を置いている理由。
  // この挙動が変わったら cf.sh の前提を見直す)
  it('worker root から直接呼んだ API のコマンドは、設定の評価で止まる', () => {
    const { status, output } = cf(
      ['workers', 'deployments', 'list', '--worker', 'perldoc-jp', '--dry-run'],
      buildEnv({ CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CLOUDFLARE_API_TOKEN: '' }),
    );
    assert.notEqual(status, 0);
    assert.match(output, /mode must be 'production' or 'staging'/);
  });
});

// scripts/deploy.sh が組み立てる argv (deploy.test.js が固定している) を、本物の cf が
// 受け付けること。--dry-run はビルドと検査だけで、アップロードも認証もしない。
// cf の更新でオプションの名前や意味が変わったら、デプロイの前にここで落ちる
describe('deploy.sh の受け入れ検査 (本物の cf)', () => {
  for (const mode of ['production', 'staging']) {
    it(`${mode} --dry-run が通り、ビルドの出力を残さない`, () => {
      // cf は結果を stdout へ、経過 (binding の一覧など) を stderr へ出す
      // CLOUDFLARE_CF_FETCH_ENABLED はここでは渡さない。deploy.sh が自分で止めて
      // いることを、末尾の「外部への接続」が見る
      const { CLOUDFLARE_CF_FETCH_ENABLED: _unset, ...env } = buildEnv({ CLOUDFLARE_API_TOKEN: '' });
      const result = spawnSync(join(workerDir, 'scripts', 'deploy.sh'), [mode, '--dry-run'], {
        cwd: tmpdir(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 0, output);
      // cf が、宣言した binding を認識している
      assert.match(output, new RegExp(`env\\.${ORIGIN_BINDING}\\b.*Federated Credential`));
      assert.match(output, /env\.ORIGIN\b.*Secret/);
      assert.equal(/env\.NOINDEX\b/.test(output), mode === 'staging');
      assert.ok(!existsSync(outputDir), 'ビルドの出力が残っている');
    });
  }
});

describe('実 workerd 上の Worker', () => {
  it('本番の設定で起動して origin の応答を返す', async () => {
    const res = await production.dispatchFetch('https://perldoc.jp/func/chomp');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'origin body');
    // 外側 (Workers Cache) を制御するヘッダーが bundle 後の実ランタイムでも
    // 付くこと。エッジでの消費と HIT/MISS はローカルで観測できないため、
    // ヘッダーの存在だけをここで見る
    assert.equal(res.headers.get('Cloudflare-CDN-Cache-Control'), 'max-age=3600');
  });

  it('本番の設定では X-Robots-Tag を足さない', async () => {
    const res = await production.dispatchFetch('https://perldoc.jp/');
    assert.equal(res.headers.get('X-Robots-Tag'), null);
  });

  // テストの側で NOINDEX を渡さず、cloudflare.config.ts の staging の設定から
  // 読ませる。設定側の配線が抜けると staging が検索結果に出る
  it('staging の設定は NOINDEX を設定ファイルから読む', async () => {
    const res = await staging.dispatchFetch('https://staging.perldoc.jp/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  });

  // diff の分類・正規化 (src/index.js の classifyDiffRequest) が bundle 後の
  // 実ランタイムでも効いていること。cf オプションと MISS→HIT はローカルで
  // 観測できないため、URL の再構築と 400 の遮断だけをここで見る
  it('diff は正規化した target だけを上流 URL に載せる', async () => {
    const captured = captureOrigin(() => HttpResponse.text('diff body'));
    const res = await production.dispatchFetch(
      'https://perldoc.jp/docs/perl/5.42.0/perlfunc.pod/diff?nonce=1&target=perl%2f5.10.1%2fperlfunc.pod',
    );
    assert.equal(res.status, 200);
    assert.deepEqual(captured, [
      `${ORIGIN}/docs/perl/5.42.0/perlfunc.pod/diff?target=perl%2F5.10.1%2Fperlfunc.pod`,
    ]);
  });

  it('重複 target は 400 で、origin に届かない', async () => {
    const captured = captureOrigin(() => HttpResponse.text('diff body'));
    const res = await production.dispatchFetch(
      'https://perldoc.jp/docs/perl/5.42.0/perlfunc.pod/diff?target=a&target=b',
    );
    assert.equal(res.status, 400);
    assert.deepEqual(captured, []);
  });

  it('%2F 入りの diff 形パスは 400 で、origin に届かない', async () => {
    const captured = captureOrigin(() => HttpResponse.text('diff body'));
    const res = await production.dispatchFetch(
      'https://perldoc.jp/docs/perl%2F5.42.0/perlfunc.pod/diff?target=perl%2F5.10.1%2Fperlfunc.pod',
    );
    assert.equal(res.status, 400);
    assert.deepEqual(captured, []);
  });

  // docs.json のクエリ除去が bundle 後の実ランタイムでも効いていること。
  // 内側のキーが 1 つに寄ることはローカルで観測できないため、上流 URL だけを見る
  it('docs.json はクエリを落として上流に渡す', async () => {
    const captured = captureOrigin(() => HttpResponse.json({}));
    const res = await production.dispatchFetch('https://perldoc.jp/static/docs.json?time=1789799603251');
    assert.equal(res.status, 200);
    assert.deepEqual(captured, [`${ORIGIN}/static/docs.json`]);
  });

  // スキャン path の遮断 (src/index.js の isScannerPath、issue #89) が bundle 後の
  // 実ランタイムでも効いていること
  it('スキャン path は origin に届かず 404 を返す', async () => {
    const captured = captureOrigin();
    const res = await production.dispatchFetch('https://perldoc.jp/wp-login.php');
    assert.equal(res.status, 404);
    assert.deepEqual(captured, []);
  });

  // ORIGIN の検証が実ランタイムでも効いていること (設定ミスのまま
  // デプロイされた場合に、origin を叩かず 502 で止まる)
  it('不正な ORIGIN では 502 を返す', async () => {
    const worker = start(productionBuild, { origin: 'not-a-url' });
    try {
      const res = await worker.dispatchFetch('https://perldoc.jp/');
      assert.equal(res.status, 502);
    } finally {
      await worker.dispose();
    }
  });

  // binding 無しでデプロイされた Worker が、認証を付けない素の fetch() で origin を
  // 叩きにいかないこと
  it('binding の無い Worker は origin に届かず 502 を返す', async () => {
    const captured = captureOrigin();
    const worker = start(productionBuild, { withBinding: false });
    try {
      const res = await worker.dispatchFetch('https://perldoc.jp/');
      assert.equal(res.status, 502);
      assert.deepEqual(captured, []);
    } finally {
      await worker.dispose();
    }
  });
});

// ここまでに走ったビルド (cf build)、deploy.sh の dry-run、Miniflare の起動が、
// loopback 以外の名前解決を試みていないこと。cf・Vite plugin・Miniflare の更新で
// 外部への接続が増えたら、デプロイの前にここで落ちる。認証情報を使う本物の
// デプロイが呼ぶ Cloudflare の API は、ここでは通らない。
// 他の describe の後に置く (node:test は同じファイルの中を書いた順に実行する)
describe('外部への接続', () => {
  const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
  const lookups = () =>
    readFileSync(lookupLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

  it('記録は、このプロセスと子プロセスの両方で動いている', async () => {
    const before = lookups().length;
    await dns.promises.lookup('localhost');
    assert.equal(lookups().length, before + 1, 'このプロセスの記録が無い');
    const child = spawnSync(
      process.execPath,
      ['-e', "require('node:dns').lookup('localhost', () => {})", 'canary'],
      { env: buildEnv() },
    );
    assert.equal(child.status, 0, String(child.stderr));
    assert.ok(lookups().some(({ by }) => by === 'canary'), '子プロセスの記録が無い');
  });

  it('ビルド、dry-run、Miniflare の起動は外部のホスト名を引かない', () => {
    assert.deepEqual(lookups().filter(({ host }) => !LOOPBACK.has(host)), []);
  });
});
