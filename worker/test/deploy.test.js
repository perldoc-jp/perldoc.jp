import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import { TOOLS, checkToolVersions } from '../scripts/assert-tools.mjs';

// scripts/deploy.sh と scripts/cf.sh が Cloudflare CLI (cf) へ渡す argv を検査する。
//
// 必要なファイルだけを写した別の worker root を作り、その node_modules/.bin/cf に
// 偽の cf を置いて、$PWD・argv・環境変数・umask・secrets file を記録させる。
// wrapper が足す安全条件 (worker root への cd、--mode の明示、ORIGIN の注入、
// 値の検証、一時ファイルの後始末、固定した版の検査) はすべてここで固定する。
// 写しを使うのは、deploy.sh が worker root の .cloudflare (ビルドの出力) を消す
// ためで、本物の worker root で走らせると、同時に走る integration.test.js の
// ビルドを壊す。
//
// 偽の cf は何もビルドしない。本物の cf がこの argv と cloudflare.config.ts を
// 受け付けること、その出力が実 workerd で動くことは integration.test.js が見る。
const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pinned = JSON.parse(readFileSync(join(workerDir, 'package.json'), 'utf8')).devDependencies;
const tmpRoots = [];

after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

function makeTmp() {
  // macOS の $TMPDIR は symlink 越しなので、比較に使えるよう解決しておく
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pjp-deploy-')));
  tmpRoots.push(dir);
  return dir;
}

