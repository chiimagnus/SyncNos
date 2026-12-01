export const CORE_MESSAGE_TYPES = {
  UPSERT_CONVERSATION: 'upsertConversation',
  MERGE_CONVERSATIONS: 'mergeConversations',
  UPDATE_CONVERSATION_URL: 'updateConversationUrl',
  SYNC_CONVERSATION_MESSAGES: 'syncConversationMessages',
  BACKFILL_CONVERSATION_IMAGES: 'backfillConversationImages',
  ENQUEUE_CONVERSATION_IMAGE_BACKFILL: 'enqueueConversationImageBackfill',
  GET_CONVERSATION_LIST_BOOTSTRAP: 'getConversationListBootstrap',
  GET_CONVERSATION_LIST_PAGE: 'getConversationListPage',
  FIND_CONVERSATION_BY_SOURCE_AND_KEY: 'findConversationBySourceAndKey',
  FIND_CONVERSATION_BY_ID: 'findConversationById',
  GET_CONVERSATION_DETAIL: 'getConversationDetail',
  SEARCH_CONVERSATIONS: 'searchConversations',
  GET_CONVERSATION_TAIL_WINDOW_BY_SOURCE_AND_KEY: 'getConversationTailWindowBySourceAndKey',
  DELETE_CONVERSATIONS: 'deleteConversations',
  LIST_ORPHAN_MESSAGE_GROUPS: 'listOrphanMessageGroups',
  RECOVER_ORPHAN_CONVERSATION: 'recoverOrphanConversation',
} as const;

export const DATA_REVISION_MESSAGE_TYPES = {
  GET_SNAPSHOT: 'getDataRevisionSnapshot',
} as const;

export const NOTION_MESSAGE_TYPES = {
  GET_AUTH_STATUS: 'getNotionAuthStatus',
  START_AUTH: 'notionStartAuth',
  CONNECT_INTERNAL: 'notionConnectInternal',
  DISCONNECT: 'notionDisconnect',
  GET_CONFIG: 'notionGetConfig',
  SAVE_CONFIG: 'notionSaveConfig',
  RESET_DATABASE_ID: 'notionResetDatabaseId',
  LIST_PARENT_PAGES: 'listNotionParentPages',
  SYNC_CONVERSATIONS: 'notionSyncConversations',
  GET_SYNC_JOB_STATUS: 'getNotionSyncJobStatus',
  CLEAR_SYNC_JOB_STATUS: 'clearNotionSyncJobStatus',
} as const;

export const OBSIDIAN_MESSAGE_TYPES = {
  GET_SETTINGS: 'obsidianGetSettings',
  SAVE_SETTINGS: 'obsidianSaveSettings',
  TEST_CONNECTION: 'obsidianTestConnection',
  SYNC_CONVERSATIONS: 'obsidianSyncConversations',
  GET_SYNC_STATUS: 'obsidianGetSyncStatus',
  CLEAR_SYNC_STATUS: 'clearObsidianSyncStatus',
} as const;

export const SIYUAN_MESSAGE_TYPES = {
  GET_SETTINGS: 'siyuanGetSettings',
  SAVE_SETTINGS: 'siyuanSaveSettings',
  TEST_CONNECTION: 'siyuanTestConnection',
  LIST_NOTEBOOKS: 'siyuanListNotebooks',
  SEARCH_LOCATIONS: 'siyuanSearchLocations',
  SYNC_CONVERSATIONS: 'siyuanSyncConversations',
  GET_SYNC_STATUS: 'siyuanGetSyncStatus',
  CLEAR_SYNC_STATUS: 'siyuanClearSyncStatus',
} as const;

