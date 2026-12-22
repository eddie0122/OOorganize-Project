/** Stable error codes for file domain failures. */
export type FileErrorCode = "file_not_found" | "file_forbidden" | "file_validation_error";

/**
 * Base class for expected file failures. Messages are safe to show to users
 * and never include SQL, storage keys, filesystem paths or other internal details.
 */
export class FileError extends Error {
  readonly code: FileErrorCode;

  constructor(code: FileErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The requested file or its stored content does not exist in the actor's workspace. */
export class FileNotFoundError extends FileError {
  constructor() {
    super("file_not_found", "File not found.");
  }
}

/** The actor is not allowed to perform the requested file action. */
export class FileForbiddenError extends FileError {
  constructor(message = "You do not have permission to perform this action.") {
    super("file_forbidden", message);
  }
}

/** The supplied file input failed validation. */
export class FileValidationError extends FileError {
  constructor(message = "Invalid file input.") {
    super("file_validation_error", message);
  }
}
