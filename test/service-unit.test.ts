import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderServiceUnit } from '../scripts/service-unit.ts';

test('renders the user service unit for the production studio', () => {
  assert.equal(renderServiceUnit({ directory: '/srv/generate-studio', node: '/usr/bin/node' }), [
    '[Unit]',
    'Description=Generate Studio',
    '',
    '[Service]',
    'Type=exec',
    'WorkingDirectory=/srv/generate-studio',
    'ExecStart="/usr/bin/node" --env-file-if-exists=.env src/server/main.ts',
    'Restart=on-failure',
    'RestartSec=5',
    'TimeoutStopSec=30',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n'));
});

test('quotes and escapes paths for systemd', () => {
  const unit = renderServiceUnit({ directory: '/home/me/my 100% studio', node: '/opt/node $v/bin/node' });
  assert.match(unit, /^WorkingDirectory=\/home\/me\/my 100%% studio$/m);
  assert.match(unit, /^ExecStart="\/opt\/node \$\$v\/bin\/node" --env-file-if-exists=\.env src\/server\/main\.ts$/m);
  for (const [directory, node] of [['/srv/a"b', '/usr/bin/node'], ['/srv/studio', '/usr/bin/no\\de'], ['/srv/a\nb', '/usr/bin/node'], ['srv', '/usr/bin/node']]) {
    assert.throws(() => renderServiceUnit({ directory, node }), /must be absolute/);
  }
});
