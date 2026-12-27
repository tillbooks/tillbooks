/**
 * US-A11.16: the child process that sends one mail. One job as JSON on stdin (the password is in it, so it stands
 * in no argument list and no environment), one JSON line per step on stdout: `{"step":"ending"}` before the last
 * line goes to the server, then the outcome. The lines are written at once, so whoever reads them after a
 * break still sees whether the end had begun.
 */

import { writeSync } from 'node:fs';
import { talkToMailServer, type MailTalkJob, type MailTalkPorts } from './mail-smtp-talk.js';

export async function runMailChild(ports?: MailTalkPorts): Promise<void> {
  const line = (o: unknown): void => {
    writeSync(1, `${JSON.stringify(o)}\n`);
  };
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let job: MailTalkJob;
  try {
    job = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MailTalkJob;
  } catch {
    line({ outcome: 'refused', reason: 'server_trouble' });
    return;
  }
  line(await talkToMailServer(job, () => line({ step: 'ending' }), ports));
  // Everything is said. `process.exit` would wait for a name lookup that hangs, and TILL waits for this process.
  process.kill(process.pid, 'SIGKILL');
}
