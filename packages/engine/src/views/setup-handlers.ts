// `project.setup`: the project's setup from `project_settings`, read against the computers connected now.
import { matchMachine, type MachineNeed, type RpcHandlerMap, type RpcOutput } from '@relay-v3/contract';
import { readSetup, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { whyNoneFits, type Machine } from '../pipeline/machine-need';

type Setup = RpcOutput<'project.setup'>;

const ANY_SYSTEM: MachineNeed['os'] = ['linux', 'darwin', 'win32'];

export function setupHandlers(conn: SqlConnection, machines?: () => Promise<readonly Machine[]>): Pick<RpcHandlerMap, 'project.setup'> {
  /** Which connected computers fit the system requirement (none asked means any), or why none does. */
  const fitting = async (os: MachineNeed['os']): Promise<Pick<Setup, 'machines' | 'problem'>> => {
    if (machines === undefined) return { machines: [] };
    const need: MachineNeed = { os: os.length > 0 ? os : ANY_SYSTEM };
    let known: readonly Machine[];
    try {
      known = await machines();
    } catch {
      return { machines: [], problem: 'Relay could not read which computers are connected just now.' };
    }
    const fit = known.filter((machine) => machine.ready && matchMachine(need, machine).ok);
    return { machines: fit.map(({ name, where }) => ({ name, where })), ...(fit.length > 0 ? {} : { problem: whyNoneFits(need, known) }) };
  };
  return {
    'project.setup': async (input) => {
      if (input.op === 'set') {
        const { op: _op, ...changes } = input;
        conn.transaction(() => writeSetup(conn, changes));
      }
      const setup = readSetup(conn);
      return { ...setup, ...(await fitting(setup.machine?.os ?? [])) };
    },
  };
}
