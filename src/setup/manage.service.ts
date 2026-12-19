// SPDX-License-Identifier: Apache-2.0
import { access, constants, realpath } from 'node:fs/promises'
import * as path from 'path'
import * as vscode from 'vscode'

import * as semver from 'semver'

import { configuration } from '../common/configuration'
import { CONFIG_KEYS } from '../common/constants'
import { fullKey } from '../common/helpers'
import { logger } from '../common/logger'
import ruyi, { queryRuyiVersion, resolveActiveRuyi } from '../ruyi'

/**
 * GitHub Release information
 */
export interface GitHubRelease {
  tag_name: string
  prerelease: boolean
}

/**
 * Represents a Ruyi installation
 */
export interface RuyiInstallation {
  path: string
  version?: string
  parsedVersion?: semver.SemVer
  tags?: string[]
}

interface ListInstallationsOptions {
  includeTags?: boolean
}

/**
 * Fetch all releases from GitHub
 */
export async function fetchGitHubReleases(): Promise<GitHubRelease[]> {
  try {
    const response = await fetch('https://api.github.com/repos/ruyisdk/ruyi/releases', {
      headers: { 'User-Agent': 'ruyisdk-vscode-extension' },
    })

    if (!response.ok) {
      logger.warn(`Failed to fetch GitHub releases: ${response.statusText}`)
      return []
    }

    const data = await response.json() as GitHubRelease[]
    const releases: GitHubRelease[] = data.map(release => ({
      tag_name: release.tag_name,
      prerelease: release.prerelease,
    }))

    logger.info(`Fetched ${releases.length} releases from GitHub`)

    return releases
  }
  catch (error) {
    logger.error('Failed to fetch GitHub releases:', error)
    return []
  }
}

/**
 * Determine version tags based on GitHub releases
 * @param version The version string to check
 * @param releases All GitHub releases
 * @returns Array of tags for the version
 */
function determineVersionTags(version: string, releases: GitHubRelease[]): string[] {
  const currentVersion = semver.coerce(version)
  if (!currentVersion) {
    return []
  }

  const versionMatch = version.match(/(\d+\.\d+\.\d+[^\s]*)/)
  const fullVersionString = versionMatch ? versionMatch[1] : currentVersion.version
  const matchingRelease = releases.find((release) => {
    const tagWithoutV = release.tag_name.replace(/^v/, '')
    return tagWithoutV === fullVersionString || release.tag_name === fullVersionString
  })

  if (matchingRelease?.prerelease) {
    return ['$(beaker) ' + vscode.l10n.t('Prereleased')]
  }

  const stableVersions = releases
    .filter(release => !release.prerelease)
    .map(release => semver.coerce(release.tag_name.replace(/^v/, '')))
    .filter((version): version is semver.SemVer => version !== null)
    .sort(semver.rcompare)

  const latestThreeStable = stableVersions.slice(0, 3).map(v => v.version)
  const isOutdated = !latestThreeStable.includes(currentVersion.version)
    && (matchingRelease !== undefined
      || (stableVersions[0] !== undefined && semver.lt(currentVersion, stableVersions[0])))

  return isOutdated ? ['$(warning) ' + vscode.l10n.t('Outdated')] : []
}

async function findRuyiExecutable(directory: string): Promise<string | null> {
  const candidate = path.join(directory, 'ruyi')

  try {
    await access(candidate, constants.X_OK)
    return await realpath(candidate).catch(() => candidate)
  }
  catch {
    return null
  }
}

function getRuyiSearchDirectories(): string[] {
  const directories = process.env.PATH?.split(path.delimiter).filter(Boolean) ?? []
  if (!process.env.PATH) {
    logger.warn('PATH environment variable is not set')
  }

  if (process.env.HOME) {
    directories.unshift(path.join(process.env.HOME, '.local', 'bin'))
  }

  return [...new Set(directories)]
}

/**
 * List all Ruyi installations with version information
 * Installations are sorted by version (newest first)
 */
export async function listAllInstallations(options: ListInstallationsOptions = {}): Promise<RuyiInstallation[]> {
  logger.info('Scanning for Ruyi installations...')

  const includeTags = options.includeTags ?? true

  const resolvedCandidates = await Promise.all(
    getRuyiSearchDirectories().map(findRuyiExecutable),
  )
  const candidates = [...new Set(
    resolvedCandidates.filter((candidate): candidate is string => candidate !== null),
  )]
  const githubReleasesPromise = includeTags && candidates.length > 0
    ? fetchGitHubReleases()
    : Promise.resolve<GitHubRelease[]>([])

  const [githubReleases, versionedInstallations] = await Promise.all([
    githubReleasesPromise,
    Promise.all(
      candidates.map(async (candidate) => {
        const version = await queryRuyiVersion(candidate)
        return {
          path: candidate,
          version,
          parsedVersion: version ? semver.coerce(version) ?? undefined : undefined,
        }
      }),
    ),
  ])

  const installations: RuyiInstallation[] = versionedInstallations.map(installation => ({
    ...installation,
    tags: installation.version && githubReleases.length > 0
      ? determineVersionTags(installation.version, githubReleases)
      : [],
  }))

  // Sort by version (newest first), then by path
  installations.sort((a, b) => {
    if (a.parsedVersion && b.parsedVersion) {
      return semver.rcompare(a.parsedVersion, b.parsedVersion)
    }
    if (a.parsedVersion) return -1
    if (b.parsedVersion) return 1
    return a.path.localeCompare(b.path)
  })

  logger.info(`Found ${installations.length} Ruyi installation(s)`)
  return installations
}

