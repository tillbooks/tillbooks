/**
 * D278.7, M01 US-M01.9: `till instance`, the host's way into the instance table.
 *
 * It runs TILL's own instance verbs IN-PROCESS on the book file, as the file holder (actor `host`, no served
 * identity): whoever can run a command beside the file holds the file, which is the trust boundary M01 rests on.
 * This is how a served instance gets its first instance admin (`till instance set instance.admins anna@firma.example`)
 * without a request reshaping its own door (D42). It reaches the file through the same verbs a person in the
 * Studio uses, so the instance log records the change with actor `host` and right `file_holder`.
 *
 *   till instance list
 *   till instance get <key>
 *   till instance set <key> <value> [--reason <text>]   value: JSON, or for a list a comma-separated text
 *   till instance reset <key> [--reason <text>]
 *   till instance history [<key>]
 *   till instance role list | get | define | retire | assign | unassign | history   (US-M01.47, .48)
 *   till instance whoami
 */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { ApiDeps } from './registry.js';
import { getAction } from './registry.js';
import { hostOrigin } from '../core/origin.js';
import type { Result } from '../core/result.js';

/**
 * The actor the host command acts as. A local actor with no `user` row, never a governed seat. It is the file holder
 * by the house's positive rule (clause 5, `isFileHolder`): the command names its identity `local_client` and holds
 * the host's local-file grant, because it runs beside the file. Nothing is inferred from a missing served marker.
 */
export const HOST_ACTOR = 'host';

export const INSTANCE_CLI_USAGE = `till instance list
till instance get <key>
till instance set <key> <value> [--reason <text>]
till instance reset <key> [--reason <text>]
till instance history [<key>]
till instance role list
till instance role get <roleId>
till instance role define <name> --rights a,b [--views x,y] [--role <roleId>] [--reason <text>]
till instance role retire <roleId> [--reason <text>]
till instance role assign <roleId> <by>:<value> [--agent] [--until <YYYY-MM-DD>] [--reason <text>]
till instance role unassign <assignmentId> [--reason <text>]
till instance role history [<roleId>]
till instance whoami`;

function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // A list typed on the shell: `anna@firma.example,beat@firma.example`.
    return text.includes('@') ? text.split(',').filter((s) => s.trim().length > 0) : text;
  }
}

/** The options of `till instance`; the rest of the line is positional. An option without its value is malformed. */
const TEXT_OPTIONS = ['reason', 'rights', 'views', 'role', 'until'] as const;
type TextOption = (typeof TEXT_OPTIONS)[number];

interface CliArgs {
  readonly rest: string[];
  readonly options: Partial<Record<TextOption, string>>;
  readonly agent: boolean;
}

/** Split the options `allowed` for this command out of the arguments; null for one it does not take or cannot read. */
function argsOf(args: readonly string[], allowed: readonly (TextOption | 'agent')[]): CliArgs | null {
  const rest: string[] = [];
  const options: Partial<Record<TextOption, string>> = {};
  let agent = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (!(allowed as readonly string[]).includes(name)) return null;
    if (name === 'agent') {
      agent = true;
      continue;
    }
    const value = args[i + 1];
    if (value === undefined) return null;
    options[name as TextOption] = value;
    i += 1;
  }
  return { rest, options, agent };
}

const words = (text: string): string[] => text.split(',').map((s) => s.trim()).filter((s) => s.length > 0);

/** `email:anna@firma.example` as the verb's `match`: the word before the first colon is the identifier. */
function matchOf(text: string): { by: string; value: string } | null {
  const at = text.indexOf(':');
  return at <= 0 ? null : { by: text.slice(0, at), value: text.slice(at + 1) };
}

/**
 * Run one `till instance` command against `deps` (its store opened on the book file). Returns the exit code and
 * the answer to print: 0 for an ok answer, 1 for a refusal, 2 for a malformed command.
 *
 * G24 K6b (critic K6B-R3-L2): the command is the host acting beside the file, no seat's request, so its verbs run
 * under the host's origin, which no gated verb admits. `deps` cannot name another, and nothing is cast: the compiler
 * holds this construction to a named origin like every other in `src/`.
 */
