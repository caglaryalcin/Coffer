import type { VaultPayloadCipher } from "./vault-crypto";

export type VaultMutationBlockReason =
  | "locking"
  | "locked"
  | "conflict-pending"
  | "conflict";

export type VaultSessionPhase = "closed" | "opening" | "ready" | "locking";

export type VaultSessionTransition = Readonly<{
  epoch: number;
  phase: VaultSessionPhase;
}>;

export function beginVaultSessionTransition(
  current: VaultSessionTransition,
  phase: VaultSessionPhase,
): VaultSessionTransition {
  const epoch = current.epoch + 1;
  if (!Number.isSafeInteger(epoch)) {
    throw new Error("The vault session transition counter is exhausted.");
  }
  return { epoch, phase };
}

export function completeVaultSessionTransition(
  current: VaultSessionTransition,
  ownerEpoch: number,
  expectedPhase: VaultSessionPhase,
  nextPhase: VaultSessionPhase,
): VaultSessionTransition | null {
  if (current.epoch !== ownerEpoch || current.phase !== expectedPhase) return null;
  return { epoch: current.epoch, phase: nextPhase };
}

export function isVaultSessionTransition(
  current: VaultSessionTransition,
  ownerEpoch: number,
  phase: VaultSessionPhase,
): boolean {
  return current.epoch === ownerEpoch && current.phase === phase;
}

export type VaultMutationState = {
  phase: VaultSessionPhase;
  runtimeAvailable: boolean;
  vaultAvailable: boolean;
  conflictPending: boolean;
  conflictPresent: boolean;
};

export function vaultMutationBlockReason(
  state: VaultMutationState,
): VaultMutationBlockReason | null {
  if (state.phase === "locking") return "locking";
  if (
    state.phase !== "ready" ||
    !state.runtimeAvailable ||
    !state.vaultAvailable
  ) {
    return "locked";
  }
  if (state.conflictPending) return "conflict-pending";
  if (state.conflictPresent) return "conflict";
  return null;
}

export type VaultSaveRecoveryDecision = "already-saved" | "retry" | "conflict";

export type HiddenLockTransition = {
  armed: boolean;
  shouldLock: boolean;
};

export function hiddenLockTransition(
  armed: boolean,
  hidden: boolean,
  lockWhenHidden: boolean,
): HiddenLockTransition {
  return {
    armed: armed || !hidden,
    shouldLock: armed && hidden && lockWhenHidden,
  };
}

export function classifyVaultSaveRecovery(
  expectedRevision: number,
  pendingPayload: VaultPayloadCipher,
  current: { revision: number; payload: VaultPayloadCipher },
): VaultSaveRecoveryDecision {
  if (
    pendingPayload.algorithm === current.payload.algorithm &&
    pendingPayload.tagLength === current.payload.tagLength &&
    pendingPayload.iv === current.payload.iv &&
    pendingPayload.ciphertext === current.payload.ciphertext
  ) {
    return "already-saved";
  }
  return current.revision === expectedRevision ? "retry" : "conflict";
}
