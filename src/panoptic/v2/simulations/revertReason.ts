import { isHex } from 'viem'

import { parsePanopticError } from '../errors'

/** Whether a simulation failed with the named contract error, at any nesting depth. */
export function revertedWith(error: unknown, errorName: string): boolean {
  const visited = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current)
    // Typed SDK errors are named after the contract error they wrap.
    if (current instanceof Error && current.name === `${errorName}Error`) return true
    const decoded = parsePanopticError(current)
    if (decoded?.errorName === errorName) return true
    const innerData = decoded?.errorName === 'ExecuteError' ? decoded.args[1] : undefined
    current =
      typeof innerData === 'string' && isHex(innerData)
        ? { data: innerData }
        : current instanceof Error && 'cause' in current
          ? current.cause
          : undefined
  }
  return false
}
