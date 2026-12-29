import { VaultApiError } from "../lib/vault-api";

export function signInErrorMessage(error: unknown): string {
  if (error instanceof VaultApiError) {
    switch (error.code) {
      case "invalid_origin":
        return "Coffer blocked sign-in because the site address did not match the expected address. Check HTTPS and reverse proxy settings. You do not need to reset your password.";
      case "rate_limited":
        return error.message;
      case "legacy_claim_failed":
      case "legacy_unavailable":
      case "already_configured":
      case "unauthorized":
      case "corrupt_store":
        return "The existing encrypted vault could not be assigned to this account. No data was moved.";
    }
  }
  return "The email or password is incorrect, or the encrypted vault could not be opened.";
}
