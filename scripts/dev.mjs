// Runs the API (watch mode) and the Vite dev server together; stops both on exit.
import { spawn } from 'node:child_process';

const children = ['@beh/server', '@beh/web'].map((ws) =>
  spawn('npm', ['run', 'dev', '-w', ws], { stdio: 'inherit', shell: true }),
);
const stop = () => {
  for (const child of children) child.kill();
};
for (const child of children) {
  child.on('exit', (code) => {
    stop();
    process.exitCode = code ?? 1;
  });
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
