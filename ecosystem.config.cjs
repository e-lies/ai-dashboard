// Configuration pm2 : version compilée de l'interface + API, sans rechargement à chaud.
// Compiler d'abord (npm run build), puis : pm2 start ecosystem.config.cjs
// Les ports viennent du .env (WEB_PORT, API_PORT), lu par Vite et par l'API.
const path = require('node:path');

const cwd = __dirname;

module.exports = {
  apps: [
    {
      name: 'tq-dashboard-api',
      cwd,
      // Lance directement Node avec le chargeur tsx (un seul processus, sans npm ni tsx watch).
      script: path.join(cwd, 'server', 'index.ts'),
      interpreter: 'node',
      interpreter_args: '--import tsx',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 3000,
      time: true,
      env: { NODE_ENV: 'production' },
    },
    {
      name: 'tq-dashboard-web',
      cwd,
      // Sert dist/ sur WEB_PORT et redirige /api vers l'API (voir preview dans vite.config.ts).
      script: path.join(cwd, 'node_modules', 'vite', 'bin', 'vite.js'),
      args: 'preview',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 3000,
      time: true,
      env: { NODE_ENV: 'production' },
    },
  ],
};
