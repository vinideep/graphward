/** Interactive conflict prompt for install/update: y, N, a (all) or s (skip all). */
export function createPromptOverwrite(
  readline: { question(msg: string): Promise<string> } | null | undefined
): ((filePath: string) => Promise<boolean>) | undefined {
  if (!readline) return undefined;
  let overwriteAll = false;
  let skipAll = false;
  return async (filePath: string): Promise<boolean> => {
    if (overwriteAll) return true;
    if (skipAll) return false;
    const answer = await readline.question(
      `Conflict: ${filePath} has been modified locally. Overwrite? (y/N/a/s) [y=yes, N=no, a=all, s=skip all]: `
    );
    const normalized = answer.trim().toLowerCase();
    if (normalized === "a" || normalized === "all" || normalized === "yes all" || normalized === "ya") {
      overwriteAll = true;
      return true;
    }
    if (
      normalized === "s" ||
      normalized === "skip" ||
      normalized === "skip all" ||
      normalized === "q" ||
      normalized === "quit" ||
      normalized === "none"
    ) {
      skipAll = true;
      return false;
    }
    return normalized === "y" || normalized === "yes";
  };
}
