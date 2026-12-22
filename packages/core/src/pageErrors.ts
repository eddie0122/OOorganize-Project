/** Stable error codes for page domain failures. */
export type PageErrorCode = "page_not_found" | "page_forbidden" | "page_validation_error";

/**
 * Base class for expected page failures. Messages are safe to show to users
 * and never include SQL or other internal details.
 */
export class PageError extends Error {
  readonly code: PageErrorCode;

  constructor(code: PageErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The requested page does not exist or is not visible in the actor's workspace. */
export class PageNotFoundError extends PageError {
  constructor() {
    super("page_not_found", "Page not found.");
  }
}

/** The actor is not allowed to perform the requested page action. */
export class PageForbiddenError extends PageError {
  constructor(message = "You do not have permission to perform this action.") {
    super("page_forbidden", message);
  }
}

/** The supplied page input failed validation. */
export class PageValidationError extends PageError {
  constructor(message = "Invalid page input.") {
    super("page_validation_error", message);
  }
}
