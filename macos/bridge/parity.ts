// Compile-time multi-client parity guard (checked automatically by `npm run typecheck`).
// Whenever @nopear/protocol or @nopear/core adds a new engine method, state slice, account setting,
// timeline segment kind, runtime, or approval mode, TypeScript fails here until macos/bridge/index.ts
// and the native Swift UI (plus mobile/) are reviewed and updated in lockstep. See /AGENTS.md.

import type { EngineState, NoPearEngine, Segment } from '@nopear/core';
import type { AccountSettings, AgentRuntime, ApprovalMode } from '@nopear/protocol';

type AssertNever<Missing, Hint extends string> = [Missing] extends [never]
  ? true
  : { readonly __multiClientParityError: Hint; readonly missing: Missing };

// 1) Every NoPearEngine key must be accounted for in macos/bridge/index.ts (either bridged or explicitly N/A)
type HandledEngineKeys =
  | 'store'
  | 'init'
  | 'setSaasUrl'
  | 'loginDev'
  | 'completeLogin'
  | 'logout'
  | 'openSession'
  | 'closeSession'
  | 'loadEarlier'
  | 'createSession'
  | 'send'
  | 'btw'
  | 'dismissBtw'
  | 'retrySend'
  | 'discardSend'
  | 'removeQueued'
  | 'updateQueued'
  | 'interrupt'
  | 'resumeSession'
  | 'rewind'
  | 'fork'
  | 'updateSession'
  | 'syncOpenRouterModels'
  | 'getWorkerUsage'
  | 'answerPrompt'
  | 'stopTask'
  | 'taskTranscript'
  | 'rpc'
  | 'claim'
  | 'renameMachine'
  | 'updateMachine'
  | 'removeMachine'
  | 'setDraft'
  | 'createProject'
  | 'updateProject'
  | 'deleteProject'
  | 'createCard'
  | 'updateCard'
  | 'deleteCard'
  | 'loadMemory'
  | 'saveMemory'
  | 'setE2e'
  | 'setCrossMachineSpawn'
  | 'setAutoCompact'
  | 'createApiToken'
  | 'listApiTokens'
  | 'deleteApiToken'
  | 'createInstallCode'
  | 'listAllowlist'
  | 'putAllowlist'
  | 'deleteAllowlist'
  | 'admin'
  | 'onNotice'
  | 'flushCache'
  | 'resume'
  | 'dispose';

export const __parityEngineMethods: AssertNever<
  Exclude<keyof NoPearEngine, HandledEngineKeys>,
  'New NoPearEngine method added in @nopear/core! Sync macos/bridge/index.ts, Swift UI, and mobile/ (see AGENTS.md)'
> = true;

// 2) Every EngineState slice must be accounted for
type HandledEngineStateKeys =
  | 'saasUrl'
  | 'token'
  | 'user'
  | 'clientPub'
  | 'access'
  | 'machines'
  | 'machineConn'
  | 'workerInfo'
  | 'sessions'
  | 'timelines'
  | 'projects'
  | 'cards'
  | 'memories'
  | 'sessionIndex'
  | 'settings'
  | 'drafts'
  | 'error'
  | 'syncing';

export const __parityEngineState: AssertNever<
  Exclude<keyof EngineState, HandledEngineStateKeys>,
  'New EngineState slice added in @nopear/core! Sync macos/bridge/index.ts & ProtocolModels.swift (see AGENTS.md)'
> = true;

// 3) Every AccountSettings field must be surfaced in SettingsView.swift & mobile/app/settings.tsx
type HandledAccountSettingsKeys = 'e2e' | 'autoCompact' | 'crossMachineSpawn';

export const __parityAccountSettings: AssertNever<
  Exclude<keyof AccountSettings, HandledAccountSettingsKeys>,
  'New AccountSettings field added in @nopear/protocol! Sync macos SettingsView.swift, web settings.tsx, and mobile settings.tsx (see AGENTS.md)'
> = true;

// 4) Every Assistant Segment kind must be serialized & rendered in SessionPaneView.swift
type HandledSegmentKinds = 'text' | 'thinking' | 'image' | 'file' | 'tools' | 'error' | 'typing';

export const __paritySegments: AssertNever<
  Exclude<Segment['kind'], HandledSegmentKinds>,
  'New Segment kind added in @nopear/core! Sync serializeSegment in macos/bridge/index.ts & TurnRowView in SessionPaneView.swift (see AGENTS.md)'
> = true;

// 5) Every AgentRuntime & ApprovalMode must be handled in Swift UI badges/pickers
type HandledRuntimes = 'pi' | 'claude' | 'codex' | 'agy' | 'grok';
export const __parityRuntimes: AssertNever<
  Exclude<AgentRuntime, HandledRuntimes>,
  'New AgentRuntime added in @nopear/protocol! Sync runtimeBadge & pickers in macOS & mobile (see AGENTS.md)'
> = true;

type HandledApprovalModes = 'yolo' | 'autoEdits' | 'ask' | 'plan';
export const __parityApprovalModes: AssertNever<
  Exclude<ApprovalMode, HandledApprovalModes>,
  'New ApprovalMode added in @nopear/protocol! Sync approval pickers across web, macOS, and mobile (see AGENTS.md)'
> = true;