/**
 * Check if Ruyi is installed
 * @returns Installation info or null if not found
 */
export async function detectRuyiInstallation(): Promise<RuyiInstallation | null> {
  const ruyiPath = await resolveActiveRuyi()
  if (!ruyiPath) {
    return null
  }

  return {
    path: ruyiPath,
    version: (await ruyi.version()) ?? undefined,
  }
}

export class ManageService implements vscode.Disposable {
  private statusBarItem?: vscode.StatusBarItem
  private readonly disposables: vscode.Disposable[] = []
  private initialized = false
  private availableRuyiUpdate?: string

  public getAvailableRuyiUpdate(): string | undefined {
    return this.availableRuyiUpdate
  }

  public setAvailableRuyiUpdate(version: string): void {
    this.availableRuyiUpdate = version
  }

  public clearAvailableRuyiUpdate(): void {
    this.availableRuyiUpdate = undefined
  }

  public initialize(): void {
    if (this.initialized) {
      return
    }

    this.initialized = true
    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      1000,
    )
    this.statusBarItem.command = 'ruyi.setup.manage'
    this.statusBarItem.text = '$(tools) ' + vscode.l10n.t('<No Ruyi>')
    this.statusBarItem.tooltip = vscode.l10n.t('Click to select Ruyi installation')
    this.statusBarItem.show()

    const configListener = configuration.registerConfigChangeHandler((event) => {
      if (event.affectsConfiguration(fullKey(CONFIG_KEYS.RUYI_PATH))) {
        this.updateStatusBarItem().catch((error) => {
          logger.error('Failed to update Ruyi status bar item', error)
        })
      }
    })
    this.disposables.push(configListener)

    this.updateStatusBarItem().catch((error) => {
      logger.error('Failed to initialize Ruyi status bar item', error)
    })
  }

  public async setRuyiPath(newPath: string): Promise<void> {
    try {
      const config = vscode.workspace.getConfiguration('ruyi')
      // Use undefined to remove the setting, empty string won't work
      await config.update(
        CONFIG_KEYS.RUYI_PATH,
        newPath || undefined,
        vscode.ConfigurationTarget.Global,
      )

      const message = newPath
        ? vscode.l10n.t('Ruyi path set to: {0}', newPath)
        : vscode.l10n.t('Ruyi path cleared. Using automatic detection.')

      const choice = await vscode.window.showInformationMessage(
        message,
        vscode.l10n.t('Reload Window'),
        vscode.l10n.t('Later'),
      )

      if (choice === vscode.l10n.t('Reload Window')) {
        await vscode.commands.executeCommand('workbench.action.reloadWindow')
      }
    }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.error('Failed to update Ruyi path configuration', error)
      vscode.window.showErrorMessage(vscode.l10n.t('Failed to update configuration: {0}', reason))
    }
  }

  public async updateStatusBarItem(): Promise<void> {
    if (!this.statusBarItem) {
      return
    }

    const configuredPath = configuration.ruyiPath
    const currentPath = await resolveActiveRuyi()

    if (!currentPath) {
      this.statusBarItem.text = '$(tools) ' + vscode.l10n.t('<No Ruyi>')
      this.statusBarItem.tooltip = vscode.l10n.t('Click to select Ruyi installation')
      return
    }

    const version = await ruyi.version()
    if (version) {
      const pathInfo = configuredPath === currentPath
        ? vscode.l10n.t('Path: {0}', path.dirname(currentPath))
        : vscode.l10n.t('Auto-detected: {0}', path.dirname(currentPath))
      this.statusBarItem.text = `$(tools) Ruyi ${version}`
      this.statusBarItem.tooltip = `Ruyi ${version}\n${pathInfo}`
    }
    else {
      const pathInfo = configuredPath === currentPath ? 'Ruyi' : vscode.l10n.t('Ruyi (Auto-detected)')
      this.statusBarItem.text = `$(tools) ${path.basename(currentPath)}`
      this.statusBarItem.tooltip = `${pathInfo}: ${path.dirname(currentPath)}`
    }
  }

  public dispose(): void {
    this.disposables.forEach(disposable => disposable.dispose())
    this.disposables.length = 0
    this.statusBarItem?.dispose()
    this.statusBarItem = undefined
    this.initialized = false
  }
}

export const manageService = new ManageService()
