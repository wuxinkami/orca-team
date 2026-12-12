import type { WorkspaceGroup, WorkspaceItem } from '../shared/protocol.ts';
import type { RuntimeRecord as Row, RuntimeSnapshot, RuntimeTeam } from './runtime.ts';
import { buildMembers, sortMembers } from './members.ts';

export interface DiscoveryInput {
  workspaces: Row[];
  projects: Row[];
  hostAgents: Map<string, Row[]>;
  hostTerminals: Map<string, Row[]>;
  cliWorktrees: unknown;
  cliAgents: unknown;
  cliTerminals: unknown;
  mainWorkspaceId: string | null;
  runtime: RuntimeSnapshot;
}
interface WorkspaceNode {
  item: WorkspaceItem;
  cli: Row | null;
  root: WorkspaceNode;
  team: RuntimeTeam | null;
  legacyWorktreeId: string | null;
}
function rows(value: unknown, key: string): Row[] {
  const list = (value as Row | null)?.[key];
  return Array.isArray(list) ? list.filter(row => row && typeof row === 'object') : [];
}
function aliases(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return [];
  const bare = value.replace(/^id:/, '').replace(/^identity:/, '');
  return [...new Set([value, bare, `identity:${bare}`, `id:${bare}`])];
}
function references(value: Row | string): string[] {
  if (typeof value === 'string') return aliases(value);
  return [value.id, value.worktreeId, value.worktree_id, value.worktree_address, value.address_worktree,
    value.identity?.key, value.worktree_key, value.orca_address?.worktree].flatMap(aliases);
}
function hostOf(value: Row): string | null {
  return value.hostId ?? value.host_id ?? value.executionHostId ?? value.identity?.executionHostId ?? value.identity?.hostId ?? value.orca_address?.environment ?? null;
}
const localHost = (host: string | null | undefined) => host ?? 'local';

