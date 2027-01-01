import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SHARED_CONFIG_FILES = new Set([
  'package.json',
  'package-lock.json',
  'frontend/package.json',
  'frontend/package-lock.json',
  'eslint.config.js',
  'tsconfig.functions.json',
  'vitest.config.ts',
  'wrangler.jsonc',
  'wrangler.jobs.jsonc',
])

const SHARED_CONFIG_PREFIXES = [
  '.github/workflows/',
  'scripts/',
  'tests/support/',
  'tests/fixtures/',
]

const SHARED_RUNTIME_PREFIXES = [
  'src/',
  'api/coach/core/',
]

const BACKEND_PREFIXES = [
  'functions/',
  'workers/',
  'migrations/',
  'tests/',
  'api/',
]

const FRONTEND_PREFIXES = [
  'frontend/',
]

function normalizePath(file) {
  return String(file).trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function matchesPrefix(file, prefixes) {
  return prefixes.some((prefix) => file.startsWith(prefix))
}

export function classifyChangedFiles(files) {
  if (!Array.isArray(files)) {
    return { runBackend: true, runFrontend: true, reason: 'shared-config-or-infra' }
  }

  const normalized = files.map(normalizePath).filter(Boolean)
  if (normalized.length === 0) {
    return { runBackend: true, runFrontend: true, reason: 'shared-config-or-infra' }
  }

  for (const file of normalized) {
    if (SHARED_CONFIG_FILES.has(file) || matchesPrefix(file, SHARED_CONFIG_PREFIXES)) {
      return { runBackend: true, runFrontend: true, reason: 'shared-config-or-infra' }
    }
  }

  for (const file of normalized) {
    if (matchesPrefix(file, SHARED_RUNTIME_PREFIXES)) {
      return { runBackend: true, runFrontend: true, reason: 'shared-runtime-code' }
    }
  }

  let runBackend = false
  let runFrontend = false

  for (const file of normalized) {
    if (matchesPrefix(file, BACKEND_PREFIXES)) {
      runBackend = true
    }
    if (matchesPrefix(file, FRONTEND_PREFIXES)) {
      runFrontend = true
    }
  }

  if (runBackend && runFrontend) {
    return { runBackend: true, runFrontend: true, reason: 'backend-and-frontend' }
  }
  if (runBackend) {
    return { runBackend: true, runFrontend: false, reason: 'backend-only' }
  }
  if (runFrontend) {
    return { runBackend: false, runFrontend: true, reason: 'frontend-only' }
  }
  return { runBackend: false, runFrontend: false, reason: 'non-code-changes' }
}

function runGit(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    return null
  }
  return result.stdout
}

export function detectChangedFiles(baseRef) {
  if (baseRef) {
    const output = runGit(['diff', '--name-only', baseRef, 'HEAD'])
    if (output === null) return null
    return [...new Set(output.split('\n').map(normalizePath).filter(Boolean))]
  }

  const unstaged = runGit(['diff', '--name-only'])
  const staged = runGit(['diff', '--cached', '--name-only'])
  const untracked = runGit(['ls-files', '--others', '--exclude-standard'])
  if (unstaged === null || staged === null || untracked === null) {
    return null
  }

  const combined = `${unstaged}\n${staged}\n${untracked}`
  return [...new Set(combined.split('\n').map(normalizePath).filter(Boolean))]
}

export function buildTasks(scope, { baseRef } = {}) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const tasks = []

  if (scope.runBackend || scope.runFrontend) {
    tasks.push({ name: 'lint', command: npmCmd, args: ['run', 'lint'] })
  }

  if (scope.runBackend) {
    tasks.push(
      { name: 'lint:functions', command: npmCmd, args: ['run', 'lint:functions'] },
      { name: 'test', command: npmCmd, args: ['test'] },
      { name: 'test:ci-script', command: process.execPath, args: ['--test', 'tests/ci-script.test.mjs'] },
      { name: 'build:functions', command: npmCmd, args: ['run', 'build:functions'] },
      { name: 'build:jobs', command: npmCmd, args: ['run', 'build:jobs'] },
    )
  }

  if (scope.runFrontend) {
    tasks.push(
      { name: 'test:pwa', command: npmCmd, args: ['--prefix', 'frontend', 'test', '--', '--reporter=dot'] },
      { name: 'build', command: npmCmd, args: ['run', 'build'] },
    )
  }

  tasks.push({ name: 'diff-check', command: 'git', args: ['diff', '--check'] })
  if (baseRef && runGit(['rev-parse', '--verify', baseRef]) !== null) {
    tasks.push({ name: 'diff-check:base', command: 'git', args: ['diff', '--check', baseRef, 'HEAD'] })
  }

  return tasks
}

