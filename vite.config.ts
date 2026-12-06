import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { groveExtensionPlugin } from '@grove/sdk/vite';

export default defineConfig({
  plugins: [
    react(),
    groveExtensionPlugin({ entry: 'src/index.tsx' }),
  ],
});
