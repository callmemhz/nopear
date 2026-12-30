// @nopear/core — client-shared core (crypto, SaaS client, worker channel, sync engine).
export {
  utf8, b64url, fromB64url, randomBytes, randomId, generateClientKey, publicKeyOf, deriveKey, seal, open,
  encodeFrame, decodeFrame, sha256Hex, sha256B64url, generateSigningKey, signingPublicKey, signAuthz, verifyAuthz,
  type KeyPair, type SigningKey,
} from './crypto';
export { memoryKV, type KV, type Platform } from './platform';
export { createSseParser, readSse, type SseMessage } from './sse';
export { SaasClient, SaasError } from './saas';
export { RpcCallError, WorkerChannel } from './channel';
export {
  emptyTimeline, applySessionEvent, upsertBtw, dismissBtw, addOptimistic, markSendFailed, markSent, markSending, dropPending, dropQueued, prependPage, selectMessages,
  type PendingSend, type TimelineState, type ViewItem,
} from './timeline';
export { editNeedsConfirm, queueActions, queueBadge, queueErrorText, queuePreview, type QueueAction } from './queue';
export {
  FILE_ICONS, fileBlobType, fileKind, fileBaseName, fileExtOf, parseFileLineRange,
  parseMarkdownFileHref, resolveAgainstBaseDir, inferFileKindAndMime,
  type FileKind, type MarkdownFileTarget,
} from './fileKind';
export { noticeView, type NoticeTone, type NoticeView } from './notice';
export { IMAGE_BUDGET_BYTES, IMAGE_STEPS, ATTACHMENTS_TOTAL_MAX_BYTES, compressToBudget } from './images';
export { groupBoard, canDropOn, dropPatch, type BoardColumns } from './collab';
export { recentCwds, parentDir, pathCrumbs, joinDir, sessionPlaceLabel, type CwdSuggestion, type CwdSourceState, type SessionPlaceLabel } from './cwd';
export {
  UNGROUPED, UNOPENED_GROUP, matchesSearch, filterSessions, groupSessions, groupSessionsByWorkbenchGroups, parseCollapsed, serializeCollapsed, toggleCollapsed, loadCollapsed,
  saveCollapsed, latestSession, pickProjectTarget, clampThinkingForRuntime, pickProjectSessionDefaults, pickInheritedSessionDefaults, buildSessionUrl,
  type SessionFilter, type SessionGroup, type WorkbenchGroupRef, type SyncStorage, type ProjectSessionDefaults, type GroupSessionSeed, type InheritedSessionDefaults,
} from './sessionGroups';
export {
  toolCategory, entryState, summarizeTools, buildTurns, sameEntries, sameSegments, isLongText,
  extractBrowserToolAction, isBrowserOpenTrigger,
  type ToolEntry, type ThinkingEntry, type GroupEntry, type Segment, type Turn, type ToolCategory, type EntryState, type ToolSummary,
} from './toolGroups';
export {
  TASK_STATE_LABEL, taskTone, splitTasks, activeTaskCount, taskTitle, activityLine, taskSeconds, transcriptTimeline,
  summarizeInlineTasks, type TaskTone, type InlineTasksSummary,
  sessionActivity, SESSION_ACTIVITY_LABEL, type SessionActivity,
} from './tasks';
export { machineUpdateView, updateCommand, type MachineUpdateView, type UpdateTone } from './machineUpdate';
export { parseLoopbackUrl, type LoopbackTarget } from './loopback';
export {
  THINKING_LABEL, RUNTIME_THINKING_LEVELS, RUNTIME_APPROVAL_OPTIONS, PROVIDER_GROUP_LABEL,
  modelProviderOf, shortModelName, matchesModelQuery, groupModels, filterAndGroupModels,
  type ApprovalOption, type ModelGroup,
} from './modelPicker';
export {
  SENSEVOICE_SMALL_MODEL_ID, SENSEVOICE_SMALL_SAMPLE_RATE, SENSEVOICE_SMALL_FILES, SENSEVOICE_SMALL_TOTAL_APPROX_BYTES,
  cleanSenseVoiceText, mergeTranscribedText, encodeMonoPcm16Wav, decodeWavToMonoFloat32,
  formatRecordingDuration, formatModelBytes,
  type SenseVoiceFileSpec, type DecodedWavAudio,
} from './asr';
export {
  DOT_INBOX_STORAGE_KEY, DOT_ACTIVE_KEY, DOT_TITLE_PREFIX, DOT_STARTED_BUBBLE_TTL_MS, DOT_COMPLETED_BUBBLE_TTL_MS, DOT_URGENT_BUBBLE_TTL_MS,
  DOT_INBOX_MAX_ITEMS, DOT_VISIBLE_BUBBLES_MAX, DOT_WAR_ROOM_SYSTEM_PROMPT, DOT_NOTICE_LABEL,
  DOT_LIVE_RADAR_OPEN, DOT_LIVE_RADAR_CLOSE, stripDotLiveRadar, attachDotLiveRadar,
  emptyDotInbox, noticeKindToDotKind, isDotSession, formatDotTitle, listDotSessions, childrenOfDot,
  enqueueDotNotice, snoozeDotBubble, snoozeAllPoppedBubbles, repopSnoozedDotBubbles, autoSnoozeExpiredBubbles,
  acknowledgeDotItem, acknowledgeSessionDotItems, acknowledgeAllDotItems, summarizeDotCompanionStatus,
  parseDotInbox, serializeDotInbox, loadDotInbox, saveDotInbox,
  buildWhatsNextBriefingPrompt, buildQuickVoiceDispatchPrompt,
  type DotNoticeKind, type DotBubbleState, type DotInboxItem, type DotInboxState,
  type DotCompanionTone, type DotCompanionSummary,
} from './dot';
export {
  APP_VISIBILITY_LABEL, APP_VISIBILITY_SHORT, APP_VISIBILITY_HINT,
  isValidSpaceSlug, sortHostedApps, parseAllowedEmailsInput, formatAllowedEmailsInput,
  deriveAppsBaseDomain, formatSpaceDomainPattern,
} from './apps';
export {
  CHAT_COLUMN_MIN_PX, CHAT_COLUMN_RATIO, CHAT_COLUMN_MAX_PX, computeChatColumnMaxWidth,
} from './layout';
export {
  LINKED_SESSIONS_REMINDER_OPEN, LINKED_SESSIONS_REMINDER_CLOSE, PEER_MESSAGE_OPEN_PREFIX, PEER_MESSAGE_CLOSE,
  LINKED_SESSIONS_SYSTEM_GUIDE,
  sanitizeLinkName, stripLinkedSessionsReminder,
  formatPeerSessionMessage, parsePeerSessionMessage, formatChildSessionPrompt,
  resolveLinkedSessionFamily, resolveLinkedTarget, formatLinkedSessionsReminder,
  buildSessionForest, parseLinkedSessionToolCall, sameLinkedSessionCard,
  parseWrapUpToolCall, sameWrapUpBox,
  type PeerSessionMessageView, type LinkedSessionNode, type SessionTreeNode, type LinkedSessionCardModel,
  type WrapUpAction, type WrapUpBoxModel,
} from './linkedSessions';
export {
  PROJECT_ACTIVITY_REMINDER_OPEN, PROJECT_ACTIVITY_REMINDER_CLOSE,
  stripProjectActivityReminder, summarizeTouchedPaths, summarizeMemoryDelta,
  extractTurnConclusionFallback, formatGitCommitActivitySummary, pathsOverlap,
  buildProjectActivityDigest,
  type ProjectActivityDigestInput, type ProjectActivityDigestResult,
} from './projectActivity';
export {
  DESIGN_CANVAS_SYSTEM_GUIDE,
  extractDesignToolAction, isDesignOpenTrigger, buildDesignIframeSrcDoc,
  formatDesignAnnotationsPrompt, formatDesignAdoptPrompt,
  type DesignSelectionRect, type DesignSelectionPayload, type DesignPinAnnotation,
} from './designCanvas';
export {
  ROUTINE_SESSION_MODE_LABELS,
  splitCronAndTz, parseCronExpression, validateCronExpression,
  isValidTimeZone, detectLocalTimeZone, nextCronRunAt,
  describeCronSchedule, buildCronFromPreset, parsePresetFromCron,
  formatRoutineDateParts, renderRoutinePrompt,
  type CronCadencePreset, type ParsedCron,
} from './routines';
export { createNoPearEngine, type EngineNotice, type EngineState, type NoPearEngine, type MachineConn } from './engine';
