// 実際の workerd と wrangler.jsonc の組で Worker を動かす統合テスト。
//
// proxy.test.js は fetch を差し替えてハンドラを直接呼ぶので速い代わりに、
// 設定ファイルの読み取りとランタイムの起動は通らない。compatibility_date が
// 同梱の workerd で扱えない値になっていても Node のテストは通ってしまった
// 実績があるので、実ランタイムでの起動も常時回す。
//
// 検証はランタイムと設定の配線に絞る。外向きの fetch は harness が Node 側へ
// 中継したうえで MSW が横取りするが、その経路ではリクエストヘッダが
// 中継されず、ネットワークエラーも 500 応答に化ける。ヘッダの組み立てと
// origin 障害時の 502 は proxy.test.js が Workers の意味論のまま検証している。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw';
import { createTestHarness, experimental_readRawConfig } from 'wrangler';

import { parseJsonc, renderConfig } from '../scripts/render-config.mjs';
import { ORIGIN_BINDING } from '../src/origin.js';

// 厳格な ORIGIN の検証 (src/origin.js) を通す必要があるので、stub も
// run.app のホスト名にする
const ORIGIN = 'https://perldoc-jp-stub.asia-northeast1.run.app';

const network = setupServer(
  http.get(`${ORIGIN}/*`, () => HttpResponse.text('origin body')),
);

// デプロイと同じ生成器 (scripts/render-config.mjs) で、wrangler.jsonc に
// Cloud Run 呼び出し用の binding を足した設定を作って読ませる。binding が
// wrangler.jsonc の他の設定と一緒に実 wrangler の検証を通ることも、ここで
// 確かめていることになる
const sourceConfigPath = new URL('../wrangler.jsonc', import.meta.url);
const workDir = mkdtempSync(join(tmpdir(), 'pjp-integration-'));
const configPath = join(workDir, 'wrangler.json');
writeFileSync(configPath, JSON.stringify(renderConfig({
  source: readFileSync(sourceConfigPath, 'utf8'),
  origin: ORIGIN,
  workloadIdentityProvider:
    'projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare',
  serviceAccount: 'perldoc-jp-invoker@stub-project.iam.gserviceaccount.com',
})));

// federated_credentials binding は Cloudflare 上でしか資格情報を得られず、
// ローカルの workerd では fetch が失敗する。テストでは binding を、受けた
// リクエストをそのまま fetch する Worker に差し替える (その fetch は harness が
// Node 側へ中継し、MSW が横取りする)。本物の binding が担う ID トークンの
// 付与と target_url 以外への送信拒否は、ここでは再現されない
const stubPath = join(workDir, 'origin-stub.js');
writeFileSync(stubPath, 'export default { fetch: (request) => fetch(request) };\n');
const originStub = {
  config: { name: 'origin-stub', main: stubPath, compatibility_date: '2026-07-25' },
};
const bindingOverrides = { [ORIGIN_BINDING]: 'origin-stub' };

const production = createTestHarness({
  workers: [{ configPath, vars: { ORIGIN }, bindingOverrides }, originStub],
});
// staging は NOINDEX を上書きせず、wrangler.jsonc の env.staging から
// 読ませる (設定側の配線が抜けていないかを見る)
const staging = createTestHarness({
  workers: [{ configPath, env: 'staging', vars: { ORIGIN }, bindingOverrides }, originStub],
});

before(async () => {
  network.listen({ onUnhandledRequest: 'error' });
  await production.listen();
  await staging.listen();
});
// テストごとに、差し替えたハンドラと Worker 側の状態を戻す
afterEach(async () => {
  network.resetHandlers();
  await production.reset();
  await staging.reset();
});
after(async () => {
  network.close();
  await production.close();
  await staging.close();
  rmSync(workDir, { recursive: true, force: true });
});

// デプロイ用の設定は、scripts/render-config.mjs が自前のパーサー (parseJsonc) で
// wrangler.jsonc を読んで作る。deploy.test.js は「wrangler.jsonc の内容を
// そのまま引き継ぐ」ことを見るが、その期待値も同じパーサーで作るので、
// パーサーが実際の wrangler.jsonc を読み違えても気づけない (読み違えた項目は、
// デプロイされる設定から黙って消えるか変わる)。wrangler 自身のパーサーが読んだ
// 結果と突き合わせて、読み方が一致していることを固定する
describe('wrangler.jsonc の読み取り', () => {
  it('parseJsonc の結果は wrangler が読んだ設定と一致する', () => {
    const { rawConfig } = experimental_readRawConfig({
      config: fileURLToPath(sourceConfigPath),
    });
    assert.deepEqual(parseJsonc(readFileSync(sourceConfigPath, 'utf8')), rawConfig);
  });
});

