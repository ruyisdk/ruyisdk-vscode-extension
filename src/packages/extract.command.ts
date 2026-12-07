// SPDX-License-Identifier: Apache-2.0
import * as path from 'path'
import * as vscode from 'vscode'

import { createProgressTracker, isVirtualWorkspace, parseNDJSON } from '../common/helpers'
import { showErrorWithDetails } from '../common/notification.helper'
import ruyi from '../ruyi'
import type { RuyiListOutput } from '../ruyi/types'

import { PackagesTreeProvider } from './package-tree.provider'

interface SourcePackage {
  label: string
  value: string
}

function parseSourcePackages(output: string): SourcePackage[] {
  const items = parseNDJSON<RuyiListOutput>(output)
    .filter(item => item.ty === 'pkglistoutput-v1' && item.category === 'source')

  const packages: SourcePackage[] = []

  for (const item of items) {
    if (!item.vers || item.vers.length === 0) {
      continue
    }

    for (const ver of item.vers) {
      if (ver.remarks?.includes('prerelease')) {
        continue
      }

      const label = `${item.name} (${ver.semver})`
      const value = `${item.name}(${ver.semver})`
      packages.push({ label, value })
    }
  }

  return packages.sort((a, b) => a.label.localeCompare(b.label))
}

async function getTargetDirectory(uri?: vscode.Uri): Promise<string> {
  if (uri) {
    const stat = await vscode.workspace.fs.stat(uri)
    if (stat.type === vscode.FileType.Directory) {
      return uri.fsPath
    }
    return path.dirname(uri.fsPath)
  }

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]
  if (!workspaceFolder) {
    throw new Error(vscode.l10n.t('Please open a workspace folder first'))
  }
  return workspaceFolder.uri.fsPath
}

async function fetchSourcePackages(): Promise<SourcePackage[]> {
  const listResult = await ruyi.list({ nameContains: '' })

  if (listResult.code !== 0) {
    throw new Error(vscode.l10n.t('Failed to fetch package list: {0}', listResult.stderr))
  }

  const sourcePackages = parseSourcePackages(listResult.stdout)

  if (sourcePackages.length === 0) {
    throw new Error(vscode.l10n.t('No downloaded source packages found. Please download some first.'))
  }

  return sourcePackages
}

async function extractSelectedPackage(
  packageValue: string,
  destDir: string,
  progress: vscode.Progress<{ message?: string, increment?: number }>,
): Promise<void> {
  const [onProgress, getLastPercent] = await createProgressTracker(progress)

  const extractResult = await ruyi
    .timeout(300_000)
    .onProgress(onProgress)
    .extract(packageValue, {
      extractWithoutSubdir: true,
      destDir,
    })

  if (extractResult.code !== 0) {
    throw new Error(vscode.l10n.t(
      'Ruyi failed to unpack the files: {0}', extractResult.stderr || extractResult.stdout,
    ))
  }

  // Ensure progress reaches 100%
  const finalIncrement = Math.max(0, 100 - getLastPercent())
  if (finalIncrement > 0) {
    progress.report({ message: 'Extraction complete', increment: finalIncrement })
  }
}

/**
 * Extract RuyiSDK Package command handler
 * @param uri - The URI of the folder where the user right-clicked
 * @param provider - The packages tree provider
 */
export async function extractPackage(provider: PackagesTreeProvider, uri?: vscode.Uri): Promise<void> {
  if (isVirtualWorkspace()) {
    // This module depends on the URL scheme is `file://` (since we use `Url.fsPath`, etc.), which
    // is not expected in virtual workspaces.
    vscode.window.showErrorMessage(vscode.l10n.t('Extracting RuyiSDK packages is not supported in virtual workspaces.'))
    return
  }

  try {
    let targetDir = await getTargetDirectory(uri)

    const sourcePackages = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('Fetching available source packages...'),
        cancellable: false,
      },
      async () => fetchSourcePackages(),
    )

    const selectedLabel = await vscode.window.showQuickPick(
      sourcePackages.map(p => p.label),
      {
        placeHolder: vscode.l10n.t('Select a package version to extract'),
        title: vscode.l10n.t('Extract RuyiSDK Package'),
      },
    )

    if (!selectedLabel) {
      return
    }

    const selectedPackage = sourcePackages.find(p => p.label === selectedLabel)

    if (!selectedPackage) {
      throw new Error(vscode.l10n.t('Selected package not found'))
    }

    // Suggest destination directory based on package name/version
    const match = selectedLabel.match(/^(.*)\s*\(([^)]+)\)/)
    const pkgName = match?.[1]?.trim() || selectedLabel
    const pkgVersion = match?.[2]?.trim().replace(/\s+/g, '-') || 'latest'
    const baseDir = targetDir
    const subfolderDir = path.join(baseDir, `${pkgName}-${pkgVersion}`)

    const subfolderUri = vscode.Uri.file(subfolderDir)
    try {
      await vscode.workspace.fs.stat(subfolderUri)
      targetDir = subfolderDir
    }
    catch {
      const option = await vscode.window.showQuickPick(
        [
          {
            label: vscode.l10n.t('Extract to current folder'),
            detail: vscode.l10n.t('Extracted path: {0}', baseDir),
            value: 'base',
          },
          {
            label: vscode.l10n.t('Extract to new subfolder'),
            description: subfolderDir.split(path.sep).pop() || subfolderDir,
            detail: vscode.l10n.t('Extracted path: {0}', subfolderDir),
            value: 'subfolder',
          },
          { label: vscode.l10n.t('Manually select...'), value: 'manual' },
        ],
        { placeHolder: vscode.l10n.t('Select extraction folder') },
      )
      if (!option) return

      if (option.value === 'base') {
        targetDir = baseDir
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(targetDir))
      }
      else if (option.value === 'subfolder') {
        await vscode.workspace.fs.createDirectory(subfolderUri)
        targetDir = subfolderDir
      }
      else {
        const folders = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: vscode.l10n.t('Select Extraction Folder'),
          title: vscode.l10n.t('Select Extraction Folder'),
        })
        if (!folders || !folders[0]) return
        const parentDir = folders[0].fsPath
        targetDir = parentDir
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(targetDir))
      }
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('Extracting {0}...', selectedLabel),
        cancellable: false,
      },
      async progress => extractSelectedPackage(selectedPackage.value, targetDir, progress),
    )

    await vscode.window.showInformationMessage(
      vscode.l10n.t('Successfully extracted {0} to {1}', selectedLabel, targetDir),
    )

    await provider.shallowRefresh()
  }
  catch (error) {
    const details = error instanceof Error ? error.message : String(error)
    await showErrorWithDetails(vscode.l10n.t('RuyiSDK failed to extract the source package'), details)
  }
}

export default function registerExtractCommand(ctx: vscode.ExtensionContext, provider: PackagesTreeProvider) {
  const disposable = vscode.commands.registerCommand(
    'ruyi.extract',
    (uri?: vscode.Uri) => extractPackage(provider, uri),
  )
  ctx.subscriptions.push(disposable)
}
