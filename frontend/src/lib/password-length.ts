/** Match the server's Unicode character minimum and UTF-8 byte maximum. */
export function newPasswordLengthError(value: string, zh: boolean): string | null {
  if (new TextEncoder().encode(value).length > 72)
    return zh ? "密码不能超过72字节" : "Password must not exceed 72 bytes";
  if (Array.from(value).length < 8)
    return zh ? "密码至少需要 8 个字符。" : "Use a password of at least 8 characters.";
  return null;
}