describe('実 workerd 上の Worker', () => {
  it('本番の設定で起動して origin の応答を返す', async () => {
    const res = await production.fetch('https://perldoc.jp/func/chomp');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'origin body');
    // 外側 (Workers Cache) を制御するヘッダーが bundle 後の実ランタイムでも
    // 付くこと。エッジでの消費と HIT/MISS はローカルで観測できないため、
    // ヘッダーの存在だけをここで見る
    assert.equal(res.headers.get('Cloudflare-CDN-Cache-Control'), 'max-age=3600');
  });

  it('本番の設定では X-Robots-Tag を足さない', async () => {
    const res = await production.fetch('https://perldoc.jp/');
    assert.equal(res.headers.get('X-Robots-Tag'), null);
  });

  // --var での手渡しではなく wrangler.jsonc の env.staging.vars を読ませる。
  // 設定側の配線が抜けると staging が検索結果に出る
  it('staging の設定は NOINDEX を設定ファイルから読む', async () => {
    const res = await staging.fetch('https://staging.perldoc.jp/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  });

  // diff の分類・正規化 (src/index.js の classifyDiffRequest) が bundle 後の
  // 実ランタイムでも効いていること。cf オプションと MISS→HIT はローカルで
  // 観測できないため、URL の再構築と 400 の遮断だけをここで見る
  it('diff は正規化した target だけを上流 URL に載せる', async () => {
    const captured = [];
    network.use(
      http.get(`${ORIGIN}/*`, ({ request }) => {
        captured.push(request.url);
        return HttpResponse.text('diff body');
      }),
    );
    const res = await production.fetch(
      'https://perldoc.jp/docs/perl/5.42.0/perlfunc.pod/diff?nonce=1&target=perl%2f5.10.1%2fperlfunc.pod',
    );
    assert.equal(res.status, 200);
    assert.deepEqual(captured, [
      `${ORIGIN}/docs/perl/5.42.0/perlfunc.pod/diff?target=perl%2F5.10.1%2Fperlfunc.pod`,
    ]);
  });

  it('重複 target は 400 で、origin に届かない', async () => {
    const captured = [];
    network.use(
      http.get(`${ORIGIN}/*`, ({ request }) => {
        captured.push(request.url);
        return HttpResponse.text('diff body');
      }),
    );
    const res = await production.fetch(
      'https://perldoc.jp/docs/perl/5.42.0/perlfunc.pod/diff?target=a&target=b',
    );
    assert.equal(res.status, 400);
    assert.deepEqual(captured, []);
  });

  it('%2F 入りの diff 形パスは 400 で、origin に届かない', async () => {
    const captured = [];
    network.use(
      http.get(`${ORIGIN}/*`, ({ request }) => {
        captured.push(request.url);
        return HttpResponse.text('diff body');
      }),
    );
    const res = await production.fetch(
      'https://perldoc.jp/docs/perl%2F5.42.0/perlfunc.pod/diff?target=perl%2F5.10.1%2Fperlfunc.pod',
    );
    assert.equal(res.status, 400);
    assert.deepEqual(captured, []);
  });

  // docs.json のクエリ除去が bundle 後の実ランタイムでも効いていること。
  // 内側のキーが 1 つに寄ることはローカルで観測できないため、上流 URL だけを見る
  it('docs.json はクエリを落として上流に渡す', async () => {
    const captured = [];
    network.use(
      http.get(`${ORIGIN}/*`, ({ request }) => {
        captured.push(request.url);
        return HttpResponse.json({});
      }),
    );
    const res = await production.fetch('https://perldoc.jp/static/docs.json?time=1789799603251');
    assert.equal(res.status, 200);
    assert.deepEqual(captured, [`${ORIGIN}/static/docs.json`]);
  });

  // スキャン path の遮断 (src/index.js の isScannerPath、issue #89) が bundle 後の
  // 実ランタイムでも効いていること
  it('スキャン path は origin に届かず 404 を返す', async () => {
    const captured = [];
    network.use(
      http.get(`${ORIGIN}/*`, ({ request }) => {
        captured.push(request.url);
        return HttpResponse.text('origin body');
      }),
    );
    const res = await production.fetch('https://perldoc.jp/wp-login.php');
    assert.equal(res.status, 404);
    assert.deepEqual(captured, []);
  });

  // ORIGIN の検証が実ランタイムでも効いていること (設定ミスのまま
  // デプロイされた場合に、origin を叩かず 502 で止まる)
  it('不正な ORIGIN では 502 を返す', async () => {
    const harness = createTestHarness({
      workers: [{ configPath, vars: { ORIGIN: 'not-a-url' }, bindingOverrides }, originStub],
    });
    try {
      await harness.listen();
      const res = await harness.fetch('https://perldoc.jp/');
      assert.equal(res.status, 502);
    } finally {
      await harness.close();
    }
  });

  // リポジトリの wrangler.jsonc は binding を持たない (scripts/deploy.sh が
  // デプロイのたびに足す)。binding 無しでデプロイされた Worker が、認証を
  // 付けない素の fetch() で origin を叩きにいかないこと
  it('binding の無い設定では origin に届かず 502 を返す', async () => {
    const captured = [];
    network.use(
      http.get(`${ORIGIN}/*`, ({ request }) => {
        captured.push(request.url);
        return HttpResponse.text('origin body');
      }),
    );
    const harness = createTestHarness({
      workers: [{ configPath: sourceConfigPath, vars: { ORIGIN } }],
    });
    try {
      await harness.listen();
      const res = await harness.fetch('https://perldoc.jp/');
      assert.equal(res.status, 502);
      assert.deepEqual(captured, []);
    } finally {
      await harness.close();
    }
  });
});
