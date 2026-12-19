// SPDX-License-Identifier: Apache-2.0
import * as path from 'path'
import * as vscode from 'vscode'

import { getWorkspaceFolderPath, isVirtualWorkspace } from '../common/helpers'
import { showErrorWithDetails } from '../common/notification.helper'
import { ruyiVersionIsAbove } from '../common/version.helper'
import ruyi from '../ruyi'

import { PkgInfo } from './types'
import type { VenvService } from './venv.service'

type ToolchainPick = vscode.QuickPickItem & {
  rawName: string
  version: string
  latest: boolean
  installed: boolean
  quirks: string[]
}

type EmulatorPick = vscode.QuickPickItem & {
  rawName: string
  version: string
  latest: boolean
  installed: boolean
  noBinary: boolean
}

type SysrootPkgPick = vscode.QuickPickItem & InstallableDependency

type SelectedSysroot = {
  kind: 'pkg' | 'copy-dir' | 'symlink-dir' | 'project-dir'
  data: string
}

type InstallableDependency = {
  rawName: string
  version: string
  latest: boolean
  installed: boolean
}

class CancelledError extends Error {}

function buildPackageSpec(pkg: Pick<InstallableDependency, 'rawName' | 'version' | 'latest'>): string {
  if (pkg.latest || !pkg.version) {
    return pkg.rawName
  }
  return `${pkg.rawName}(==${pkg.version})`
}

function buildInstallablePackageName(dependencyType: 'toolchain' | 'emulator', rawName: string): string {
  if (!rawName) {
    return rawName
  }
  if (rawName.includes('/')) {
    return rawName
  }
  return `${dependencyType}/${rawName}`
}

async function ensureDependencyInstalled(
  dependencyType: 'toolchain' | 'emulator',
  item: InstallableDependency,
): Promise<boolean> {
  if (item.installed) {
    return true
  }

  const installableName = buildInstallablePackageName(dependencyType, item.rawName)
  const success = await vscode.commands.executeCommand<boolean>(
    'ruyi.packages.install',
    [installableName, item.latest ? undefined : item.version],
  )
  return success ?? false
}

/**
 * Executes the create venv command.
 */
