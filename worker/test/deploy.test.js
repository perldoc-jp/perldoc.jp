import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import { parseJsonc } from '../scripts/render-config.mjs';

// scripts/deploy.sh が wrangler へ渡す argv を検査する。
//
// PATH の先頭に偽の npm を置き、$PWD・最終 argv・WRANGLER_SEND_METRICS を
// 記録させる。wrapper が足す安全条件 (worker root への cd、絶対 --config、
// --offline --no、ORIGIN の注入、Cloud Run 呼び出し用 binding の注入、
// environment selector の正規化) はすべてここで固定する。
//
// binding の merge (staging の NOINDEX と CLI の ORIGIN の共存) はこの層では
// 証明できない — 偽 npm は wrangler を起動しない。生成した設定を実 wrangler と
// 実 workerd が受け付けることは integration.test.js が同じ生成器
// (scripts/render-config.mjs) を通して確かめる。
const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(workerDir, 'scripts', 'deploy.sh');
const source = parseJsonc(readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8'));
const tmpRoots = [];

after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

function makeTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'pjp-deploy-'));
  tmpRoots.push(dir);
  return dir;
}

// PATH の先頭に置く偽 npm。呼び出しごとに 1 行の JSON を追記する
function fakeNpmDir(recordPath) {
  const dir = makeTmp();
  const npm = join(dir, 'npm');
  const recorder = join(dir, 'record.mjs');
  writeFileSync(recorder, [
    "import { appendFileSync, readFileSync, statSync } from 'node:fs';",
    "import { dirname } from 'node:path';",
    'const argv = process.argv.slice(2);',
    '// secrets file と生成した設定は wrangler 呼び出し中しか存在しないので、',
    '// この場で読む',
    'const read = (flag) => {',
    '  const i = argv.indexOf(flag);',
    '  if (i === -1) return null;',
    '  return {',
    "    content: readFileSync(argv[i + 1], 'utf8'),",
    '    mode: statSync(argv[i + 1]).mode,',
    '    dirMode: statSync(dirname(argv[i + 1])).mode,',
    '  };',
    '};',
    `appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify({`,
    '  cwd: process.cwd(),',
    '  argv,',
    '  metrics: process.env.WRANGLER_SEND_METRICS ?? null,',
    "  secretsFile: read('--secrets-file'),",
    "  configFile: read('--config'),",
    "}) + '\\n');",
  ].join('\n'));
  writeFileSync(npm, [
    '#!/bin/bash',
    `exec node ${JSON.stringify(recorder)} "$@"`,
  ].join('\n'), { mode: 0o755 });
  return dir;
}

const WIF_PROVIDER =
  'projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare';
const INVOKER_SA = 'perldoc-jp-invoker@stub-project.iam.gserviceaccount.com';

