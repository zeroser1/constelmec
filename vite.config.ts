import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import holidays from './api/holidays.js';

const holidaysApi: Plugin = {
  name: 'holidays-api',
  configureServer(server) {
    server.middlewares.use('/api/holidays', (req, res) => {
      void holidays(req, Object.assign(res, {
        status(code: number) {
          res.statusCode = code;
          return this;
        },
        json(body: unknown) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        },
      }));
    });
  },
};

export default defineConfig({ plugins: [react(), holidaysApi] });
