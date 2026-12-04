// SPDX-License-Identifier: Apache-2.0
import * as vscode from 'vscode'

import { isVirtualWorkspace } from '../common/helpers'

import { resolveVenvPathArg } from './venv.helper'
import type { VenvService } from './venv.service'

/**
 * Executes the clean venv command.
 * Removes a virtual environment directory.
 *
 * @param service - The venv service instance
 * @param venvPath - The path of the virtual environment to remove
 */
export async function cleanVenvCommand(
  service: VenvService,
  venvPath: string,
): Promise<void> {
  if (!venvPath) {
    vscode.window.showErrorMessage(vscode.l10n.t('Invalid virtual environment: no path found.'))
    return
  }

  try {
    const target = await service.resolveVenvRemovalPath(venvPath)
    const confirm = await vscode.window.showWarningMessage(
      vscode.l10n.t('Delete the selected venv? This action cannot be undone.'),
      { modal: true, detail: target },
      vscode.l10n.t('Delete'),
    )

    if (confirm !== vscode.l10n.t('Delete')) {
      return
    }

    await service.removeVenv(target)
  }
  catch (error) {
    await vscode.commands.executeCommand('ruyi.venv.refresh')
    const message = error instanceof Error ? error.message : String(error)
    vscode.window.showErrorMessage(vscode.l10n.t('Failed to delete virtual environment: {0}', message))
  }
}

/**
 * Registers the clean venv command.
 * @param ctx - The extension context
 * @param service - The venv service instance
 */
export default function registerCleanCommand(ctx: vscode.ExtensionContext, service: VenvService): void {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('ruyi.venv.clean', async (arg?: unknown) => {
      const venvPath = resolveVenvPathArg(arg)

      if (!venvPath) {
        vscode.window.showErrorMessage(vscode.l10n.t('No virtual environment selected.'))
        return
      }

      if (isVirtualWorkspace()) {
        vscode.window.showErrorMessage(vscode.l10n.t('Virtual environments are not supported in virtual workspaces'))
        return
      }

      await cleanVenvCommand(service, venvPath)
    }),
  )
}
