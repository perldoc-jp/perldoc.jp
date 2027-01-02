import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import {
  readDeployEnv,
  validateServiceAccount,
  validateWorkloadIdentityProvider,
} from '../scripts/deploy-env.mjs';

// scripts/deploy-env.mjs (デプロイのたびに環境変数で受け取る値の検証) の単体テスト。
// cloudflare.config.ts がこれを通して値を読むことと、検証に落ちた値では cf が
// 何もビルドしないことは integration.test.js が、scripts/deploy.sh が cf を呼ぶ前に
// 同じ検証を通すことは deploy.test.js が見る。
const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(workerDir, 'scripts', 'deploy-env.mjs');

const ORIGIN = 'https://perldoc-jp-123456789012.asia-northeast1.run.app';
const WIF_PROVIDER =
  'projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare';
const INVOKER_SA = 'perldoc-jp-invoker@stub-project.iam.gserviceaccount.com';

const tmpRoots = [];
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

const env = (overrides = {}) => ({
  ORIGIN,
  GCP_WORKLOAD_IDENTITY_PROVIDER: WIF_PROVIDER,
  GCP_INVOKER_SERVICE_ACCOUNT: INVOKER_SA,
  ...overrides,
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

describe('readDeployEnv', () => {
  it('3 つの値を、受け取った文字列のまま返す', () => {
    assert.deepEqual(readDeployEnv(env()), {
      origin: ORIGIN,
      workloadIdentityProvider: WIF_PROVIDER,
      serviceAccount: INVOKER_SA,
    });
  });

  it('不正な ORIGIN は拒否する', () => {
    assert.throws(() => readDeployEnv(env({ ORIGIN: 'https://evil.example' })), /invalid ORIGIN/);
    assert.throws(() => readDeployEnv(env({ ORIGIN: undefined })), /invalid ORIGIN/);
  });

  // cf は deploy のログに binding の targetUrl を出す。CI のマスクは secret の
  // 完全一致にしか働かないので、ORIGIN と違う文字列を設定へ書かない
  it('末尾スラッシュ付きの ORIGIN は拒否する', () => {
    assert.throws(() => readDeployEnv(env({ ORIGIN: `${ORIGIN}/` })), /bare origin/);
  });

  it('binding の値が欠けていれば拒否する', () => {
    assert.throws(
      () => readDeployEnv(env({ GCP_WORKLOAD_IDENTITY_PROVIDER: undefined })),
      /invalid GCP_WORKLOAD_IDENTITY_PROVIDER/,
    );
    assert.throws(
      () => readDeployEnv(env({ GCP_INVOKER_SERVICE_ACCOUNT: undefined })),
      /invalid GCP_INVOKER_SERVICE_ACCOUNT/,
    );
  });

  it('エラーに入力値を含めない', () => {
    const provider = 'projects/stub-project/locations/global/workloadIdentityPools/workers/providers/cloudflare';
    for (const overrides of [
      { ORIGIN: 'https://secret-host.example' },
      { GCP_WORKLOAD_IDENTITY_PROVIDER: provider },
      { GCP_INVOKER_SERVICE_ACCOUNT: 'secret-account' },
    ]) {
      assert.throws(() => readDeployEnv(env(overrides)), (error) => {
        for (const value of Object.values(overrides)) assert.ok(!error.message.includes(value));
        return true;
      });
    }
  });
});

describe('deploy-env.mjs の CLI', () => {
  const cli = (overrides, path = script) => {
    try {
      execFileSync(process.execPath, [path], {
        env: { ...process.env, ...env(overrides) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stderr: '' };
    } catch (error) {
      return { status: error.status ?? 1, stderr: String(error.stderr ?? '') };
    }
  };

  it('正しい値なら 0 で終わる', () => {
    assert.equal(cli().status, 0);
  });

  it('不正な値なら非ゼロで終わり、値を出さない', () => {
    const { status, stderr } = cli({ GCP_INVOKER_SERVICE_ACCOUNT: 'secret-account' });
    assert.equal(status, 1);
    assert.match(stderr, /invalid GCP_INVOKER_SERVICE_ACCOUNT/);
    assert.ok(!stderr.includes('secret-account'));
  });

  // import.meta.url は symlink を解決した path になる。argv の path をそのまま
  // 比べて「直接実行されたか」を判定すると、symlink 越しの起動では何も検査せずに
  // 0 で終わる
  it('symlink 越しの path で起動しても検査する', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pjp-deploy-env-'));
    tmpRoots.push(dir);
    symlinkSync(workerDir, join(dir, 'worker'));
    const linked = join(dir, 'worker', 'scripts', 'deploy-env.mjs');
    assert.equal(cli({}, linked).status, 0);
    assert.equal(cli({ ORIGIN: 'https://evil.example' }, linked).status, 1);
  });
});