export const FEISHU_MESSAGE_TYPES = {
  GET_AUTH_STATUS: 'getFeishuAuthStatus',
  GET_AUTH_CONFIG: 'feishuGetAuthConfig',
  START_AUTH: 'feishuStartAuth',
  SAVE_AUTH_CONFIG: 'feishuSaveAuthConfig',
  GET_PATH_CONFIG: 'feishuGetPathConfig',
  SAVE_PATH_CONFIG: 'feishuSavePathConfig',
  DISCONNECT: 'feishuDisconnect',
  SYNC_CONVERSATIONS: 'feishuSyncConversations',
  GET_SYNC_STATUS: 'getFeishuSyncStatus',
  CLEAR_SYNC_STATUS: 'clearFeishuSyncStatus',
} as const;

export const GITHUB_MESSAGE_TYPES = {
  GET_SETTINGS: 'githubGetSettings',
  START_DEVICE_FLOW: 'githubStartDeviceFlow',
  POLL_DEVICE_FLOW: 'githubPollDeviceFlow',
  CANCEL_DEVICE_FLOW: 'githubCancelDeviceFlow',
  DISCONNECT: 'githubDisconnect',
  LIST_REPOSITORIES: 'githubListRepositories',
  SAVE_SETTINGS: 'githubSaveSettings',
  TEST_CONNECTION: 'githubTestConnection',
  INITIALIZE_REPOSITORY: 'githubInitializeRepository',
  SYNC_CONVERSATIONS: 'githubSyncConversations',
  GET_SYNC_STATUS: 'getGithubSyncStatus',
  CLEAR_SYNC_STATUS: 'clearGithubSyncStatus',
} as const;

export const ARTICLE_MESSAGE_TYPES = {
  FETCH_ACTIVE_TAB: 'fetchActiveTabArticle',
  RESOLVE_OR_CAPTURE_ACTIVE_TAB: 'resolveOrCaptureActiveTabArticle',
} as const;

export const SETTINGS_MESSAGE_TYPES = {
  GET: 'getPublicSetting',
  SET: 'setPublicSetting',
  SCHEMA: 'getPublicSettingsSchema',
} as const;

export const OPEN_TARGET_MESSAGE_TYPES = {
  RESOLVE: 'resolveOpenTarget',
  LAUNCH: 'launchOpenTarget',
} as const;

export const CHATGPT_MESSAGE_TYPES = {
  FETCH_API_PAGE: 'chatgptFetchApiPage',
  EXTRACT_DEEP_RESEARCH: 'chatgptExtractDeepResearch',
  RESOLVE_IMAGE_URLS: 'chatgptResolveImageUrls',
} as const;

export const CURRENT_PAGE_MESSAGE_TYPES = {
  GET_CAPTURE_STATE: 'getCurrentPageCaptureState',
  CAPTURE: 'captureCurrentPage',
} as const;

export const ITEM_MENTION_MESSAGE_TYPES = {
  SEARCH_MENTION_CANDIDATES: 'searchMentionCandidates',
  BUILD_MENTION_INSERT_TEXT: 'buildMentionInsertText',
} as const;

// Messages sent to content scripts (not handled by background router).
export const CONTENT_MESSAGE_TYPES = {
  OPEN_INPAGE_COMMENTS_PANEL: 'openInpageCommentsPanel',
  EXTRACT_WEB_ARTICLE: 'extractWebArticle',
} as const;

export const COMMENTS_MESSAGE_TYPES = {
  LIST_ARTICLE_COMMENTS: 'listArticleComments',
  ADD_ARTICLE_COMMENT: 'addArticleComment',
  DELETE_ARTICLE_COMMENT: 'deleteArticleComment',
  ATTACH_ORPHAN_ARTICLE_COMMENTS: 'attachOrphanArticleComments',
  MIGRATE_ARTICLE_COMMENTS_CANONICAL_URL: 'migrateArticleCommentsCanonicalUrl',
} as const;

