/** JSON-only contract shared by the HTML panel and trusted worker. */
export interface CliHealthState {
  status: 'checking' | 'ready' | 'error';
  cliPath: string | null;
  version: string | null;
  source: 'setting' | 'env' | 'probe' | 'none';
  errorCode?: string | null;
  errorMessage?: string | null;
  remediationHint?: string | null;
  checkedAt: string | null;
}

export type ModelFamily = 'claude' | 'gpt' | 'gemini' | 'deepseek' | 'qwen' | 'glm' | 'kimi' | 'grok' | 'minimax' | 'default';
export type MemberVisualState = 'idle' | 'working' | 'blocked' | 'done' | 'retired';
export type OrgLayerId = 'control' | 'management' | 'execution' | 'unmanaged' | 'retired';

export const UNASSIGNED_CHATROOM_ID = '__unassigned__';
export type DeliveryVisualState = 'queued' | 'waking' | 'delivered' | 'read' | 'deferred_held';

export interface MessageParticipantRef {
  handle: string;
  endpointId: string | null;
  memberId: string | null;
  gen: number | null;
  kind: 'terminal' | 'chat' | 'user' | 'unknown';
  workspaceId: string | null;
  worktreeShortName: string | null;
  displayName: string;
  mentionHandle: string;
  agentCli: string | null;
  model: string | null;
  effort?: string | null;
  modelFamily: ModelFamily;
  role?: string | null;
  roleTier?: string | null;
  state: MemberVisualState;
  isRetired: boolean;
}

export interface EnvelopeMeta {
  format: 'packet-v1' | 'dispatch-banner' | 'both';
  kind: string | null;
  packetId: string | null;
  taskId: string | null;
  activeSkills: string[];
  phase: string | null;
  writesStopped: boolean | null;
  inReplyToPacket: string | null;
  claimedFrom: string | null;
  claimedTo: string | null;
  rawEnvelope: string;
}

export interface ChatMessage {
  id: string;
  threadId: string | null;
  type: string;
  subject: string;
  body: string;
  rawBody: string;
  envelope: EnvelopeMeta | null;
  sender: MessageParticipantRef;
  recipient: MessageParticipantRef;
  chatroomId: string | null;
  chatroomIds: string[];
  worktreeIds: string[];
  createdAt: string;
  deliveredAt: string | null;
  read: boolean;
  pointerEnterPending: number;
  deliveryState: DeliveryVisualState;
}

export interface FocusMemberResult {
  ok: boolean;
  focused: boolean;
  degraded: boolean;
  kind: 'terminal' | 'chat' | 'unknown';
  workspaceId: string | null;
  exitedPreviewMode: boolean;
  superseded?: boolean;
  chatTabHint?: string | null;
  toast: string | null;
  errorCode?: string | null;
}

export interface QuoteMessageRef { messageId: string; senderMention: string; excerpt: string }
export interface SendMentionInput {
  chatroomId: string;
  targetEndpointId: string;
  body: string;
  subject?: string | null;
  quote?: QuoteMessageRef | null;
  expectedMemberId?: string | null;
  expectedGen?: number | null;
  expectedOrcaSessionId?: string | null;
}
export interface SendMentionResult {
  ok: boolean;
  messageId?: string | null;
  targetEndpointId: string;
  targetMentionHandle?: string | null;
  deliveryHeld?: boolean;
  warnings?: string[];
  errorCode?: string | null;
  errorMessage?: string | null;
  fallbackAction?: { canCopyDraft: true; canFocusTarget: boolean; targetEndpointId: string; workspaceId: string | null } | null;
  snapshot?: TeamChatSnapshot | null;
}
export interface MarkReadInput { chatroomId: string; lastReadMessageId?: string | null; lastReadAt?: string | null }
export interface MarkReadResult { ok: boolean; chatroomId: string; unreadCount: number; snapshot?: TeamChatSnapshot | null }

export interface SubWorktreeItem {
  /** Host workspace ID, also used by workspace.open and the worktree filter. */
  id: string;
  legacyWorktreeId: string | null;
  name: string;
  branch: string | null;
  shortBranch: string;
  path: string | null;
  kind: string;
  isHome: boolean;
  status: string | null;
  activeAgentCount: number;
  activeMemberCount: number;
  isMainFocused: boolean;
}

export interface MemberItem {
  endpointId: string;
  memberId: string | null;
  seatId: string | null;
  gen: number | null;
  kind: 'terminal' | 'chat';
  terminalId: string | null;
  orcaSessionId: string | null;
  paneKey: string | null;
  previousAliases?: string[];
  workspaceId: string;
  worktreeShortName: string;
  displayName: string;
  mentionHandle: string;
  agentCli: string;
  model: string | null;
  effort: string | null;
  modelFamily: ModelFamily;
  role: string | null;
  roleTier: string | null;
  orgLayer: OrgLayerId;
  state: MemberVisualState;
  isRetired: boolean;
  isUnmanaged: boolean;
}