export function runInstanceCli(args: readonly string[], deps: Omit<ApiDeps, 'actor' | 'origin'>): { code: number; out: string } {
  const host: ApiDeps = { ...deps, actor: HOST_ACTOR, origin: hostOrigin(), identitySource: 'local_client', localFiles: { home: homedir() } };
  const [sub, ...raw] = args;
  const run = (verb: string, input: Record<string, unknown>): { code: number; out: string } => {
    const action = getAction(verb);
    if (action === undefined) return { code: 2, out: `till instance: ${verb} is not available` };
    const result: Result = action.run(host, input);
    return { code: result.ok ? 0 : 1, out: JSON.stringify(result, null, 2) };
  };
  if (sub === 'role') return roleCommand(raw, run);
  const parsed = argsOf(raw, sub === 'set' || sub === 'reset' ? ['reason'] : []);
  if (parsed === null) return usage();
  const { rest } = parsed;
  const keyed = writeInput(parsed);
  switch (sub) {
    case 'list':
      return rest.length === 0 ? run('instance_settings_list', {}) : usage();
    case 'get':
      return rest.length === 1 ? run('instance_settings_get', { key: rest[0] }) : usage();
    case 'history':
      return rest.length <= 1 ? run('instance_settings_history', rest[0] !== undefined ? { key: rest[0] } : {}) : usage();
    case 'set':
      if (rest.length !== 2) return usage();
      return run('instance_settings_set', { key: rest[0], value: parseValue(rest[1] as string), ...keyed });
    case 'reset':
      return rest.length === 1 ? run('instance_settings_reset', { key: rest[0], ...keyed }) : usage();
    case 'whoami':
      return rest.length === 0 ? run('instance_whoami', {}) : usage();
    default:
      return usage();
  }
}

function writeInput(args: CliArgs): Record<string, unknown> {
  return { ...(args.options.reason !== undefined ? { reason: args.options.reason } : {}), idempotencyKey: randomUUID() };
}

const ROLE_OPTIONS: Readonly<Record<string, readonly (TextOption | 'agent')[]>> = {
  define: ['rights', 'views', 'role', 'reason'],
  retire: ['reason'],
  assign: ['agent', 'until', 'reason'],
  unassign: ['reason'],
};

/** `till instance role ...`: the seven role verbs, as the file holder. */
function roleCommand(args: readonly string[], run: (verb: string, input: Record<string, unknown>) => { code: number; out: string }): { code: number; out: string } {
  const [sub, ...raw] = args;
  const parsed = argsOf(raw, ROLE_OPTIONS[sub ?? ''] ?? []);
  if (parsed === null) return usage();
  const { rest, options, agent } = parsed;
  const [first] = rest;
  const keyed = writeInput(parsed);
  switch (sub) {
    case 'list':
      return rest.length === 0 ? run('instance_role_list', {}) : usage();
    case 'get':
      return rest.length === 1 ? run('instance_role_get', { roleId: first }) : usage();
    case 'history':
      return rest.length <= 1 ? run('instance_role_history', first !== undefined ? { roleId: first } : {}) : usage();
    case 'define':
      if (rest.length !== 1 || options.rights === undefined) return usage();
      return run('instance_role_define', {
        ...(options.role !== undefined ? { roleId: options.role } : {}),
        name: first,
        rights: words(options.rights),
        ...(options.views !== undefined ? { views: words(options.views) } : {}),
        ...keyed,
      });
    case 'retire':
      return rest.length === 1 ? run('instance_role_retire', { roleId: first, ...keyed }) : usage();
    case 'assign': {
      const match = rest.length === 2 ? matchOf(rest[1] as string) : null;
      if (match === null) return usage();
      return run('instance_role_assign', { roleId: first, match, ...(agent ? { kind: 'agent' } : {}), ...(options.until !== undefined ? { until: options.until } : {}), ...keyed });
    }
    case 'unassign':
      return rest.length === 1 ? run('instance_role_unassign', { assignmentId: first, ...keyed }) : usage();
    default:
      return usage();
  }
}

function usage(): { code: number; out: string } {
  return { code: 2, out: INSTANCE_CLI_USAGE };
}
