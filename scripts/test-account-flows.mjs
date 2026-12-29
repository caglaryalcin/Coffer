import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import jsQR from "jsqr";

const result = await build({
  stdin: {
    contents: `
      export { createAccountQr } from './lib/account-qr';
      export { createOtpAuthUri, parseOtpAuthUri } from './lib/totp';
      export { savedCustomLogos, withSelectedAccountLogo } from './lib/custom-logos';
      export { accountCreationDestination } from './lib/account-navigation';
      export { createEmptyVault, parsePersistedVault, UNGROUPED_ACCOUNT_GROUP, withVaultUpdate } from './lib/vault-model';
      export { removeGroupBranchFromAccounts } from './lib/account-groups';
      export { orderedVisibleGroupNames } from './lib/group-order';
      export { compareVaultConflictVersions } from './lib/vault-conflict';
      export { createAuthProof, createEncryptedVault, createVaultRecovery, recoverVaultPassword, unlockEncryptedVault } from './lib/vault-crypto';
      export { authorizeVaultExport } from './lib/vault-export';
      export { VaultStore } from './lib/server/vault-store';
      export { prepareSmtpSettingsUpdate, publicSmtpSettings, readSmtpSettings, writeSmtpSettings } from './lib/server/smtp-settings-store';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  createAccountQr, createOtpAuthUri, parseOtpAuthUri, savedCustomLogos, withSelectedAccountLogo,
  accountCreationDestination, createEmptyVault, parsePersistedVault, withVaultUpdate, compareVaultConflictVersions,
  UNGROUPED_ACCOUNT_GROUP, removeGroupBranchFromAccounts, orderedVisibleGroupNames,
  createEncryptedVault, createVaultRecovery, recoverVaultPassword, unlockEncryptedVault,
  createAuthProof, VaultStore,
  authorizeVaultExport,
  prepareSmtpSettingsUpdate, publicSmtpSettings, readSmtpSettings, writeSmtpSettings,
} = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);

const recoveryPassword = "correct horse battery staple";
const replacementPassword = "new correct horse battery staple";
const recoveryPayload = { account: "encrypted", secret: "never-server-readable" };
const encryptedForRecovery = await createEncryptedVault(recoveryPassword, recoveryPayload, {
  kdf: { memoryKiB: 19_456, iterations: 2, parallelism: 1 },
});
await assert.rejects(authorizeVaultExport("", encryptedForRecovery.header, () => true), /Enter your current account password/u);
await assert.rejects(authorizeVaultExport("wrong account password", encryptedForRecovery.header, () => true), /current password is incorrect/u);
await assert.rejects(authorizeVaultExport(recoveryPassword, encryptedForRecovery.header, () => false), /session changed/u);
let exportSessionCurrent = true;
const assertExportAuthorized = await authorizeVaultExport(recoveryPassword, encryptedForRecovery.header, () => exportSessionCurrent);
assert.doesNotThrow(assertExportAuthorized);
exportSessionCurrent = false;
assert.throws(assertExportAuthorized, /session changed/u, "Locking or changing the session while generating a backup must block its download");
exportSessionCurrent = true;
const pendingExportAuthorization = authorizeVaultExport(recoveryPassword, encryptedForRecovery.header, () => exportSessionCurrent);
exportSessionCurrent = false;
await assert.rejects(pendingExportAuthorization, /session changed/u, "A session closed during password verification must not authorize an export");
console.log("PASS: export requires the current account password and a session that stays unlocked through download");
const recoverySetup = await createVaultRecovery(recoveryPassword, encryptedForRecovery.header);
assert.match(recoverySetup.recoveryKey, /^(?:[0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/u);
const recoveredPassword = await recoverVaultPassword(
  recoverySetup.recoveryKey,
  replacementPassword,
  encryptedForRecovery.header,
  recoverySetup.envelope,
);
const recoveredVault = await unlockEncryptedVault(
  replacementPassword,
  recoveredPassword.header,
  encryptedForRecovery.payloadCipher,
);
assert.deepEqual(recoveredVault.payload, recoveryPayload);
await assert.rejects(
  recoverVaultPassword(
    recoverySetup.recoveryKey.replace(/^./u, recoverySetup.recoveryKey.startsWith("0") ? "1" : "0"),
    replacementPassword,
    encryptedForRecovery.header,
    recoverySetup.envelope,
  ),
  /recovery key is incorrect/iu,
);
console.log("PASS: recovery keys preserve existing encrypted vault data while rotating a forgotten password");

const recoveryStoreDirectory = await mkdtemp(join(tmpdir(), "coffer-recovery-test-"));
try {
  const store = new VaultStore({ dataDir: recoveryStoreDirectory });
  const initialAuthProof = await createAuthProof(encryptedForRecovery.runtime.authKey);
  const setupResult = await store.setup({
    identifier: "recovery@example.com",
    header: encryptedForRecovery.header,
    payload: encryptedForRecovery.payloadCipher,
    authProof: new Uint8Array(Buffer.from(initialAuthProof, "base64url")),
  });
  await store.configureRecovery({
    sessionToken: setupResult.sessionToken,
    vaultId: encryptedForRecovery.header.vaultId,
    currentAuthProof: new Uint8Array(Buffer.from(recoverySetup.currentAuthProof, "base64url")),
    recoveryProof: new Uint8Array(Buffer.from(recoverySetup.recoveryProof, "base64url")),
    envelope: recoverySetup.envelope,
    rateKey: "test",
  });
  const challenge = await store.getRecoveryChallenge("recovery@example.com");
  assert.equal(challenge.revision, 1);
  const completed = await store.completeRecovery({
    identifier: "recovery@example.com",
    expectedRevision: challenge.revision,
    recoveryProof: new Uint8Array(Buffer.from(recoveredPassword.recoveryProof, "base64url")),
    nextAuthProof: new Uint8Array(Buffer.from(recoveredPassword.nextAuthProof, "base64url")),
    header: recoveredPassword.header,
    rateKey: "test",
  });
  assert.equal(completed.revision, 2);
  await assert.rejects(store.getRecoveryChallenge("recovery@example.com"), /not configured|unavailable/iu);
  const loginAfterRecovery = await store.login(
    "recovery@example.com",
    new Uint8Array(Buffer.from(recoveredPassword.nextAuthProof, "base64url")),
    "test",
  );
  assert.equal(loginAfterRecovery.recoveryConfigured, false);
  const openedAfterRecovery = await unlockEncryptedVault(
    replacementPassword,
    recoveredPassword.header,
    loginAfterRecovery.payload,
  );
  assert.deepEqual(openedAfterRecovery.payload, recoveryPayload);
} finally {
  await rm(recoveryStoreDirectory, { recursive: true, force: true });
}
console.log("PASS: existing server vaults can opt into recovery and recovery keys are one-time after reset");

const smtpStoreDirectory = await mkdtemp(join(tmpdir(), "coffer-smtp-test-"));
const smtpEnvironmentKeys = [
  "COFFER_DATA_DIR", "COFFER_SMTP_HOST", "COFFER_SMTP_PORT", "COFFER_SMTP_SECURE",
  "COFFER_SMTP_USER", "COFFER_SMTP_PASSWORD", "COFFER_SMTP_FROM",
];
const previousSmtpEnvironment = new Map(smtpEnvironmentKeys.map((key) => [key, process.env[key]]));
try {
  process.env.COFFER_DATA_DIR = smtpStoreDirectory;
  process.env.COFFER_SMTP_HOST = "smtp.env.example";
  process.env.COFFER_SMTP_PORT = "587";
  process.env.COFFER_SMTP_SECURE = "0";
  process.env.COFFER_SMTP_USER = "env-user";
  process.env.COFFER_SMTP_PASSWORD = "env-password";
  process.env.COFFER_SMTP_FROM = "Coffer ENV <env@example.com>";
  const environmentSmtp = readSmtpSettings();
  assert.equal(environmentSmtp.source, "environment");
  assert.equal(environmentSmtp.host, "smtp.env.example");
  const interfaceSmtp = prepareSmtpSettingsUpdate({
    enabled: true,
    host: "smtp.ui.example",
    port: 465,
    secure: true,
    user: "ui-user",
    password: "ui-password",
    from: "Coffer UI <ui@example.com>",
  });
  await writeSmtpSettings(interfaceSmtp);
  assert.equal(readSmtpSettings().source, "volume");
  assert.equal(readSmtpSettings().host, "smtp.ui.example");
  const publicSmtp = publicSmtpSettings();
  assert.equal(publicSmtp.passwordConfigured, true);
  assert.equal("password" in publicSmtp, false);
  console.log("PASS: interface SMTP settings override environment settings without exposing the password");
} finally {
  for (const [key, value] of previousSmtpEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(smtpStoreDirectory, { recursive: true, force: true });
}

for (const group of ["Personal", "Work / AI", "All"]) {
  assert.deepEqual(accountCreationDestination("all", group), { view: "all", group });
}
assert.deepEqual(accountCreationDestination("favorites", "Personal"), { view: "favorites", group: "All" });
assert.deepEqual(accountCreationDestination("archive", "Personal"), { view: "all", group: "All" });
console.log("PASS: account creation preserves the origin group and Favorites behavior");

const groupedAccounts = [
  { id: "active-root", group: "Work", archived: false },
  { id: "active-child", group: "Work / AI", archived: false },
  { id: "archived-child", group: "Work / Legacy", archived: true },
  { id: "other", group: "Personal", archived: false },
];
const accountsAfterGroupDeletion = removeGroupBranchFromAccounts(groupedAccounts, "Work");
assert.deepEqual(accountsAfterGroupDeletion.map(({ id, group, archived }) => ({ id, group, archived })), [
  { id: "active-root", group: UNGROUPED_ACCOUNT_GROUP, archived: false },
  { id: "active-child", group: UNGROUPED_ACCOUNT_GROUP, archived: false },
  { id: "archived-child", group: UNGROUPED_ACCOUNT_GROUP, archived: true },
  { id: "other", group: "Personal", archived: false },
]);
assert.deepEqual(orderedVisibleGroupNames(accountsAfterGroupDeletion, [{ name: "All" }], ["All", "Work", "Work / AI", "Personal"]), ["Personal"]);
console.log("PASS: deleting a group removes active and archived memberships without archiving accounts or recreating All Cards as a group");

const logos = savedCustomLogos([
  { service: "Active", iconDataUrl: "logo-a", archived: false },
  { service: "Duplicate", iconDataUrl: "logo-a", archived: false },
  { service: "Archived", iconDataUrl: "logo-b", archived: true },
  { service: "Automatic", iconDataUrl: null, archived: false },
]);
assert.deepEqual(logos, [
  { dataUrl: "logo-a", label: "Active" },
  { dataUrl: "logo-b", label: "Archived" },
]);
assert.deepEqual(savedCustomLogos([]), []);
console.log("PASS: saved custom logos are deduplicated and include archived cards");

const empty = createEmptyVault({ name: "Test", email: "test@example.com" });
const favorites = withVaultUpdate(empty, { settings: { ...empty.settings, mainScreen: { kind: "favorites" } } });
const restored = parsePersistedVault(JSON.parse(JSON.stringify(favorites)));
assert.deepEqual(restored.settings.mainScreen, { kind: "favorites" });
assert.deepEqual(withVaultUpdate(restored, { accounts: [] }).settings.mainScreen, { kind: "favorites" });
assert.deepEqual(empty.settings.mainScreen, { kind: "all" });
assert.throws(() => parsePersistedVault({ ...favorites, settings: { ...favorites.settings, mainScreen: { kind: "favorites", group: "Invalid" } } }));
console.log("PASS: Favorites default survives saving, reopening, and an empty vault");

const conflictAccount = {
  id: "shared", service: "Shared", identity: "user@example.com", urls: ["https://example.com"],
  secret: "JBSWY3DPEHPK3PXP", group: "Work", color: "ink", letter: "S", favorite: true,
  lastUsed: 10, algorithm: "SHA-1", digits: 6, otpType: "totp", counter: 0, period: 30,
  archived: false, iconBrand: null, iconDataUrl: null,
};
const browserConflictVault = withVaultUpdate(createEmptyVault({ name: "Browser User", email: "user@example.com" }, new Date("2026-01-01T00:00:00.000Z")), {
  accounts: [
    conflictAccount,
    { ...conflictAccount, id: "shared-order", service: "Order", secret: "MFRGGZDFMZTWQ2LK" },
    { ...conflictAccount, id: "browser-only", service: "Browser only", secret: "ONSWG4TFOQXG433U" },
  ],
  groupCustomizations: [{ name: "Work", icon: "briefcase", color: "blue" }],
  groupOrder: ["Work"],
}, new Date("2026-01-02T03:04:05.000Z"));
const serverConflictVault = withVaultUpdate(createEmptyVault({ name: "Server User", email: "user@example.com" }, new Date("2026-01-01T00:00:00.000Z")), {
  accounts: [
    { ...conflictAccount, id: "shared-order", service: "Order", secret: "MFRGGZDFMZTWQ2LK" },
    { ...conflictAccount, secret: "KRSXG5DSNFXGOIDB", group: "Personal", favorite: false, digits: 8 },
    { ...conflictAccount, id: "server-only", service: "Server only", secret: "IFBEGRCFIZDUQSKK" },
  ],
  settings: { ...browserConflictVault.settings, theme: "light" },
  groupCustomizations: [{ name: "Personal", icon: "person", color: "rose" }],
  groupOrder: ["Personal"],
}, new Date("2026-01-03T04:05:06.000Z"));
const conflictDifference = compareVaultConflictVersions(browserConflictVault, serverConflictVault);
assert.deepEqual(conflictDifference.browserOnlyAccounts.map((account) => account.label), ["Browser only · user@example.com"]);
assert.deepEqual(conflictDifference.serverOnlyAccounts.map((account) => account.label), ["Server only · user@example.com"]);
assert.deepEqual(conflictDifference.changedAccounts[0].changes.map((change) => change.field), ["secret key", "group", "favorite status", "code settings"]);
assert.deepEqual(conflictDifference.changedAccounts[0].changes[0], { field: "secret key", browserValue: "Hidden", serverValue: "Hidden" });
assert.deepEqual(conflictDifference.changedAccounts[0].changes[1], { field: "group", browserValue: "Work", serverValue: "Personal" });
assert.deepEqual(conflictDifference.profileChanges.map((change) => change.field), ["name"]);
assert.deepEqual(conflictDifference.settingsChanges.map((change) => change.field), ["theme"]);
assert.deepEqual(conflictDifference.groupChanges.map((change) => change.field), ["group names, icons, or colors", "group order"]);
assert.equal(conflictDifference.accountOrderChanged, true);
assert.equal(conflictDifference.hasContentDifferences, true);
assert.doesNotMatch(JSON.stringify(conflictDifference), /JBSWY3DPEHPK3PXP|KRSXG5DSNFXGOIDB|ONSWG4TFOQXG433U|IFBEGRCFIZDUQSKK/u);
console.log("PASS: vault conflicts summarize both copies without exposing secret values");

function decodeQr(qr) {
  const scale = 6;
  const width = qr.size * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (const match of qr.path.matchAll(/M(\d+),(\d+)h1v1h-1z/gu)) {
    const x = Number(match[1]) * scale;
    const y = Number(match[2]) * scale;
    for (let dy = 0; dy < scale; dy += 1) {
      for (let dx = 0; dx < scale; dx += 1) {
        const offset = ((y + dy) * width + x + dx) * 4;
        pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = 0;
      }
    }
  }
  const decoded = jsQR(pixels, width, width);
  assert.ok(decoded, "Generated QR must be readable by the existing QR scanner");
  return decoded.data;
}

for (const algorithm of ["SHA-1", "SHA-256", "SHA-512"]) {
  for (const digits of [6, 8]) {
    const account = {
      issuer: "İş hesabı & AI / 日本語", account: "test+qr@example.com",
      secret: "JBSWY3DPEHPK3PXP", algorithm, digits, period: 60,
    };
    const encoded = decodeQr(createAccountQr(account));
    assert.equal(encoded, createOtpAuthUri(account));
    assert.deepEqual(parseOtpAuthUri(encoded), account);
  }
}
assert.throws(() => createAccountQr({ issuer: "Test", account: "a", secret: "INVALID!", algorithm: "SHA-1", digits: 6, period: 30 }));
assert.throws(() => createAccountQr({ issuer: "Test", account: "a", secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA-1", digits: 6, period: 0 }));
console.log("PASS: QR round-trip preserves secret, Unicode labels, algorithms, digits, and period; invalid settings are rejected");
const hotpQrAccount = {
  issuer: "Counter", account: "qr@example.com", secret: "JBSWY3DPEHPK3PXP",
  algorithm: "SHA-1", digits: 6, period: 30, otpType: "hotp", counter: 42,
};
assert.deepEqual(parseOtpAuthUri(decodeQr(createAccountQr(hotpQrAccount))), hotpQrAccount);

const editorBundle = await build({
  stdin: {
    contents: `
      import AccountEditor from './app/AccountEditor';
      import BulkLogoPicker from './app/BulkLogoPicker';
      export { validateBulkCustomLogoCapacity, accountIconDataUrlBytes, retainedAccountIconBytes } from './app/BulkLogoPicker';
      import SettingsCenter from './app/SettingsCenter';
      import GroupIcon from './app/GroupIcon';
      import VaultConflictPanel from './app/VaultConflictPanel';
      export { GROUP_ICON_OPTIONS } from './app/GroupCustomizationDialog';
      import { I18nProvider } from './app/I18nProvider';
      export { translateText } from './app/I18nProvider';
      export { signInErrorMessage } from './app/sign-in-error';
      export { VaultApiError } from './lib/vault-api';
      import { createElement } from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      export function renderEditor(props) {
        return renderToStaticMarkup(createElement(AccountEditor, props));
      }
      export function renderBulkLogoPicker(props) {
        return renderToStaticMarkup(createElement(BulkLogoPicker, props));
      }
      export function renderSettings(props) {
        return renderToStaticMarkup(createElement(I18nProvider, null, createElement(SettingsCenter, props)));
      }
      export function renderGroupIcon(icon) {
        return renderToStaticMarkup(createElement(GroupIcon, { icon, color: 'rose', className: 'group-symbol' }));
      }
      export function renderVaultConflictPanel(props) {
        return renderToStaticMarkup(createElement(VaultConflictPanel, props));
      }
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  write: false,
});
const editorModule = { exports: {} };
new Function("require", "module", "exports", editorBundle.outputFiles[0].text)(
  createRequire(import.meta.url), editorModule, editorModule.exports,
);
const { signInErrorMessage, translateText, VaultApiError } = editorModule.exports;
const originWarning = signInErrorMessage(new VaultApiError("A same-origin request is required.", "invalid_origin", 403));
assert.match(originWarning, /HTTPS and reverse proxy/u);
assert.doesNotMatch(originWarning, /incorrect/iu);
for (const language of ["tr", "de", "bg"]) {
  const localized = translateText(language, originWarning);
  assert.notEqual(localized, originWarning);
  assert.match(localized, /HTTPS/u);
}
const credentialsWarning = signInErrorMessage(new VaultApiError("Invalid credentials.", "invalid_credentials", 401));
assert.match(credentialsWarning, /email or password is incorrect/u);
assert.equal(signInErrorMessage(new Error("Failed to open vault")), credentialsWarning);
assert.notEqual(signInErrorMessage(new VaultApiError("Forbidden", "request_failed", 403)), originWarning);
assert.equal(signInErrorMessage(new VaultApiError("Try again later.", "rate_limited", 429)), "Try again later.");
console.log("PASS: sign-in distinguishes origin errors from credential failures and other HTTP errors in all supported languages");

const groupIcons = editorModule.exports.GROUP_ICON_OPTIONS;
assert.equal(groupIcons.length, 40);
assert.equal(new Set(groupIcons.map((option) => option.value)).size, groupIcons.length);
for (const option of groupIcons) {
  assert.match(editorModule.exports.renderGroupIcon(option.value), /<(?:path|rect|circle|ellipse)\b/u);
  const iconVault = withVaultUpdate(createEmptyVault({ name: "Icons", email: "icons@example.com" }), {
    groupCustomizations: [{ name: "Custom group", icon: option.value, color: "rose" }],
  });
  assert.equal(parsePersistedVault(JSON.parse(JSON.stringify(iconVault))).groupCustomizations[0].icon, option.value);
}
console.log("PASS: all 40 group icons render and persist in the encrypted vault model");
const markup = editorModule.exports.renderEditor({
  account: {
    id: "test-card", service: "Test", identity: "test@example.com", urls: ["https://example.com"],
    secret: "JBSWY3DPEHPK3PXP", group: "Personal", color: "ink", letter: "T",
    favorite: false, archived: false, lastUsed: 0, algorithm: "SHA-1", digits: 6, period: 30,
    iconBrand: null, iconDataUrl: null,
  },
  brandOptions: [], customLogos: [], onClose: () => {}, onSave: () => {},
  codePreview: { current: "123 456", next: "654 321", remaining: 20, period: 30 },
});
assert.deepEqual([...markup.matchAll(/<legend[^>]*>(.*?)<\/legend>/gu)].map((match) => match[1]), [
  "Secret key", "TOTP settings", "Account information", "Platform logo", "Custom logo",
]);
assert.match(markup, /type="password"/u);
assert.match(markup, /Live codes for Test/u);
assert.match(markup, /Website URLs/u);
assert.doesNotMatch(markup, /Account import QR code/u);
console.log("PASS: Account Details renders separate framed sections with all fields and keeps QR hidden initially");
const conflictMarkup = editorModule.exports.renderVaultConflictPanel({
  browserVault: browserConflictVault, serverVault: serverConflictVault, saveError: null, busy: false,
  onOpenBackup: () => {}, onUseServer: () => {}, onKeepBrowser: () => {},
});
for (const text of ["Review differences", "Browser copy", "Server copy", "Only in this browser", "Only on the server", "Different in both copies", "Secret key", "Browser", "Server", "Work", "Personal", "Hidden"]) {
  assert.match(conflictMarkup, new RegExp(text, "u"));
}
assert.doesNotMatch(conflictMarkup, /JBSWY3DPEHPK3PXP|KRSXG5DSNFXGOIDB|ONSWG4TFOQXG433U|IFBEGRCFIZDUQSKK/u);
console.log("PASS: vault conflict UI renders an actionable comparison without secret material");
const hotpMarkup = editorModule.exports.renderEditor({
  account: {
    id: "hotp-card", service: "Counter", identity: "hotp@example.com", urls: [],
    secret: "JBSWY3DPEHPK3PXP", group: "Personal", color: "ink", letter: "C",
    favorite: false, archived: false, lastUsed: 0, algorithm: "SHA-1", digits: 6, period: 30,
    iconBrand: null, iconDataUrl: null, otpType: "hotp", counter: 42,
  },
  brandOptions: [], customLogos: [], onClose: () => {}, onSave: () => {},
  codePreview: { current: "123 456", next: null, remaining: 0, period: 30 },
});
assert.deepEqual([...hotpMarkup.matchAll(/<legend[^>]*>(.*?)<\/legend>/gu)].map((match) => match[1]), [
  "Secret key", "HOTP settings", "Account information", "Platform logo", "Custom logo",
]);
assert.match(hotpMarkup, /Counter/u);
assert.doesNotMatch(hotpMarkup, /class="countdown/u);
assert.doesNotMatch(hotpMarkup, /value="steam"/u);

const settingsMarkup = editorModule.exports.renderSettings({
  profile: { name: "Test", email: "test@example.com", avatarDataUrl: null },
  autoLockMinutes: 5, lockWhenHidden: false, clearClipboard: true, allowAccountCreation: true,
  passwordRecoveryEnabled: true, recoveryConfigured: false, openRecoveryOnMount: true,
  onPasswordRecoveryAvailabilityChange: () => {},
  onProfileChange: () => {}, onAutoLockMinutesChange: () => {}, onLockWhenHiddenChange: () => {},
  onClearClipboardChange: () => {}, onAllowAccountCreationChange: () => {}, onNotice: () => {},
  onSignOut: () => {}, onChangePassword: async () => {}, onCreateRecoveryKey: async () => "test-key",
  onDeleteAccount: async () => {},
});
assert.deepEqual([...settingsMarkup.matchAll(/<h2[^>]*>(.*?)<\/h2>/gu)].map((match) => match[1]), [
  "Profile", "Language", "OpenID Connect", "Email delivery", "Security", "About", "Vault session", "Delete account",
]);
for (const id of ["profile-settings", "language-settings", "oidc-settings", "smtp-settings", "security-settings", "about-settings", "session-settings", "delete-account-settings"]) {
  assert.ok(settingsMarkup.includes(`id="${id}"`), `Settings navigation anchor ${id} must remain available`);
}
for (const label of ["Save profile", "Language", "Enable OIDC sign-in", "Automatic lock delay", "Lock and sign out", "Delete this account"]) {
  assert.ok(settingsMarkup.includes(label), `Existing settings control ${label} must remain available`);
}
assert.match(settingsMarkup, /Account recovery/u);
assert.match(settingsMarkup, /Create key/u);
assert.match(settingsMarkup, /Confirm your current password\. A new recovery key will be shown once\./u);
assert.match(settingsMarkup, /Loading SMTP settings/u);
assert.match(settingsMarkup, /Send test email/u);
assert.match(settingsMarkup, /Test recipient/u);
assert.match(settingsMarkup, /settings-section-nav/u);
assert.doesNotMatch(settingsMarkup, /<form[^>]*id="account-delete-confirmation"/u);
assert.match(settingsMarkup, /Loading OIDC settings/u);
assert.doesNotMatch(settingsMarkup, /<legend/u);
console.log("PASS: Settings retains its original card layout, controls, navigation, and closed deletion confirmation");

const customLogo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP9sAAAAASUVORK5CYII=";
const bulkMarkup = editorModule.exports.renderBulkLogoPicker({
  open: true, selectedCount: 2, brandOptions: [], retainedCustomLogoBytes: 0,
  customLogos: [{ dataUrl: customLogo, label: "Saved logo" }], onApply: () => true, onClose: () => {},
});
assert.deepEqual([...bulkMarkup.matchAll(/<legend[^>]*>(.*?)<\/legend>/gu)].map((match) => match[1]), ["Platform logo", "Custom logo"]);
assert.match(bulkMarkup, /type="file"/u);
assert.match(bulkMarkup, /Saved custom logos/u);
assert.match(bulkMarkup, /Saved logo/u);
assert.match(bulkMarkup, /Apply to 2/u);

const { validateBulkCustomLogoCapacity, accountIconDataUrlBytes, retainedAccountIconBytes } = editorModule.exports;
const largeLogo = `data:image/png;base64,${Buffer.alloc(96 * 1024).toString("base64")}`;
assert.equal(accountIconDataUrlBytes(largeLogo), 96 * 1024);
assert.doesNotThrow(() => validateBulkCustomLogoCapacity(largeLogo, 21, 0));
assert.throws(() => validateBulkCustomLogoCapacity(largeLogo, 22, 0), /2 MB/u);
assert.throws(() => validateBulkCustomLogoCapacity(largeLogo, 21, 48 * 1024), /2 MB/u);
assert.throws(() => validateBulkCustomLogoCapacity(customLogo, 0, 0));

const originalCards = [
  { id: "one", archived: false, service: "One", secret: "keep-secret-one", group: "Work", favorite: true, iconBrand: "old-brand", iconDataUrl: null },
  { id: "two", archived: false, service: "Two", secret: "keep-secret-two", group: "Personal", favorite: false, iconBrand: null, iconDataUrl: largeLogo },
  { id: "untouched", archived: false, iconBrand: null, iconDataUrl: customLogo },
  { id: "archived", archived: true, iconBrand: null, iconDataUrl: largeLogo },
];
const selectedIds = new Set(["one", "two", "archived"]);
const changedCards = withSelectedAccountLogo(originalCards, selectedIds, { iconBrand: null, iconDataUrl: customLogo });
for (let index = 0; index < 2; index += 1) {
  assert.deepEqual(changedCards[index], { ...originalCards[index], iconBrand: null, iconDataUrl: customLogo });
}
assert.equal(changedCards[2], originalCards[2]);
assert.equal(changedCards[3], originalCards[3]);
assert.equal(originalCards[0].iconDataUrl, null);
assert.equal(retainedAccountIconBytes(originalCards, new Set(["one", "two"])), accountIconDataUrlBytes(customLogo) + accountIconDataUrlBytes(largeLogo));
console.log("PASS: bulk custom logos support upload and saved choices, enforce total storage limits, and change only selected active cards");
