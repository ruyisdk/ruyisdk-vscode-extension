// SPDX-License-Identifier: Apache-2.0
/**
 * RuyiSDK VS Code Extension - Ruyi Invoker
 *
 * Provides cross-platform helpers for executing the Ruyi CLI with unified
 * result handling and high-level command wrappers.
 */

import { spawn } from 'child_process'
import type { SpawnOptions } from 'child_process'
import { access, constants } from 'fs/promises'
import * as path from 'path'
import * as vscode from 'vscode'

import { configuration } from '../common/configuration'
import { logger } from '../common/logger'
import { ruyiVersionIsAbove } from '../common/version.helper'

export const RUYI_REQUESTS_PROGRESS_MIN_VERSION = '0.55.0'

// ============================================================================
// Types
// ============================================================================

// ----------------------------------------------------------------------------
// Basic Execution Types
// ----------------------------------------------------------------------------

export interface RuyiResult {
  stdout: string
  stderr: string
  code: number
}

/**
 * Progress callback function
 * Called with the last line of output from stdout and stderr
 */
export type ProgressCallback = (lastLine: string) => void

/**
 * Options for running Ruyi commands.
 * Includes working directory, environment variables, and optional timeout.
 */
export interface RuyiRunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeout?: number
  onProgress?: ProgressCallback
  cancellationToken?: vscode.CancellationToken
}

// ----------------------------------------------------------------------------
// Enums and Constants
// ----------------------------------------------------------------------------

export type TelemetryStatus = 'on' | 'off' | 'local' | 'unknown'

/**
 * Valid values for the --category-is parameter
 */
export const PACKAGE_CATEGORIES = [
  'toolchain',
  'source',
  'emulator',
  'board-image',
  'analyzer',
  'extra',
  'board-util',
] as const

/**
 * Package category type derived from PACKAGE_CATEGORIES
 */
export type PackageCategory = typeof PACKAGE_CATEGORIES[number]

// ----------------------------------------------------------------------------
// Command Options Interfaces
// ----------------------------------------------------------------------------

export interface ExtractOptions {
  destDir?: string
  extractWithoutSubdir?: boolean
  fetchOnly?: boolean
  host?: string
}

export interface InstallOptions {
  fetchOnly?: boolean
  host?: string
  reinstall?: boolean
}

export interface ListOptions {
  verbose?: boolean
  isInstalled?: boolean
  categoryContains?: string
  categoryIs?: PackageCategory
  nameContains?: string
}

export interface NewsListOptions {
  newOnly?: boolean
  porcelain?: boolean
}

export interface SelfCleanOptions {
  all?: boolean
  distfiles?: boolean
  installedPkgs?: boolean
  newsReadStatus?: boolean
  progcache?: boolean
  repo?: boolean
  telemetry?: boolean
}

export interface VenvOptions {
  toolchain?: string | string[]
  emulator?: string
  withSysroot?: boolean
  copySysrootFromPkg?: string
  copySysrootFromDir?: string
  symlinkSysrootFromDir?: string
  projectSysrootFromRootfs?: string
  extraCommandsFrom?: string | string[]
}

export interface RepoAddOptions {
  local?: string
  name?: string
  priority?: number
  branch?: string
}

// ============================================================================
// Core Execution
// ============================================================================

/**
 * Check if a file path is executable
 */
async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

/**
 * Resolve the active Ruyi executable path
 * Priority: 1) configured path, 2) ~/.local/bin/ruyi, 3) first in PATH
 * @returns Path to Ruyi executable or null if not found
 */
export async function resolveActiveRuyi(): Promise<string | null> {
  // 1. Check configured path first
  const configPath = configuration.ruyiPath
  if (configPath) {
    if (await isExecutable(configPath)) {
      return configPath
    }
    logger.warn(`Configured Ruyi path does not exist: ${configPath}`)
  }

  // 2. Check ~/.local/bin/ruyi (most common location)
  const homeDir = process.env.HOME
  if (homeDir) {
    const localBinPath = path.join(homeDir, '.local', 'bin', 'ruyi')
    if (await isExecutable(localBinPath)) {
      return localBinPath
    }
  }

  // 3. Search in PATH directories
  const pathEnv = process.env.PATH
  if (!pathEnv) {
    logger.warn('PATH environment variable is not set')
    return null
  }

  const pathDirs = pathEnv.split(path.delimiter).filter(dir => dir.trim())
  for (const dir of pathDirs) {
    const ruyiPath = path.join(dir, 'ruyi')
    if (await isExecutable(ruyiPath)) {
      return ruyiPath
    }
  }

  return null
}

