/** Where the files live: a folder on the computer, a project kept in the browser, a GitHub import, the bridge. */
export {
  BrowserWorkspace,
  createBrowserWorkspace,
  deleteBrowserWorkspace,
  listBrowserWorkspaces,
  openBrowserWorkspace,
  type BrowserWorkspaceRecord,
  type CreateOptions,
  type FileContent,
  type InitialFiles,
} from './browser';
export {
  forgetLocalFolder,
  isLocalSupported,
  LocalWorkspace,
  openLocalFolder,
  pickLocalFolder,
  reopenLocalFolder,
  type ReopenResult,
} from './local';
export {
  bridgeError,
  bridgeProxy,
  BridgeWorkspace,
  connectBridge,
  readBridgeToken,
  type BridgeInfo,
  type ProxyRequest,
} from './bridge';
export {
  GITHUB_MAX_FILE_BYTES,
  GITHUB_MAX_FILES,
  importGitHub,
  parseGitHubInput,
  type GitHubImportOptions,
  type GitHubProgress,
  type GitHubTarget,
} from './github';
export {
  exportZip,
  exportZipBlob,
  IMPORT_MAX_BYTES,
  IMPORT_MAX_FILES,
  importDirectoryHandle,
  importFileList,
  importZip,
  type ExportOptions,
  type PickedFile,
} from './zip';
export { findFiles, fuzzyMatch, rankPaths, searchWorkspace, type FuzzyMatch } from './search';
export { TEMPLATES, templateFiles, type TemplateId, type TemplateInfo } from './templates';
export { forgetRecent, forgetWorkspace, listRecents, MAX_RECENTS, rememberWorkspace, type RecentEntry } from './recents';
export { deleteSession, deleteSessionsOf, listSessions, loadSession, saveSession } from './sessions';
export { describeImport, ImportError, type ImportErrorCode, type ImportReport, type ImportSkipped } from './common';
export {
  DB_NAME,
  eraseAll,
  forceMemoryDb,
  isPersistent,
  kvDel,
  kvGet,
  kvSet,
  requestPersistentStorage,
} from './db';