/** Resolves foreign IDs once; panels only need Host workspace IDs and complete chatrooms. */
export function discoverChatrooms(input: DiscoveryInput): WorkspaceGroup[] {
  const index = new Map<string, Set<WorkspaceNode>>();
  function register(node: WorkspaceNode, refs: string[]) {
    for (const ref of refs) {
      const key = JSON.stringify([localHost(node.item.hostId), ref]);
      const nodes = index.get(key) ?? new Set();
      nodes.add(node);
      index.set(key, nodes);
    }
  }
  function resolve(value: Row | string, host?: string | null): WorkspaceNode | null {
    const candidates = new Set<WorkspaceNode>();
    const actualHost = localHost(host ?? (typeof value === 'object' ? hostOf(value) : null));
    for (const ref of references(value)) {
      for (const node of index.get(JSON.stringify([actualHost, ref])) ?? []) candidates.add(node);
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  }
  const nodes: WorkspaceNode[] = input.workspaces.map(workspace => {
    const project = input.projects.find(row => row.id === workspace.projectId && localHost(row.hostId) === localHost(workspace.hostId));
    const agents = input.hostAgents.get(workspace.id) ?? [];
    const item: WorkspaceItem = {
      id: workspace.id, name: workspace.name, kind: workspace.kind,
      path: workspace.path ?? null, branch: workspace.branch ?? null,
      projectId: workspace.projectId ?? null, projectName: project?.name ?? workspace.project ?? workspace.name,
      hostId: workspace.hostId ?? null, status: workspace.status?.state ?? null,
      isMainFocused: workspace.id === input.mainWorkspaceId,
      activeAgentCount: agents.filter(agent => ['working', 'blocked', 'waiting'].includes(agent.state)).length,
      unreadCount: 0, isOrcaTeam: false, aggregationKind: 'standalone', packId: null,
      members: [], runtimeStale: input.runtime.stale,
    };
    const node: WorkspaceNode = { item, cli: null, root: null as unknown as WorkspaceNode, team: null, legacyWorktreeId: null };
    node.root = node;
    register(node, references(workspace));
    return node;
  });
  for (const worktree of rows(input.cliWorktrees, 'worktrees')) {
    const node = resolve(worktree);
    if (node) { node.cli = worktree; node.legacyWorktreeId = worktree.id ?? null; register(node, references(worktree)); }
  }
  for (const team of input.runtime.teams) {
    const home = resolve(team.roster, hostOf(team.roster) ?? team.roster.orca_address?.environment);
    if (!home) continue;
    register(home, references(team.roster));
    home.legacyWorktreeId ??= team.roster.worktree_id ?? null;
    home.team = team;
    home.item.isOrcaTeam = true;
    home.item.aggregationKind = 'orca-team';
    home.item.packId = team.roster.active_orchestration?.id ?? team.roster.active_pack ?? null;
    const children = [
      ...Object.values(team.roster.managed_worktrees ?? {}),
      ...input.runtime.links.filter(link => link.home_workspace_key === team.workspaceKey),
    ] as Row[];
    for (const child of children) {
      if (child.status === 'closed') continue;
      if (hostOf(child) && localHost(hostOf(child)) !== localHost(home.item.hostId)) continue;
      const node = resolve(child, home.item.hostId);
      if (node && node !== home && !node.team) {
        register(node, references(child));
        node.legacyWorktreeId ??= child.worktree_id ?? null;
        node.root = home; node.team = team;
      }
    }
  }
  const parents = new Map<WorkspaceNode, WorkspaceNode>();
  const conflictingParents = new Set<WorkspaceNode>();
  function connect(child: WorkspaceNode | null, parent: WorkspaceNode | null) {
    if (!child || !parent || child === parent || child.team || parent.team || localHost(child.item.hostId) !== localHost(parent.item.hostId)) return;
    if (child.item.projectId && parent.item.projectId && child.item.projectId !== parent.item.projectId) return;
    if (parents.has(child) && parents.get(child) !== parent) conflictingParents.add(child);
    else parents.set(child, parent);
  }
  for (const node of nodes) {
    const worktree = node.cli;
    if (!worktree || node.team) continue;
    const parent = worktree.parentWorktreeId ?? worktree.lineage?.parentWorktreeId;
    if (typeof parent === 'string') connect(node, resolve(parent, node.item.hostId));
    for (const child of [
      ...(Array.isArray(worktree.childWorktreeIds) ? worktree.childWorktreeIds : []),
      ...(Array.isArray(worktree.lineage?.childWorktreeIds) ? worktree.lineage.childWorktreeIds : []),
    ]) {
      if (typeof child === 'string') connect(resolve(child, node.item.hostId), node);
    }
  }
  for (const node of nodes) {
    if (node.team) continue;
    let root = node;
    const visited = new Set<WorkspaceNode>();
    while (parents.has(root) && !conflictingParents.has(root) && !visited.has(root)) {
      visited.add(root);
      root = parents.get(root)!;
    }
    if (!visited.has(root)) node.root = root;
  }
  const groups = new Map<string, WorkspaceGroup>();
  for (const home of nodes.filter(node => node.root === node)) {
    const children = nodes.filter(node => node.root === home);
    const room = home.item;
    if (!home.team && children.length > 1) room.aggregationKind = 'lineage';
    const teamMembers = Object.values(home.team?.roster.members ?? {}) as Row[];
    const teamSeats = Object.values(home.team?.roster.seats ?? {}) as Row[];
    const memberWorkspace = (member: Row) => resolve(member, hostOf(member) ?? home.item.hostId)
      ?? (!references(member).length ? home : null);
    const historicalMembers = teamMembers.filter(member => !memberWorkspace(member) && (!hostOf(member) || localHost(hostOf(member)) === localHost(home.item.hostId)))
      .flatMap(member => {
        const managed = (Object.values(home.team?.roster.managed_worktrees ?? {}) as Row[]).find(worktree => worktree.worktree_id === member.worktree_id);
        const seat = teamSeats.find(seat => seat.seat_id === member.seat_id);
        const retired = member.retired_at || ['retired', 'closed', 'offline'].includes(member.status)
          || managed?.status === 'closed' || seat && Object.hasOwn(seat, 'current_member_id') && seat.current_member_id !== member.member_id;
        if (!retired) return [];
        const id = member.worktree_address ?? managed?.address_worktree ?? member.worktree_id;
        if (typeof id !== 'string') return [];
        return buildMembers({
          workspace: { ...room, id: id.replace(/^id:/, ''), name: managed?.name ?? member.worktree_id ?? id.replace(/^id:/, ''),
            branch: member.worktree_branch ?? managed?.branch ?? null, path: member.worktree_path ?? managed?.path ?? null },
          isTeam: true, hostAgents: [], hostTerminals: [], cliAgents: [], cliTerminals: [],
          members: [{ ...member, status: 'retired' }], history: teamMembers, seats: teamSeats,
        });
      });
    room.members = sortMembers([...children.flatMap(node => buildMembers({
      workspace: node.item, isTeam: !!home.team,
      hostAgents: input.hostAgents.get(node.item.id) ?? [], hostTerminals: input.hostTerminals.get(node.item.id) ?? [],
      cliAgents: rows(input.cliAgents, 'agents').filter(row => resolve(row) === node),
      cliTerminals: rows(input.cliTerminals, 'terminals').filter(row => resolve(row) === node),
      members: teamMembers.filter(member => memberWorkspace(member) === node), history: teamMembers, seats: teamSeats,
    })), ...historicalMembers], children.map(node => node.item.id), !!home.team);
    room.activeMemberCount = room.members.filter(member => !member.isRetired).length;
    room.blockedCount = room.members.filter(member => member.state === 'blocked').length;
    for (const node of children) {
      const unknownActive = (input.hostAgents.get(node.item.id) ?? []).filter(agent =>
        !agent.terminalId && !agent.sessionId && ['working', 'blocked', 'waiting'].includes(agent.state)).length;
      node.item.activeAgentCount = unknownActive + room.members.filter(member => member.workspaceId === node.item.id && ['working', 'blocked'].includes(member.state)).length;
    }
    room.childWorktrees = children.map(node => ({
      id: node.item.id, legacyWorktreeId: node.legacyWorktreeId, name: node.item.name,
      branch: node.item.branch, shortBranch: node.item.branch?.replace(/^refs\/heads\//, '') || node.item.name,
      path: node.item.path, kind: node.item.kind, isHome: node === home, status: node.item.status,
      activeAgentCount: node.item.activeAgentCount, isMainFocused: node.item.id === input.mainWorkspaceId,
      activeMemberCount: room.members!.filter(member => member.workspaceId === node.item.id && !member.isRetired).length,
    }));
    room.isMainFocused = room.childWorktrees.some(child => child.isMainFocused);
    room.activeAgentCount = room.childWorktrees.reduce((count, child) => count + child.activeAgentCount, 0);
    const projectId = room.projectId ?? `workspace:${room.id}`;
    const key = JSON.stringify([localHost(room.hostId), projectId]);
    const group = groups.get(key) ?? { projectId, projectName: room.projectName, workspaces: [] };
    group.workspaces.push(room);
    groups.set(key, group);
  }
  return [...groups.values()];
}