/**
 * Execute a command with spawn and return the result
 */
function executeCommand(
  command: string,
  args: string[],
  options?: RuyiRunOptions,
): Promise<RuyiResult> {
  return new Promise((resolve) => {
    const timeout = options?.timeout ?? 10_000
    const spawnOptions: SpawnOptions = {
      shell: false, // Don't use shell to avoid argument parsing issues
      cwd: options?.cwd,
      windowsHide: true,
      env: options?.env ?? process.env,
    }

    const child = spawn(command, args, spawnOptions)
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let timer: NodeJS.Timeout | undefined
    let lastOutputLine = ''
    let stdoutProgressBuffer = ''
    let stderrProgressBuffer = ''

    // Setup cancellation
    let cancellationDisposable: vscode.Disposable | undefined
    if (options?.cancellationToken) {
      cancellationDisposable = options.cancellationToken.onCancellationRequested(() => {
        if (!settled) {
          settled = true
          if (timer) clearTimeout(timer)
          cancellationDisposable?.dispose()
          child.kill()
          resolve({
            stdout,
            stderr: vscode.l10n.t('Command cancelled'),
            code: 1,
          })
        }
      })
    }

    // Setup timeout
    if (timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, timeout)
    }

    // Curl writes progress updates separated by carriage returns. A data event
    // may contain a partial update, so keep the unfinished part for the next event.
    const updateLastLine = (newChunk: string, stream: 'stdout' | 'stderr') => {
      if (!options?.onProgress) return

      const buffer = stream === 'stdout' ? stdoutProgressBuffer : stderrProgressBuffer
      const chunks = `${buffer}${newChunk}`.split(/[\r\n]/)
      const incompleteLine = chunks.pop() ?? ''
      if (stream === 'stdout') stdoutProgressBuffer = incompleteLine
      else stderrProgressBuffer = incompleteLine

      const newLastLine = chunks
        .map(line => line.trim())
        .filter(line => line)
        .pop()
      if (newLastLine && newLastLine !== lastOutputLine) {
        lastOutputLine = newLastLine
        options.onProgress(newLastLine)
      }
    }

    const flushProgressBuffer = () => {
      updateLastLine('\n', 'stdout')
      updateLastLine('\n', 'stderr')
    }

    // Collect output
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString()
      stdout += text
      // Update with the new chunk, not the entire accumulated output
      updateLastLine(text, 'stdout')
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString()
      stderr += text
      // Also check stderr for progress information
      updateLastLine(text, 'stderr')
    })

    // Handle errors
    child.on('error', (err: Error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)

      resolve({
        stdout,
        stderr: stderr || err.message || vscode.l10n.t('Failed to execute command'),
        code: 1,
      })
    })

    // Handle completion
    child.on('close', (code: number | null) => {
      flushProgressBuffer()
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)

      let exitCode = code ?? 0
      let errorOutput = stderr

      if (timedOut) {
        exitCode = exitCode || 1
        errorOutput += (errorOutput ? '\n' : '') + vscode.l10n.t('Command timed out')
      }

      resolve({
        stdout,
        stderr: errorOutput,
        code: exitCode,
      })
    })
  })
}

/** Query and normalize a Ruyi executable or the Python module fallback. */
export async function queryRuyiVersion(executablePath?: string): Promise<string | undefined> {
  const command = executablePath || 'python3'
  const args = executablePath ? ['--version'] : ['-m', 'ruyi', '--version']
  const target = executablePath || 'python3 -m ruyi'

  try {
    const result = await executeCommand(command, args)
    if (result.code !== 0) {
      logger.warn(`Failed to get version for ${target}`, result.stderr || result.stdout)
      return undefined
    }

    const versionLine = result.stdout.split(/\r?\n/, 1)[0]?.trim()
    return versionLine?.replace(/^Ruyi\s+/i, '') || undefined
  }
  catch (error) {
    logger.warn(`Failed to get version for ${target}`, error)
    return undefined
  }
}

/**
 * Execute Ruyi CLI command with automatic path resolution and result normalization
 */
export async function runRuyi(
  args: string[],
  options?: RuyiRunOptions,
): Promise<RuyiResult> {
  // Resolve ruyi executable or fallback to python3 -m ruyi
  const ruyiPath = await resolveActiveRuyi()
  const command = ruyiPath || 'python3'
  const commandArgs = ruyiPath ? args : ['-m', 'ruyi', ...args]

  // Execute command
  const result = await executeCommand(command, commandArgs, options)

  // Normalize output by trimming whitespace
  return {
    ...result,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  }
}

