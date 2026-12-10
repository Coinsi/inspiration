import { message as uiText, type Lang } from "./localization";
/** Match the server's Unicode character minimum and UTF-8 byte maximum. */
export function newPasswordLengthError(value: string, locale: Lang): string | null {
  if (new TextEncoder().encode(value).length > 72)
    return uiText("account:passwordMustNotExceed72Bytes", { lng: locale });
  if (Array.from(value).length < 8)
    return uiText("account:useAPasswordOfAtLeast8Characters", { lng: locale });
  return null;
}