export async function createVenvCommand(service: VenvService): Promise<void> {
  // 1. Check workspace
  if (!vscode.workspace.workspaceFolders?.length) {
    const action = await vscode.window.showWarningMessage(
      vscode.l10n.t('Venv creation requires an open workspace folder. Please open a folder first.'),
      vscode.l10n.t('Open Folder'),
    )
    if (action === vscode.l10n.t('Open Folder')) {
      await vscode.commands.executeCommand('vscode.openFolder')
    }
    return
  }

  if (isVirtualWorkspace()) {
    vscode.window.showErrorMessage(vscode.l10n.t('Virtual environments are not supported in virtual workspaces'))
    return
  }

  // 2. Select Profile
  const allProfiles = await service.getProfiles().catch(async (error: unknown) => {
    const details = error instanceof Error ? error.message : String(error)
    await showErrorWithDetails(vscode.l10n.t('Failed to create venv'), details)
    return undefined
  })
  if (!allProfiles) {
    return
  }

  const profileItems = allProfiles.map(profile => ({
    label: profile.displayName,
    description: profile.neededToolchainQuirks.length > 0
      ? `(needs quirks: ${profile.neededToolchainQuirks.join(', ')})`
      : undefined,
  }))

  const pickedProfile = await vscode.window.showQuickPick(profileItems, {
    placeHolder: vscode.l10n.t('Select a profile for the new venv'),
    matchOnDescription: true,
  })
  if (!pickedProfile) {
    return
  }
  const profile = pickedProfile.label
  const neededQuirks = allProfiles.find(p => p.displayName === profile)?.neededToolchainQuirks ?? []

  // 3. Select Toolchains
  const toolchains = await service.getToolchains()
  const toolchainItems: ToolchainPick[] = toolchains.map(toolchain => ({
    label: toolchain.name,
    description: toolchain.semver ? `v${toolchain.semver}` : undefined,
    detail: buildPackageDetailDisplay(toolchain),
    rawName: toolchain.name,
    version: toolchain.semver,
    latest: toolchain.remarks.includes('latest'),
    installed: toolchain.remarks.includes('installed'),
    quirks: toolchain.quirks,
  })).filter(tc => neededQuirks.every(quirk => tc.quirks.includes(quirk)))

  if (toolchainItems.length === 0) {
    if (toolchains.length === 0) {
      vscode.window.showErrorMessage(vscode.l10n.t('No toolchains are available on the current host.'))
    }
    else {
      vscode.window.showErrorMessage(vscode.l10n.t(
        'No toolchains provide required quirks for the selected profile "{0}" are available for current host.',
        profile,
      ))
    }
    return
  }

  const pickedToolchains = await selectToolchains(toolchainItems)

  if (!pickedToolchains || pickedToolchains.length === 0) {
    return
  }

  // 3.1 Check and install missing toolchains
  for (const tc of pickedToolchains) {
    const ready = await ensureDependencyInstalled('toolchain', tc)
    if (!ready) {
      return
    }
  }

  const toolchainSpecs = pickedToolchains.map(toolchain => buildPackageSpec(toolchain))

  // 4. Select Emulator (Optional)
  let emulatorSpec: string | undefined
  const includeEmulator = await vscode.window.showQuickPick(
    [{ label: vscode.l10n.t('Yes') }, { label: vscode.l10n.t('No') }],
    { placeHolder: vscode.l10n.t('Include an emulator in the new venv?') },
  )

  if (includeEmulator?.label === vscode.l10n.t('Yes')) {
    const emulatorsResult = await service.getEmulators()
    if ('errorMsg' in emulatorsResult) {
      showErrorWithDetails(vscode.l10n.t('Failed to create venv'), emulatorsResult.errorMsg)
      return
    }

    const emulatorItems: EmulatorPick[] = emulatorsResult.map((em) => {
      const isLatest = em.remarks.includes('latest')
      const isInstalled = em.remarks.includes('installed')
      const isNoBinary = em.remarks.includes('no-binary-for-current-host')

      const icons = [
        isLatest ? '$(star-full)' : '',
        isInstalled ? '$(check)' : '',
        isNoBinary ? '$(x)' : '',
      ].filter(Boolean).join(' ')

      return {
        label: [icons, em.name].filter(Boolean).join(' '),
        description: em.semver ? `v${em.semver}` : undefined,
        detail: [
          isLatest ? vscode.l10n.t('Latest') : vscode.l10n.t('Legacy'),
          isInstalled ? vscode.l10n.t('Installed') : undefined,
          isNoBinary ? vscode.l10n.t('No binary for current host') : undefined,
        ].filter(Boolean).join('   '),
        rawName: em.name,
        version: em.semver,
        latest: isLatest,
        installed: isInstalled,
        noBinary: isNoBinary,
      }
    })

    const pickedEmulator = await vscode.window.showQuickPick(emulatorItems, {
      placeHolder: vscode.l10n.t('Select an emulator (Star=Latest, Check=Installed, Cross=No Binary)'),
      matchOnDescription: true,
      matchOnDetail: true,
    })

    if (!pickedEmulator) {
      return
    }

    if (pickedEmulator.noBinary) {
      vscode.window.showWarningMessage(vscode.l10n.t(
        'The selected emulator "{0}" has no binary for the current host.',
        pickedEmulator.rawName,
      ))
      return
    }

    // 4.1 Install missing emulator
    const emulatorReady = await ensureDependencyInstalled('emulator', pickedEmulator)
    if (!emulatorReady) {
      return
    }

    emulatorSpec = buildPackageSpec(pickedEmulator)
  }

  // 5. Input Path
  // Default path format: ./ruyi-venv-{profile}
  const suggestedPath = `./ruyi-venv-${profile.replace(/\s+/g, '-')}`
  const pathInput = await vscode.window.showInputBox({
    placeHolder: vscode.l10n.t('Path to create the new venv'),
    value: suggestedPath,
    validateInput: (value) => {
      if (!value || value.trim().length === 0) {
        return vscode.l10n.t('Path cannot be empty')
      }
      return undefined
    },
  })

  if (!pathInput) {
    return
  }
  const venvPath = pathInput.trim()

  // 6. Sysroot (Optional)
  let copySysrootFromPkg: string | undefined
  let copySysrootFromDir: string | undefined
  let symlinkSysrootFromDir: string | undefined
  let projectSysrootFromRootfs: string | undefined
  try {
    const selectedSysroot = await selectSysroot(service)
    if (selectedSysroot?.kind == 'pkg') {
      copySysrootFromPkg = selectedSysroot.data
    }
    else if (selectedSysroot?.kind == 'copy-dir') {
      copySysrootFromDir = selectedSysroot.data
    }
    else if (selectedSysroot?.kind == 'symlink-dir') {
      symlinkSysrootFromDir = selectedSysroot.data
    }
    else if (selectedSysroot?.kind == 'project-dir') {
      projectSysrootFromRootfs = selectedSysroot.data
    }
  }
  catch (error) {
    if (error instanceof CancelledError) {
      return
    }
    throw error
  }

  // 7. Extra Commands (Optional)
  const extraCommands: string[] = []
  while (true) {
    const cmd = await vscode.window.showInputBox({
      placeHolder: vscode.l10n.t('(Optional) Specifier of extra package to add commands. Press ESC to finish.'),
    })
    if (!cmd) {
      break
    }
    extraCommands.push(cmd)
  }

  // 8. Create Venv
  let created = false
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: vscode.l10n.t('Creating venv'),
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: vscode.l10n.t('Initializing...') })
      try {
        await service.createVenv({
          profile,
          path: venvPath,
          toolchains: toolchainSpecs,
          emulator: emulatorSpec,
          withSysroot: (copySysrootFromPkg ?? copySysrootFromDir ?? symlinkSysrootFromDir ?? projectSysrootFromRootfs) !== undefined,
          copySysrootFromPkg,
          copySysrootFromDir,
          symlinkSysrootFromDir,
          projectSysrootFromRootfs,
          extraCommandsFrom: extraCommands.length > 0 ? extraCommands : undefined,
        }, progress)

        vscode.window.showInformationMessage(vscode.l10n.t('Venv created successfully.'))
        created = true
      }
      catch (error) {
        const details = error instanceof Error ? error.message : String(error)
        showErrorWithDetails(vscode.l10n.t('Failed to create venv'), details)
      }
    },
  )

  if (!created) return

  // 9. Post-creation checks
  let workspaceRoot: string | undefined
  try {
    workspaceRoot = getWorkspaceFolderPath()
  }
  catch {
    // Ignore if no workspace
  }

  if (workspaceRoot) {
    const fullVenvPath = path.resolve(workspaceRoot, venvPath)

    const relativePath = path.relative(workspaceRoot, fullVenvPath)
    const isInsideWorkspace = relativePath !== ''
      && relativePath.split(path.sep)[0] !== '..'
      && !path.isAbsolute(relativePath)
    const depth = relativePath.split(path.sep).length - 1

    let autoDetected = false
    if (isInsideWorkspace && depth <= 1) {
      autoDetected = true
      // Trigger refresh
      await vscode.commands.executeCommand('ruyi.venv.refresh')
    }

    if (!autoDetected) {
      vscode.window.showWarningMessage(vscode.l10n.t(
        'The newly created venv will not be detected automatically. Only venvs directly inside the workspace root or a first-level subdirectory are scanned.',
      ))
    }
  }
}