let activeRuyiVersionPromise: Promise<string | null> | undefined

async function detectActiveRuyiVersion(): Promise<string | null> {
  const ruyiPath = await resolveActiveRuyi()
  return await queryRuyiVersion(ruyiPath ?? undefined) ?? null
}

/** Re-query the active version after the extension installs or updates Ruyi. */
export function invalidateRuyiVersionCache(): void {
  activeRuyiVersionPromise = undefined
}

// ============================================================================
// High-level Command Wrappers - Builder Pattern
// ============================================================================

/**
 * RuyiInvoker - Fluent API for executing Ruyi commands
 *
 * Usage:
 *   - Default: await Ruyi.list()
 *   - With timeout: await Ruyi.timeout(5000).list()
 *   - Chained: await Ruyi.cwd('/path').timeout(3000).install('pkg')
 */
export class Ruyi {
  constructor(private readonly options: RuyiRunOptions = {}) { }

  private with(options: Partial<RuyiRunOptions>): Ruyi {
    return new Ruyi({ ...this.options, ...options })
  }

  private run(args: string[]): Promise<RuyiResult> {
    return runRuyi(args, this.options)
  }

  // ============================================================================
  // Builder Methods
  // ============================================================================

  /**
   * Set timeout for command execution
   */
  timeout(ms: number): Ruyi {
    return this.with({ timeout: ms })
  }

  /**
   * Set cancellation token source for command execution
   */
  cancellationToken(token: vscode.CancellationToken): Ruyi {
    return this.with({ cancellationToken: token })
  }

  /**
   * Set working directory for command execution
   */
  cwd(path: string): Ruyi {
    return this.with({ cwd: path })
  }

  /**
   * Set environment variables for command execution
   */
  env(env: NodeJS.ProcessEnv): Ruyi {
    return this.with({ env })
  }

  /**
   * Set progress callback for command execution
   */
  onProgress(callback: ProgressCallback): Ruyi {
    return this.with({ onProgress: callback })
  }

  // ============================================================================
  // Version Command
  // ============================================================================

  /**
   * Get the active Ruyi version.
   * The detection result is shared until invalidated or the extension host reloads.
   * @returns Normalized version string or null if unavailable
   */
  async version(): Promise<string | null> {
    activeRuyiVersionPromise ??= detectActiveRuyiVersion()
    return activeRuyiVersionPromise
  }

  private async withRequestsProgress(): Promise<Ruyi> {
    return ruyiVersionIsAbove(await this.version(), RUYI_REQUESTS_PROGRESS_MIN_VERSION)
      ? this.env({ ...(this.options.env ?? process.env), RUYI_OVERRIDE_FETCHER: 'requests' })
      : this
  }

  // ============================================================================
  // List Command
  // ============================================================================

  /**
   * List packages with optional filters
   */
  async list(options?: ListOptions): Promise<RuyiResult> {
    const args = ['--porcelain', 'list']

    if (options?.verbose) {
      args.push('--verbose')
    }
    if (options?.isInstalled !== undefined) {
      args.push('--is-installed', options.isInstalled ? 'y' : 'n')
    }
    if (options?.categoryContains) {
      args.push('--category-contains', options.categoryContains)
    }
    if (options?.categoryIs) {
      args.push('--category-is', options.categoryIs)
    }
    args.push('--name-contains', options?.nameContains ?? '')

    return this.run(args)
  }

  /**
   * List all available profiles using entity command
   */
  async listProfiles(): Promise<RuyiResult> {
    return this.run(['--porcelain', 'entity', 'list', '-t', 'profile-v1'])
  }

  // ============================================================================
  // Install Command
  // ============================================================================

  /**
   * Install one or more packages
   */
  async install(
    packages: string | string[],
    options?: InstallOptions,
  ): Promise<RuyiResult> {
    // Use --porcelain for machine-readable output (on newer versions)
    // On older versions, it is silently ignored, so we can safely include it.
    const args = ['--porcelain', 'install']

    if (options?.fetchOnly) {
      args.push('-f')
    }
    if (options?.host) {
      args.push('--host', options.host)
    }
    if (options?.reinstall) {
      args.push('--reinstall')
    }

    const pkgArray = Array.isArray(packages) ? packages : [packages]
    args.push(...pkgArray)

    const invoker = await this.withRequestsProgress()

    return invoker.run(args)
  }

