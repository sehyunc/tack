import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
	plugins: [react()],
	server: { host: '127.0.0.1', port: 5811, proxy: { '/api': 'http://127.0.0.1:5810', '/mcp': 'http://127.0.0.1:5810' } },
	build: { outDir: 'dist', chunkSizeWarningLimit: 4000 },
})
