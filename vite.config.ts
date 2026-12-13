import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so the build works at any GitHub Pages path
  // (user.github.io/ or user.github.io/city-gen/)
  base: './',
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
  },
});