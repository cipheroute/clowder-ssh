import assert from "node:assert/strict";
import test from "node:test";
import { enTerminalMessages as enTerminal } from "../application/i18n/locales/en/terminal.ts";
import { ruTerminalMessages as ruTerminal } from "../application/i18n/locales/ru/terminal.ts";
import { formatKeychainExportErrorMessage } from "./KeychainExportPanel.tsx";

test("ssh.error.tooManyAuthFailures is defined in both en and ru locales", () => {
  assert.ok(typeof enTerminal["ssh.error.tooManyAuthFailures"] === "string");
  assert.ok(enTerminal["ssh.error.tooManyAuthFailures"].length > 10);
  assert.ok(typeof ruTerminal["ssh.error.tooManyAuthFailures"] === "string");
  assert.ok(ruTerminal["ssh.error.tooManyAuthFailures"].length > 10);
});

test("formatKeychainExportErrorMessage translates raw IPC Too many authentication failures errors", () => {
  const t = (key: string) => enTerminal[key as keyof typeof enTerminal] || key;
  const rawIpcError = new Error(
    "Error invoking remote method 'netcatty:ssh:exec': Error: Too many authentication failures",
  );
  const formatted = formatKeychainExportErrorMessage(rawIpcError, t);
  assert.equal(formatted, enTerminal["ssh.error.tooManyAuthFailures"]);

  const otherError = new Error("Connection refused");
  assert.equal(formatKeychainExportErrorMessage(otherError, t), "Connection refused");
});
