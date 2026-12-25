import { readFile, rename, rm } from "node:fs/promises";

const GIVE_UP_MS = 2_000;

/**
 * Windows refuses to replace, delete or open a file at the moment another program has it open, be it
 * a hook that reads it or a virus scanner. That passes quickly, so the action is tried again. On other
 * systems the same errors mean missing permissions and are thrown at once.
 */
export async function retryWhileInUse<T>(action: () => Promise<T>, platform: NodeJS.Platform = process.platform, giveUpMs = GIVE_UP_MS): Promise<T> {
  const until = Date.now() + giveUpMs;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try { return await action(); }
    catch (error) {
      if (platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") || Date.now() >= until) throw error;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}

/** Move a finished temporary file over the file that others read. */
export const replaceFile = (temporary: string, target: string): Promise<void> => retryWhileInUse(() => rename(temporary, target));

/** Delete a file that others read. It is no error when it is already gone. */
export const removeFile = (file: string): Promise<void> => retryWhileInUse(() => rm(file, { force: true }));

/** Read a file that others replace. */
export const readSharedFile = (file: string): Promise<string> => retryWhileInUse(() => readFile(file, "utf8"));
