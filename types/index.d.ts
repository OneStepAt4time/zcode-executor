// The watch pane mod's $.state contract (decisions D22): every state key used by hooks/register.mjs is declared here,
// and claude plugin validate checks against it. The snapshot shape matches watch --json (PRD section 4).
export type ZcodeExecutorTool = { toolName: string; summary: string | null; ok?: boolean | null };

export type ZcodeExecutorSnapshot = {
  id: string;
  sessionId: string | null;
  title: string;
  cwd: string;
  repo: string | null;
  phase: 'running' | 'pending' | 'stale' | 'idle' | 'exited';
  lastOutcome: string | null;
  task: string | null;
  since: string | null;
  lastEndedAt: string | null;
  lastEndOutcome: string | null;
  reply: string[];
  replyMarkdown?: string;
  activeTool: ZcodeExecutorTool | null;
  recentTools: ZcodeExecutorTool[];
  pendingDetail:
    | { kind: 'permission'; toolName: string | null; summary: string | null; reason: string | null }
    | { kind: 'question'; questionTexts: string[] }
    | null;
  offpeakQueue: { phase: 'queued' | 'ready'; position: number | null } | null;
};

export type ZcodeExecutorPanel = {
  sessions: Record<string, ZcodeExecutorSnapshot>;
  repo: string | null;
  synced: boolean;
  updatedAt: string | null;
  link: 'starting' | 'live' | 'down' | 'failed';
  message: string | null;
};

declare module 'claude-code' {
  interface PluginState {
    'zcode-executor': { panel: ZcodeExecutorPanel; frame: number; expanded: Record<string, boolean> };
  }
}
