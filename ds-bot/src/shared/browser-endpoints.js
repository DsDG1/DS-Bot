// Endpoints that an authenticated browser device (`kind === 'browser'`) may call
// over the remote link. Everything not listed here — including all native-unlock
// GATED endpoints, phone pairing, connector/IM/mail/local-agent/computer-use
// management, secret vault controls, provider mutation/probing, and any future
// host endpoint — is refused fail-closed on both the host and the web client.
export const BROWSER_ALLOWED = new Set([
  // Team state, metadata, diagnostics, and read-only views
  'hello', 'state', 'notices', 'avatar', 'models', 'efforts', 'providers', 'provider-hub',
  'usage', 'usage-summary', 'run-stats', 'update-check',
  'diagnostics', 'diagnostics-log', 'diagnostics-clear',
  // Chat, group chat, attachments, cards, and safe pending-request cancellations
  'chat', 'room-chat', 'send', 'stage-image', 'stage-file',
  'stage-upload-start', 'stage-upload-chunk', 'stage-upload-finish', 'stage-upload-abort',
  'image', 'markdown-image',
  'file-text', 'file-download', 'stop-chat', 'stop-room-work',
  'answer-question', 'dismiss-question', 'view-reply', 'dismiss-view', 'dismiss-blocked',
  'approval-answer', 'btw-delete', 'secret-cancel', 'connector-request-cancel',
  'resume-work', 'cancel-work', 'resume-room-pause',
  // Bot background tasks
  'bot-stop-task',
  // Side questions
  'side-new', 'side-ask', 'side-cancel', 'side-close',
  // Bot and group management
  'create-bot', 'update-bot', 'duplicate-bot', 'delete-bot', 'set-main',
  'recycle-bot', 'restore-recycled-bot', 'purge-recycled-bot',
  'create-room', 'update-room', 'delete-room',
  // Folders, workspace, schedules, and memory
  'folders', 'folder-list', 'folder-mkdir', 'team-workspace',
  'schedules', 'schedule-create', 'schedule-delete', 'schedule-pause',
  'memory-view', 'memory-ask', 'memory-add', 'memory-edit', 'memory-forget',
  // Async Deep-Dive Harness runs
  'harness-runs', 'harness-run', 'harness-cancel',
  // Bot <-> DeepSeek Harness L3 bridge
  'harness-projects-status', 'harness-project-create', 'harness-assign', 'harness-tasks', 'harness-task-cancel',
  // Envisager wish tree
  'envisager-state', 'envisager-tree', 'envisager-config', 'envisager-start',
  'envisager-grow', 'envisager-reroll', 'envisager-exclude', 'envisager-unexclude',
  'envisager-save', 'envisager-synthesize', 'envisager-update-synthesis',
  'envisager-promote-wiki', 'envisager-dispatch', 'envisager-delete',
  // Ephemeral lifecycle and room archiving
  'ephemeral-wrap-up', 'ephemeral-archive-room', 'ephemeral-reports',
  // Projects & Living Wiki
  'projects-list', 'projects-create', 'projects-update', 'projects-delete',
  'wiki-state', 'wiki-read', 'wiki-search', 'wiki-journal', 'wiki-write',
  'wiki-revert', 'wiki-negative-add', 'wiki-negative-remove',
  'wiki-proposal-answer', 'wiki-clear-cache',
  'wiki-openwiki-scan', 'wiki-openwiki-sync', 'wiki-openwiki-config', 'wiki-openwiki-import-personal',
  // Proactive inspector, outsider review, idle pool, and self-maintenance
  'proactive-state', 'proactive-config', 'proactive-inspect', 'proactive-outsider',
  'proactive-finding-act', 'proactive-finding-delete', 'proactive-clear-dismissed',
  'proactive-digest', 'proactive-idle-add', 'proactive-idle-remove',
  'proactive-idle-run', 'proactive-self-maintenance',
  // Bot browser handoff controls
  'browser-frame', 'browser-takeover', 'browser-give-back', 'browser-stop',
])

/**
 * Whether a device on this platform may call the endpoint. Native platforms (ios,
 * android, macos, windows) have no browser restriction; on the web only the
 * allowlisted endpoints pass — everything else is refused fail-closed by the client
 * gate and the host alike.
 * @param {string} endpoint
 * @param {string | undefined} platformOs - the platform's `Platform.OS`
 */
export const canCallEndpoint = (endpoint, platformOs) => platformOs !== 'web' || BROWSER_ALLOWED.has(endpoint)
