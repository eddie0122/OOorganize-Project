export type AuthErrorCode =
  | "invalid_email"
  | "invalid_password"
  | "invalid_name"
  | "invalid_workspace_name"
  | "setup_already_completed"
  | "email_already_exists"
  | "invalid_credentials"
  | "workspace_not_found";

export type AuthValidationErrorCode = Extract<
  AuthErrorCode,
  "invalid_email" | "invalid_password" | "invalid_name" | "invalid_workspace_name"
>;

/** Base class for expected authentication failures with a stable error code. */
export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class AuthValidationError extends AuthError {
  constructor(code: AuthValidationErrorCode, message: string) {
    super(code, message);
  }
}

export class SetupAlreadyCompletedError extends AuthError {
  constructor() {
    super("setup_already_completed", "Setup has already been completed.");
  }
}

export class EmailAlreadyExistsError extends AuthError {
  constructor() {
    super("email_already_exists", "An account with this email already exists.");
  }
}

/** Generic sign-in failure: never reveals whether the email or password was wrong. */
export class InvalidCredentialsError extends AuthError {
  constructor() {
    super("invalid_credentials", "Invalid email or password.");
  }
}

export class WorkspaceNotFoundError extends AuthError {
  constructor() {
    super("workspace_not_found", "Workspace not found.");
  }
}
