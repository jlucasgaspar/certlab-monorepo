import preset from '@certlab/config/vitest';
import { mergeConfig } from 'vitest/config';

// Keeps request logs out of the test output. Tests that assert on logs build
// their own logger with an explicit level and destination.
export default mergeConfig(preset, { test: { env: { LOG_LEVEL: 'silent' } } });