function selectToolchains(items: ToolchainPick[]): Promise<ToolchainPick[] | undefined> {
  const picker = vscode.window.createQuickPick<ToolchainPick>()
  picker.items = items
  picker.canSelectMany = true
  picker.placeholder = vscode.l10n.t('Select one or more toolchains for the new venv')
  picker.matchOnDescription = true
  picker.matchOnDetail = true

  let previousSelection: readonly ToolchainPick[] = []
  picker.onDidChangeSelection((selection) => {
    const added = selection.filter(item => !previousSelection.includes(item))
    const prioritized = added.length === 1
      ? [added[0], ...selection]
      : selection
    const nextSelection = prioritized.filter((item, index) =>
      prioritized.findIndex(other => other.rawName === item.rawName) === index,
    )

    previousSelection = nextSelection
    if (nextSelection.length !== selection.length) {
      picker.selectedItems = nextSelection
    }
  })

  return new Promise<ToolchainPick[] | undefined>((resolve) => {
    picker.onDidAccept(() => resolve([...picker.selectedItems]))
    picker.onDidHide(() => resolve(undefined))
    picker.show()
  }).finally(() => picker.dispose())
}

async function selectSysroot(service: VenvService): Promise<SelectedSysroot | undefined> {
  const availableWays = [
    { id: 'disabled', label: vscode.l10n.t('Disabled') },
    { id: 'default', label: vscode.l10n.t('Default') },
    { id: 'pkg', label: vscode.l10n.t('Select a Package') },
    { id: 'copy-dir', label: vscode.l10n.t('Copy from Directory') },
    { id: 'symlink-dir', label: vscode.l10n.t('Symlink from Directory') },
  ]
  if (ruyiVersionIsAbove(await ruyi.version(), '0.49.0')) {
    availableWays.push({ id: 'project-dir', label: vscode.l10n.t('Project from Directory') })
  }

  const withSysroot = await vscode.window.showQuickPick(
    availableWays,
    { placeHolder: vscode.l10n.t('Include a sysroot in the new venv?') },
  )

  if (withSysroot?.id === 'copy-dir'
    || withSysroot?.id === 'symlink-dir'
    || withSysroot?.id === 'project-dir') {
    return {
      kind: withSysroot.id,
      data: await selectSysrootDir(),
    }
  }
  else if (withSysroot?.id === 'pkg') {
    const pickedSysrootPkg = await selectSysrootPkg(service)

    return {
      kind: 'pkg',
      data: pickedSysrootPkg,
    }
  }
  else if (withSysroot?.id === 'default') {
    return {
      kind: 'pkg',
      data: '',
    }
  }
  else if (withSysroot?.id === 'disabled') {
    return undefined
  }

  throw new CancelledError()
}

