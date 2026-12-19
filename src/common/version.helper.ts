// SPDX-License-Identifier: Apache-2.0
import * as semver from 'semver'

/** Return whether the current Ruyi version is at least the expected version. */
export function ruyiVersionIsAbove(current: string | null | undefined, expected: string): boolean {
  return semver.gte(semver.coerce(current) ?? '0.0.0', expected)
}
