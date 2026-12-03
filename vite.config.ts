import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:3000', '/login': 'http://127.0.0.1:3000' },
    fs: {
      deny: [
        '.env', '.env.*', '*.env.*', '*.{env,key,pem,p12,pfx}', '.npmrc', 'credentials', 'credentials.json',
        '**/.git/**', '**/.aws/**', '**/data/**', '**/secrets/**',
      ],
    },
  },
});