export interface WorkspaceItem {
  id: string;
  name: string;
  path: string | null;
  branch: string | null;
  kind: string;
  projectId: string | null;
  projectName: string;
  hostId: string | null;
  status: string | null;
  isMainFocused: boolean;
  activeAgentCount: number;
  /** Plugin-local unread count. Native workspace unread flags are never consumed. */
  unreadCount: number;
  isOrcaTeam?: boolean;
  aggregationKind?: 'orca-team' | 'lineage' | 'standalone';
  packId?: string | null;
  /** Includes the home worktree so the panel can render the complete filter set. */
  childWorktrees?: SubWorktreeItem[];
  members?: MemberItem[];
  activeMemberCount?: number;
  blockedCount?: number;
  runtimeStale?: boolean;
}

export interface WorkspaceGroup {
  projectId: string;
  projectName: string;
  workspaces: WorkspaceItem[];
}

export interface TeamChatSnapshot {
  schemaVersion: 1;
  stateRevision?: number;
  cli: CliHealthState;
  pollIntervalSec: number;
  previewMode: boolean;
  mainWorkspaceId: string | null;
  mainWorkspaceName: string | null;
  selectedWorkspaceId: string | null;
  /** null means all worktrees in the selected chatroom. */
  selectedWorktreeId?: string | null;
  activeChatroom?: WorkspaceItem | null;
  mailboxLimit?: number;
  mailboxHasMore?: boolean;
  mailboxCappedAtMax?: boolean;
  viewingUnassigned?: boolean;
  unassignedCount?: number;
  messages?: ChatMessage[];
  groups: WorkspaceGroup[];
  truncated: { workspaces: boolean; projects: boolean; status: boolean };
  stale: boolean;
  lastRefreshedAt: string | null;
  warning: string | null;
}

export interface ChatRequests {
  'chat.snapshot': { input: { forceRefresh?: boolean }; output: TeamChatSnapshot };
  'chat.markRead': { input: MarkReadInput; output: MarkReadResult };
  'chat.sendMention': { input: SendMentionInput; output: SendMentionResult };
  'chat.focusMember': { input: { endpointId: string; workspaceId?: string | null }; output: FocusMemberResult };
  'chat.loadMore': {
    input: { step?: number };
    output: { mailboxLimit: number; mailboxHasMore: boolean; mailboxCappedAtMax: boolean; snapshot: TeamChatSnapshot };
  };
  'chat.selectWorkspace': {
    input: { workspaceId: string; filterWorktreeId?: string | null };
    output: { ok: boolean; selectedWorkspaceId: string; previewMode: boolean; mainWindowSwitched: boolean; error?: string };
  };
  'chat.setWorktreeFilter': {
    input: { worktreeId: string | null };
    output: { selectedWorktreeId: string | null };
  };
  'chat.setPreviewMode': {
    input: { enabled: boolean };
    output: { previewMode: boolean; mainWorkspaceId: string | null; mainWorkspaceName: string | null };
  };
  'chat.switchMainToSelected': {
    input: Record<string, never>;
    output: { ok: boolean; switchedWorkspaceId: string | null; error?: string };
  };
  'chat.recheckCli': { input: Record<string, never>; output: CliHealthState };
  'chat.setPanelVisible': { input: { visible: boolean }; output: { visible: boolean } };
}

export interface TeamChatStateInvalidation {
  schemaVersion: 1;
  delta: 'refresh_required';
  stateRevision: number;
  lastRefreshedAt: string | null;
}

export interface ChatPanelEvents {
  'chat.state': TeamChatSnapshot | TeamChatStateInvalidation;
}

export const CHAT_REQUESTS = {
  snapshot: 'chat.snapshot',
  markRead: 'chat.markRead',
  sendMention: 'chat.sendMention',
  focusMember: 'chat.focusMember',
  loadMore: 'chat.loadMore',
  selectWorkspace: 'chat.selectWorkspace',
  setWorktreeFilter: 'chat.setWorktreeFilter',
  setPreviewMode: 'chat.setPreviewMode',
  switchMainToSelected: 'chat.switchMainToSelected',
  recheckCli: 'chat.recheckCli',
  setPanelVisible: 'chat.setPanelVisible',
} as const;
export const CHAT_STATE_EVENT = 'chat.state';

declare module 'orca' {
  interface PluginRequests extends ChatRequests {}
  interface PluginPanelEvents extends ChatPanelEvents {}
}
