export type {
  AuthErrorCode,
  AuthSession,
  AuthValidationErrorCode,
  CreateMemberAccountInput,
  MemberAccountResult,
  MembershipRow,
  OwnerSetupResult,
  ResolvedSession,
  SessionOptions,
  SessionRow,
  SetupOwnerInput,
  SetupState,
  SignInInput,
  SignInOptions,
  SignInResult,
  UserRow,
  WorkspaceRow,
} from "./auth.js";
export {
  AuthError,
  AuthValidationError,
  createMemberAccount,
  createSessionToken,
  DEFAULT_SESSION_TTL_MS,
  EmailAlreadyExistsError,
  hashPassword,
  hashSessionToken,
  InvalidCredentialsError,
  isSetupRequired,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  purgeExpiredSessions,
  resolveSession,
  revokeAllSessions,
  revokeSession,
  SESSION_TOUCH_INTERVAL_MS,
  SetupAlreadyCompletedError,
  setupOwner,
  setupState,
  signIn,
  verifyPassword,
  WorkspaceNotFoundError,
} from "./auth.js";
export type { FileErrorCode } from "./fileErrors.js";
export {
  FileError,
  FileForbiddenError,
  FileNotFoundError,
  FileValidationError,
} from "./fileErrors.js";
export type { CreateFileInput, FileStorage, FileSummary } from "./files.js";
export {
  createFile,
  createLocalFileStorage,
  getFile,
  MAX_FILE_BYTES,
  MAX_FILENAME_LENGTH,
  MAX_MIME_TYPE_LENGTH,
  normalizeMimeType,
  readFileContent,
  sanitizeFileName,
} from "./files.js";
export { FRACTIONAL_INDEX_ALPHABET, fractionalIndexBetween } from "./fractionalIndex.js";
export { newId, parseId } from "./ids.js";
export type { PageErrorCode } from "./pageErrors.js";
export {
  PageError,
  PageForbiddenError,
  PageNotFoundError,
  PageValidationError,
} from "./pageErrors.js";
export type {
  CreatePageInput,
  MovePageTarget,
  PageFavoriteState,
  PageJsonValue,
  PageParentType,
  PageSummary,
  PageTitle,
  PageTitleTextItem,
  PageTreeNode,
  PageUpdateInput,
  PermanentDeleteResult,
} from "./pages.js";
export {
  createPage,
  deletePagePermanently,
  duplicatePage,
  getPageTree,
  listFavorites,
  listTrash,
  movePage,
  readPage,
  restorePage,
  setFavorite,
  titleFromPlainText,
  titlePlainText,
  trashPage,
  updatePage,
} from "./pages.js";
export type { Action, AuthUser, Resource, WorkspaceRole } from "./permissions.js";
export { can, isWorkspaceRole } from "./permissions.js";
export type { SearchMatch, SearchMatchKind, SearchOptions, SearchResult } from "./search.js";
export {
  DEFAULT_SEARCH_LIMIT,
  escapeLikePattern,
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_QUERY_LENGTH,
  SEARCH_SNIPPET_MAX_LENGTH,
  searchWorkspace,
} from "./search.js";
