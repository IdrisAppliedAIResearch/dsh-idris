import { describe, expect, it } from 'vitest';
import { bridgeRow, headline } from '../src/client/rows.ts';
import { describeReports } from '../src/manager.ts';
import { ENDS_TURN } from '../src/restart.ts';

const sent = JSON.stringify({ accepted: true, task: 'about to start' });

describe('tool rows in the DSH page', () => {
  it('names a task by its first line and keeps the files with it', () => {
    const args = JSON.stringify({ message: '## Check the disk\n\nReport free space.', files: ['a.py', 'b.py'] });
    expect(bridgeRow('laptop_send', 'running', args, '')).toMatchObject({ title: 'Asking the laptop', summary: 'Check the disk' });
    expect(bridgeRow('laptop_send', 'ok', args, sent)).toMatchObject({ title: 'Asked the laptop', body: '## Check the disk\n\nReport free space.\n\nFiles:\na.py\nb.py' });
    expect(bridgeRow('laptop_send', 'ok', JSON.stringify({ message: 'Stop at five', mode: 'steer' }), sent).title).toBe('Corrected the laptop');
    expect(bridgeRow('laptop_send', 'ok', args, JSON.stringify({ accepted: false }))).toMatchObject({ title: 'Laptop is busy', summary: 'Not sent' });
  });

  it('reads the outcome and the answer out of a real report', () => {
    const report = describeReports([{ outcome: 'completed', text: '# Result\n\n**12 GB** free.\n\nNothing changed.', seconds: 100, steps: 6 } as never]);
    expect(bridgeRow('laptop_wait', 'ok', '{}', report)).toMatchObject({ title: 'Laptop finished', summary: '12 GB free.', body: report });
    expect(bridgeRow('laptop_wait', 'ok', '{}', 'The human wrote to you.')).toMatchObject({ title: 'Laptop', summary: 'The human wrote to you.' });
  });

  it('says what restarts, and never that it has happened before it has', () => {
    const note = 'New settings are in place.\n\nCheck that the plugin loads, then go on with step 3.';
    const row = (state: Parameters<typeof bridgeRow>[1], service: string, result = '') => bridgeRow('restart_service', state, JSON.stringify({ service, note }), result);
    expect(row('running', 'dsh')).toEqual({ title: 'Restarting DSH', summary: 'New settings are in place.', body: note, icon: 'restart' });
    expect(row('ok', 'model', `The model restarts ${ENDS_TURN}. (restart-1a2b3c4d)`).title).toBe('Restarting the model');
    expect(row('ok', 'opencode', 'OpenCode has restarted, as you wanted. (restart-1a2b3c4d)').title).toBe('Restarted OpenCode');
    expect(row('error', 'dsh', 'Not now: another session is at work here.')).toEqual({ title: 'Could not restart DSH', summary: 'Not now: another session is at work here.', body: `Not now: another session is at work here.\n\n${note}`, icon: 'restart' });
    expect(row('stopped', 'dsh', 'interrupted')).toMatchObject({ title: 'Restarting DSH', summary: 'Stopped', body: note });
    expect(bridgeRow('restart_service', 'running', '{"service":"dsh","no', '')).toMatchObject({ title: 'Restarting', summary: '' });
  });

  it('does not call it a failure when a restart of the laptop cuts its own call off', () => {
    const note = JSON.stringify({ note: 'Driver is in. Check it, then go on.' });
    for (const state of ['running', 'stopped'] as const) expect(bridgeRow('restart_laptop', state, note, '')).toEqual({ title: 'Restarting this laptop', summary: 'Driver is in. Check it, then go on.', body: 'Driver is in. Check it, then go on.', icon: 'restart' });
    expect(bridgeRow('restart_laptop', 'error', note, 'somebody is signed in')).toMatchObject({ title: 'Could not restart this laptop', summary: 'somebody is signed in' });
  });

  it('survives half-written arguments, failures, and stops', () => {
    expect(bridgeRow('laptop_send', 'running', '{"message":"Che', '')).toMatchObject({ title: 'Asking the laptop', summary: '' });
    expect(bridgeRow('laptop_fetch', 'error', '{"path":"C:/x"}', 'No such file.')).toMatchObject({ title: 'Could not copy from the laptop', summary: 'No such file.' });
    expect(bridgeRow('laptop_wait', 'stopped', '{}', 'interrupted')).toMatchObject({ title: 'Waiting for the laptop', summary: 'Stopped' });
    expect(bridgeRow('message_human', 'ok', '{"message":"Halfway."}', '{}')).toMatchObject({ title: 'Message to you', summary: 'Halfway.', icon: 'person' });
    expect(headline('| --- |\n- `df` output')).toBe('df output');
  });
});