function runSingleTask(task, options) {
  return new Promise((resolveTask) => {
    const start = performance.now()
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (exitCode, signal, error) => {
      if (settled) return
      settled = true
      const durationMs = Math.round(performance.now() - start)
      if (error) {
        stderr += `${stderr ? '\n' : ''}${error.message}`
      }
      resolveTask({
        name: task.name,
        ok: exitCode === 0 && !signal && !error,
        exitCode: exitCode ?? 1,
        signal: signal ?? null,
        durationMs,
        stdout,
        stderr,
      })
    }

    const child = spawn(task.command, task.args, {
      cwd: task.cwd ?? options.cwd ?? process.cwd(),
      env: {
        ...process.env,
        ...options.env,
        ...task.env,
        WRANGLER_SEND_METRICS: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('error', (error) => finish(1, null, error))
    child.on('close', (code, signal) => finish(code, signal, null))
  })
}

export async function runTasks(tasks, options = {}) {
  const start = performance.now()
  const results = await Promise.all(tasks.map((task) => runSingleTask(task, options)))
  const totalMs = Math.round(performance.now() - start)
  const ok = results.every((result) => result.ok)

  if (!options.silent) {
    for (const result of results) {
      const status = result.ok ? 'PASS' : 'FAIL'
      const seconds = (result.durationMs / 1000).toFixed(2)
      console.log(`[${status}] ${result.name} (${seconds}s)`)
    }
    console.log(`Total wall-clock time: ${(totalMs / 1000).toFixed(2)}s`)

    for (const result of results) {
      if (!result.ok) {
        console.error(`\n--- ${result.name} (exit ${result.exitCode}) ---`)
        if (result.stdout.trim()) console.error(result.stdout.trimEnd())
        if (result.stderr.trim()) console.error(result.stderr.trimEnd())
      }
    }
  }

  return { ok, results, totalMs }
}

function writeGitHubOutputs(scope) {
  const lines = [
    `run_backend=${scope.runBackend}`,
    `run_frontend=${scope.runFrontend}`,
    `reason=${scope.reason}`,
  ].join('\n') + '\n'

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, lines, 'utf8')
  } else {
    process.stdout.write(lines)
  }
}

function writeStepSummary(scope, summary) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (!summaryPath) return

  const rows = summary.results.map((result) => {
    const status = result.ok ? 'pass' : 'fail'
    const seconds = (result.durationMs / 1000).toFixed(2)
    return `| \`${result.name}\` | ${status} | ${seconds}s |`
  })

  const markdown = [
    '### CI Check Summary',
    '',
    `Scope: \`${scope.reason}\` (backend: \`${scope.runBackend}\`, frontend: \`${scope.runFrontend}\`)`,
    '',
    '| Check | Status | Duration |',
    '| --- | --- | ---: |',
    ...rows,
    '',
    `Total wall-clock time: **${(summary.totalMs / 1000).toFixed(2)}s**`,
    '',
  ].join('\n')

  appendFileSync(summaryPath, markdown, 'utf8')
}

function parseArgs(argv) {
  const options = {
    changed: false,
    baseRef: null,
    githubOutputs: false,
    dryRun: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--changed') {
      options.changed = true
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        options.baseRef = next
        i += 1
      }
    } else if (arg === '--base') {
      const next = argv[i + 1]
      if (next) {
        options.baseRef = next
        i += 1
      }
    } else if (arg === '--github-outputs') {
      options.githubOutputs = true
    } else if (arg === '--dry-run') {
      options.dryRun = true
    }
  }

  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  let scope

  if (options.changed || options.baseRef) {
    const files = detectChangedFiles(options.baseRef)
    if (files === null) {
      scope = { runBackend: true, runFrontend: true, reason: 'git-diff-fallback' }
    } else {
      scope = classifyChangedFiles(files)
    }
  } else {
    scope = { runBackend: true, runFrontend: true, reason: 'full-suite' }
  }

  if (options.githubOutputs) {
    writeGitHubOutputs(scope)
    return
  }

  const tasks = buildTasks(scope, { baseRef: options.baseRef })

  if (options.dryRun) {
    console.log(`Scope: ${scope.reason} (backend=${scope.runBackend}, frontend=${scope.runFrontend})`)
    console.log(`Tasks: ${tasks.map((task) => task.name).join(', ')}`)
    return
  }

  const summary = await runTasks(tasks)
  writeStepSummary(scope, summary)
  if (!summary.ok) {
    process.exitCode = 1
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  await main()
}