async function selectSysrootPkg(service: VenvService): Promise<string> {
  const sysrootPkgsResult = await service.getSysrootPkgs()
  if ('errorMsg' in sysrootPkgsResult) {
    showErrorWithDetails(vscode.l10n.t('Failed to create venv'), sysrootPkgsResult.errorMsg)
    throw new CancelledError()
  }

  const sysrootItems: SysrootPkgPick[] = sysrootPkgsResult.map((sp) => {
    const isLatest = sp.remarks.includes('latest')
    const isInstalled = sp.remarks.includes('installed')

    const icons = [
      isLatest ? '$(star-full)' : '',
      isInstalled ? '$(check)' : '',
    ].filter(Boolean).join(' ')

    return {
      label: [icons, sp.name].filter(Boolean).join(' '),
      description: sp.semver ? `v${sp.semver}` : undefined,
      detail: buildPackageDetailDisplay(sp),
      rawName: sp.name,
      version: sp.semver,
      latest: isLatest,
      installed: isInstalled,
    }
  })

  const pickedSysroot = await vscode.window.showQuickPick(sysrootItems, {
    placeHolder: vscode.l10n.t('Select a sysroot (Star=Latest, Check=Installed)'),
    matchOnDescription: true,
    matchOnDetail: true,
  })

  if (!pickedSysroot) {
    throw new CancelledError()
  }

  return buildPackageSpec(pickedSysroot)
}

async function selectSysrootDir(): Promise<string> {
  const dir = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
  })

  if (!dir || dir.length !== 1) {
    throw new CancelledError()
  }

  return dir[0].fsPath
}

function buildPackageDetailDisplay(pkginfo: PkgInfo): string {
  const isLatest = pkginfo.remarks.includes('latest')
  const isInstalled = pkginfo.remarks.includes('installed')
  return [
    isLatest ? vscode.l10n.t('Latest') : vscode.l10n.t('Legacy'),
    isInstalled ? vscode.l10n.t('Installed') : undefined,
  ].filter(Boolean).join(' • ')
}

/**
 * Registers the create venv command.
 * @param ctx - The extension context
 * @param service - The venv service instance
 */
export default function registerCreateCommand(ctx: vscode.ExtensionContext, service: VenvService): void {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('ruyi.venv.create', () => createVenvCommand(service)),
  )
}
