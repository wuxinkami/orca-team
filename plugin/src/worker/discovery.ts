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
function pushAliases(out: Set<string>, value: unknown) {
  if (typeof value !== 'string' || !value) return;
  const bare = value.startsWith('id:') ? value.slice(3)
    : value.startsWith('identity:') ? value.slice(9) : value;
  out.add(value);
  out.add(bare);
  out.add(`identity:${bare}`);
  out.add(`id:${bare}`);
}
function references(value: Row | string): Set<string> {
  const out = new Set<string>();
  if (typeof value === 'string') {
    pushAliases(out, value);
    return out;
  }
  pushAliases(out, value.id);
  pushAliases(out, value.worktreeId);
  pushAliases(out, value.worktree_id);
  pushAliases(out, value.worktree_address);
  pushAliases(out, value.address_worktree);
  pushAliases(out, value.identity?.key);
  pushAliases(out, value.worktree_key);
  pushAliases(out, value.orca_address?.worktree);
  return out;
}
function hostOf(value: Row): string | null {
  return value.hostId ?? value.host_id ?? value.executionHostId ?? value.identity?.executionHostId ?? value.identity?.hostId ?? value.orca_address?.environment ?? null;
}
const localHost = (host: string | null | undefined) => host ?? 'local';

/** Resolves foreign IDs once; panels only need Host workspace IDs and complete chatrooms. */
export function discoverChatrooms(input: DiscoveryInput): WorkspaceGroup[] {
  const indexByHost = new Map<string, Map<string, Set<WorkspaceNode>>>();
  function register(node: WorkspaceNode, refs: Set<string>) {
    const host = localHost(node.item.hostId);
    let hostMap = indexByHost.get(host);
    if (!hostMap) {
      hostMap = new Map();
      indexByHost.set(host, hostMap);
    }
    for (const ref of refs) {
      let nodes = hostMap.get(ref);
      if (!nodes) {
        nodes = new Set();
        hostMap.set(ref, nodes);
      }
      nodes.add(node);
    }
  }
  function resolve(value: Row | string, host?: string | null): WorkspaceNode | null {
    const actualHost = localHost(host ?? (typeof value === 'object' ? hostOf(value) : null));
    const hostMap = indexByHost.get(actualHost);
    if (!hostMap) return null;
    let found: WorkspaceNode | null = null;
    for (const ref of references(value)) {
      const bucket = hostMap.get(ref);
      if (!bucket) continue;
      for (const node of bucket) {
        if (found === null) found = node;
        else if (found !== node) return null;
      }
    }
    return found;
  }

  const projectsByHost = new Map<string, Map<string, Row>>();
  for (const project of input.projects) {
    if (!project || typeof project.id !== 'string') continue;
    const host = localHost(project.hostId);
    let byId = projectsByHost.get(host);
    if (!byId) {
      byId = new Map();
      projectsByHost.set(host, byId);
    }
    if (!byId.has(project.id)) byId.set(project.id, project);
  }

  const nodes: WorkspaceNode[] = input.workspaces.map(workspace => {
    const host = localHost(workspace.hostId);
    const project = typeof workspace.projectId === 'string'
      ? projectsByHost.get(host)?.get(workspace.projectId)
      : undefined;
    const agents = input.hostAgents.get(workspace.id) ?? [];
    let activeAgentCount = 0;
    for (const agent of agents) {
      if (agent.state === 'working' || agent.state === 'blocked' || agent.state === 'waiting') activeAgentCount++;
    }
    const item: WorkspaceItem = {
      id: workspace.id, name: workspace.name, kind: workspace.kind,
      path: workspace.path ?? null, branch: workspace.branch ?? null,
      projectId: workspace.projectId ?? null, projectName: project?.name ?? workspace.project ?? workspace.name,
      hostId: workspace.hostId ?? null, status: workspace.status?.state ?? null,
      isMainFocused: workspace.id === input.mainWorkspaceId,
      activeAgentCount,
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

  const linksByHomeKey = new Map<string, Row[]>();
  for (const link of input.runtime.links) {
    const homeKey = link?.home_workspace_key;
    if (typeof homeKey !== 'string' || !homeKey) continue;
    let list = linksByHomeKey.get(homeKey);
    if (!list) { list = []; linksByHomeKey.set(homeKey, list); }
    list.push(link);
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
    const managedValues = Object.values(team.roster.managed_worktrees ?? {}) as Row[];
    const teamLinks = linksByHomeKey.get(team.workspaceKey) ?? [];
    for (const child of [...managedValues, ...teamLinks]) {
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
    const directChildren = Array.isArray(worktree.childWorktreeIds) ? worktree.childWorktreeIds : [];
    const lineageChildren = Array.isArray(worktree.lineage?.childWorktreeIds) ? worktree.lineage.childWorktreeIds : [];
    for (const child of directChildren) {
      if (typeof child === 'string') connect(resolve(child, node.item.hostId), node);
    }
    for (const child of lineageChildren) {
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

  // Pre-bucket CLI agents, CLI terminals, and workspace children once in O(W + A + T).
  const cliAgentsByNode = new Map<WorkspaceNode, Row[]>();
  for (const row of rows(input.cliAgents, 'agents')) {
    const node = resolve(row);
    if (!node) continue;
    let bucket = cliAgentsByNode.get(node);
    if (!bucket) { bucket = []; cliAgentsByNode.set(node, bucket); }
    bucket.push(row);
  }
  const cliTerminalsByNode = new Map<WorkspaceNode, Row[]>();
  for (const row of rows(input.cliTerminals, 'terminals')) {
    const node = resolve(row);
    if (!node) continue;
    let bucket = cliTerminalsByNode.get(node);
    if (!bucket) { bucket = []; cliTerminalsByNode.set(node, bucket); }
    bucket.push(row);
  }
  const childrenByRoot = new Map<WorkspaceNode, WorkspaceNode[]>();
  const homes: WorkspaceNode[] = [];
  for (const node of nodes) {
    if (node.root === node) homes.push(node);
    let list = childrenByRoot.get(node.root);
    if (!list) { list = []; childrenByRoot.set(node.root, list); }
    list.push(node);
  }

  const groups = new Map<string, WorkspaceGroup>();
  for (const home of homes) {
    const children = childrenByRoot.get(home) ?? [home];
    const room = home.item;
    if (!home.team && children.length > 1) room.aggregationKind = 'lineage';
    const teamMembers = Object.values(home.team?.roster.members ?? {}) as Row[];
    const teamSeats = Object.values(home.team?.roster.seats ?? {}) as Row[];
    const seatsById = new Map<string, Row>();
    for (const seat of teamSeats) {
      if (seat && typeof seat.seat_id === 'string') seatsById.set(seat.seat_id, seat);
    }
    const managedByWorktreeId = new Map<string, Row>();
    for (const wt of Object.values(home.team?.roster.managed_worktrees ?? {}) as Row[]) {
      if (wt && typeof wt.worktree_id === 'string') managedByWorktreeId.set(wt.worktree_id, wt);
    }

    const membersByNode = new Map<WorkspaceNode, Row[]>();
    const unmappedMembers: Row[] = [];
    const homeHost = localHost(home.item.hostId);
    for (const member of teamMembers) {
      const refs = references(member);
      const node = resolve(member, hostOf(member) ?? home.item.hostId) ?? (refs.size === 0 ? home : null);
      if (node) {
        let bucket = membersByNode.get(node);
        if (!bucket) { bucket = []; membersByNode.set(node, bucket); }
        bucket.push(member);
      } else if (!hostOf(member) || localHost(hostOf(member)) === homeHost) {
        unmappedMembers.push(member);
      }
    }

    const historicalMembers = unmappedMembers.flatMap(member => {
      const managed = typeof member.worktree_id === 'string' ? managedByWorktreeId.get(member.worktree_id) : undefined;
      const seat = typeof member.seat_id === 'string' ? seatsById.get(member.seat_id) : undefined;
      const retired = member.retired_at || ['retired', 'closed', 'offline'].includes(member.status)
        || managed?.status === 'closed' || seat && Object.hasOwn(seat, 'current_member_id') && seat.current_member_id !== member.member_id;
      if (!retired) return [];
      const id = member.worktree_address ?? managed?.address_worktree ?? member.worktree_id;
      if (typeof id !== 'string') return [];
      const strippedId = id.replace(/^id:/, '');
      return buildMembers({
        workspace: { ...room, id: strippedId, name: managed?.name ?? member.worktree_id ?? strippedId,
          branch: member.worktree_branch ?? managed?.branch ?? null, path: member.worktree_path ?? managed?.path ?? null },
        isTeam: true, hostAgents: [], hostTerminals: [], cliAgents: [], cliTerminals: [],
        members: [{ ...member, status: 'retired' }], history: teamMembers, seats: teamSeats,
      });
    });

    const childIds = children.map(node => node.item.id);
    const builtMembers = children.flatMap(node => buildMembers({
      workspace: node.item, isTeam: !!home.team,
      hostAgents: input.hostAgents.get(node.item.id) ?? [], hostTerminals: input.hostTerminals.get(node.item.id) ?? [],
      cliAgents: cliAgentsByNode.get(node) ?? [],
      cliTerminals: cliTerminalsByNode.get(node) ?? [],
      members: membersByNode.get(node) ?? [], history: teamMembers, seats: teamSeats,
    }));
    room.members = sortMembers([...builtMembers, ...historicalMembers], childIds, !!home.team);

    let activeMemberCount = 0;
    let blockedCount = 0;
    const activeMembersByWs = new Map<string, number>();
    const workingBlockedByWs = new Map<string, number>();
    for (const member of room.members) {
      if (!member.isRetired) {
        activeMemberCount++;
        activeMembersByWs.set(member.workspaceId, (activeMembersByWs.get(member.workspaceId) ?? 0) + 1);
      }
      if (member.state === 'blocked') blockedCount++;
      if (member.state === 'working' || member.state === 'blocked') {
        workingBlockedByWs.set(member.workspaceId, (workingBlockedByWs.get(member.workspaceId) ?? 0) + 1);
      }
    }
    room.activeMemberCount = activeMemberCount;
    room.blockedCount = blockedCount;

    for (const node of children) {
      let unknownActive = 0;
      for (const agent of input.hostAgents.get(node.item.id) ?? []) {
        if (!agent.terminalId && !agent.sessionId && (agent.state === 'working' || agent.state === 'blocked' || agent.state === 'waiting')) {
          unknownActive++;
        }
      }
      node.item.activeAgentCount = unknownActive + (workingBlockedByWs.get(node.item.id) ?? 0);
    }

    let totalActiveAgents = 0;
    let anyFocused = false;
    room.childWorktrees = children.map(node => {
      const focused = node.item.id === input.mainWorkspaceId;
      if (focused) anyFocused = true;
      totalActiveAgents += node.item.activeAgentCount;
      return {
        id: node.item.id, legacyWorktreeId: node.legacyWorktreeId, name: node.item.name,
        branch: node.item.branch, shortBranch: node.item.branch?.replace(/^refs\/heads\//, '') || node.item.name,
        path: node.item.path, kind: node.item.kind, isHome: node === home, status: node.item.status,
        activeAgentCount: node.item.activeAgentCount, isMainFocused: focused,
        activeMemberCount: activeMembersByWs.get(node.item.id) ?? 0,
      };
    });
    room.isMainFocused = anyFocused;
    room.activeAgentCount = totalActiveAgents;
    const projectId = room.projectId ?? `workspace:${room.id}`;
    const key = `${homeHost}\0${projectId}`;
    let group = groups.get(key);
    if (!group) {
      group = { projectId, projectName: room.projectName, workspaces: [] };
      groups.set(key, group);
    }
    group.workspaces.push(room);
  }
  return [...groups.values()];
}