// 偽の cf。呼び出しごとに 1 行の JSON を <worker root>/calls.jsonl へ追記する。
// secrets file は cf の呼び出し中しか存在しないので、この場で読む。本物の cf が
// ビルドの出力を書く場所 (.cloudflare) には目印のファイルを置き、後始末を
// 確かめられるようにする
const RECORDER = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const root = process.env.FAKE_CF_ROOT;
const argv = process.argv.slice(2);
const read = (flag) => {
  const i = argv.indexOf(flag);
  if (i === -1) return null;
  return {
    content: readFileSync(argv[i + 1], 'utf8'),
    mode: statSync(argv[i + 1]).mode,
    dirMode: statSync(dirname(argv[i + 1])).mode,
  };
};
const cwd = process.cwd();
appendFileSync(join(root, 'calls.jsonl'), JSON.stringify({
  cwd,
  cwdMode: statSync(cwd).mode,
  cwdEntries: readdirSync(cwd),
  argv,
  telemetry: process.env.CF_SEND_TELEMETRY ?? null,
  doNotTrack: process.env.DO_NOT_TRACK ?? null,
  cfFetch: process.env.CLOUDFLARE_CF_FETCH_ENABLED ?? null,
  umask: process.umask(),
  staleOutput: existsSync(join(root, '.cloudflare', 'stale')),
  secretsFile: read('--secrets-file'),
}) + '\\n');
if (argv[0] === 'deploy') {
  mkdirSync(join(root, '.cloudflare', 'output'), { recursive: true });
  writeFileSync(join(root, '.cloudflare', 'output', 'built'), '');
}
process.exit(Number(process.env.FAKE_CF_EXIT ?? 0));
`;

// installed: ツール名 → node_modules に入っていることにする版 (null は未インストール)。
// 既定は package.json で固定した版
function workerCopy(installed = {}) {
  const dir = makeTmp();
  cpSync(join(workerDir, 'scripts'), join(dir, 'scripts'), { recursive: true });
  cpSync(join(workerDir, 'src'), join(dir, 'src'), { recursive: true });
  for (const file of ['package.json', 'cloudflare.config.ts', 'vite.config.ts']) {
    cpSync(join(workerDir, file), join(dir, file));
  }
  for (const name of TOOLS) {
    const version = name in installed ? installed[name] : pinned[name];
    if (version === null) continue;
    const packageDir = join(dir, 'node_modules', ...name.split('/'));
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name, version }));
  }
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '.bin', 'recorder.mjs'), RECORDER);
  writeFileSync(join(dir, 'node_modules', '.bin', 'cf'), [
    '#!/bin/bash',
    `FAKE_CF_ROOT=${JSON.stringify(dir)} exec node ${JSON.stringify(join(dir, 'node_modules', '.bin', 'recorder.mjs'))} "$@"`,
  ].join('\n'), { mode: 0o755 });
  return dir;
}

const ORIGIN = 'https://example.run.app';
const WIF_PROVIDER =
  'projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare';
const INVOKER_SA = 'perldoc-jp-invoker@stub-project.iam.gserviceaccount.com';

function run(name, args, { dir = workerCopy(), origin = ORIGIN, env = {}, cwd = tmpdir() } = {}) {
  let status = 0;
  let stderr = '';
  try {
    // shebang (#!/bin/bash) で実行する。PATH の bash を明示すると、macOS で
    // /bin/bash (3.2) と Homebrew の新しい bash の挙動差 (例: set -u と
    // 空配列展開の組み合わせ) をテストが素通しし、手元の
    // ./scripts/deploy.sh 実行だけが壊れる
    execFileSync(join(dir, 'scripts', name), args, {
      cwd,
      env: {
        ...process.env,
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
  const record = join(dir, 'calls.jsonl');
  const calls = existsSync(record)
    ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { dir, status, stderr, calls };
}
const deploy = (args, options) => run('deploy.sh', args, options);
const cf = (args, options) => run('cf.sh', args, options);

// deploy.sh が使う一時ディレクトリ。secrets file の path から見つける
const secretsPath = (argv) => argv[argv.indexOf('--secrets-file') + 1];

describe('deploy.sh の argv', () => {
  for (const mode of ['production', 'staging']) {
    it(`${mode} は cf を 1 回だけ正しい argv で呼ぶ`, () => {
      const { dir, status, calls, stderr } = deploy([mode]);
      assert.equal(status, 0, stderr);
      assert.equal(calls.length, 1);
      const { cwd, argv, telemetry, doNotTrack, cfFetch, umask, secretsFile } = calls[0];

      // 呼び出し元の cwd から独立して worker root にいる (cf は cwd の
      // cloudflare.config.ts を読み、cwd の .cloudflare へ出力する)
      assert.equal(cwd, dir);
      assert.equal(telemetry, 'false', 'CF_SEND_TELEMETRY が子プロセスへ届く');
      assert.equal(doNotTrack, '1', 'DO_NOT_TRACK が子プロセスへ届く');
      // ビルドが workers.cloudflare.com へ cf.json を取りに行かない
      assert.equal(cfFetch, 'false', 'CLOUDFLARE_CF_FETCH_ENABLED が子プロセスへ届く');

      // argv はこれで全部。mode は必ず明示し、dry-run 形式でなければ
      // --dry-run は付かない。上書きを強制する --force も付けない
      const path = secretsPath(argv);
      assert.deepEqual(argv, ['deploy', '--mode', mode, '--secrets-file', path]);

      // ORIGIN は平文の binding ではなく secrets file で渡す (§7 の分類。
      // 値を dashboard の平文 Variable に置かない)。dotenv 形式は cf が値の中の
      // $VAR を展開するので、JSON で書く
      assert.ok(isAbsolute(path));
      assert.ok(relative(dir, path).startsWith('..'), 'worker root の外に書く');
      assert.deepEqual(JSON.parse(secretsFile.content), { ORIGIN });
      // 0600 のファイルを 0700 のディレクトリに置く (cf の呼び出し中に
      // 他ユーザーから読ませない)
      assert.equal(secretsFile.mode & 0o777, 0o600);
      assert.equal(secretsFile.dirMode & 0o777, 0o700);
      // cf 終了後は残さない (EXIT trap)
      assert.ok(!existsSync(dirname(path)), '一時ディレクトリが残っている');

      // cf が書くビルドの出力は、binding の値 (project number / ID) を含む。
      // 他ユーザーから読めないモードで作らせ、cf 終了後は残さない
      assert.equal(umask, 0o077);
      assert.ok(!existsSync(join(dir, '.cloudflare')), 'ビルドの出力が残っている');

      // 値は環境変数と secrets file でだけ渡す (argv は ps から見える)
      for (const value of [ORIGIN, WIF_PROVIDER, INVOKER_SA]) {
        assert.ok(!argv.some((a) => a.includes(value)));
      }
    });
  }

  // Wrangler は --env の無い deploy で CLOUDFLARE_ENV の環境を選んだ。cf の mode は
  // argv でしか選ばないが、環境変数に左右されないことを固定しておく
  it('CLOUDFLARE_ENV があっても production は --mode production のまま', () => {
    const { status, calls } = deploy(['production'], { env: { CLOUDFLARE_ENV: 'staging' } });
    assert.equal(status, 0);
    assert.deepEqual(calls[0].argv.slice(0, 3), ['deploy', '--mode', 'production']);
    assert.equal(calls[0].argv.filter((a) => a === '--mode').length, 1);
  });

  it('--dry-run では --dry-run がちょうど 1 つ付く', () => {
    const { status, calls, stderr } = deploy(['staging', '--dry-run']);
    assert.equal(status, 0, stderr);
    const { argv } = calls[0];
    assert.deepEqual(argv, ['deploy', '--mode', 'staging', '--secrets-file', secretsPath(argv), '--dry-run']);
  });

  // cf は出力先を変えられず、必ず worker root の .cloudflare に書く。前回の
  // 残り (別の mode の設定かもしれない) を混ぜたままデプロイしない
  it('前回のビルドの出力を消してから cf を呼ぶ', () => {
    const dir = workerCopy();
    mkdirSync(join(dir, '.cloudflare'));
    writeFileSync(join(dir, '.cloudflare', 'stale'), '');
    const { status, calls } = deploy(['production'], { dir });
    assert.equal(status, 0);
    assert.equal(calls[0].staleOutput, false);
  });

  it('cf が失敗したら非ゼロで終わり、一時ファイルとビルドの出力を残さない', () => {
    const { dir, status, calls } = deploy(['production'], { env: { FAKE_CF_EXIT: '3' } });
    assert.equal(status, 3);
    assert.equal(calls.length, 1);
    assert.ok(!existsSync(dirname(secretsPath(calls[0].argv))));
    assert.ok(!existsSync(join(dir, '.cloudflare')));
  });
});

describe('deploy.sh が拒否する入力', () => {
  const rejected = {
    'モード無し': [],
    '未知のモード': ['prod'],
    'cf のオプション直指定 (--force)': ['production', '--force'],
    'cf のオプション直指定 (--mode)': ['production', '--mode', 'staging'],
    'cf のオプション直指定 (--secrets-file)': ['production', '--secrets-file', '/tmp/x'],
    // Wrangler の頃の形式 (--dry-run <outdir>)。cf は出力先を受け取らない
    '--dry-run に引数がある': ['production', '--dry-run', '/tmp/a'],
    '余分な引数': ['production', 'staging'],
  };
  for (const [label, args] of Object.entries(rejected)) {
    it(`${label} は非ゼロで、cf を呼ばない`, () => {
      const { status, calls } = deploy(args);
      assert.notEqual(status, 0);
      assert.equal(calls.length, 0);
    });
  }

  it('不正な ORIGIN では cf を呼ばない', () => {
    const { status, calls } = deploy(['production'], { origin: 'https://evil.example' });
    assert.notEqual(status, 0);
    assert.equal(calls.length, 0);
  });

  // cf は deploy のログに binding の targetUrl を出す。CI のマスクは secret の
  // 完全一致にしか働かないので、ORIGIN と 1 文字でも違う値を設定へ書かない
  it('末尾スラッシュ付きの ORIGIN では cf を呼ばない', () => {
    const { status, calls, stderr } = deploy(['production'], { origin: `${ORIGIN}/` });
    assert.notEqual(status, 0);
    assert.match(stderr, /bare origin/);
    assert.equal(calls.length, 0);
  });

  // binding の値が欠けたまま、または交換に必ず失敗する形式のままデプロイしない。
  // どちらも全リクエストが 502 になる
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
    it(`${label} なら cf を呼ばず、値をエラーに出さない`, () => {
      const { status, calls, stderr } = deploy(['production'], { env });
      assert.notEqual(status, 0);
      assert.equal(calls.length, 0);
      for (const value of Object.values(env)) {
        if (value !== '') assert.ok(!stderr.includes(value));
      }
    });
  }
});

// cf は cwd に cloudflare.config.ts があると、API を呼ぶだけのコマンドでも
// それを評価する。このリポジトリの設定は mode と環境変数が無いと例外で止まるので、
// デプロイの一覧やロールバックのコマンドは設定の無いディレクトリから呼ぶ
describe('cf.sh', () => {
  it('引数をそのまま渡し、設定ファイルの無い一時ディレクトリから cf を呼ぶ', () => {
    const args = ['workers', 'deployments', 'list', '--worker', 'perldoc-jp'];
    // デプロイ用の値が無くても動く (設定を評価しないため)
    const { dir, status, calls, stderr } = cf(args, {
      origin: '',
      env: { GCP_WORKLOAD_IDENTITY_PROVIDER: '', GCP_INVOKER_SERVICE_ACCOUNT: '' },
    });
    assert.equal(status, 0, stderr);
    assert.equal(calls.length, 1);
    const { cwd, cwdMode, cwdEntries, argv, telemetry, doNotTrack } = calls[0];
    assert.deepEqual(argv, args);
    assert.ok(relative(dir, cwd).startsWith('..'), 'worker root の外から呼ぶ');
    assert.deepEqual(cwdEntries, []);
    assert.equal(cwdMode & 0o777, 0o700);
    assert.ok(!existsSync(cwd), '一時ディレクトリが残っている');
    assert.equal(telemetry, 'false');
    assert.equal(doNotTrack, '1');
  });

  it('cf の終了コードをそのまま返す', () => {
    const { status, calls } = cf(['auth', 'whoami'], { env: { FAKE_CF_EXIT: '4' } });
    assert.equal(status, 4);
    assert.ok(!existsSync(calls[0].cwd));
  });

  it('引数無しは非ゼロで、cf を呼ばない', () => {
    const { status, calls } = cf([]);
    assert.notEqual(status, 0);
    assert.equal(calls.length, 0);
  });

  // 設定の無い場所から呼ぶと、cf は新しいプロジェクトの作成などを案内する。
  // デプロイの入口を deploy.sh の 1 つに保つ
  for (const command of ['build', 'deploy', 'dev', 'init', 'migrate', 'previews']) {
    it(`${command} は非ゼロで、cf を呼ばない`, () => {
      const { status, calls, stderr } = cf([command]);
      assert.notEqual(status, 0);
      assert.match(stderr, /deploy\.sh/);
      assert.equal(calls.length, 0);
    });
  }

  // 本物の cf で、設定を評価せずに API のコマンドを組み立てられること。
  // --dry-run は送るはずのリクエストを表示するだけで、資格情報も通信も要らない
  it('本物の cf が worker root の設定を評価せずに動く', () => {
    const out = execFileSync(
      join(workerDir, 'scripts', 'cf.sh'),
      ['workers', 'deployments', 'list', '--worker', 'perldoc-jp', '--dry-run'],
      {
        cwd: workerDir,
        env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CLOUDFLARE_API_TOKEN: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    assert.match(String(out), /workers\/scripts\/perldoc-jp\/deployments/);
  });
});

// deploy.sh と cf.sh は、node_modules に入っている cf をそのまま使う。ブランチの
// 切り替えなどで以前の版が残っている手元からのデプロイを、cf を呼ぶ前に止める。
// cf はビルドを @cloudflare/vite-plugin と vite に任せるので、3 つとも見る
describe('node_modules のツールの版', () => {
  it('package.json と同じ版なら cf を呼ぶ', () => {
    const { status, calls, stderr } = deploy(['production']);
    assert.equal(status, 0, stderr);
    assert.equal(calls.length, 1);
  });

  for (const name of TOOLS) {
    for (const [label, version] of [
      ['古い版', '0.0.1'],
      ['新しい版', '99.0.0'],
      ['未インストール', null],
    ]) {
      it(`${name} が${label}なら cf を呼ばず、npm ci を案内する`, () => {
        for (const script of [deploy, cf]) {
          const args = script === deploy ? ['production'] : ['auth', 'whoami'];
          const { status, calls, stderr } = script(args, { dir: workerCopy({ [name]: version }) });
          assert.notEqual(status, 0);
          assert.equal(calls.length, 0);
          assert.match(stderr, /run npm ci/);
          assert.ok(stderr.includes(name));
        }
      });
    }

    // range で書かれていると「入っている版と同じか」を判定できない。
    // exact な固定 (docs/cloud-run.md §10) が崩れたこと自体を止める
    for (const range of ['^1.4.0', '~1.4.0', '1.x', 'latest']) {
      it(`package.json の ${name} の指定が ${range} なら通さない`, () => {
        const dir = workerCopy();
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        manifest.devDependencies[name] = range;
        writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
        assert.match(checkToolVersions(dir).join('\n'), /exact version/);
        const { status, calls } = deploy(['production'], { dir });
        assert.notEqual(status, 0);
        assert.equal(calls.length, 0);
      });
    }
  }

  // 検査のスクリプトが「直接実行されたか」の判定を誤ると、何も検査せず 0 で終わる
  // (symlink 越しの path で起動されたとき)。検査が黙って素通りしないことを見る
  it('symlink 越しの path で起動しても不一致を検出する', () => {
    const link = join(makeTmp(), 'worker');
    symlinkSync(workerCopy({ cf: '0.0.1' }), link);
    assert.throws(
      () => execFileSync(process.execPath, [join(link, 'scripts', 'assert-tools.mjs')], {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      (error) => error.status === 1 && /run npm ci/.test(String(error.stderr)),
    );
  });

  it('このリポジトリの node_modules は package.json と一致している', () => {
    assert.deepEqual(checkToolVersions(workerDir), []);
  });

  // 偽の cf を置いた写しが、本物の構成 (node_modules/.bin/cf) と同じ場所を
  // 見ていること。場所が変わると、上のテストは偽物を呼ばないまま通ってしまう
  it('本物の cf は node_modules/.bin/cf にある', () => {
    assert.ok(readdirSync(join(workerDir, 'node_modules', '.bin')).includes('cf'));
  });
});
