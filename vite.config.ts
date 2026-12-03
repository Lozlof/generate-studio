import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { devServerOrigin, devWebPort } from './src/shared/studio-address.ts';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: devWebPort,
    strictPort: true,
    proxy: { '/api': devServerOrigin, '/login': devServerOrigin },
    fs: {
      deny: [
        '.env', '.env.*', '*.env.*', '*.{env,key,pem,p12,pfx}', '.npmrc', 'credentials', 'credentials.json',
        '**/.git/**', '**/.aws/**', '**/data/**', '**/data-dev/**', '**/secrets/**',
      ],
    },
  },
});