function run(args, { origin = 'https://example.run.app', env = {}, cwd = tmpdir() } = {}) {
  const record = join(makeTmp(), 'calls.jsonl');
  const fake = fakeNpmDir(record);
  let status = 0;
  let stderr = '';
  try {
    // shebang (#!/bin/bash) で実行する。PATH の bash を明示すると、macOS で
    // /bin/bash (3.2) と Homebrew の新しい bash の挙動差 (例: set -u と
    // 空配列展開の組み合わせ) をテストが素通しし、手元の
    // ./scripts/deploy.sh 実行だけが壊れる
    execFileSync(script, args, {
      cwd,
      env: {
        ...process.env,
        PATH: `${fake}:${process.env.PATH}`,
        ORIGIN: origin,
        GCP_WORKLOAD_IDENTITY_PROVIDER: WIF_PROVIDER,
        GCP_INVOKER_SERVICE_ACCOUNT: INVOKER_SA,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    status = error.status ?? 1;
    stderr = String(error.stderr ?? '');
  }
  const calls = existsSync(record)
    ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { status, stderr, calls };
}

const count = (argv, value) => argv.filter((a) => a === value).length;

describe('deploy.sh の argv', () => {
  for (const [mode, selector] of [['production', '--env='], ['staging', '--env=staging']]) {
    it(`${mode} は wrangler を 1 回だけ正しい argv で呼ぶ`, () => {
      const { status, calls, stderr } = run([mode]);
      assert.equal(status, 0, stderr);
      assert.equal(calls.length, 1);
      const { cwd, argv, metrics } = calls[0];

      // 呼び出し元の cwd から独立して worker root にいる
      assert.equal(cwd, workerDir);
      assert.equal(metrics, 'false', 'WRANGLER_SEND_METRICS が子プロセスへ届く');

      // npm exec --offline --no -- wrangler deploy の並びが崩れていない
      assert.deepEqual(argv.slice(0, 6),
        ['exec', '--offline', '--no', '--', 'wrangler', 'deploy']);

      // --config はちょうど 1 つで、値は絶対 path。リポジトリの wrangler.jsonc
      // ではなく、binding を足して一時ディレクトリへ書き出した設定を渡す
      assert.equal(count(argv, '--config'), 1);
      const configPath = argv[argv.indexOf('--config') + 1];
      assert.ok(isAbsolute(configPath));
      assert.ok(relative(workerDir, configPath).startsWith('..'), 'worker root の外に書く');
      const config = JSON.parse(calls[0].configFile.content);

      // wrangler.jsonc の内容は、足した binding と main 以外そのまま引き継ぐ
      const strip = ({ main: _main, federated_credentials: _binding, ...rest }) => rest;
      assert.deepEqual(
        { ...strip(config), env: { staging: strip(config.env.staging) } },
        { ...strip(source), env: { staging: strip(source.env.staging) } },
      );
      assert.deepEqual(Object.keys(config.env), ['staging']);
      // 設定ファイルの場所が変わるので main は絶対 path にする
      assert.equal(config.main, join(workerDir, 'src', 'index.js'));

      // Cloud Run 呼び出し用の binding。federated_credentials は環境間で
      // 継承されないので、top-level と staging の両方に同じものが要る。
      // target_url は Worker が fetch する ORIGIN と同じ値
      const binding = [{
        binding: 'CLOUD_RUN',
        provider: 'gcp',
        workload_identity_provider: WIF_PROVIDER,
        service_account: INVOKER_SA,
        target_url: 'https://example.run.app',
      }];
      assert.deepEqual(config.federated_credentials, binding);
      assert.deepEqual(config.env.staging.federated_credentials, binding);

      // 値 (project number / ID) を含むので、ファイルもディレクトリも
      // 他ユーザーから読めない。wrangler 終了後は残さない (EXIT trap)
      assert.equal(calls[0].configFile.mode & 0o777, 0o600);
      assert.equal(calls[0].configFile.dirMode & 0o777, 0o700);
      assert.ok(!existsSync(dirname(configPath)), '一時ディレクトリが残っている');

      // environment selector はちょうど 1 つ
      assert.equal(argv.filter((a) => a.startsWith('--env')).length, 1);
      assert.ok(argv.includes(selector));

      // ORIGIN は平文の --var ではなく secrets file で渡す (§7 の分類。
      // 値を dashboard の平文 Variable に置かない)
      assert.equal(count(argv, '--var'), 0);
      assert.equal(count(argv, '--secrets-file'), 1);
      const secretsPath = argv[argv.indexOf('--secrets-file') + 1];
      assert.equal(calls[0].secretsFile.content, 'ORIGIN=https://example.run.app\n');
      // 0600 (wrangler 呼び出し中に他ユーザーから読ませない)
      assert.equal(calls[0].secretsFile.mode & 0o777, 0o600);
      // wrangler 終了後は残さない (EXIT trap)
      assert.ok(!existsSync(secretsPath), 'secrets file が残っている');

      // dry-run 形式でなければ付かない
      assert.equal(count(argv, '--dry-run'), 0);
      assert.equal(count(argv, '--outdir'), 0);
    });
  }

  it('CLOUDFLARE_ENV があっても production は --env= に正規化する', () => {
    const { status, calls } = run(['production'], { env: { CLOUDFLARE_ENV: 'staging' } });
    assert.equal(status, 0);
    assert.ok(calls[0].argv.includes('--env='));
    assert.equal(calls[0].argv.filter((a) => a.startsWith('--env')).length, 1);
  });

  it('--dry-run では --dry-run と --outdir がそれぞれ 1 つ', () => {
    const outdir = join(makeTmp(), 'out');
    const { status, calls, stderr } = run(['staging', '--dry-run', outdir]);
    assert.equal(status, 0, stderr);
    const { argv } = calls[0];
    assert.equal(count(argv, '--dry-run'), 1);
    assert.equal(count(argv, '--outdir'), 1);
    assert.equal(argv[argv.indexOf('--outdir') + 1], outdir);
  });
});

describe('deploy.sh が拒否する入力', () => {
  const rejected = {
    'モード無し': [],
    '未知のモード': ['prod'],
    'wrangler のオプション直指定': ['production', '--var', 'ORIGIN:https://x.run.app'],
    'wrangler のオプション直指定 (--secrets-file)': ['production', '--secrets-file', '/tmp/x'],
    '--dry-run に outdir が無い': ['production', '--dry-run'],
    '--dry-run に引数が多い': ['production', '--dry-run', '/tmp/a', '/tmp/b'],
    '余分な引数': ['production', 'staging'],
  };
  for (const [label, args] of Object.entries(rejected)) {
    it(`${label} は非ゼロで、npm を呼ばない`, () => {
      const { status, calls } = run(args);
      assert.notEqual(status, 0);
      assert.equal(calls.length, 0);
    });
  }

  it('不正な ORIGIN では npm を呼ばない', () => {
    const { status, calls } = run(['production'], { origin: 'https://evil.example' });
    assert.notEqual(status, 0);
    assert.equal(calls.length, 0);
  });

  // wrangler は deploy のログに target_url を出す。CI のマスクは secret の
  // 完全一致にしか働かないので、ORIGIN と 1 文字でも違う値を設定へ書かない
  it('末尾スラッシュ付きの ORIGIN では npm を呼ばない', () => {
    const { status, calls, stderr } = run(['production'], { origin: 'https://example.run.app/' });
    assert.notEqual(status, 0);
    assert.match(stderr, /bare origin/);
    assert.equal(calls.length, 0);
  });

  // binding の値が欠けたまま wrangler を呼ぶと、binding の無い (= 全リクエストが
  // 502 になる) Worker や、交換に必ず失敗する Worker がデプロイされる
  const badBindingEnv = {
    'GCP_WORKLOAD_IDENTITY_PROVIDER が無い': { GCP_WORKLOAD_IDENTITY_PROVIDER: '' },
    'GCP_WORKLOAD_IDENTITY_PROVIDER が project ID 形式': {
      GCP_WORKLOAD_IDENTITY_PROVIDER:
        'projects/stub-project/locations/global/workloadIdentityPools/workers/providers/cloudflare',
    },
    'GCP_INVOKER_SERVICE_ACCOUNT が無い': { GCP_INVOKER_SERVICE_ACCOUNT: '' },
    'GCP_INVOKER_SERVICE_ACCOUNT が email でない': { GCP_INVOKER_SERVICE_ACCOUNT: 'perldoc-jp-invoker' },
  };
  for (const [label, env] of Object.entries(badBindingEnv)) {
    it(`${label} なら npm を呼ばず、値をエラーに出さない`, () => {
      const { status, calls, stderr } = run(['production'], { env });
      assert.notEqual(status, 0);
      assert.equal(calls.length, 0);
      for (const value of Object.values(env)) {
        if (value !== '') assert.ok(!stderr.includes(value));
      }
    });
  }

  describe('<outdir> の安全条件', () => {
    it('相対 path は拒否する (worker root へ書き込ませない)', () => {
      const { status, calls, stderr } = run(['production', '--dry-run', 'out']);
      assert.notEqual(status, 0);
      assert.match(stderr, /absolute path/);
      assert.equal(calls.length, 0);
    });

    it('既存ディレクトリは拒否する', () => {
      const dir = makeTmp();
      const { status, calls } = run(['production', '--dry-run', dir]);
      assert.notEqual(status, 0);
      assert.equal(calls.length, 0);
    });

    it('既存ファイルは拒否する', () => {
      const file = join(makeTmp(), 'f');
      writeFileSync(file, '');
      const { status, calls } = run(['production', '--dry-run', file]);
      assert.notEqual(status, 0);
      assert.equal(calls.length, 0);
    });

    it('dangling symlink も拒否する (-e だけでは見逃す)', () => {
      const link = join(makeTmp(), 'link');
      symlinkSync(join(tmpdir(), 'pjp-nonexistent-target'), link);
      const { status, calls } = run(['production', '--dry-run', link]);
      assert.notEqual(status, 0);
      assert.equal(calls.length, 0);
    });
  });
});
