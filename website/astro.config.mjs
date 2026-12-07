import { createReadStream, statSync } from 'node:fs';
import { defineConfig } from 'astro/config';
import { downloadFilename, downloadPath, localArchive } from './src/download.ts';

export default defineConfig({
  site: 'https://idra.sh',
  output: 'static',
  trailingSlash: 'always',
  devToolbar: { enabled: false },
  vite: {
    plugins: [{
      name: 'idra-local-download',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url?.split('?')[0] !== downloadPath) return next();
          if (request.method !== 'GET' && request.method !== 'HEAD') return next();

          const file = statSync(localArchive, { throwIfNoEntry: false });
          if (!file?.isFile()) return next();

          response.setHeader('Content-Type', 'application/zip');
          response.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
          response.setHeader('Content-Length', file.size);
          if (request.method === 'HEAD') return response.end();

          const stream = createReadStream(localArchive);
          stream.on('error', () => response.destroy());
          response.on('close', () => stream.destroy());
          stream.pipe(response);
        });
      },
    }],
  },
});
