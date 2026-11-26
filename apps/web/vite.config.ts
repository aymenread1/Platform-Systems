import preact from '@preact/preset-vite';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '../..', '');
  return {
    plugins: [preact()],
    server: { proxy: { '/api': `http://localhost:${env.PORT ?? 3000}` } },
  };
});
