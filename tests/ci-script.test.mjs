import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildTasks, classifyChangedFiles, runTasks } from '../scripts/ci.mjs'

describe('classifyChangedFiles', () => {
  it('skips backend and frontend checks for docs and metadata changes', () => {
    assert.deepEqual(
      classifyChangedFiles(['README.md', 'docs/migrations/radian-backup-import.md', 'catalogue/README.md', 'lefthook.yml']),
      { runBackend: false, runFrontend: false, reason: 'non-code-changes' },
    )
  })

  it('selects frontend only for frontend source changes', () => {
    assert.deepEqual(
      classifyChangedFiles(['frontend/src/main.jsx', 'frontend/src/lib/i18n.js']),
      { runBackend: false, runFrontend: true, reason: 'frontend-only' },
    )
  })

  it('selects backend only for backend, worker, migration, and test changes', () => {
    assert.deepEqual(
      classifyChangedFiles(['functions/api/pair/v2.ts', 'workers/radian-jobs.ts', 'migrations/0019_radian_reliability.sql', 'tests/mcp.test.ts']),
      { runBackend: true, runFrontend: false, reason: 'backend-only' },
    )
  })

  it('selects both scopes for shared runtime code', () => {
    assert.deepEqual(
      classifyChangedFiles(['src/lib/radian-conversion.js']),
      { runBackend: true, runFrontend: true, reason: 'shared-runtime-code' },
    )
    assert.deepEqual(
      classifyChangedFiles(['api/coach/core/payload.js']),
      { runBackend: true, runFrontend: true, reason: 'shared-runtime-code' },
    )
  })

  it('falls back to full suite for shared config, lockfiles, workflows, scripts, and test infra', () => {
    const triggerFiles = [
      'package.json',
      'package-lock.json',
      'frontend/package.json',
      'frontend/package-lock.json',
      'eslint.config.js',
      'tsconfig.functions.json',
      'vitest.config.ts',
      'wrangler.jsonc',
      'wrangler.jobs.jsonc',
      '.github/workflows/deploy.yml',
      'scripts/ci.mjs',
      'tests/support/radian-d1.ts',
      'tests/fixtures/opengym/radian-backup.json',
    ]

    for (const file of triggerFiles) {
      assert.deepEqual(
        classifyChangedFiles([file]),
        { runBackend: true, runFrontend: true, reason: 'shared-config-or-infra' },
        `Expected full suite for ${file}`,
      )
    }

    assert.deepEqual(
      classifyChangedFiles([]),
      { runBackend: true, runFrontend: true, reason: 'shared-config-or-infra' },
    )
  })

  it('selects both scopes when frontend and backend files change together', () => {
    assert.deepEqual(
      classifyChangedFiles(['frontend/src/main.jsx', 'functions/types.ts']),
      { runBackend: true, runFrontend: true, reason: 'backend-and-frontend' },
    )
  })
})

describe('buildTasks', () => {
  it('runs root lint on frontend-only changes and omits backend builds', () => {
    const names = buildTasks({ runBackend: false, runFrontend: true }).map((task) => task.name)
    assert.deepEqual(names, ['lint', 'test:pwa', 'build', 'diff-check'])
  })

  it('runs build:jobs on backend-only changes and omits frontend checks', () => {
    const names = buildTasks({ runBackend: true, runFrontend: false }).map((task) => task.name)
    assert.deepEqual(names, ['lint', 'lint:functions', 'test', 'test:ci-script', 'build:functions', 'build:jobs', 'diff-check'])
  })
})

describe('runTasks', () => {
  it('runs selected tasks in parallel and returns ok=true when all pass', async () => {
    const summary = await runTasks(
      [
        { name: 'sleep-a', command: process.execPath, args: ['-e', 'setTimeout(() => console.log("a"), 250)'] },
        { name: 'sleep-b', command: process.execPath, args: ['-e', 'setTimeout(() => console.log("b"), 250)'] },
      ],
      { silent: true },
    )

    assert.equal(summary.ok, true)
    assert.equal(summary.results.length, 2)
    assert.ok(summary.results.every((result) => result.ok))
    const serialMs = summary.results.reduce((sum, result) => sum + result.durationMs, 0)
    assert.ok(summary.totalMs < serialMs * 0.85, `Expected parallel execution, got ${summary.totalMs}ms vs serial ${serialMs}ms`)
  })

  it('reports ok=false and non-zero exit code when any task fails', async () => {
    const summary = await runTasks(
      [
        { name: 'pass-task', command: process.execPath, args: ['-e', 'console.log("ok")'] },
        { name: 'fail-task', command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(2)'] },
      ],
      { silent: true },
    )

    assert.equal(summary.ok, false)
    const passTask = summary.results.find((result) => result.name === 'pass-task')
    const failTask = summary.results.find((result) => result.name === 'fail-task')
    assert.equal(passTask?.ok, true)
    assert.equal(failTask?.ok, false)
    assert.equal(failTask?.exitCode, 2)
    assert.match(failTask?.stderr ?? '', /boom/)
  })
})
