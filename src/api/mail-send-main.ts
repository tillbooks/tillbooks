/** The entry of the mail child (`mail-send-host.ts` starts it): the real ports, nothing to set from outside. */
import { runMailChild } from './mail-send-child.js';

await runMailChild();
