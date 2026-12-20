import { fileURLToPath } from 'node:url';
import { captureBuildFingerprint } from '../../../../scripts/build-fingerprint.ts';
// Capture once during module initialization; GET never reports freshly edited disk files as loaded code.
export const RUNTIME_BUILD_FINGERPRINT = captureBuildFingerprint(fileURLToPath(new URL('../../../../', import.meta.url)), 'runtime');