  // ============================================================================
  // Uninstall Command
  // ============================================================================

  /**
   * Uninstall one or more packages
   */
  async uninstall(packages: string | string[]): Promise<RuyiResult> {
    const args = ['uninstall', '-y']

    const pkgArray = Array.isArray(packages) ? packages : [packages]
    args.push(...pkgArray)

    return this.run(args)
  }

  /**
   * Alias for uninstall
   */
  async remove(packages: string | string[]): Promise<RuyiResult> {
    return this.uninstall(packages)
  }

  // ============================================================================
  // Update Command
  // ============================================================================

  /**
   * Update Ruyi repo and packages
   */
  async update(): Promise<RuyiResult> {
    return this.run(['update'])
  }

  // ============================================================================
  // Extract Command
  // ============================================================================

  /**
   * Fetch and extract package(s) to a directory
   */
  async extract(
    packages: string | string[],
    options?: ExtractOptions,
  ): Promise<RuyiResult> {
    const args = ['extract']

    if (options?.destDir) {
      args.push('-d', options.destDir)
    }
    if (options?.extractWithoutSubdir) {
      args.push('--extract-without-subdir')
    }
    if (options?.fetchOnly) {
      args.push('-f')
    }
    if (options?.host) {
      args.push('--host', options.host)
    }

    const pkgArray = Array.isArray(packages) ? packages : [packages]
    args.push(...pkgArray)

    return this.run(args)
  }

  // ============================================================================
  // Venv Command
  // ============================================================================

  /**
   * Generate a virtual environment adapted to the chosen toolchain and profile
   */
  async venv(
    profile: string,
    dest: string,
    options?: VenvOptions,
  ): Promise<RuyiResult> {
    const args = ['venv']

    if (options?.toolchain) {
      const toolchains = Array.isArray(options.toolchain) ? options.toolchain : [options.toolchain]
      toolchains.forEach(tc => args.push('--toolchain', tc))
    }
    if (options?.emulator) {
      args.push('--emulator', options.emulator)
    }
    if (options?.withSysroot === false) {
      args.push('--without-sysroot')
    }
    else if (options?.withSysroot === true) {
      args.push('--with-sysroot')
    }
    if (options?.copySysrootFromPkg) {
      args.push('--copy-sysroot-from-pkg', options.copySysrootFromPkg)
    }
    if (options?.copySysrootFromDir) {
      args.push('--copy-sysroot-from-dir', options.copySysrootFromDir)
    }
    if (options?.projectSysrootFromRootfs) {
      args.push('--project-sysroot-from-rootfs', options.projectSysrootFromRootfs)
    }
    if (options?.symlinkSysrootFromDir) {
      args.push('--symlink-sysroot-from-dir', options.symlinkSysrootFromDir)
    }
    if (options?.extraCommandsFrom) {
      const extras = Array.isArray(options.extraCommandsFrom)
        ? options.extraCommandsFrom
        : [options.extraCommandsFrom]
      extras.forEach(e => args.push('--extra-commands-from', e))
    }

    args.push(profile, dest)

    return this.run(args)
  }

  // ============================================================================
  // Device Command
  // ============================================================================

  /**
   * Interactively initialize a device for development
   */
  async deviceProvision(): Promise<RuyiResult> {
    return this.run(['device', 'provision'])
  }

  /**
   * Alias for deviceProvision
   */
  async deviceFlash(): Promise<RuyiResult> {
    return this.deviceProvision()
  }

  // ============================================================================
  // News Command
  // ============================================================================

  /**
   * List news items
   */
  async newsList(options?: NewsListOptions): Promise<RuyiResult> {
    const args: string[] = []

    if (options?.porcelain) {
      args.push('--porcelain')
    }

    args.push('news', 'list')

    if (options?.newOnly) {
      args.push('--new')
    }

    return this.run(args)
  }

  /**
   * Read news item(s) by ordinal or ID
   */
  async newsRead(
    items: number | string | Array<number | string>,
  ): Promise<RuyiResult> {
    const args = ['news', 'read']

    const itemArray = Array.isArray(items) ? items : [items]
    args.push(...itemArray.map(String))

    return this.run(args)
  }

  // ============================================================================
  // Telemetry Command
  // ============================================================================

  /**
   * Get telemetry status
   */
  async telemetryStatus(): Promise<TelemetryStatus> {
    const result = await this.run(['telemetry', 'status'])

    const parseStatus = (text: string): TelemetryStatus => {
      const s = text.trim()
      return (s === 'on' || s === 'off' || s === 'local') ? s : 'unknown'
    }

    return parseStatus(result.stdout)
  }