export const UI_MESSAGE_TYPES = {
  OPEN_SYNCNOS_LINK: 'openSyncnosLink',
  OPEN_EXTENSION_POPUP: 'openExtensionPopup',
  OPEN_CURRENT_TAB_INPAGE_COMMENTS_PANEL: 'openCurrentTabInpageCommentsPanel',
  GET_ACTIVE_TAB_CAPTURE_STATE: 'getActiveTabCaptureState',
  CAPTURE_ACTIVE_TAB_CURRENT_PAGE: 'captureActiveTabCurrentPage',
} as const;

export const messageContracts = {
  CORE_MESSAGE_TYPES,
  DATA_REVISION_MESSAGE_TYPES,
  NOTION_MESSAGE_TYPES,
  OBSIDIAN_MESSAGE_TYPES,
  SIYUAN_MESSAGE_TYPES,
  FEISHU_MESSAGE_TYPES,
  GITHUB_MESSAGE_TYPES,
  ARTICLE_MESSAGE_TYPES,
  SETTINGS_MESSAGE_TYPES,
  OPEN_TARGET_MESSAGE_TYPES,
  CHATGPT_MESSAGE_TYPES,
  CURRENT_PAGE_MESSAGE_TYPES,
  ITEM_MENTION_MESSAGE_TYPES,
  COMMENTS_MESSAGE_TYPES,
  UI_MESSAGE_TYPES,
} as const;

export type CoreMessageType = (typeof CORE_MESSAGE_TYPES)[keyof typeof CORE_MESSAGE_TYPES];
export type DataRevisionMessageType = (typeof DATA_REVISION_MESSAGE_TYPES)[keyof typeof DATA_REVISION_MESSAGE_TYPES];
export type NotionMessageType = (typeof NOTION_MESSAGE_TYPES)[keyof typeof NOTION_MESSAGE_TYPES];
export type ObsidianMessageType = (typeof OBSIDIAN_MESSAGE_TYPES)[keyof typeof OBSIDIAN_MESSAGE_TYPES];
export type FeishuMessageType = (typeof FEISHU_MESSAGE_TYPES)[keyof typeof FEISHU_MESSAGE_TYPES];
export type GithubMessageType = (typeof GITHUB_MESSAGE_TYPES)[keyof typeof GITHUB_MESSAGE_TYPES];
export type ArticleMessageType = (typeof ARTICLE_MESSAGE_TYPES)[keyof typeof ARTICLE_MESSAGE_TYPES];
export type SettingsMessageType = (typeof SETTINGS_MESSAGE_TYPES)[keyof typeof SETTINGS_MESSAGE_TYPES];
export type OpenTargetMessageType = (typeof OPEN_TARGET_MESSAGE_TYPES)[keyof typeof OPEN_TARGET_MESSAGE_TYPES];
export type ChatgptMessageType = (typeof CHATGPT_MESSAGE_TYPES)[keyof typeof CHATGPT_MESSAGE_TYPES];
export type CurrentPageMessageType = (typeof CURRENT_PAGE_MESSAGE_TYPES)[keyof typeof CURRENT_PAGE_MESSAGE_TYPES];
export type ItemMentionMessageType = (typeof ITEM_MENTION_MESSAGE_TYPES)[keyof typeof ITEM_MENTION_MESSAGE_TYPES];
export type CommentsMessageType = (typeof COMMENTS_MESSAGE_TYPES)[keyof typeof COMMENTS_MESSAGE_TYPES];
export type UiMessageType = (typeof UI_MESSAGE_TYPES)[keyof typeof UI_MESSAGE_TYPES];

export type MessageType =
  | CoreMessageType
  | DataRevisionMessageType
  | NotionMessageType
  | ObsidianMessageType
  | (typeof SIYUAN_MESSAGE_TYPES)[keyof typeof SIYUAN_MESSAGE_TYPES]
  | FeishuMessageType
  | GithubMessageType
  | ArticleMessageType
  | SettingsMessageType
  | OpenTargetMessageType
  | ChatgptMessageType
  | CurrentPageMessageType
  | ItemMentionMessageType
  | CommentsMessageType
  | UiMessageType;
