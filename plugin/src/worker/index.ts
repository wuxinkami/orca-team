import type { OrcaWorkerApi } from 'orca/worker';
import { startTeamChatWorker } from './core.ts';

let running: ReturnType<typeof startTeamChatWorker> | null = null;

export default function activate(orca: OrcaWorkerApi): void {
  running?.dispose();
  running = startTeamChatWorker(orca);
}

export function deactivate(): void {
  running?.dispose();
  running = null;
}
