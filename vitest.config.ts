import { configDefaults, defineConfig, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config'

export default mergeConfig(viteConfig, defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    // This suite uses node:test; npm test runs it with its native runner.
    exclude: [...configDefaults.exclude, 'tests/weekly-model-ranking.test.mjs'],
    css: true,
  },
}))
