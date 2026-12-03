import { isAbsolute } from 'node:path';

export const serviceName = 'generate-studio';

function checkPath(label: string, value: string) {
  if (!isAbsolute(value) || /["\\\n\r]/.test(value)) {
    throw new Error('The ' + label + ' path must be absolute and cannot contain quotes, backslashes or line breaks: ' + JSON.stringify(value));
  }
  // systemd expands % specifiers in both settings.
  return value.replaceAll('%', '%%');
}

/** Renders the user systemd unit that runs the production studio from `directory` with the `node` binary. */
export function renderServiceUnit({ directory, node }: { directory: string; node: string }) {
  const workingDirectory = checkPath('project', directory);
  // ExecStart also expands $VARIABLES, so a literal $ is written as $$.
  const executable = checkPath('Node.js', node).replaceAll('$', '$$$$');
  return [
    '[Unit]',
    'Description=Generate Studio',
    '',
    '[Service]',
    'Type=exec',
    'WorkingDirectory=' + workingDirectory,
    'ExecStart="' + executable + '" --env-file-if-exists=.env src/server/main.ts',
    'Restart=on-failure',
    'RestartSec=5',
    'TimeoutStopSec=30',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}
