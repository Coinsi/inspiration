import { currentLanguage, defaultLanguage } from "./localization";

export const cliSystems = { windows: "Windows", macos: "macOS", linux: "Linux" } as const;
export type CliSystem = keyof typeof cliSystems;
export type CliArch = "amd64" | "arm64";

export function cliSystem(value: string | null): CliSystem {
  if (value === "windows" || value === "macos" || value === "linux") return value;
  if (/Mac/i.test(navigator.userAgent)) return "macos";
  if (value === "unix") return "linux";
  return /Windows/i.test(navigator.userAgent) ? "windows" : "linux";
}

export function cliDownloadTarget(value: string | null): CliSystem | undefined {
  if (value === "windows" || value === "macos" || value === "linux" || value === "unix")
    return cliSystem(value);
  const browser = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  const mobile =
    browser.userAgentData?.mobile ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(browser.userAgent) ||
    (browser.platform === "MacIntel" && browser.maxTouchPoints > 1);
  return mobile ? undefined : cliSystem(null);
}

export async function detectCliArch(): Promise<CliArch | undefined> {
  const browser = navigator as Navigator & {
    userAgentData?: { getHighEntropyValues(keys: string[]): Promise<{ architecture?: string }> };
  };
  const data = await browser.userAgentData
    ?.getHighEntropyValues(["architecture"])
    .catch(() => undefined);
  if (data?.architecture === "arm") return "arm64";
  if (data?.architecture === "x86") return "amd64";
  if (/arm64|aarch64/i.test(navigator.userAgent)) return "arm64";
}

export function cliDownload(system: CliSystem, arch: CliArch) {
  const file =
    system === "windows" ? "inspiration.exe" : "inspiration-" + system + "-" + arch + ".tgz";
  return { file, href: "/cli/downloads/" + system + "-" + arch + "/" + file };
}

export function cliCommand(system: CliSystem) {
  const executable = system === "windows" ? ".\\inspiration.exe" : "./inspiration";
  const language = currentLanguage();
  return language === defaultLanguage ? executable : executable + " --lang " + language;
}

export function cliLogin(system: CliSystem, origin: string, projectId?: string) {
  const escapedQuote = system === "windows" ? "''" : `'"'"'`;
  const site =
    origin === "https://coinisi.com" ? "" : " --site '" + origin.replace(/'/g, escapedQuote) + "'";
  return cliCommand(system) + site + " login" + (projectId ? " --project " + projectId : "");
}
