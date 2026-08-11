import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      jsonld: fileURLToPath(new URL('./src/test/stubs/jsonld.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    server: {
      deps: {
        inline: [/jsonld/, /@inrupt\/solid-client/],
      },
    },
  },
})