  /**
   * Give consent to telemetry data uploads (enable telemetry)
   */
  async telemetryConsent(): Promise<TelemetryStatus> {
    await this.run(['telemetry', 'consent'])
    return this.telemetryStatus()
  }

  /**
   * Set telemetry mode to local collection only
   */
  async telemetryLocal(): Promise<TelemetryStatus> {
    await this.run(['telemetry', 'local'])
    return this.telemetryStatus()
  }

  /**
   * Opt out of telemetry data collection (disable telemetry)
   */
  async telemetryOptout(): Promise<TelemetryStatus> {
    await this.run(['telemetry', 'optout'])
    return this.telemetryStatus()
  }

  /**
   * Upload collected telemetry data now
   */
  async telemetryUpload(): Promise<RuyiResult> {
    return this.run(['telemetry', 'upload'])
  }

  /**
   * Manage telemetry preferences
   * @param enable true to enable, false to disable, undefined to get status
   */
  async telemetry(
    enable?: boolean,
  ): Promise<{ status: TelemetryStatus }> {
    if (enable === undefined) {
      const status = await this.telemetryStatus()
      return { status }
    }

    const status = enable ? await this.telemetryConsent() : await this.telemetryOptout()
    return { status }
  }

  // ============================================================================
  // Config Command
  // ============================================================================

  /**
   * Get a config value
   */
  async configGet(key: string): Promise<RuyiResult> {
    return this.run(['config', 'get', key])
  }

  /**
   * Set a config value
   */
  async configSet(key: string, value: string): Promise<RuyiResult> {
    return this.run(['config', 'set', key, value])
  }

  /**
   * Unset a config option
   */
  async configUnset(key: string): Promise<RuyiResult> {
    return this.run(['config', 'unset', key])
  }

  /**
   * Remove a section from the config
   */
  async configRemoveSection(section: string): Promise<RuyiResult> {
    return this.run(['config', 'remove-section', section])
  }

  // ============================================================================
  // Self Command
  // ============================================================================

  /**
   * Remove various Ruyi-managed data to reclaim storage
   */
  async selfClean(options?: SelfCleanOptions): Promise<RuyiResult> {
    const args = ['self', 'clean', '--quiet']

    if (options?.all) {
      args.push('--all')
    }
    if (options?.distfiles) {
      args.push('--distfiles')
    }
    if (options?.installedPkgs) {
      args.push('--installed-pkgs')
    }
    if (options?.newsReadStatus) {
      args.push('--news-read-status')
    }
    if (options?.progcache) {
      args.push('--progcache')
    }
    if (options?.repo) {
      args.push('--repo')
    }
    if (options?.telemetry) {
      args.push('--telemetry')
    }

    return this.run(args)
  }

  /**
   * Uninstall Ruyi
   */
  async selfUninstall(): Promise<RuyiResult> {
    return this.run(['self', 'uninstall'])
  }

  // ============================================================================
  // Repo Command
  // ============================================================================

  /**
   * List repositories
   */
  async repoList(): Promise<RuyiResult> {
    return this.run(['--porcelain', 'repo', 'list'])
  }

  async repoAdd(id: string, url: string, options: RepoAddOptions): Promise<RuyiResult> {
    const args = ['repo', 'add']

    if (options.branch) {
      args.push('--branch', options.branch)
    }
    if (options.local) {
      args.push('--local', options.local)
    }
    if (options.name) {
      args.push('--name', options.name)
    }
    if (options.priority !== undefined) {
      args.push('--priority', String(options.priority))
    }
    args.push(id, url)

    return this.run(args)
  }

  async repoRemove(id: string, purge: boolean): Promise<RuyiResult> {
    const args = ['repo', 'remove']

    if (purge) {
      args.push('--purge')
    }
    args.push(id)

    return this.run(args)
  }

  async repoEnable(id: string): Promise<RuyiResult> {
    return this.run(['repo', 'enable', id])
  }

  async repoDisable(id: string): Promise<RuyiResult> {
    return this.run(['repo', 'disable', id])
  }

  async repoSetPriority(id: string, priority: number): Promise<RuyiResult> {
    return this.run(['repo', 'set-priority', id, String(priority)])
  }
}

export default new Ruyi({
  env: {
    ...process.env,
    RUYI_EXPERIMENTAL: '1',
  },
})
