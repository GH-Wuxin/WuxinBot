// Shared types for the owner-command dispatch decomposition (R2).
// Pure types only; no runtime imports from store/commands/bot modules.

export interface OwnerHandlerContext {
  event: any;
  sendMessage: any;
  permissions: { isOwner: boolean; isAdmin: boolean };
  /** Original whitespace-split tokens, exactly as runOwnerCommand parsed them. */
  parts: string[];
  prefix: string;
  isWuxinCommand: boolean;
  command: string;
  subCommand: string;
  commandArgs: string;
  target: string | undefined;
  groupId: string;
  commandDb: any;
  commandUserPolicy: any;
  policyMap: Record<string, string>;
}

export interface OwnerCommandResult {
  replied: boolean;
  reason: string;
  status?: 'ok' | 'denied' | 'invalid' | 'error' | 'ignored' | 'timeout';
  [key: string]: any;
}

export type OwnerHandler = (context: OwnerHandlerContext) => Promise<OwnerCommandResult>;

export type { OwnerHandlerKey } from '../commands/types.js';

// Expected input problems may be shown to the caller. Internal exception
// messages stay out of the QQ conversation.
export class CommandInputError extends Error {}
