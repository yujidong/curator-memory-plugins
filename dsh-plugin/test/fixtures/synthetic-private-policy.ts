// Explicit per-setup test policy. No global bootstrap, test detection, or production fallback override.
import { fileURLToPath } from 'node:url'
import {
  loadExternalPrivatePolicy,
  type CuratorConfig,
  type ExternalPrivatePolicyOptions,
} from '../../src/config.ts'

const POLICY_PATH = fileURLToPath(new URL('./synthetic-private-policy.json', import.meta.url))
const POLICY_SHA256 = 'fb28868f36e305403477eaf52a6db1ceb931cdbd633f6937c12bfa39c99ba02c'

export function pinnedSyntheticPrivatePolicy(): ExternalPrivatePolicyOptions {
  return loadExternalPrivatePolicy({ filePath: POLICY_PATH, expectedSha256: POLICY_SHA256 })
}

export function withSyntheticPrivatePolicy(config: CuratorConfig): CuratorConfig {
  return { ...config, sanitizer: pinnedSyntheticPrivatePolicy() }
}
